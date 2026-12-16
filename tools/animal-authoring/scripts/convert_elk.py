"""Convert the CC0 `Old Deer Male` Blender source into a clean animated GLB.

Run through `build.ts --elk`:

    yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --elk

Source: OpenGameArt `Old Deer Male` by CDmir, CC0 1.0, Blender 2.76 file. The rig
is a legacy IK armature with control bones and copy-location/copy-rotation links;
the mesh is four objects sharing four materials with *no node trees* (the 2.76
texture slots were dropped by Blender 4.5). The authored actions are Stand, Idle,
Eat, Run, LookAround (plus duplicate/Die variants), and there is no walk.

Pipeline:
  1. delete the authoring camera/lights/ground plane, keep the deer only;
  2. unparent, apply transforms, join the four meshes into one skinned mesh;
  3. rebuild materials as glTF PBR using the packed 1024 diffs+nrmals;
  4. normalise to metres (body top -> 1.52 m), ground Z=0, keep world orientation
     (Blender -Y is glTF +Z after the exporter's Y-up conversion, matching the
     other roster animals);
  5. bake the IK actions to FK with visual keying, then remove all constraints;
  6. author an original in-place Walk (32 frames @ 24 fps) so the export stays
     CC0 — the 0 A.D. CC BY-SA walk is deliberately NOT retargeted;
  7. clamp every action to the ground, close loop seams, export GLB + report.

The report is the gate used by `build.ts`: Blender exits 0 even on Python
exceptions, so the presence and contents of this JSON are authoritative.
"""

import argparse
import json
import math
import os
import sys
import time

import bpy
from mathutils import Euler, Matrix, Quaternion, Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import lib_blender

ARGV = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
PARSER = argparse.ArgumentParser()
PARSER.add_argument("--input", required=True, help="conversion manifest written by build.ts")
ARGS = PARSER.parse_args(ARGV)

with open(ARGS.input, "r", encoding="utf-8") as handle:
    INPUT = json.load(handle)

SPECIES = INPUT["id"]
SOURCE = INPUT["source"]
OUTPUT = INPUT["output"]
REPORT_PATH = INPUT["report"]
MAX_TEXTURE_EDGE = int(INPUT["maxTextureEdge"])
WALK = INPUT.get("walk") or {}
WALK_FRAMES = int(WALK.get("frames", 32))
WALK_FPS = int(WALK.get("fps", 24))
TARGET_BODY_HEIGHT = 1.52  # real elk withers/back height in metres

# Source actions kept in the roster. Idle.000 is the short idle loop; `Idle` in
# the .blend is a 3315-frame combined take and is intentionally discarded.
KEEP_ACTIONS = {"Idle.000": "Idle", "Run": "Run", "Eat.001": "Eat", "LookAround.000": "LookAround"}
LOOP_CLIPS = {"Idle", "Walk", "Run"}

# Material name -> (diffuse image, normal image). The 2.76 file's texture slots
# are gone, so this mapping is derived from the packed image names and verified
# visually by the render step.
MATERIAL_TEXTURES = {
    "Body": ("body", "deer-body-normal.png"),
    "Head": ("head", "deer-head-normal.png"),
    "Antlers": ("deer-antlers.png", "deer-antlers-normal.png"),
    "Eye": (None, None)
}

REPORT = {
    "schema": "animal-blender-convert/v1",
    "species": SPECIES,
    "source": SOURCE,
    "output": OUTPUT,
    "warnings": [],
    "errors": []
}
START = time.perf_counter()


def warning(message):
    REPORT["warnings"].append(message)
    print("T37_WARNING", message, flush=True)


def fail(message):
    REPORT["errors"].append(message)
    print("T37_ERROR", message, flush=True)
    raise RuntimeError(message)


def activate(obj):
    """Direct API selection; `bpy.ops.object.select_all` polls fail on a 2.76
    file opened in background mode while the armature is still in pose mode."""
    for other in bpy.context.scene.objects:
        if other is not None:
            other.select_set(False)
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj


def tris_of(obj):
    return sum(len(poly.vertices) - 2 for poly in obj.data.polygons)


def mesh_objects():
    return [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]


def join_meshes(armature):
    """Join the (already world-baked) deer meshes into one skinned object."""
    meshes = mesh_objects()
    activate(max(meshes, key=tris_of))
    for obj in meshes:
        obj.select_set(True)
    bpy.ops.object.join()
    joined = bpy.context.view_layer.objects.active
    joined.name = f"{SPECIES}_Body"
    # Keep the armature modifier and parent the joined mesh to the armature so
    # the Blender scene mirrors the exported skinned-node layout.
    if not any(modifier.type == "ARMATURE" for modifier in joined.modifiers):
        modifier = joined.modifiers.new(name="Armature", type="ARMATURE")
        modifier.object = armature
    joined.parent = armature
    joined.matrix_parent_inverse = Matrix.Identity(4)
    return joined


# --------------------------------------------------------------------------
# Load + clean
# --------------------------------------------------------------------------
bpy.ops.wm.open_mainfile(filepath=SOURCE)
REPORT["fps"] = bpy.context.scene.render.fps
# The 2.76 file opens with the armature in pose mode; leave it so the operators
# below (parent clear/join) poll in object mode. Clearing selection directly also
# avoids operator context failures on this legacy file.
for obj in bpy.context.scene.objects:
    if obj is not None:
        obj.select_set(False)
bpy.context.view_layer.objects.active = next((item for item in bpy.context.scene.objects if item.type == "ARMATURE"), None)
if bpy.context.mode != "OBJECT":
    bpy.ops.object.mode_set(mode="OBJECT")
for obj in list(bpy.context.scene.objects):
    if obj.type in ("CAMERA", "LIGHT"):
        bpy.data.objects.remove(obj, do_unlink=True)
    elif obj.type == "MESH" and obj.name.startswith("Plane"):
        bpy.data.objects.remove(obj, do_unlink=True)

armature = next((obj for obj in bpy.context.scene.objects if obj.type == "ARMATURE"), None)
if armature is None:
    fail("no armature in the blend")
REPORT["bones"] = len(armature.data.bones)
REPORT["source_tris"] = sum(tris_of(obj) for obj in mesh_objects())

# --------------------------------------------------------------------------
# Normalise: apply armature object transform, scale rig+mesh+action translations
# --------------------------------------------------------------------------
# Capture every world matrix BEFORE touching parenting. `parent_clear` on this
# legacy file shifted the meshes by the armature offset a second time, which put
# the bind pose 2.38 m below the skeleton; applying the world matrix captured
# while still parented is the only transform that preserves the authored bind.
armature_matrix = armature.matrix_world.copy()
mesh_matrices = {obj: obj.matrix_world.copy() for obj in mesh_objects()}
for obj, matrix in mesh_matrices.items():
    obj.parent = None
    obj.data.transform(matrix)
    obj.matrix_world = Matrix.Identity(4)
armature.data.transform(armature_matrix)
armature.matrix_world = Matrix.Identity(4)
meshes = mesh_objects()

# Body (not the antlers) defines the real withers height. Measure before scaling.
body = next((obj for obj in meshes if obj.name == "Body"), None)
if body is None:
    fail("Body mesh missing")
body_top = max((body.matrix_world @ vertex.co).z for vertex in body.data.vertices)
scale = TARGET_BODY_HEIGHT / body_top
REPORT["scale"] = {
    "bodyTopBefore": round(body_top, 4),
    "targetBodyHeight": TARGET_BODY_HEIGHT,
    "factor": round(scale, 6)
}
for obj in meshes:
    obj.data.transform(Matrix.Scale(scale, 4))
armature.data.transform(Matrix.Scale(scale, 4))
# Pose translations are stored in Blender units; scale every keyed location so IK
# targets, pelvis motion and the authored actions all map to the new skeleton.
scaled_locations = 0
for action in bpy.data.actions:
    for fcurve in action.fcurves:
        if not fcurve.data_path.endswith(".location"):
            continue
        for point in fcurve.keyframe_points:
            point.co[1] *= scale
            point.handle_left[1] *= scale
            point.handle_right[1] *= scale
        fcurve.update()
        scaled_locations += 1
REPORT["scaledLocationCurves"] = scaled_locations

joined = join_meshes(armature)

# --------------------------------------------------------------------------
# Materials: rebuild node trees from the packed images
# --------------------------------------------------------------------------
def image_by_name(name):
    image = bpy.data.images.get(name)
    if image is None:
        fail(f"packed image missing: {name}")
    return image


def build_material(material_name):
    material = bpy.data.materials.get(material_name)
    if material is None:
        fail(f"material missing: {material_name}")
    material.use_nodes = True
    tree = material.node_tree
    tree.nodes.clear()
    output = tree.nodes.new("ShaderNodeOutputMaterial")
    output.location = (400, 0)
    principled = tree.nodes.new("ShaderNodeBsdfPrincipled")
    principled.location = (100, 0)
    principled.inputs["Metallic"].default_value = 0.0
    principled.inputs["Roughness"].default_value = 0.62
    tree.links.new(principled.outputs["BSDF"], output.inputs["Surface"])
    diffuse_name, normal_name = MATERIAL_TEXTURES.get(material_name, (None, None))
    if diffuse_name is not None:
        diffuse = tree.nodes.new("ShaderNodeTexImage")
        diffuse.location = (-450, 150)
        diffuse.image = image_by_name(diffuse_name)
        diffuse.image.colorspace_settings.name = "sRGB"
        tree.links.new(diffuse.outputs["Color"], principled.inputs["Base Color"])
        if normal_name is not None:
            normal_image = tree.nodes.new("ShaderNodeTexImage")
            normal_image.location = (-450, -150)
            normal_image.image = image_by_name(normal_name)
            normal_image.image.colorspace_settings.name = "Non-Color"
            normal_map = tree.nodes.new("ShaderNodeNormalMap")
            normal_map.location = (-150, -150)
            tree.links.new(normal_image.outputs["Color"], normal_map.inputs["Color"])
            tree.links.new(normal_map.outputs["Normal"], principled.inputs["Normal"])
    else:
        # Eye material: no dedicated map in the source. Dark glossy bead.
        principled.inputs["Base Color"].default_value = (0.015, 0.008, 0.004, 1.0)
        principled.inputs["Roughness"].default_value = 0.12
    material.use_backface_culling = True
    return material


for material_name in ("Body", "Head", "Antlers", "Eye"):
    build_material(material_name)
# Drop every other material (ground plane Material.001, unused duplicates).
for material in list(bpy.data.materials):
    if material.name not in MATERIAL_TEXTURES:
        bpy.data.materials.remove(material, do_unlink=True)
# Enforce the texture edge policy and keep everything packed.
for image in list(bpy.data.images):
    if image.size[0] == 0 or image.size[1] == 0:
        continue
    if max(image.size) > MAX_TEXTURE_EDGE:
        factor = MAX_TEXTURE_EDGE / max(image.size)
        image.scale(max(1, round(image.size[0] * factor)), max(1, round(image.size[1] * factor)))
        warning(f"resized {image.name}")
    if image.packed_file is None and image.source == "FILE":
        image.pack()
REPORT["materials"] = [
    {
        "name": material.name,
        "nodes": sorted(node.type for node in material.node_tree.nodes) if material.use_nodes else [],
        "double_sided": not material.use_backface_culling
    }
    for material in bpy.data.materials
]
REPORT["images"] = [{"name": image.name, "size": list(image.size), "packed": image.packed_file is not None} for image in bpy.data.images if image.size[0] > 0]

# Keep one render UV set; the source's Projection1/2 layers are authoring data.
uv_names = [layer.name for layer in joined.data.uv_layers]
keep_uv = "UVMap" if "UVMap" in uv_names else (uv_names[0] if uv_names else None)
for name in uv_names:
    if name == keep_uv:
        continue
    layer = joined.data.uv_layers.get(name)
    if layer is not None:
        joined.data.uv_layers.remove(layer)

# --------------------------------------------------------------------------
# Bake IK actions -> FK, then remove constraints
# --------------------------------------------------------------------------
scene = bpy.context.scene
ad = armature.animation_data or armature.animation_data_create()
for track in list(ad.nla_tracks):
    ad.nla_tracks.remove(track)
ad.action = None

activate(armature)
bpy.ops.object.mode_set(mode="POSE")
bpy.ops.pose.select_all(action="SELECT")
# Quaternion channels make sign-folding loop closure well-defined for baked
# actions; Euler keys can wrap numerically even when the pose matches.
for pose_bone in armature.pose.bones:
    pose_bone.rotation_mode = "QUATERNION"

baked = {}
for source_name, clip_name in KEEP_ACTIONS.items():
    action = bpy.data.actions.get(source_name)
    if action is None:
        fail(f"source action missing: {source_name}")
    lib_blender.reset_pose(armature)
    ad.action = action
    if getattr(ad, "action_slot", None) is None and len(getattr(action, "slots", [])) > 0:
        ad.action_slot = action.slots[0]
    start, end = action.frame_range
    bpy.ops.nla.bake(
        frame_start=int(start),
        frame_end=int(end),
        step=1,
        only_selected=False,
        visual_keying=True,
        clear_constraints=False,
        clear_parents=False,
        use_current_action=False,
        clean_curves=False,
        bake_types={"POSE"},
        channel_types={"LOCATION", "ROTATION", "SCALE"},
    )
    baked_action = armature.animation_data.action
    baked_action.name = f"Baked_{clip_name}"
    baked_action.use_fake_user = True
    baked[clip_name] = baked_action
    REPORT.setdefault("bake", {})[clip_name] = {
        "source": source_name,
        "frameRange": [start, end],
        "fcurves": len(baked_action.fcurves)
    }

# Constraints served their purpose; FK actions must evaluate without them.
removed_constraints = 0
for pose_bone in armature.pose.bones:
    for constraint in list(pose_bone.constraints):
        pose_bone.constraints.remove(constraint)
        removed_constraints += 1
bpy.ops.object.mode_set(mode="OBJECT")
REPORT["removedConstraints"] = removed_constraints
# Delete every source action (including duplicate takes/Die/Stand) now that the
# four kept clips are baked.
for action in list(bpy.data.actions):
    if action not in baked.values() and action.name != "Walk":
        bpy.data.actions.remove(action)
# Final clip names must be exactly the recipe names; baked actions were named
# Baked_* only to avoid colliding with the source takes while baking.
for clip_name, action in baked.items():
    action.name = clip_name

# --------------------------------------------------------------------------
# Author the missing Walk (original CC0 work, no 0 A.D. retarget)
# --------------------------------------------------------------------------
def local_rotation(degrees_x=0.0, degrees_y=0.0, degrees_z=0.0):
    return Euler((math.radians(degrees_x), math.radians(degrees_y), math.radians(degrees_z)), "XYZ").to_quaternion()


# Lateral-sequence quadruped walk: left-hind, left-front, right-hind, right-front
# offset by a quarter cycle. Angles are deliberately modest; the ground clamp
# below removes any hoof dip and the render step checks the silhouette.
LEG_PHASES = {
    "Frontleg_L": 0.25,
    "Frontleg_R": 0.75,
    "Backleg_L": 0.0,
    "Backleg_R": 0.5
}
SWING_DEG = 16.0
KNEE_DEG = 14.0
HOOF_DEG = 8.0

walk = bpy.data.actions.new("Walk")
walk.use_fake_user = True
lib_blender.reset_pose(armature)
ad.action = walk
if getattr(ad, "action_slot", None) is None and len(getattr(walk, "slots", [])) > 0:
    ad.action_slot = walk.slots[0]
for pose_bone in armature.pose.bones:
    pose_bone.rotation_mode = "QUATERNION"

key_frames = list(range(0, WALK_FRAMES + 1, 4))
for frame in key_frames:
    phase = (frame / WALK_FRAMES) % 1.0
    scene.frame_set(frame)
    lib_blender.reset_pose(armature)
    for leg, offset in LEG_PHASES.items():
        cycle = 2.0 * math.pi * (phase + offset)
        swing = SWING_DEG * math.sin(cycle)
        knee = KNEE_DEG * max(0.0, math.sin(cycle + math.pi / 2))  # flex during swing
        hoof = -HOOF_DEG * max(0.0, math.sin(cycle))               # keep hoof level
        upper = armature.pose.bones.get(leg)
        middle = armature.pose.bones.get(f"{leg}.001")
        lower = armature.pose.bones.get(f"{leg}.002")
        if upper is not None:
            upper.rotation_quaternion = local_rotation(degrees_x=swing)
            upper.keyframe_insert("rotation_quaternion", frame=frame)
        if middle is not None:
            middle.rotation_quaternion = local_rotation(degrees_x=knee)
            middle.keyframe_insert("rotation_quaternion", frame=frame)
        if lower is not None:
            lower.rotation_quaternion = local_rotation(degrees_x=hoof)
            lower.keyframe_insert("rotation_quaternion", frame=frame)
    # Body sway: hips yaw one way, spine counter-yaw, head nods twice per stride.
    hip = armature.pose.bones.get("Hip")
    if hip is not None:
        hip.rotation_quaternion = local_rotation(degrees_z=2.5 * math.sin(2 * math.pi * phase))
        hip.keyframe_insert("rotation_quaternion", frame=frame)
    spine = armature.pose.bones.get("Backbone")
    if spine is not None:
        spine.rotation_quaternion = local_rotation(degrees_z=-1.8 * math.sin(2 * math.pi * phase))
        spine.keyframe_insert("rotation_quaternion", frame=frame)
    head = armature.pose.bones.get("Head")
    if head is not None:
        head.rotation_quaternion = local_rotation(degrees_x=1.5 * math.sin(4 * math.pi * phase))
        head.keyframe_insert("rotation_quaternion", frame=frame)
    for ear in ("Head_L.001", "Head_R.001"):
        pose_bone = armature.pose.bones.get(ear)
        if pose_bone is not None:
            pose_bone.rotation_quaternion = local_rotation(degrees_x=2.0 * math.sin(2 * math.pi * phase + 0.7))
            pose_bone.keyframe_insert("rotation_quaternion", frame=frame)
# Cyclic extrapolation is unnecessary: first and last keys are identical and the
# loop closure below proves it on the exported bytes.
# LINEAR keys: the exporter would otherwise write CUBICSPLINE quaternion
# tangents, and the authored gait's first/last quaternion tangents are zero.
# Linear is exact and keeps the exported sampler identical to the verified pose.
for fcurve in walk.fcurves:
    for point in fcurve.keyframe_points:
        point.interpolation = "LINEAR"
    fcurve.update()
baked["Walk"] = walk
REPORT["walk"] = {
    "frames": WALK_FRAMES,
    "fps": WALK_FPS,
    "keyFrames": key_frames,
    "phases": LEG_PHASES,
    "amplitudes": {"swingDeg": SWING_DEG, "kneeDeg": KNEE_DEG, "hoofDeg": HOOF_DEG},
    "mode": "authored",
    "license": "CC0 (original procedural animation on the CC0 rig)"
}

# --------------------------------------------------------------------------
# Ground clamp + loop seams (all roster clips)
# --------------------------------------------------------------------------
lib_blender.mute_nla(armature, True)
ground_report = {}
for clip_name, action in baked.items():
    ground_report[clip_name] = lib_blender.clamp_action_to_ground(armature, [joined], action, {})
REPORT["groundClamp"] = ground_report
REPORT["loopSeamFixes"] = lib_blender.close_loop_seams(list(baked.values()), LOOP_CLIPS)
REPORT["groundVerification"] = {
    clip_name: lib_blender.verify_action_ground(armature, [joined], action)
    for clip_name, action in baked.items()
}
lib_blender.mute_nla(armature, False)
lib_blender.reset_pose(armature)

# --------------------------------------------------------------------------
# NLA tracks (one per clip) + export
# --------------------------------------------------------------------------
ad.action = None
for track in list(ad.nla_tracks):
    ad.nla_tracks.remove(track)
for clip_name, action in baked.items():
    track = ad.nla_tracks.new()
    track.name = clip_name
    strip = track.strips.new(clip_name, int(action.frame_range[0]), action)
    strip.name = clip_name
# Scene fps controls source timing; the exporter uses action frame ranges.
scene.render.fps = WALK_FPS
scene.frame_start = 0
scene.frame_end = max(int(action.frame_range[1]) for action in baked.values())

bounds = lib_blender.world_bounds([joined]) if hasattr(lib_blender, "world_bounds") else None
if bounds is None:
    low = Vector((math.inf, math.inf, math.inf))
    high = Vector((-math.inf, -math.inf, -math.inf))
    for vertex in joined.data.vertices:
        point = joined.matrix_world @ vertex.co
        for axis in range(3):
            low[axis] = min(low[axis], point[axis])
            high[axis] = max(high[axis], point[axis])
    bounds = {"min": [round(v, 5) for v in low], "max": [round(v, 5) for v in high]}
REPORT["bounds"] = bounds

activate(joined)
armature.select_set(True)
bpy.context.view_layer.objects.active = joined
bpy.ops.export_scene.gltf(
    filepath=OUTPUT,
    export_format="GLB",
    use_selection=True,
    export_apply=False,
    export_yup=True,
    export_animations=True,
    export_animation_mode="ACTIONS",
    export_force_sampling=False,
    export_optimize_animation_size=True,
    export_anim_slide_to_zero=True,
    export_reset_pose_bones=True,
    export_anim_single_armature=True,
    export_skins=True,
    export_def_bones=False,
    export_all_influences=False,
    export_tangents=True,
    export_attributes=False,
    export_vertex_color="MATERIAL",
    export_all_vertex_colors=False,
    export_morph=False,
    export_image_format="AUTO",
    export_jpeg_quality=85,
    export_materials="EXPORT",
    export_cameras=False,
    export_lights=False,
    export_extras=False,
    export_frame_range=False,
    export_frame_step=1,
)

REPORT["actions"] = sorted(action.name for action in bpy.data.actions)
REPORT["joined"] = {
    "name": joined.name,
    "tris": tris_of(joined),
    "vertices": len(joined.data.vertices),
    "materials": [material.name if material else None for material in joined.data.materials],
    "vertex_groups": len(joined.vertex_groups),
    "uv_layers": [layer.name for layer in joined.data.uv_layers]
}
REPORT["bytes"] = os.path.getsize(OUTPUT)
REPORT["elapsedSeconds"] = round(time.perf_counter() - START, 2)
with open(REPORT_PATH, "w", encoding="utf-8") as handle:
    json.dump(REPORT, handle, indent=1)
print("T37_ELK_DONE", json.dumps({"output": OUTPUT, "tris": REPORT["joined"]["tris"], "bytes": REPORT["bytes"]}), flush=True)
