"""UAL1 Standard -> game_engine retarget and NLA bake (T34).

The human animation source is the CC0 Universal Animation Library 1 Standard GLB
(43 clips, 65-joint UE-style skeleton, 30 fps, in-place). The target characters are
authored on MPFB's `game_engine` 53-joint skeleton in an **A-pose**, while the
source is a **T-pose** mannequin, so an additive/animation-space retarget with a
raw local-rotation copy is wrong. This module retargets by *world-space delta from
rest* instead:

    delta_world(b, f) = P_src(b, f) * R_src(b)^-1        (world space)

    desired_world_rot(b, f) = delta_world(b, f) * R_tgt(b)_rot

i.e. the source's rotation *change* relative to its own rest pose is applied to the
target's rest pose. Bone lengths, bind pose and proportions therefore survive, and
a different character height only affects the copied pelvis translation (scaled by
skeleton height). Both armatures are converted through their own `matrix_world`, so
the glTF importer's Y-up -> Z-up conversion cancels exactly (C = B^-1 * A).

Everything is computed in armature space with plain matrix algebra (no per-bone
scene updates), then written as quaternion keys; the bake is verified afterwards by
re-evaluating the target action and comparing the achieved world rotations with the
expected ones.

Contract per clip:
  - exactly one action per clip, one NLA track per clip (track name == clip name);
  - rotation channels for every mapped target bone, translation only for the pelvis;
  - the object/root bone (`Root`) is never keyed, so the assembly contract keeps an
    unanimated root and no forward drift;
  - pelvis translation is de-drifted (constant offset per clip) and ground-corrected
    so the lowest foot contact point matches the character's rest contact height.
"""

import json
import math

import bpy
from mathutils import Matrix, Quaternion, Vector

# The UAL rig carries UE-style leaf bones that have no counterpart in the 53-joint
# game_engine skeleton. They are ignored deliberately: a leaf bone's rotation only
# orients a terminal bone tip, contributes nothing to skinning (the exported target
# rig has no such joints) and copying it would require inventing a target joint.
SOURCE_LEAF_SUFFIXES = ("_04_leaf_l", "_04_leaf_r", "ball_leaf_l", "ball_leaf_r")

# Bones whose deformation must be sampled for the foot-ground metric. `foot` is the
# ankle->ball bone and `ball` the ball->toe bone; their heads/tails cover the sole.
FOOT_BONES = ("foot_l", "foot_r", "ball_l", "ball_r")


def _rot(matrix):
    """Rotation-only quaternion of a 4x4 matrix (bone matrices are orthonormal)."""
    return matrix.to_3x3().to_quaternion()


def _quat_angle_degrees(a, b):
    """Shortest rotation angle between two quaternions, in degrees.

    `q` and `-q` are the same rotation, so the naive `rotation_difference().angle`
    reports 359 deg for a near-identical pair; taking |dot| keeps the metric in
    [0, 180] and makes a loop-seam budget meaningful.
    """
    dot = abs(max(-1.0, min(1.0, a.dot(b))))
    return math.degrees(2.0 * math.acos(dot))


def _bone_order(rig):
    """Parent-before-child bone order for one-pass FK composition."""
    order = []
    pending = [bone for bone in rig.data.bones if bone.parent is None]
    while pending:
        bone = pending.pop(0)
        order.append(bone)
        pending.extend(list(bone.children))
    return order


def _skeleton_height(rig):
    """Height metric used only to scale copied root translation between rigs."""
    high = None
    low = None
    for name in FOOT_BONES:
        bone = rig.data.bones.get(name)
        if bone is None:
            continue
        for point in (bone.head_local, bone.tail_local):
            z = (rig.matrix_world @ point).z
            low = z if low is None else min(low, z)
    head = rig.data.bones.get("head") or rig.data.bones.get("Head")
    if head is not None:
        high = (rig.matrix_world @ head.tail_local).z
    if high is None or low is None:
        return None
    return high - low


def import_source(source_glb):
    """Import the UAL mannequin into the current scene and mute its NLA tracks."""
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=source_glb)
    imported = [obj for obj in bpy.data.objects if obj not in before]
    rigs = [obj for obj in imported if obj.type == "ARMATURE"]
    if len(rigs) != 1:
        raise RuntimeError(f"UAL import produced {len(rigs)} armatures, expected 1")
    rig = rigs[0]
    if rig.animation_data is not None:
        # The importer also creates one NLA track per clip. Mute all of them and
        # sample actions directly; unmuted tracks would stack on top of the action.
        for track in rig.animation_data.nla_tracks:
            track.mute = True
        rig.animation_data.action = None
    actions = {action.name: action for action in bpy.data.actions}
    return rig, imported, actions


def _find_action(actions, clip_name):
    if clip_name in actions:
        return actions[clip_name]
    # The importer can suffix a duplicated action; keep the match explicit.
    for name, action in actions.items():
        if name == clip_name or name.startswith(f"{clip_name}."):
            return action
    raise RuntimeError(f"source clip action not found: {clip_name}")


def _contact_reference(rest, bones):
    """Lowest rest-pose point of the foot bones: the character's ground contact."""
    low = None
    for name in FOOT_BONES:
        bone = bones.get(name)
        if bone is None or name not in rest:
            continue
        matrix = rest[name]
        for point in (Vector((0.0, 0.0, 0.0)), Vector((0.0, bone.length, 0.0))):
            z = (matrix @ point).z
            low = z if low is None else min(low, z)
    return low


class _Retargeter:
    """Precomputes the constant mapping data and bakes one clip at a time."""

    def __init__(self, target_rig, source_rig, mapping, scale, report, root_name, pelvis_name):
        self.target = target_rig
        self.source = source_rig
        self.mapping = mapping
        self.scale = scale
        self.report = report
        self.root_name = root_name
        self.pelvis_name = pelvis_name
        self.bones = {bone.name: bone for bone in target_rig.data.bones}
        self.order = _bone_order(target_rig)
        # Rest matrices in each armature's own space.
        self.target_rest = {name: bone.matrix_local.copy() for name, bone in self.bones.items()}
        self.source_rest = {name: bone.matrix_local.copy() for name, bone in source_rig.data.bones.items()}
        # C = B^-1 * A maps a source-armature-space vector/rotation into target
        # armature space. Both GLBs are Y-up on disk but the target rig was authored
        # in Blender, so the importer's conversion must be cancelled here.
        a = source_rig.matrix_world.to_quaternion()
        b = target_rig.matrix_world.to_quaternion()
        self.conversion = (b.inverted() @ a).to_matrix().to_4x4()
        self.conversion_inv = self.conversion.inverted()
        self.rest_rot = {name: _rot(matrix) for name, matrix in self.target_rest.items()}
        self.parent_rest_inv = {}
        self.rest_local = {}
        for name, bone in self.bones.items():
            parent = bone.parent
            inverse = self.target_rest[parent.name].inverted() if parent is not None else Matrix.Identity(4)
            self.parent_rest_inv[name] = inverse
            self.rest_local[name] = inverse @ self.target_rest[name]
        self.contact_reference = _contact_reference(self.target_rest, self.bones)

    # -- source sampling -----------------------------------------------------
    def sample_source(self, pose_bones, frames):
        """Capture per-frame source pose matrices (armature space) for mapped bones."""
        samples = []
        for frame in frames:
            bpy.context.scene.frame_set(int(frame))
            current = {}
            for target_name, source_name in self.mapping.items():
                current[target_name] = pose_bones[source_name].matrix.copy()
            samples.append(current)
        return samples

    # -- target evaluation ---------------------------------------------------
    def solve_frame(self, source_pose, pelvis_offset, pelvis_ramp=None, closure=None):
        """Return basis (translation, quaternion) per bone for one frame.

        `closure` carries the loop-closing correction: a per-bone armature-space
        rotation delta plus a pelvis translation delta, both applied with the frame's
        normalized time so the first and last frame of a loop match exactly without a
        visible snap.
        """
        basis = {}
        chain = {}
        closure_factor = 0.0 if closure is None else closure["factor"]
        for bone in self.order:
            name = bone.name
            parent = bone.parent
            fk = self.rest_local[name].copy() if parent is None else chain[parent.name] @ self.rest_local[name]
            source_name = self.mapping.get(name)
            if source_name is not None:
                # `source_pose` is keyed by TARGET bone name (sampled once per mapped
                # target), while `source_rest` is keyed by the source bone name. The
                # distinction matters for the two name-case differences (Root/root,
                # head/Head), which is exactly where a naive lookup broke first.
                source_delta = source_pose[name].to_3x3().to_quaternion() @ self.source_rest[source_name].to_3x3().to_quaternion().inverted()
                world_delta = self.conversion @ source_delta.to_matrix().to_4x4() @ self.conversion_inv
                desired_rot = _rot(world_delta) @ self.rest_rot[name]
            else:
                desired_rot = self.rest_rot[name]
            translation = fk.translation.copy()
            if name == self.pelvis_name:
                delta = self.conversion @ (source_pose[name].translation - self.source_rest[source_name].translation)
                translation = self.target_rest[name].translation + delta * self.scale + Vector(pelvis_offset)
                if pelvis_ramp is not None:
                    translation = translation - pelvis_ramp
            if closure is not None:
                delta_rot = closure["rotations"].get(name)
                if delta_rot is not None:
                    desired_rot = Quaternion().slerp(delta_rot, closure_factor) @ desired_rot
                if name == self.pelvis_name:
                    translation = translation + closure["pelvis"] * closure_factor
            desired = Matrix.Translation(translation) @ desired_rot.to_matrix().to_4x4()
            local_basis = fk.inverted() @ desired
            basis[name] = (local_basis.translation.copy(), local_basis.to_quaternion())
            chain[name] = fk @ local_basis
        return basis, chain

    def ground_metric(self, chain):
        """Lowest foot contact point (armature space Z) for one posed frame."""
        low = None
        for name in FOOT_BONES:
            bone = self.bones.get(name)
            if bone is None or name not in chain:
                continue
            matrix = chain[name]
            for point in (Vector((0.0, 0.0, 0.0)), Vector((0.0, bone.length, 0.0))):
                z = (matrix @ point).z
                low = z if low is None else min(low, z)
        return low

    # -- one clip ------------------------------------------------------------
    def bake_clip(self, clip, action, target_action):
        fps = bpy.context.scene.render.fps
        source_frames = list(range(0, int(round(clip["durationS"] * fps)) + 1))
        pose_bones = self.source.pose.bones
        # The source action must be *assigned* before sampling: `import_source` clears
        # it and mutes the NLA tracks, so without this the sampled pose would silently
        # be the T-pose and every clip would bake a static character.
        self.source.animation_data_create()
        self.source.animation_data.action = action
        samples = self.sample_source(pose_bones, source_frames)
        self.source.animation_data.action = None

        # Non-degeneracy guard: a clip that never moves any mapped bone is a bake bug,
        # not a valid animation (this is how a missing source action first showed up).
        motion = 0.0
        for index in range(1, len(samples)):
            for name, matrix in samples[index].items():
                motion = max(motion, _quat_angle_degrees(samples[0][name].to_3x3().to_quaternion(), matrix.to_3x3().to_quaternion()))
        if motion < 0.5:
            raise RuntimeError(f"clip {clip['name']} samples only {motion:.3f} deg of source rotation; source action not applied?")
        self.report.setdefault("sourceMotionDeg", {})[clip["name"]] = round(motion, 4)

        # Pass 1: solve with no offset to measure the clip's lowest contact point
        # and the raw pelvis drift.
        solved = [self.solve_frame(sample, (0.0, 0.0, 0.0)) for sample in samples]
        metrics = [self.ground_metric(chain) for _, chain in solved]
        ground_min = min(value for value in metrics if value is not None) if any(value is not None for value in metrics) else 0.0
        # A constant per-clip offset (never a per-frame change) keeps the clip's
        # internal bob intact while putting the deepest contact on the rest ground.
        offset = (self.contact_reference - ground_min) if self.contact_reference is not None else 0.0

        # De-drift: in-place clips must not translate the character forward. Any
        # linear drift is removed as a ramp from the pelvis translation so a loop
        # closes exactly and the actor stays on its mark.
        pelvis = self.pelvis_name
        frames = len(solved) - 1
        raw_start = solved[0][1][pelvis].translation.copy()
        raw_end = solved[-1][1][pelvis].translation.copy()
        drift = raw_end - raw_start
        drift_removed = drift.length > 0.002 and frames > 0
        if abs(offset) > 1e-6 or drift_removed:
            solved = [
                self.solve_frame(sample, (0.0, 0.0, offset), (drift * (index / frames)) if drift_removed else None)
                for index, sample in enumerate(samples)
            ]

        # Loop closure: the source's own loop seam (measured at 0.7-1.2 deg on the
        # pinned UAL clips) must not become a visible pop. Distribute a per-bone
        # armature-space correction across the whole clip so frame T equals frame 0
        # exactly; the absorbed angle is recorded as evidence.
        closure_absorbed = {"maxDeg": 0.0, "bone": None, "pelvisM": 0.0}
        if clip["loop"] and frames > 0:
            rotations = {}
            for name in self.mapping:
                if name == self.root_name:
                    continue
                first_chain = solved[0][1]
                last_chain = solved[-1][1]
                q_first = _rot(first_chain[name])
                q_last = _rot(last_chain[name])
                delta = q_first @ q_last.inverted()
                angle = _quat_angle_degrees(Quaternion(), delta)
                if angle > 0.05:
                    rotations[name] = delta
                if angle > closure_absorbed["maxDeg"]:
                    closure_absorbed["maxDeg"] = round(angle, 5)
                    closure_absorbed["bone"] = name
            pelvis_delta = solved[0][1][pelvis].translation - solved[-1][1][pelvis].translation
            closure_absorbed["pelvisM"] = round(pelvis_delta.length, 6)
            solved = [
                self.solve_frame(
                    sample,
                    (0.0, 0.0, offset),
                    (drift * (index / frames)) if drift_removed else None,
                    closure={"rotations": rotations, "pelvis": pelvis_delta, "factor": index / frames},
                )
                for index, sample in enumerate(samples)
            ]

        # Write keys. `Root` is intentionally absent: the assembly contract keeps
        # the root bone unanimated and the object transform identity.
        self.target.animation_data_create()
        self.target.animation_data.action = target_action
        for pose_bone in self.target.pose.bones:
            pose_bone.rotation_mode = "QUATERNION"
        for index, (basis, _chain) in enumerate(solved):
            frame = source_frames[index]
            for name, (translation, rotation) in basis.items():
                if name == self.root_name:
                    continue
                pose_bone = self.target.pose.bones[name]
                pose_bone.rotation_quaternion = rotation
                pose_bone.keyframe_insert("rotation_quaternion", frame=frame, group=name)
                if name == pelvis:
                    pose_bone.location = translation
                    pose_bone.keyframe_insert("location", frame=frame, group=name)
        self.target.animation_data.action = None

        # Verify the baked action: re-evaluate it and compare achieved world
        # rotations against the expected ones from the solve pass.
        seam = self._verify_clip(clip, target_action, source_frames, solved)
        metrics_after = [self.ground_metric(chain) for _, chain in solved]
        contact = [value for value in metrics_after if value is not None]
        return {
            "name": clip["name"],
            "source": clip["source"],
            "durationS": clip["durationS"],
            "frames": len(source_frames),
            "fps": fps,
            "loop": clip["loop"],
            "ground": {
                "referenceZ": round(self.contact_reference, 6) if self.contact_reference is not None else None,
                "offsetM": round(offset, 6),
                "minContactZ": round(min(contact), 6) if contact else None,
                "maxContactZ": round(max(contact), 6) if contact else None,
                "penetrationM": round(min(contact) - self.contact_reference, 6) if contact and self.contact_reference is not None else None,
                "maxFloatM": round(max(contact) - self.contact_reference, 6) if contact and self.contact_reference is not None else None,
                "contactRatio": round(sum(1 for value in contact if value - self.contact_reference <= 0.02) / len(contact), 4) if contact else None,
            },
            "drift": {
                "rawForwardM": round(drift.length, 6),
                "removed": drift_removed,
            },
            "loopClosure": closure_absorbed,
            **seam,
        }

    def _verify_clip(self, clip, target_action, source_frames, solved):
        """Re-evaluate the baked action and measure the achieved pose."""
        self.target.animation_data.action = target_action
        max_error = 0.0
        first_rots = None
        last_rots = None
        pelvis_positions = []
        angular_velocity = 0.0
        previous = None
        for index, frame in enumerate(source_frames):
            bpy.context.scene.frame_set(int(frame))
            current = {bone.name: _rot(bone.matrix) for bone in self.target.pose.bones}
            if previous is not None:
                for name, rotation in current.items():
                    if name == self.root_name:
                        continue
                    angular_velocity = max(angular_velocity, _quat_angle_degrees(previous[name], rotation))
            previous = current
            if index == 0:
                first_rots = current
            last_rots = current
            pelvis_positions.append(self.target.pose.bones[self.pelvis_name].matrix.translation.copy())
            # Expected world rotation comes from the solve pass (armature space).
            basis, chain = solved[index]
            for name, (translation, rotation) in basis.items():
                if name == self.root_name:
                    continue
                expected = _rot(chain[name])
                achieved = current[name]
                error = _quat_angle_degrees(expected, achieved)
                max_error = max(max_error, error)
        self.target.animation_data.action = None
        seam = 0.0
        seam_bone = None
        if first_rots is not None and last_rots is not None:
            for name, rotation in first_rots.items():
                if name == self.root_name:
                    continue
                angle = _quat_angle_degrees(rotation, last_rots[name])
                if angle > seam:
                    seam = angle
                    seam_bone = name
        start = pelvis_positions[0]
        end = pelvis_positions[-1]
        return {
            "verification": {
                "maxWorldRotationErrorDeg": round(max_error, 5),
                "maxAngularVelocityDegPerFrame": round(angular_velocity, 4),
            },
            "loopSeam": {
                "maxDeg": round(seam, 5),
                "bone": seam_bone,
            },
            "pelvis": {
                "startArmatureM": [round(value, 6) for value in start],
                "endArmatureM": [round(value, 6) for value in end],
                "forwardDriftM": round((end - start).xy.length, 6),
                "zRangeM": round(max(position.z for position in pelvis_positions) - min(position.z for position in pelvis_positions), 6),
            },
        }

    # -- whole plan ----------------------------------------------------------
    def bake_plan(self, plan, actions, prefix):
        clips = plan["clips"]
        tracks = []
        rows = []
        for clip in clips:
            action = _find_action(actions, clip["source"])
            target_action = bpy.data.actions.new(f"{prefix}_{clip['name']}")
            target_action.use_fake_user = True
            row = self.bake_clip(clip, action, target_action)
            # One NLA track per clip; the glTF NLA_TRACKS export names the animation
            # after the track, so the track name is the clip contract.
            self.target.animation_data_create()
            track = self.target.animation_data.nla_tracks.new()
            track.name = clip["name"]
            # NLA strips start on an integer frame; the action itself carries the
            # 0..N keys, so the exported clip length is exactly N/fps seconds.
            strip = track.strips.new(clip["name"], 0, target_action)
            strip.name = clip["name"]
            strip.action_frame_start = 0.0
            strip.action_frame_end = float(row["frames"] - 1)
            track.mute = True
            tracks.append(clip["name"])
            rows.append(row)
        # Nothing may be left posing the rig: the mesh export must ship the rest
        # pose so component bounds and the combined union stay directly comparable.
        self.target.animation_data.action = None
        for pose_bone in self.target.pose.bones:
            pose_bone.location = (0.0, 0.0, 0.0)
            pose_bone.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
            pose_bone.rotation_euler = (0.0, 0.0, 0.0)
            pose_bone.scale = (1.0, 1.0, 1.0)
        bpy.context.scene.frame_set(0)
        bpy.context.view_layer.update()
        return {"clips": rows, "tracks": tracks}

def retarget_and_bake(target_rig, source_glb, plan, prefix, report):
    """Retarget the UAL clip plan onto `target_rig` and bake NLA tracks.

    Returns a report block with the bone mapping, ignored source leaf bones, the
    height scale used for pelvis translation, and per-clip quality measurements.
    """
    source_rig, imported, actions = import_source(source_glb)
    # The mannequin is deleted before this function returns, so keep the datablock
    # names now: a StructRNA reference dies with its object.
    source_rig_name = source_rig.name
    target_bones = {bone.name for bone in target_rig.data.bones}
    source_by_lower = {bone.name.lower(): bone.name for bone in source_rig.data.bones}
    mapping = {}
    unmapped = []
    for name in target_bones:
        source_name = source_by_lower.get(name.lower())
        if source_name is None:
            unmapped.append(name)
        else:
            mapping[name] = source_name
    ignored = [
        bone.name
        for bone in source_rig.data.bones
        if bone.name.lower() not in {name.lower() for name in target_bones}
    ]
    leaf_ignored = [name for name in ignored if name.endswith(SOURCE_LEAF_SUFFIXES)]
    unexpected_ignored = [name for name in ignored if name not in leaf_ignored]
    if unmapped:
        raise RuntimeError(f"target bones have no UAL counterpart: {sorted(unmapped)}")
    if unexpected_ignored:
        raise RuntimeError(f"unexpected source bones outside the 53-joint map: {sorted(unexpected_ignored)}")

    source_height = _skeleton_height(source_rig)
    target_height = _skeleton_height(target_rig)
    if not source_height or not target_height or source_height <= 0.1:
        raise RuntimeError("could not measure skeleton height for translation scaling")
    scale = target_height / source_height

    root_name = plan.get("mapping", {}).get("rootBone", "Root")
    pelvis_name = plan.get("mapping", {}).get("pelvisBone", "pelvis")
    retargeter = _Retargeter(target_rig, source_rig, mapping, scale, report, root_name, pelvis_name)
    baked = retargeter.bake_plan(plan, actions, prefix)

    # Delete the mannequin: its meshes/armature/actions must never reach an export
    # or the saved .blend, and its actions would pollute the target rig's NLA list.
    source_actions = {action.name for action in actions.values()}
    for obj in imported:
        bpy.data.objects.remove(obj, do_unlink=True)
    for name in source_actions:
        action = bpy.data.actions.get(name)
        if action is not None:
            bpy.data.actions.remove(action)

    return {
        "enabled": True,
        "source": source_glb,
        "sourceRig": source_rig_name,
        "sourceBones": 65,
        "targetBones": len(target_bones),
        "mappedBones": len(mapping),
        "unmappedTargetBones": sorted(unmapped),
        "ignoredSourceBones": sorted(ignored),
        "ignoredSourceLeafBones": sorted(leaf_ignored),
        "sourceHeightM": round(source_height, 6),
        "targetHeightM": round(target_height, 6),
        "translationScale": round(scale, 6),
        "restContactZ": round(retargeter.contact_reference, 6) if retargeter.contact_reference is not None else None,
        **baked,
    }


def measure_animated_envelope(objects, animation_report, max_frames_per_clip=8):
    """Conservative animated bounds envelope from Blender's own skinning.

    For every clip a fixed number of frames (start, evenly spaced middle frames and
    the loop end) is evaluated through the dependency graph and the union of the
    evaluated mesh bounds is recorded. The union over clips is the envelope a future
    asset manifest can declare without per-frame CPU skinning at runtime.
    """
    scene = bpy.context.scene
    rig = next((obj for obj in objects if obj.type == "ARMATURE"), None)
    meshes = [obj for obj in objects if obj.type == "MESH"]
    if rig is None or not meshes or rig.animation_data is None:
        return None
    envelope = None
    per_clip = []
    for row in animation_report["clips"]:
        track = next((candidate for candidate in rig.animation_data.nla_tracks if candidate.name == row["name"]), None)
        if track is None:
            continue
        action = track.strips[0].action if track.strips else None
        if action is None:
            continue
        rig.animation_data.action = action
        frames = row["frames"] - 1
        step = max(1, frames // max_frames_per_clip)
        samples = sorted({0, *range(step, frames, step), frames})
        clip_low = [math.inf, math.inf, math.inf]
        clip_high = [-math.inf, -math.inf, -math.inf]
        for frame in samples:
            scene.frame_set(int(frame))
            bpy.context.view_layer.update()
            depsgraph = bpy.context.evaluated_depsgraph_get()
            for obj in meshes:
                evaluated = obj.evaluated_get(depsgraph)
                mesh = evaluated.to_mesh()
                for vertex in mesh.vertices:
                    point = evaluated.matrix_world @ vertex.co
                    for axis in range(3):
                        clip_low[axis] = min(clip_low[axis], point[axis])
                        clip_high[axis] = max(clip_high[axis], point[axis])
                evaluated.to_mesh_clear()
        per_clip.append(
            {
                "name": row["name"],
                "sampledFrames": samples,
                "min": [round(value, 6) for value in clip_low],
                "max": [round(value, 6) for value in clip_high],
            }
        )
        if envelope is None:
            envelope = {"min": list(clip_low), "max": list(clip_high)}
        else:
            envelope["min"] = [min(envelope["min"][axis], clip_low[axis]) for axis in range(3)]
            envelope["max"] = [max(envelope["max"][axis], clip_high[axis]) for axis in range(3)]
    rig.animation_data.action = None
    scene.frame_set(0)
    bpy.context.view_layer.update()
    if envelope is None:
        return None
    return {
        "blenderZup": {"min": [round(value, 6) for value in envelope["min"]], "max": [round(value, 6) for value in envelope["max"]]},
        "perClip": per_clip,
        "method": "evaluated (skinned) mesh bounds, sampled frames per clip",
    }
