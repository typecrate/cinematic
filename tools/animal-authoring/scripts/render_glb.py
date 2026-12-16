"""Render visual/animation evidence from the exported animal GLBs (T37).

Run through `build.ts --render`:

    yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --render

The script re-imports the *shipped* GLB (not the authoring scene) into an empty
Blender scene, mutes the imported NLA stack, assigns one action at a time and
renders two frames per requested clip onto a neutral ground plane. That proves
geometry, materials, textures, rig and clips by themselves. Cameras, lights and
the ground plane exist only in this evidence scene and are never exported.

The manifest (`Temp/t37/tmp/render.json`) is produced from the verified clip
durations, so frames always land inside the measured clip. Bounds are evaluated
per clip for framing (flight clips rise well above the idle ground pose).
"""

import argparse
import json
import math
import os
import sys
import time

import bpy
import numpy as np
from mathutils import Vector

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import lib_blender

ARGV = sys.argv[sys.argv.index("--") + 1:] if "--" in sys.argv else []
PARSER = argparse.ArgumentParser()
PARSER.add_argument("--input", required=True, help="render manifest written by build.ts")
ARGS = PARSER.parse_args(ARGV)

with open(ARGS.input, "r", encoding="utf-8") as handle:
    INPUT = json.load(handle)

RENDERS = INPUT["rendersDir"]
REPORT_PATH = INPUT.get("reportPath", os.path.join(RENDERS, "render-report.json"))
FPS = int(INPUT.get("fps", 24))
os.makedirs(RENDERS, exist_ok=True)
REPORT = {"renders": [], "warnings": [], "errors": [], "files": []}
START = time.perf_counter()


def warning(message):
    REPORT["warnings"].append(message)
    print("T37_RENDER_WARNING", message, flush=True)


def fail(message):
    REPORT["errors"].append(message)
    print("T37_RENDER_ERROR", message, flush=True)
    raise RuntimeError(message)


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def import_glb(path):
    bpy.ops.import_scene.gltf(filepath=path)
    imported = list(bpy.context.scene.objects)
    # The importer's hidden Icosphere is the armature's custom bone display
    # shape; it must never cast a shadow or appear in the evidence frame.
    for obj in imported:
        if obj.name.startswith("Icosphere"):
            obj.hide_render = True
            obj.hide_set(True)
    return imported


def mesh_objects(objects):
    return [obj for obj in objects if obj.type == "MESH" and not obj.hide_render and not obj.name.startswith("Icosphere")]


def evaluated_bounds(objects):
    low = np.array([math.inf, math.inf, math.inf])
    high = np.array([-math.inf, -math.inf, -math.inf])
    depsgraph = bpy.context.evaluated_depsgraph_get()
    for obj in objects:
        evaluated = obj.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        try:
            count = len(mesh.vertices)
            coordinates = np.empty(count * 3, dtype=np.float64)
            mesh.vertices.foreach_get("co", coordinates)
            coordinates = coordinates.reshape((count, 3))
            matrix = np.array(evaluated.matrix_world, dtype=np.float64)
            world = coordinates @ matrix[:3, :3].T + matrix[:3, 3]
            low = np.minimum(low, world.min(axis=0))
            high = np.maximum(high, world.max(axis=0))
        finally:
            evaluated.to_mesh_clear()
    return Vector(low.tolist()), Vector(high.tolist())


def look_at(camera, target):
    direction = target - camera.location
    camera.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()


def build_stage(bounds_min, bounds_max):
    """Neutral evidence stage: ground plane, sky, sun and fill light."""
    center = (bounds_min + bounds_max) * 0.5
    size = max(1.0, max(bounds_max - bounds_min))
    scene = bpy.context.scene
    scene.render.engine = "BLENDER_EEVEE_NEXT"
    scene.render.resolution_x = 640
    scene.render.resolution_y = 640
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.film_transparent = False
    scene.view_settings.view_transform = "Standard"
    scene.eevee.taa_render_samples = 24
    world = bpy.data.worlds.new("T37World")
    world.use_nodes = True
    background = world.node_tree.nodes["Background"]
    background.inputs["Color"].default_value = (0.32, 0.34, 0.38, 1.0)
    background.inputs["Strength"].default_value = 0.7
    scene.world = world
    bpy.ops.mesh.primitive_plane_add(size=size * 12, location=(center.x, center.y, 0.0))
    ground = bpy.context.active_object
    ground.name = "T37Ground"
    material = bpy.data.materials.new("T37Ground")
    material.use_nodes = True
    principled = material.node_tree.nodes.get("Principled BSDF")
    principled.inputs["Base Color"].default_value = (0.22, 0.23, 0.24, 1.0)
    principled.inputs["Roughness"].default_value = 0.92
    ground.data.materials.append(material)
    bpy.ops.object.light_add(type="SUN", location=(center.x + size, center.y - size, size * 3))
    sun = bpy.context.active_object
    sun.data.energy = 3.0
    sun.data.angle = math.radians(8)
    sun.rotation_euler = (math.radians(52), 0.0, math.radians(35))
    bpy.ops.object.light_add(type="AREA", location=(center.x - size * 1.6, center.y - size * 1.2, size * 1.6))
    fill = bpy.context.active_object
    fill.data.energy = 120.0
    fill.data.size = size * 3
    look_at(fill, center)
    bpy.ops.object.camera_add(location=(center.x + size * 1.1, center.y - size * 1.5, center.z + size * 0.75))
    camera = bpy.context.active_object
    camera.data.lens = 55
    camera.data.angle = math.radians(38)
    look_at(camera, center)
    scene.camera = camera
    return camera


def frame_camera(camera, bounds_min, bounds_max, front_sign=-1.0):
    center = (bounds_min + bounds_max) * 0.5
    extent = max(0.35, max(bounds_max - bounds_min))
    camera.location = center + Vector((extent * 1.05, front_sign * extent * 1.55, extent * 0.62))
    look_at(camera, center)


def render_clip(species, objects, armature, clip, frames, camera, out_dir):
    action = bpy.data.actions.get(clip["name"])
    if action is None:
        fail(f"{species['id']}: action {clip['name']} missing after import; have {[a.name for a in bpy.data.actions]}")
    lib_blender.mute_nla(armature, True)
    lib_blender.reset_pose(armature)
    lib_blender.action_slot_assign(armature, action)
    for index, seconds in enumerate(frames):
        frame = seconds * FPS
        bpy.context.scene.frame_set(int(math.floor(frame)), subframe=frame - math.floor(frame))
        low, high = evaluated_bounds(objects)
        frame_camera(camera, low, high, float(species.get("frontSign", -1.0)))
        path = os.path.join(out_dir, f"{clip['name']}-f{index}.png")
        bpy.context.scene.render.filepath = path
        bpy.ops.render.render(write_still=True)
        REPORT["renders"].append({
            "species": species["id"],
            "clip": clip["name"],
            "kind": clip.get("kind", "clip"),
            "index": index,
            "timeS": round(seconds, 4),
            "blendFrame": round(frame, 3),
            "path": path,
            "bytes": os.path.getsize(path),
            "bounds": {"min": [round(v, 4) for v in low], "max": [round(v, 4) for v in high]}
        })
        print("T37_RENDER", species["id"], clip["name"], index, round(seconds, 3), flush=True)


for species in INPUT["species"]:
    reset_scene()
    path = species["path"]
    if not os.path.exists(path):
        fail(f"missing GLB: {path}")
    imported = import_glb(path)
    armature = next((obj for obj in imported if obj.type == "ARMATURE"), None)
    objects = mesh_objects(imported)
    if armature is None or not objects:
        fail(f"{species['id']}: no armature/mesh imported")
    out_dir = os.path.join(RENDERS, species["id"])
    os.makedirs(out_dir, exist_ok=True)
    # Stage once per species using the union of requested clip bounds at their
    # first frame; frame_camera re-fits per rendered frame afterwards.
    low = Vector((math.inf, math.inf, math.inf))
    high = Vector((-math.inf, -math.inf, -math.inf))
    for clip in species["clips"]:
        action = bpy.data.actions.get(clip["name"])
        if action is None:
            fail(f"{species['id']}: action {clip['name']} missing")
        lib_blender.mute_nla(armature, True)
        lib_blender.reset_pose(armature)
        lib_blender.action_slot_assign(armature, action)
        seconds = clip["frames"][0]
        frame = seconds * FPS
        bpy.context.scene.frame_set(int(math.floor(frame)), subframe=frame - math.floor(frame))
        clip_low, clip_high = evaluated_bounds(objects)
        low = Vector((min(low.x, clip_low.x), min(low.y, clip_low.y), min(low.z, clip_low.z)))
        high = Vector((max(high.x, clip_high.x), max(high.y, clip_high.y), max(high.z, clip_high.z)))
    camera = build_stage(low, high)
    REPORT.setdefault("species", []).append({
        "id": species["id"],
        "path": path,
        "bounds": {"min": [round(v, 4) for v in low], "max": [round(v, 4) for v in high]},
        "camera": {"lens": camera.data.lens, "location": [round(v, 4) for v in camera.location]}
    })
    for clip in species["clips"]:
        render_clip(species, objects, armature, clip, clip["frames"], camera, out_dir)

REPORT["elapsedSeconds"] = round(time.perf_counter() - START, 2)
with open(REPORT_PATH, "w", encoding="utf-8") as handle:
    json.dump(REPORT, handle, indent=1)
print("T37_RENDER_DONE", json.dumps({"renders": len(REPORT["renders"]), "errors": len(REPORT["errors"])}), flush=True)
