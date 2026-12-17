"""
Render visual evidence for one assembled environment scene (T38 -> T52).

Loads the exact GLBs the descriptor references, expands the placement list into
linked duplicates (so 34 instanced trees cost one mesh), lights the scene with the
real CC0 HDRI plus a sun derived from measured photometry, and renders a few still
views with Cycles on CPU.

Why Cycles CPU: headless EEVEE needs a GPU context this container does not
guarantee, and the point of the evidence is the geometry/material/scale check, not
frame time. Samples, seed and resolution are pinned so repeated runs are comparable.

Run via the pipeline (isolated HOME/XDG/TMPDIR):
    blender --background --factory-startup --python-exit-code 1 \
        --python scripts/render_scene.py -- --spec <render.json>
"""

import json
import math
import os
import sys
import time

import bpy
import mathutils


def read_spec():
    argv = sys.argv
    if "--" not in argv:
        raise SystemExit("render_scene.py: no -- arguments")
    args = argv[argv.index("--") + 1:]
    with open(args[args.index("--spec") + 1], "r", encoding="utf-8") as handle:
        return json.load(handle)


def setup_world(spec):
    """
    Light the stills with the real CC0 HDRI — and FAIL if it is missing.

    T38 silently fell back to a flat blue world when the path was wrong (the caller
    doubled the workspace prefix), so nine "HDRI lit" renders were actually lit by a
    constant colour. A missing HDRI is now a hard error and the loaded path is written
    into render.json.
    """
    world = bpy.data.worlds.new("T45World")
    bpy.context.scene.world = world
    world.use_nodes = True
    nodes = world.node_tree.nodes
    links = world.node_tree.links
    background = nodes["Background"]
    hdri_path = spec["ibl"]["hdri"]
    if not os.path.isabs(hdri_path):
        raise SystemExit(f"render_scene.py: HDRI path must be absolute, got {hdri_path}")
    if not os.path.exists(hdri_path):
        raise SystemExit(f"render_scene.py: HDRI not found: {hdri_path}")
    image = bpy.data.images.load(hdri_path, check_existing=True)
    if image.size[0] == 0:
        raise SystemExit(f"render_scene.py: HDRI failed to decode: {hdri_path}")
    environment = nodes.new("ShaderNodeTexEnvironment")
    environment.image = image
    links.new(environment.outputs["Color"], background.inputs["Color"])
    background.inputs["Strength"].default_value = 1.0
    return {"hdriPath": hdri_path, "width": image.size[0], "height": image.size[1]}


def setup_sun(spec):
    """Directional sun matching the HDRI's measured azimuth/elevation."""
    azimuth = math.radians(spec["ibl"]["sun"]["sunAzimuthDeg"])
    elevation = math.radians(spec["ibl"]["sun"]["sunElevationDeg"])
    # The assembly frame is X east / Y up / Z north; Blender is X east / Y north /
    # Z up, so the vector is converted (x, z_north, y_up) -> (x, -z_north, y_up).
    scene_direction = (
        math.cos(elevation) * math.cos(azimuth),
        math.sin(elevation),
        math.cos(elevation) * math.sin(azimuth),
    )
    direction = mathutils.Vector((scene_direction[0], -scene_direction[2], scene_direction[1]))
    light_data = bpy.data.lights.new("T52Sun", type="SUN")
    # 2.8 rather than the sunlight-normalised 4.0: HDRI + sun at 4.0 clipped the pale
    # limestone face in the T52 landscape still (AgX reconstructed a white dome).
    light_data.energy = 2.8
    light_data.angle = math.radians(1.2)
    light = bpy.data.objects.new("T52Sun", light_data)
    bpy.context.scene.collection.objects.link(light)
    # A sun lamp emits along its local -Z, so -Z is aimed opposite the light vector.
    light.rotation_mode = "QUATERNION"
    light.rotation_quaternion = (-direction).to_track_quat("-Z", "Y")


def import_components(spec):
    """Import each component GLB once, then instance it per placement."""
    imported = {}
    for entry in spec["components"]:
        path = os.path.join(spec["root"], entry["file"])
        if not os.path.exists(path):
            raise SystemExit(f"render_scene.py: missing component {path}")
        before = set(bpy.data.objects)
        bpy.ops.import_scene.gltf(filepath=path)
        # Keyed by descriptor component id: placements use ids, not file paths.
        imported[entry["id"]] = [obj for obj in bpy.data.objects if obj not in before]
    if spec["terrain"] is not None:
        terrain_path = os.path.join(spec["root"], spec["terrain"])
        if not os.path.exists(terrain_path):
            raise SystemExit(f"render_scene.py: missing terrain {terrain_path}")
        bpy.ops.import_scene.gltf(filepath=terrain_path)

    instances = 0
    for placement in spec["placements"]:
        objects = imported.get(placement["component"])
        if objects is None:
            continue
        # The glTF importer bakes the Y-up -> Z-up conversion into each root object's
        # matrix_world. A linked copy must keep that basis, so the placement matrix is
        # pre-multiplied onto the imported matrix instead of replacing it.
        # Placement transforms are authored in the assembly frame (X east, Y up,
        # Z north). Blender is X east, Y north, Z up, so BOTH the translation and the
        # yaw have to be converted: (x, y, z) -> (x, -z, y). Skipping this buried every
        # instance 35 m below the terrain in the first forest render.
        position = placement["position"]
        placement_matrix = (
            mathutils.Matrix.Translation((position[0], -position[2], position[1]))
            @ mathutils.Matrix.Rotation(-math.radians(placement["rotationYDeg"]), 4, "Z")
            @ mathutils.Matrix.Diagonal((placement["scale"], placement["scale"], placement["scale"], 1.0))
        )
        for source in objects:
            if source.type != "MESH":
                continue
            # Linked duplicate: `bpy.data.objects.new` with the same mesh datablock
            # shares geometry and materials, which is what instancing means here.
            copy = bpy.data.objects.new(f"{source.name}_{instances}", source.data)
            copy.matrix_world = placement_matrix @ source.matrix_world
            bpy.context.scene.collection.objects.link(copy)
            instances += 1
    # Hide the source imports so only the instanced copies are visible.
    for objects in imported.values():
        for source in objects:
            source.hide_render = True
            source.hide_viewport = True
    return instances


def add_preview_water(spec):
    """Flat water plane for the shore stills only.

    The shipped scene has no water surface (that is runtime work), so without this the
    DEM island floats in the sky. It is a plain surface: no foam, no refraction, no
    wave detail, and the render report marks it as preview-only.
    """
    water = spec.get("previewWater")
    if water is None:
        return False
    mesh = bpy.data.meshes.new("T38PreviewWaterMesh")
    size = float(water["size"])
    level = float(water["level"])
    # `xMax` clips the plane at the authored shoreline. A plane spanning the whole tile
    # also covered every beach dip and read as tidal pools, because a 5 m DEM beach sits
    # within ±0.3 m of the water surface. With xMax the preview water exists only on the
    # sea side of the cut; the runtime's water surface is separate work.
    # T57c: the caller passes `point + 4` (the cut is at -34, the shoreline ramp crosses
    # y = 0 about 3 m inland of it) and a 3–6 km plane, so the plane edge is submerged
    # under the dry beach and beyond the visible horizon instead of ending as a table.
    x_max = water.get("xMax")
    if x_max is None:
        corners = [(-size, -size, level), (size, -size, level), (size, size, level), (-size, size, level)]
    else:
        corners = [(x_max, -size, level), (x_max - 2 * size, -size, level), (x_max - 2 * size, size, level), (x_max, size, level)]
    mesh.from_pydata(corners, [], [(0, 1, 2, 3)])
    mesh.update()
    material = bpy.data.materials.new("T38PreviewWater")
    material.use_nodes = True
    principled = next(node for node in material.node_tree.nodes if node.type == "BSDF_PRINCIPLED")
    principled.inputs["Base Color"].default_value = (0.02, 0.07, 0.09, 1.0)
    principled.inputs["Roughness"].default_value = 0.08
    principled.inputs["IOR"].default_value = 1.33
    mesh.materials.append(material)
    water_object = bpy.data.objects.new("T38PreviewWater", mesh)
    bpy.context.scene.collection.objects.link(water_object)
    return True


def add_camera(view):
    """Camera from an explicit TS-solved view: position + target in scene metres.

    The pipeline solves framing against the heightmap (eye above the local ground),
    so this script only converts glTF (Y-up) coordinates into Blender's Z-up basis.
    """
    camera_data = bpy.data.cameras.new(f"T38Camera_{view['label']}")
    # 24 mm: a wide establishing lens reads scale better than a normal 50 mm.
    camera_data.lens = 24
    camera = bpy.data.objects.new(f"T38Camera_{view['label']}", camera_data)
    bpy.context.scene.collection.objects.link(camera)
    # glTF (x, y, z) -> Blender (x, -z, y): the scene's +Z is north, Blender's +Y is not.
    position = mathutils.Vector((view["position"][0], -view["position"][2], view["position"][1]))
    target = mathutils.Vector((view["target"][0], -view["target"][2], view["target"][1]))
    camera.location = position
    camera.rotation_euler = (target - position).to_track_quat("-Z", "Y").to_euler()
    return camera


def main():
    spec = read_spec()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    started = time.time()
    world_state = setup_world(spec)
    setup_sun(spec)
    instances = import_components(spec)
    preview_water = add_preview_water(spec)

    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 48
    scene.cycles.use_denoising = True
    scene.cycles.seed = 38
    scene.render.resolution_x = 960
    scene.render.resolution_y = 540
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.film_transparent = False
    # AgX keeps HDRI highlights from clipping in the evidence stills.
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "AgX - Medium High Contrast"
    # Slight negative exposure keeps the brightest limestone/wet sand out of clipping
    # without crushing the forest (AgX rolls the highlights off gently).
    scene.view_settings.exposure = -0.35

    output_dir = spec["output"]["dir"]
    os.makedirs(output_dir, exist_ok=True)
    renders = []
    for view in spec["views"]:
        label = view["label"]
        camera = add_camera(view)
        scene.camera = camera
        path = os.path.join(output_dir, f"{spec['scene']}-{label}.png")
        # `render.filepath` must be set before the call; write_still then lands there.
        scene.render.filepath = path
        view_started = time.time()
        bpy.ops.render.render(write_still=True)
        renders.append(
            {
                "file": os.path.basename(path),
                "bytes": os.path.getsize(path) if os.path.exists(path) else 0,
                "seconds": round(time.time() - view_started, 1),
            }
        )

    report = {
        "scene": spec["scene"],
        "lighting": {
            "world": "hdri",
            **world_state,
            # T57c: the sun lamp direction is recorded next to the HDRI path, so the
            # "aligned to measured photometry" claim is checkable from render.json.
            "sun": spec["ibl"]["sun"],
            "sunNote": "sun lamp uses the authored direction, which --validate gates to the HDRI photometry within 5°",
            "note": "evidence renders use the CC0 HDRI; the runtime applies one shared prefiltered studio IBL pair with an analytic gradient fallback, not this scene's HDRI"
        },
        "views": [{"label": view["label"], "kind": view.get("kind", "orbit"), "position": view["position"], "target": view["target"], "eyeMeters": view.get("eyeMeters"), "distanceMeters": view.get("distanceMeters")} for view in spec["views"]],
        # T57c blocker 6: preview water is a Blender-only surface, never shipped. The
        # report names it so the evidence can mark those stills as excluded from promotion.
        "previewWater": {
            "used": preview_water,
            "blenderOnly": True,
            "note": (spec.get("previewWater") or {}).get("note", "no preview water in this scene") if preview_water else "no preview water in this scene",
        },
        "engine": "CYCLES",
        "device": "CPU",
        "samples": scene.cycles.samples,
        "resolution": [scene.render.resolution_x, scene.render.resolution_y],
        "instances": instances,
        "renders": renders,
        "seconds": round(time.time() - started, 1),
        "blender": bpy.app.version_string,
    }
    with open(os.path.join(output_dir, "render.json"), "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=4)


main()
