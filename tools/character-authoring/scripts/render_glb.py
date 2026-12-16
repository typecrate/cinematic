"""Reload exported component GLBs in Blender and render visual evidence.

Run through build.ts, which writes the render manifest:

  yarn vite-node tools/character-authoring/build.ts --render --workspace Temp/t26

Why re-import instead of rendering the authoring scene: the shipped bytes must
prove geometry, embedded textures, materials and armature by themselves. This is
the T21 lesson promoted into the tracked pipeline, including the importer's
hidden Icosphere custom bone shape (excluded from bounds and render).
"""

import argparse
import hashlib
import json
import math
import os
import sys
import time

import bpy
from mathutils import Matrix, Vector

ARGV = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
PARSER = argparse.ArgumentParser()
PARSER.add_argument("--input", required=True, help="render-input.json written by build.ts")
ARGS = PARSER.parse_args(ARGV)

with open(ARGS.input, "r", encoding="utf-8") as handle:
    INPUT = json.load(handle)

RENDERS = INPUT["rendersDir"]
REPORT_PATH = INPUT.get("reportPath", os.path.join(INPUT["outDir"], "render-report.json"))
FRONT_SIGN = float(INPUT.get("frontSign", -1.0))
os.makedirs(RENDERS, exist_ok=True)

REPORT = {"renders": [], "warnings": [], "errors": [], "files": []}
START = time.perf_counter()


def warning(message):
    REPORT["warnings"].append(message)
    print("T23_RENDER_WARNING", message, flush=True)


def fail(message):
    REPORT["errors"].append(message)
    print("T23_RENDER_ERROR", message, flush=True)
    raise RuntimeError(message)


def sha256(path):
    with open(path, "rb") as handle:
        return hashlib.sha256(handle.read()).hexdigest()


def reset_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def import_glb(path):
    bpy.ops.import_scene.gltf(filepath=path)
    imported = list(bpy.context.scene.objects)
    # The glTF importer creates a hidden Icosphere as the armature's custom bone
    # display shape. It must never contribute to bounds or renders.
    for obj in imported:
        if obj.name.startswith("Icosphere"):
            obj.hide_render = True
            obj.hide_set(True)
    return imported


def mesh_objects(objects):
    return [obj for obj in objects if obj.type == "MESH" and not obj.hide_render and not obj.name.startswith("Icosphere")]


def world_bounds(objects):
    low = Vector((math.inf, math.inf, math.inf))
    high = Vector((-math.inf, -math.inf, -math.inf))
    for obj in mesh_objects(objects):
        for vertex in obj.data.vertices:
            point = obj.matrix_world @ vertex.co
            low.x = min(low.x, point.x)
            low.y = min(low.y, point.y)
            low.z = min(low.z, point.z)
            high.x = max(high.x, point.x)
            high.y = max(high.y, point.y)
            high.z = max(high.z, point.z)
    return low, high


def reset_rest_pose(armature):
    """Clear the imported animation state so a still render shows the BIND pose.

    T40 found that the T34 "front / back / three-quarter" stills were not the rest
    pose at all: Blender's glTF importer recreates every glTF animation as an action
    plus an NLA track, and those tracks evaluate on frame 1. The stills therefore
    showed the first frame of whichever clip was active (which is why the knight
    appeared with both fists forward and empty hands). Evidence must show what the
    file's node/default pose is, so this mutes the tracks, drops the active action and
    resets every pose bone basis to identity before the studio renders.
    """
    muted = 0
    active = None
    if armature.animation_data is not None:
        active = armature.animation_data.action.name if armature.animation_data.action else None
        armature.animation_data.action = None
        for track in armature.animation_data.nla_tracks:
            if not track.mute:
                track.mute = True
                muted += 1
    for pose_bone in armature.pose.bones:
        pose_bone.matrix_basis = Matrix.Identity(4)
    bpy.context.view_layer.update()
    return {"mutedTracks": muted, "clearedAction": active, "bonesReset": len(armature.pose.bones)}


def add_studio(bounds_low, bounds_high, backdrop="dark"):
    """Studio floor + world + three area lights.

    `backdrop="dark"` is the T21/T26 look used for the full character stills (dark blue
    world, grey floor). `backdrop="light"` is the T50 component-only look: a mid-grey
    world and lighter floor so dark leather / black plate components silhouette against
    the backdrop instead of vanishing into it (the ranger bracers and the warden's dark
    plate were unreadable on the dark backdrop).
    """
    bpy.ops.mesh.primitive_plane_add(size=8, location=(0, 0, 0))
    floor = bpy.context.active_object
    floor.name = "T23_StudioFloor"
    floor_material = bpy.data.materials.new("T23_Floor")
    floor_material.use_nodes = True
    floor_bsdf = floor_material.node_tree.nodes.get("Principled BSDF")
    light = backdrop == "light"
    floor_color = (0.46, 0.47, 0.5, 1.0) if light else (0.22, 0.23, 0.25, 1.0)
    floor_bsdf.inputs["Base Color"].default_value = floor_color
    floor_bsdf.inputs["Roughness"].default_value = 0.65
    floor.data.materials.append(floor_material)

    world = bpy.data.worlds.new("T23_World")
    bpy.context.scene.world = world
    world.use_nodes = True
    background = world.node_tree.nodes.get("Background")
    world_color = (0.42, 0.44, 0.48, 1.0) if light else (0.055, 0.065, 0.085, 1.0)
    background.inputs["Color"].default_value = world_color
    background.inputs["Strength"].default_value = 1.1 if light else 0.5

    def add_area(name, location, energy, size, color):
        data = bpy.data.lights.new(name, type="AREA")
        data.energy = energy
        data.shape = "DISK"
        data.size = size
        data.color = color
        obj = bpy.data.objects.new(name, data)
        bpy.context.scene.collection.objects.link(obj)
        obj.location = location
        direction = Vector((0, 0, (bounds_low.z + bounds_high.z) / 2)) - obj.location
        obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        return obj

    height = max(0.6, bounds_high.z - bounds_low.z)
    # The light rig keeps the same geometry (key/fill/rim) but lifts fill and rim on the
    # light backdrop: a black plate needs an edge light, not just a brighter world.
    key = 420 if not light else 520
    fill = 150 if not light else 420
    rim = 260 if not light else 520
    add_area("T23_Key", (-1.6, FRONT_SIGN * 2.4, bounds_high.z + 0.9), key, 2.2, (1.0, 0.92, 0.84))
    add_area("T23_Fill", (1.9, FRONT_SIGN * 1.8, bounds_low.z + height * 0.55), fill, 2.0, (0.78, 0.86, 1.0))
    add_area("T23_Rim", (0.4, -FRONT_SIGN * 2.2, bounds_high.z + 0.6), rim, 1.6, (0.92, 0.96, 1.0))


def add_camera():
    camera_data = bpy.data.cameras.new("T23_Camera")
    camera_data.clip_start = 0.01
    camera_data.clip_end = 100.0
    camera = bpy.data.objects.new("T23_Camera", camera_data)
    bpy.context.scene.collection.objects.link(camera)
    bpy.context.scene.camera = camera
    return camera


def aim(camera, location, target, lens):
    camera.location = location
    direction = Vector(target) - Vector(location)
    camera.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    camera.data.lens = lens


def configure_render():
    scene = bpy.context.scene
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.film_transparent = False
    scene.render.image_settings.color_mode = "RGBA"
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "AgX - Medium High Contrast"
    scene.view_settings.exposure = -0.35
    scene.render.engine = "BLENDER_EEVEE_NEXT"
    scene.eevee.taa_render_samples = 64
    scene.eevee.use_raytracing = True
    scene.render.filepath = ""
    return scene


def render_to(scene, name, width, height):
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    path = os.path.join(RENDERS, name)
    scene.render.filepath = path
    start = time.perf_counter()
    try:
        bpy.ops.render.render(write_still=True)
        engine = scene.render.engine
    except Exception as error:  # noqa: BLE001 - headless host may lack a GPU context
        warning(f"EEVEE render failed for {name}: {error}; falling back to Cycles CPU")
        scene.render.engine = "CYCLES"
        scene.cycles.device = "CPU"
        scene.cycles.samples = 48
        scene.cycles.use_denoising = True
        bpy.ops.render.render(write_still=True)
        engine = scene.render.engine
    entry = {
        "file": os.path.relpath(path, INPUT["workspace"]),
        "engine": engine,
        "width": width,
        "height": height,
        "seconds": round(time.perf_counter() - start, 3),
        "bytes": os.path.getsize(path) if os.path.isfile(path) else 0,
        "sha256": sha256(path) if os.path.isfile(path) else None,
    }
    REPORT["renders"].append(entry)
    print("T23_RENDER", entry, flush=True)
    return entry


def measure_skinning(objects, armature, bone_name, degrees):
    """Pose a bone and measure evaluated vertex movement per mesh."""
    pose_bone = armature.pose.bones.get(bone_name)
    if pose_bone is None:
        return {"bone": bone_name, "error": "missing pose bone"}
    depsgraph = bpy.context.evaluated_depsgraph_get()

    def points(obj):
        evaluated = obj.evaluated_get(depsgraph)
        mesh = evaluated.to_mesh()
        result = [evaluated.matrix_world @ vertex.co for vertex in mesh.vertices]
        evaluated.to_mesh_clear()
        return result

    targets = [obj for obj in objects if obj.type == "MESH"]
    rest = {obj.name: points(obj) for obj in targets}
    pose_bone.rotation_mode = "XYZ"
    pose_bone.rotation_euler = (0.0, 0.0, math.radians(degrees))
    bpy.context.view_layer.update()
    depsgraph.update()
    measured = {}
    for obj in targets:
        posed = points(obj)
        measured[obj.name] = round(max((a - b).length for a, b in zip(posed, rest[obj.name])), 6)
    pose_bone.rotation_euler = (0.0, 0.0, 0.0)
    bpy.context.view_layer.update()
    depsgraph.update()
    return {"bone": bone_name, "degrees": degrees, "maxDisplacementM": measured}


def render_file(entry):
    path = entry["path"]
    reset_scene()
    imported = import_glb(path)
    meshes = mesh_objects(imported)
    armatures = [obj for obj in imported if obj.type == "ARMATURE"]
    if not meshes or not armatures:
        fail(f"{entry['id']}: import produced no mesh or armature")
    # Static stills must show the file's bind pose, not an imported clip frame.
    rest_pose = reset_rest_pose(armatures[0])
    low, high = world_bounds(imported)
    center = Vector(((low.x + high.x) / 2, (low.y + high.y) / 2, (low.z + high.z) / 2))
    height = high.z - low.z
    REPORT["files"].append(
        {
            "id": entry["id"],
            "path": path,
            "bytes": os.path.getsize(path),
            "sha256": sha256(path),
            "objects": [
                {
                    "name": obj.name,
                    "type": obj.type,
                    "vertices": len(obj.data.vertices) if obj.type == "MESH" else None,
                    "polygons": len(obj.data.polygons) if obj.type == "MESH" else None,
                    "materials": [slot.material.name for slot in obj.material_slots if slot.material] if obj.type == "MESH" else [],
                }
                for obj in imported
                if not obj.name.startswith("Icosphere")
            ],
            "boundsBlenderZup": {
                "min": [round(value, 6) for value in low],
                "max": [round(value, 6) for value in high],
            },
            "heightM": round(height, 6),
            "restPose": rest_pose,
            "armature": {
                "name": armatures[0].name,
                "bones": len(armatures[0].data.bones),
                "meshBindings": [
                    obj.name
                    for obj in meshes
                    if any(mod.type == "ARMATURE" and mod.object == armatures[0] for mod in obj.modifiers)
                ],
            },
        }
    )

    # Component-only files (head/body/armour/sword) are small and often dark, so they
    # are framed by their own WIDEST axis. A height-only fit cropped the warden's
    # pauldron shells (T40 review: "render armour-only views after fixes" must actually
    # show the plate). Only the ARMOUR gets the light backdrop: the ranger's leather
    # bracers and the warden's black plate are near-black on the dark studio, while the
    # head/body/sword stills were correctly exposed on the dark one and clip on a bright
    # one (T50 measured: the scarlet head close-up blew out).
    component_only = entry.get("component", entry["id"]) != "combined"
    light_backdrop = entry.get("component") == "armour"
    add_studio(low, high, "light" if light_backdrop else "dark")
    camera = add_camera()
    scene = configure_render()
    span = max(height, high.x - low.x, high.y - low.y)
    distance = max(1.4, height * 2.45, span * 2.9)
    aim(camera, (0, FRONT_SIGN * distance, center.z + 0.02), (0, 0, center.z), 70)
    render_to(scene, f"{entry['id']}-front.png", 720, 1000)
    aim(camera, (0, -FRONT_SIGN * distance, center.z + 0.02), (0, 0, center.z), 70)
    render_to(scene, f"{entry['id']}-back.png", 720, 1000)
    aim(camera, (-distance * 0.62, FRONT_SIGN * distance * 0.78, center.z + 0.05), (0, 0, center.z), 65)
    render_to(scene, f"{entry['id']}-three-quarter.png", 720, 1000)

    if entry.get("headClose", False):
        # T44: the face is ~11 cm below the top of the hair on every adult head, so the
        # close-up uses that absolute offset instead of the T26 knight's fixed 1.57 m
        # (which framed the 1.81 m warden under the chin).
        head_z = high.z - 0.11
        aim(camera, (0, FRONT_SIGN * 0.75, head_z), (0, 0, head_z), 85)
        render_to(scene, f"{entry['id']}-head-close.png", 720, 720)
    if entry.get("detailClose", False):
        detail_z = low.z + height * 0.46
        aim(camera, (0, FRONT_SIGN * max(1.2, height * 1.1), detail_z), (0, 0, detail_z), 80)
        render_to(scene, f"{entry['id']}-detail-close.png", 720, 720)
    if entry.get("armourClose", False):
        if component_only:
            # The file IS the plate set, so the character's torso ratio is meaningless
            # (the warden has no cuirass, the ranger has bracers only). Frame the plates
            # themselves: a raised three-quarter for the dome/band design and plate rims,
            # then a tight low view of the lowest plates.
            close = max(0.9, span * 1.55)
            aim(camera, (close * 0.5, FRONT_SIGN * close, center.z + height * 0.18), center, 60)
            render_to(scene, f"{entry['id']}-armour-close.png", 720, 720)
            low_z = low.z + height * 0.14
            aim(camera, (close * 0.45, FRONT_SIGN * close, low_z + height * 0.22), (0, 0, low_z), 58)
            render_to(scene, f"{entry['id']}-legs-close.png", 720, 720)
        else:
            # Plate evidence: the target height ratio is chosen by build.ts from the pieces
            # the variant actually enables (cuirass -> chest, gorget/pauldrons -> neck), so
            # a plate-less-chest variant does not frame empty cloth.
            torso_z = low.z + height * float(entry.get("armourCloseZRatio", 0.67))
            aim(camera, (0.42, FRONT_SIGN * max(1.0, height * 0.62), torso_z), (0, 0, torso_z), 85)
            render_to(scene, f"{entry['id']}-armour-close.png", 720, 720)
            legs_z = low.z + height * 0.26
            aim(camera, (0.34, FRONT_SIGN * max(1.4, height * 0.9), legs_z + 0.33), (0, 0, legs_z), 58)
            render_to(scene, f"{entry['id']}-legs-close.png", 720, 720)
    if entry.get("handClose", False):
        # T54 nail-retouch evidence: aim at the right hand bone. The retouch is a UV-mask
        # change on the skin diffuse, so the only honest proof is a close-up of the hand
        # itself (the mask PNG next to the build evidence shows the texels).
        hand = armatures[0].pose.bones.get("hand_r")
        if hand is not None:
            # Aim at the DISTAL PHALANGES, not the wrist: the `hand_r` bone origin sits at
            # the wrist, so aiming there cut the fingers (and therefore every nail) out of
            # the bottom of the frame in the first T54 render.
            tips = [
                armatures[0].matrix_world @ bone.tail
                for name, bone in armatures[0].pose.bones.items()
                if "_03_" in name and name.endswith("_r")
            ]
            if tips:
                hand_point = sum(tips, Vector()) / float(len(tips))
            else:
                hand_point = armatures[0].matrix_world @ hand.tail
            # The nails live on the DORSAL side of the hand, so the camera has to look
            # down the hand's own dorsal axis (bone local Z) instead of at a fixed world
            # offset: a world-space guess framed the fingers edge-on and hid every nail.
            matrix = armatures[0].matrix_world @ hand.matrix
            dorsal = (matrix.to_3x3() @ Vector((0.0, 0.0, 1.0))).normalized()
            along = (matrix.to_3x3() @ Vector((0.0, 1.0, 0.0))).normalized()
            # Nail side, then palm side, at the same distance so the pair proves the
            # retouch changed the nail beds and left the palm alone.
            aim(camera, hand_point + dorsal * 0.24 - along * 0.03, hand_point, 95)
            render_to(scene, f"{entry['id']}-hand-close.png", 720, 720)
            aim(camera, hand_point - dorsal * 0.24 + along * 0.03, hand_point, 95)
            render_to(scene, f"{entry['id']}-hand-close-inner.png", 720, 720)
        else:
            warning(f"{entry['id']}: no hand_r bone, hand close-up skipped")
    if entry.get("swordClose", False):
        # T44 prop evidence: frame the whole sword (the file is just the prop, so the
        # camera distance follows its own height, not the character's).
        prop_distance = max(1.5, height * 2.3)
        aim(camera, (0.35, FRONT_SIGN * prop_distance, center.z), center, 45)
        render_to(scene, f"{entry['id']}-sword-front.png", 720, 720)
        aim(camera, (-prop_distance * 0.8, FRONT_SIGN * prop_distance * 0.6, center.z + 0.05), center, 45)
        render_to(scene, f"{entry['id']}-sword-three-quarter.png", 720, 720)

    # Skinning proof on the imported armature. Imported GLBs prove that the
    # shipped skin weights, joints and bind matrices actually deform the meshes.
    body_meshes = [obj for obj in meshes if "Body" in obj.name]
    head_meshes = [obj for obj in meshes if "Head" in obj.name or "Hair" in obj.name or "Eyes" in obj.name]
    armour_meshes = [obj for obj in meshes if "Armour" in obj.name]
    skirt_meshes = [obj for obj in meshes if "Skirt" in obj.name]
    if body_meshes:
        proof = measure_skinning(body_meshes, armatures[0], "upperarm_l", 35)
        REPORT.setdefault("skinning", {})[entry["id"] + ".bodyArm"] = proof
        if max(proof.get("maxDisplacementM", {}).values() or [0]) < 0.01:
            fail(f"{entry['id']}: imported body does not deform with upperarm_l")
        if skirt_meshes:
            skirt_proof = measure_skinning(skirt_meshes, armatures[0], "thigh_l", 20)
            REPORT.setdefault("skinning", {})[entry["id"] + ".skirtThigh"] = skirt_proof
            if max(skirt_proof.get("maxDisplacementM", {}).values() or [0]) < 0.005:
                fail(f"{entry['id']}: imported skirt does not deform with thigh_l")
        # Render the imported pose before resetting (the helper restores rest pose).
        aim(camera, (0, FRONT_SIGN * distance, center.z + 0.02), (0, 0, center.z), 70)
        pose_bone = armatures[0].pose.bones.get("upperarm_l")
        if pose_bone is not None:
            pose_bone.rotation_mode = "XYZ"
            pose_bone.rotation_euler = (0.0, 0.0, math.radians(35))
            bpy.context.view_layer.update()
            render_to(scene, f"{entry['id']}-posed-arm.png", 720, 1000)
            pose_bone.rotation_euler = (0.0, 0.0, 0.0)
            bpy.context.view_layer.update()
    elif head_meshes:
        proof = measure_skinning(head_meshes, armatures[0], "head", 15)
        REPORT.setdefault("skinning", {})[entry["id"] + ".head"] = proof
        if max(proof.get("maxDisplacementM", {}).values() or [0]) < 0.005:
            fail(f"{entry['id']}: imported head does not deform with head bone")
    if armour_meshes:
        # Rigid plate proof: the pauldron/vambrace/couter set must follow upperarm_l
        # exactly as the body does, using the shipped weights.
        armour_proof = measure_skinning(armour_meshes, armatures[0], "upperarm_l", 35)
        REPORT.setdefault("skinning", {})[entry["id"] + ".armourArm"] = armour_proof
        if max(armour_proof.get("maxDisplacementM", {}).values() or [0]) < 0.01:
            fail(f"{entry['id']}: imported armour does not deform with upperarm_l")

    if entry.get("animated"):
        render_animation(entry, armatures[0], camera, scene, center, distance)

    if entry.get("posedJoints", False):
        # Posed joint evidence: arm, thigh and knee simultaneously. This is the
        # visual companion to the per-bone displacement measurements and shows the
        # plate keeps its clearances away from the cloth in motion.
        pose_bones = {
            "upperarm_l": (0.0, 0.0, 38.0),
            "lowerarm_l": (0.0, 0.0, 22.0),
            "thigh_l": (18.0, 0.0, 0.0),
            "calf_l": (-16.0, 0.0, 0.0),
        }
        applied = []
        for bone_name, euler in pose_bones.items():
            pose_bone = armatures[0].pose.bones.get(bone_name)
            if pose_bone is None:
                continue
            pose_bone.rotation_mode = "XYZ"
            pose_bone.rotation_euler = tuple(math.radians(value) for value in euler)
            applied.append(pose_bone)
        bpy.context.view_layer.update()
        aim(camera, (-distance * 0.55, FRONT_SIGN * distance * 0.8, center.z + 0.05), (0, 0, center.z), 65)
        render_to(scene, f"{entry['id']}-posed-joints.png", 720, 1000)
        if component_only:
            # Same rule as the still close-up: a plate-only file has no character torso
            # ratio to aim at, so the posed close-up frames the plates themselves.
            close = max(0.9, span * 1.55)
            aim(camera, (close * 0.5, FRONT_SIGN * close, center.z + height * 0.15), center, 60)
            render_to(scene, f"{entry['id']}-posed-joints-close.png", 720, 720)
        else:
            # T54: frame the POSED bounds. The fixed torso ratio aimed at the rest-pose
            # chest, so the armed/elbowed pose left the close-up staring at an empty
            # shoulder (the T53 "unusable warden posed-joints-close").
            posed_low, posed_high = world_bounds(imported)
            posed_span = max(posed_high.z - posed_low.z, posed_high.x - posed_low.x)
            # A real close-up of the posed figure: aim at the chest/head band and get
            # close enough that the joint pose is readable. The T50 version aimed at a
            # fixed TORSO RATIO on the REST bounds, so the warden's raised arms left the
            # frame pointing at empty backdrop (T53: unusable).
            posed_aim = Vector(
                (
                    (posed_low.x + posed_high.x) / 2,
                    (posed_low.y + posed_high.y) / 2,
                    posed_low.z + (posed_high.z - posed_low.z) * 0.72,
                )
            )
            posed_close = max(0.55, posed_span * 0.95)
            aim(
                camera,
                (posed_close * 0.45, FRONT_SIGN * posed_close, posed_aim.z + posed_span * 0.10),
                posed_aim,
                70,
            )
            render_to(scene, f"{entry['id']}-posed-joints-close.png", 720, 720)
        for pose_bone in applied:
            pose_bone.rotation_euler = (0.0, 0.0, 0.0)
        bpy.context.view_layer.update()


def find_action(armature, clip_name):
    """Locate the imported glTF animation action for one clip name."""
    for action in bpy.data.actions:
        if action.name == clip_name or action.name.startswith(clip_name + "."):
            return action
    for action in bpy.data.actions:
        if clip_name in action.name:
            return action
    return None


def pose_sample(armature, bone_names):
    """World-space bone-head positions, used to prove a clip actually poses the rig."""
    positions = {}
    for name in bone_names:
        pose_bone = armature.pose.bones.get(name)
        if pose_bone is not None:
            positions[name] = armature.matrix_world @ pose_bone.matrix.translation
    return positions


def render_animation(entry, armature, camera, scene, center, distance):
    """Render the shipped clips from the re-imported GLB (T34 animated evidence).

    The importer recreates every glTF animation as an action (and an NLA track).
    Assigning the action directly and stepping the scene frame plays the exact
    shipped keys, so the stills prove what the component GLB contains rather than
    what the authoring scene looked like.
    """
    animated = entry.get("animated") or []
    if not animated:
        return
    if armature.animation_data is None:
        armature.animation_data_create()
    for track in armature.animation_data.nla_tracks:
        track.mute = True
    contact_clip = entry.get("animationContactClip")
    movement = {}
    data = {"clips": [], "contactClip": contact_clip}
    for item in animated:
        clip = item["clip"]
        action = find_action(armature, clip)
        if action is None:
            fail(f"{entry['id']}: imported GLB has no animation action for {clip}")
        armature.animation_data.action = action
        start, end = int(action.frame_range[0]), int(action.frame_range[1])
        frame = max(start, min(end, int(item.get("frame", (start + end) // 2))))
        scene.frame_set(frame)
        bpy.context.view_layer.update()
        first = pose_sample(armature, ("hand_l", "hand_r", "foot_l", "foot_r", "head"))
        scene.frame_set(start)
        bpy.context.view_layer.update()
        rest = pose_sample(armature, ("hand_l", "hand_r", "foot_l", "foot_r", "head"))
        scene.frame_set(frame)
        bpy.context.view_layer.update()
        moved = {name: round((position - rest[name]).length, 6) for name, position in first.items() if name in rest}
        max_moved = max(moved.values() or [0.0])
        data["clips"].append(
            {
                "clip": clip,
                "action": action.name,
                "frameRange": [start, end],
                "frame": frame,
                "boneDisplacementFromStartM": moved,
                "maxBoneDisplacementM": max_moved,
            }
        )
        movement[clip] = max_moved
        if max_moved < 0.005:
            fail(f"{entry['id']}: clip {clip} does not move the imported rig ({max_moved:.4f} m)")
        aim(camera, (0, FRONT_SIGN * distance, center.z + 0.02), (0, 0, center.z), 70)
        render_to(scene, f"{entry['id']}-{clip}-front.png", 720, 1000)
        aim(camera, (-distance * 0.62, FRONT_SIGN * distance * 0.78, center.z + 0.05), (0, 0, center.z), 65)
        render_to(scene, f"{entry['id']}-{clip}-three-quarter.png", 720, 1000)
        if clip == contact_clip:
            aim(camera, (0, -FRONT_SIGN * distance, center.z + 0.02), (0, 0, center.z), 70)
            render_to(scene, f"{entry['id']}-{clip}-back.png", 720, 1000)
            aim(camera, (0, FRONT_SIGN * distance * 1.6, 0.12), (0, 0, 0.06), 62)
            render_to(scene, f"{entry['id']}-{clip}-contact.png", 720, 480)
    armature.animation_data.action = None
    scene.frame_set(0)
    bpy.context.view_layer.update()
    REPORT.setdefault("animation", {})[entry["id"]] = data


def render_assembled(entry):
    reset_scene()
    imported = []
    for path in entry["paths"]:
        imported.extend(import_glb(path))
    meshes = mesh_objects(imported)
    if not meshes:
        fail(f"{entry['id']}: assembled import produced no meshes")
    # Same bind-pose rule as the single-file stills: the assembled view proves the
    # components line up on one rig, not that an imported clip happens to look right.
    for armature in [obj for obj in imported if obj.type == "ARMATURE"]:
        reset_rest_pose(armature)
    low, high = world_bounds(imported)
    center = Vector(((low.x + high.x) / 2, (low.y + high.y) / 2, (low.z + high.z) / 2))
    add_studio(low, high)
    camera = add_camera()
    scene = configure_render()
    distance = max(1.4, (high.z - low.z) * 2.45)
    aim(camera, (0, FRONT_SIGN * distance, center.z + 0.02), (0, 0, center.z), 70)
    render_to(scene, f"{entry['id']}-front.png", 720, 1000)
    aim(camera, (0, -FRONT_SIGN * distance, center.z + 0.02), (0, 0, center.z), 70)
    render_to(scene, f"{entry['id']}-back.png", 720, 1000)
    REPORT["files"].append(
        {
            "id": entry["id"],
            "paths": entry["paths"],
            "objects": len(imported),
            "meshes": len(meshes),
            "boundsBlenderZup": {
                "min": [round(value, 6) for value in low],
                "max": [round(value, 6) for value in high],
            },
            "heightM": round(high.z - low.z, 6),
        }
    )


for entry in INPUT["files"]:
    render_file(entry)
for entry in INPUT.get("assembled", []):
    render_assembled(entry)

REPORT["importSeconds"] = round(time.perf_counter() - START, 3)
REPORT["success"] = True
with open(REPORT_PATH, "w", encoding="utf-8") as handle:
    json.dump(REPORT, handle, indent=2)
print("T23_RENDER_REPORT", REPORT_PATH, flush=True)
