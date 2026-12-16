"""Tracked headless MPFB character authoring for one roster variant (T34).

Run through the tracked TypeScript entrypoint, which resolves and verifies every
pinned input first and passes a *fully resolved* variant recipe:

  yarn vite-node tools/character-authoring/build.ts --generate --variant forest-ranger

This script executes inside the pinned Blender 4.5.17 binary. It deliberately
keeps the T21 workarounds that were proven by the gate:
  - enable the MPFB extension and read bpy data from isolated Temp resources;
  - add the game_engine rig before any MHCLO asset, otherwise child meshes ship
    unskinned;
  - bake delete masks/subdivision manually on child meshes;
  - bake macro shape keys to avoid exporting dozens of morph targets;
  - remove diffuse alpha links on opaque materials (MPFB's GameEngine wrapper
    links alpha for every textured material, which would force alphaMode=BLEND);
  - build the skinning proof on the copied armature, not the source rig.

T34 generalisation: every name comes from the variant's `prefix`, the offline
texture steps come from `recipe.texturePipeline`, garments/skirt/fringe/armour are
optional sections, and an optional animation block retargets the pinned UAL1 clips
onto the exported armature so **each component GLB carries the same clip list**.
"""

import argparse
import hashlib
import importlib
import importlib.util
import json
import math
import os
import sys
import time

# Never write __pycache__ into the tracked tools directory when armour.py or
# ual_retarget.py are loaded by path; all scratch output must stay under Temp/.
sys.dont_write_bytecode = True

import bpy
import bmesh
import numpy as np
from mathutils import Vector
import mathutils.geometry
from mathutils.kdtree import KDTree
from mathutils.bvhtree import BVHTree

# --- Input resolution --------------------------------------------------------
ARGV = sys.argv[sys.argv.index("--") + 1 :] if "--" in sys.argv else []
PARSER = argparse.ArgumentParser()
PARSER.add_argument("--input", required=True, help="generation-input.json written by build.ts")
ARGS = PARSER.parse_args(ARGV)

with open(ARGS.input, "r", encoding="utf-8") as handle:
    INPUT = json.load(handle)
# build.ts embeds the resolved variant so this script never merges overrides. The
# recipePath fallback keeps an older T26-era input file loadable.
if "recipe" in INPUT:
    RECIPE = INPUT["recipe"]
else:
    with open(INPUT["recipePath"], "r", encoding="utf-8") as handle:
        RECIPE = json.load(handle)

PREFIX = str(RECIPE.get("prefix", "KnightBase"))
VARIANT_ID = str(RECIPE.get("variantId", "scarlet-knight"))


def node(suffix):
    """Stable per-variant node name, e.g. KnightBase_Head / Ranger_Head."""
    return f"{PREFIX}_{suffix}"


WORKSPACE = INPUT["workspace"]
OUT_DIR = INPUT["outDir"]
TEXTURE_DIR = INPUT["texturesDir"]
SOURCE_BLEND = os.path.join(OUT_DIR, f"{VARIANT_ID}-source.blend")
EXPORT_BLEND = os.path.join(OUT_DIR, f"{VARIANT_ID}-export-copy.blend")
REPORT_PATH = os.path.join(OUT_DIR, "generation-report.json")

os.makedirs(OUT_DIR, exist_ok=True)
os.makedirs(TEXTURE_DIR, exist_ok=True)

REPORT = {"stages": [], "warnings": [], "errors": [], "recipeId": RECIPE["recipeId"], "variantId": VARIANT_ID, "prefix": PREFIX}
STAGE_START = time.perf_counter()
STAGE_LAST = STAGE_START


def stage(name):
    """Record deterministic stage timings in the evidence report."""
    global STAGE_LAST
    now = time.perf_counter()
    REPORT["stages"].append(
        {"name": name, "seconds": round(now - STAGE_LAST, 3), "cumulative_seconds": round(now - STAGE_START, 3)}
    )
    STAGE_LAST = now
    print("T23_STAGE", name, round(now - STAGE_START, 3), flush=True)


def fail(message):
    REPORT["errors"].append(message)
    print("T23_ERROR", message, flush=True)
    raise RuntimeError(message)


def warning(message):
    REPORT["warnings"].append(message)
    print("T23_WARNING", message, flush=True)


# --- MPFB bootstrap ----------------------------------------------------------
# The extension is installed under BLENDER_USER_RESOURCES by build.ts. Dynamic
# import keeps this script independent from the extension's on-disk folder UUID.
bpy.ops.preferences.addon_enable(module="bl_ext.user_default.mpfb")
HumanService = importlib.import_module("bl_ext.user_default.mpfb.services.humanservice").HumanService
TargetService = importlib.import_module("bl_ext.user_default.mpfb.services.targetservice").TargetService
ExportService = importlib.import_module("bl_ext.user_default.mpfb.services.exportservice").ExportService
ObjectService = importlib.import_module("bl_ext.user_default.mpfb.services.objectservice").ObjectService

# --factory-startup still creates the default cube/camera/light; use_empty is
# what guarantees the raw .blend and every component export cannot inherit them.
bpy.ops.wm.read_factory_settings(use_empty=True)
bpy.ops.preferences.addon_enable(module="bl_ext.user_default.mpfb")
# The UAL source is authored at 30 fps; pinning the scene rate makes the imported
# clip frames land exactly on integers (75/40/28/50 frames for the four clips).
bpy.context.scene.render.fps = 30
bpy.context.scene.render.fps_base = 1.0
REPORT["blenderVersion"] = bpy.app.version_string
stage("bootstrap")

# --- Height-relative garment anchors ----------------------------------------
# The knight's skirt/fringe anchors are authored for a 1.7 m body. Any variant that
# reuses them keeps the same silhouette by scaling the anchors with body height.
HEIGHT_SCALE = float(RECIPE["character"]["bodyHeightM"]) / 1.7

# --- Texture preparation -----------------------------------------------------
# Everything below is offline tinting/resizing inside Blender. The glTF exporter
# cannot be relied on to preserve a procedural color multiply, so baseColor maps
# are baked to PNG before any material node is built.
def srgb_hex_to_unit(value):
    """#RRGGBB -> the three stored sRGB-encoded components in 0..1 (NO linearisation).

    Blender's `Image.pixels` for an 8-bit image with colorspace sRGB returns the stored
    sRGB-encoded values, and `save_pixels` writes those values straight back into an sRGB
    PNG. A retouch that mixes stored sRGB source values with a LINEARISED target therefore
    ships a different colour than the one it documents (T58b: the warden nails shipped as
    #3C2218 while ATTRIBUTION claimed #6B4A3A). `srgb_hex_to_unit` is the right operand for
    that buffer; `srgb_hex_to_linear` stays for shader-style math on linear values.
    """
    if value is None:
        return None
    text = value.lstrip("#")
    return np.array([int(text[index : index + 2], 16) for index in (0, 2, 4)], dtype=np.float32) / 255.0


def srgb_hex_to_linear(value):
    if value is None:
        return None
    srgb = srgb_hex_to_unit(value)
    return np.where(srgb <= 0.04045, srgb / 12.92, ((srgb + 0.055) / 1.055) ** 2.4).astype(np.float32)


def load_pixels(path, size=None, colorspace="sRGB"):
    image = bpy.data.images.load(path, check_existing=False)
    image.colorspace_settings.name = colorspace
    if size is not None and tuple(image.size) != (size, size):
        image.scale(size, size)
    width, height = image.size
    pixels = np.empty(width * height * 4, dtype=np.float32)
    image.pixels.foreach_get(pixels)
    return pixels.reshape((height, width, 4)), width, height


def save_pixels(name, pixels, path, colorspace="sRGB", alpha_mode="STRAIGHT", file_format="PNG", quality=90):
    height, width = pixels.shape[0], pixels.shape[1]
    image = bpy.data.images.new(name, width=width, height=height, alpha=True)
    image.colorspace_settings.name = colorspace
    image.alpha_mode = alpha_mode
    image.pixels.foreach_set(pixels.astype(np.float32).ravel())
    image.filepath_raw = path
    image.file_format = file_format
    if file_format == "JPEG":
        # JPEG exists only for the 1K dark-rim baseColor: a 2K PNG of a
        # photographic map would add megabytes to every armour-bearing GLB.
        image.save(filepath=path, quality=quality)
    else:
        image.save()
    return image


def tint_luminance(pixels, target_hex, fill_background=False):
    """Preserve luminance detail while hitting an exact linear target hue.

    Multiplying RGB by target/source-mean would amplify the red knit's channel
    noise; luminance tinting neutralizes the source hue and retains the weave or
    strand variation. The source's unused black atlas background is filled with
    the target color so bilinear/mip bleeding cannot create dark UV halos.
    """
    target = srgb_hex_to_linear(target_hex)
    luminance = pixels[..., 0] * 0.2126 + pixels[..., 1] * 0.7152 + pixels[..., 2] * 0.0722
    alpha_mask = pixels[..., 3] > 0.01
    content = alpha_mask & (luminance > 0.005)
    mean = float(luminance[content].mean()) if content.any() else 1.0
    ratio = np.clip(luminance / max(mean, 1e-5), 0.28, 1.85)
    rgb = np.clip(target[None, None, :] * ratio[..., None], 0.0, 1.0)
    if fill_background:
        rgb[~content] = target
    result = pixels.copy()
    result[..., :3] = rgb
    return result


def make_constant_orm(size, roughness):
    pixels = np.zeros((size, size, 4), dtype=np.float32)
    pixels[..., 0] = 1.0
    pixels[..., 1] = float(roughness)
    pixels[..., 2] = 0.0
    pixels[..., 3] = 1.0
    return pixels


def make_roughness_orm(path, size):
    source, _, _ = load_pixels(path, size=size, colorspace="Non-Color")
    pixels = np.ones((source.shape[0], source.shape[1], 4), dtype=np.float32)
    # ambientCG ships a grayscale roughness map. glTF ORM is R=AO, G=roughness,
    # B=metallic; the source has no AO/metal map, so R=1 and B=0 are deliberate.
    pixels[..., 1] = source[..., 0]
    pixels[..., 2] = 0.0
    return pixels


def make_ao_orm(path, roughness, size):
    source, _, _ = load_pixels(path, size=size, colorspace="Non-Color")
    pixels = np.ones((source.shape[0], source.shape[1], 4), dtype=np.float32)
    # ambientCG/MakeHuman AO is grayscale; glTF ORM packs R=AO, G=roughness, B=metal.
    pixels[..., 0] = np.clip(source[..., 0], 0.0, 1.0)
    pixels[..., 1] = float(roughness)
    pixels[..., 2] = 0.0
    return pixels


def save_non_color_copy(map_id, source_path, size):
    pixels, _, _ = load_pixels(source_path, size=size, colorspace="Non-Color")
    path = os.path.join(TEXTURE_DIR, f"{PREFIX}_{map_id}.png")
    save_pixels(f"{PREFIX}_{map_id}", pixels, path, colorspace="Non-Color")
    return path


def make_steel_orm(roughness_path, metalness_path, size, lift=0.0):
    """Pack Metal009 roughness + metalness into a glTF ORM image.

    glTF ORM is R=AO, G=roughness, B=metallic. Metal009 has no AO map, so R=1.
    The measured 1K roughness spans 0.318-0.678 (median 0.467); an affine remap
    of [0.30, 0.70] onto [0.32, 0.40] keeps the brushing variation while landing
    the plate in the satin/polished 0.32-0.40 band the brief targets. `lift` is
    unused by the shipped steel material (the dark rim shares this map).
    """
    rough, _, _ = load_pixels(roughness_path, size=size, colorspace="Non-Color")
    metal, _, _ = load_pixels(metalness_path, size=size, colorspace="Non-Color")
    pixels = np.ones((size, size, 4), dtype=np.float32)
    remapped = 0.32 + (rough[..., 0] - 0.30) * (0.08 / 0.40) + lift
    pixels[..., 1] = np.clip(remapped, 0.0, 1.0)
    pixels[..., 2] = np.clip(metal[..., 0], 0.0, 1.0)
    return pixels


def save_scaled_color(map_id, source_path, size, factor):
    """Scale a photographic baseColor map by a constant (dark rim slot)."""
    pixels, _, _ = load_pixels(source_path, size=size, colorspace="sRGB")
    result = pixels.copy()
    result[..., :3] = np.clip(result[..., :3] * factor, 0.0, 1.0)
    path = os.path.join(TEXTURE_DIR, f"{PREFIX}_{map_id}.jpg")
    save_pixels(f"{PREFIX}_{map_id}", result, path, colorspace="sRGB", file_format="JPEG", quality=92)
    return path


def save_base_color(map_id, source_path, size, tint_hex=None, fill_background=False, opaque_alpha=False):
    pixels, _, _ = load_pixels(source_path, size=size, colorspace="sRGB")
    if tint_hex is not None:
        pixels = tint_luminance(pixels, tint_hex, fill_background=fill_background)
    if opaque_alpha:
        # Card-hair textures use the alpha channel as a strand mask; with glTF BLEND the
        # crown reads as holes. An opaque short haircut is the honest alternative.
        pixels[..., 3] = 1.0
    path = os.path.join(TEXTURE_DIR, f"{PREFIX}_{map_id}.png")
    save_pixels(f"{PREFIX}_{map_id}", pixels, path, colorspace="sRGB")
    return path


# --- T54/T64 geometry-derived nail mask -------------------------------------
# T44's `nailTint` was a global luminance rule: it darkened every pale texel in the
# skin diffuse (98,087 px on the warden), including palms, soles and the whole hand
# island, and the review was right that a global tint must not be labelled a nail fix.
# T54 restricted the retouch to a geometry-derived mask of the distal finger phalanges
# (`*_03_*` bones) plus `ball_*` toe faces. T64 removes the toe half: this character
# wears boot toe caps, the exported body carries no skin faces weighted to `ball_*`,
# and the 1,211 "toe" texels were inert (they belonged to boot UV islands, not skin).
# The warden's toenails are covered by boots and are deliberately not retouched.
# Only the pale-luminance rule *inside the finger mask* can change a texel, so the fix
# cannot reach palms, soles or the face.
def _rasterize_triangle(mask, triangle):
    size = mask.shape[0]
    x_min = max(0, int(np.floor(triangle[:, 0].min())))
    x_max = min(size - 1, int(np.ceil(triangle[:, 0].max())))
    y_min = max(0, int(np.floor(triangle[:, 1].min())))
    y_max = min(size - 1, int(np.ceil(triangle[:, 1].max())))
    if x_max < x_min or y_max < y_min:
        return
    x0, y0 = triangle[0]
    x1, y1 = triangle[1]
    x2, y2 = triangle[2]
    denominator = (y1 - y2) * (x0 - x2) + (x2 - x1) * (y0 - y2)
    if abs(denominator) < 1e-12:
        return
    xs = np.arange(x_min, x_max + 1, dtype=np.float64)
    ys = np.arange(y_min, y_max + 1, dtype=np.float64)
    grid_x, grid_y = np.meshgrid(xs, ys)
    a = ((y1 - y2) * (grid_x - x2) + (x2 - x1) * (grid_y - y2)) / denominator
    b = ((y2 - y0) * (grid_x - x2) + (x0 - x2) * (grid_y - y2)) / denominator
    c = 1.0 - a - b
    inside = (a >= -1e-6) & (b >= -1e-6) & (c >= -1e-6)
    mask[y_min : y_max + 1, x_min : x_max + 1] |= inside


def _dilate_mask(mask, texels):
    grown = mask.copy()
    for _ in range(int(texels)):
        neighbours = np.zeros_like(grown)
        neighbours[1:, :] |= grown[:-1, :]
        neighbours[:-1, :] |= grown[1:, :]
        neighbours[:, 1:] |= grown[:, :-1]
        neighbours[:, :-1] |= grown[:, 1:]
        grown = grown | neighbours
    return grown


def nail_uv_mask(mesh, config, size):
    """Boolean UV mask of the distal-finger faces of one skin mesh.

    Selection is geometry/weight derived (never a hand-typed UV rectangle): a face
    qualifies when every vertex is weighted at least `minWeight` to a distal finger bone
    matching `bonePatterns`. Toes are deliberately absent (T64): the warden wears boots,
    the exported skin has no `ball_*` faces, and painting boot UV islands was inert.
    """
    import fnmatch

    # `mesh` is the Blender OBJECT (weights live on the object's vertex groups, UVs and
    # polygons on its mesh datablock).
    data = mesh.data
    bones = set(group.name for group in mesh.vertex_groups)
    distal = [name for name in bones for pattern in config.get("bonePatterns", []) if fnmatch.fnmatch(name, pattern)]
    distal_set = set(distal)
    min_weight = float(config.get("minWeight", 0.5))
    group_names = {group.index: group.name for group in mesh.vertex_groups}
    uv_layer = data.uv_layers.active.data if data.uv_layers.active is not None else None
    if uv_layer is None:
        fail("skin mesh has no UV layer; cannot build a nail mask")
    mask = np.zeros((size, size), dtype=bool)
    chosen = 0
    per_bone = {}
    for polygon in data.polygons:
        best_name = None
        qualifies = True
        for vertex_index in polygon.vertices:
            strongest = 0.0
            strongest_name = None
            for entry in data.vertices[vertex_index].groups:
                name = group_names.get(entry.group)
                if name in distal_set:
                    if entry.weight > strongest:
                        strongest = float(entry.weight)
                        strongest_name = name
            if strongest_name is None or strongest < min_weight:
                qualifies = False
                break
            if best_name is None:
                best_name = strongest_name
        if not qualifies or best_name is None:
            continue
        coordinates = np.array(
            [[uv_layer[loop].uv[0], uv_layer[loop].uv[1]] for loop in polygon.loop_indices], dtype=np.float64
        )
        triangle_xy = np.stack([coordinates[:, 0] * (size - 1), coordinates[:, 1] * (size - 1)], axis=1)
        for index in range(1, len(triangle_xy) - 1):
            _rasterize_triangle(mask, np.array([triangle_xy[0], triangle_xy[index], triangle_xy[index + 1]]))
        chosen += 1
        per_bone[best_name] = per_bone.get(best_name, 0) + 1
    mask = _dilate_mask(mask, config.get("dilateTexels", 2))
    return mask, chosen, per_bone


def apply_nail_retouch(config):
    """Retouch one skin map, restricted to the mask from `nail_uv_mask`.

    The retouched map is written to TEXTURE_DIR and registered as the pipeline output
    for that map id. It must NEVER be written back over `TEXTURES[map_id]` when that
    path points into the verified download cache: a `source`-mode rule aliases the
    cached artifact, and rewriting it corrupts the shared cache silently (T54 caught
    this by diffing the extracted pack against its zip member).
    """
    map_id = str(config["map"])
    source_path = TEXTURES.get(map_id)
    if source_path is None:
        fail(f"nail retouch references unknown texture map: {map_id}")
    path = os.path.join(TEXTURE_DIR, f"{PREFIX}_{map_id}.png")
    if os.path.abspath(source_path) != os.path.abspath(path):
        with open(source_path, "rb") as handle:
            original = handle.read()
        with open(path, "wb") as handle:
            handle.write(original)
    TEXTURES[map_id] = path
    size = int(config.get("textureSize") or 0)
    pixels, width, height = load_pixels(path, size=size if size > 0 else None, colorspace="sRGB")
    mask, faces, per_bone = nail_uv_mask(basemesh, config, width)
    luminance = pixels[..., 0] * 0.2126 + pixels[..., 1] * 0.7152 + pixels[..., 2] * 0.0722
    pale_in_mask = mask & (luminance > float(config["luminanceThreshold"]))
    hit = pale_in_mask & (pixels[..., 3] > 0.01)
    # The buffer is stored sRGB-encoded (see `srgb_hex_to_unit`), so the tint must be too.
    # T54 used `srgb_hex_to_linear` here and shipped #3C2218 instead of #6B4A3A.
    target = srgb_hex_to_unit(str(config["tint"]))
    strength = float(config["strength"])
    rgb = pixels[..., :3]
    if hit.any():
        rgb[hit] = (rgb[hit] * (1.0 - strength) + target[None, :] * strength).clip(0.0, 1.0)
    save_pixels(f"{PREFIX}_{map_id}", pixels, path, colorspace="sRGB")
    # The datablock loaded above still holds the OLD bytes, and `image_node` below uses
    # check_existing=True, so every datablock pointing at this file must be dropped
    # before the materials are built or the retouch would silently not ship.
    absolute = os.path.abspath(path)
    for image in list(bpy.data.images):
        if image.filepath and os.path.abspath(bpy.path.abspath(image.filepath)) == absolute:
            bpy.data.images.remove(image)
    bpy.data.images.load(path)
    rows = np.where(mask.any(axis=1))[0]
    columns = np.where(mask.any(axis=0))[0]
    uv_bounds = None
    if rows.size and columns.size:
        uv_bounds = [
            round(float(columns.min()) / max(width - 1, 1), 4),
            round(float(rows.min()) / max(height - 1, 1), 4),
            round(float(columns.max()) / max(width - 1, 1), 4),
            round(float(rows.max()) / max(height - 1, 1), 4),
        ]
    mask_path = os.path.join(TEXTURE_DIR, f"{PREFIX}_nailMask.png")
    mask_pixels = np.zeros((height, width, 4), dtype=np.float32)
    mask_pixels[..., 0] = mask.astype(np.float32)
    mask_pixels[..., 1] = pale_in_mask.astype(np.float32)
    mask_pixels[..., 3] = 1.0
    save_pixels(f"{PREFIX}_nailMask", mask_pixels, mask_path, colorspace="sRGB")
    for row in REPORT.get("textures", []):
        if row.get("mapId") == map_id:
            with open(path, "rb") as handle:
                row["sha256"] = hashlib.sha256(handle.read()).hexdigest()
            row.update(
                {
                    "path": path,
                    "bytes": os.path.getsize(path),
                    "width": width,
                    "height": height,
                    "retouched": "nailMask",
                }
            )
    # The shipped claim is verified from these numbers: the mean of the texels that were
    # actually changed, in 0..255 sRGB, next to the encoded tint. T58b could only compare
    # the documented hex with the shipped texels, and the linear/sRGB mix was invisible.
    retouched_rgb = pixels[..., :3][hit] * 255.0
    tint_unit = srgb_hex_to_unit(str(config["tint"])) * 255.0
    REPORT["textureRetouch"] = {
        "mapId": map_id,
        "paleTexelsInMask": int(pale_in_mask.sum()),
        "mode": "nailMask",
        "colorSpace": "sRGB-encoded stored bytes (no linearisation of either operand)",
        "textureSize": width,
        "faces": faces,
        "facesByBone": dict(sorted(per_bone.items())),
        "bonePatterns": config.get("bonePatterns", []),
        "minWeight": float(config.get("minWeight", 0.5)),
        "dilateTexels": int(config.get("dilateTexels", 2)),
        "maskTexels": int(mask.sum()),
        "maskFraction": round(float(mask.mean()), 6),
        "maskUvBounds": uv_bounds,
        # Artifact-relative, never an absolute checkout path: the mask belongs to this
        # variant's output tree, and the bundle ships this document.
        "maskPath": os.path.relpath(mask_path, OUT_DIR).replace(os.sep, "/"),
        "maskPathScope": f"out/{VARIANT_ID}/",
        "pixelsRetouched": int(hit.sum()),
        "pixelsTotal": int(width * height),
        "luminanceThreshold": float(config["luminanceThreshold"]),
        "strength": strength,
        "tint": str(config["tint"]),
        "tintRgb": [int(round(float(channel))) for channel in tint_unit],
        "afterMeanRgb": [round(float(channel), 2) for channel in retouched_rgb.mean(axis=0)] if hit.any() else None,
    }
    print("T54_NAIL_MASK", json.dumps(REPORT["textureRetouch"]), flush=True)
    return path


def make_fringe_texture(size, tint_hex):
    """Generate a strand alpha card for the cautious fringe."""
    target = srgb_hex_to_linear(tint_hex)
    height = width = size
    alpha = np.zeros((height, width), dtype=np.float32)
    color = np.zeros((height, width, 3), dtype=np.float32)
    ys = np.linspace(0.0, 1.0, height, dtype=np.float32)
    xs = np.arange(width, dtype=np.float32)
    # 26 wavy strands across the card. Each strand is a soft vertical band with
    # a tapered tip; max-composition keeps the overlaps transparent and readable.
    for index in range(26):
        base = (index + 0.5) * (width / 26.0)
        phase = index * 1.73
        amplitude = 2.0 + (index % 5) * 0.65
        center = base + amplitude * np.sin(ys * (2.2 + (index % 4) * 0.35) * math.pi + phase)
        sigma = 1.25 + (index % 3) * 0.35
        band = np.exp(-0.5 * ((xs[None, :] - center[:, None]) / sigma) ** 2)
        fade = 0.75 + 0.25 * np.cos((ys - 0.5) * math.pi)
        # Row 0 is the bottom of a Blender image (UV v=0) and row height-1 is
        # the top (UV v=1). Roots live at the top, tips taper at the bottom.
        tip = np.clip(ys / 0.18, 0.0, 1.0)
        alpha = np.maximum(alpha, band * fade[:, None] * tip[:, None])
    variation = 0.82 + 0.18 * np.sin(xs[None, :] * 0.21 + ys[:, None] * 9.0)
    color[:] = target[None, None, :] * variation[..., None]
    pixels = np.zeros((height, width, 4), dtype=np.float32)
    pixels[..., :3] = color
    pixels[..., 3] = np.clip(alpha, 0.0, 1.0)
    path = os.path.join(TEXTURE_DIR, f"{PREFIX}_fringeDiffuse.png")
    save_pixels(f"{PREFIX}_fringeDiffuse", pixels, path, colorspace="sRGB", alpha_mode="STRAIGHT")
    return path


def resolve_texture(map_id):
    path = INPUT["textures"].get(map_id)
    if path is None:
        fail("texture map missing from generation input: " + map_id)
    if not os.path.isfile(path):
        fail("texture source missing: " + path)
    return path


# Process each map exactly once, driven by the variant's texturePipeline. The
# dictionary values are the actual files the glTF exporter will embed; generated
# images live under out/textures. Deriving the steps from data is what lets the
# ranger/warden swap tints, garments and material families without a code edit.
TEXTURES = {}
NON_COLOR_MAPS = set()
PIPELINE = RECIPE.get("texturePipeline")
if not PIPELINE:
    fail("recipe.texturePipeline is required by the T34 generator")
NON_COLOR_MODES = {"nonColor", "constantOrm", "roughnessOrm", "aoOrm", "steelOrm"}
for map_id, rule in PIPELINE.items():
    mode = rule["mode"]
    size = int(rule.get("size", 512))
    if mode == "source":
        TEXTURES[map_id] = resolve_texture(rule["source"])
    elif mode == "tint":
        TEXTURES[map_id] = save_base_color(
            map_id,
            resolve_texture(rule["source"]),
            size,
            rule.get("tint"),
            fill_background=bool(rule.get("fillBackground", False)),
            opaque_alpha=rule.get("alpha") == "opaque",
        )
    elif mode == "nonColor":
        TEXTURES[map_id] = save_non_color_copy(map_id, resolve_texture(rule["source"]), size)
    elif mode == "constantOrm":
        # Constant ORMs are deliberately tiny: they only carry a scalar roughness
        # and AO=1/metal=0, so a 256 px tile saves uncompressed VRAM without
        # changing any sampled value. Map-derived ORMs stay at 1K.
        path = os.path.join(TEXTURE_DIR, f"{PREFIX}_{map_id}.png")
        save_pixels(f"{PREFIX}_{map_id}", make_constant_orm(256, float(rule["roughness"])), path, colorspace="Non-Color")
        TEXTURES[map_id] = path
    elif mode == "roughnessOrm":
        path = os.path.join(TEXTURE_DIR, f"{PREFIX}_{map_id}.png")
        save_pixels(f"{PREFIX}_{map_id}", make_roughness_orm(resolve_texture(rule["source"]), size), path, colorspace="Non-Color")
        TEXTURES[map_id] = path
    elif mode == "aoOrm":
        # Garment AO map packed into glTF ORM: R=AO (contact shadows), G=constant
        # roughness, B=0 metallic. MakeHuman clothes ship AO but no roughness map,
        # so this is the one honest way to keep the cloth shadowing in one image.
        path = os.path.join(TEXTURE_DIR, f"{PREFIX}_{map_id}.png")
        save_pixels(f"{PREFIX}_{map_id}", make_ao_orm(resolve_texture(rule["source"]), float(rule["roughness"]), size), path, colorspace="Non-Color")
        TEXTURES[map_id] = path
    elif mode == "steelOrm":
        path = os.path.join(TEXTURE_DIR, f"{PREFIX}_{map_id}.png")
        save_pixels(
            f"{PREFIX}_{map_id}",
            make_steel_orm(resolve_texture(rule["roughnessSource"]), resolve_texture(rule["metalnessSource"]), size, float(rule.get("lift", 0.0))),
            path,
            colorspace="Non-Color",
        )
        TEXTURES[map_id] = path
    elif mode == "scaledColor":
        TEXTURES[map_id] = save_scaled_color(map_id, TEXTURES[rule["from"]], size, float(rule.get("factor", 1.0)))
    elif mode == "generatedFringe":
        TEXTURES[map_id] = make_fringe_texture(size, rule["tint"])
    elif mode == "alias":
        # Two material slots may share one generated image (steel and its dark rim
        # share the ORM). Aliasing keeps a single Blender image datablock, so the
        # glTF exporter embeds those bytes exactly once.
        TEXTURES[map_id] = TEXTURES[rule["from"]]
        if rule["from"] in NON_COLOR_MAPS:
            NON_COLOR_MAPS.add(map_id)
    else:
        fail("unknown texture pipeline mode: " + mode)
    if mode in NON_COLOR_MODES or rule.get("colorspace") == "Non-Color":
        NON_COLOR_MAPS.add(map_id)
stage("textures")


def texture_records():
    rows = []
    for map_id, path in TEXTURES.items():
        image = bpy.data.images.load(path, check_existing=True)
        # The source map's colorspace is data, not a visual choice: normal and
        # ORM images must remain linear. Set it before recording so a later
        # material load cannot report a misleading sRGB value.
        image.colorspace_settings.name = "Non-Color" if map_id in NON_COLOR_MAPS else "sRGB"
        rows.append(
            {
                "mapId": map_id,
                "path": path,
                "bytes": os.path.getsize(path),
                "width": image.size[0],
                "height": image.size[1],
                "colorspace": image.colorspace_settings.name,
                "sha256": hashlib.sha256(open(path, "rb").read()).hexdigest(),
            }
        )
    return rows


REPORT["textures"] = texture_records()
stage("texture_report")

# --- Material node builder ---------------------------------------------------
GLTF_GROUP_NAME = "glTF Material Output"


def ensure_gltf_settings_group():
    group = bpy.data.node_groups.get(GLTF_GROUP_NAME)
    if group is not None:
        return group
    group = bpy.data.node_groups.new(GLTF_GROUP_NAME, "ShaderNodeTree")
    group.interface.new_socket("Occlusion", socket_type="NodeSocketFloat")
    group.nodes.new("NodeGroupOutput")
    group.nodes.new("NodeGroupInput")
    return group


def image_node(nodes, name, path, colorspace):
    node_obj = nodes.new("ShaderNodeTexImage")
    node_obj.name = name
    node_obj.label = name
    node_obj.image = bpy.data.images.load(path, check_existing=True)
    node_obj.image.colorspace_settings.name = colorspace
    return node_obj


def create_pbr_material(key):
    definition = RECIPE["materials"][key]
    name = definition["materialName"]
    existing = bpy.data.materials.get(name)
    if existing is not None:
        return existing
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    material.use_backface_culling = False
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    for node_entry in list(nodes):
        nodes.remove(node_entry)
    output = nodes.new("ShaderNodeOutputMaterial")
    output.location = (520, 0)
    bsdf = nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.location = (220, 0)
    links.new(bsdf.outputs["BSDF"], output.inputs["Surface"])
    bsdf.inputs["Metallic"].default_value = float(definition["metallic"])
    bsdf.inputs["Roughness"].default_value = float(definition["roughness"])

    base = image_node(nodes, "BaseColorTexture", TEXTURES[definition["baseColorMap"]], "sRGB")
    base.location = (-620, 160)
    links.new(base.outputs["Color"], bsdf.inputs["Base Color"])

    normal_path = TEXTURES.get(definition.get("normalMap")) if definition.get("normalMap") else None
    if normal_path:
        normal_texture = image_node(nodes, "NormalTexture", normal_path, "Non-Color")
        normal_texture.location = (-620, -80)
        normal_map = nodes.new("ShaderNodeNormalMap")
        normal_map.location = (-260, -80)
        normal_map.inputs["Strength"].default_value = 1.0
        links.new(normal_texture.outputs["Color"], normal_map.inputs["Color"])
        links.new(normal_map.outputs["Normal"], bsdf.inputs["Normal"])

    orm_path = TEXTURES.get(definition.get("ormMap")) if definition.get("ormMap") else None
    if orm_path:
        orm_texture = image_node(nodes, "ORMTexture", orm_path, "Non-Color")
        orm_texture.location = (-620, -360)
        separate = nodes.new("ShaderNodeSeparateColor")
        separate.location = (-260, -360)
        links.new(orm_texture.outputs["Color"], separate.inputs["Color"])
        links.new(separate.outputs["Green"], bsdf.inputs["Roughness"])
        links.new(separate.outputs["Blue"], bsdf.inputs["Metallic"])
        group_node = nodes.new("ShaderNodeGroup")
        group_node.node_tree = ensure_gltf_settings_group()
        group_node.location = (-260, -520)
        links.new(separate.outputs["Red"], group_node.inputs["Occlusion"])

    if definition["alphaMode"] == "BLEND":
        links.new(base.outputs["Alpha"], bsdf.inputs["Alpha"])
        if hasattr(material, "surface_render_method"):
            material.surface_render_method = "BLENDED"
        material.use_transparency_overlap = False
    else:
        for link in list(bsdf.inputs["Alpha"].links):
            material.node_tree.links.remove(link)
        bsdf.inputs["Alpha"].default_value = 1.0
        if hasattr(material, "surface_render_method"):
            material.surface_render_method = "DITHERED"

    material.diffuse_color = (0.8, 0.8, 0.8, 1.0)
    # MPFB's delete_all_materials() removes every zero-user material datablock,
    # so a fake user keeps these prebuilt materials alive until assignment.
    material.use_fake_user = True
    return material

# --- Human creation ----------------------------------------------------------
MACROS = RECIPE["character"]["macros"]
basemesh = HumanService.create_human(
    mask_helpers=True,
    detailed_helpers=True,
    extra_vertex_groups=True,
    feet_on_ground=True,
    scale=0.1,
    macro_detail_dict=MACROS,
)
basemesh.name = f"{PREFIX}.body"
basemesh.data.name = f"{PREFIX}.body.mesh"

# Normalize the body to the recipe height before the rig is fitted. create_human
# grounds the feet at z=0; scaling around the origin preserves that.
source_z = [vertex.co.z for vertex in basemesh.data.vertices]
source_low, source_high = min(source_z), max(source_z)
source_height = source_high - source_low
target_height = RECIPE["character"]["bodyHeightM"]
scale = target_height / source_height
if abs(scale - 1.0) > 1e-5:
    basemesh.scale = (scale, scale, scale)
    bpy.ops.object.select_all(action="DESELECT")
    basemesh.select_set(True)
    bpy.context.view_layer.objects.active = basemesh
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    bpy.context.view_layer.update()
REPORT["heightNormalization"] = {"sourceHeightM": round(source_height, 6), "scale": round(scale, 8), "targetHeightM": target_height}
stage("create_human")

# --- Skin, rig, bodyparts and garments ---------------------------------------
SKIN_MHMAT = INPUT["assets"]["skin"]
if not os.path.isfile(SKIN_MHMAT):
    fail("skin mhmat missing: " + SKIN_MHMAT)
HumanService.set_character_skin(SKIN_MHMAT, basemesh, skin_type="GAMEENGINE")
stage("skin")

rig = HumanService.add_builtin_rig(basemesh, RECIPE["character"]["rig"]["name"])
if rig is None:
    fail("add_builtin_rig returned None")
rig.name = PREFIX
rig.data.name = PREFIX + ".rig"
REPORT["rig"] = {
    "name": rig.name,
    "bones": [bone.name for bone in rig.data.bones],
    "jointCount": len(rig.data.bones),
}
if len(rig.data.bones) != RECIPE["character"]["rig"]["expectedJoints"]:
    fail("rig joint count mismatch: " + str(len(rig.data.bones)))
stage("rig")

ASSETS = {}
for item in RECIPE["assets"]["items"]:
    absolute = INPUT["assets"][item["slot"]]
    if not os.path.isfile(absolute):
        fail("asset missing: " + absolute)
    obj = HumanService.add_mhclo_asset(
        absolute,
        basemesh,
        asset_type=item["assetType"],
        subdiv_levels=int(item["subdivLevels"]),
        material_type="GAMEENGINE",
        set_up_rigging=True,
        interpolate_weights=True,
        import_subrig=True,
        import_weights=True,
    )
    if obj is None:
        fail("add_mhclo_asset returned None for " + absolute)
    ASSETS[item["slot"]] = obj
    print("T23_ASSET", item["slot"], obj.name, len(obj.data.vertices), flush=True)
REPORT["assets"] = {
    slot: {"object": obj.name, "vertices": len(obj.data.vertices), "polygons": len(obj.data.polygons)}
    for slot, obj in ASSETS.items()
}
stage("assets")

# --- T54 nail retouch (geometry-derived mask) --------------------------------
# Runs after the body and its weights exist but BEFORE the materials load the maps,
# because the retouch rewrites the skin diffuse file in place. A variant that does not
# declare the block is untouched (the published knight keeps its T26 skin bytes).
NAIL_RETOUCH = (RECIPE.get("textureRetouch") or {}).get("nails") or {}
if NAIL_RETOUCH.get("enabled", False):
    apply_nail_retouch(NAIL_RETOUCH)
    stage("nail_retouch")
else:
    REPORT["textureRetouch"] = None

# Build custom PBR materials only after MPFB has finished creating/deleting its
# own materials. The earlier attempt before create_human was purged by MPFB.
MATERIALS = {key: create_pbr_material(key) for key in RECIPE["materials"]}
MATERIALS_BY_NAME = {material.name: material for material in MATERIALS.values()}
stage("materials")


# --- Optional pleated skirt --------------------------------------------------
# Only a variant whose recipe declares a generated skirt builds one; the ranger
# and warden simply have no `garments.skirt` entry. Ring heights are authored for a
# 1.7 m body and scaled by HEIGHT_SCALE so a different height keeps the same
# silhouette relative to the hip.
SKIRT = (RECIPE.get("garments") or {}).get("skirt")
skirt = None


def body_radii(z_low, z_high):
    """Measure the torso envelope without arms contaminating the hip radius."""
    points = [
        vertex.co
        for vertex in basemesh.data.vertices
        if z_low <= vertex.co.z <= z_high and abs(vertex.co.x) < 0.35 and -0.35 < vertex.co.y < 0.35
    ]
    if not points:
        fail(f"no body vertices in skirt measurement band {z_low}-{z_high}")
    radius_x = max(abs(point.x) for point in points)
    # Use the larger front/back half-extent so the skirt clears the buttocks;
    # a symmetric half-range under-sized the back and let the body poke through.
    center_y = (max(point.y for point in points) + min(point.y for point in points)) / 2.0
    radius_y = max(max(point.y for point in points) - center_y, center_y - min(point.y for point in points))
    return radius_x, radius_y, center_y


if SKIRT is not None:
    waist_z = float(SKIRT["waistZ"]) * HEIGHT_SCALE
    hip_z = float(SKIRT["hipZ"]) * HEIGHT_SCALE
    hem_z = float(SKIRT["hemZ"]) * HEIGHT_SCALE
    waistband_top_z = float(SKIRT["waistbandTopZ"]) * HEIGHT_SCALE
    waist_rx, waist_ry, waist_cy = body_radii(waist_z - 0.02, waist_z + 0.02)
    hip_rx, hip_ry, hip_cy = body_radii(hip_z - 0.02, hip_z + 0.02)
    hem_rx = max(float(SKIRT["hemMinRadiusX"]), hip_rx * float(SKIRT["hemHipScale"]))
    hem_ry = max(float(SKIRT["hemMinRadiusY"]), hip_ry * float(SKIRT["hemHipScale"]))
    waist_clearance = float(SKIRT["waistClearanceM"])
    hip_clearance = float(SKIRT["hipClearanceM"])
    pleats = int(SKIRT["pleats"])
    segments_per_pleat = int(SKIRT["segmentsPerPleat"])
    segments = pleats * segments_per_pleat
    ring_levels = [
        waistband_top_z,
        waist_z,
        waist_z - 0.055 * HEIGHT_SCALE,
        hip_z,
        0.84 * HEIGHT_SCALE,
        0.72 * HEIGHT_SCALE,
        0.58 * HEIGHT_SCALE,
        0.47 * HEIGHT_SCALE,
        hem_z,
    ]

    def center_for_z(z):
        if z >= waist_z:
            return waist_cy
        if z >= hip_z:
            t = (waist_z - z) / (waist_z - hip_z)
            return waist_cy * (1 - t) + hip_cy * t
        return hip_cy

    def radius_for_z(z):
        if z >= waist_z:
            return waist_rx + waist_clearance * 0.85, waist_ry + waist_clearance * 0.85
        if z >= hip_z:
            t = (waist_z - z) / (waist_z - hip_z)
            return (
                (waist_rx + waist_clearance) * (1 - t) + (hip_rx + hip_clearance) * t,
                (waist_ry + waist_clearance) * (1 - t) + (hip_ry + hip_clearance) * t,
            )
        t = (hip_z - z) / (hip_z - hem_z)
        return (
            (hip_rx + hip_clearance) * (1 - t) + hem_rx * t,
            (hip_ry + hip_clearance) * (1 - t) + hem_ry * t,
        )

    skirt_vertices = []
    skirt_faces = []
    skirt_uvs = []
    uv_tile = float(SKIRT["uvTileM"])
    for ring_index, z in enumerate(ring_levels):
        rx, ry = radius_for_z(z)
        t = max(0.0, min(1.0, (waist_z - z) / (waist_z - hem_z)))
        amplitude = float(SKIRT["pleatAmplitudeM"]) * (t ** 1.25)
        center_y = center_for_z(z)
        for segment in range(segments):
            pleat_index = segment // segments_per_pleat
            sample = segment % segments_per_pleat
            angle = -math.pi / 2.0 + (pleat_index + sample / segments_per_pleat) * (2.0 * math.pi / pleats)
            # Four samples per pleat: outer, inner, inner, outer. The repeated inner
            # samples make a flat fold panel instead of a soft sinusoid.
            outward = 1.0 if sample in (0, 3) else -1.0
            radial = amplitude * outward
            x = (rx + radial) * math.cos(angle)
            y = center_y + (ry + radial) * math.sin(angle)
            skirt_vertices.append((x, y, z))
            circumference = 2.0 * math.pi * ((rx + ry) / 2.0)
            skirt_uvs.append(((angle + math.pi) / (2.0 * math.pi) * circumference / uv_tile, (waistband_top_z - z) / uv_tile))
    for ring_index in range(len(ring_levels) - 1):
        for segment in range(segments):
            next_segment = (segment + 1) % segments
            a = ring_index * segments + segment
            b = ring_index * segments + next_segment
            c = (ring_index + 1) * segments + next_segment
            d = (ring_index + 1) * segments + segment
            skirt_faces.append((a, b, c, d))

    skirt_mesh = bpy.data.meshes.new(node("Skirt") + ".mesh")
    skirt_mesh.from_pydata(skirt_vertices, [], skirt_faces)
    skirt_mesh.update()
    skirt_uv_layer = skirt_mesh.uv_layers.new(name="UVMap")
    for loop in skirt_mesh.loops:
        skirt_uv_layer.data[loop.index].uv = skirt_uvs[loop.vertex_index]
    skirt = bpy.data.objects.new(node("Skirt"), skirt_mesh)
    bpy.context.collection.objects.link(skirt)
    bpy.ops.object.select_all(action="DESELECT")
    skirt.select_set(True)
    bpy.context.view_layer.objects.active = skirt
    solidify = skirt.modifiers.new("Solidify", "SOLIDIFY")
    solidify.thickness = float(SKIRT["thicknessM"])
    solidify.offset = 0.0
    solidify.use_rim = True
    bpy.ops.object.modifier_apply(modifier=solidify.name)
    bpy.ops.object.shade_smooth()

    # Recalculate outward normals after from_pydata.
    bm = bmesh.new()
    bm.from_mesh(skirt.data)
    bmesh.ops.recalc_face_normals(bm, faces=list(bm.faces))
    bm.to_mesh(skirt.data)
    bm.free()
    skirt.data.update()


def bone_weight_map(body):
    names = {bone.name for bone in rig.data.bones}
    mapping = []
    for vertex in body.data.vertices:
        weights = {}
        for group in vertex.groups:
            name = body.vertex_groups[group.group].name
            if name in names and group.weight > 0.0001:
                weights[name] = float(group.weight)
        mapping.append(weights)
    return mapping


def make_body_tree(body):
    tree = KDTree(len(body.data.vertices))
    for index, vertex in enumerate(body.data.vertices):
        tree.insert(vertex.co, index)
    tree.balance()
    return tree


def nearest_body_weights(co, mapping, tree, count=4):
    found = tree.find_n(co, count)
    accumulated = {}
    total = 0.0
    for _, index, distance in found:
        weight = 1.0 / ((distance + 0.012) ** 2)
        total += weight
        for bone, value in mapping[index].items():
            accumulated[bone] = accumulated.get(bone, 0.0) + value * weight
    if total <= 0:
        return {"pelvis": 1.0}
    return {bone: value / total for bone, value in accumulated.items() if value / total > 0.0005}


if skirt is not None:
    BODY_WEIGHT_MAP = bone_weight_map(basemesh)
    BODY_TREE = make_body_tree(basemesh)
    for vertex in skirt.data.vertices:
        weights = nearest_body_weights(vertex.co, BODY_WEIGHT_MAP, BODY_TREE)
        # The waistband is anchored to the pelvis/spine so it cannot slide down when
        # the thighs move; the lower skirt follows the nearest leg weights.
        z = vertex.co.z
        if z >= waist_z - 0.005:
            weights = {"pelvis": 0.78, "spine_01": 0.22}
        elif z >= hip_z:
            blend = (z - hip_z) / (waist_z - hip_z)
            weights = {
                "pelvis": 0.78 * blend + weights.get("pelvis", 0.0) * (1 - blend),
                "spine_01": 0.22 * blend,
                **{bone_name: value * (1 - blend) for bone_name, value in weights.items() if bone_name not in ("pelvis", "spine_01")},
            }
        total = sum(weights.values())
        if total <= 0:
            weights = {"pelvis": 1.0}
            total = 1.0
        for bone_name, value in weights.items():
            group = skirt.vertex_groups.get(bone_name) or skirt.vertex_groups.new(name=bone_name)
            group.add([vertex.index], value / total, "REPLACE")
    skirt.parent = rig
    skirt.matrix_parent_inverse = rig.matrix_world.inverted()
    skirt_modifier = skirt.modifiers.new("Armature", "ARMATURE")
    skirt_modifier.object = rig
    skirt_modifier.use_vertex_groups = True
    skirt.data.materials.append(MATERIALS[SKIRT["material"]])
    stage("skirt")
    REPORT["skirt"] = {
        "pleats": pleats,
        "vertices": len(skirt.data.vertices),
        "polygons": len(skirt.data.polygons),
        "waistRx": round(waist_rx, 4),
        "waistRy": round(waist_ry, 4),
        "hipRx": round(hip_rx, 4),
        "hipRy": round(hip_ry, 4),
        "hemRx": round(hem_rx, 4),
        "hemRy": round(hem_ry, 4),
        "bounds": {
            "min": [round(min(vertex.co[index] for vertex in skirt.data.vertices), 4) for index in range(3)],
            "max": [round(max(vertex.co[index] for vertex in skirt.data.vertices), 4) for index in range(3)],
        },
    }
else:
    REPORT["skirt"] = {"enabled": False}


# --- Optional cautious custom fringe ----------------------------------------
FRINGE = RECIPE["hair"].get("fringe") or {}
fringe = None
if FRINGE.get("enabled", False):
    card_count = int(FRINGE["cards"])
    top_z = float(FRINGE["topZ"]) * HEIGHT_SCALE
    bottom_z = float(FRINGE["bottomZ"]) * HEIGHT_SCALE
    top_width = float(FRINGE["topWidthM"])
    bottom_width = float(FRINGE["bottomWidthM"])
    surface_offset = float(FRINGE["surfaceOffsetM"])
    # Use a KD-tree of the body to find the forehead front surface. This avoids
    # depending on modifier evaluation and works before the head/body split.
    head_tree = KDTree(len(basemesh.data.vertices))
    for index, vertex in enumerate(basemesh.data.vertices):
        head_tree.insert(vertex.co, index)
    head_tree.balance()
    fringe_vertices = []
    fringe_faces = []
    for card_index in range(card_count):
        x_center = -0.088 + (card_index / max(card_count - 1, 1)) * 0.176
        for sample in range(5):
            t = sample / 4.0
            z = top_z + (bottom_z - top_z) * t
            x = x_center + 0.004 * math.sin(t * math.pi) * (1 if card_index % 2 == 0 else -1)
            _, nearest, _ = head_tree.find((x, -0.1, z))
            surface_y = basemesh.data.vertices[nearest].co.y
            y = surface_y - surface_offset - 0.004 * t
            width = top_width * (1 - t) + bottom_width * t
            fringe_vertices.append((x - width / 2.0, y, z))
            fringe_vertices.append((x + width / 2.0, y, z))
        base_index = len(fringe_vertices) - 10
        for sample in range(4):
            a = base_index + sample * 2
            b = a + 1
            c = a + 3
            d = a + 2
            fringe_faces.append((a, b, c, d))
    # UVs are derived from vertex order after all cards are built: v=1 at the
    # hairline, v=0 at the tapered tip, matching the generated strand texture.
    fringe_uvs = []
    for vertex_index in range(len(fringe_vertices)):
        card_vertex = vertex_index % 10
        sample = card_vertex // 2
        side = card_vertex % 2
        fringe_uvs.append((float(side), 1.0 - sample / 4.0))
    fringe_mesh = bpy.data.meshes.new(node("Fringe") + ".mesh")
    fringe_mesh.from_pydata(fringe_vertices, [], fringe_faces)
    fringe_mesh.update()
    fringe_uv_layer = fringe_mesh.uv_layers.new(name="UVMap")
    for loop in fringe_mesh.loops:
        fringe_uv_layer.data[loop.index].uv = fringe_uvs[loop.vertex_index]
    fringe = bpy.data.objects.new(node("Fringe"), fringe_mesh)
    bpy.context.collection.objects.link(fringe)
    bpy.ops.object.select_all(action="DESELECT")
    fringe.select_set(True)
    bpy.context.view_layer.objects.active = fringe
    bpy.ops.object.shade_smooth()
    fringe_group = fringe.vertex_groups.new(name="head")
    fringe_group.add(list(range(len(fringe.data.vertices))), 1.0, "REPLACE")
    fringe.parent = rig
    fringe.matrix_parent_inverse = rig.matrix_world.inverted()
    fringe_modifier = fringe.modifiers.new("Armature", "ARMATURE")
    fringe_modifier.object = rig
    fringe_modifier.use_vertex_groups = True
    fringe.data.materials.append(MATERIALS[FRINGE["material"]])
    REPORT["fringe"] = {
        "cards": card_count,
        "vertices": len(fringe.data.vertices),
        "polygons": len(fringe.data.polygons),
        "bounds": {
            "min": [round(min(vertex.co[index] for vertex in fringe.data.vertices), 4) for index in range(3)],
            "max": [round(max(vertex.co[index] for vertex in fringe.data.vertices), 4) for index in range(3)],
        },
    }
else:
    REPORT["fringe"] = {"enabled": False}
stage("fringe")

# --- Save raw source ---------------------------------------------------------
# Pack every image so reopening the source .blend cannot depend on the cache.
bpy.ops.file.pack_all()
bpy.ops.wm.save_as_mainfile(filepath=SOURCE_BLEND)
REPORT["sourceBlend"] = {"path": SOURCE_BLEND, "bytes": os.path.getsize(SOURCE_BLEND)}
stage("save_source")

# The source scene keeps its authoring names, but the in-memory source objects
# must move aside so the export copy can use the stable prefix_* names. Without
# this Blender silently renames the copy to Prefix.001 and the real custom
# fringe/skirt become Prefix_Fringe.001.
rig.name = f"{PREFIX}_Source"
rig.data.name = f"{PREFIX}_Source.rig"
if fringe is not None:
    fringe.name = f"{PREFIX}_Source_Fringe"
    fringe.data.name = f"{PREFIX}_Source_Fringe.mesh"
if skirt is not None:
    skirt.name = f"{PREFIX}_Source_Skirt"
    skirt.data.name = f"{PREFIX}_Source_Skirt.mesh"


# --- Export copy -------------------------------------------------------------
copy_root = ExportService.create_character_copy(rig, name_suffix="_export_copy")
copy_rig = copy_root if copy_root.type == "ARMATURE" else None
if copy_rig is None:
    fail("create_character_copy did not return an armature")
copy_basemesh = next(
    (child for child in copy_root.children if child.type == "MESH" and "body" in child.name.lower() and "fringe" not in child.name.lower()),
    None,
)
if copy_basemesh is None:
    fail("could not find body mesh inside export copy")
stage("export_copy")

body_vertices_before = len(copy_basemesh.data.vertices)
ExportService.bake_modifiers_remove_helpers(
    copy_basemesh,
    bake_masks=True,
    bake_subdiv=True,
    remove_helpers=True,
    also_proxy=True,
)
REPORT["helperRemoval"] = {"before": body_vertices_before, "after": len(copy_basemesh.data.vertices)}
stage("bake_body")

copy_objects = [copy_root] + ObjectService.get_list_of_children(copy_root)
# T44 cost control: a variant may cap the subdivision level that gets baked into the
# export. MPFB sets different render levels per asset (the ranger's casual suit baked
# at level 2 and cost 270k of the 280k body triangles), so a real-time budget needs a
# data knob instead of a global code change. A variant without the key keeps MPFB's
# levels exactly, which is what preserves the published T26 knight bytes.
SUBDIV_CAP = RECIPE["export"].get("maxSubdivLevels")
for obj in copy_objects:
    if obj.type != "MESH":
        continue
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    for modifier in list(obj.modifiers):
        if modifier.type == "SUBSURF":
            modifier.levels = modifier.render_levels
            if SUBDIV_CAP is not None and modifier.levels > int(SUBDIV_CAP):
                REPORT.setdefault("subdivCap", {})[obj.name] = {"from": int(modifier.levels), "to": int(SUBDIV_CAP)}
                modifier.levels = int(SUBDIV_CAP)
            if modifier.levels > 0:
                try:
                    bpy.ops.object.modifier_apply(modifier=modifier.name)
                except Exception as error:  # noqa: BLE001
                    warning(f"subdiv apply {obj.name}/{modifier.name}: {error}")
            else:
                obj.modifiers.remove(modifier)
        elif modifier.type == "MASK":
            try:
                bpy.ops.object.modifier_apply(modifier=modifier.name)
            except Exception as error:  # noqa: BLE001
                warning(f"mask apply {obj.name}/{modifier.name}: {error}")
stage("bake_children")

if copy_basemesh.data.shape_keys is not None:
    TargetService.bake_targets(copy_basemesh)
stage("bake_shapekeys")

# --- Height correction (T34) -------------------------------------------------
# MPFB applies macro *targets* as shape keys, so the body measured before the rig is
# the unshaped base: `bake_targets` below is what finally applies the macro height.
# The normalization above therefore cannot hit `bodyHeightM` exactly (the T26 knight
# landed 0.15% high, which is why its published bytes exist at 1.7025 m). Instead of
# re-normalizing the T26 path, this stage measures the *baked* body and applies one
# uniform scale to the whole export copy only when the error exceeds 0.5%: the knight
# is untouched, and every new variant ships at its declared height.
# `COPY_BY_NAME` is only built after the rename stage, so this stage works from the
# copy's own mesh children.
copy_meshes_for_height = [obj for obj in copy_objects if obj.type == "MESH"]
baked_heights = [(obj.matrix_world @ vertex.co).z for obj in copy_meshes_for_height for vertex in obj.data.vertices]
baked_low = min(baked_heights)
baked_head_top = max((copy_basemesh.matrix_world @ vertex.co).z for vertex in copy_basemesh.data.vertices)
baked_height = baked_head_top - baked_low
height_factor = target_height / baked_height if baked_height > 0.5 else 1.0
REPORT["bakedHeight"] = {
    "bodyLowM": round(baked_low, 6),
    "headTopM": round(baked_head_top, 6),
    "heightM": round(baked_height, 6),
    "targetM": target_height,
    "factor": round(height_factor, 8),
    "applied": abs(height_factor - 1.0) > 0.005,
}
if abs(height_factor - 1.0) > 0.005:
    bpy.ops.object.select_all(action="DESELECT")
    copy_rig.select_set(True)
    bpy.context.view_layer.objects.active = copy_rig
    bpy.ops.object.mode_set(mode="EDIT")
    for bone in copy_rig.data.edit_bones:
        bone.head = bone.head * height_factor
        bone.tail = bone.tail * height_factor
    bpy.ops.object.mode_set(mode="OBJECT")
    for obj in copy_meshes_for_height:
        for vertex in obj.data.vertices:
            vertex.co = vertex.co * height_factor
        obj.data.update()
    bpy.context.view_layer.update()
stage("height_correction")

# Stable names. The fragment map is derived from the recipe: MPFB names a child
# object after the MHCLO basename, which is exactly the item's `relativePath`
# stem, so adding a garment is a recipe edit rather than a Python edit.
MESH_NAME_MAP = []
for item in RECIPE["assets"]["items"]:
    fragment = os.path.splitext(os.path.basename(item["relativePath"]))[0]
    MESH_NAME_MAP.append((fragment, item["nodeName"]))
if skirt is not None:
    MESH_NAME_MAP.append((f"{PREFIX}_Source_Skirt", node("Skirt")))
if fringe is not None:
    MESH_NAME_MAP.append((f"{PREFIX}_Source_Fringe", node("Fringe")))
# The body fragment is last: it is the only match for the copy's own body mesh.
MESH_NAME_MAP.append(("body", node("BodyFull")))
copy_root.name = PREFIX
copy_root.data.name = PREFIX + ".rig"
unmapped = []
for child in copy_objects:
    if child is copy_root or child.type != "MESH":
        continue
    matched = False
    lower_name = child.name.lower()
    for fragment, stable_name in MESH_NAME_MAP:
        if fragment.lower() in lower_name:
            child.name = stable_name
            child.data.name = stable_name + ".mesh"
            matched = True
            break
    if not matched:
        unmapped.append(child.name)
if unmapped:
    fail("unmapped export mesh names: " + json.dumps(unmapped))
stage("rename")

# Material assignment on the export copies. Every object gets one and only one
# material so each GLB mesh has a single primitive and a predictable material.
COPY_BY_NAME = {obj.name: obj for obj in copy_objects if obj.type == "MESH"}
for node_name, material_key in RECIPE["nodeMaterials"].items():
    # Head and Body are split after this pass; they get the skin material on the
    # split copies below.
    if node_name in (node("Head"), node("Body")):
        continue
    obj = COPY_BY_NAME.get(node_name)
    if obj is None:
        fail("nodeMaterials references missing export object: " + node_name)
    obj.data.materials.clear()
    obj.data.materials.append(MATERIALS_BY_NAME[material_key])

# Teeth are mostly hidden. Decimate on the copy only; the source .blend keeps
# the original teeth for future facial work.
teeth = COPY_BY_NAME.get(node("Teeth"))
if teeth is not None and RECIPE["teeth"]["mode"] == "decimated":
    ratio = float(RECIPE["teeth"]["decimateRatio"])
    bpy.ops.object.select_all(action="DESELECT")
    teeth.select_set(True)
    bpy.context.view_layer.objects.active = teeth
    decimate = teeth.modifiers.new("TeethDecimate", "DECIMATE")
    decimate.ratio = ratio
    bpy.ops.object.modifier_apply(modifier=decimate.name)
    REPORT["teeth"] = {"ratio": ratio, "vertices": len(teeth.data.vertices), "polygons": len(teeth.data.polygons)}
stage("teeth")

# --- Export-only garment decimation (T44) ------------------------------------
# A real-time budget cannot be met by subdivision alone: the ranger's pirate-boot
# asset is authored at ~32k quads and bakes to 254k triangles, and the warden's boots
# cost 123k. Blender's collapse decimator preserves the silhouette at these ratios and
# keeps the interpolated vertex groups; `limit_vertex_influences` renormalizes them
# afterwards. The published knight declares no decimation, so its bytes stay untouched.
def export_triangles(obj):
    # `triangle_count` is defined further down for the split/bounds stages; this stage
    # runs before it, so the count is inlined rather than reordering the whole script.
    return sum(len(polygon.vertices) - 2 for polygon in obj.data.polygons)


for rule in RECIPE["export"].get("decimate") or []:
    node_name = str(rule["nodeName"])
    target_obj = COPY_BY_NAME.get(node_name)
    if target_obj is None:
        fail("decimate references missing export object: " + node_name)
    ratio = float(rule["ratio"])
    if ratio <= 0.0 or ratio > 1.0:
        fail(f"decimate ratio for {node_name} is outside (0,1]: {ratio}")
    before = export_triangles(target_obj)
    bpy.ops.object.select_all(action="DESELECT")
    target_obj.select_set(True)
    bpy.context.view_layer.objects.active = target_obj
    modifier = target_obj.modifiers.new("ExportDecimate", "DECIMATE")
    modifier.ratio = ratio
    modifier.use_collapse_triangulate = True
    bpy.ops.object.modifier_apply(modifier=modifier.name)
    after = export_triangles(target_obj)
    REPORT.setdefault("decimation", {})[node_name] = {
        "ratio": ratio,
        "trianglesBefore": before,
        "trianglesAfter": after,
        "verticesAfter": len(target_obj.data.vertices),
    }
stage("decimate")


def push_outside_surface(garment, target, margin, label, min_z=None, max_depth=None):
    """Push garment vertices that are inside/too close to a target surface.

    MPFB's fit is tight enough that a bust and buttocks can poke through the
    stock sweater/skirt. BVH nearest-surface projection is a deterministic,
    geometry-only correction; it leaves already-clear vertices untouched. The same
    helper is reused with another *garment* as the target (boots over trousers), which
    is what stops the olive/navy cloth poking through the boot shafts.

    T44 guard: `max_depth` skips a vertex whose signed distance is far inside the
    target. Those vertices are not tight-fit poke-through; they belong to an inner
    shell or a detached collar piece, and projecting them onto the nearest body face
    tears the garment into 8 cm / 41 cm flaps (the warden's suit push measured
    -0.4128 m). Tight-fit corrections are millimetre-scale, so a variant opts into a
    depth cap and the knight's published bytes stay untouched.

    T50 taper: a hard depth cutoff leaves a *cliff* between the projected vertices and
    the skipped ones (the warden's suit has 3,146 projected vertices bordering 5,908
    skipped ones, which rendered as a serrated fold across the upper back). The push is
    now full-strength only for genuine tight-fit depth (0..margin inside), then falls
    linearly to zero at `max_depth`, so neighbouring vertices receive nearly identical
    corrections. A deep vertex that is only partly corrected stays inside the body,
    which is invisible, whereas projecting it onto the surface was what produced the
    visible fold.
    """
    bvh = BVHTree.FromPolygons(
        [vertex.co for vertex in target.data.vertices],
        [tuple(polygon.vertices) for polygon in target.data.polygons],
        all_triangles=False,
    )
    moved = 0
    tapered = 0
    skipped_deep = 0
    worst = 0.0
    taper_start = abs(float(margin))
    depth_cap = None if max_depth is None else abs(float(max_depth))
    for vertex in garment.data.vertices:
        # Leave the tucked blouse hem alone; it must stay under the skirt rather
        # than being pushed outside the waistband by the fit correction.
        if min_z is not None and vertex.co.z < min_z:
            continue
        location, normal, _, _ = bvh.find_nearest(vertex.co)
        if location is None:
            continue
        signed = (vertex.co - location).dot(normal)
        if signed < margin:
            factor = 1.0
            if depth_cap is not None and signed < -taper_start:
                inside_depth = -signed
                if inside_depth >= depth_cap:
                    skipped_deep += 1
                    continue
                # Linear falloff from 1.0 at `taper_start` to 0.0 at `depth_cap`.
                factor = (depth_cap - inside_depth) / max(depth_cap - taper_start, 1e-9)
                if factor < 1.0:
                    tapered += 1
            destination = location + normal * margin
            if factor >= 1.0:
                vertex.co = destination
            else:
                vertex.co = vertex.co.lerp(destination, factor)
            moved += 1
            worst = min(worst, signed)
    garment.data.update()
    REPORT.setdefault("garmentPush", {})[label] = {
        "moved": moved,
        "taperedVertices": tapered,
        "minSignedDistanceM": round(worst, 6),
        "skippedDeepVertices": skipped_deep,
        "maxDepthM": depth_cap,
        "taperStartM": taper_start if depth_cap is not None else None,
    }
    return moved


def limit_vertex_influences(obj, maximum=4):
    """Keep the highest-weight deform influences and renormalize.

    MPFB can interpolate more than four groups per vertex. The glTF exporter
    truncates silently; doing it here makes the source and the shipped bytes agree
    and keeps the skinning proof meaningful.
    """
    bone_names = {bone.name for bone in copy_rig.data.bones}
    limited = 0
    for vertex in obj.data.vertices:
        entries = []
        for group in vertex.groups:
            group_name = obj.vertex_groups[group.group].name
            if group_name in bone_names and group.weight > 0.00001:
                entries.append((float(group.weight), group_name))
        if len(entries) <= maximum:
            continue
        entries.sort(reverse=True)
        keep = entries[:maximum]
        for _, group_name in entries[maximum:]:
            group = obj.vertex_groups.get(group_name)
            if group is not None:
                group.remove([vertex.index])
        total = sum(weight for weight, _ in keep) or 1.0
        for weight, group_name in keep:
            group = obj.vertex_groups.get(group_name) or obj.vertex_groups.new(name=group_name)
            group.add([vertex.index], weight / total, "REPLACE")
        limited += 1
    return limited


# Correct garment fit before weights/export. The body_full mesh is the same baked
# surface used by the split, so the clearances are consistent. Margins come from
# the variant's garment entries; a variant without a garment simply has no entry.
body_full = COPY_BY_NAME[node("BodyFull")]
for key, garment in (RECIPE.get("garments") or {}).items():
    node_name = garment.get("nodeName")
    margin = garment.get("pushMarginM")
    if node_name is None or margin is None:
        continue
    obj = COPY_BY_NAME.get(str(node_name))
    if obj is None:
        fail("garment push references missing export object: " + str(node_name))
    min_z_ratio = garment.get("pushMinZRatio")
    max_depth = garment.get("pushMaxDepthM")
    push_outside_surface(
        obj,
        body_full,
        float(margin),
        key,
        min_z=(float(min_z_ratio) * target_height) if min_z_ratio is not None else None,
        max_depth=None if max_depth is None else float(max_depth),
    )
# Cross-garment push: a boot shaft must cover the trouser leg that is inside it, so the
# boot is pushed outside the other garment by its own margin. Runs after the body pass
# so both surfaces are already outside the skin.
for key, garment in (RECIPE.get("garments") or {}).items():
    outside = garment.get("pushOutsideOf")
    margin = garment.get("pushOutsideMarginM")
    if outside is None or margin is None:
        continue
    obj = COPY_BY_NAME.get(str(garment.get("nodeName")))
    target = COPY_BY_NAME.get(str(outside))
    if obj is None or target is None:
        fail(f"cross-garment push references missing objects: {garment.get('nodeName')} / {outside}")
    cross_depth = garment.get("pushMaxDepthM")
    push_outside_surface(
        obj,
        target,
        float(margin),
        f"{key}-over-{outside}",
        max_depth=None if cross_depth is None else float(cross_depth),
    )
stage("garment_fit")

REPORT["influenceLimits"] = {}
for obj in COPY_BY_NAME.values():
    REPORT["influenceLimits"][obj.name] = limit_vertex_influences(obj, 4)
stage("limit_influences")

# --- Ground the export copy --------------------------------------------------
# Boot soles can extend a few millimetres below the body. Shift the armature
# rest bones and every mesh vertex by the same delta so the root stays identity
# and the skin bind remains consistent.
def shift_character_z(delta):
    bpy.ops.object.select_all(action="DESELECT")
    copy_rig.select_set(True)
    bpy.context.view_layer.objects.active = copy_rig
    bpy.ops.object.mode_set(mode="EDIT")
    for bone in copy_rig.data.edit_bones:
        bone.head.z += delta
        bone.tail.z += delta
    bpy.ops.object.mode_set(mode="OBJECT")
    for obj in COPY_BY_NAME.values():
        if abs(obj.matrix_world.to_scale().z - 1.0) > 1e-5:
            fail("mesh object has non-unit scale; cannot shift ground safely: " + obj.name)
        for vertex in obj.data.vertices:
            vertex.co.z += delta
    bpy.context.view_layer.update()


min_z = min(min(vertex.co.z for vertex in obj.data.vertices) for obj in COPY_BY_NAME.values())
ground_shift = -min_z if abs(min_z) > 1e-4 else 0.0
if ground_shift != 0.0:
    shift_character_z(ground_shift)
REPORT["groundShiftM"] = round(ground_shift, 6)
stage("ground")

# --- Split the body at the neck ---------------------------------------------
# The cut plane moves with the ground shift so it stays at the same anatomical
# height even if the boot soles pushed the whole character up a few millimetres.
CUT_Z = float(RECIPE["split"]["neckCutZ"]) + ground_shift


def split_body(source, cut_z):
    # Bisect exactly once, then partition the resulting faces. Bisecting twice
    # (once per side) produced 160 vs 158 cut vertices and slightly different
    # seam coordinates because bisect interpolates in traversal order. A single
    # cut mesh guarantees that head and body share an identical neck ring.
    cut_obj = source.copy()
    cut_obj.data = source.data.copy()
    cut_obj.name = f"{PREFIX}_CutBody"
    cut_obj.data.name = f"{PREFIX}_CutBody.mesh"
    bpy.context.collection.objects.link(cut_obj)
    cut_obj.parent = source.parent
    cut_obj.matrix_parent_inverse = source.matrix_parent_inverse.copy()
    bm = bmesh.new()
    bm.from_mesh(cut_obj.data)
    bmesh.ops.bisect_plane(
        bm,
        geom=list(bm.verts) + list(bm.edges) + list(bm.faces),
        dist=1e-6,
        plane_co=(0.0, 0.0, cut_z),
        plane_no=(0.0, 0.0, 1.0),
        clear_inner=False,
        clear_outer=False,
    )
    bm.to_mesh(cut_obj.data)
    bm.free()
    cut_obj.data.update()

    def partition(name, keep_upper):
        obj = cut_obj.copy()
        obj.data = cut_obj.data.copy()
        obj.name = name
        obj.data.name = name + ".mesh"
        bpy.context.collection.objects.link(obj)
        obj.parent = source.parent
        obj.matrix_parent_inverse = source.matrix_parent_inverse.copy()
        for modifier in obj.modifiers:
            if modifier.type == "ARMATURE":
                modifier.object = copy_rig
        bm = bmesh.new()
        bm.from_mesh(obj.data)
        remove = [face for face in bm.faces if (face.calc_center_median().z < cut_z - 1e-6) == keep_upper]
        bmesh.ops.delete(bm, geom=remove, context="FACES")
        loose = [vertex for vertex in bm.verts if not vertex.link_faces]
        if loose:
            bmesh.ops.delete(bm, geom=loose, context="VERTS")
        bm.to_mesh(obj.data)
        bm.free()
        obj.data.update()
        return obj

    head_part = partition(node("Head"), True)
    body_part = partition(node("Body"), False)
    bpy.data.objects.remove(cut_obj, do_unlink=True)
    return head_part, body_part


head_obj, body_obj = split_body(body_full, CUT_Z)


def triangulate_object(obj):
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bmesh.ops.triangulate(bm, faces=list(bm.faces))
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()


# Bisect leaves n-gons around the neck ring. The glTF exporter refuses to
# calculate tangent space for n-gons, so triangulate the two split meshes before
# export. This also makes head+body triangle totals comparable to the debug base.
triangulate_object(head_obj)
triangulate_object(body_obj)
COPY_BY_NAME[node("Head")] = head_obj
COPY_BY_NAME[node("Body")] = body_obj
del COPY_BY_NAME[node("BodyFull")]
# The unsplit body stays in the saved export copy for diagnostics but must never
# leak into a component selection.
body_full.hide_render = True
body_full.hide_set(True)
for obj in (head_obj, body_obj):
    obj.data.materials.clear()
    obj.data.materials.append(MATERIALS_BY_NAME[RECIPE["nodeMaterials"][node("Head")]])
    obj.data.update()


def triangle_count(obj):
    return sum(len(poly.vertices) - 2 for poly in obj.data.polygons)


def cut_ring(obj):
    """Collect the open boundary loop at the neck cut.

    Comparing every near-plane vertex also picks up original body vertices that
    happen to sit within 1e-4 of the plane but are used by only one side. The
    actual open boundary edges are the shared seam we care about.
    """
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    coords = set()
    for edge in bm.edges:
        if len(edge.link_faces) == 1:
            a, b = edge.verts
            if abs(a.co.z - CUT_Z) < 1e-4 and abs(b.co.z - CUT_Z) < 1e-4:
                coords.add((round(a.co.x, 6), round(a.co.y, 6), round(a.co.z, 6)))
                coords.add((round(b.co.x, 6), round(b.co.y, 6), round(b.co.z, 6)))
    bm.free()
    return sorted(coords)


head_ring = cut_ring(head_obj)
body_ring = cut_ring(body_obj)
REPORT["split"] = {
    "cutZ": CUT_Z,
    "unsplitTriangles": triangle_count(body_full),
    "headTriangles": triangle_count(head_obj),
    "bodyTriangles": triangle_count(body_obj),
    "headVertices": len(head_obj.data.vertices),
    "bodyVertices": len(body_obj.data.vertices),
    "headRingVertices": len(head_ring),
    "bodyRingVertices": len(body_ring),
    "ringMatch": head_ring == body_ring,
}
if head_ring != body_ring:
    fail("head/body neck cut rings do not match")
stage("split")

# --- Held sword prop (T44) ---------------------------------------------------
# The sword is built after grounding + the neck split, because it is placed in the
# final hand bone coordinates. It is a separate mesh, rigidly weighted to one hand
# bone, exported as its own component and included in the offline combined reference.
# It is deliberately NOT part of the armour clearance probes or the garment push: it is
# a rigid prop, not cloth/plate fit.
SWORD_INPUT = INPUT.get("sword") or {}
sword_objects = []
if SWORD_INPUT.get("enabled", False):
    sword_module_path = SWORD_INPUT["module"]
    if not os.path.isfile(sword_module_path):
        fail("sword module missing: " + sword_module_path)
    sword_spec = importlib.util.spec_from_file_location("t44_sword", sword_module_path)
    sword_module = importlib.util.module_from_spec(sword_spec)
    sword_spec.loader.exec_module(sword_module)  # type: ignore[union-attr]
    sword_config = dict(RECIPE.get("sword") or {})
    if not sword_config:
        fail("recipe.sword is required when the sword prop is enabled")
    sword_materials = {}
    for slot, material_key in sword_config["materials"].items():
        material = MATERIALS.get(material_key)
        if material is None:
            fail(f"sword material slot {slot} references unknown material key {material_key}")
        sword_materials[slot] = material
    sword_obj, sword_metrics = sword_module.build_sword(copy_rig, sword_materials, sword_config)
    sword_objects = [sword_obj]
    COPY_BY_NAME[sword_obj.name] = sword_obj
    REPORT["sword"] = sword_metrics
    # Grounding guarantee: a point-down longsword must not pierce the floor at rest.
    min_tip = float((sword_config.get("pose") or {}).get("minTipHeightM", 0.02))
    if sword_metrics["tipZ"] < min_tip:
        fail(f"sword tip {sword_metrics['tipZ']:.4f} m is below the {min_tip:.3f} m floor budget")
    stage("sword")
else:
    REPORT["sword"] = {"enabled": False}

# --- Armour integration (T24) ------------------------------------------------
# T24's canonical API is positional: build_knight_armour(body, armature, materials,
# config). The builder is loaded from a path supplied by build.ts so a variant
# without plate never imports the armour tooling at all.
armour_objects = []
# T44 clearance triage: the 4 mm radial probe counts a plate vertex whenever cloth is
# within 4 mm of it, which is dominated by the plate's own rim (the cloth is tangent
# there by construction). Recording the hit depth AND whether the vertex lies on a
# plate boundary edge is what turns "929/25973" into an actionable statement instead
# of a number. Filled when the armour is built, reused by the animated probe.
ARMOUR_BORDER_VERTICES = {}


def plate_border_vertices(obj):
    """Vertex indices on/near an open boundary edge of one armour mesh.

    Solidified plates have a genuine rim (open edge loop on the pre-solidify surface,
    so the built mesh is closed). Boundary test alone would miss it after solidify, so
    this additionally treats the vertices of the thinnest two rings as rim: the
    solidify offset is authored along the normal, and a rim vertex is one whose
    connected faces span both shells. That is approximated here by the edge-length
    rule: any vertex whose shortest incident edge is below 1.5x the plate thickness.
    """
    import bmesh as _bmesh

    bm = _bmesh.new()
    bm.from_mesh(obj.data)
    border = set()
    thickness = float(ARMOUR.get("config", {}).get("thickness_mm", 1.7)) / 1000.0
    short_edge = thickness * 1.5
    for edge in bm.edges:
        if len(edge.link_faces) == 1:
            border.update(vertex.index for vertex in edge.verts)
        elif edge.calc_length() <= short_edge:
            # A rim between the outer and inner shell is a very short edge; its
            # vertices are the plate border in the solidified mesh.
            border.update(vertex.index for vertex in edge.verts)
    bm.free()
    return border


def occlusion_depth_bucket(depth):
    """Bucket a 4 mm-window occlusion depth for the armour clearance triage.

    Shared by the static fit probe and the animated probe so both histograms use the
    same boundaries. The buckets are exclusive: le0.5mm, (0.5,1]mm, (1,2]mm, (2,4]mm.
    """
    if depth <= 0.0005:
        return "le0.5mm"
    if depth <= 0.001:
        return "le1mm"
    if depth <= 0.002:
        return "le2mm"
    return "le4mm"
ARMOUR_INPUT = INPUT.get("armour", {})
if ARMOUR_INPUT.get("enabled", False):
    module_path = ARMOUR_INPUT["module"]
    if not os.path.isfile(module_path):
        fail("armour module missing: " + module_path)
    spec = importlib.util.spec_from_file_location("t24_armour", module_path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)  # type: ignore[union-attr]
    ARMOUR = RECIPE.get("armour") or {}
    if not ARMOUR:
        fail("recipe.armour is required when armour is enabled")
    ARMOUR_PREFIX = RECIPE["armourNodes"]["prefix"]
    BUILDER_PREFIX = RECIPE["armourNodes"]["builderPrefix"]

    # Fit proxy: the union of the final-scale clothed surfaces listed in the
    # recipe at the post-ground coordinates. T24 samples the outermost surface
    # along each fit ray, so including the garments is what keeps faulds off the
    # skirt and greaves off the boots. Fit-only; deleted before any export.
    proxy_verts = []
    proxy_faces = []
    for node_name in ARMOUR["fitProxy"]:
        source = body_full if node_name == node("BodyFull") else COPY_BY_NAME.get(node_name)
        if source is None:
            fail("armour fit proxy references missing object: " + node_name)
        world = source.matrix_world
        offset = len(proxy_verts)
        proxy_verts.extend(world @ vertex.co for vertex in source.data.vertices)
        proxy_faces.extend(tuple(index + offset for index in polygon.vertices) for polygon in source.data.polygons)
    proxy_mesh = bpy.data.meshes.new(f"{PREFIX}_ArmourFitProxy.mesh")
    proxy_mesh.from_pydata([tuple(point) for point in proxy_verts], [], proxy_faces)
    proxy_mesh.update()
    proxy = bpy.data.objects.new(f"{PREFIX}_ArmourFitProxy", proxy_mesh)
    bpy.context.scene.collection.objects.link(proxy)
    bpy.context.view_layer.update()
    # The clearance probe reuses the same vertices/faces T24 fits against, so a
    # negative signed distance is a direct measurement of plate-into-cloth
    # penetration rather than a visual guess.
    proxy_bvh = BVHTree.FromPolygons([tuple(point) for point in proxy_verts], proxy_faces, all_triangles=False)

    armour_materials = {key: MATERIALS_BY_NAME[name] for key, name in ARMOUR["materials"].items()}
    built = module.build_knight_armour(proxy, copy_rig, armour_materials, ARMOUR["config"])
    if not isinstance(built, list) or not built:
        fail("build_knight_armour did not return a non-empty object list")

    # Deterministic stable names. Bones, materials, parenting and transforms come
    # from T24 and are deliberately not touched here.
    for obj in built:
        if obj.type != "MESH":
            fail("armour builder returned a non-mesh: " + obj.name)
        if not obj.name.startswith(BUILDER_PREFIX):
            fail("armour builder returned an unstable name: " + obj.name)
        stable = ARMOUR_PREFIX + obj.name[len(BUILDER_PREFIX) :]
        obj.name = stable
        obj.data.name = stable + ".mesh"
        armour_objects.append(obj)
    expected_armour = list(RECIPE["components"]["armour"]["nodes"])
    if sorted(obj.name for obj in armour_objects) != sorted(expected_armour):
        fail(
            "armour objects differ from the recipe: "
            + str(sorted(set(expected_armour) ^ {obj.name for obj in armour_objects}))
        )

    # Clearance measurement before the proxy disappears. Signed nearest-surface
    # distance is meaningless on a union of open shells (the skirt's inner face has
    # an inverted normal), and "outward along the plate normal" is wrong for the
    # solidified inner shell. The robust test is radial, around each rigid bone:
    # cast from the bone axis through the plate vertex, take the FARTHEST clothed
    # surface hit, and require the plate vertex to sit outside it.
    bone_segments = {
        bone.name: (copy_rig.matrix_world @ bone.head_local, copy_rig.matrix_world @ bone.tail_local)
        for bone in copy_rig.data.bones
    }
    min_distance = float("inf")
    occluded = 0
    tested = 0
    closest_occlusion = 0.0
    occlusion_by_object = {}
    # T44 triage buckets. `depth` is the ray distance to the cloth hit inside the 4 mm
    # window; most plate-border grazes sit below 1 mm. `border` counts hits whose plate
    # vertex is on the solidified rim, where cloth is tangent by construction.
    depth_bins = {"le0.5mm": 0, "le1mm": 0, "le2mm": 0, "le4mm": 0}
    # T50: the same depth buckets split by where the plate vertex sits. A border hit is
    # a tangent rim graze; an *interior* hit deeper than 2 mm is the only real
    # interpenetration signal, so the interior histogram has to be reported on its own
    # instead of leaving reviewers to subtract border from total.
    border_depth_bins = {"le0.5mm": 0, "le1mm": 0, "le2mm": 0, "le4mm": 0}
    interior_depth_bins = {"le0.5mm": 0, "le1mm": 0, "le2mm": 0, "le4mm": 0}
    border_hits = 0
    interior_hits = 0
    border_vertices = {obj.name: plate_border_vertices(obj) for obj in armour_objects}
    ARMOUR_BORDER_VERTICES.update(border_vertices)
    for obj in armour_objects:
        world = obj.matrix_world
        object_occluded = 0
        for vertex in obj.data.vertices:
            point = world @ vertex.co
            location, _normal, _index, _distance = proxy_bvh.find_nearest(point)
            if location is not None:
                min_distance = min(min_distance, (point - location).length)
            if len(vertex.groups) != 1:
                continue
            bone_name = obj.vertex_groups[vertex.groups[0].group].name
            segment = bone_segments.get(bone_name)
            if segment is None:
                continue
            head, tail = segment
            _axis_location, ratio = mathutils.geometry.intersect_point_line(point, head, tail)
            axis_point = head + (tail - head) * max(0.0, min(1.0, ratio))
            offset = point - axis_point
            length = offset.length
            if length < 0.03:
                continue
            radial = offset.normalized()
            # Only the outer face of a solidified plate is meant to be visible; the
            # inner shell points toward the axis and sits inside the cloth by design.
            if vertex.normal.dot(radial) < 0.2:
                continue
            tested += 1
            # Cloth immediately OUTSIDE this plate point is the visible failure: it
            # would cover or clip the plate. A 4 mm probe window is smaller than the
            # tightest declared clearance yet far larger than float noise.
            occlusion = proxy_bvh.ray_cast(point + radial * 1e-4, radial, 0.004)
            if occlusion[0] is not None:
                occluded += 1
                object_occluded += 1
                depth = float(occlusion[3])
                closest_occlusion = max(closest_occlusion, depth)
                bucket = occlusion_depth_bucket(depth)
                depth_bins[bucket] += 1
                # Track where the plate vertex sits: the rim is tangent by construction,
                # the interior is the geometry a viewer would see clipped.
                if vertex.index in border_vertices[obj.name]:
                    border_hits += 1
                    border_depth_bins[bucket] += 1
                else:
                    interior_hits += 1
                    interior_depth_bins[bucket] += 1
        occlusion_by_object[obj.name] = object_occluded

    # Delete the fit proxy; it must never leak into any export or the saved blend.
    bpy.data.objects.remove(proxy, do_unlink=True)
    if proxy_mesh.users == 0:
        bpy.data.meshes.remove(proxy_mesh)

    rig_bones = {bone.name for bone in copy_rig.data.bones}
    armour_report = []
    for obj in armour_objects:
        modifier = next((item for item in obj.modifiers if item.type == "ARMATURE"), None)
        if modifier is None or modifier.object != copy_rig:
            fail("armour object is not skinned to the variant rig: " + obj.name)
        if obj.parent != copy_rig:
            fail("armour object is not parented to the variant rig: " + obj.name)
        rigid = True
        used_bones = set()
        for vertex in obj.data.vertices:
            if len(vertex.groups) != 1 or abs(vertex.groups[0].weight - 1.0) > 1e-6:
                rigid = False
                break
            group_name = obj.vertex_groups[vertex.groups[0].group].name
            used_bones.add(group_name)
            if group_name not in rig_bones:
                rigid = False
                break
        if not rigid:
            fail("armour object is not rigidly weighted to rig bones: " + obj.name)
        if not obj.data.uv_layers.active:
            fail("armour object has no UV layer: " + obj.name)
        # Solidify/bevel leave n-gons and the glTF tangent generator only handles
        # tris/quads ("Could not calculate tangents. Please try to triangulate").
        triangulate_object(obj)
        limit_vertex_influences(obj, 4)
        armour_report.append(
            {
                "name": obj.name,
                "vertices": len(obj.data.vertices),
                "polygons": len(obj.data.polygons),
                "triangles": triangle_count(obj),
                "materials": [slot.material.name for slot in obj.material_slots if slot.material],
                "bones": sorted(used_bones),
                "uvLayers": [layer.name for layer in obj.data.uv_layers],
            }
        )
    REPORT["armour"] = {
        "enabled": True,
        "module": module_path,
        "objects": armour_report,
        "objectCount": len(armour_objects),
        "totals": {
            "vertices": sum(row["vertices"] for row in armour_report),
            "triangles": sum(row["triangles"] for row in armour_report),
        },
        "clearance": {
            "minSurfaceDistanceM": round(min_distance, 6),
            "radialVerticesTested": tested,
            "radialVerticesWithClothOutside": occluded,
            "maxOcclusionDepthM": round(closest_occlusion, 6),
            "occlusionByObject": {name: count for name, count in occlusion_by_object.items() if count},
            "occlusionDepthBins": depth_bins,
            "occlusionDepthBinsBorder": border_depth_bins,
            "occlusionDepthBinsInterior": interior_depth_bins,
            "occlusionAtPlateBorder": border_hits,
            "occlusionOnPlateInterior": interior_hits,
            "triage": (
                "A hit is cloth within the 4 mm radial window outside an outer plate face. "
                "The depth buckets are exclusive. Rim hits (occlusionDepthBinsBorder) are "
                "tangent grazes by construction; occlusionDepthBinsInterior.le4mm is the "
                "count of interior plate vertices with cloth standing more than 2 mm proud "
                "of the plate face, i.e. real interpenetration."
            ),
            "proxyObjects": list(ARMOUR["fitProxy"]),
        },
        "config": ARMOUR["config"],
    }
    # The 4 mm radial probe is an approximation: near plate borders it can graze a
    # nearly-tangential cloth surface, so a small count is expected. A severe count
    # (more than 10% of the sampled outer vertices) is a real interpenetration; the
    # visual GLB renders and the per-frame animation clearance are the authority.
    if occluded > 0:
        warning(
            "armour clearance probe: "
            + str(occluded)
            + "/"
            + str(tested)
            + " outer vertices have cloth within 4 mm outward (interior >2mm: "
            + str(interior_depth_bins["le4mm"])
            + ") "
            + json.dumps({name: count for name, count in occlusion_by_object.items() if count})
        )
    if tested > 0 and occluded > int(tested * 0.10):
        fail("armour has severe cloth occlusion: " + str(occluded) + "/" + str(tested))
    stage("armour")
else:
    REPORT["armour"] = {"enabled": False}


# --- Skinning proof on the copied armature ----------------------------------
def evaluated_points(obj):
    depsgraph = bpy.context.evaluated_depsgraph_get()
    evaluated = obj.evaluated_get(depsgraph)
    mesh = evaluated.to_mesh()
    points = [evaluated.matrix_world @ vertex.co for vertex in mesh.vertices]
    evaluated.to_mesh_clear()
    return points


def max_displacement(objs, bone_name, degrees):
    rig_pose = copy_rig.pose.bones.get(bone_name)
    if rig_pose is None:
        fail("pose bone missing: " + bone_name)
    rest = {obj.name: evaluated_points(obj) for obj in objs}
    rig_pose.rotation_mode = "XYZ"
    rig_pose.rotation_euler = (0.0, 0.0, math.radians(degrees))
    bpy.context.view_layer.update()
    bpy.context.evaluated_depsgraph_get().update()
    measured = {}
    for obj in objs:
        posed = evaluated_points(obj)
        measured[obj.name] = round(max((a - b).length for a, b in zip(posed, rest[obj.name])), 6)
    rig_pose.rotation_euler = (0.0, 0.0, 0.0)
    bpy.context.view_layer.update()
    bpy.context.evaluated_depsgraph_get().update()
    return measured


body_objects = [obj for name, obj in COPY_BY_NAME.items() if name in RECIPE["components"]["body"]["nodes"]]
head_objects = [obj for name, obj in COPY_BY_NAME.items() if name in RECIPE["components"]["head"]["nodes"]]
arm_measure = max_displacement(body_objects, "upperarm_l", 35)
head_measure = max_displacement(head_objects, "head", 15)
skirt_measure = max_displacement([COPY_BY_NAME[node("Skirt")]], "thigh_l", 20) if skirt is not None else {}
# Plates are rigidly weighted: rotate the real upper-arm bone and require the
# pauldron/vambrace set to follow. This is the pose proof for the armour fit.
armour_arm_measure = max_displacement(armour_objects, "upperarm_l", 35) if armour_objects else {}
REPORT["skinning"] = {
    "bodyArm": arm_measure,
    "head": head_measure,
    "skirtThigh": skirt_measure,
    "armourArm": armour_arm_measure,
}
if arm_measure.get(node("Body"), 0) < 0.01:
    fail("body mesh does not deform with upperarm_l")
if head_measure.get(node("Head"), 0) < 0.005:
    fail("head mesh does not deform with head bone")
if skirt is not None and skirt_measure.get(node("Skirt"), 0) < 0.005:
    fail("skirt does not deform with thigh_l")
if armour_objects and max(armour_arm_measure.values() or [0]) < 0.01:
    fail("armour does not follow upperarm_l")
stage("skinning_proof")

# --- Animation retarget (T34) ------------------------------------------------
# All components are exported from this one armature, so baking the clip NLA
# tracks here is what makes every component GLB carry the identical clip list.
ANIMATION_INPUT = INPUT.get("animation") or {}
ANIMATION_REPORT = None
if ANIMATION_INPUT.get("enabled", False):
    module_path = ANIMATION_INPUT["module"]
    if not os.path.isfile(module_path):
        fail("retarget module missing: " + module_path)
    spec = importlib.util.spec_from_file_location("t34_retarget", module_path)
    retarget_module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(retarget_module)  # type: ignore[union-attr]
    ANIMATION_REPORT = retarget_module.retarget_and_bake(copy_rig, ANIMATION_INPUT["source"], ANIMATION_INPUT, PREFIX, REPORT)
    # Map every exported mesh to its person component so the envelope is recorded per
    # component, not only for the whole character. The manifests declare these bounds.
    COMPONENT_OF_OBJECT = {}
    for component_name in ("head", "body", "armour", "sword"):
        for node_name in (RECIPE["components"].get(component_name) or {}).get("nodes", []):
            COMPONENT_OF_OBJECT[node_name] = component_name
    # T54 ground clamp: the retarget's contact metric is BONE based, so the deepest
    # boot SOLE can still dip below the floor (T53 measured 8.6 mm on the scarlet run,
    # 3.6 mm ranger, 2.8 mm warden). This pass measures the real skinned meshes on every
    # frame of every clip and lifts the clip by one constant pelvis offset so the lowest
    # mesh point sits at/above 0. Constant per clip => no per-frame cheating, no loop
    # pop, root still unkeyed.
    ANIMATION_REPORT["groundClamp"] = retarget_module.clamp_mesh_ground(
        copy_rig,
        ANIMATION_REPORT,
        [copy_rig] + list(COPY_BY_NAME.values()) + armour_objects,
        tolerance_m=0.0005,
        max_lift_m=0.05,
    )
    envelope = retarget_module.measure_animated_envelope(
        # Armour objects are not in COPY_BY_NAME (they are generated after the copy and
        # kept separately), so they must be added explicitly: without them the armour
        # component has no animated envelope and its manifest would fall back to the
        # character-wide box.
        [copy_rig] + list(COPY_BY_NAME.values()) + armour_objects,
        ANIMATION_REPORT,
        component_of=COMPONENT_OF_OBJECT,
    )
    ANIMATION_REPORT["envelope"] = envelope
    REPORT["animation"] = ANIMATION_REPORT
    worst_seam = max((row["loopSeam"]["maxDeg"] for row in ANIMATION_REPORT["clips"] if row["loop"]), default=0.0)
    worst_error = max((row["verification"]["maxWorldRotationErrorDeg"] for row in ANIMATION_REPORT["clips"]), default=0.0)
    worst_penetration = min((row["ground"]["penetrationM"] if row["ground"]["penetrationM"] is not None else 0.0) for row in ANIMATION_REPORT["clips"])
    if worst_error > 0.5:
        fail(f"retarget verification error {worst_error:.3f} deg exceeds 0.5 deg")
    if worst_seam > 0.7:
        fail(f"loop seam {worst_seam:.3f} deg exceeds the 0.7 deg budget")
    if worst_penetration < -0.005:
        fail(f"animation foot penetration {worst_penetration:.4f} m exceeds the 5 mm budget")
    for row in ANIMATION_REPORT["clips"]:
        if row["pelvis"]["forwardDriftM"] > 0.005:
            fail(f"clip {row['name']} drifts forward {row['pelvis']['forwardDriftM']:.4f} m")
    stage("animation")
else:
    REPORT["animation"] = {"enabled": False}

# --- Per-frame armour clearance (sampled) -----------------------------------
# Static clearance proves the rest fit; this samples animated frames and repeats the
# same radial probe against the posed clothed surfaces. The body skin mesh alone is
# NOT usable here: MPFB's helper bake (identical to the published T26 asset) leaves
# the body mesh ending at mid-thigh, so legs exist only as boots/suit geometry.
# "Cloth within 4 mm outside a plate vertex" is the visible failure mode and works on
# open shells, exactly like the static T25 probe.
if ANIMATION_REPORT is not None and armour_objects and (RECIPE.get("armour") or {}).get("fitProxy"):
    scene = bpy.context.scene
    fit_nodes = [str(name) for name in RECIPE["armour"]["fitProxy"]]
    fit_sources = [body_full if name == (node("BodyFull")) else COPY_BY_NAME.get(name) for name in fit_nodes]
    missing_fit = [name for name, source in zip(fit_nodes, fit_sources) if source is None]
    if missing_fit:
        fail("animation clearance references missing fit objects: " + json.dumps(missing_fit))
    bone_segments = {
        bone.name: (copy_rig.matrix_world @ bone.head_local, copy_rig.matrix_world @ bone.tail_local)
        for bone in copy_rig.data.bones
    }
    # Only outer plate faces are meant to be visible; the solidified inner shell sits
    # inside the cloth by design and is excluded by the vertex-normal test.
    sampled_vertices = []
    for armour_obj in armour_objects:
        border = ARMOUR_BORDER_VERTICES.get(armour_obj.name, set())
        for vertex in armour_obj.data.vertices:
            if len(vertex.groups) != 1:
                continue
            bone_name = armour_obj.vertex_groups[vertex.groups[0].group].name
            segment = bone_segments.get(bone_name)
            if segment is None:
                continue
            sampled_vertices.append((armour_obj, vertex.index, bone_name, segment, vertex.normal.copy(), vertex.index in border))
    # The sample set is fixed at rest so every frame measures the same vertices.

    def posed_probe():
        depsgraph = bpy.context.evaluated_depsgraph_get()
        points = []
        faces = []
        for source in fit_sources:
            evaluated = source.evaluated_get(depsgraph)
            mesh = evaluated.to_mesh()
            offset = len(points)
            points.extend(evaluated.matrix_world @ vertex.co for vertex in mesh.vertices)
            faces.extend(tuple(index + offset for index in polygon.vertices) for polygon in mesh.polygons)
            evaluated.to_mesh_clear()
        bvh = BVHTree.FromPolygons([tuple(point) for point in points], faces, all_triangles=False)
        occluded = 0
        tested = 0
        near_cloth = 0
        deepest = 0.0
        nearest = float("inf")
        depth_bins = {"le0.5mm": 0, "le1mm": 0, "le2mm": 0, "le4mm": 0}
        # T50: same border/interior split as the static probe, so the animated worst
        # frame reports its interior >2 mm count instead of only a border+interior total.
        border_depth_bins = {"le0.5mm": 0, "le1mm": 0, "le2mm": 0, "le4mm": 0}
        interior_depth_bins = {"le0.5mm": 0, "le1mm": 0, "le2mm": 0, "le4mm": 0}
        border_hits = 0
        interior_hits = 0
        evaluated_armour = {}
        for armour_obj in armour_objects:
            evaluated = armour_obj.evaluated_get(depsgraph)
            mesh = evaluated.to_mesh()
            evaluated_armour[armour_obj.name] = (evaluated, mesh)
        try:
            for armour_obj, index, _bone, segment, normal, is_border in sampled_vertices:
                evaluated, mesh = evaluated_armour[armour_obj.name]
                point = evaluated.matrix_world @ mesh.vertices[index].co
                location, _normal, _face, distance = bvh.find_nearest(point)
                if location is not None:
                    nearest = min(nearest, distance)
                    # T44: `near_cloth` is its own count. T34 added it to `tested`, which
                    # double-counted samples and made the reported occluded/tested ratio
                    # meaningless.
                    if distance < 0.004:
                        near_cloth += 1
                head, tail = segment
                _axis_location, ratio = mathutils.geometry.intersect_point_line(point, head, tail)
                axis_point = head + (tail - head) * max(0.0, min(1.0, ratio))
                offset = point - axis_point
                if offset.length < 0.03:
                    continue
                radial = offset.normalized()
                if normal.dot(radial) < 0.2:
                    continue
                tested += 1
                occlusion = bvh.ray_cast(point + radial * 1e-4, radial, 0.004)
                if occlusion[0] is not None:
                    occluded += 1
                    depth = float(occlusion[3])
                    deepest = max(deepest, depth)
                    bucket = occlusion_depth_bucket(depth)
                    depth_bins[bucket] += 1
                    if is_border:
                        border_hits += 1
                        border_depth_bins[bucket] += 1
                    else:
                        interior_hits += 1
                        interior_depth_bins[bucket] += 1
        finally:
            for evaluated, _mesh in evaluated_armour.values():
                evaluated.to_mesh_clear()
        return {
            "tested": tested,
            "nearClothVertices": near_cloth,
            "occluded": occluded,
            "maxOcclusionDepthM": round(deepest, 6),
            "minNearestM": round(nearest, 6) if math.isfinite(nearest) else None,
            "occlusionDepthBins": depth_bins,
            "occlusionDepthBinsBorder": border_depth_bins,
            "occlusionDepthBinsInterior": interior_depth_bins,
            "occlusionAtPlateBorder": border_hits,
            "occlusionOnPlateInterior": interior_hits,
        }

    copy_rig.animation_data.action = None
    scene.frame_set(0)
    bpy.context.view_layer.update()
    rest_probe = posed_probe()
    samples = []
    for row in ANIMATION_REPORT["clips"]:
        track = next((candidate for candidate in copy_rig.animation_data.nla_tracks if candidate.name == row["name"]), None)
        if track is None or not track.strips:
            continue
        frames = row["frames"] - 1
        for frame in sorted({0, frames // 3, (2 * frames) // 3, frames}):
            copy_rig.animation_data.action = track.strips[0].action
            scene.frame_set(int(frame))
            bpy.context.view_layer.update()
            samples.append({"clip": row["name"], "frame": frame, **posed_probe()})
    copy_rig.animation_data.action = None
    scene.frame_set(0)
    bpy.context.view_layer.update()
    worst = max(samples, key=lambda sample: sample["occluded"]) if samples else None
    REPORT["animationClearance"] = {
        "rest": rest_probe,
        "samples": samples,
        "worst": worst,
        "method": "radial 4 mm probe from each rigid plate vertex outward against the posed clothed surfaces",
    }
    # The 4 mm radial window is a *presence* probe, so its vertex COUNT is dominated
    # by plate borders that graze the surface at rest already (65+ of thousands). The
    # authoritative visible failure is DEPTH: cloth standing proud of the plate face by
    # more than the plate's own thickness. Count growth is reported as a warning so a
    # genuinely worsening fit is still visible in the evidence.
    if worst is not None:
        allowed_count = rest_probe["occluded"] + max(6, int(rest_probe["tested"] * 0.02))
        if worst["occluded"] > allowed_count:
            # T50: quote the interior >2 mm count next to the raw count, because that is
            # the only bucket that can actually be visible cloth-through-plate.
            warning(
                f"animated cloth-graze count grew to {worst['occluded']} at {worst['clip']} frame {worst['frame']} (rest {rest_probe['occluded']}, tested {worst['tested']}, interior >2mm {worst['occlusionDepthBinsInterior']['le4mm']})"
            )
        if worst["maxOcclusionDepthM"] > max(rest_probe["maxOcclusionDepthM"] + 0.003, 0.006):
            fail(f"cloth overlaps armour by {worst['maxOcclusionDepthM']:.4f} m at {worst['clip']} frame {worst['frame']}")
    stage("animation_clearance")

# --- Overall bounds / object stats ------------------------------------------
def world_bounds(objects):
    low = Vector((math.inf, math.inf, math.inf))
    high = Vector((-math.inf, -math.inf, -math.inf))
    for obj in objects:
        for vertex in obj.data.vertices:
            point = obj.matrix_world @ vertex.co
            low.x = min(low.x, point.x)
            low.y = min(low.y, point.y)
            low.z = min(low.z, point.z)
            high.x = max(high.x, point.x)
            high.y = max(high.y, point.y)
            high.z = max(high.z, point.z)
    return [round(value, 6) for value in low], [round(value, 6) for value in high]


low, high = world_bounds(list(COPY_BY_NAME.values()))
REPORT["exportBoundsBlenderZup"] = {"min": low, "max": high}
REPORT["exportHeightM"] = round(high[2] - low[2], 6)
REPORT["exportObjects"] = [
    {
        "name": obj.name,
        "vertices": len(obj.data.vertices),
        "polygons": len(obj.data.polygons),
        "triangles": triangle_count(obj),
        "materials": [slot.material.name for slot in obj.material_slots if slot.material],
        "modifiers": [modifier.type for modifier in obj.modifiers],
        "vertexGroups": len(obj.vertex_groups),
        "parent": obj.parent.name if obj.parent else None,
    }
    for obj in COPY_BY_NAME.values()
]
stage("bounds")

# --- GLB export --------------------------------------------------------------
def export_component(name, objects, path, animated):
    bpy.ops.object.select_all(action="DESELECT")
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = copy_rig
    kwargs = dict(
        filepath=path,
        export_format="GLB",
        use_selection=True,
        export_apply=False,
        export_yup=True,
        export_texcoords=True,
        export_normals=True,
        export_tangents=True,
        export_materials="EXPORT",
        export_image_format="AUTO",
        export_skins=True,
        export_influence_nb=4,
        export_all_influences=False,
        export_rest_position_armature=True,
        export_animations=animated,
        export_morph=False,
        export_cameras=False,
        export_lights=False,
        export_extras=True,
        export_unused_images=False,
    )
    if animated:
        # NLA_TRACKS exports one glTF animation per NLA track, named after the
        # track. `slide_to_zero` makes every clip start at t=0 so the runtime can
        # start a group's components at the same time. Force sampling keeps one
        # channel per bone per clip (constant fingers included) so the inspector can
        # prove complete coverage; scale channels are stripped afterwards.
        kwargs.update(
            dict(
                export_animation_mode="NLA_TRACKS",
                export_nla_strips=True,
                export_merge_animation="NLA_TRACK",
                export_anim_slide_to_zero=True,
                export_force_sampling=True,
                export_frame_step=1,
                export_optimize_animation_size=False,
                export_anim_single_armature=True,
                export_reset_pose_bones=False,
                export_bake_animation=False,
                export_morph_animation=False,
                export_current_frame=False,
                export_frame_range=False,
                export_negative_frame="SLIDE",
            )
        )
    bpy.ops.export_scene.gltf(**kwargs)
    if not os.path.isfile(path):
        fail("glTF export produced no file: " + path)
    return {
        "path": path,
        "bytes": os.path.getsize(path),
        "objects": [obj.name for obj in objects if obj.type == "MESH"],
    }


# Final deliverable component sets. Every file is selected from the same export
# copy of one source scene, so their meshes, skin weights, inverse bind matrices,
# root frame and baked NLA clips are identical by construction; the combined file
# is the exact union of the components.
COMPONENT_OBJECTS = {
    "head": [copy_rig] + [COPY_BY_NAME[name] for name in RECIPE["components"]["head"]["nodes"]],
    "body": [copy_rig] + [COPY_BY_NAME[name] for name in RECIPE["components"]["body"]["nodes"]],
    # The sword mesh is registered in COPY_BY_NAME (it is a generated export mesh),
    # so the combined node list already resolves it; armour objects are separate.
    "combined": [copy_rig]
    + [COPY_BY_NAME[name] for name in RECIPE["components"]["combined"]["nodes"] if name in COPY_BY_NAME]
    + [obj for obj in armour_objects if obj.name not in COPY_BY_NAME],
}
if armour_objects:
    COMPONENT_OBJECTS["armour"] = [copy_rig] + armour_objects
if sword_objects:
    COMPONENT_OBJECTS["sword"] = [copy_rig] + sword_objects
# --- T64 shipped-ground remeasurement ---------------------------------------
# The in-memory ground pass runs on the live scene; the exported GLB quantizes positions
# and weights, so the shipped minimum can differ by a fraction of a micrometre. T58b
# measured the idle dips on the shipped GLB (0.0741 / 0.0734 mm), and the public claim
# has to describe the bytes, not the authoring session. This helper re-imports the
# combined GLB into an EMPTY scene (the source/export .blend files are already saved
# before it runs) and evaluates every frame of every clip on the imported meshes.
def _shipped_min_z(evaluated, mesh):
    count = len(mesh.vertices)
    if count == 0:
        return None
    co = np.empty(count * 3, dtype=np.float32)
    mesh.vertices.foreach_get("co", co)
    co = co.reshape(count, 3)
    matrix = np.array(evaluated.matrix_world, dtype=np.float32)
    world = co @ matrix[:3, :3].T + matrix[:3, 3]
    return float(world[:, 2].min())


def measure_shipped_ground(glb_path, clips):
    import struct

    data = open(glb_path, "rb").read()
    length = struct.unpack_from("<I", data, 8)[0]
    offset = 12
    mesh_names = set()
    while offset < length:
        chunk_length, chunk_type = struct.unpack_from("<II", data, offset)
        offset += 8
        if chunk_type == 0x4E4F534A:
            gltf = json.loads(data[offset : offset + chunk_length].decode("utf-8"))
            # glTF mesh names carry a `.mesh` suffix; imported object names do not. Only
            # names present in the GLB are measured, which excludes the importer's
            # `Icosphere` bone-shape helper (it sits at z=-1 and would poison the min).
            mesh_names = {str(mesh.get("name", "")).removesuffix(".mesh") for mesh in gltf.get("meshes", [])}
            break
        offset += chunk_length
    bpy.ops.wm.read_factory_settings(use_empty=True)
    bpy.context.scene.render.fps = 30
    bpy.ops.import_scene.gltf(filepath=glb_path)
    scene = bpy.context.scene
    rig = next((obj for obj in scene.objects if obj.type == "ARMATURE"), None)
    meshes = [obj for obj in scene.objects if obj.type == "MESH" and obj.name in mesh_names]
    if rig is None or not meshes:
        return {"enabled": False, "reason": "no imported armature/meshes", "clips": []}
    rig.animation_data_create()
    rows = []
    for clip in clips:
        action = bpy.data.actions.get(clip["name"])
        if action is None:
            continue
        rig.animation_data.action = action
        start, end = action.frame_range
        minimum = None
        frames = 0
        for frame in range(int(round(start)), int(round(end)) + 1):
            scene.frame_set(frame)
            bpy.context.view_layer.update()
            depsgraph = bpy.context.evaluated_depsgraph_get()
            frames += 1
            for obj in meshes:
                evaluated = obj.evaluated_get(depsgraph)
                mesh = evaluated.to_mesh()
                try:
                    low = _shipped_min_z(evaluated, mesh)
                finally:
                    evaluated.to_mesh_clear()
                if low is not None:
                    minimum = low if minimum is None else min(minimum, low)
        rows.append({"name": clip["name"], "frames": frames, "minZM": round(minimum, 7) if minimum is not None else None})
    rig.animation_data.action = None
    return {
        "enabled": True,
        "source": os.path.basename(glb_path),
        "method": "imported GLB, every frame of every clip, all exported meshes, Z-up",
        "clips": rows,
    }


OUTPUT_NAMES = RECIPE["export"]["outputNames"]
EXPORTS = {}

# --- T54 per-component texture caps -----------------------------------------
# A 332-triangle sword was embedding the full 1K steel/leather set (~39 MB of raw
# RGBA8 upload), and the 2048 skin diffuse was embedded twice per person (head + body).
# `export.componentTextureSizes` caps the texture resolution of ONE component: the
# component's material slots are temporarily swapped for copies whose image nodes point
# at a downscaled map, the GLB is written, and the original materials are restored. The
# combined reference therefore keeps the full-resolution maps, and the published knight
# (no caps declared) keeps its T26 bytes.
RESIZED_MAP_CACHE = {}
CAPPED_MATERIAL_CACHE = {}


def _resized_map(source_path, image_name, cap, colorspace):
    key = (source_path, cap)
    if key in RESIZED_MAP_CACHE:
        return RESIZED_MAP_CACHE[key]
    stem = os.path.splitext(os.path.basename(source_path))[0]
    small_path = os.path.join(TEXTURE_DIR, f"{stem}_{cap}.png")
    if not os.path.isfile(small_path):
        pixels, _, _ = load_pixels(source_path, size=cap, colorspace=colorspace)
        save_pixels(f"{image_name}_{cap}", pixels, small_path, colorspace=colorspace)
    RESIZED_MAP_CACHE[key] = small_path
    return small_path


def _capped_material(material, cap):
    key = (material.name, cap)
    if key in CAPPED_MATERIAL_CACHE:
        return CAPPED_MATERIAL_CACHE[key]
    clone = material.copy()
    clone.name = f"{material.name}@{cap}"
    # No fake user: the clone exists only for this export and must not be autosaved as
    # a shipped datablock.
    clone.use_fake_user = False
    for node in clone.node_tree.nodes:
        if node.type != "TEX_IMAGE" or node.image is None:
            continue
        image = node.image
        if not image.filepath:
            continue
        source = os.path.abspath(bpy.path.abspath(image.filepath))
        if not os.path.isfile(source) or max(image.size) <= cap:
            continue
        node.image = bpy.data.images.load(
            _resized_map(source, image.name, cap, image.colorspace_settings.name),
            check_existing=True,
        )
    CAPPED_MATERIAL_CACHE[key] = clone
    return clone


def _swap_component_materials(objects, cap):
    restore = []
    if not cap:
        return restore
    for obj in objects:
        if obj.type != "MESH":
            continue
        for slot in obj.material_slots:
            if slot.material is None:
                continue
            restore.append((slot, slot.material))
            slot.material = _capped_material(slot.material, cap)
    return restore


COMPONENT_TEXTURE_SIZES = {
    str(name): int(size) for name, size in (RECIPE["export"].get("componentTextureSizes") or {}).items()
}
REPORT["textureCaps"] = {}
# Export order is fixed so each component's GLB carries the same NLA track order and
# therefore the same animation index for `idle` (index 0) as every other component.
for component in ("head", "body", "armour", "sword", "combined"):
    if component not in COMPONENT_OBJECTS:
        continue
    path = os.path.join(OUT_DIR, OUTPUT_NAMES[component])
    cap = COMPONENT_TEXTURE_SIZES.get(component)
    restore = _swap_component_materials(COMPONENT_OBJECTS[component], cap)
    try:
        EXPORTS[component] = export_component(component, COMPONENT_OBJECTS[component], path, ANIMATION_REPORT is not None)
    finally:
        for slot, material in restore:
            slot.material = material
    if cap:
        REPORT["textureCaps"][component] = cap
    print("T25_EXPORT", component, EXPORTS[component]["bytes"], flush=True)
REPORT["exports"] = EXPORTS
stage("export_glb")

# Save the export copy for re-inspection without rerunning MPFB.
bpy.ops.file.pack_all()
bpy.ops.wm.save_as_mainfile(filepath=EXPORT_BLEND)
REPORT["exportBlend"] = {"path": EXPORT_BLEND, "bytes": os.path.getsize(EXPORT_BLEND)}
stage("save_export")

# T64: the reported "lowest mesh point after" is the SHIPPED GLB minimum; the in-memory
# value is kept next to it for transparency. This runs after the .blend files are saved
# because it resets the scene.
if ANIMATION_REPORT is not None:
    combined_path = os.path.join(OUT_DIR, OUTPUT_NAMES["combined"])
    if os.path.isfile(combined_path):
        shipped = measure_shipped_ground(combined_path, ANIMATION_REPORT["clips"])
        ANIMATION_REPORT["shippedGround"] = shipped
        by_name = {row["name"]: row for row in shipped.get("clips", [])}
        for row in (REPORT["animation"]["groundClamp"] or {}).get("clips", []):
            match = by_name.get(row["name"])
            if match is not None and match.get("minZM") is not None:
                row["meshMinZAfterInMemoryM"] = row.get("meshMinZAfterM")
                row["meshMinZAfterM"] = match["minZM"]
        stage("shipped_ground")

REPORT["success"] = True
REPORT["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
with open(REPORT_PATH, "w", encoding="utf-8") as handle:
    json.dump(REPORT, handle, indent=2)
print("T23_REPORT " + REPORT_PATH, flush=True)
print("T23_SUCCESS", json.dumps({key: value["bytes"] for key, value in EXPORTS.items()}), flush=True)
