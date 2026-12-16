"""Optimize one vinish GLB for real-time wasm/WebGL2 (T37).

Run through `build.ts --optimize`, never directly:

    yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --optimize --species bay-horse

Why Blender instead of a byte-level rewriter: the sources are already glTF 2.0
with skins, NLA-style clips and embedded JPEG textures; Blender's importer/
exporter is the only local tool that can decimate a *skinned* mesh while keeping
vertex groups, material slots, UVs and every action intact. The script records a
JSON report next to the output so the TypeScript verifier can compare exported
bytes with what Blender actually did.

Decimation policy:
  - split each mesh object by material so tiny detail parts (eyes, claws, teeth,
    hooves) can be preserved while the organic body/hair is reduced;
  - objects above SMALL_PART_TRIS are decimated, the rest kept verbatim;
  - the large-object budget is distributed by sqrt(triangle count): a 50k mane
    and a 46k coat get comparable budgets instead of the coat eating everything;
  - no object is upscaled (ratio <= 1).

Normalisation: the vinish sources are already metres, Y-up on export, +Z
forward, origin on the ground and identity roots. The script asserts those
assumptions instead of silently rotating/scaling, because a hidden axis fix
would invalidate the animation envelopes and the assembly descriptor bounds.
"""

import argparse
import json
import math
import os
import sys
import time

import bpy
from mathutils import Matrix, Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import lib_blender

ARGV = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
PARSER = argparse.ArgumentParser()
PARSER.add_argument("--input", required=True, help="optimize manifest written by build.ts")
ARGS = PARSER.parse_args(ARGV)

with open(ARGS.input, "r", encoding="utf-8") as handle:
    INPUT = json.load(handle)

SPECIES = INPUT["id"]
SOURCE = INPUT["source"]
OUTPUT = INPUT["output"]
REPORT_PATH = INPUT["report"]
TARGET_TRIS = int(INPUT["targetTris"])
MAX_TEXTURE_EDGE = int(INPUT["maxTextureEdge"])
EXPECTED_CLIPS = list(INPUT.get("clips", []))

SMALL_PART_TRIS = 3500
MIN_RATIO = 0.12
# Per-material overrides are intentionally not hard-coded: the allocation below
# already protects small parts, and visual evidence decides whether a species
# needs a hand-tuned budget. Keeping the rule generic makes the pipeline reusable.

REPORT = {
    "schema": "animal-blender-optimize/v1",
    "species": SPECIES,
    "source": SOURCE,
    "output": OUTPUT,
    "targetTris": TARGET_TRIS,
    "objects": [],
    "materials": [],
    "images": [],
    "actions": [],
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


def tris_of(obj):
    if obj.type != "MESH":
        return 0
    return sum(len(poly.vertices) - 2 for poly in obj.data.polygons)


def mesh_objects():
    return [obj for obj in bpy.context.scene.objects if obj.type == "MESH" and not obj.hide_render and not obj.name.startswith("Icosphere")]


def activate(obj):
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj


def world_bounds(objects):
    low = Vector((math.inf, math.inf, math.inf))
    high = Vector((-math.inf, -math.inf, -math.inf))
    for obj in objects:
        for vertex in obj.data.vertices:
            point = obj.matrix_world @ vertex.co
            for axis in range(3):
                low[axis] = min(low[axis], point[axis])
                high[axis] = max(high[axis], point[axis])
    return {"min": [round(v, 5) for v in low], "max": [round(v, 5) for v in high]}


# --------------------------------------------------------------------------
# Load
# --------------------------------------------------------------------------
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.import_scene.gltf(filepath=SOURCE)

# The glTF importer creates a hidden Icosphere as the armature's custom bone
# display shape. It is not part of the asset and would add 80 tris to the export.
for obj in list(bpy.context.scene.objects):
    if obj.name.startswith("Icosphere"):
        bpy.data.objects.remove(obj, do_unlink=True)

armature = next((obj for obj in bpy.context.scene.objects if obj.type == "ARMATURE"), None)
if armature is None:
    fail("no armature imported")
meshes = mesh_objects()
if not meshes:
    fail("no mesh imported")

REPORT["source_bounds"] = world_bounds(meshes)
REPORT["source_tris"] = sum(tris_of(obj) for obj in meshes)
REPORT["armature"] = {
    "name": armature.name,
    "bones": len(armature.data.bones),
    "location": [round(v, 6) for v in armature.location],
    "rotation": [round(v, 6) for v in armature.rotation_euler],
    "scale": [round(v, 6) for v in armature.scale]
}

# Identity root is part of the roster contract. Rather than repairing silently,
# stop and let the recipe change if a future source is authored differently.
if any(abs(v) > 1e-5 for v in armature.location):
    fail(f"source armature is not at the origin: {list(armature.location)}")
if any(abs(v) > 1e-5 for v in armature.rotation_euler):
    fail(f"source armature is rotated: {list(armature.rotation_euler)}")
if any(abs(v - 1.0) > 1e-5 for v in armature.scale):
    fail(f"source armature is scaled: {list(armature.scale)}")

# --------------------------------------------------------------------------
# Split by material so small detail parts survive decimation
# --------------------------------------------------------------------------
source_meshes = list(meshes)
for obj in source_meshes:
    activate(obj)
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.separate(type="MATERIAL")
    bpy.ops.object.mode_set(mode="OBJECT")

meshes = mesh_objects()
REPORT["split_parts"] = [
    {
        "name": obj.name,
        "tris": tris_of(obj),
        "materials": [slot.material.name if slot.material else None for slot in obj.material_slots],
        "vertex_groups": len(obj.vertex_groups)
    }
    for obj in meshes
]

# --------------------------------------------------------------------------
# Decimate large parts, preserve small details
# --------------------------------------------------------------------------
small_parts = [obj for obj in meshes if tris_of(obj) <= SMALL_PART_TRIS]
large_parts = [obj for obj in meshes if tris_of(obj) > SMALL_PART_TRIS]
small_tris = sum(tris_of(obj) for obj in small_parts)
large_tris = sum(tris_of(obj) for obj in large_parts)
budget = max(TARGET_TRIS - small_tris, int(large_tris * MIN_RATIO))
weight_total = sum(math.sqrt(tris_of(obj)) for obj in large_parts)

REPORT["allocation"] = {
    "smallParts": [obj.name for obj in small_parts],
    "smallTris": small_tris,
    "largeTris": large_tris,
    "largeBudget": budget
}

for obj in meshes:
    before = tris_of(obj)
    ratio = 1.0
    if obj in large_parts:
        weight = math.sqrt(before) / weight_total if weight_total > 0 else 0
        part_budget = budget * weight
        ratio = max(MIN_RATIO, min(1.0, part_budget / max(before, 1)))
        if ratio < 0.999:
            activate(obj)
            modifier = obj.modifiers.new(name="T37_Decimate", type="DECIMATE")
            modifier.decimate_type = "COLLAPSE"
            modifier.ratio = ratio
            # Triangulate during collapse so exported primitives stay triangles
            # and the budget in the verifier matches Blender's count exactly.
            modifier.use_collapse_triangulate = True
            bpy.ops.object.modifier_apply(modifier=modifier.name)
    # Preserve smooth shading with angle-based sharp edges: the source used
    # custom split normals, and decimation invalidates them. Recomputing avoids
    # faceted fur while keeping hooves/beaks crisp.
    activate(obj)
    bpy.ops.mesh.customdata_custom_splitnormals_clear()
    bpy.ops.object.shade_smooth_by_angle(angle=math.radians(40))
    after = tris_of(obj)
    REPORT["objects"].append({
        "name": obj.name,
        "materials": [slot.material.name if slot.material else None for slot in obj.material_slots],
        "before": before,
        "after": after,
        "ratio": round(ratio, 4)
    })

# Join back into one skinned mesh to keep a single primitive set per material and
# one skin node. Joining after decimation is safe because every part carries the
# same armature modifier and identically named vertex groups.
meshes = mesh_objects()
if len(meshes) > 1:
    bpy.ops.object.select_all(action="DESELECT")
    for obj in meshes:
        obj.select_set(True)
    active = max(meshes, key=tris_of)
    bpy.context.view_layer.objects.active = active
    bpy.ops.object.join()
    joined = bpy.context.view_layer.objects.active
else:
    joined = meshes[0]
joined.name = f"{SPECIES}_Body"
REPORT["joined"] = {
    "name": joined.name,
    "tris": tris_of(joined),
    "vertices": len(joined.data.vertices),
    "materials": [slot.material.name if slot.material else None for slot in joined.material_slots],
    "vertex_groups": len(joined.vertex_groups),
    "modifiers": [(modifier.type, modifier.name) for modifier in joined.modifiers],
    "uv_layers": [layer.name for layer in joined.data.uv_layers],
    "color_attributes": [(attribute.name, attribute.domain, attribute.data_type) for attribute in joined.data.color_attributes]
}
if len(joined.data.materials) != len(set(material.name for material in joined.data.materials if material)):
    warning("duplicate material slots after join")

# Remove projection UV layers the source carries for authoring; only the render
# UV set is referenced by the PBR materials and the exporter would ship dead data.
uv_layers = list(joined.data.uv_layers)
keep_uv = next((layer.name for layer in uv_layers if layer.name == "UVMap"), uv_layers[0].name if uv_layers else None)
for layer in uv_layers:
    if layer.name != keep_uv:
        joined.data.uv_layers.remove(layer)

# --------------------------------------------------------------------------
# Textures: enforce the 512-1K policy, keep them packed
# --------------------------------------------------------------------------
for image in bpy.data.images:
    if image.size[0] == 0 or image.size[1] == 0:
        continue
    edge = max(image.size)
    if edge > MAX_TEXTURE_EDGE:
        scale_factor = MAX_TEXTURE_EDGE / edge
        target = (max(1, round(image.size[0] * scale_factor)), max(1, round(image.size[1] * scale_factor)))
        image.scale(target[0], target[1])
        warning(f"resized {image.name} to {target[0]}x{target[1]}")
    if image.packed_file is None and image.source == "FILE":
        try:
            image.pack()
        except RuntimeError:
            warning(f"could not pack image {image.name}")
    REPORT["images"].append({
        "name": image.name,
        "size": [image.size[0], image.size[1]],
        "packed": image.packed_file is not None,
        "colorspace": image.colorspace_settings.name
    })

# --------------------------------------------------------------------------
# Materials: plain PBR, keep alpha/double-sided policy, drop clearcoat extension
# --------------------------------------------------------------------------
for material in bpy.data.materials:
    if not material.use_nodes or material.node_tree is None:
        warning(f"material {material.name} has no node tree")
        continue
    principled = next((node for node in material.node_tree.nodes if node.type == "BSDF_PRINCIPLED"), None)
    if principled is None:
        warning(f"material {material.name} has no Principled BSDF")
        continue
    # Vinish materials carry a subtle clearcoat exported as
    # KHR_materials_clearcoat. Zeroing the coat keeps the look close while
    # requiring no material extension in the runtime.
    # Zero the coat AND restore its other channels to defaults: the exporter
    # writes KHR_materials_clearcoat if *any* coat input differs, even when the
    # factor is zero. A zero-factor coat is then stripped byte-level in TS.
    for socket_name in ("Coat Weight", "Clearcoat"):
        socket = principled.inputs.get(socket_name)
        if socket is not None:
            socket.default_value = 0.0
    for socket_name, default in (("Coat Roughness", 0.5), ("Coat IOR", 1.5)):
        socket = principled.inputs.get(socket_name)
        if socket is not None:
            socket.default_value = default
    coat_tint = principled.inputs.get("Coat Tint")
    if coat_tint is not None:
        coat_tint.default_value = (1.0, 1.0, 1.0, 1.0)
    # Normal maps must stay bound; record their strength for the verifier.
    normal_node = next((node for node in material.node_tree.nodes if node.type == "NORMAL_MAP"), None)
    REPORT["materials"].append({
        "name": material.name,
        "blend_method": getattr(material, "blend_method", None),
        "backface_culling": material.use_backface_culling,
        "normal_strength": normal_node.inputs["Strength"].default_value if normal_node else None,
        "coat_zeroed": True,
        "nodes": sorted(node.type for node in material.node_tree.nodes)
    })

# --------------------------------------------------------------------------
# Ground contact + actions
# --------------------------------------------------------------------------
bounds = world_bounds([joined])
if abs(bounds["min"][2]) > 0.005:
    delta = -bounds["min"][2]
    warning(f"shifting geometry {delta:.4f} m to ground level")
    joined.data.transform(Matrix.Translation((0.0, 0.0, delta)))
    armature.data.transform(Matrix.Translation((0.0, 0.0, delta)))
    bounds = world_bounds([joined])
REPORT["output_bounds"] = bounds

actions = sorted(action.name for action in bpy.data.actions)
REPORT["actions"] = actions
missing = [name for name in EXPECTED_CLIPS if name not in actions]
if missing:
    fail(f"missing actions after import: {missing}; present: {actions}")
# Ground clamp: for every non-airborne clip, lift the pelvis per frame so the
# lowest evaluated skinned vertex never sinks below Z=0. Source clips are not
# perfectly planted (bay horse Rear sinks 40 cm, most walks 1-6 cm); this is an
# authored correction, not a re-rig, and it never moves the root horizontally.
airborne_clips = set(INPUT.get("airborneClips", []))
lib_blender.mute_nla(armature, True)
ground_report = {}
for action in bpy.data.actions:
    if action.name in airborne_clips:
        continue
    ground_report[action.name] = lib_blender.clamp_action_to_ground(armature, [joined], action, {})
REPORT["groundClamp"] = ground_report

# Close loop seams after clamping: the pelvis lift becomes part of the loop and
# the last key must return to the first exactly.
loop_clips = set(INPUT.get("loopClips", []))
REPORT["loopSeamFixes"] = lib_blender.close_loop_seams(bpy.data.actions, loop_clips)

# Post-correction ground check at a coarse frame sample (full check runs in TS on
# the exported bytes). NLA stays muted here so each action is measured alone.
REPORT["groundVerification"] = {}
for action in bpy.data.actions:
    if action.name in airborne_clips:
        continue
    REPORT["groundVerification"][action.name] = lib_blender.verify_action_ground(armature, [joined], action)
bpy.context.scene.frame_set(0)
lib_blender.mute_nla(armature, False)
lib_blender.reset_pose(armature)

if armature.animation_data is not None:
    # One action is active on import and also present as an NLA strip. Clear the
    # active assignment so ACTIONS=1 exports exactly one clip per action name.
    armature.animation_data.action = None
    REPORT["nla_tracks"] = [(track.name, [strip.name for strip in track.strips]) for track in armature.animation_data.nla_tracks]

# Scene range is not used (export_frame_range=False), but pin a deterministic
# fps so sampled exports are stable across Blender defaults.
bpy.context.scene.render.fps = 24

# --------------------------------------------------------------------------
# Export
# --------------------------------------------------------------------------
bpy.ops.object.select_all(action="DESELECT")
joined.select_set(True)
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

REPORT["bytes"] = os.path.getsize(OUTPUT)
REPORT["elapsedSeconds"] = round(time.perf_counter() - START, 2)
with open(REPORT_PATH, "w", encoding="utf-8") as handle:
    json.dump(REPORT, handle, indent=1)
print("T37_OPTIMIZE_DONE", json.dumps({"output": OUTPUT, "tris": REPORT["joined"]["tris"], "bytes": REPORT["bytes"]}), flush=True)
