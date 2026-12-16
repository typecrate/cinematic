"""Procedural held-longsword prop for the open-base cinematic people (T44).

Why this module exists
----------------------
T34 shipped a `sword_idle` clip on the Scarlet Knight and the Harbour Warden while
their GLBs contained no sword node, so renders showed empty hands and the catalog
copy promised a "downward longsword". T44 fixes the content instead of the copy:
this module builds a real, grounded sword prop, rigidly weighted 1.0 to one hand
bone, exported as its own component GLB with the same 53-joint armature and clip
list as every other component of that person.

Contract (positional, like `armour.py`'s canonical API)
------------------------------------------------------
    build_sword(armature, materials, config) -> (bpy.types.Object, dict)

* `armature` is the export-copy rig (identity object transform); the hand bone must
  exist in it.
* `materials` maps the recipe's slot keys ("blade", "guard", "grip") to already
  built `bpy.types.Material` objects. The caller resolves recipe material keys to
  names, so this module never owns naming.
* `config` is `recipe.sword` (already validated by `lib/config.ts`):
  handBone, nodeName, dimensions, pose, materials.

Geometry is authored in the sword's local frame: +Z runs from pommel to tip, the
grip spans [-gripLengthM, 0], the guard sits at Z=0 and the blade spans
[0, bladeLengthM]. The mesh is then rotated so local +Z maps to the configured
downward blade direction and translated so the grip centre sits in the palm. The
transform is baked into the mesh data and the object stays at identity, which is
what keeps a skinned mesh aligned with the armature in every exported component.

Placement is deterministic: the hand bone head/tail is read from the armature data,
so the prop follows a variant whose proportions differ (the 1.81 m warden).

No external asset is downloaded: blade, guard, grip and pommel are generated from
the variant's own steel/leather materials, so the prop adds no new licence.
"""

import math

import bmesh
import bpy
from mathutils import Matrix, Vector

# Blade cross-section: a lens shape with a flat central ridge reads better in
# silhouette than a plain diamond at this polygon budget. Points are (x, y) on a
# unit section, x lateral and y thickness.
BLADE_SECTION = [
    (0.0, -1.0),
    (0.55, -0.62),
    (0.92, -0.18),
    (1.0, 0.0),
    (0.92, 0.18),
    (0.55, 0.62),
    (0.0, 1.0),
    (-0.55, 0.62),
    (-0.92, 0.18),
    (-1.0, 0.0),
    (-0.92, -0.18),
    (-0.55, -0.62),
]

# Blade width profile along the blade (0 = guard, 1 = tip): a longsword keeps most of
# its width for the first half and then tapers to a thrusting point.
BLADE_PROFILE = [
    (0.00, 0.86),
    (0.14, 0.94),
    (0.42, 1.00),
    (0.68, 0.94),
    (0.86, 0.72),
    (0.96, 0.34),
    (1.00, 0.06),
]


def _ring_faces(ring_count, section_count):
    faces = []
    for ring in range(ring_count - 1):
        for index in range(section_count):
            a = ring * section_count + index
            b = ring * section_count + (index + 1) % section_count
            c = (ring + 1) * section_count + (index + 1) % section_count
            d = (ring + 1) * section_count + index
            faces.append((a, b, c, d))
    return faces


def _commit(bm, verts, faces, material_index):
    """Add one part to the shared bmesh with a single material slot index."""
    created = [bm.verts.new(co) for co in verts]
    bm.verts.ensure_lookup_table()
    bm.faces.ensure_lookup_table()
    for face in faces:
        try:
            bm_face = bm.faces.new([created[index] for index in face])
        except ValueError:
            # Degenerate duplicate (the tip fan can collapse at the last profile ring);
            # dropping it is correct, the surrounding faces still close the mesh.
            continue
        bm_face.material_index = material_index
    return len(verts)


def _build_blade(bm, dimensions):
    blade_length = float(dimensions["bladeLengthM"])
    half_width = float(dimensions["bladeWidthM"]) * 0.5
    half_thickness = float(dimensions["bladeThicknessM"]) * 0.5
    section_count = len(BLADE_SECTION)
    verts = []
    for t, scale in BLADE_PROFILE:
        # Thickness reduction toward the tip keeps the edge keen.
        thickness_scale = 1.0 if t < 0.7 else max(0.35, 1.0 - (t - 0.7) * 2.1)
        for x, y in BLADE_SECTION:
            verts.append((x * half_width * scale, y * half_thickness * thickness_scale, t * blade_length))
    faces = _ring_faces(len(BLADE_PROFILE), section_count)
    # Tip fan.
    tip_base = (len(BLADE_PROFILE) - 1) * section_count
    tip_center = len(verts)
    verts.append((0.0, 0.0, blade_length))
    for index in range(section_count):
        faces.append((tip_base + index, tip_base + (index + 1) % section_count, tip_center))
    # Guard-side cap (hidden by the guard but keeps the mesh closed and normals sane).
    guard_center = len(verts)
    verts.append((0.0, 0.0, 0.0))
    for index in range(section_count):
        faces.append(((index + 1) % section_count, index, guard_center))
    return _commit(bm, verts, faces, 0)


def _build_guard(bm, dimensions):
    width = float(dimensions["guardWidthM"])
    depth = float(dimensions["guardDepthM"])
    height = float(dimensions["guardHeightM"])
    half_w = width * 0.5
    half_d = depth * 0.5
    half_h = height * 0.5
    # Five X sections so the ends taper; a plain box looks stamped.
    xs = [-half_w, -half_w * 0.72, 0.0, half_w * 0.72, half_w]
    verts = []
    for x in xs:
        end_scale = 0.62 if abs(x) > half_w * 0.9 else 1.0
        verts.extend(
            [
                (x, -half_d * end_scale, half_h * end_scale),
                (x, half_d * end_scale, half_h * end_scale),
                (x, half_d * end_scale, -half_h * end_scale),
                (x, -half_d * end_scale, -half_h * end_scale),
            ]
        )
    faces = []
    for column in range(len(xs) - 1):
        base = column * 4
        nxt = (column + 1) * 4
        for index in range(4):
            faces.append((base + index, base + (index + 1) % 4, nxt + (index + 1) % 4, nxt + index))
    faces.append((0, 3, 2, 1))
    last = (len(xs) - 1) * 4
    faces.append((last, last + 1, last + 2, last + 3))
    return _commit(bm, verts, faces, 1)


def _build_cylinder(bm, z0, z1, radius, material_index, segments=12, taper=1.0):
    verts = []
    rings = [(z0, radius), (z1, radius * taper)]
    for z, r in rings:
        for index in range(segments):
            angle = 2.0 * math.pi * index / segments
            verts.append((math.cos(angle) * r, math.sin(angle) * r, z))
    faces = _ring_faces(len(rings), segments)
    bottom_center = len(verts)
    verts.append((0.0, 0.0, z0))
    top_center = len(verts)
    verts.append((0.0, 0.0, z1))
    for index in range(segments):
        faces.append((index, (index + 1) % segments, bottom_center))
        faces.append((segments + (index + 1) % segments, segments + index, top_center))
    return _commit(bm, verts, faces, material_index)


def _build_pommel(bm, z, radius, material_index):
    """Faceted pommel: a low-resolution UV sphere."""
    rings = 4
    segments = 10
    verts = []
    for ring in range(rings + 1):
        polar = math.pi * ring / rings
        ring_radius = math.sin(polar) * radius
        ring_z = z - math.cos(polar) * radius
        for index in range(segments):
            angle = 2.0 * math.pi * index / segments
            verts.append((math.cos(angle) * ring_radius, math.sin(angle) * ring_radius, ring_z))
    faces = []
    for ring in range(rings):
        for index in range(segments):
            a = ring * segments + index
            b = ring * segments + (index + 1) % segments
            c = (ring + 1) * segments + (index + 1) % segments
            d = (ring + 1) * segments + index
            faces.append((b, a, d, c))
    return _commit(bm, verts, faces, material_index)


def build_sword(armature, materials, config):
    """Build the sword mesh, skin it to the hand bone, return (object, metrics)."""
    hand_bone = config["handBone"]
    dimensions = config["dimensions"]
    pose = config["pose"]
    node_name = config["nodeName"]

    if armature is None or armature.type != "ARMATURE":
        raise RuntimeError("sword: armature is required")
    bone = armature.data.bones.get(hand_bone)
    if bone is None:
        raise RuntimeError(f"sword: hand bone {hand_bone} missing from armature")

    bm = bmesh.new()
    part_counts = {
        "blade": _build_blade(bm, dimensions),
        "guard": _build_guard(bm, dimensions),
        "grip": _build_cylinder(
            bm,
            -float(dimensions["gripLengthM"]),
            -0.004,
            float(dimensions["gripRadiusM"]),
            2,
            segments=12,
            taper=1.06,
        ),
        "pommel": _build_pommel(
            bm,
            -float(dimensions["gripLengthM"]) - float(dimensions["pommelRadiusM"]) * 0.55,
            float(dimensions["pommelRadiusM"]),
            1,
        ),
    }
    bm.normal_update()

    # Metric planar UVs. The steel and leather maps are tiled scans, so a metre-based
    # XZ projection is enough; a second unwrap pass would add no visible detail at
    # this prop size, and the glTF tangent exporter requires a UV layer.
    uv_layer = bm.loops.layers.uv.new("UVMap")
    for face in bm.faces:
        for loop in face.loops:
            loop[uv_layer].uv = (loop.vert.co.x * 4.0, loop.vert.co.z * 4.0)

    mesh = bpy.data.meshes.new(node_name + ".mesh")
    bm.to_mesh(mesh)
    bm.free()
    obj = bpy.data.objects.new(node_name, mesh)
    bpy.context.scene.collection.objects.link(obj)
    for material in (materials["blade"], materials["guard"], materials["grip"]):
        mesh.materials.append(material)

    # Blade direction: world-down with a small outboard/forward tilt, i.e. the classic
    # "sword held point-down at the side" silhouette. The hand bone's own axis points
    # almost straight forward on this rig (measured (-0.33, -0.79, -0.51) in the bind
    # pose), which made the prop stick out horizontally and sweep a 1.75 m box through the
    # clips; the blade length is sized so this downward hang still clears the floor in
    # the crouched `sword_idle` pose (the character envelope check is the guard).
    world = armature.matrix_world
    head = world @ bone.head_local
    tail = world @ bone.tail_local
    outward = math.radians(float(pose.get("outwardDeg", 12.0))) * (1.0 if head.x < 0 else -1.0)
    forward = -math.radians(float(pose.get("forwardDeg", 14.0)))
    direction = Matrix.Rotation(outward, 3, "Y") @ Vector((0.0, 0.0, -1.0))
    direction = Matrix.Rotation(forward, 3, "X") @ direction
    direction.normalize()
    rotation = Vector((0.0, 0.0, 1.0)).rotation_difference(direction).to_matrix().to_4x4()
    # Roll about the blade axis so the wide face reads from the front instead of the
    # 9 mm edge (the minimal-arc rotation otherwise leaves the blade edge-on).
    roll = math.radians(float(pose.get("rollDeg", 90.0)))
    if roll:
        rotation = Matrix.Rotation(roll, 4, direction) @ rotation

    # Grip centre in the palm: partway along the hand bone so the fist wraps the grip
    # rather than the guard. `palmRatio` is a data knob, not a magic number.
    palm = head.lerp(tail, float(pose.get("palmRatio", 0.42)))
    grip_local_centre = Vector((0.0, 0.0, -float(dimensions["gripLengthM"]) * 0.5))
    transform = Matrix.Translation(palm) @ rotation @ Matrix.Translation(-grip_local_centre)
    mesh.transform(transform)
    mesh.update()

    # Rigid skin: exactly one group at weight 1.0 on the hand bone, matching the rule
    # the GLB inspector enforces for rigid armour pieces.
    group = obj.vertex_groups.new(name=hand_bone)
    group.add(list(range(len(mesh.vertices))), 1.0, "REPLACE")
    obj.parent = armature
    modifier = obj.modifiers.new("Armature", "ARMATURE")
    modifier.object = armature
    modifier.use_vertex_groups = True

    zs = [vertex.co.z for vertex in mesh.vertices]
    metrics = {
        "object": obj.name,
        "vertices": len(mesh.vertices),
        "triangles": sum(len(polygon.vertices) - 2 for polygon in mesh.polygons),
        "handBone": hand_bone,
        "materials": [material.name for material in mesh.materials],
        "tipZ": round(min(zs), 6),
        "topZ": round(max(zs), 6),
        "bladeDirection": [round(value, 6) for value in direction],
        "palm": [round(value, 6) for value in palm],
        "parts": part_counts,
        "notes": [
            "One mesh, three materials (blade steel, guard dark steel, leather grip).",
            "Rigid weight 1.0 on the hand bone; the prop follows every clip, so sword_idle is honest.",
        ],
    }
    return obj, metrics
