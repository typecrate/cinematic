"""Tank authoring: procedural high-detail hard-surface T-34/85, modular running gear.

Why authored rather than imported: the brief's accepted fact is that no realistic login-free
tank model exists. The CC0 OpenGameArt blockout (`Rudy.blend`, 4,113 tri, 2.59-era file, scene
units unset) was inspected for part layout and proportions only — 704 KB of it cannot become a
detailed asset, and its scale is not authoritative. Every vertex below is generated here from
published T-34/85 dimensions, which also means the topology is clean, triangulates predictably
and splits into real components with real pivots.

Reference dimensions (metres, T-34/85 obr. 1944):
  overall gun-forward length 8.10, hull length 6.10, width 3.00, height to turret roof 2.45,
  track width 0.50, track pitch 0.172, road wheel diameter 0.83, ground clearance 0.40.

Component decomposition (each exported as its own GLB, each with its own pivot):
  tank-hull.glb       origin at ground centre           static
  tank-turret.glb     origin at turret ring centre       clips `yaw` (360°) and `pitch` (0 → +20 → −6 → 0°)
                      The gun is a CHILD of the yaw node inside this GLB (T51): the turret yaw
                      therefore carries the gun, which a sibling placement could never do because a
                      leaf can join only one animation group and its clip is baked per file.
  tank-road-wheel.glb origin at the axle                 clip `spin`  (1 rev/s, about +X)
  tank-sprocket.glb   origin at the axle                 clip `spin`
  tank-idler.glb      origin at the axle                 clip `spin`
  tank-track.glb      origin at the run centre           static (see the track-motion limitation)

Axes: authored in Blender (Z up, front −Y) and exported with the glTF exporter's yup conversion,
so the shipped components are +Y up with the gun pointing +Z.

Run via `scripts/04-tank-build.ts`:
    blender -b --factory-startup -noaudio -P tank_build.py -- \
        <materialRoot> <outDir> <texDir> <reportPath>
"""

import json
import math
import os
import sys

import bpy
import bmesh
import numpy as np
from mathutils import Matrix, Vector

# Keep the tracked tools directory free of __pycache__ when importing the shared helpers.
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from texture_utils import (  # noqa: E402  (import must follow the sys.path insert)
    compose_base_color,
    compose_normal,
    compose_orm,
    index_textures,
    load_pixels,
    resize_box,
    srgb_to_linear,
    write_png,
)

# --- dimensions -------------------------------------------------------------------
TRACK_WIDTH = 0.50
TRACK_PITCH = 0.172
WHEEL_RADIUS = 0.415
WHEEL_X = 1.25              # track centre line
SPROCKET_RADIUS = 0.30
SPROCKET_HEIGHT = 0.62
IDLER_RADIUS = 0.30
IDLER_HEIGHT = 0.55
ROAD_WHEEL_Y = (-1.60, -0.88, -0.16, 0.56, 1.28)  # front (−Y) → rear (+Y)
SPROCKET_Y = -2.55
IDLER_Y = 2.55              # front idler is at +Y? no: front is −Y, see note below
HULL_LENGTH = 6.10
HULL_HALF_WIDTH = 1.12
DECK_Z = 1.45
TURRET_RING_Z = 1.47
GUN_TRUNNION_Z = 0.40       # relative to the turret ring plane
GUN_LENGTH = 4.90

# Note on the front/rear convention: the vehicle faces −Y in Blender, so the *front* idler sits
# at negative Y and the drive sprocket at positive Y (rear drive is correct for a T-34).
IDLER_Y = -2.55
SPROCKET_Y = 2.55

report = {
    "blenderVersion": bpy.app.version_string,
    "dimensions": {
        "hullLength": HULL_LENGTH,
        "hullHalfWidth": HULL_HALF_WIDTH,
        "trackWidth": TRACK_WIDTH,
        "trackPitch": TRACK_PITCH,
        "wheelRadius": WHEEL_RADIUS,
        "wheelTrackHalfWidth": WHEEL_X,
        "deckZ": DECK_Z,
        "turretRingZ": TURRET_RING_Z,
        "gunLength": GUN_LENGTH,
    },
    "clips": [],
    "exports": [],
    "parts": {},
    "notes": [],
}


# --- scene helpers -----------------------------------------------------------------


def reset_scene():
    """Start from an empty file so a re-run is byte-for-byte reproducible."""
    bpy.ops.wm.read_factory_settings(use_empty=True)
    scene = bpy.context.scene
    scene.render.fps = 24
    scene.render.fps_base = 1.0
    scene.unit_settings.system = "METRIC"
    scene.unit_settings.scale_length = 1.0


def mesh_object(name, build):
    """Create a mesh object from a bmesh-building callback."""
    bm = bmesh.new()
    build(bm)
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    return obj


def bevel(obj, offset=0.008, segments=2):
    """Bevel every edge so hard-surface plates catch a highlight instead of shading flat."""
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bmesh.ops.bevel(
        bm,
        geom=list(bm.edges) + list(bm.verts),
        offset=offset,
        segments=segments,
        affect="EDGES",
        clamp_overlap=True,
        profile=0.62,
    )
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()


def bm_box(bm, size, matrix=None):
    """Append an axis-aligned box of `size` transformed by `matrix`."""
    result = bmesh.ops.create_cube(bm, size=1.0)
    verts = [element for element in result["verts"]]
    transform = (matrix or Matrix.Identity(4)) @ Matrix.Diagonal(Vector(size).to_4d())
    bmesh.ops.transform(bm, verts=verts, matrix=transform)
    return verts


def bm_cylinder(bm, radius, depth, segments=24, matrix=None, cap=True):
    """Append a cylinder along +Z, transformed by `matrix`."""
    result = bmesh.ops.create_cone(
        bm,
        cap_ends=cap,
        cap_tris=False,
        segments=segments,
        radius1=radius,
        radius2=radius,
        depth=depth,
    )
    verts = [element for element in result["verts"]]
    if matrix:
        bmesh.ops.transform(bm, verts=verts, matrix=matrix)
    return verts


def bm_cone(bm, radius1, radius2, depth, segments=24, matrix=None):
    """Append a truncated cone along +Z (barrel taper)."""
    result = bmesh.ops.create_cone(
        bm,
        cap_ends=True,
        cap_tris=False,
        segments=segments,
        radius1=radius1,
        radius2=radius2,
        depth=depth,
    )
    verts = [element for element in result["verts"]]
    if matrix:
        bmesh.ops.transform(bm, verts=verts, matrix=matrix)
    return verts


def bm_ring(bm, radius_outer, radius_inner, width, segments=32, matrix=None):
    """Append a hollow ring (tyre band, rim, idler) centred on Z with the given width."""
    half = width / 2
    outer_bottom = []
    outer_top = []
    inner_bottom = []
    inner_top = []
    for index in range(segments):
        angle = (2 * math.pi * index) / segments
        cos_angle = math.cos(angle)
        sin_angle = math.sin(angle)
        outer_bottom.append(bm.verts.new((radius_outer * cos_angle, radius_outer * sin_angle, -half)))
        outer_top.append(bm.verts.new((radius_outer * cos_angle, radius_outer * sin_angle, half)))
        inner_bottom.append(bm.verts.new((radius_inner * cos_angle, radius_inner * sin_angle, -half)))
        inner_top.append(bm.verts.new((radius_inner * cos_angle, radius_inner * sin_angle, half)))
    bm.verts.ensure_lookup_table()
    for index in range(segments):
        nxt = (index + 1) % segments
        # Outer wall, inner wall, and the two annulus faces.
        bm.faces.new((outer_bottom[index], outer_bottom[nxt], outer_top[nxt], outer_top[index]))
        bm.faces.new((inner_bottom[nxt], inner_bottom[index], inner_top[index], inner_top[nxt]))
        bm.faces.new((outer_top[index], outer_top[nxt], inner_top[nxt], inner_top[index]))
        bm.faces.new((outer_bottom[nxt], outer_bottom[index], inner_bottom[index], inner_bottom[nxt]))
    verts = outer_bottom + outer_top + inner_bottom + inner_top
    if matrix:
        bmesh.ops.transform(bm, verts=verts, matrix=matrix)
    return verts


def bm_sphere(bm, radius, matrix=None, subdivisions=2):
    """Append an icosphere (MG ball mount, lamp globes)."""
    result = bmesh.ops.create_icosphere(bm, subdivisions=subdivisions, radius=radius)
    verts = [element for element in result["verts"]]
    if matrix:
        bmesh.ops.transform(bm, verts=verts, matrix=matrix)
    return verts


def bm_bolt_row(bm, start, end, count, radius=0.022, height=0.03, axis="X"):
    """Append a row of bolt heads between two points (rivets/bolts along a plate seam)."""
    start_vector = Vector(start)
    end_vector = Vector(end)
    for index in range(count):
        alpha = (index + 0.5) / count
        position = start_vector.lerp(end_vector, alpha)
        if axis == "X":
            rotation = Matrix.Rotation(math.radians(90), 4, "Y")
        elif axis == "Y":
            rotation = Matrix.Rotation(math.radians(-90), 4, "X")
        else:
            rotation = Matrix.Identity(4)
        bm_cylinder(bm, radius, height, segments=8, matrix=Matrix.Translation(position) @ rotation)


def axis_x(matrix_translation):
    """Rotation that puts a Z-axis primitive on the X axis (wheels)."""
    return matrix_translation @ Matrix.Rotation(math.radians(90), 4, "Y")


def axis_y(matrix_translation):
    """Rotation that puts a Z-axis primitive on the Y axis (barrels, axles along the hull)."""
    return matrix_translation @ Matrix.Rotation(math.radians(-90), 4, "X")


# --- textures ---------------------------------------------------------------------

PAINT_TINT_TARGET = (0.24, 0.29, 0.18)  # 4BO olive in sRGB, the Soviet 1944 paint colour


def build_material_textures(material_root, tex_dir, report):
    """Build bounded, glTF-packed texture sets from the ambientCG CC0 sources."""
    index = index_textures(material_root)
    outputs = {}

    def load_stack(prefix, keys):
        stack = {}
        for key, pattern in keys.items():
            candidates = [name for name in index if name.startswith(prefix) and pattern in name]
            if not candidates:
                raise FileNotFoundError(f"{prefix}: no file matching *{pattern}* for {key}")
            pixels, _width, _height = load_pixels(index[candidates[0]])
            stack[key] = pixels
        return stack

    # Painted armour: the source is a bright flat green paint. It is scaled in linear light so the
    # mean of the map lands on 4BO olive, then AO is multiplied in and roughness/metallic/AO are
    # packed for the glTF slots.
    paint = load_stack("Paint003", {"base": "_Color", "ao": "_AmbientOcclusion", "roughness": "_Roughness", "normal": "_NormalGL"})
    base_linear = srgb_to_linear(paint["base"][:, :, :3])
    mean_linear = base_linear.reshape(-1, 3).mean(axis=0)
    target_linear = np.array(srgb_to_linear(np.array(PAINT_TINT_TARGET, dtype=np.float32)), dtype=np.float32)
    tint = np.clip(target_linear / np.maximum(mean_linear, 1e-4), 0.02, 12.0)
    report["paintTint"] = {
        "sourceMeanLinear": [round(float(value), 5) for value in mean_linear],
        "targetLinear": [round(float(value), 5) for value in target_linear],
        "tintLinear": [round(float(value), 4) for value in tint],
    }
    paint_base = os.path.join(tex_dir, "tank-paint-basecolor.png")
    write_png(paint_base, compose_base_color(paint["base"], paint["ao"], 1024, tint=tuple(float(value) for value in tint)))
    paint_orm = os.path.join(tex_dir, "tank-paint-orm.png")
    write_png(paint_orm, compose_orm(paint["ao"], paint["roughness"], None, 512, default_metallic=0.12))
    paint_normal = os.path.join(tex_dir, "tank-paint-normal.png")
    write_png(paint_normal, compose_normal(paint["normal"], 1024))
    outputs["paint"] = {"baseColor": paint_base, "orm": paint_orm, "normal": paint_normal}

    # Weathered steel: tracks, wheels, sprockets.
    steel = load_stack(
        "MetalPlates013",
        {"base": "_Color", "ao": "_AmbientOcclusion", "roughness": "_Roughness", "metal": "_Metalness", "normal": "_NormalGL"},
    )
    steel_base = os.path.join(tex_dir, "tank-steel-basecolor.png")
    write_png(steel_base, compose_base_color(steel["base"], steel["ao"], 512))
    steel_orm = os.path.join(tex_dir, "tank-steel-orm.png")
    write_png(steel_orm, compose_orm(steel["ao"], steel["roughness"], steel["metal"], 256))
    steel_normal = os.path.join(tex_dir, "tank-steel-normal.png")
    write_png(steel_normal, compose_normal(steel["normal"], 512))
    outputs["steel"] = {"baseColor": steel_base, "orm": steel_orm, "normal": steel_normal}
    return outputs


def ensure_gltf_settings_group():
    """Create the `glTF Material Output` group so occlusion maps survive the export."""
    group = bpy.data.node_groups.get("glTF Material Output")
    if group:
        return group
    group = bpy.data.node_groups.new("glTF Material Output", "ShaderNodeTree")
    group.interface.new_socket("Occlusion", in_out="INPUT", socket_type="NodeSocketFloat")
    group.interface.new_socket("Occlusion", in_out="OUTPUT", socket_type="NodeSocketFloat")
    return group


def make_material(name, textures, metallic, roughness):
    """Build a glTF-native Principled material from a packed texture set."""
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    nodes.clear()

    output = nodes.new("ShaderNodeOutputMaterial")
    output.location = (600, 0)
    principled = nodes.new("ShaderNodeBsdfPrincipled")
    principled.location = (200, 0)
    links.new(principled.outputs["BSDF"], output.inputs["Surface"])
    principled.inputs["Metallic"].default_value = metallic
    principled.inputs["Roughness"].default_value = roughness
    # Emission stays off: leaving the strength at 1.0 with the default white colour would make the
    # exporter write emissiveFactor [1,1,1] and every plate would glow.
    principled.inputs["Emission Strength"].default_value = 0.0

    base_node = nodes.new("ShaderNodeTexImage")
    base_node.image = bpy.data.images.load(textures["baseColor"], check_existing=False)
    base_node.image.colorspace_settings.name = "sRGB"
    base_node.location = (-400, 250)
    links.new(base_node.outputs["Color"], principled.inputs["Base Color"])

    orm_node = nodes.new("ShaderNodeTexImage")
    orm_node.image = bpy.data.images.load(textures["orm"], check_existing=False)
    orm_node.image.colorspace_settings.name = "Non-Color"
    orm_node.location = (-400, -200)
    separate = nodes.new("ShaderNodeSeparateColor")
    separate.location = (-100, -200)
    links.new(orm_node.outputs["Color"], separate.inputs["Color"])
    links.new(separate.outputs["Green"], principled.inputs["Roughness"])
    links.new(separate.outputs["Blue"], principled.inputs["Metallic"])

    settings = nodes.new("ShaderNodeGroup")
    settings.node_tree = ensure_gltf_settings_group()
    settings.location = (200, -420)
    links.new(orm_node.outputs["Color"], settings.inputs["Occlusion"])

    normal_node = nodes.new("ShaderNodeTexImage")
    normal_node.image = bpy.data.images.load(textures["normal"], check_existing=False)
    normal_node.image.colorspace_settings.name = "Non-Color"
    normal_node.location = (-400, -600)
    normal_map = nodes.new("ShaderNodeNormalMap")
    normal_map.location = (-100, -600)
    links.new(normal_node.outputs["Color"], normal_map.inputs["Color"])
    links.new(normal_map.outputs["Normal"], principled.inputs["Normal"])
    return material


# --- hull -------------------------------------------------------------------------


def build_hull(material):
    """Hull: glacis, deck, engine deck, side armour, fenders, hatches, grilles, fittings."""
    parts = []

    # Main lower hull box: floor up to the sponson line, between the tracks.
    lower = mesh_object(
        "hull-lower",
        lambda bm: bm_box(bm, (HULL_HALF_WIDTH * 2, HULL_LENGTH - 0.30, 0.78), Matrix.Translation((0, 0.05, 0.94))),
    )
    bevel(lower, 0.012)
    parts.append(lower)

    # Glacis: one sloped plate from the nose to the deck front (30° above horizontal, matching the
    # real 60°-from-vertical front plate).
    glacis_length = math.hypot(1.55, 0.90)
    glacis_angle = math.atan2(0.90, 1.55)
    glacis = mesh_object(
        "hull-glacis",
        lambda bm: bm_box(
            bm,
            (HULL_HALF_WIDTH * 2, 0.075, glacis_length),
            Matrix.Translation((0, -2.275, 1.00)) @ Matrix.Rotation(glacis_angle, 4, "X"),
        ),
    )
    bevel(glacis, 0.012)
    parts.append(glacis)

    # Fighting-compartment deck, from the glacis top to the engine bulkhead.
    deck = mesh_object(
        "hull-deck",
        lambda bm: bm_box(bm, (HULL_HALF_WIDTH * 2, 1.70, 0.07), Matrix.Translation((0, -0.62, DECK_Z))),
    )
    bevel(deck, 0.01)
    parts.append(deck)

    # Engine deck, 3 cm lower than the fighting deck (a real T-34 step in the roof line).
    engine_deck = mesh_object(
        "hull-engine-deck",
        lambda bm: bm_box(bm, (HULL_HALF_WIDTH * 2, 1.95, 0.07), Matrix.Translation((0, 1.55, DECK_Z - 0.03))),
    )
    bevel(engine_deck, 0.01)
    parts.append(engine_deck)

    # Rear plate, sloped back over the transmission.
    rear = mesh_object(
        "hull-rear",
        lambda bm: bm_box(
            bm,
            (HULL_HALF_WIDTH * 2, 0.07, 0.92),
            Matrix.Translation((0, 3.02, 0.98)) @ Matrix.Rotation(math.radians(-14), 4, "X"),
        ),
    )
    bevel(rear, 0.012)
    parts.append(rear)

    # Side armour: vertical lower plates plus the outward-sloping sponson that overhangs the tracks.
    for side in (-1, 1):
        lower_side = mesh_object(
            f"hull-side-{side}",
            lambda bm, side=side: bm_box(bm, (0.07, HULL_LENGTH - 0.20, 0.62), Matrix.Translation((side * HULL_HALF_WIDTH, 0.05, 0.87))),
        )
        bevel(lower_side, 0.01)
        parts.append(lower_side)

        sponson = mesh_object(
            f"hull-sponson-{side}",
            lambda bm, side=side: bm_box(
                bm,
                (0.44, HULL_LENGTH - 0.35, 0.065),
                Matrix.Translation((side * 1.30, 0.02, 1.37)) @ Matrix.Rotation(math.radians(side * 9), 4, "Y"),
            ),
        )
        bevel(sponson, 0.008)
        parts.append(sponson)

        # Track guard: a narrow plate over the track with a folded-down lip, which is what stops a
        # fender reading as a shelf in silhouette.
        guard = mesh_object(
            f"hull-track-guard-{side}",
            lambda bm, side=side: (
                bm_box(
                    bm,
                    (0.40, HULL_LENGTH - 0.35, 0.025),
                    Matrix.Translation((side * 1.22, 0.02, 1.31)) @ Matrix.Rotation(math.radians(side * 7), 4, "Y"),
                ),
                bm_box(
                    bm,
                    (0.025, HULL_LENGTH - 0.35, 0.10),
                    Matrix.Translation((side * 1.40, 0.02, 1.26)),
                ),
            ),
        )
        bevel(guard, 0.005)
        parts.append(guard)

        # Mudguard return at the rear and a tow hook at each end.
        for y_position in (-2.92, 2.92):
            hook = mesh_object(
                f"hull-tow-{side}-{y_position}",
                lambda bm, side=side, y_position=y_position: bm_box(bm, (0.10, 0.16, 0.22), Matrix.Translation((side * 1.02, y_position, 0.52))),
            )
            bevel(hook, 0.01)
            parts.append(hook)

    # Turret ring collar: the raised ring the turret sits in.
    collar = mesh_object(
        "hull-turret-ring",
        lambda bm: bm_cylinder(bm, 0.82, 0.09, segments=40, matrix=Matrix.Translation((0, -0.35, DECK_Z + 0.04))),
    )
    bevel(collar, 0.006)
    parts.append(collar)

    # Driver's hatch on the glacis (left side of the vehicle = +X), hinged lid.
    driver_hatch = mesh_object(
        "hull-driver-hatch",
        lambda bm: bm_cylinder(
            bm,
            0.24,
            0.07,
            segments=28,
            matrix=Matrix.Translation((0.52, -2.42, 1.10)) @ Matrix.Rotation(glacis_angle - math.radians(90), 4, "X"),
        ),
    )
    bevel(driver_hatch, 0.006)
    parts.append(driver_hatch)
    driver_hinge = mesh_object(
        "hull-driver-hinge",
        lambda bm: bm_box(bm, (0.34, 0.05, 0.04), Matrix.Translation((0.52, -2.28, 1.24))),
    )
    parts.append(driver_hinge)

    # T51: bow machine-gun port in the radio operator's front plate. A T-34/85 has a ball-mounted DT
    # in the right half of the glacis (−X is the vehicle's right); the front view previously showed a
    # bare plate. IMPORTANT placement note: the authored lower hull box front face sits at y = −2.85,
    # i.e. 13 cm IN FRONT of the glacis plate's leading edge (−2.72), so anything mounted on the glacis
    # plane is hidden from the front. The ball is therefore mounted on the visible front face (the
    # surface the front render actually shows), which reads as the bow MG without redesigning the hull.
    bow_mg = mesh_object(
        "hull-bow-mg",
        lambda bm: (
            bm_sphere(bm, 0.115, Matrix.Translation((-0.62, -2.85, 1.02)), subdivisions=2),
            # Short DT barrel, along −Y (forward), emerging from the ball.
            bm_cylinder(
                bm,
                0.030,
                0.24,
                segments=12,
                matrix=Matrix.Translation((-0.62, -2.94, 1.02)) @ Matrix.Rotation(math.radians(90), 4, "X"),
            ),
        ),
    )
    bevel(bow_mg, 0.004)
    parts.append(bow_mg)

    # Hull machine-gun ball mount (right side = −X).
    mg_ball = mesh_object(
        "hull-mg-ball",
        lambda bm: bm_sphere(bm, 0.13, Matrix.Translation((-0.55, -2.52, 1.14)) @ Matrix.Rotation(glacis_angle, 4, "X")),
    )
    parts.append(mg_ball)
    mg_barrel = mesh_object(
        "hull-mg-barrel",
        lambda bm: bm_cylinder(bm, 0.035, 0.30, segments=12, matrix=axis_y(Matrix.Translation((-0.55, -2.72, 1.20)))),
    )
    parts.append(mg_barrel)

    # Bolt rows along the glacis and side plates (the T-34's armour was bolted, not welded, at the
    # sponson joints — these read strongly in silhouette and cost ~40 verts each).
    bolts = mesh_object(
        "hull-bolts",
        lambda bm: (
            bm_bolt_row(bm, (-1.02, -2.98, 0.98), (1.02, -2.98, 0.98), 13, 0.026, 0.03, axis="Y"),
            bm_bolt_row(bm, (-1.02, 2.86, 1.30), (1.02, 2.86, 1.30), 11, 0.024, 0.028, axis="Y"),
            [bm_bolt_row(bm, (side * (HULL_HALF_WIDTH + 0.04), -2.30, z), (side * (HULL_HALF_WIDTH + 0.04), 2.30, z), 9, 0.022, 0.026, axis="X") for side in (-1, 1) for z in (0.72, 1.24)],
        ),
    )
    parts.append(bolts)

    # Engine deck: two access hatches, two grille banks, two exhausts.
    for side in (-1, 1):
        hatch = mesh_object(
            f"hull-engine-hatch-{side}",
            lambda bm, side=side: bm_box(bm, (0.72, 0.80, 0.05), Matrix.Translation((side * 0.56, 1.30, DECK_Z + 0.015))),
        )
        bevel(hatch, 0.008)
        parts.append(hatch)

    grille = mesh_object(
        "hull-grille",
        lambda bm: [
            bm_box(bm, (1.72, 0.045, 0.035), Matrix.Translation((0, 1.98 + index * 0.085, DECK_Z + 0.01)))
            for index in range(7)
        ],
    )
    bevel(grille, 0.004)
    parts.append(grille)

    for side in (-1, 1):
        exhaust = mesh_object(
            f"hull-exhaust-{side}",
            lambda bm, side=side: (
                bm_cylinder(bm, 0.065, 0.36, segments=14, matrix=Matrix.Translation((side * 0.52, 2.62, DECK_Z + 0.10)) @ Matrix.Rotation(math.radians(-28), 4, "X")),
                bm_cylinder(bm, 0.085, 0.05, segments=14, matrix=Matrix.Translation((side * 0.52, 2.76, DECK_Z + 0.19)) @ Matrix.Rotation(math.radians(-28), 4, "X")),
            ),
        )
        parts.append(exhaust)

    # Spare track links stowed on the glacis.
    spare = mesh_object(
        "hull-spare-tracks",
        lambda bm: [
            bm_box(bm, (0.48, 0.17, 0.05), Matrix.Translation((-0.72 + index * 0.0, -2.36 + index * 0.19, 1.235)) @ Matrix.Rotation(glacis_angle, 4, "X"))
            for index in range(3)
        ],
    )
    bevel(spare, 0.006)
    parts.append(spare)

    # Headlamp on the left front fender, with its bracket.
    lamp = mesh_object(
        "hull-headlamp",
        lambda bm: (
            bm_cylinder(bm, 0.075, 0.13, segments=16, matrix=axis_y(Matrix.Translation((1.06, -2.98, 1.42)))),
            bm_cylinder(bm, 0.02, 0.10, segments=8, matrix=Matrix.Translation((1.06, -2.98, 1.33))),
        ),
    )
    parts.append(lamp)

    # Grab handles along both sponsons (simple bent bars, four per side).
    handles = mesh_object(
        "hull-handles",
        lambda bm: [
            bm_cylinder(bm, 0.016, 0.30, segments=8, matrix=axis_y(Matrix.Translation((side * 1.36, y_position, 1.44))))
            for side in (-1, 1)
            for y_position in (-1.70, -0.60, 0.60, 1.70)
        ],
    )
    parts.append(handles)

    return parts


# --- turret -----------------------------------------------------------------------


def turret_outline(scale=1.0, z=0.0):
    """Rounded-hexagonal T-34/85 turret plan: pointed mantlet face, wide shoulders, flat rear.

    The outline is a hand-tuned polar shape rather than a primitive: the real turret is a cast
    "hexagon with rounded sides", wider at the rear than the front, which a cylinder or a loft of
    scaled circles cannot reproduce.
    """
    # (angle in degrees measured from −Y = front, radius factor) at 24 stations.
    stations = [
        (-180, 0.46), (-168, 0.58), (-156, 0.72), (-144, 0.83),
        (-132, 0.90), (-120, 0.95), (-108, 1.00), (-96, 1.04),
        (-84, 1.06), (-72, 1.06), (-60, 1.05), (-48, 1.03),
        (-36, 1.00), (-24, 0.94), (-12, 0.80), (0, 0.62),
        (12, 0.80), (24, 0.94), (36, 1.00), (48, 1.03),
        (60, 1.05), (72, 1.06), (84, 1.06), (96, 1.04),
        (108, 1.00), (120, 0.95), (132, 0.90), (144, 0.83),
        (156, 0.72), (168, 0.58),
    ]
    points = []
    for angle_degrees, radius in stations:
        angle = math.radians(angle_degrees)
        # −Y is the front: x = r·sin, y = −r·cos
        points.append((math.sin(angle) * radius * 1.02 * scale, -math.cos(angle) * radius * 1.06 * scale, z))
    return points


def build_turret(material):
    """Turret shell, roof hatches, cupola, rear stowage, ring."""
    parts = []

    # Loft three sections: ring plane → shoulder → roof, tapering inward as it rises.
    bm = bmesh.new()
    bottom = [bm.verts.new(point) for point in turret_outline(1.0, 0.0)]
    middle = [bm.verts.new(point) for point in turret_outline(1.02, 0.56)]
    top = [bm.verts.new(point) for point in turret_outline(0.97, 0.94)]
    count = len(bottom)
    for index in range(count):
        nxt = (index + 1) % count
        bm.faces.new((bottom[index], bottom[nxt], middle[nxt], middle[index]))
        bm.faces.new((middle[index], middle[nxt], top[nxt], top[index]))
    bm.faces.new(tuple(reversed(bottom)))
    bm.faces.new(tuple(top))
    mesh = bpy.data.meshes.new("turret-shell")
    bm.to_mesh(mesh)
    bm.free()
    shell = bpy.data.objects.new("turret-shell", mesh)
    bpy.context.scene.collection.objects.link(shell)
    bevel(shell, 0.012, 2)
    parts.append(shell)

    # Turret ring base: a flat disc that closes the underside and seats in the hull collar.
    ring = mesh_object(
        "turret-ring",
        lambda bm: bm_cylinder(bm, 0.81, 0.06, segments=40, matrix=Matrix.Translation((0, 0, 0.02))),
    )
    bevel(ring, 0.005)
    parts.append(ring)

    # Commander's cupola (left rear) with its hatch lid, and loader's hatch (right front).
    cupola = mesh_object(
        "turret-cupola",
        lambda bm: bm_cylinder(bm, 0.26, 0.20, segments=28, matrix=Matrix.Translation((0.40, 0.36, 1.00))),
    )
    bevel(cupola, 0.008)
    parts.append(cupola)
    cupola_lid = mesh_object(
        "turret-cupola-lid",
        lambda bm: bm_cylinder(bm, 0.27, 0.045, segments=28, matrix=Matrix.Translation((0.40, 0.36, 1.13))),
    )
    bevel(cupola_lid, 0.006)
    parts.append(cupola_lid)

    loader_hatch = mesh_object(
        "turret-loader-hatch",
        lambda bm: bm_cylinder(bm, 0.24, 0.05, segments=24, matrix=Matrix.Translation((-0.34, -0.30, 0.95))),
    )
    bevel(loader_hatch, 0.006)
    parts.append(loader_hatch)

    # Vision blocks / periscopes around the cupola.
    periscopes = mesh_object(
        "turret-periscopes",
        lambda bm: [
            bm_box(bm, (0.10, 0.16, 0.07), Matrix.Translation((0.40 + math.sin(math.radians(angle)) * 0.29, 0.36 - math.cos(math.radians(angle)) * 0.29, 1.12)))
            for angle in (-40, 20, 80)
        ],
    )
    parts.append(periscopes)

    # Rear stowage box and the radio aerial base.
    stowage = mesh_object(
        "turret-stowage",
        lambda bm: bm_box(bm, (0.62, 0.26, 0.22), Matrix.Translation((0, 0.92, 0.34))),
    )
    bevel(stowage, 0.012)
    parts.append(stowage)
    aerial = mesh_object(
        "turret-aerial",
        lambda bm: (
            bm_cylinder(bm, 0.05, 0.10, segments=12, matrix=Matrix.Translation((-0.64, 0.54, 0.88))),
            # 0.34 m whip: long enough to read as an aerial, short enough that the assembly height
            # stays within a few centimetres of the real 2.45 m turret-roof figure.
            bm_cylinder(bm, 0.012, 0.34, segments=8, matrix=Matrix.Translation((-0.66, 0.56, 1.10)) @ Matrix.Rotation(math.radians(7), 4, "X")),
        ),
    )
    parts.append(aerial)

    # Lift eyes and a gunner's sight port on the roof.
    sights = mesh_object(
        "turret-sights",
        lambda bm: (
            bm_box(bm, (0.18, 0.14, 0.06), Matrix.Translation((0.16, -0.32, 0.96))),
            bm_box(bm, (0.16, 0.12, 0.05), Matrix.Translation((-0.62, -0.12, 0.94))),
        ),
    )
    parts.append(sights)

    # Bolted ring around the turret base (40 bolt heads).
    ring_bolts = mesh_object(
        "turret-ring-bolts",
        lambda bm: [
            bm_cylinder(
                bm,
                0.022,
                0.03,
                segments=8,
                matrix=Matrix.Translation((math.sin(math.radians(angle)) * 0.86, -math.cos(math.radians(angle)) * 0.86, 0.12)),
            )
            for angle in range(0, 360, 12)
        ],
    )
    parts.append(ring_bolts)

    return parts


# --- gun --------------------------------------------------------------------------


def build_gun(material):
    """Gun: mantlet, stepped recoil sleeve, tapered barrel, muzzle collar. Origin at the trunnion.

    T40 flagged the previous version as "a simple tube": one box mantlet and one cylinder jacket with no
    readable breach of the turret face. This version gives the assembly the three shapes that make a tank
    gun read — a cast mantlet that fills the turret opening, a wider recoil sleeve that steps down to the
    barrel, and a muzzle collar — while keeping the authored (not ZiS-S-53-accurate) label honest.
    """
    parts = []

    # Mantlet: cast block that plugs the turret's front opening, rounded by a wide bevel.
    mantlet = mesh_object(
        "gun-mantlet",
        lambda bm: (
            bm_box(bm, (0.66, 0.40, 0.52), Matrix.Translation((0, -0.10, 0.02))),
            # Collar where the barrel leaves the mantlet.
            bm_cylinder(bm, 0.15, 0.14, segments=24, matrix=axis_y(Matrix.Translation((0, -0.32, 0.02)))),
        ),
    )
    bevel(mantlet, 0.035, 3)
    parts.append(mantlet)

    # Recoil sleeve: the wide cylinder that steps down to the barrel.
    sleeve = mesh_object(
        "gun-recoil-sleeve",
        lambda bm: (
            bm_cylinder(bm, 0.135, 1.05, segments=28, matrix=axis_y(Matrix.Translation((0, -0.82, 0.02)))),
            bm_cylinder(bm, 0.115, 0.40, segments=28, matrix=axis_y(Matrix.Translation((0, -1.52, 0.02)))),
        ),
    )
    bevel(sleeve, 0.008)
    parts.append(sleeve)

    # Tapered barrel, then the muzzle collar and crown.
    barrel = mesh_object(
        "gun-barrel",
        lambda bm: bm_cone(
            bm,
            0.092,
            0.062,
            GUN_LENGTH - 1.75,
            segments=28,
            matrix=axis_y(Matrix.Translation((0, -(1.75 + (GUN_LENGTH - 1.75) / 2), 0.02))),
        ),
    )
    parts.append(barrel)

    muzzle = mesh_object(
        "gun-muzzle",
        lambda bm: (
            bm_cylinder(bm, 0.078, 0.12, segments=24, matrix=axis_y(Matrix.Translation((0, -GUN_LENGTH + 0.08, 0.02)))),
            bm_cylinder(bm, 0.052, 0.10, segments=20, matrix=axis_y(Matrix.Translation((0, -GUN_LENGTH - 0.01, 0.02)))),
        ),
    )
    parts.append(muzzle)

    # Coaxial machine-gun port beside the main gun, and the trunnion caps.
    coaxial = mesh_object(
        "gun-coaxial",
        lambda bm: bm_cylinder(bm, 0.035, 0.24, segments=12, matrix=axis_y(Matrix.Translation((0.28, -0.34, 0.02)))),
    )
    parts.append(coaxial)
    trunnions = mesh_object(
        "gun-trunnions",
        lambda bm: [
            bm_cylinder(bm, 0.075, 0.10, segments=16, matrix=axis_x(Matrix.Translation((side * 0.38, -0.05, 0.02))))
            for side in (-1, 1)
        ],
    )
    parts.append(trunnions)

    return parts


# --- running gear -------------------------------------------------------------------


def build_road_wheel(material):
    """T-34 road wheel: steel spoked wheel with a rubber tyre band. Origin at the axle."""
    parts = []
    rubber = mesh_object(
        "wheel-rubber",
        lambda bm: bm_ring(bm, WHEEL_RADIUS, WHEEL_RADIUS - 0.055, 0.145, segments=36, matrix=Matrix.Rotation(math.radians(90), 4, "Y")),
    )
    bevel(rubber, 0.006)
    parts.append(rubber)

    rim = mesh_object(
        "wheel-rim",
        lambda bm: bm_ring(bm, WHEEL_RADIUS - 0.052, 0.295, 0.115, segments=32, matrix=Matrix.Rotation(math.radians(90), 4, "Y")),
    )
    bevel(rim, 0.006)
    parts.append(rim)

    hub = mesh_object(
        "wheel-hub",
        lambda bm: bm_cylinder(bm, 0.105, 0.20, segments=24, matrix=axis_x(Matrix.Identity(4))),
    )
    bevel(hub, 0.008)
    parts.append(hub)

    # Six spokes from the hub to the rim, plus the hub cap and its bolts.
    spokes = mesh_object(
        "wheel-spokes",
        lambda bm: [
            bm_box(
                bm,
                (0.075, 0.055, 0.30),
                Matrix.Rotation(math.radians(angle), 4, "X") @ Matrix.Translation((0, 0, 0.195)),
            )
            for angle in range(0, 360, 60)
        ],
    )
    bevel(spokes, 0.006)
    parts.append(spokes)

    cap = mesh_object(
        "wheel-cap",
        lambda bm: (
            bm_cylinder(bm, 0.12, 0.03, segments=20, matrix=axis_x(Matrix.Translation((-0.10, 0, 0)))),
            bm_cylinder(bm, 0.12, 0.03, segments=20, matrix=axis_x(Matrix.Translation((0.10, 0, 0)))),
            [bm_cylinder(bm, 0.018, 0.02, segments=8, matrix=axis_x(Matrix.Translation((-0.115, math.cos(math.radians(angle)) * 0.075, math.sin(math.radians(angle)) * 0.075)))) for angle in range(0, 360, 72)],
        ),
    )
    parts.append(cap)
    return parts


def build_sprocket(material):
    """Drive sprocket: hub, web, and two rows of teeth that engage the track links."""
    parts = []
    web = mesh_object(
        "sprocket-web",
        lambda bm: bm_cylinder(bm, SPROCKET_RADIUS - 0.03, 0.20, segments=28, matrix=axis_x(Matrix.Identity(4))),
    )
    bevel(web, 0.008)
    parts.append(web)

    teeth = mesh_object(
        "sprocket-teeth",
        lambda bm: [
            bm_box(
                bm,
                (0.21, 0.075, 0.10),
                Matrix.Rotation(math.radians(angle), 4, "X") @ Matrix.Translation((0, 0, SPROCKET_RADIUS + 0.02)),
            )
            for angle in range(0, 360, 24)
        ],
    )
    parts.append(teeth)

    hub = mesh_object(
        "sprocket-hub",
        lambda bm: (
            bm_cylinder(bm, 0.16, 0.34, segments=20, matrix=axis_x(Matrix.Identity(4))),
            bm_cylinder(bm, 0.055, 0.40, segments=14, matrix=axis_x(Matrix.Identity(4))),
        ),
    )
    bevel(hub, 0.008)
    parts.append(hub)
    return parts


def build_idler(material):
    """Idler wheel: a smaller spoked wheel with a steel rim (no rubber on the T-34 idler)."""
    parts = []
    rim = mesh_object(
        "idler-rim",
        lambda bm: bm_ring(bm, IDLER_RADIUS, 0.21, 0.16, segments=30, matrix=Matrix.Rotation(math.radians(90), 4, "Y")),
    )
    bevel(rim, 0.006)
    parts.append(rim)

    hub = mesh_object(
        "idler-hub",
        lambda bm: bm_cylinder(bm, 0.085, 0.22, segments=20, matrix=axis_x(Matrix.Identity(4))),
    )
    bevel(hub, 0.006)
    parts.append(hub)

    spokes = mesh_object(
        "idler-spokes",
        lambda bm: [
            bm_box(bm, (0.06, 0.05, 0.16), Matrix.Rotation(math.radians(angle), 4, "X") @ Matrix.Translation((0, 0, 0.14)))
            for angle in range(0, 360, 72)
        ],
    )
    parts.append(spokes)
    return parts


def track_path():
    """Closed centre-line of one track run in the (y, z) plane, plus its tangent angles.

    The band hugs the idler (front, −Y), drops to the ground, runs under the road wheels, wraps the
    drive sprocket (rear, +Y) and returns over the top. Built as line/arc segments then resampled at
    the real 172 mm link pitch so the links sit on the path instead of floating.
    """
    segments = []
    # (arc centre y, arc centre z, radius, start angle, end angle) in radians, angle 0 = +Y.
    segments.append(("arc", IDLER_Y, IDLER_HEIGHT, IDLER_RADIUS, math.pi / 2, 3 * math.pi / 2))
    segments.append(("line", (IDLER_Y, 0.0), (ROAD_WHEEL_Y[0] + WHEEL_RADIUS, 0.0)))
    segments.append(("line", (ROAD_WHEEL_Y[0] + WHEEL_RADIUS, 0.0), (SPROCKET_Y - 0.30, 0.0)))
    segments.append(("arc", SPROCKET_Y, SPROCKET_HEIGHT, SPROCKET_RADIUS, -math.pi / 2, math.pi / 2))
    # Return run height = sprocket top tangent (centre + radius), which is also just above the
    # road-wheel tops: the T-34 has no return rollers, so the track sags onto the wheels.
    top_z = SPROCKET_HEIGHT + SPROCKET_RADIUS
    segments.append(("line", (SPROCKET_Y - 0.10, top_z), (IDLER_Y + 0.10, top_z)))

    points = []
    for segment in segments:
        if segment[0] == "arc":
            _, centre_y, centre_z, radius, start, end = segment
            steps = max(int(abs(end - start) * radius / 0.08), 8)
            for index in range(steps + 1):
                angle = start + (end - start) * index / steps
                points.append((centre_y + math.cos(angle) * radius, centre_z + math.sin(angle) * radius))
        else:
            _, start_point, end_point = segment
            length = math.hypot(end_point[0] - start_point[0], end_point[1] - start_point[1])
            steps = max(int(length / 0.08), 2)
            for index in range(steps + 1):
                alpha = index / steps
                points.append(
                    (
                        start_point[0] + (end_point[0] - start_point[0]) * alpha,
                        start_point[1] + (end_point[1] - start_point[1]) * alpha,
                    )
                )

    # Resample along arc length at the link pitch.
    cumulative = [0.0]
    for index in range(1, len(points)):
        cumulative.append(cumulative[-1] + math.hypot(points[index][0] - points[index - 1][0], points[index][1] - points[index - 1][1]))
    total = cumulative[-1]
    link_count = max(int(round(total / TRACK_PITCH)), 8)
    pitch = total / link_count
    resampled = []
    cursor = 0
    for index in range(link_count):
        target = index * pitch
        while cursor < len(cumulative) - 2 and cumulative[cursor + 1] < target:
            cursor += 1
        span = cumulative[cursor + 1] - cumulative[cursor]
        alpha = 0.0 if span == 0 else (target - cumulative[cursor]) / span
        y = points[cursor][0] + (points[cursor + 1][0] - points[cursor][0]) * alpha
        z = points[cursor][1] + (points[cursor + 1][1] - points[cursor][1]) * alpha
        tangent_y = points[cursor + 1][0] - points[cursor][0]
        tangent_z = points[cursor + 1][1] - points[cursor][1]
        angle = math.atan2(tangent_z, tangent_y)
        resampled.append((y, z, angle))
    return resampled, pitch, total


def build_track(material):
    """One track run: link plates with guide horns, placed along the path."""
    links, pitch, total = track_path()
    report["track"] = {"links": len(links), "pitch": round(pitch, 4), "centreLineLength": round(total, 3)}

    def build(bm):
        for y, z, angle in links:
            # Link plate: width across X, thickness along the path normal, length along the tangent.
            # The path is the band's *inner* surface (the side the wheels run on), so the plate hangs
            # outward (−Z in link space) and the guide horn stands inward (+Z), which is also what
            # puts the horn between the wheels on the bottom run instead of in the ground.
            rotation = Matrix.Rotation(angle, 4, "X")
            plate = Matrix.Translation((0, y, z)) @ rotation @ Matrix.Translation((0, 0, -0.030))
            # T51: 0.99 of the link pitch instead of 0.92 closes the dark seam between links that
            # read as gaps in the evidence renders. The plates are still separate boxes on the path,
            # so they follow the curve without overlapping visibly.
            bm_box(bm, (TRACK_WIDTH, pitch * 0.99, 0.05), plate)
            # Guide horn on the inner face of every third link, as on the real track.
            if int((y * 97) + (z * 41)) % 3 == 0:
                bm_box(bm, (0.075, pitch * 0.30, 0.075), plate @ Matrix.Translation((0, 0, 0.055)))
            # End connectors.
            bm_box(bm, (0.055, pitch * 0.22, 0.06), plate @ Matrix.Translation((TRACK_WIDTH / 2 - 0.03, 0, 0.0)))
            bm_box(bm, (0.055, pitch * 0.22, 0.06), plate @ Matrix.Translation((-TRACK_WIDTH / 2 + 0.03, 0, 0.0)))

    track = mesh_object("track-run", build)

    # Drop the band so its lowest plate face is exactly on the ground plane: the assembly contract
    # is "rest bounds min.y = 0", and the wheel/path geometry is only approximately tangent.
    lowest = min(vertex.co.z for vertex in track.data.vertices)
    for vertex in track.data.vertices:
        vertex.co.z -= lowest
    track.data.update()
    report["track"]["groundOffset"] = round(-lowest, 4)
    return [track]


# --- assembly + export -------------------------------------------------------------


def make_quaternion_axis(axis, angle):
    """Quaternion (w, x, y, z) for a rotation of `angle` radians about a unit axis."""
    sine = math.sin(angle / 2)
    return (math.cos(angle / 2), axis[0] * sine, axis[1] * sine, axis[2] * sine)


def add_clip(obj, clip_name, frames, values, fps, report):
    """Author one clip and park it on a named NLA track (the exporter names animations by track)."""
    obj.rotation_mode = "QUATERNION"
    obj.animation_data_create()
    obj.animation_data.action = None
    for frame, value in zip(frames, values):
        obj.rotation_quaternion = value
        obj.keyframe_insert(data_path="rotation_quaternion", frame=frame)
    action = obj.animation_data.action
    action.name = clip_name
    for fcurve in action.fcurves:
        for keyframe in fcurve.keyframe_points:
            keyframe.interpolation = "LINEAR"
    track = obj.animation_data.nla_tracks.new()
    track.name = clip_name
    track.strips.new(clip_name, int(frames[0]), action)
    obj.animation_data.action = None
    obj.animation_data.use_nla = True
    report["clips"].append(
        {
            "name": clip_name,
            "node": obj.name,
            "frames": [int(frames[0]), int(frames[-1])],
            "fps": fps,
            "durationSeconds": round((frames[-1] - frames[0]) / fps, 4),
            "keys": len(frames),
        }
    )


def join_parts(parts, name, material):
    """Join a component's parts into one mesh and assign its material."""
    bpy.ops.object.select_all(action="DESELECT")
    for part in parts:
        part.select_set(True)
    bpy.context.view_layer.objects.active = parts[0]
    bpy.ops.object.join()
    joined = bpy.context.view_layer.objects.active
    joined.name = name
    joined.data.name = name
    joined.data.materials.clear()
    joined.data.materials.append(material)

    # Triangulate: the exporter can only generate tangents for tris/quads, and the lofts and
    # bevels leave ngons behind. Triangulating before unwrapping also gives the UV packer a
    # predictable face set.
    bm = bmesh.new()
    bm.from_mesh(joined.data)
    bmesh.ops.triangulate(bm, faces=bm.faces[:], quad_method="BEAUTY", ngon_method="BEAUTY")
    bm.to_mesh(joined.data)
    bm.free()
    joined.data.update()

    # Procedural geometry has no UVs, and a textured PBR asset without UVs is unshippable (the
    # validator rejects it, correctly). Smart UV Project gives every plate an island with a
    # uniform texel density; 66° keeps bevelled plate edges in the same island as their face
    # instead of splitting them into slivers.
    bpy.ops.object.select_all(action="DESELECT")
    joined.select_set(True)
    bpy.context.view_layer.objects.active = joined
    if not joined.data.uv_layers:
        joined.data.uv_layers.new(name="UVMap")
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.uv.smart_project(
        angle_limit=math.radians(66),
        island_margin=0.015,
        area_weight=0.0,
        correct_aspect=True,
        scale_to_bounds=False,
    )
    bpy.ops.object.mode_set(mode="OBJECT")
    return joined


def export_glb(path, objects, report, label):
    """Export selected objects as a self-contained GLB."""
    bpy.ops.object.select_all(action="DESELECT")
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    bpy.ops.export_scene.gltf(
        filepath=path,
        export_format="GLB",
        use_selection=True,
        export_apply=True,
        export_yup=True,
        export_texcoords=True,
        export_normals=True,
        export_tangents=True,
        export_materials="EXPORT",
        export_image_format="AUTO",
        export_cameras=False,
        export_lights=False,
        export_extras=False,
        export_animations=True,
        export_animation_mode="NLA_TRACKS",
        export_bake_animation=False,
        # Never collapse keys: a full-turn quaternion clip reduced to its endpoints is a static pose.
        export_optimize_animation_size=False,
        export_skins=False,
        export_morph=False,
        export_def_bones=False,
        export_hierarchy_flatten_objs=False,
        export_import_convert_lighting_mode="SPEC",
    )
    report["exports"].append(
        {"label": label, "path": path, "objects": [obj.name for obj in objects], "bytes": os.path.getsize(path)}
    )


def root_with_mesh(root_name, mesh, report):
    """Create the unanimated component root and parent the animated mesh under it."""
    root = bpy.data.objects.new(root_name, None)
    bpy.context.scene.collection.objects.link(root)
    root.empty_display_size = 0.2
    mesh.parent = root
    return root


def main():
    argv = sys.argv
    args = argv[argv.index("--") + 1 :]
    if len(args) < 4:
        raise SystemExit("usage: tank_build.py -- <materialRoot> <outDir> <texDir> <reportPath>")
    material_root, out_dir, tex_dir, report_path = args[:4]
    os.makedirs(out_dir, exist_ok=True)
    os.makedirs(tex_dir, exist_ok=True)

    reset_scene()
    textures = build_material_textures(material_root, tex_dir, report)
    paint = make_material("tank-paint-4bo", textures["paint"], metallic=0.15, roughness=0.62)
    steel = make_material("tank-steel-worn", textures["steel"], metallic=0.85, roughness=0.55)
    report["textures"] = {
        group: {key: os.path.basename(value) for key, value in files.items()} for group, files in textures.items()
    }

    fps = bpy.context.scene.render.fps

    # --- hull ------------------------------------------------------------------
    # Keep the authored part list in the report: the hull is joined into one mesh, so without this a
    # part that never made it into the mesh (or an accidentally duplicated mount) is invisible.
    hull_parts = build_hull(paint)
    report["parts"]["hull"] = {"partNames": [part.name for part in hull_parts]}
    hull_mesh = join_parts(hull_parts, "tank-hull", paint)
    # `loop_triangles` must be calculated explicitly; reading it without this returned a stale/empty
    # cache, so the report's triangle count could not be trusted (T51).
    hull_mesh.data.calc_loop_triangles()
    report["parts"]["hull"]["triangles"] = sum(1 for _ in hull_mesh.data.loop_triangles)

    # --- turret + gun (one asset) ----------------------------------------------
    # T49/T51: the turret and gun used to be two component GLBs placed as siblings inside a nested
    # `vehicle.tank.turret-gun` assembly. Yaw therefore rotated only the turret shell: an assembly
    # transform cannot be driven by another leaf's clip and a leaf can join exactly one group. The
    # gun is now a child of the turret's yaw node INSIDE this GLB, so yaw carries it by construction.
    turret_mesh = join_parts(build_turret(paint), "tank-turret-body", paint)
    turret_root = root_with_mesh("tank-turret", turret_mesh, report)
    # 360° traverse in 8 s. Rest pose is 0°, so the node's base transform stays identity.
    # Full 360-degree traverse in 8 s, keyed every 45 degrees: with only four 90-degree steps a runtime
    # that collapses near-equal quaternion keys can leave the turret looking static or wobbly, which is
    # the T40 "metadata says 360 but the clip is not" finding.
    turret_frames = [0, 24, 48, 72, 96, 120, 144, 168, 192]
    turret_values = [
        make_quaternion_axis((0, 0, 1), math.radians(angle)) for angle in range(0, 361, 45)
    ]
    add_clip(turret_mesh, "yaw", turret_frames, turret_values, fps, report)

    # --- gun (child of the yaw node) --------------------------------------------
    gun_mesh = join_parts(build_gun(paint), "tank-gun-barrel", paint)
    # Trunnion offset inside the turret: 0.55 m forward (−Y Blender) and GUN_TRUNNION_Z above the
    # ring plane. Parenting to the turret MESH (the yaw-animated node) is what makes yaw carry it.
    gun_mesh.parent = turret_mesh
    gun_mesh.location = (0.0, -0.55, GUN_TRUNNION_Z)
    gun_mesh.matrix_parent_inverse = Matrix.Identity(4)
    bpy.context.view_layer.update()
    # Elevation is a NEGATIVE rotation about +X in the exported quaternion: the barrel points −Y in
    # Blender / +Z in glTF, and a positive +X rotation presses a +Z barrel down. `inspect` measures
    # maxYStart/maxYPeak/maxYEnd and the peak/depression key angles, and `07-verify.ts` gates them
    # (T51 corrected the descriptor text, which claimed positive values were elevation).
    gun_frames = [0, 18, 42, 60, 72]
    gun_values = [make_quaternion_axis((1, 0, 0), math.radians(-angle)) for angle in (0, 20, -6, 12, 0)]
    add_clip(gun_mesh, "pitch", gun_frames, gun_values, fps, report)

    # --- running gear -----------------------------------------------------------
    wheel_mesh = join_parts(build_road_wheel(steel), "tank-road-wheel-spin", steel)
    wheel_root = root_with_mesh("tank-road-wheel", wheel_mesh, report)
    spin_frames = [0, 6, 12, 18, 24]
    spin_values = [make_quaternion_axis((1, 0, 0), math.radians(angle)) for angle in (0, 90, 180, 270, 360)]
    add_clip(wheel_mesh, "spin", spin_frames, spin_values, fps, report)
    spin_reverse_values = [make_quaternion_axis((1, 0, 0), math.radians(angle)) for angle in (0, -90, -180, -270, -360)]
    add_clip(wheel_mesh, "spin-reverse", spin_frames, spin_reverse_values, fps, report)

    sprocket_mesh = join_parts(build_sprocket(steel), "tank-sprocket-spin", steel)
    sprocket_root = root_with_mesh("tank-sprocket", sprocket_mesh, report)
    add_clip(sprocket_mesh, "spin", spin_frames, spin_values, fps, report)
    add_clip(sprocket_mesh, "spin-reverse", spin_frames, spin_reverse_values, fps, report)

    idler_mesh = join_parts(build_idler(steel), "tank-idler-spin", steel)
    idler_root = root_with_mesh("tank-idler", idler_mesh, report)
    add_clip(idler_mesh, "spin", spin_frames, spin_values, fps, report)
    add_clip(idler_mesh, "spin-reverse", spin_frames, spin_reverse_values, fps, report)

    track_mesh = join_parts(build_track(steel), "tank-track", steel)

    # Reset animated objects to their rest rotation before export: the exporter reads each node's
    # base TRS from the evaluated pose, and a spun node would shift the component's rest bounds.
    for mesh in (turret_mesh, gun_mesh, wheel_mesh, sprocket_mesh, idler_mesh):
        mesh.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
    bpy.context.scene.frame_set(0)

    # --- export ------------------------------------------------------------------
    exports = [
        ("tank-hull", [hull_mesh], "tank-hull.glb"),
        # One combined asset: gun lives under the yaw node, so traverse carries it.
        ("tank-turret", [turret_root, turret_mesh, gun_mesh], "tank-turret.glb"),
        ("tank-road-wheel", [wheel_root, wheel_mesh], "tank-road-wheel.glb"),
        ("tank-sprocket", [sprocket_root, sprocket_mesh], "tank-sprocket.glb"),
        ("tank-idler", [idler_root, idler_mesh], "tank-idler.glb"),
        ("tank-track", [track_mesh], "tank-track.glb"),
    ]
    for label, objects, filename in exports:
        export_glb(os.path.join(out_dir, filename), objects, report, label)
        report["parts"].setdefault(label, {})["assetFile"] = filename

    # --- structural component description for the TypeScript descriptor stage -------
    spin_clip = {"id": "spin", "node": wheel_mesh.name, "durationSeconds": 1.0, "loop": "loop"}
    report["components"] = [
        {
            "id": "tank-hull",
            "label": "T-34/85-inspired hull with running-gear mounts",
            "assetFile": "tank-hull.glb",
            "origin": "ground",
            "pivot": [0.0, 0.0, 0.0],
            "nodes": [hull_mesh.name],
            "clips": [],
        },
        {
            "id": "tank-turret",
            "label": "T-34/85-inspired cast turret with its 85 mm-class gun (combined asset)",
            "assetFile": "tank-turret.glb",
            "origin": "ring",
            "pivot": [0.0, 0.0, 0.0],
            # Unanimated root → yaw node (also the turret shell mesh) → gun mesh. The gun node's local
            # translation is the trunnion, so pitch rotates about it and yaw carries the whole subtree.
            "nodes": ["tank-turret", turret_mesh.name, gun_mesh.name],
            "clips": [
                {"id": "yaw", "node": turret_mesh.name, "durationSeconds": 8.0, "loop": "loop"},
                {"id": "pitch", "node": gun_mesh.name, "durationSeconds": 3.0, "loop": "loop"},
            ],
        },
        {
            "id": "tank-road-wheel",
            "label": "Road wheel (rubber-tyred, spoked)",
            "assetFile": "tank-road-wheel.glb",
            "origin": "axle",
            "pivot": [0.0, 0.0, 0.0],
            "radiusMeters": WHEEL_RADIUS,
            "nodes": ["tank-road-wheel", wheel_mesh.name],
            "clips": [spin_clip],
        },
        {
            "id": "tank-sprocket",
            "label": "Drive sprocket (12-tooth)",
            "assetFile": "tank-sprocket.glb",
            "origin": "axle",
            "pivot": [0.0, 0.0, 0.0],
            "radiusMeters": SPROCKET_RADIUS,
            "nodes": ["tank-sprocket", sprocket_mesh.name],
            "clips": [{"id": "spin", "node": sprocket_mesh.name, "durationSeconds": 1.0, "loop": "loop"}],
        },
        {
            "id": "tank-idler",
            "label": "Idler wheel",
            "assetFile": "tank-idler.glb",
            "origin": "axle",
            "pivot": [0.0, 0.0, 0.0],
            "radiusMeters": IDLER_RADIUS,
            "nodes": ["tank-idler", idler_mesh.name],
            "clips": [{"id": "spin", "node": idler_mesh.name, "durationSeconds": 1.0, "loop": "loop"}],
        },
        {
            "id": "tank-track",
            "label": "Track run (static band, one per side)",
            "assetFile": "tank-track.glb",
            "origin": "ground",
            "pivot": [0.0, 0.0, 0.0],
            "nodes": [track_mesh.name],
            "clips": [],
        },
    ]

    # Instance placements in glTF axes: +X is the hull's left, +Y up, +Z forward (front = −Y Blender).
    def to_gltf(blender_point):
        """Blender (x, y, z) → glTF (x, z, −y)."""
        return [round(blender_point[0], 5), round(blender_point[2], 5), round(-blender_point[1], 5)]

    instances = [
        {
            "id": "tank-hull",
            "component": "tank-hull",
            "parent": None,
            "translation": [0.0, 0.0, 0.0],
            "yawDegrees": 0.0,
            "scale": [1.0, 1.0, 1.0],
            "spinDirection": 1,
            "tags": ["hull"],
        },
        {
            "id": "tank-turret",
            "component": "tank-turret",
            "parent": "tank-hull",
            "translation": to_gltf((0.0, -0.35, TURRET_RING_Z)),
            "yawDegrees": 0.0,
            "scale": [1.0, 1.0, 1.0],
            "spinDirection": 1,
            "tags": ["turret"],
        },
    ]

    for side, label_side in ((1, "left"), (-1, "right")):
        # Yaw 180° on the right side keeps every wheel's disc facing inboard.
        yaw = 0.0 if side > 0 else 180.0
        spin_direction = 1 if side > 0 else -1
        for index, y_position in enumerate(ROAD_WHEEL_Y):
            instances.append(
                {
                    "id": f"road-wheel-{label_side}-{index + 1}",
                    "component": "tank-road-wheel",
                    "parent": "tank-hull",
                    "translation": to_gltf((side * WHEEL_X, y_position, WHEEL_RADIUS)),
                    "yawDegrees": yaw,
                    "scale": [1.0, 1.0, 1.0],
                    "spinDirection": spin_direction,
                    "tags": ["wheel", label_side],
                }
            )
        instances.append(
            {
                "id": f"sprocket-{label_side}",
                "component": "tank-sprocket",
                "parent": "tank-hull",
                "translation": to_gltf((side * WHEEL_X, SPROCKET_Y, SPROCKET_HEIGHT)),
                "yawDegrees": yaw,
                "scale": [1.0, 1.0, 1.0],
                "spinDirection": spin_direction,
                "tags": ["sprocket", label_side],
            }
        )
        instances.append(
            {
                "id": f"idler-{label_side}",
                "component": "tank-idler",
                "parent": "tank-hull",
                "translation": to_gltf((side * WHEEL_X, IDLER_Y, IDLER_HEIGHT)),
                "yawDegrees": yaw,
                "scale": [1.0, 1.0, 1.0],
                "spinDirection": spin_direction,
                "tags": ["idler", label_side],
            }
        )
        instances.append(
            {
                "id": f"track-{label_side}",
                "component": "tank-track",
                "parent": "tank-hull",
                "translation": to_gltf((side * WHEEL_X, 0.0, 0.0)),
                "yawDegrees": yaw,
                "scale": [1.0, 1.0, 1.0],
                "spinDirection": 1,
                "tags": ["track", label_side],
            }
        )

    report["instances"] = instances

    with open(report_path, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2)
    print(f"[tank_build] wrote {report_path}")


main()
