"""Render evidence images from a render plan (flattened `cinematic.assembly/v1` leaves).

Why a render plan instead of the descriptors: the shipped manifests are core-schema documents with no
bounds of their own and no flattened leaf list. `scripts/05-assembly.ts` already flattens them exactly
the way cinematic-core resolves them, so the renderer consumes that flat list and never re-implements
the resolver (and never disagrees with it).

What is rendered:
 - Hero shots (front / three-quarter / side / rear) of the assembled vehicle at rest pose.
 - Clip strips: the signed-off clip indices, four frames each, so the animation data is visibly valid
   rather than merely present in the JSON.

Cycles/CPU: the headless box has no GPU/display, and EEVEE Next needs a GL context.

Run through `scripts/06-render.ts`:
    -- <render-plan.json> <outputDir> <repoRoot> <hero|clips|all> <width> <height> <samples>
"""

import json
import math
import os
import sys

import bpy
from mathutils import Matrix, Quaternion, Vector

argv = sys.argv
args = argv[argv.index("--") + 1 :]
plan_path, output_dir, repo_root, mode = args[0], args[1], args[2], args[3]
width, height, samples = int(args[4]), int(args[5]), int(args[6])
os.makedirs(output_dir, exist_ok=True)

# glTF (Y-up) → Blender (Z-up): (x, y, z)_gltf maps to (x, −z, y)_blender.
GLTF_TO_BLENDER = Matrix(((1, 0, 0, 0), (0, 0, -1, 0), (0, 1, 0, 0), (0, 0, 0, 1)))

plan = json.load(open(plan_path, encoding="utf-8"))
report = {"plan": plan_path, "assembly": plan.get("assembly"), "renders": [], "clipFrames": [], "notes": []}


def clear_scene():
    """Remove every object and orphan datablock so each batch starts clean."""
    # T65: reset the scene clock as well as the objects. Blender's glTF importer leaves the last
    # imported animation active, and a fresh import evaluates it at the CURRENT frame. Without this
    # reset the turret was imported at the previous yaw strip's last frame (191), which posed the new
    # body node at ~178 deg before `set_active_clip` muted the yaw track; the pitch clip keys only the
    # gun, so that stale yaw survived into every pitch frame (the T55d rest-basis finding).
    bpy.context.scene.frame_set(0)
    bpy.ops.object.select_all(action="SELECT")
    bpy.ops.object.delete(use_global=False)
    for collection in list(bpy.data.collections):
        bpy.data.collections.remove(collection)
    for datablocks in (bpy.data.meshes, bpy.data.materials, bpy.data.images, bpy.data.actions):
        for datablock in list(datablocks):
            if datablock.users == 0:
                datablocks.remove(datablock)


def setup_render():
    """Cycles/CPU with modest sampling and OIDN denoising."""
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = samples
    scene.cycles.use_denoising = True
    scene.cycles.max_bounces = 6
    scene.render.resolution_x = width
    scene.render.resolution_y = height
    scene.render.resolution_percentage = 100
    scene.render.film_transparent = False
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGB"
    scene.view_settings.view_transform = "AgX"
    scene.view_settings.look = "AgX - Medium High Contrast"


def setup_world():
    """Neutral sky world plus a ground plane for shadow contact."""
    world = bpy.data.worlds.new("evidence-world")
    world.use_nodes = True
    background = world.node_tree.nodes["Background"]
    background.inputs["Color"].default_value = (0.42, 0.5, 0.62, 1.0)
    background.inputs["Strength"].default_value = 0.9
    bpy.context.scene.world = world

    bpy.ops.mesh.primitive_plane_add(size=60, location=(0, 0, 0))
    ground = bpy.context.active_object
    ground.name = "evidence-ground"
    material = bpy.data.materials.new("evidence-ground")
    material.use_nodes = True
    principled = material.node_tree.nodes["Principled BSDF"]
    principled.inputs["Base Color"].default_value = (0.22, 0.22, 0.23, 1.0)
    principled.inputs["Roughness"].default_value = 0.85
    ground.data.materials.append(material)


def add_lights(centre, extent):
    """Three-point rig sized to the subject."""
    key_data = bpy.data.lights.new("key", type="AREA")
    key_data.energy = 320 * max(extent, 1.0)
    key_data.size = 4.0
    key = bpy.data.objects.new("key", key_data)
    key.location = centre + Vector((extent * 1.6, -extent * 1.6, extent * 1.9))
    key.rotation_euler = (math.radians(52), 0, math.radians(38))
    bpy.context.scene.collection.objects.link(key)

    fill_data = bpy.data.lights.new("fill", type="AREA")
    fill_data.energy = 90 * max(extent, 1.0)
    fill_data.size = 6.0
    fill = bpy.data.objects.new("fill", fill_data)
    fill.location = centre + Vector((-extent * 2.2, -extent * 1.2, extent * 1.1))
    fill.rotation_euler = (math.radians(70), 0, math.radians(-55))
    bpy.context.scene.collection.objects.link(fill)

    rim_data = bpy.data.lights.new("rim", type="AREA")
    rim_data.energy = 200 * max(extent, 1.0)
    rim_data.size = 3.0
    rim = bpy.data.objects.new("rim", rim_data)
    rim.location = centre + Vector((0, extent * 2.6, extent * 1.4))
    rim.rotation_euler = (math.radians(115), 0, 0)
    bpy.context.scene.collection.objects.link(rim)


def import_component(asset_path):
    """Import one GLB and return its objects plus its root objects."""
    before = set(bpy.data.objects)
    bpy.ops.import_scene.gltf(filepath=asset_path)
    imported = [obj for obj in bpy.data.objects if obj not in before]
    roots = [obj for obj in imported if obj.parent is None or obj.parent not in imported]
    return imported, roots


def frame_matrix(transform):
    """Descriptor TRS (glTF axes) → Blender object matrix.

    The importer bakes +Y-up into the vertex data, so a glTF transform is conjugated:
    M_blender = C · T_gltf · C⁻¹. Rotation is Euler degrees in core's Ry*Rx*Rz order.
    """
    x, y, z = transform["rotation_deg"]
    rotation = (
        Matrix.Rotation(math.radians(y), 4, "Y")
        @ Matrix.Rotation(math.radians(x), 4, "X")
        @ Matrix.Rotation(math.radians(z), 4, "Z")
    )
    translation = Matrix.Translation(Vector(transform["translation"]))
    scale = Matrix.Diagonal(Vector(transform["scale"]).to_4d())
    inverse = GLTF_TO_BLENDER.inverted()
    return GLTF_TO_BLENDER @ translation @ rotation @ scale @ inverse


def scene_bounds():
    """World-space bounds of every mesh object except the ground plane."""
    minimum = Vector((1e9, 1e9, 1e9))
    maximum = Vector((-1e9, -1e9, -1e9))
    for obj in bpy.data.objects:
        if obj.type != "MESH" or obj.name == "evidence-ground":
            continue
        for corner in obj.bound_box:
            world = obj.matrix_world @ Vector(corner)
            for axis in range(3):
                minimum[axis] = min(minimum[axis], world[axis])
                maximum[axis] = max(maximum[axis], world[axis])
    return minimum, maximum


def place_camera(centre, radius, azimuth_degrees, elevation_degrees, lens=50.0):
    """Place the render camera on a sphere around `centre` and aim it at the subject."""
    azimuth = math.radians(azimuth_degrees)
    elevation = math.radians(elevation_degrees)
    # Front of the vehicle is Blender −Y (glTF +Z), so azimuth 0 sits on −Y.
    direction = Vector(
        (
            math.sin(azimuth) * math.cos(elevation),
            -math.cos(azimuth) * math.cos(elevation),
            math.sin(elevation),
        )
    )
    camera_data = bpy.data.cameras.get("evidence-camera") or bpy.data.cameras.new("evidence-camera")
    camera_data.lens = lens
    camera = bpy.data.objects.get("evidence-camera")
    if camera is None:
        camera = bpy.data.objects.new("evidence-camera", camera_data)
        bpy.context.scene.collection.objects.link(camera)
    camera.location = centre + direction * radius
    camera.rotation_euler = (centre - camera.location).to_track_quat("-Z", "Y").to_euler()
    bpy.context.scene.camera = camera


def render_to(path):
    """Render the current camera to a PNG and record it."""
    bpy.context.scene.render.filepath = path
    bpy.ops.render.render(write_still=True)
    report["renders"].append(os.path.basename(path))


def build_assembly():
    """Import each leaf and apply its composed transform.

    A fresh import per leaf is deliberate: Blender's duplicate keeps the source's `matrix_parent_inverse`,
    so duplicating a hierarchy whose parent was already moved offsets the children by the previous
    placement. Importing per leaf keeps every child's parent-inverse relative to a root at the origin,
    which is exactly how a runtime loads a component and then transforms its root.
    """
    for leaf in plan["leaves"]:
        asset_path = os.path.join(repo_root, leaf["assetPath"])
        _imported, roots = import_component(asset_path)
        for root in roots:
            root.matrix_world = frame_matrix(leaf["transform"])
        bpy.context.view_layer.update()
    report["leavesPlaced"] = len(plan["leaves"])


def render_hero_shots():
    """Four canonical views of the assembled vehicle."""
    minimum, maximum = scene_bounds()
    centre = (minimum + maximum) / 2
    extent = max(maximum - minimum) / 2
    add_lights(centre, extent)
    lens = 50.0
    horizontal_fov = 2 * math.atan(18.0 / lens)
    radius = (extent / math.tan(horizontal_fov / 2)) * 1.45
    for name, azimuth, elevation in (
        ("front", 0, 8),
        ("three-quarter", 35, 18),
        ("side", 90, 6),
        ("rear", 180, 12),
    ):
        place_camera(centre, radius, azimuth, elevation, lens)
        render_to(os.path.join(output_dir, f"{plan['assembly']}-{name}.png"))
    report["assemblyBounds"] = {
        "min": [round(value, 3) for value in minimum],
        "max": [round(value, 3) for value in maximum],
    }

    # T40 asked for a close-up that PROVES the wheel marks are gone, so the wheel is framed tightly
    # from outside the rim face rather than relying on the whole-vehicle shots.
    wheel_leaf = next((leaf for leaf in plan["leaves"] if "wheel-front-right" in leaf["key"]), None)
    if wheel_leaf is not None:
        position = Vector(wheel_leaf["transform"]["translation"])
        # glTF → Blender for a point: (x, y, z) → (x, −z, y)
        wheel_centre = Vector((position.x, -position.z, position.y))
        place_camera(wheel_centre, 1.15, -42, 10, 85.0)
        render_to(os.path.join(output_dir, f"{plan['assembly']}-wheel-closeup.png"))
        # T51: a second shot aimed along the axle so the TYRE sidewall fills the ring around the rim
        # (not the rim face at an oblique angle). Both the base colour and the normal map carried the
        # Firestone wordmark/shield; this frame is the visual counterpart of the pixel gates in
        # 07-verify. −X is the outboard face of the right-hand wheel; the first attempt framed only
        # 0.47 m at 0.78 m, so the sidewall ring fell outside the frame. A 50 mm lens at 1.0 m covers
        # ~0.72 m — the whole 0.62 m wheel plus its sidewall ring.
        place_camera(wheel_centre, 1.0, -84, 5, 50.0)
        render_to(os.path.join(output_dir, f"{plan['assembly']}-tyre-closeup.png"))

    # T51: rear-detail close-up for the car (the bonnet/boot roundels used to be repainted black and
    # read as punched holes; they are body paint now). Frames the boot panel from behind.
    if any(leaf["key"] == "body" for leaf in plan["leaves"]):
        minimum, maximum = scene_bounds()
        # Target the boot panel from straight behind. Blender depth is Y (max.y = rear bumper) and Z is
        # up, so the badge sits at about (0, max.y − 0.28, 0.98) — the first attempt used `min.z + 0.1`
        # as depth and ended up aimed at the ground under the bumper.
        target = Vector((0.0, maximum.y - 0.28, 0.98))
        place_camera(target, 2.0, 180, 8, 50.0)
        render_to(os.path.join(output_dir, f"{plan['assembly']}-badge-closeup.png"))


def set_active_clip(imported, clip_name, clip_index, rest_basis):
    """Mute every NLA track except the requested clip, restore the rest pose, return posing objects."""
    posed = []
    for obj in imported:
        animation_data = obj.animation_data
        if not animation_data:
            continue
        for track in animation_data.nla_tracks:
            # The importer stores each glTF animation as an NLA track named after the clip. Fall back to
            # index order when a name was normalized away.
            track.mute = track.name != clip_name
        if animation_data.action:
            animation_data.action = None
        posed.append(obj)
    # T65: muting a track does not undo the property values the previous evaluation wrote. Restore the
    # imported node rest basis (`matrix_basis` = parent-relative local TRS, exactly the glTF node rest
    # for these identity-rooted components) so channels the selected clip does not key (e.g. the turret
    # body in the pitch clip) remain at rest instead of inheriting the previous clip's pose.
    for obj in imported:
        basis = rest_basis.get(obj.name)
        if basis is not None:
            obj.matrix_basis = basis
    bpy.context.view_layer.update()
    # `clip_index` is already resolved to a name by the plan builder; it is kept in the signature so
    # the call site reads like the contract it implements.
    return posed


def render_clip_strips():
    """Pose one asset through four frames of every clip that asset ships.

    T51 renders EVERY clip of every asset the plan references, not only the clips a leaf selects.
    The combined turret+gun asset ships `yaw` (0) and `pitch` (1) but its single leaf can join only
    one group, so the elevation strip would otherwise never be rendered — and the yaw strip is the
    evidence that traverse carries the gun.
    """
    used = {}
    for asset_path, table in plan["assetClips"].items():
        if not any(leaf["assetPath"] == asset_path for leaf in plan["leaves"]):
            continue
        used[asset_path] = {entry["index"] for entry in table}

    for asset_path, clip_indices in sorted(used.items()):
        table = plan["assetClips"].get(asset_path, [])
        for clip_index in sorted(clip_indices):
            entry = next((clip for clip in table if clip["index"] == clip_index), None)
            if entry is None:
                report["notes"].append(f"clip {clip_index} missing from {asset_path}")
                continue
            clear_scene()
            setup_render()
            setup_world()
            imported, roots = import_component(os.path.join(repo_root, asset_path))
            for root in roots:
                root.matrix_world = frame_matrix(
                    {"translation": [0, 0, 0], "rotation_deg": [0, 0, 0], "scale": [1, 1, 1]}
                )
            # T65: snapshot the imported node rest basis BEFORE the first depsgraph evaluation. The
            # scene frame was reset to 0 in clear_scene, so clips authored from identity evaluate to
            # their canonical rest here; set_active_clip restores this snapshot after muting the other
            # tracks, which keeps unkeyed channels (turret body in pitch) at rest.
            rest_basis = {obj.name: obj.matrix_basis.copy() for obj in imported}
            bpy.context.view_layer.update()
            set_active_clip(imported, entry["name"], clip_index, rest_basis)

            minimum, maximum = scene_bounds()
            centre = (minimum + maximum) / 2
            extent = max(maximum - minimum) / 2
            add_lights(centre, extent)
            wheel_like = "/car/" in asset_path or "road-wheel" in asset_path or "sprocket" in asset_path or "idler" in asset_path
            azimuth = -38 if wheel_like else 38
            place_camera(centre, (extent / math.tan(math.atan(18.0 / 50.0))) * 1.7, azimuth, 12, 50.0)

            fps = bpy.context.scene.render.fps
            total_frames = max(int(round(entry["duration"] * fps)), 2)
            for frame in (0, total_frames // 3, (2 * total_frames) // 3, max(total_frames - 1, 1)):
                bpy.context.scene.frame_set(frame)
                bpy.context.view_layer.update()
                # Record the transformed node rotation so the evidence shows real motion.
                rotations = {
                    obj.name: [round(value, 4) for value in obj.rotation_quaternion]
                    for obj in imported
                    if obj.rotation_mode == "QUATERNION" and tuple(obj.rotation_quaternion) != (1.0, 0.0, 0.0, 0.0)
                }
                label = f"{os.path.basename(asset_path).replace('.glb', '')}-{entry['name']}-f{frame:02d}.png"
                render_to(os.path.join(output_dir, label))
                report["clipFrames"].append(
                    {"asset": os.path.basename(asset_path), "clip": entry["name"], "frame": frame, "rotations": rotations}
                )


clear_scene()
setup_render()
setup_world()
if mode in {"hero", "all"}:
    build_assembly()
    render_hero_shots()
if mode in {"clips", "all"}:
    render_clip_strips()

with open(os.path.join(output_dir, "render-report.json"), "w", encoding="utf-8") as handle:
    json.dump(report, handle, indent=2)
print(f"[render] {len(report['renders'])} images → {output_dir}")
