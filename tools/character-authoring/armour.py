"""Fitted modular plate armour for the MPFB female knight (T24).

Public entry (stable interface consumed by T23/T25):

    build_knight_armour(body, armature, materials, config) -> list[bpy.types.Object]

`body`
    MPFB export-ready clothed base body object. Only read: the module samples the
    body's rest shape with shape keys but without deletion masks, using a BVH, and
    never edits it. If the body carries MPFB "Delete.<garment>" Mask modifiers,
    they are ignored for fitting (they would punch holes in the torso); the
    outermost surface along each fit ray is what armour clears. MPFB ghost helper
    geometry (HelperGeometry/JointCubes/helper-*/joint-* groups: helper hair,
    skirt, tights, joint cubes) is stripped from the fit sample.
`armature`
    The matching export armature (T21 "T21_Female.rig", 53 bones, Z-up metres,
    A-pose, feet z=0). Armour pieces are rigid skinned to it; the input rig is not
    edited. The rest pose is assumed; bind transforms are the armature rest bones.
`materials`
    dict of already-authored Blender materials. Required keys: "steel",
    "steel_dark". Optional: "leather", "rivet". Node trees/textures are NOT
    touched; the builder only appends slots and assigns face material indices.
    Missing optional keys degrade gracefully (steel_dark -> steel, rivet -> steel,
    leather -> steel_dark) and the fallback is reported through warnings.
    Steel is expected to use the UV layout below for brushing direction; the
    builder never touches the shader.
`config`
    Plain dict (originally versioned JSON, schema version 1). Deep-merged over
    DEFAULT_CONFIG, then validated (ValueError with a precise message on bad
    values/unknown bones). Unknown keys are ignored with a warning so a newer
    recipe can target a newer builder. Supported keys:

    schema:int                  must be 1
    collection:str              collection name (default "Armour")
    replace_existing:bool       remove previously generated "Armour_*" objects
    thickness_mm:float          1.0..3.0 real plate thickness (default 1.7mm)
    bevel_mm:float              edge bevel width (default 0.8mm, <= thickness/2)
    bevel_segments:int          1..4 (default 2)
    sharp_angle_deg:float       smooth/hard normal split angle (default 35)
    resolution: {
        torso_angles:int        angular samples across the cuirass (default 80)
        torso_rings:int         vertical samples across the cuirass (default 26)
        limb_angles:int         angular samples across a limb plate (default 32)
        band_angles:int         angular samples for 360-degree bands (default 72)
        band_rings:int          vertical samples per fauld lame (default 5)
    }
    clearance_mm: {
        torso:18, bust:6, gorget:17, arm:9, elbow:10, hand:6,
        leg:22, knee:28, fauld:24, tasset:32
    }                           surface clearances in mm; tasset/fauld clear the
                                skirt, leg/knee clear T23 boots
    detail: {
        keel:bool               central breastplate ridge (default True)
        fluting:bool            paired subtle flutes on the breastplate
        rivets:bool             discrete rivets on plate borders
        rivet_spacing_mm:float  rivet pitch (default 44)
        rivet_radius_mm:float   rivet head radius (default 2.8)
        edge_rolls:bool         raised beads along the most visible borders
        side_straps:bool        leather side straps bridging cuirass front/back
        flute_depth_mm, keel_height_mm, bead_radius_mm
    }
    pieces: {
        breastplate, backplate, gorget, fauld, tassets, pauldrons, rerebraces,
        couters, vambraces, wrist_cuffs, gauntlets, poleyns, greaves, sabatons
    }                           booleans (sabatons default False and unimplemented:
                                T23 boots own the foot; True warns and is ignored)
    fauld_lames:int             2..4 (default 3)
    pauldron_lames:int          2..4 (default 3; plus a separate shoulder cop)
    fit: {
        clearance_scale:float   multiplies every clearance (default 1.0)
        bust_amp:float          bust sweep amplitude multiplier (default 1.0)
        arm_wrap_deg:float      arm plate wrap in degrees (default 350)
        greave_wrap_deg:float   greave wrap (default 250, open at the back)
        gauntlet_wrap_deg:float back-of-hand wrap (default 170)
    }
    bones: {role: bone name}    role -> actual rig bone. Defaults match T21:
        pelvis, spine_low/spine_mid/spine_high, neck, clavicle_l/r,
        upperarm_l/r, lowerarm_l/r, hand_l/r, finger_middle_l/r,
        thigh_l/r, calf_l/r, foot_l/r
        Missing required bones raise ValueError listing actual bones. Missing
        optional finger_middle_l/r disables gauntlets with a warning.

Fit/calibration is derived from the input rig and body, not hard-coded joint
positions: torso centreline from the spine chain, widths/radii from body BVH
sections (outside-in so the outermost garment surface wins), limb plate stations
from bone lengths, plate edges from bone landmarks. `clearance_mm` is the only
hand-tuned surface offset; scale it for other MakeHuman variants (plus the
`bones` remap) rather than moving geometry.

Underlayer assumptions for T23/T25:
    - Body under armour is clothed (ivory blouse, navy skirt, dark boots).
      Clearances are sized for cloth: torso 18mm, arm 9mm, hand 6mm, legs 22mm,
      fauld 24mm + a rigid downward flare over the skirt, tassets 32mm + flare.
    - Rigid fauld/tasset radii are anchored on the widest supported surface over
      their hanging span, not the inner thigh at the hem. T23's skirt outer
      silhouette must stay inside the support envelope: max body/garment radius
      over z=0.75..0.96m plus ~30mm (tasset clearance 32mm). A skirt that flares
      beyond that in the tasset zone will intersect the plates.
    - T23's boots must stay inside (calf/shin section + ~20mm) for greaves; the
      greave top is inset 12mm to tuck under the poleyn.
    - Gauntlet covers the back of the hand; fingers remain the gloved underlayer.

Output contract:
    - Returns only newly created meshes named "Armour_*", all in `collection`.
    - Rigid 100% weights to named bones via vertex groups + Armature modifier;
      object transforms are identity, parented to the armature with an identity
      parent-inverse, so there is no parent-only offset.
    - Solidify+bevel are applied by this builder (exporters need no special apply
      order). Shading uses smooth faces + angle-based sharp edges, no auto-smooth
      modifier. UVs are authored per panel: U follows the plate's wrap direction
      and V the plate's length, so a brushed-steel texture can align its brushing
      to UV.x.
    - Materials: slot 0 = steel, slot 1 = steel_dark (solidified rim uses slot 1)
      where steel_dark exists. Rivets/beads/straps are merged into Armour_Trim and
      Armour_Straps to limit draw calls.
"""

import math

import bmesh
import bpy
from mathutils import Vector
from mathutils.bvhtree import BVHTree

CONFIG_SCHEMA_VERSION = 1

# Role names used by the pipeline map onto the actual T21/GameEngine skeleton.
# Keeping this indirection means a future MakeHuman variant only needs a remap.
DEFAULT_BONES = {
    "pelvis": "pelvis",
    "spine_low": "spine_01",
    "spine_mid": "spine_02",
    "spine_high": "spine_03",
    "neck": "neck_01",
    "clavicle_l": "clavicle_l",
    "upperarm_l": "upperarm_l",
    "lowerarm_l": "lowerarm_l",
    "hand_l": "hand_l",
    "clavicle_r": "clavicle_r",
    "upperarm_r": "upperarm_r",
    "lowerarm_r": "lowerarm_r",
    "hand_r": "hand_r",
    "thigh_l": "thigh_l",
    "calf_l": "calf_l",
    "foot_l": "foot_l",
    "thigh_r": "thigh_r",
    "calf_r": "calf_r",
    "foot_r": "foot_r",
    "finger_middle_l": "middle_01_l",
    "finger_middle_r": "middle_01_r",
}

# Missing bones in these roles disable the dependent optional piece instead of
# aborting the whole build (a future MakeHuman variant may not expose fingers).
OPTIONAL_BONE_ROLES = {"finger_middle_l", "finger_middle_r"}

DEFAULT_CONFIG = {
    "schema": CONFIG_SCHEMA_VERSION,
    "collection": "Armour",
    "replace_existing": True,
    "thickness_mm": 1.7,
    "bevel_mm": 0.8,
    "bevel_segments": 2,
    "sharp_angle_deg": 35.0,
    "resolution": {
        "torso_angles": 80,
        "torso_rings": 26,
        "limb_angles": 32,
        "band_angles": 72,
        "band_rings": 5,
    },
    "clearance_mm": {
        "torso": 18.0,
        "bust": 6.0,
        "gorget": 17.0,
        "arm": 9.0,
        "elbow": 10.0,
        "hand": 6.0,
        "leg": 22.0,
        "knee": 28.0,
        "fauld": 24.0,
        "tasset": 32.0,
    },
    "detail": {
        "keel": True,
        "fluting": True,
        "rivets": True,
        "rivet_spacing_mm": 44.0,
        "rivet_radius_mm": 2.8,
        "edge_rolls": True,
        "side_straps": True,
        "flute_depth_mm": 1.4,
        "keel_height_mm": 2.4,
        "bead_radius_mm": 1.2,
    },
    "pieces": {
        "breastplate": True,
        "backplate": True,
        "gorget": True,
        "fauld": True,
        "tassets": True,
        "pauldrons": True,
        "rerebraces": True,
        "couters": True,
        "vambraces": True,
        "wrist_cuffs": True,
        "gauntlets": True,
        "poleyns": True,
        "greaves": True,
        "sabatons": False,
    },
    "fauld_lames": 3,
    "pauldron_lames": 3,
    # T44: "bands" (the T24/T26 default, preserved byte-for-byte for the published
    # knight) or "shell" (overlapping dome plates read as a spaulder rather than a
    # stack of hoops around a forward-resting arm).
    "pauldron_style": "bands",
    "fit": {
        "clearance_scale": 1.0,
        "bust_amp": 1.0,
        "arm_wrap_deg": 350.0,
        "greave_wrap_deg": 250.0,
        "gauntlet_wrap_deg": 170.0,
    },
    "bones": dict(DEFAULT_BONES),
}

_OBJECT_PREFIX = "Armour_"


# ---------------------------------------------------------------------------
# config helpers
# ---------------------------------------------------------------------------


def _deep_merge(base, override, path="config"):
    """Recursively merge `override` into a copy of `base`, warning on unknowns."""
    result = {}
    for key, value in base.items():
        if isinstance(value, dict):
            result[key] = _deep_merge(
                value, override.get(key, {}) if isinstance(override, dict) else {}, f"{path}.{key}"
            )
        else:
            result[key] = value
    for key, value in (override or {}).items():
        if key not in base:
            # Unknown keys are not fatal: recipes may be authored for a newer
            # builder version. Warn so silent typos are still visible.
            print(f"[armour] WARNING unknown config key {path}.{key} ignored", flush=True)
            continue
        if isinstance(base[key], dict):
            continue
        result[key] = value
    return result


def _expect_number(value, label, minimum=None, maximum=None):
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"[armour] {label} must be a number, got {value!r}")
    value = float(value)
    if not math.isfinite(value):
        raise ValueError(f"[armour] {label} must be finite")
    if minimum is not None and value < minimum:
        raise ValueError(f"[armour] {label} must be >= {minimum}, got {value}")
    if maximum is not None and value > maximum:
        raise ValueError(f"[armour] {label} must be <= {maximum}, got {value}")
    return value


def _expect_bool(value, label):
    if not isinstance(value, bool):
        raise ValueError(f"[armour] {label} must be a bool, got {value!r}")
    return value


def _expect_int(value, label, minimum, maximum):
    if isinstance(value, bool) or not isinstance(value, int):
        raise ValueError(f"[armour] {label} must be an integer, got {value!r}")
    if not minimum <= value <= maximum:
        raise ValueError(f"[armour] {label} must be in {minimum}..{maximum}, got {value}")
    return value


def _validate_config(cfg):
    """Validate and normalise a merged config. Raises ValueError on bad input."""
    if cfg["schema"] != CONFIG_SCHEMA_VERSION:
        raise ValueError(
            f"[armour] unsupported config schema {cfg['schema']}; expected {CONFIG_SCHEMA_VERSION}"
        )
    if not isinstance(cfg["collection"], str) or not cfg["collection"].strip():
        raise ValueError("[armour] collection must be a non-empty string")
    _expect_bool(cfg["replace_existing"], "replace_existing")
    _expect_number(cfg["thickness_mm"], "thickness_mm", 1.0, 3.0)
    _expect_number(cfg["bevel_mm"], "bevel_mm", 0.1, cfg["thickness_mm"] / 2.0)
    _expect_int(cfg["bevel_segments"], "bevel_segments", 1, 4)
    _expect_number(cfg["sharp_angle_deg"], "sharp_angle_deg", 10.0, 80.0)
    for key, minimum, maximum in (
        ("torso_angles", 16, 240),
        ("torso_rings", 6, 80),
        ("limb_angles", 8, 120),
        ("band_angles", 16, 240),
        ("band_rings", 2, 20),
    ):
        _expect_int(cfg["resolution"][key], f"resolution.{key}", minimum, maximum)
    for key in (
        "torso",
        "bust",
        "gorget",
        "arm",
        "elbow",
        "hand",
        "leg",
        "knee",
        "fauld",
        "tasset",
    ):
        _expect_number(cfg["clearance_mm"][key], f"clearance_mm.{key}", 0.0, 120.0)
    for key in ("keel", "fluting", "rivets", "edge_rolls", "side_straps"):
        _expect_bool(cfg["detail"][key], f"detail.{key}")
    _expect_number(cfg["detail"]["rivet_spacing_mm"], "detail.rivet_spacing_mm", 12.0, 200.0)
    _expect_number(cfg["detail"]["rivet_radius_mm"], "detail.rivet_radius_mm", 1.0, 8.0)
    _expect_number(cfg["detail"]["flute_depth_mm"], "detail.flute_depth_mm", 0.0, 8.0)
    _expect_number(cfg["detail"]["keel_height_mm"], "detail.keel_height_mm", 0.0, 8.0)
    _expect_number(cfg["detail"]["bead_radius_mm"], "detail.bead_radius_mm", 0.5, 4.0)
    for key, value in cfg["pieces"].items():
        _expect_bool(value, f"pieces.{key}")
    _expect_int(cfg["fauld_lames"], "fauld_lames", 2, 4)
    _expect_int(cfg["pauldron_lames"], "pauldron_lames", 2, 4)
    if cfg.get("pauldron_style") not in ("bands", "shell"):
        raise ValueError("[armour] pauldron_style must be 'bands' or 'shell'")
    _expect_number(cfg["fit"]["clearance_scale"], "fit.clearance_scale", 0.2, 2.5)
    _expect_number(cfg["fit"]["bust_amp"], "fit.bust_amp", 0.0, 2.0)
    _expect_number(cfg["fit"]["arm_wrap_deg"], "fit.arm_wrap_deg", 120.0, 360.0)
    _expect_number(cfg["fit"]["greave_wrap_deg"], "fit.greave_wrap_deg", 120.0, 360.0)
    _expect_number(cfg["fit"]["gauntlet_wrap_deg"], "fit.gauntlet_wrap_deg", 60.0, 300.0)
    return cfg


def get_default_config():
    """Return a deep copy of the default config (T25 introspection/debug)."""
    return _deep_merge(DEFAULT_CONFIG, {})


# ---------------------------------------------------------------------------
# small math / geometry helpers
# ---------------------------------------------------------------------------


def _clamp(value, low, high):
    return low if value < low else high if value > high else value


def _lerp(a, b, t):
    return a + (b - a) * t


def _smoothstep(t):
    t = _clamp(t, 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def _gaussian(x, sigma):
    return math.exp(-0.5 * (x / sigma) ** 2)


def _curve(controls, x):
    """Piecewise smoothstep interpolation over sorted (x, value) control points.

    Used for shaped plate borders (armhole, neckline, tasset hem) so the edge
    shape is data rather than branching geometry code. Controls are assumed
    sorted by x; outside the range the nearest value is held.
    """
    if x <= controls[0][0]:
        return controls[0][1]
    if x >= controls[-1][0]:
        return controls[-1][1]
    for index in range(len(controls) - 1):
        x0, y0 = controls[index]
        x1, y1 = controls[index + 1]
        if x0 <= x <= x1:
            return _lerp(y0, y1, _smoothstep((x - x0) / (x1 - x0)))
    return controls[-1][1]


def _circular_fill(values):
    """Fill None entries in a circular sample list by linear interpolation.

    Body ray casts miss in the arm/torso gap and near the underarm; filling keeps
    plate lofts continuous instead of dropping columns.
    """
    count = len(values)
    valid = [i for i, value in enumerate(values) if value is not None]
    if not valid:
        return [0.0 for _ in values]
    if len(valid) == count:
        return [float(value) for value in values]
    filled = list(values)
    for index in range(count):
        if filled[index] is not None:
            continue
        # Find the previous and next valid sample walking circularly.
        prev_i = index
        for step in range(1, count + 1):
            candidate = (index - step) % count
            if values[candidate] is not None:
                prev_i = candidate
                break
        next_i = index
        for step in range(1, count + 1):
            candidate = (index + step) % count
            if values[candidate] is not None:
                next_i = candidate
                break
        span = (next_i - prev_i) % count
        if span == 0:
            span = count
        t = ((index - prev_i) % count) / span
        filled[index] = _lerp(values[prev_i], values[next_i], t)
    return [float(value) for value in filled]


def _smooth_circular(values, passes=1):
    """Light 1-2-1 smoothing over a closed angular sample ring."""
    result = [float(value) for value in values]
    count = len(result)
    for _ in range(passes):
        source = list(result)
        for index in range(count):
            a = source[(index - 1) % count]
            b = source[index]
            c = source[(index + 1) % count]
            result[index] = (a + 2.0 * b + c) / 4.0
    return result


def _median(values):
    ordered = sorted(values)
    if not ordered:
        return 0.0
    middle = len(ordered) // 2
    if len(ordered) % 2:
        return ordered[middle]
    return 0.5 * (ordered[middle - 1] + ordered[middle])


def _signed_angle(angle):
    """Map a 0..2pi azimuth to -pi..pi (0 = front, +pi/2 = character left)."""
    angle = angle % (2.0 * math.pi)
    if angle > math.pi:
        angle -= 2.0 * math.pi
    return angle


def _frame_from_axis(axis, outer_hint, front_hint=Vector((0.0, -1.0, 0.0))):
    """Orthonormal frame perpendicular to a limb axis.

    Returns (outer, front, axis) where `outer` is the projected `outer_hint`
    (pointing away from the body) and `front` the projected world-front hint.
    Plates are parameterised with angle 0 = outer, +90deg = front, -90deg = back,
    leaving the wrap gap on the inner side.
    """
    axis = axis.normalized()
    outer = (outer_hint - axis * outer_hint.dot(axis)).normalized()
    front = (front_hint - axis * front_hint.dot(axis) - outer * front_hint.dot(outer)).normalized()
    return outer, front, axis


def _orient_faces_outward(verts, faces, axis_point_for_face):
    """Flip an open patch's faces when its average normal points inward.

    BVH fitted lofts are open surfaces; Blender cannot decide an outward side for
    those, and Solidify's offset direction depends on it. `axis_point_for_face`
    returns a point on the plate's central axis for a face centroid.
    """
    score = 0.0
    for face in faces:
        points = [verts[index] for index in face]
        centroid = sum(points, Vector()) / len(points)
        normal = (points[1] - points[0]).cross(points[2] - points[0])
        if normal.length < 1e-12:
            continue
        score += normal.normalized().dot((centroid - axis_point_for_face(centroid)).normalized())
    if score < 0.0:
        return [tuple(reversed(face)) for face in faces]
    return faces


def _grid_faces(rows, wrap=False):
    """Quad indices and per-loop UVs for a rows x columns point grid.

    UV convention: U follows the wrap/width direction, V the length/height. Rim
    faces created by Solidify inherit this mapping, so a steel shader can align
    brushing to UV.x on every panel.
    """
    row_count = len(rows)
    col_count = len(rows[0])
    verts = []
    for row in rows:
        verts.extend(row)
    faces = []
    uvs = []
    col_faces = col_count if wrap else col_count - 1
    for j in range(row_count - 1):
        v0 = j / (row_count - 1)
        v1 = (j + 1) / (row_count - 1)
        for i in range(col_faces):
            i2 = (i + 1) % col_count
            if wrap:
                u0 = i / col_count
                u1 = (i + 1) / col_count
            else:
                u0 = i / (col_count - 1)
                u1 = (i + 1) / (col_count - 1)
            a = j * col_count + i
            b = j * col_count + i2
            c = (j + 1) * col_count + i2
            d = (j + 1) * col_count + i
            faces.append((a, b, c, d))
            uvs.append(((u0, v0), (u1, v0), (u1, v1), (u0, v1)))
    return verts, faces, uvs


def _add_lip(rows, outward, up, out_mm, up_mm):
    """Append a narrow flared lip along the last row of a plate grid.

    This turns the border into an outward roll before Solidify+Bevel thickens it,
    which produces the bright rolled edge highlight of real plate armour instead
    of a flat cut sheet. `outward`/`up` are per-column unit vectors.
    """
    last = rows[-1]
    lip_a = [
        point + outward[i] * out_mm + up[i] * (up_mm * 0.45) for i, point in enumerate(last)
    ]
    lip_b = [point + outward[i] * out_mm + up[i] * up_mm for i, point in enumerate(last)]
    return rows + [lip_a, lip_b]


# ---------------------------------------------------------------------------
# body fitting context
# ---------------------------------------------------------------------------


class _FitContext:
    """Measured fit data: body BVH, torso radius field, bones and landmarks."""

    def __init__(self, body, armature, config):
        if body is None or body.type != "MESH":
            raise ValueError("[armour] body must be a mesh object")
        if armature is None or armature.type != "ARMATURE":
            raise ValueError("[armour] armature must be an armature object")
        self.body = body
        self.armature = armature
        self.config = config
        self.bones = {}
        self.missing_optional = set()
        for role, bone_name in config["bones"].items():
            bone = armature.data.bones.get(bone_name)
            if bone is None:
                if role in OPTIONAL_BONE_ROLES:
                    self.missing_optional.add(role)
                    continue
                actual = ", ".join(sorted(b.name for b in armature.data.bones))
                raise ValueError(
                    f"[armour] bone role '{role}' maps to missing bone '{bone_name}'. "
                    f"Rig has: {actual}"
                )
            self.bones[role] = bone
        self.matrix = armature.matrix_world.copy()
        self.bvh, self.body_bounds = self._build_body_bvh()
        self.metrics = self._measure()
        self.torso = self._build_torso_field()
        self._limb_cache = {}

    # -- body sampling ------------------------------------------------------

    def _build_body_bvh(self):
        """BVH over the body's rest shape, excluding MPFB helper geometry.

        MPFB's source body carries "Delete.<garment>" Mask modifiers (which would
        punch holes in the torso under clothes) plus helper geometry (helper-hair,
        helper-skirt, helper-tights, joint cubes) hidden by a separate mask. We
        bake the shape-keyed body, then delete the helper/joint vertex groups;
        fitting against helpers would inflate tassets/greaves around ghost clothes.
        The input object/data are untouched and the proxy is removed immediately.
        """
        proxy = self.body.copy()
        proxy.data = self.body.data.copy()
        proxy.modifiers.clear()
        bpy.context.scene.collection.objects.link(proxy)
        try:
            bpy.context.view_layer.update()
            depsgraph = bpy.context.evaluated_depsgraph_get()
            evaluated = proxy.evaluated_get(depsgraph)
            baked = bpy.data.meshes.new_from_object(
                evaluated, preserve_all_data_layers=True, depsgraph=depsgraph
            )
            old_mesh = proxy.data
            proxy.data = baked
            if old_mesh.users == 0:
                bpy.data.meshes.remove(old_mesh)
            helper_groups = {
                group.index
                for group in proxy.vertex_groups
                if group.name in ("HelperGeometry", "JointCubes")
                or group.name.startswith("helper-")
                or group.name.startswith("joint-")
            }
            bm = bmesh.new()
            bm.from_mesh(proxy.data)
            deform = bm.verts.layers.deform.active
            if deform is not None:
                remove = []
                for vertex in bm.verts:
                    for group_index, weight in vertex[deform].items():
                        if group_index in helper_groups and weight > 0.001:
                            remove.append(vertex)
                            break
                if remove:
                    bmesh.ops.delete(bm, geom=remove, context="VERTS")
            bm.to_mesh(proxy.data)
            bm.free()
            proxy.data.update()
            world = self.body.matrix_world
            verts = [world @ vertex.co for vertex in proxy.data.vertices]
            polys = [tuple(poly.vertices) for poly in proxy.data.polygons]
        finally:
            mesh = proxy.data
            bpy.data.objects.remove(proxy, do_unlink=True)
            if mesh.users == 0:
                bpy.data.meshes.remove(mesh)
        if not verts or not polys:
            raise ValueError("[armour] body mesh is empty")
        bvh = BVHTree.FromPolygons(verts, polys, all_triangles=False, epsilon=0.0)
        zmin = min(v.z for v in verts)
        zmax = max(v.z for v in verts)
        xw = max(abs(v.x) for v in verts)
        return bvh, {"zmin": zmin, "zmax": zmax, "half_width": xw}

    def ray(self, origin, direction, max_distance):
        hit = self.bvh.ray_cast(origin, direction, max_distance)
        return hit[0] if hit[0] is not None else None

    # -- bones --------------------------------------------------------------

    def bone(self, role):
        return self.bones[role]

    def head(self, role, side=None):
        return self.matrix @ self.bone(self._side_role(role, side)).head_local

    def tail(self, role, side=None):
        return self.matrix @ self.bone(self._side_role(role, side)).tail_local

    def axis(self, role, side=None):
        head = self.head(role, side)
        tail = self.tail(role, side)
        return (tail - head), (tail - head).length

    def _side_role(self, role, side):
        if side is None:
            return role
        suffix = "_l" if side > 0 else "_r"
        if role.endswith("_l") or role.endswith("_r"):
            return role[:-2] + suffix
        return role + suffix

    # -- measurements -------------------------------------------------------

    def _measure(self):
        """Landmarks and dimensions used to derive plate stations/clearances."""
        zmin = self.body_bounds["zmin"]
        zmax = self.body_bounds["zmax"]
        clavicle_span = abs(self.head("clavicle_l").x - self.head("clavicle_r").x)
        shoulder_joint_x = max(abs(self.head("upperarm_l").x), abs(self.head("upperarm_r").x))
        return {
            "height": zmax - zmin,
            "feet_z": zmin,
            "head_top_z": zmax,
            "waist_z": self.head("spine_mid").z,
            "chest_z": self.head("spine_high").z,
            "neck_base_z": self.head("neck").z,
            "hip_z": self.head("thigh_l").z,
            "knee_z": self.head("calf_l").z,
            "ankle_z": self.head("foot_l").z,
            "shoulder_joint_x": shoulder_joint_x,
            "clavicle_span": clavicle_span,
            "shoulder_z": self.head("upperarm_l").z,
            "upperarm_len": self.axis("upperarm_l")[1],
            "lowerarm_len": self.axis("lowerarm_l")[1],
            "thigh_len": self.axis("thigh_l")[1],
            "calf_len": self.axis("calf_l")[1],
        }

    # -- torso field --------------------------------------------------------

    def _torso_center_y(self, z):
        """Y centre of the torso from the spine chain, extended beyond its ends."""
        points = []
        for role in ("pelvis", "spine_low", "spine_mid", "spine_high"):
            points.append((self.head(role).z, self.head(role).y))
        points.append((self.tail("spine_high").z, self.tail("spine_high").y))
        points.sort()
        if z <= points[0][0]:
            return points[0][1]
        if z >= points[-1][0]:
            return points[-1][1]
        for index in range(len(points) - 1):
            z0, y0 = points[index]
            z1, y1 = points[index + 1]
            if z0 <= z <= z1:
                return _lerp(y0, y1, (z - z0) / max(z1 - z0, 1e-6))
        return points[-1][1]

    def _build_torso_field(self):
        """Dense cylindrical radius field around the spine centreline.

        Each ring is sampled by rays cast outward from the torso centre. Arms
        contaminate side rays above the waist, so radii are capped at a smooth
        per-height limit derived from clean frontal samples and bone shoulder
        span. Angles use 0 = front (-Y), +90deg = character left (+X).
        """
        z_low = self.metrics["hip_z"] - 0.055
        z_high = self.metrics["neck_base_z"] + 0.02
        step = 0.01
        levels = []
        z = z_low
        while z <= z_high + 1e-6:
            levels.append(round(z, 4))
            z += step
        angles = 96
        shoulder_x = self.metrics["shoulder_joint_x"]
        rings = []
        for z in levels:
            center = Vector((0.0, self._torso_center_y(z), z))
            raw = []
            for index in range(angles):
                angle = 2.0 * math.pi * index / angles
                direction = Vector((math.sin(angle), -math.cos(angle), 0.0))
                # Cast from OUTSIDE inward: with nested body + garment shells the
                # first hit from outside is the outermost (clothed) surface, which
                # is exactly what rigid armour has to clear. Center-outward casts
                # would hit the inner body and let clothes poke through the plate.
                origin = center + direction * 0.6
                hit = self.ray(origin, -direction, 0.6)
                raw.append((hit - center).length if hit is not None else None)
            # Clean frontal/back sectors only: side sectors above the waist can hit
            # the arms and would inflate the cap that is supposed to reject them.
            clean = []
            for index in range(angles):
                signed = _signed_angle(2.0 * math.pi * index / angles)
                if abs(signed) <= math.radians(60.0) or abs(math.pi - abs(signed)) <= math.radians(60.0):
                    if raw[index] is not None:
                        clean.append(raw[index])
            cap_base = _median(clean) if clean else 0.1
            cap = min(shoulder_x * 1.1, cap_base * 1.32, 0.24)
            cap = max(cap, 0.06)
            clipped = [min(value, cap) if value is not None else None for value in raw]
            filled = _circular_fill(clipped)
            smoothed = _smooth_circular(filled, passes=2)
            rings.append(smoothed)
        return {"z_low": levels[0], "z_high": levels[-1], "step": step, "angles": angles, "rings": rings}

    def torso_center(self, z):
        return Vector((0.0, self._torso_center_y(z), z))

    def torso_radius(self, z, angle):
        field = self.torso
        z = _clamp(z, field["z_low"], field["z_high"])
        position = (z - field["z_low"]) / field["step"]
        index0 = int(math.floor(position))
        index1 = min(index0 + 1, len(field["rings"]) - 1)
        t = position - index0
        count = field["angles"]
        angle = angle % (2.0 * math.pi)
        angle_pos = angle / (2.0 * math.pi) * count
        a0 = int(math.floor(angle_pos)) % count
        a1 = (a0 + 1) % count
        at = angle_pos - math.floor(angle_pos)
        r00 = field["rings"][index0][a0]
        r01 = field["rings"][index0][a1]
        r10 = field["rings"][index1][a0]
        r11 = field["rings"][index1][a1]
        low = _lerp(r00, r01, at)
        high = _lerp(r10, r11, at)
        return _lerp(low, high, t)

    # -- limb sampling ------------------------------------------------------

    def limb_radii(self, role, side, stations, angles, max_radius):
        """Body surface radius around a bone axis for stations t in 0..1.

        Returns list[station][angle] radii. Angle 0 is the outer direction,
        +90deg front, -90deg back. Samples are capped, None-filled and lightly
        smoothed; the caller adds clearance and decides the wrap span.
        """
        head = self.head(role, side)
        tail = self.tail(role, side)
        key = (role, side, tuple(round(v, 4) for v in stations), angles, round(max_radius, 4))
        if key in self._limb_cache:
            return self._limb_cache[key]
        result = self._radii_between(head, tail, side, stations, angles, max_radius)
        self._limb_cache[key] = result
        return result

    def radii_between(self, head, tail, side, stations, angles, max_radius):
        """Surface radii around an arbitrary segment (e.g. hand + middle finger)."""
        return self._radii_between(head, tail, side, stations, angles, max_radius)

    def _radii_between(self, head, tail, side, stations, angles, max_radius):
        axis = (tail - head).normalized()
        outer_hint = Vector((1.0 if side > 0 else -1.0, 0.0, 0.0))
        outer, front, axis = _frame_from_axis(axis, outer_hint)
        result = []
        for t in stations:
            origin = head.lerp(tail, t)
            raw = []
            for index in range(angles):
                phi = 2.0 * math.pi * index / angles
                direction = outer * math.cos(phi) + front * math.sin(phi)
                # Outside-in sampling sees the outer sleeve/boot surface; the
                # capped max_radius rejects the torso when the limb is close to it.
                hit = self.ray(origin + direction * max_radius, -direction, max_radius)
                raw.append((hit - origin).length if hit is not None else None)
            valid = [value for value in raw if value is not None]
            median = _median(valid) if valid else max_radius * 0.5
            cap = max(min(max_radius, median * 1.5), 0.02)
            clipped = [min(value, cap) if value is not None else None for value in raw]
            filled = _circular_fill(clipped)
            result.append(_smooth_circular(filled, passes=2))
        return result

    def neck_metrics(self):
        """Oval neck radii (rx across, ry front/back) used by the gorget."""
        z = self.metrics["neck_base_z"] + 0.035
        center = Vector((0.0, self._torso_center_y(z), z))
        radii = []
        for angle in (0.0, math.pi * 0.5, math.pi, math.pi * 1.5):
            direction = Vector((math.sin(angle), -math.cos(angle), 0.0))
            hit = self.ray(center + direction * 0.12, -direction, 0.12)
            radii.append((hit - center).length if hit is not None else 0.04)
        # Side samples are the reliable neck width; front/back samples near z+35mm
        # can catch the chin, so the oval depth is taken as the smaller pair plus
        # a floor. Clearance is added later by the gorget builder.
        rx = max(radii[1], radii[3])
        ry = max(min(radii[0], radii[2]), rx * 0.7)
        return {"center_y": center.y, "rx": rx, "ry": ry, "z": z}


# ---------------------------------------------------------------------------
# builder: mesh creation, materials, rigid skinning, trim accumulation
# ---------------------------------------------------------------------------


class _Builder:
    """Builds armour pieces on a shared fit context and collection."""

    def __init__(self, fit, config, materials):
        self.fit = fit
        self.config = config
        self.warnings = []
        self.steel = materials.get("steel")
        if self.steel is None:
            raise ValueError("[armour] materials['steel'] is required")
        self.steel_dark = materials.get("steel_dark") or self.steel
        if materials.get("steel_dark") is None:
            self.warnings.append("materials['steel_dark'] missing; using steel for rims")
        self.rivet = materials.get("rivet") or self.steel
        if materials.get("rivet") is None:
            self.warnings.append("materials['rivet'] missing; using steel for rivets")
        self.leather = materials.get("leather") or self.steel_dark
        if materials.get("leather") is None:
            self.warnings.append("materials['leather'] missing; using steel_dark for straps")
        self.collection = self._prepare_collection()
        self.objects = []
        self.trim = {"verts": [], "faces": [], "uvs": [], "material_keys": [], "groups": {}}
        self.mm = 0.001
        self.scale = config["fit"]["clearance_scale"]

    # -- collection / cleanup ----------------------------------------------

    def _prepare_collection(self):
        name = self.config["collection"]
        collection = bpy.data.collections.get(name)
        if collection is None:
            collection = bpy.data.collections.new(name)
            bpy.context.scene.collection.children.link(collection)
        elif self.config["replace_existing"]:
            # Only ever remove our own generated objects; never touch body, clothes
            # or rig that may share the collection by user mistake.
            for obj in list(collection.objects):
                if obj.name.startswith(_OBJECT_PREFIX):
                    data = obj.data if obj.type == "MESH" else None
                    bpy.data.objects.remove(obj, do_unlink=True)
                    if data is not None and data.users == 0:
                        bpy.data.meshes.remove(data)
        return collection

    # -- materials / object factory ---------------------------------------

    def _clearance(self, key, extra_mm=0.0):
        return (self.config["clearance_mm"][key] * self.scale + extra_mm) * self.mm

    def _plate_materials(self):
        """Slot list for plate objects: steel + dark rim if they differ."""
        if self.steel_dark is self.steel:
            return [("steel", self.steel)]
        return [("steel", self.steel), ("steel_dark", self.steel_dark)]

    def _bone_name(self, role_or_name):
        return self.fit.bones.get(role_or_name, None).name if role_or_name in self.fit.bones else role_or_name

    def _make_plate(
        self,
        name,
        rows,
        bone,
        wrap=False,
        axis_point=None,
        lip=None,
        solidify=True,
        material_key="steel",
        groups=None,
    ):
        """Create an armour mesh from a row grid, apply thickness/bevel, skin it.

        `lip`: optional (outward_per_column, up_per_column, out_mm, up_mm) appended
        as two extra rows to form a rolled border. `axis_point` maps a centroid to
        a point on the plate centreline so open patch normals can be oriented.
        """
        if lip is not None:
            outward, up, out_mm, up_mm = lip
            rows = _add_lip(rows, outward, up, out_mm * self.mm, up_mm * self.mm)
        verts, faces, uvs = _grid_faces(rows, wrap)
        if axis_point is None:
            # Default axis: stack all centroids onto the vertical line through the
            # first row's centroid; sufficient for torso/band plates.
            base = sum(rows[0], Vector()) / len(rows[0])
            axis_point = lambda centroid, base=base: Vector((base.x, base.y, centroid.z))
        faces = _orient_faces_outward(verts, faces, axis_point)
        return self._make_object(
            name,
            verts,
            faces,
            uvs,
            bone,
            material_keys=[material_key] + (["steel_dark"] if solidify else []),
            solidify=solidify,
            groups=groups,
        )

    def _make_object(
        self,
        name,
        verts,
        faces,
        uvs,
        bone,
        material_keys,
        solidify=False,
        groups=None,
        bevel=True,
    ):
        mesh = bpy.data.meshes.new(f"{name}_mesh")
        mesh.from_pydata([tuple(v) for v in verts], [], faces)
        mesh.update()
        if len(mesh.polygons) != len(faces):
            raise RuntimeError(f"[armour] {name} face creation failed ({len(mesh.polygons)}/{len(faces)})")
        uv_layer = mesh.uv_layers.new(name="UVMap")
        for poly, face_uvs in zip(mesh.polygons, uvs):
            for corner in range(poly.loop_total):
                uv_layer.data[poly.loop_start + corner].uv = face_uvs[corner]
        # Resolve unique material slots preserving key order.
        used = []
        for key in material_keys:
            material = {
                "steel": self.steel,
                "steel_dark": self.steel_dark,
                "leather": self.leather,
                "rivet": self.rivet,
            }[key]
            if all(material != existing for existing in used):
                used.append(material)
        for material in used:
            mesh.materials.append(material)
        obj = bpy.data.objects.new(name, mesh)
        self.collection.objects.link(obj)
        obj.parent = self.fit.armature
        obj.parent_type = "OBJECT"
        # Armature is identity in T21; the inverse keeps identity objects identity
        # for any future rig object transform, avoiding parent-only offsets.
        obj.matrix_parent_inverse = self.fit.armature.matrix_world.inverted()
        if solidify:
            modifier = obj.modifiers.new("Armour_Solidify", "SOLIDIFY")
            modifier.thickness = self.config["thickness_mm"] * self.mm
            modifier.offset = -1.0  # keep authored surface outward, grow inward
            modifier.use_rim = True
            modifier.use_rim_only = False
            modifier.material_offset_rim = 1 if len(used) > 1 else 0
        if bevel:
            modifier = obj.modifiers.new("Armour_Bevel", "BEVEL")
            modifier.width = self.config["bevel_mm"] * self.mm
            modifier.segments = self.config["bevel_segments"]
            modifier.limit_method = "ANGLE"
            modifier.angle_limit = math.radians(48.0)
            modifier.use_clamp_overlap = True
        bpy.context.view_layer.update()
        if solidify or bevel:
            self._apply_modifiers(obj)
        self._finalize_normals(obj, fill_holes=True)
        if groups is None:
            groups = {self._bone_name(bone): list(range(len(obj.data.vertices)))}
        for bone_name, indices in groups.items():
            if not indices:
                continue
            group = obj.vertex_groups.new(name=bone_name)
            group.add(indices, 1.0, "REPLACE")
        armature_modifier = obj.modifiers.new("Armature", "ARMATURE")
        armature_modifier.object = self.fit.armature
        armature_modifier.use_vertex_groups = True
        obj["armour_bone"] = list(groups.keys())[0] if groups else ""
        obj["armour_generated"] = True
        self.objects.append(obj)
        return obj

    @staticmethod
    def _apply_modifiers(obj):
        """Bake the modifier stack so exporters need no special apply order."""
        depsgraph = bpy.context.evaluated_depsgraph_get()
        evaluated = obj.evaluated_get(depsgraph)
        new_mesh = bpy.data.meshes.new_from_object(
            evaluated, preserve_all_data_layers=True, depsgraph=depsgraph
        )
        old_mesh = obj.data
        obj.modifiers.clear()
        obj.data = new_mesh
        if old_mesh.users == 0:
            bpy.data.meshes.remove(old_mesh)

    def _finalize_normals(self, obj, fill_holes=False):
        """Smooth shading + angle-based sharp edges (Blender 4.1+ native model)."""
        mesh = obj.data
        bm = bmesh.new()
        bm.from_mesh(mesh)
        if fill_holes:
            # Solidify+Bevel should close plates, but a few tiny boundary loops can
            # survive at pole fans. Cap them so exported plates are watertight.
            bmesh.ops.dissolve_degenerate(bm, dist=1e-7, edges=list(bm.edges))
            bm.edges.ensure_lookup_table()
            boundary = [edge for edge in bm.edges if len(edge.link_faces) == 1]
            if boundary:
                bmesh.ops.holes_fill(bm, edges=boundary, sides=0)
                bm.normal_update()
        bm.faces.ensure_lookup_table()
        threshold = math.radians(self.config["sharp_angle_deg"])
        for face in bm.faces:
            face.smooth = True
        for edge in bm.edges:
            if len(edge.link_faces) != 2:
                edge.smooth = False
                continue
            try:
                angle = edge.calc_face_angle(0.0)
            except ValueError:
                angle = 0.0
            edge.smooth = angle <= threshold
        bm.to_mesh(mesh)
        bm.free()
        mesh.update()

    # -- trim/rivet accumulation ------------------------------------------

    def _trim_group(self, bone_name, start, count):
        # Trim is built from pieces that pass role names (e.g. "spine_high");
        # resolve to the actual rig bone here or the merged trim would skin to
        # non-existent groups and stay at rest when posed.
        bone_name = self._bone_name(bone_name)
        self.trim["groups"].setdefault(bone_name, []).extend(range(start, start + count))

    def _add_rivet(self, point, normal, bone, material_key="rivet", radius_mm=None):
        """One low-poly rivet head dome, merged later into Armour_Trim."""
        radius = (radius_mm if radius_mm is not None else self.config["detail"]["rivet_radius_mm"]) * self.mm
        normal = normal.normalized()
        ref = Vector((0.0, 0.0, 1.0))
        if abs(normal.dot(ref)) > 0.95:
            ref = Vector((0.0, 1.0, 0.0))
        tangent = (ref - normal * ref.dot(normal)).normalized()
        bitangent = normal.cross(tangent).normalized()
        base = point + normal * 0.0002
        segments = 8
        start = len(self.trim["verts"])
        # Two rings + pole forms a shallow dome; the plate behind hides the base.
        for height_scale, radius_scale in ((0.0, 1.0), (0.55, 0.72)):
            for index in range(segments):
                phi = 2.0 * math.pi * index / segments
                offset = tangent * math.cos(phi) * radius * radius_scale + bitangent * math.sin(
                    phi
                ) * radius * radius_scale
                self.trim["verts"].append(base + offset + normal * radius * height_scale)
        pole_index = len(self.trim["verts"])
        self.trim["verts"].append(base + normal * radius * 0.9)
        for index in range(segments):
            nxt = (index + 1) % segments
            self.trim["faces"].append((start + index, start + nxt, start + segments + nxt))
            self.trim["faces"].append((start + index, start + segments + nxt, start + segments + index))
            self.trim["material_keys"].append(material_key)
            self.trim["material_keys"].append(material_key)
            for loop_index in (index, nxt, segments + nxt):
                self.trim["uvs"].append(self._rivet_uv(loop_index, segments))
            for loop_index in (index, segments + nxt, segments + index):
                self.trim["uvs"].append(self._rivet_uv(loop_index, segments))
            self.trim["faces"].append((start + segments + index, start + segments + nxt, pole_index))
            self.trim["material_keys"].append(material_key)
            for loop_index in (segments + index, segments + nxt, -1):
                self.trim["uvs"].append(self._rivet_uv(loop_index, segments))
        # Cap the base ring so each rivet is a watertight solid (the plate hides it,
        # but open bases pollute mesh validation/export).
        cap_index = len(self.trim["verts"])
        self.trim["verts"].append(base)
        for index in range(segments):
            nxt = (index + 1) % segments
            self.trim["faces"].append((cap_index, start + nxt, start + index))
            self.trim["material_keys"].append(material_key)
            self.trim["uvs"].extend(((0.5, 0.2), (0.55, 0.2), (0.5, 0.25)))
        self._trim_group(bone, start, len(self.trim["verts"]) - start)

    @staticmethod
    def _rivet_uv(loop_index, segments):
        if loop_index < 0:
            return (0.5, 0.5)
        ring = loop_index // segments
        angle = (loop_index % segments) / segments
        return (0.5 + 0.45 * math.cos(2.0 * math.pi * angle), 0.5 + 0.45 * math.sin(2.0 * math.pi * angle) + 0.12 * ring)

    def _add_rivet_row(self, samples, bone, spacing_mm=None):
        """Place rivets along an ordered (point, normal) border polyline."""
        if not self.config["detail"]["rivets"] or len(samples) < 2:
            return
        spacing = (spacing_mm if spacing_mm is not None else self.config["detail"]["rivet_spacing_mm"]) * self.mm
        accumulated = spacing * 0.5
        last = samples[0][0]
        for point, normal in samples:
            step = (point - last).length
            if step > 1e-9:
                accumulated += step
                last = point
            if accumulated >= spacing:
                self._add_rivet(point, normal, bone)
                accumulated = 0.0

    def _add_bead(self, samples, bone, material_key="steel", radius_mm=None):
        """Sweep a small round bead along a border (raised edge roll)."""
        if not self.config["detail"]["edge_rolls"] or len(samples) < 3:
            return
        radius = (radius_mm if radius_mm is not None else self.config["detail"]["bead_radius_mm"]) * self.mm
        count = len(samples)
        segments = 6
        start = len(self.trim["verts"])
        rings = []
        centers = []
        for index, (point, normal) in enumerate(samples):
            previous_point = samples[max(index - 1, 0)][0]
            next_point = samples[min(index + 1, count - 1)][0]
            tangent = (next_point - previous_point)
            if tangent.length < 1e-9:
                tangent = Vector((1.0, 0.0, 0.0))
            tangent.normalize()
            normal = normal.normalized()
            bitangent = tangent.cross(normal).normalized()
            normal = bitangent.cross(tangent).normalized()
            center = point + normal * radius * 0.25
            centers.append((center, tangent, normal, bitangent))
            # Taper and cap the ends so the bead terminates cleanly at plate corners.
            end_factor = 0.55 if index in (0, count - 1) else 1.0
            ring = []
            for segment in range(segments):
                phi = 2.0 * math.pi * segment / segments
                ring.append(
                    center
                    + normal * math.cos(phi) * radius * end_factor
                    + bitangent * math.sin(phi) * radius * end_factor
                )
            rings.append(ring)
            self.trim["verts"].extend(ring)
        for index in range(count - 1):
            for segment in range(segments):
                nxt = (segment + 1) % segments
                a = start + index * segments + segment
                b = start + index * segments + nxt
                c = start + (index + 1) * segments + nxt
                d = start + (index + 1) * segments + segment
                self.trim["faces"].append((a, b, c, d))
                self.trim["material_keys"].append(material_key)
                u0 = index / (count - 1)
                u1 = (index + 1) / (count - 1)
                v0 = segment / segments
                v1 = (segment + 1) / segments
                self.trim["uvs"].extend(((u0, v0), (u1, v0), (u1, v1), (u0, v1)))
        # Flat end caps (fan to ring centroid) keep the merged trim watertight.
        for end_index in (0, count - 1):
            center, tangent, _normal, _bitangent = centers[end_index]
            cap_index = len(self.trim["verts"])
            self.trim["verts"].append(center)
            ring_start = start + end_index * segments
            for segment in range(segments):
                nxt = (segment + 1) % segments
                a = ring_start + segment
                b = ring_start + nxt
                if end_index == 0:
                    self.trim["faces"].append((cap_index, b, a))
                else:
                    self.trim["faces"].append((cap_index, a, b))
                self.trim["material_keys"].append(material_key)
                self.trim["uvs"].extend(((0.5, 0.5), (0.55, 0.5), (0.5, 0.55)))
        self._trim_group(bone, start, len(self.trim["verts"]) - start)

    def _flush_trim(self):
        if not self.trim["verts"]:
            return
        material_keys = []
        for key in self.trim["material_keys"]:
            if key not in material_keys:
                material_keys.append(key)
        # Face material indices follow first-use order of the merged trim object.
        material_indices = [material_keys.index(key) for key in self.trim["material_keys"]]
        mesh = bpy.data.meshes.new("Armour_Trim_mesh")
        mesh.from_pydata([tuple(v) for v in self.trim["verts"]], [], self.trim["faces"])
        mesh.update()
        for key in material_keys:
            mesh.materials.append(
                {"steel": self.steel, "steel_dark": self.steel_dark, "rivet": self.rivet, "leather": self.leather}[key]
            )
        for poly, material_index in zip(mesh.polygons, material_indices):
            poly.material_index = material_index
        uv_layer = mesh.uv_layers.new(name="UVMap")
        loop_cursor = 0
        for poly in mesh.polygons:
            for corner in range(poly.loop_total):
                uv_layer.data[poly.loop_start + corner].uv = self.trim["uvs"][loop_cursor]
                loop_cursor += 1
        obj = bpy.data.objects.new("Armour_Trim", mesh)
        self.collection.objects.link(obj)
        obj.parent = self.fit.armature
        obj.parent_type = "OBJECT"
        obj.matrix_parent_inverse = self.fit.armature.matrix_world.inverted()
        self._finalize_normals(obj)
        for bone_name, indices in self.trim["groups"].items():
            group = obj.vertex_groups.new(name=bone_name)
            group.add(indices, 1.0, "REPLACE")
        modifier = obj.modifiers.new("Armature", "ARMATURE")
        modifier.object = self.fit.armature
        modifier.use_vertex_groups = True
        obj["armour_generated"] = True
        obj["armour_bone"] = "mixed"
        self.objects.append(obj)

    # -- torso plates -------------------------------------------------------

    def _torso_surface(self, z, angle, clearance_key, bust=False, plate_detail=False):
        """Fitted torso surface point + outward radial direction.

        Bust sweep and keel/fluting are radial displacement fields on top of the
        measured body radius: modest, broad convexity rather than explicit anatomy.
        """
        radius = self.fit.torso_radius(z, angle) + self._clearance(clearance_key)
        if bust:
            bust_z = self.fit.metrics["chest_z"] + 0.10
            amplitude = self._clearance("bust") * self.config["fit"]["bust_amp"]
            radius += amplitude * _gaussian(angle, 0.62) * _gaussian(z - bust_z, 0.075)
        if plate_detail:
            detail = self.config["detail"]
            if detail["keel"]:
                mid_z = self.fit.metrics["waist_z"] + 0.15
                radius += (
                    detail["keel_height_mm"]
                    * self.mm
                    * _gaussian(angle, 0.055)
                    * _gaussian(z - mid_z, 0.21)
                )
            if detail["fluting"]:
                flute_z = self.fit.metrics["chest_z"] + 0.09
                for flute_angle in (0.38, 0.72):
                    for sign in (-1.0, 1.0):
                        radius -= (
                            detail["flute_depth_mm"]
                            * self.mm
                            * _gaussian(angle - sign * flute_angle, 0.05)
                            * _gaussian(z - flute_z, 0.18)
                        )
        direction = Vector((math.sin(angle), -math.cos(angle), 0.0))
        return self.fit.torso_center(z) + direction * radius, direction

    def _torso_patch(
        self,
        name,
        angle_start,
        angle_end,
        top_controls,
        bottom_controls,
        bone,
        clearance_key,
        front_centered=True,
        bust=False,
        plate_detail=False,
        bead_edge=False,
        rivet_edge=True,
        top_lip=True,
    ):
        """Build a fitted cuirass/tasset style patch with shaped top/bottom edges.

        `top_controls`/`bottom_controls` are (angle_from_centre, z) pairs where the
        centre is 0 for front plates and pi for back plates. Building with shaped
        columns (rather than booleans) yields clean quad armholes and necklines.
        """
        columns = self.config["resolution"]["torso_angles"]
        rows_count = self.config["resolution"]["torso_rings"]
        center_angle = 0.0 if front_centered else math.pi
        columns_data = []
        columns_outward = []
        for i in range(columns):
            angle = _lerp(angle_start, angle_end, i / (columns - 1))
            offset = abs(_signed_angle(angle - center_angle))
            top_z = _curve(top_controls, offset)
            bottom_z = _curve(bottom_controls, offset)
            if top_z <= bottom_z + 0.01:
                top_z = bottom_z + 0.01
            column = []
            column_out = []
            for j in range(rows_count):
                v = j / (rows_count - 1)
                z = _lerp(bottom_z, top_z, v)
                point, direction = self._torso_surface(
                    z, angle, clearance_key, bust=bust, plate_detail=plate_detail
                )
                column.append(point)
                column_out.append(direction)
            columns_data.append(column)
            columns_outward.append(column_out)
        # Transpose to rows-of-angles: `_grid_faces` and `_add_lip` expect the outer
        # list to be the vertical direction and each row to span the wrap direction.
        rows = [[columns_data[i][j] for i in range(columns)] for j in range(rows_count)]
        outward = [[columns_outward[i][j] for i in range(columns)] for j in range(rows_count)]
        edge_samples = [
            (rows[-1][i], outward[-1][i]) for i in range(columns)
        ]
        outward_rows = outward[-1]
        up_rows = [Vector((0.0, 0.0, 1.0)) for _ in range(columns)]
        lip = (outward_rows, up_rows, 3.0, 1.6) if top_lip else None
        if bead_edge:
            self._add_bead(edge_samples, bone)
        if rivet_edge:
            self._add_rivet_row(edge_samples, bone)
        return self._make_plate(
            name,
            rows,
            bone,
            axis_point=lambda centroid: Vector((0.0, self.fit._torso_center_y(centroid.z), centroid.z)),
            lip=lip,
        )

    def _build_cuirass(self):
        metrics = self.fit.metrics
        neck = metrics["neck_base_z"]
        chest = metrics["chest_z"]
        waist = metrics["waist_z"]
        if self.config["pieces"]["breastplate"]:
            front_top = [
                (0.0, neck - 0.080),
                (0.35, neck - 0.060),
                (0.70, neck - 0.078),
                (1.02, chest + 0.176),
                (1.32, chest + 0.140),
                (1.60, chest + 0.118),
            ]
            front_bottom = [
                (0.0, waist - 0.045),
                (0.50, waist - 0.038),
                (1.10, waist - 0.018),
                (1.60, waist - 0.008),
            ]
            self._torso_patch(
                "Armour_Breastplate",
                -1.60,
                1.60,
                front_top,
                front_bottom,
                "spine_high",
                "torso",
                front_centered=True,
                bust=True,
                plate_detail=True,
                bead_edge=True,
            )
        if self.config["pieces"]["backplate"]:
            back_top = [
                (0.0, neck - 0.035),
                (0.35, neck - 0.038),
                (0.70, neck - 0.055),
                (1.00, chest + 0.214),
                (1.30, chest + 0.171),
                (1.60, chest + 0.126),
            ]
            back_bottom = [
                (0.0, waist - 0.030),
                (0.80, waist - 0.024),
                (1.60, waist - 0.010),
            ]
            self._torso_patch(
                "Armour_Backplate",
                1.743,
                2.0 * math.pi - 1.743,
                back_top,
                back_bottom,
                "spine_high",
                "torso",
                front_centered=False,
                bust=False,
                plate_detail=False,
                bead_edge=False,
            )

    def _build_gorget(self):
        neck = self.fit.neck_metrics()
        base_rx, base_ry = neck["rx"], neck["ry"]
        center_y = neck["center_y"]
        spine_high = self.fit.bones["spine_high"].name
        columns = self.config["resolution"]["band_angles"]
        rows_count = 4

        def ring_rows(z_bottom, rx_bottom, ry_bottom, z_top, rx_top, ry_top):
            rows = []
            for j in range(rows_count):
                v = j / (rows_count - 1)
                z = _lerp(z_bottom, z_top, v)
                rx = _lerp(rx_bottom, rx_top, v)
                ry = _lerp(ry_bottom, ry_top, v)
                row = []
                for i in range(columns):
                    angle = 2.0 * math.pi * i / columns
                    row.append(Vector((rx * math.sin(angle), center_y - ry * math.cos(angle), z)))
                rows.append(row)
            return rows

        def samples_for(rows, row_index):
            samples = []
            rx = (max(r.x for r in rows[row_index]) - min(r.x for r in rows[row_index])) / 2.0
            ry = (max(r.y for r in rows[row_index]) - min(r.y for r in rows[row_index])) / 2.0
            for i in range(columns):
                angle = 2.0 * math.pi * i / columns
                normal = Vector((math.sin(angle) / max(rx, 1e-6), -math.cos(angle) / max(ry, 1e-6), 0.0))
                samples.append((rows[row_index][i], normal.normalized()))
            return samples

        lower = ring_rows(
            self.fit.metrics["neck_base_z"] - 0.045,
            base_rx + 0.032,
            base_ry + 0.034,
            self.fit.metrics["neck_base_z"] + 0.000,
            base_rx + 0.018,
            base_ry + 0.021,
        )
        self._make_plate(
            "Armour_GorgetLower",
            lower,
            spine_high,
            wrap=True,
            axis_point=lambda centroid: Vector((0.0, center_y, centroid.z)),
        )
        # Bottom rolled edge of the lower lame rests on the cuirass neckline.
        self._add_bead(samples_for(lower, 0), spine_high)

        upper = ring_rows(
            self.fit.metrics["neck_base_z"] + 0.001,
            base_rx + 0.021,
            base_ry + 0.024,
            self.fit.metrics["neck_base_z"] + 0.032,
            base_rx + 0.014,
            base_ry + 0.018,
        )
        self._make_plate(
            "Armour_GorgetUpper",
            upper,
            spine_high,
            wrap=True,
            axis_point=lambda centroid: Vector((0.0, center_y, centroid.z)),
        )
        top_samples = samples_for(upper, rows_count - 1)
        self._add_bead(top_samples, spine_high)
        self._add_rivet_row(top_samples, spine_high, spacing_mm=55.0)

    def _torso_support_radius(self, angle, z0, z1, samples=6):
        """Maximum body radius over a z range at an angle.

        Rigid fauld lames and tassets hang from the waist; they must be a cone
        based on the widest support (hip/skirt) below them, not follow the inner
        thigh at the hem. This also gives T23 a clear skirt envelope.
        """
        low, high = (z0, z1) if z0 <= z1 else (z1, z0)
        radius = 0.0
        for index in range(samples):
            z = _lerp(low, high, index / (samples - 1))
            radius = max(radius, self.fit.torso_radius(z, angle))
        return radius

    def _build_fauld(self):
        pieces = [self.fit.bones["spine_low"].name, self.fit.bones["pelvis"].name]
        lames = self.config["fauld_lames"]
        top = self.fit.metrics["waist_z"] - 0.018
        bottom = self.fit.metrics["hip_z"] - 0.014
        span = (top - bottom) / lames
        columns = self.config["resolution"]["band_angles"]
        rows_count = self.config["resolution"]["band_rings"]
        clearance = self._clearance("fauld")
        for lame in range(lames):
            z_top = top - lame * span + (0.010 if lame else 0.0)
            z_bottom = z_top - span - 0.012
            clearance_extra = 2.5 * lame
            rows = []
            for j in range(rows_count):
                v = j / (rows_count - 1)
                z = _lerp(z_top, z_bottom, v)
                row = []
                for i in range(columns):
                    angle = 2.0 * math.pi * i / columns
                    support = self._torso_support_radius(angle, z_bottom, top)
                    flare = 9.0 * self.mm * (v ** 1.4)
                    center = self.fit.torso_center(z)
                    direction = Vector((math.sin(angle), -math.cos(angle), 0.0))
                    radius = support + clearance + clearance_extra * self.mm + flare
                    row.append(center + direction * radius)
                rows.append(row)
            samples = [
                (rows[0][i], (rows[0][i] - self.fit.torso_center(rows[0][i].z)).normalized())
                for i in range(columns)
            ]
            bone = pieces[0] if lame == 0 else pieces[1]
            self._add_rivet_row(samples, bone, spacing_mm=72.0)
            if lame == lames - 1:
                bottom_samples = [
                    (rows[-1][i], (rows[-1][i] - self.fit.torso_center(rows[-1][i].z)).normalized())
                    for i in range(columns)
                ]
                self._add_bead(bottom_samples, pieces[1])
            self._make_plate(
                f"Armour_Fauld{lame + 1}",
                rows,
                bone,
                wrap=True,
                axis_point=lambda centroid: Vector((0.0, self.fit._torso_center_y(centroid.z), centroid.z)),
            )

    def _build_tassets(self):
        columns = max(10, self.config["resolution"]["torso_angles"] // 5)
        rows_count = max(4, self.config["resolution"]["torso_rings"] // 4)
        hip = self.fit.metrics["hip_z"]
        groups = (
            # name, side, angle_start, angle_end, length, top_offset
            ("Front", 1, 0.07, 0.62, 0.160, 0.040),
            ("Front", -1, -0.62, -0.07, 0.160, 0.040),
            ("Side", 1, 0.84, 1.42, 0.135, 0.045),
            ("Side", -1, -1.42, -0.84, 0.135, 0.045),
        )
        for label, side, angle_start, angle_end, length, top_offset in groups:
            side_tag = "L" if side > 0 else "R"
            columns_data = []
            samples_top = []
            for i in range(columns):
                s = i / (columns - 1)
                angle = _lerp(angle_start, angle_end, s)
                z_top = hip + top_offset
                # Hanging plate: centre of the hem is lowest, corners rise, so the
                # tasset reads as a shaped plate over the skirt rather than a band.
                z_bottom = z_top - length + 0.018 * (2.0 * s - 1.0) ** 2
                column = []
                column_normals = []
                support = self._torso_support_radius(angle, z_bottom, z_top)
                for j in range(rows_count):
                    v = j / (rows_count - 1)
                    z = _lerp(z_top, z_bottom, v)
                    center = self.fit.torso_center(z)
                    direction = Vector((math.sin(angle), -math.cos(angle), 0.0))
                    # Hanging tasset: radius anchored on the widest support under
                    # the plate plus a modest downward flare, so it stays outside
                    # T23's skirt instead of following the inner thigh at the hem.
                    flare = 16.0 * self.mm * (v ** 1.5)
                    radius = support + self._clearance("tasset") + flare
                    column.append(center + direction * radius)
                    column_normals.append(direction)
                columns_data.append(column)
                samples_top.append((column[0], column_normals[0]))
            rows = [[columns_data[i][j] for i in range(columns)] for j in range(rows_count)]
            self._add_rivet_row(samples_top, self.fit.bones["pelvis"].name, spacing_mm=52.0)
            mid_row = rows[min(rows_count - 1, rows_count * 2 // 3)]
            mid_samples = [
                (mid_row[i], (mid_row[i] - self.fit.torso_center(mid_row[i].z)).normalized())
                for i in range(columns)
            ]
            self._add_rivet_row(mid_samples, self.fit.bones["pelvis"].name, spacing_mm=64.0)
            bottom_samples = [
                (rows[-1][i], (rows[-1][i] - self.fit.torso_center(rows[-1][i].z)).normalized())
                for i in range(columns)
            ]
            self._add_bead(bottom_samples, self.fit.bones["pelvis"].name)
            self._make_plate(
                f"Armour_Tasset{label}{side_tag}",
                rows,
                "pelvis",
                axis_point=lambda centroid: Vector((0.0, self.fit._torso_center_y(centroid.z), centroid.z)),
            )

    def _build_side_straps(self):
        if not self.config["detail"]["side_straps"]:
            return
        if not self.config["pieces"]["breastplate"] and not self.config["pieces"]["backplate"]:
            return
        columns = 7
        rows_count = 3
        z_levels = (self.fit.metrics["chest_z"] + 0.10, self.fit.metrics["chest_z"] - 0.02)
        strap_verts = []
        strap_faces = []
        strap_uvs = []
        for z_center in z_levels:
            for sign in (-1.0, 1.0):
                rows = []
                for j in range(rows_count):
                    z = z_center + _lerp(-0.011, 0.011, j / (rows_count - 1))
                    row = []
                    for i in range(columns):
                        angle = sign * _lerp(1.50, 1.84, i / (columns - 1))
                        point, _direction = self._torso_surface(z, angle, "torso")
                        center = self.fit.torso_center(z)
                        radial = (point - center).normalized()
                        # Strap sits just proud of the plate clearance so it bridges
                        # the cuirass side gap without cutting into the blouse.
                        row.append(center + radial * ((point - center).length + 0.003))
                    rows.append(row)
                verts, faces, uvs = _grid_faces(rows)
                faces = _orient_faces_outward(
                    verts, faces, lambda centroid: Vector((0.0, self.fit._torso_center_y(centroid.z), centroid.z))
                )
                offset = len(strap_verts)
                strap_verts.extend(verts)
                strap_faces.extend([tuple(index + offset for index in face) for face in faces])
                strap_uvs.extend(uvs)
        mesh = bpy.data.meshes.new("Armour_Straps_mesh")
        mesh.from_pydata([tuple(v) for v in strap_verts], [], strap_faces)
        mesh.update()
        mesh.materials.append(self.leather)
        uv_layer = mesh.uv_layers.new(name="UVMap")
        for poly, face_uvs in zip(mesh.polygons, strap_uvs):
            for corner in range(poly.loop_total):
                uv_layer.data[poly.loop_start + corner].uv = face_uvs[corner]
        obj = bpy.data.objects.new("Armour_Straps", mesh)
        self.collection.objects.link(obj)
        obj.parent = self.fit.armature
        obj.parent_type = "OBJECT"
        obj.matrix_parent_inverse = self.fit.armature.matrix_world.inverted()
        solidify = obj.modifiers.new("Armour_Solidify", "SOLIDIFY")
        solidify.thickness = 2.6 * self.mm
        solidify.offset = -1.0
        solidify.use_rim = True
        bevel = obj.modifiers.new("Armour_Bevel", "BEVEL")
        bevel.width = 0.6 * self.mm
        bevel.segments = 2
        bevel.limit_method = "ANGLE"
        bevel.angle_limit = math.radians(48.0)
        bpy.context.view_layer.update()
        self._apply_modifiers(obj)
        self._finalize_normals(obj)
        group = obj.vertex_groups.new(name=self.fit.bones["spine_mid"].name)
        group.add(list(range(len(obj.data.vertices))), 1.0, "REPLACE")
        modifier = obj.modifiers.new("Armature", "ARMATURE")
        modifier.object = self.fit.armature
        modifier.use_vertex_groups = True
        obj["armour_generated"] = True
        obj["armour_bone"] = self.fit.bones["spine_mid"].name
        self.objects.append(obj)

    # -- limb plates --------------------------------------------------------

    def _sample_ring(self, values, phi):
        """Circularly interpolate a sampled radial profile at angle phi."""
        count = len(values)
        position = ((phi % (2.0 * math.pi)) / (2.0 * math.pi)) * count
        index0 = int(math.floor(position)) % count
        index1 = (index0 + 1) % count
        t = position - math.floor(position)
        return _lerp(values[index0], values[index1], t)

    def _limb_band(
        self,
        name,
        role,
        side,
        t_values,
        bone,
        clearance_key,
        wrap_deg,
        center_deg=0.0,
        radius_add_mm=0.0,
        max_radius=0.09,
        bottom_lip=True,
        rivet_spacing_mm=None,
        safe_min=None,
        flare_mm=0.0,
        top_inset_mm=0.0,
    ):
        """Build one curved plate band around a bone axis.

        t is a fraction of the bone length; values outside 0..1 extrapolate along
        the axis (used by the wrist cuff). wrap_deg controls overlap around the
        limb; centre_deg=0 is the outer side (arm plates open toward the torso),
        90 is front (greaves open at the back).
        """
        head = self.fit.head(role, side)
        tail = self.fit.tail(role, side)
        axis_vector = tail - head
        axis_length = axis_vector.length
        axis = axis_vector.normalized()
        outer_hint = Vector((1.0 if side > 0 else -1.0, 0.0, 0.0))
        outer, front, axis = _frame_from_axis(axis, outer_hint)
        angles = self.config["resolution"]["limb_angles"]
        if safe_min is None:
            safe_min = 0.30 if role.startswith("upperarm") else 0.02
        sample_ts = [max(t, safe_min) for t in t_values]
        radii = self.fit.limb_radii(role, side, sample_ts, angles, max_radius)
        center = math.radians(center_deg)
        wrap = math.radians(wrap_deg)
        clearance = self._clearance(clearance_key)
        rows = []
        outward_rows = []
        for i, t in enumerate(t_values):
            origin = head + axis * (axis_length * t)
            row = []
            row_out = []
            v = _clamp((t - t_values[0]) / max(t_values[-1] - t_values[0], 1e-6), 0.0, 1.0)
            for j in range(angles):
                phi = center + wrap * (j / (angles - 1) - 0.5)
                direction = outer * math.cos(phi) + front * math.sin(phi)
                radius = self._sample_ring(radii[i], phi)
                radius += clearance + radius_add_mm * self.mm + flare_mm * self.mm * (v ** 1.7)
                if top_inset_mm:
                    # Tuck the top of a greave under the poleyn instead of letting
                    # its wide boot clearance cut across the knee cop.
                    radius -= top_inset_mm * self.mm * max(0.0, 1.0 - v / 0.3) ** 1.5
                # Never let a plate collapse inside the limb when the sampled
                # surface is very close to the bone axis.
                radius = max(radius, clearance + 0.018)
                row.append(origin + direction * radius)
                row_out.append(direction)
            rows.append(row)
            outward_rows.append(row_out)
        bottom = rows[-1]
        bottom_normals = outward_rows[-1]
        lip = None
        if bottom_lip:
            lip = (bottom_normals, [axis for _ in range(angles)], 3.2, 2.0)
        if rivet_spacing_mm is not None:
            samples = [(bottom[i], bottom_normals[i]) for i in range(angles)]
            self._add_rivet_row(samples, bone, spacing_mm=rivet_spacing_mm)
        return self._make_plate(
            name,
            rows,
            bone,
            axis_point=lambda centroid, head=head, axis=axis, axis_length=axis_length: head
            + axis * _clamp((centroid - head).dot(axis), 0.0, axis_length),
            lip=lip,
        )

    def _dome_plate(
        self,
        name,
        center,
        normal,
        radius,
        theta_max_deg,
        bone,
        rings=5,
        segments=28,
        rim_bead=True,
        rivets=True,
        flatten=1.0,
    ):
        """Spherical-cap plate for couters and poleyns (rounded joint cops).

        Built as a pole fan + rings with authored UVs, then solidified inward so
        the outer surface keeps the computed clearance. `flatten` squashes the cap
        along its normal: 1.0 is a hemisphere, ~0.65 is a domed plate that hugs the
        joint instead of looking like a ball perched on it.
        """
        normal = normal.normalized()
        ref = Vector((0.0, 0.0, 1.0))
        if abs(normal.dot(ref)) > 0.95:
            ref = Vector((0.0, 1.0, 0.0))
        u = (ref - normal * ref.dot(normal)).normalized()
        v = normal.cross(u).normalized()
        theta_max = math.radians(theta_max_deg)
        verts = [center + normal * radius * flatten]
        faces = []
        uvs = []
        ring_starts = []
        for i in range(1, rings + 1):
            theta = theta_max * (i / rings)
            ring_starts.append(len(verts))
            for j in range(segments):
                phi = 2.0 * math.pi * j / segments
                direction = normal * math.cos(theta) * flatten + (
                    u * math.cos(phi) + v * math.sin(phi)
                ) * math.sin(theta)
                verts.append(center + direction * radius)
        # Pole fan (CCW when viewed from outside).
        first = ring_starts[0]
        for j in range(segments):
            nxt = (j + 1) % segments
            faces.append((0, first + j, first + nxt))
            uvs.append(((0.5, 0.05), (j / segments, 1.0 / rings), ((j + 1) / segments, 1.0 / rings)))
        for i in range(rings - 1):
            start_a = ring_starts[i]
            start_b = ring_starts[i + 1]
            for j in range(segments):
                nxt = (j + 1) % segments
                a = start_a + j
                b = start_a + nxt
                c = start_b + nxt
                d = start_b + j
                faces.append((a, b, c, d))
                v0 = (i + 1) / rings
                v1 = (i + 2) / rings
                u0 = j / segments
                u1 = (j + 1) / segments
                uvs.append(((u0, v0), (u1, v0), (u1, v1), (u0, v1)))
        faces = _orient_faces_outward(verts, faces, lambda centroid, center=center: center)
        obj = self._make_object(
            name,
            verts,
            faces,
            uvs,
            bone,
            material_keys=["steel", "steel_dark"],
            solidify=True,
        )
        if rim_bead or rivets:
            last_start = ring_starts[-1]
            samples = []
            for j in range(segments):
                point = verts[last_start + j]
                samples.append((point, (point - center).normalized()))
            if rim_bead:
                self._add_bead(samples, bone)
            if rivets:
                self._add_rivet_row(samples, bone, spacing_mm=52.0)
        return obj

    def _build_arms(self):
        for side in (1, -1):
            tag = "L" if side > 0 else "R"
            upperarm = f"upperarm_{'l' if side > 0 else 'r'}"
            lowerarm = f"lowerarm_{'l' if side > 0 else 'r'}"
            if self.config["pieces"]["pauldrons"]:
                lames = self.config["pauldron_lames"]
                pauldron_style = self.config.get("pauldron_style", "bands")
                # Rounded shoulder cop (a flattened spherical cap, so the top reads
                # as a domed pauldron rather than a cut pipe), then overlapping
                # lames down the upper arm. Each lower lame is slightly larger in
                # radius so it sits outside the one above.
                shoulder = self.fit.head(upperarm, side)
                cap_normal = Vector((0.52 * side, -0.16, 0.84)).normalized()
                cap_profile = self.fit.limb_radii(
                    upperarm, side, [0.35], self.config["resolution"]["limb_angles"], 0.09
                )[0]
                # Clamp the cop: sleeves can be puffy but a pauldron cap must stay a
                # shoulder-sized dome, not inflate into a ball with the underlayer.
                cap_radius = min(0.082, max(cap_profile) + self._clearance("arm") + 0.006)
                self._dome_plate(
                    f"Armour_Pauldron{tag}Cap",
                    shoulder + cap_normal * 0.012,
                    cap_normal,
                    cap_radius,
                    84.0,
                    upperarm,
                    rings=6,
                    segments=36,
                    rim_bead=True,
                    rivets=True,
                    flatten=0.62,
                )
                arm_axis, _arm_length = self.fit.axis(upperarm, side)
                arm_axis = arm_axis.normalized()
                for index in range(lames):
                    start = 0.10 + index * 0.13
                    t_values = [start, start + 0.05, start + 0.10, start + 0.16]
                    wrap = 205.0 - index * 12.0
                    if pauldron_style == "shell":
                        # T44 "shell": a spaulder reads as overlapping curved plates
                        # that cover the top/outside of the shoulder, not as bands
                        # encircling the arm. Each lame is a dome plate whose centre
                        # walks down the upper-arm axis, whose radius grows slightly,
                        # and whose normal tilts progressively outboard. This is
                        # opt-in per variant because the T26 knight's bytes are
                        # published and must not change.
                        centre = (
                            shoulder
                            + arm_axis * (0.022 + index * 0.042)
                            + cap_normal * (0.012 + index * 0.006)
                        )
                        lame_normal = (
                            cap_normal * (1.0 - index * 0.16)
                            + Vector((1.0 * side, 0.0, 0.0)) * (0.22 + index * 0.14)
                        ).normalized()
                        self._dome_plate(
                            f"Armour_Pauldron{tag}{index + 1}",
                            centre,
                            lame_normal,
                            cap_radius * (0.96 + index * 0.10),
                            58.0 + index * 6.0,
                            upperarm,
                            rings=4,
                            segments=30,
                            rim_bead=True,
                            rivets=True,
                            flatten=0.42,
                        )
                        continue
                    self._limb_band(
                        f"Armour_Pauldron{tag}{index + 1}",
                        upperarm,
                        side,
                        t_values,
                        "upperarm_l" if side > 0 else "upperarm_r",
                        "arm",
                        wrap_deg=wrap,
                        radius_add_mm=2.0 + 3.5 * index,
                        bottom_lip=True,
                        rivet_spacing_mm=55.0,
                    )
            if self.config["pieces"]["rerebraces"]:
                self._limb_band(
                    f"Armour_Rerebrace{tag}",
                    upperarm,
                    side,
                    [0.38, 0.47, 0.57, 0.67, 0.77, 0.86],
                    upperarm,
                    "arm",
                    wrap_deg=self.config["fit"]["arm_wrap_deg"],
                    radius_add_mm=1.0,
                    bottom_lip=True,
                    rivet_spacing_mm=56.0,
                    flare_mm=2.0,
                )
            if self.config["pieces"]["couters"]:
                # Upper couter lame articulates with the upper arm, the cop with the
                # forearm so the elbow can bend without deforming a metal shell.
                self._limb_band(
                    f"Armour_CouterUpper{tag}",
                    upperarm,
                    side,
                    [0.84, 0.90, 0.96, 1.02],
                    upperarm,
                    "arm",
                    wrap_deg=230.0,
                    radius_add_mm=2.0,
                    bottom_lip=True,
                )
                elbow = self.fit.head(lowerarm, side)
                _outer, front, axis = _frame_from_axis(
                    self.fit.axis(lowerarm, side)[0], Vector((1.0 if side > 0 else -1.0, 0.0, 0.0))
                )
                normal = (-front + _outer * 0.30).normalized()
                profile = self.fit.limb_radii(lowerarm, side, [0.06], self.config["resolution"]["limb_angles"], 0.09)[0]
                count = len(profile)
                back_values = []
                for index, value in enumerate(profile):
                    phi = 2.0 * math.pi * index / count
                    if -2.5 < phi < -1.0:
                        back_values.append(value)
                rim_radius = max(back_values) if back_values else 0.05
                radius = min(rim_radius + self._clearance("elbow") + 0.003, 0.078)
                self._dome_plate(
                    f"Armour_CouterCop{tag}",
                    elbow + normal * 0.006,
                    normal,
                    radius,
                    68.0,
                    lowerarm,
                    flatten=0.82,
                )
            if self.config["pieces"]["vambraces"]:
                self._limb_band(
                    f"Armour_Vambrace{tag}",
                    lowerarm,
                    side,
                    [0.10, 0.24, 0.38, 0.52, 0.66, 0.80],
                    lowerarm,
                    "arm",
                    wrap_deg=self.config["fit"]["arm_wrap_deg"],
                    radius_add_mm=1.0,
                    bottom_lip=True,
                    rivet_spacing_mm=60.0,
                    safe_min=0.02,
                )
            if self.config["pieces"]["wrist_cuffs"]:
                self._limb_band(
                    f"Armour_WristCuff{tag}",
                    lowerarm,
                    side,
                    [0.80, 0.88, 0.96, 1.04],
                    lowerarm,
                    "arm",
                    wrap_deg=350.0,
                    radius_add_mm=2.0,
                    bottom_lip=True,
                    rivet_spacing_mm=64.0,
                    safe_min=0.04,
                    flare_mm=3.0,
                )
            if self.config["pieces"]["gauntlets"]:
                self._build_gauntlet(side)
        return None

    def _build_gauntlet(self, side):
        """Back-of-hand plate + knuckle lame; fingers stay as the gloved layer."""
        tag = "L" if side > 0 else "R"
        hand_role = f"hand_{'l' if side > 0 else 'r'}"
        finger_role = f"finger_middle_{'l' if side > 0 else 'r'}"
        if finger_role not in self.fit.bones:
            self.warnings.append(
                f"gauntlets need optional bone role '{finger_role}'; skipped"
            )
            return
        head = self.fit.head(hand_role)
        tail = self.fit.head(finger_role)
        hand_axis = tail - head
        length = hand_axis.length
        if length < 0.02:
            return
        axis = hand_axis.normalized()
        outer_hint = Vector((1.0 if side > 0 else -1.0, 0.0, 0.0))
        outer, front, axis = _frame_from_axis(axis, outer_hint, front_hint=Vector((0.0, -1.0, 0.0)))
        angles = self.config["resolution"]["limb_angles"]
        clearance = self._clearance("hand")

        def build_band(name, t0, t1, wrap_deg, add_mm, rows_count=6):
            t_values = [_lerp(t0, t1, i / (rows_count - 1)) for i in range(rows_count)]
            radii = self.fit.radii_between(head, tail, side, t_values, angles, 0.09)
            wrap = math.radians(wrap_deg)
            rows = []
            normals_rows = []
            for i, t in enumerate(t_values):
                origin = head + axis * (length * t)
                row = []
                normals = []
                v = i / (rows_count - 1)
                for j in range(angles):
                    phi = wrap * (j / (angles - 1) - 0.5)
                    direction = outer * math.cos(phi) + front * math.sin(phi)
                    radius = self._sample_ring(radii[i], phi) * (0.94 + 0.16 * v) + clearance + add_mm * self.mm
                    row.append(origin + direction * radius)
                    normals.append(direction)
                rows.append(row)
                normals_rows.append(normals)
            lip = (normals_rows[-1], [axis for _ in range(angles)], 2.5, 1.5)
            samples = [(rows[-1][i], normals_rows[-1][i]) for i in range(angles)]
            self._add_rivet_row(samples, hand_role, spacing_mm=45.0)
            self._make_plate(
                name,
                rows,
                hand_role,
                axis_point=lambda centroid, head=head, axis=axis, length=length: head
                + axis * _clamp((centroid - head).dot(axis), 0.0, length),
                lip=lip,
            )

        build_band(f"Armour_Gauntlet{tag}", 0.02, 0.92, self.config["fit"]["gauntlet_wrap_deg"], 0.0)
        build_band(f"Armour_Knuckle{tag}", 0.80, 1.03, 150.0, 3.0, rows_count=4)

    def _build_legs(self):
        for side in (1, -1):
            tag = "L" if side > 0 else "R"
            thigh = f"thigh_{'l' if side > 0 else 'r'}"
            calf = f"calf_{'l' if side > 0 else 'r'}"
            if self.config["pieces"]["poleyns"]:
                # Upper knee lame follows the thigh, cop follows the calf.
                self._limb_band(
                    f"Armour_PoleynUpper{tag}",
                    thigh,
                    side,
                    [0.78, 0.83, 0.88, 0.94],
                    thigh,
                    "leg",
                    wrap_deg=210.0,
                    center_deg=90.0,
                    bottom_lip=True,
                )
                knee = self.fit.head(calf, side)
                normal = Vector((0.0, -1.0, 0.0))
                profile = self.fit.limb_radii(calf, side, [0.08], self.config["resolution"]["limb_angles"], 0.11)[0]
                count = len(profile)
                front_values = []
                for index, value in enumerate(profile):
                    phi = 2.0 * math.pi * index / count
                    if math.pi * 0.5 - 1.1 < phi < math.pi * 0.5 + 1.1:
                        front_values.append(value)
                rim_radius = max(front_values) if front_values else 0.08
                radius = min(rim_radius + self._clearance("knee") + 0.004, 0.080)
                self._dome_plate(
                    f"Armour_PoleynCop{tag}",
                    knee + normal * 0.004,
                    normal,
                    radius,
                    54.0,
                    calf,
                    flatten=0.85,
                )
            if self.config["pieces"]["greaves"]:
                self._limb_band(
                    f"Armour_Greave{tag}",
                    calf,
                    side,
                    [0.04, 0.18, 0.31, 0.44, 0.57, 0.70, 0.83, 0.93],
                    calf,
                    "leg",
                    wrap_deg=self.config["fit"]["greave_wrap_deg"],
                    center_deg=90.0,
                    radius_add_mm=2.0,
                    bottom_lip=True,
                    rivet_spacing_mm=62.0,
                    flare_mm=4.0,
                    top_inset_mm=12.0,
                )
            if self.config["pieces"]["sabatons"]:
                self.warnings.append(
                    "pieces.sabatons=True ignored: T24 does not model sabatons over T23 boots"
                )
        return None

    # -- public assembly ----------------------------------------------------

    def build(self):
        pieces = self.config["pieces"]
        if pieces["breastplate"] or pieces["backplate"]:
            self._build_cuirass()
        if pieces["gorget"]:
            self._build_gorget()
        if pieces["fauld"]:
            self._build_fauld()
        if pieces["tassets"]:
            self._build_tassets()
        self._build_side_straps()
        self._build_arms()
        self._build_legs()
        self._flush_trim()
        for warning in dict.fromkeys(self.warnings):
            print(f"[armour] WARNING {warning}", flush=True)
        return self.objects


# ---------------------------------------------------------------------------
# public entry point
# ---------------------------------------------------------------------------


def build_knight_armour(body, armature, materials, config=None):
    """Build the fitted knight plate ensemble and return the new objects.

    See the module docstring for the full config/material/bone contract. Raises
    ValueError for malformed config or unmatched rig bones; never mutates the
    input body, armature or materials.
    """
    merged = _deep_merge(DEFAULT_CONFIG, config or {})
    validated = _validate_config(merged)
    materials = materials or {}
    fit = _FitContext(body, armature, validated)
    builder = _Builder(fit, validated, materials)
    return builder.build()



