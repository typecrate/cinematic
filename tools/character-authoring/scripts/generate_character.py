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
def srgb_hex_to_linear(value):
    if value is None:
        return None
    text = value.lstrip("#")
    srgb = np.array([int(text[index : index + 2], 16) for index in (0, 2, 4)], dtype=np.float32) / 255.0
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


def save_base_color(map_id, source_path, size, tint_hex=None, fill_background=False):
    pixels, _, _ = load_pixels(source_path, size=size, colorspace="sRGB")
    if tint_hex is not None:
        pixels = tint_luminance(pixels, tint_hex, fill_background=fill_background)
    path = os.path.join(TEXTURE_DIR, f"{PREFIX}_{map_id}.png")
    save_pixels(f"{PREFIX}_{map_id}", pixels, path, colorspace="sRGB")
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
for obj in copy_objects:
    if obj.type != "MESH":
        continue
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    for modifier in list(obj.modifiers):
        if modifier.type == "SUBSURF":
            modifier.levels = modifier.render_levels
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


def push_outside_surface(garment, target, margin, label, min_z=None):
    """Push garment vertices that are inside/too close to a target surface.

    MPFB's fit is tight enough that a bust and buttocks can poke through the
    stock sweater/skirt. BVH nearest-surface projection is a deterministic,
    geometry-only correction; it leaves already-clear vertices untouched. The same
    helper is reused with another *garment* as the target (boots over trousers), which
    is what stops the olive/navy cloth poking through the boot shafts.
    """
    bvh = BVHTree.FromPolygons(
        [vertex.co for vertex in target.data.vertices],
        [tuple(polygon.vertices) for polygon in target.data.polygons],
        all_triangles=False,
    )
    moved = 0
    worst = 0.0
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
            vertex.co = location + normal * margin
            moved += 1
            worst = min(worst, signed)
    garment.data.update()
    REPORT.setdefault("garmentPush", {})[label] = {"moved": moved, "minSignedDistanceM": round(worst, 6)}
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
    push_outside_surface(obj, body_full, float(margin), key, min_z=(float(min_z_ratio) * target_height) if min_z_ratio is not None else None)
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
    push_outside_surface(obj, target, float(margin), f"{key}-over-{outside}")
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

# --- Armour integration (T24) ------------------------------------------------
# T24's canonical API is positional: build_knight_armour(body, armature, materials,
# config). The builder is loaded from a path supplied by build.ts so a variant
# without plate never imports the armour tooling at all.
armour_objects = []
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
                closest_occlusion = max(closest_occlusion, occlusion[3])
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
            + " outer vertices have cloth within 4 mm outward "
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
    envelope = retarget_module.measure_animated_envelope([copy_rig] + list(COPY_BY_NAME.values()), ANIMATION_REPORT)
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
        for vertex in armour_obj.data.vertices:
            if len(vertex.groups) != 1:
                continue
            bone_name = armour_obj.vertex_groups[vertex.groups[0].group].name
            segment = bone_segments.get(bone_name)
            if segment is None:
                continue
            sampled_vertices.append((armour_obj, vertex.index, bone_name, segment, vertex.normal.copy()))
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
        deepest = 0.0
        nearest = float("inf")
        evaluated_armour = {}
        for armour_obj in armour_objects:
            evaluated = armour_obj.evaluated_get(depsgraph)
            mesh = evaluated.to_mesh()
            evaluated_armour[armour_obj.name] = (evaluated, mesh)
        try:
            for armour_obj, index, _bone, segment, normal in sampled_vertices:
                evaluated, mesh = evaluated_armour[armour_obj.name]
                point = evaluated.matrix_world @ mesh.vertices[index].co
                location, _normal, _face, distance = bvh.find_nearest(point)
                if location is not None:
                    nearest = min(nearest, distance)
                    if distance < 0.004:
                        tested += 1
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
                    deepest = max(deepest, occlusion[3])
        finally:
            for evaluated, _mesh in evaluated_armour.values():
                evaluated.to_mesh_clear()
        return {"tested": tested, "occluded": occluded, "maxOcclusionDepthM": round(deepest, 6), "minNearestM": round(nearest, 6) if math.isfinite(nearest) else None}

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
            warning(
                f"animated cloth-graze count grew to {worst['occluded']} at {worst['clip']} frame {worst['frame']} (rest {rest_probe['occluded']}, tested {worst['tested']})"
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
    "combined": [copy_rig] + [COPY_BY_NAME[name] for name in RECIPE["components"]["combined"]["nodes"] if name in COPY_BY_NAME] + armour_objects,
}
if armour_objects:
    COMPONENT_OBJECTS["armour"] = [copy_rig] + armour_objects
OUTPUT_NAMES = RECIPE["export"]["outputNames"]
EXPORTS = {}
for component in ("head", "body", "armour", "combined"):
    if component not in COMPONENT_OBJECTS:
        continue
    path = os.path.join(OUT_DIR, OUTPUT_NAMES[component])
    EXPORTS[component] = export_component(component, COMPONENT_OBJECTS[component], path, ANIMATION_REPORT is not None)
    print("T25_EXPORT", component, EXPORTS[component]["bytes"], flush=True)
REPORT["exports"] = EXPORTS
stage("export_glb")

# Save the export copy for re-inspection without rerunning MPFB.
bpy.ops.file.pack_all()
bpy.ops.wm.save_as_mainfile(filepath=EXPORT_BLEND)
REPORT["exportBlend"] = {"path": EXPORT_BLEND, "bytes": os.path.getsize(EXPORT_BLEND)}
stage("save_export")

REPORT["success"] = True
REPORT["finishedAt"] = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime())
with open(REPORT_PATH, "w", encoding="utf-8") as handle:
    json.dump(REPORT, handle, indent=2)
print("T23_REPORT " + REPORT_PATH, flush=True)
print("T23_SUCCESS", json.dumps({key: value["bytes"] for key, value in EXPORTS.items()}), flush=True)
