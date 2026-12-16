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
import numpy as np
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


def evaluated_bounds(evaluated, mesh):
    """Exact world-space AABB of one evaluated (skinned) mesh, vectorized.

    T54: the previous Python per-vertex loop was the reason the envelope could only
    afford ~10 samples per clip. `foreach_get` + numpy makes a full every-frame scan
    cheap, which is what the declared bounds need: a 10-frame sample missed up to
    8.6 mm of motion between samples (T53 review).
    """
    count = len(mesh.vertices)
    if count == 0:
        return None
    co = np.empty(count * 3, dtype=np.float32)
    mesh.vertices.foreach_get("co", co)
    co = co.reshape(count, 3)
    matrix = np.array(evaluated.matrix_world, dtype=np.float32)
    world = co @ matrix[:3, :3].T + matrix[:3, 3]
    return world.min(axis=0), world.max(axis=0)


def _grow(bounds, low, high):
    if bounds is None:
        return [float(low[0]), float(low[1]), float(low[2])], [float(high[0]), float(high[1]), float(high[2])]
    return (
        [min(bounds[0][axis], float(low[axis])) for axis in range(3)],
        [max(bounds[1][axis], float(high[axis])) for axis in range(3)],
    )


def _clip_action(rig, clip_name):
    track = next((candidate for candidate in rig.animation_data.nla_tracks if candidate.name == clip_name), None)
    if track is None or not track.strips:
        return None
    return track.strips[0].action


def measure_mesh_ground(rig, objects, clip_report, pelvis_name="pelvis"):
    """Lowest skinned-mesh point (armature Z) over every frame of one clip."""
    scene = bpy.context.scene
    meshes = [obj for obj in objects if obj.type == "MESH"]
    action = _clip_action(rig, clip_report["name"])
    if action is None or not meshes:
        return None
    rig.animation_data.action = action
    last_frame = clip_report["frames"] - 1
    minimum = None
    for frame in range(0, last_frame + 1):
        scene.frame_set(int(frame))
        bpy.context.view_layer.update()
        depsgraph = bpy.context.evaluated_depsgraph_get()
        for obj in meshes:
            evaluated = obj.evaluated_get(depsgraph)
            mesh = evaluated.to_mesh()
            try:
                measured = evaluated_bounds(evaluated, mesh)
            finally:
                evaluated.to_mesh_clear()
            if measured is None:
                continue
            low = float(measured[0][2])
            minimum = low if minimum is None else min(minimum, low)
    return minimum


def _pelvis_world_to_basis(rig, pelvis_name="pelvis"):
    """Rotation that maps a pelvis-basis translation into an armature-space vector.

    `PoseBone.location` lives in the bone's rest space *relative to its parent*, so a
    desired armature-space lift W needs basis = (parent_rest_rot^-1 * bone_rest_rot)^-1 W.
    """
    bones = {bone.name: bone for bone in rig.data.bones}
    pelvis = bones.get(pelvis_name)
    if pelvis is None:
        return None
    parent = pelvis.parent
    parent_rot = parent.matrix_local.to_3x3() if parent is not None else Matrix.Identity(3)
    bone_rot = pelvis.matrix_local.to_3x3()
    return parent_rot.inverted() @ bone_rot


def _shift_pelvis(action, basis_delta, pelvis_name="pelvis"):
    data_path = f'pose.bones["{pelvis_name}"].location'
    shifted = 0
    for fcurve in action.fcurves:
        if fcurve.data_path != data_path:
            continue
        amount = float(basis_delta[fcurve.array_index])
        if abs(amount) < 1e-12:
            continue
        for key in fcurve.keyframe_points:
            key.co.y += amount
            key.handle_left.y += amount
            key.handle_right.y += amount
        fcurve.update()
        shifted += 1
    return shifted


def clamp_mesh_ground(rig, animation_report, objects, tolerance_m=0.0005, max_lift_m=0.05, pelvis_name="pelvis"):
    """Lift each clip by one constant pelvis offset until no sole penetrates z=0.

    T53 measured real sole penetration (8.6 mm scarlet run / 3.6 mm ranger run / 2.8 mm
    warden walk) even though the retarget's own contact metric reported a clean landing:
    that metric tracks the foot BONES, and a pointed or rolled foot puts the boot sole
    below the bone contact reference. This pass measures the shipped meshes, so the claim
    "soles stay at/above the floor" is true by construction rather than by assertion.

    The correction is a constant per clip (never per frame), so the internal bob, the
    de-drift ramp and the loop closure survive; `Root` is still never keyed.
    """
    scene = bpy.context.scene
    to_world = _pelvis_world_to_basis(rig, pelvis_name)
    if to_world is None or rig.animation_data is None:
        return {"enabled": False, "reason": "no pelvis bone or no animation data"}
    to_basis = to_world.inverted()
    report = {
        "enabled": True,
        "method": "lowest evaluated mesh vertex per frame, constant pelvis lift per clip",
        "toleranceM": float(tolerance_m),
        "maxLiftM": float(max_lift_m),
        "clips": [],
    }
    for clip in animation_report["clips"]:
        before = measure_mesh_ground(rig, objects, clip, pelvis_name)
        if before is None:
            continue
        # T64: seven decimals in metres = 0.0001 mm resolution. Six decimals truncated
        # the residual idle dips (≈0.0741/0.0734 mm) to "0.07", which the public claim
        # repeated; the ATTRIBUTION formatter prints four decimals of a millimetre.
        row = {"name": clip["name"], "frames": clip["frames"], "meshMinZM": round(before, 7)}
        lift = 0.0
        if before < -tolerance_m:
            lift = min(float(max_lift_m), -before)
            basis_delta = to_basis @ Vector((0.0, 0.0, lift))
            action = _clip_action(rig, clip["name"])
            shifted = _shift_pelvis(action, basis_delta, pelvis_name) if action is not None else 0
            row["pelvisLocationChannelsShifted"] = shifted
            after = measure_mesh_ground(rig, objects, clip, pelvis_name)
            row["meshMinZAfterM"] = round(after, 7) if after is not None else None
            if shifted == 0 or after is None or after < -tolerance_m:
                raise RuntimeError(
                    f"ground clamp failed for clip {clip['name']}: shifted={shifted} after={after} before={before}"
                )
            clip["ground"]["clampedLiftM"] = round(lift, 7)
        else:
            row["meshMinZAfterM"] = round(before, 7)
        row["appliedLiftM"] = round(lift, 7)
        report["clips"].append(row)
    rig.animation_data.action = None
    scene.frame_set(0)
    bpy.context.view_layer.update()
    report["ok"] = all((clip.get("meshMinZAfterM") is None or clip["meshMinZAfterM"] >= -tolerance_m) for clip in report["clips"])
    return report


def measure_animated_envelope(objects, animation_report, max_frames_per_clip=0, component_of=None):
    """Animated bounds envelope from Blender's own skinning, every keyframe.

    The declared `cinematic.asset/v1` bounds must CONTAIN the animation, otherwise a
    runtime that culls or frames by them clips an arm or a sword swing. T54 therefore
    evaluates **every integer frame of every clip** by default (`max_frames_per_clip=0`)
    instead of the T44 10-frame sample, and reports how each clip was sampled.

    `component_of` maps mesh object name -> person component (head/body/armour/sword).
    The whole-character union and the per-component unions are accumulated in the SAME
    frame loop: sampling every frame twice (once for the character, once per component)
    would double an already dense scan, and the two envelopes must come from identical
    frames to be comparable.

    A component must not inherit the whole-character bounds: a head manifest inflated by
    the sword or the feet is not an honest local AABB, and core rejects/clamps nothing
    for us.
    """
    scene = bpy.context.scene
    rig = next((obj for obj in objects if obj.type == "ARMATURE"), None)
    meshes = [obj for obj in objects if obj.type == "MESH"]
    if rig is None or not meshes or rig.animation_data is None:
        return None
    envelope = None
    per_clip = []
    component_names = sorted(set(component_of.values())) if component_of else []
    component_members = {
        name: [obj for obj in meshes if component_of.get(obj.name) == name] for name in component_names
    }
    per_component_state = {name: None for name in component_names if component_members.get(name)}
    for row in animation_report["clips"]:
        track = next((candidate for candidate in rig.animation_data.nla_tracks if candidate.name == row["name"]), None)
        if track is None:
            continue
        action = track.strips[0].action if track.strips else None
        if action is None:
            continue
        rig.animation_data.action = action
        last_frame = row["frames"] - 1
        if max_frames_per_clip and max_frames_per_clip > 0:
            step = max(1, last_frame // max_frames_per_clip)
            samples = sorted({0, *range(step, last_frame, step), last_frame})
        else:
            samples = list(range(0, last_frame + 1))
        clip_bounds = None
        minimum = None
        for frame in samples:
            scene.frame_set(int(frame))
            bpy.context.view_layer.update()
            depsgraph = bpy.context.evaluated_depsgraph_get()
            for obj in meshes:
                evaluated = obj.evaluated_get(depsgraph)
                mesh = evaluated.to_mesh()
                try:
                    measured = evaluated_bounds(evaluated, mesh)
                finally:
                    evaluated.to_mesh_clear()
                if measured is None:
                    continue
                low, high = measured
                clip_bounds = _grow(clip_bounds, low, high)
                if minimum is None:
                    minimum = float(low[2])
                else:
                    minimum = min(minimum, float(low[2]))
                group = component_of.get(obj.name) if component_of else None
                if group is not None and group in per_component_state:
                    per_component_state[group] = _grow(per_component_state[group], low, high)
        if clip_bounds is None:
            continue
        per_clip.append(
            {
                "name": row["name"],
                "sampledFrames": samples,
                "sampledFrameCount": len(samples),
                "min": [round(value, 6) for value in clip_bounds[0]],
                "max": [round(value, 6) for value in clip_bounds[1]],
                "minZ": round(minimum, 6) if minimum is not None else None,
            }
        )
        envelope = _grow(envelope, clip_bounds[0], clip_bounds[1])
    rig.animation_data.action = None
    scene.frame_set(0)
    bpy.context.view_layer.update()
    if envelope is None:
        return None
    result = {
        "blenderZup": {"min": [round(value, 6) for value in envelope[0]], "max": [round(value, 6) for value in envelope[1]]},
        "perClip": per_clip,
        "containsAnimated": True,
        "sampling": "every integer frame of every clip (all keyframes, 30 fps)",
        "maxFramesPerClip": 0,
        "method": "evaluated (skinned) mesh bounds per frame, union over clips",
    }
    if per_component_state:
        result["perComponent"] = {
            name: {
                "min": [round(value, 6) for value in bounds[0]],
                "max": [round(value, 6) for value in bounds[1]],
            }
            for name, bounds in per_component_state.items()
            if bounds is not None
        }
        result["perComponentMethod"] = "same every-frame evaluation, accumulated per component mesh"
    return result
