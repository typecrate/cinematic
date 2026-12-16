"""Shared Blender helpers for the T37 animal pipeline.

Imported by `optimize_glb.py` and `convert_elk.py` via a `sys.path` insert of the
script directory. Everything here runs inside Blender 4.5 (bundled Python 3.11
with numpy), not through the repo's TypeScript runner.

Responsibilities:
  - measure the evaluated skinned mesh (modifiers + armature applied) with numpy;
  - clamp every frame of an action so its lowest vertex sits on the floor
    (per-frame pelvis lift) without touching rotation or horizontal motion;
  - close loop seams by copying the first key onto the last;
  - assert the exported ground contract after correction.

Why per-frame rather than a constant offset: source action clips can sink a whole
body (bay horse `Rear` sinks 40 cm at the zenith). A constant lift would make the
start/end hover; a per-frame lift keeps the lowest hoof planted through the arc.
Airborne clips (gull Fly/Glide) are excluded by the manifest and never clamped.
"""

import math

import bpy
import numpy as np


def action_slot_assign(armature, action):
    """Assign an action in Blender 4.4+ slotted-action terms.

    Assigning `animation_data.action` alone may leave the slot unset, in which
    case no pose bone is driven and every frame measures the rest pose.
    """
    animation_data = armature.animation_data
    if animation_data is None:
        animation_data = armature.animation_data_create()
    animation_data.action = action
    slots = getattr(action, "slots", None)
    if slots is not None and len(slots) > 0 and getattr(animation_data, "action_slot", None) is None:
        animation_data.action_slot = slots[0]
    return animation_data


def mute_nla(armature, mute):
    """Mute/unmute NLA tracks while editing actions directly.

    The imported GLB carries one NLA track per clip plus an active action; if the
    NLA stack keeps evaluating while an action is assigned, the measured pose is a
    blend of both. Restoration happens after all authoring.
    """
    animation_data = armature.animation_data
    if animation_data is None:
        return
    for track in animation_data.nla_tracks:
        track.mute = mute


def evaluated_min_max_z(obj):
    """Lowest/highest evaluated world-space Z of a mesh with modifiers applied."""
    # frame_set() alone does not always flush pose/armature evaluation for the
    # Python depsgraph in background mode; an explicit update makes measurements
    # deterministic (otherwise a just-inserted clamp key reads as stale).
    bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    evaluated = obj.evaluated_get(depsgraph)
    mesh = evaluated.to_mesh()
    try:
        count = len(mesh.vertices)
        coordinates = np.empty(count * 3, dtype=np.float64)
        mesh.vertices.foreach_get("co", coordinates)
        coordinates = coordinates.reshape((count, 3))
        matrix = np.array(evaluated.matrix_world, dtype=np.float64)
        world_z = coordinates @ matrix[2, :3] + matrix[2, 3]
        return float(world_z.min()), float(world_z.max())
    finally:
        evaluated.to_mesh_clear()


def scene_min_z(meshes):
    lows = [evaluated_min_max_z(obj)[0] for obj in meshes]
    return min(lows) if lows else 0.0


def reset_pose(armature):
    """Clear every pose channel so switching actions cannot inherit stale bones.

    Imported actions only key a subset of bones; a bone that the previous action
    translated would otherwise keep that value when the next action is assigned,
    which is exactly how a 40 cm rear lift leaked into later clips.
    """
    for pose_bone in armature.pose.bones:
        pose_bone.location = (0.0, 0.0, 0.0)
        pose_bone.rotation_mode = "QUATERNION"
        pose_bone.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
        pose_bone.scale = (1.0, 1.0, 1.0)


def translation_bone_name(armature, action):
    """Bone that carries the exported root translation for this action.

    Vinish rigs key `Root` (not `Hips`) for the one translation channel; the elk
    keys control/bake bones. Prefer a keyed root-most bone, then the usual
    pelvis names, so the lift lands on the animated node instead of a bone no
    channel drives.
    """
    keyed = set()
    for fcurve in action.fcurves:
        if fcurve.data_path.endswith(".location") and '"' in fcurve.data_path:
            keyed.add(fcurve.data_path.split('"')[1])
    root_bones = [bone.name for bone in armature.data.bones if bone.parent is None]
    for candidate in root_bones:
        if candidate in keyed and candidate in armature.pose.bones:
            return candidate
    for candidate in ("Main", "Root", "Hips", "Hip", "Pelvis"):
        if candidate in armature.pose.bones:
            return candidate
    for candidate in keyed:
        if candidate in armature.pose.bones:
            return candidate
    raise RuntimeError("no suitable translation bone found")


def frame_points_for(action, step=0.25):
    """Quarter-frame samples plus the exact fractional end.

    Integer-only sampling misses dips that fall between keys (bay horse Gallop
    dips 6 cm mid-stride). The exported root-lift curve is authored at the same
    quarter-frame cadence so the corrected motion stays planted between frames.
    """
    start, end = action.frame_range
    frames = []
    value = start
    while value < end - 1e-6:
        frames.append(round(value, 4))
        value += step
    frames.append(round(end, 4))
    return frames


def _clear_location_curves(action, bone_name):
    """Remove every key from one bone's location curves.

    The glTF importer maps source seconds onto frames at 24 fps, so original
    keys can sit at fractional frames (e.g. 0.8). Inserting corrected keys only
    at integer frames leaves the old fractional keys in place; the exported curve
    then alternates between corrected and uncorrected values, which reads as a
    violent ground oscillation. Clearing first makes the clamped curve the only
    truth at this bone.
    """
    data_path = f'pose.bones["{bone_name}"].location'
    curves = [fcurve for fcurve in action.fcurves if fcurve.data_path == data_path]
    for fcurve in curves:
        points = fcurve.keyframe_points
        while len(points) > 0:
            points.remove(points[0], fast=True)
        fcurve.update()
    return len(curves)


def clamp_action_to_ground(armature, meshes, action, report):
    """Lift the root bone per frame so the lowest skinned vertex never sinks.

    Two passes: measure the unmodified action first, then replace all keys of
    the animated root bone's location curve with corrected values. Rotation and
    horizontal location keys are untouched, so the in-place root contract and the
    loop phase survive. Airborne clips never reach this function.

    The world-up lift is converted through the bone's rest rotation analytically
    instead of setting `pose_bone.matrix` and reading the basis back: in
    background mode that read can lag the depsgraph and silently store zero for
    alternate frames.
    """
    from mathutils import Vector

    reset_pose(armature)
    action_slot_assign(armature, action)
    bone_name = translation_bone_name(armature, action)
    pelvis = armature.pose.bones[bone_name]
    rest_rotation = armature.data.bones[bone_name].matrix_local.to_3x3()
    frames = frame_points_for(action)
    before = []
    local_values = []
    lifts = []
    for frame in frames:
        bpy.context.scene.frame_set(int(math.floor(frame)), subframe=frame - math.floor(frame))
        low = scene_min_z(meshes)
        before.append(low)
        lift = max(0.0, -low)
        lifts.append(lift)
        offset = rest_rotation.inverted() @ Vector((0.0, 0.0, lift))
        local_values.append((pelvis.location.x + offset.x, pelvis.location.y + offset.y, pelvis.location.z + offset.z))
    curves = _clear_location_curves(action, bone_name)
    for frame, value in zip(frames, local_values):
        bpy.context.scene.frame_set(int(math.floor(frame)), subframe=frame - math.floor(frame))
        pelvis.location = value
        pelvis.keyframe_insert(data_path="location", frame=frame)
    # Linear keys avoid CUBICSPLINE overshoot in the exported sampler and keep
    # the TS/C++ interpolation path identical.
    data_path = f'pose.bones["{bone_name}"].location'
    for fcurve in action.fcurves:
        if fcurve.data_path != data_path:
            continue
        for point in fcurve.keyframe_points:
            point.interpolation = "LINEAR"
        fcurve.update()
    after = []
    for frame in frames:
        bpy.context.scene.frame_set(int(math.floor(frame)), subframe=frame - math.floor(frame))
        after.append(scene_min_z(meshes))
    report[action.name] = {
        "bone": bone_name,
        "locationCurves": curves,
        "frames": len(frames),
        "beforeMin": round(min(before), 5),
        "afterMin": round(min(after), 5),
        "maxLift": round(max(lifts), 5),
        "residualBelowZero": round(min(after), 5)
    }
    return report[action.name]


def close_loop_seams(actions, loop_names):
    """Copy the first key onto the last key for every declared loop clip.

    Rotations fold the quaternion sign first: q and -q are the same orientation,
    but a component-wise copy without folding would create a 360-degree pop.
    """
    fixed = {}
    for action in actions:
        if action.name not in loop_names:
            continue
        count = 0
        grouped = {}
        for fcurve in action.fcurves:
            grouped.setdefault(fcurve.data_path, []).append(fcurve)
        for data_path, curves in grouped.items():
            curves = sorted(curves, key=lambda item: item.array_index)
            if len(curves) < 1:
                continue
            if data_path.endswith("rotation_quaternion") and len(curves) == 4:
                first = [curve.keyframe_points[0].co[1] for curve in curves]
                last = [curve.keyframe_points[-1].co[1] for curve in curves]
                if sum(a * b for a, b in zip(first, last)) < 0:
                    for curve in curves:
                        curve.keyframe_points[-1].co[1] *= -1.0
                        curve.keyframe_points[-1].handle_left[1] *= -1.0
                        curve.keyframe_points[-1].handle_right[1] *= -1.0
            for curve in curves:
                if len(curve.keyframe_points) < 2:
                    continue
                first_value = curve.keyframe_points[0].co[1]
                if curve.keyframe_points[-1].co[1] != first_value:
                    curve.keyframe_points[-1].co[1] = first_value
                    curve.keyframe_points[-1].handle_left[1] = first_value
                    curve.keyframe_points[-1].handle_right[1] = first_value
                    count += 1
        fixed[action.name] = count
    return fixed


def verify_action_ground(armature, meshes, action, frames=9):
    """Coarse post-correction check used in the Blender report."""
    reset_pose(armature)
    action_slot_assign(armature, action)
    low = math.inf
    for index in range(frames):
        frame = action.frame_range[0] + (action.frame_range[1] - action.frame_range[0]) * index / max(frames - 1, 1)
        bpy.context.scene.frame_set(int(math.floor(frame)), subframe=frame - math.floor(frame))
        low = min(low, scene_min_z(meshes))
    return round(low, 5)
