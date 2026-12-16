import json
import math
import os
import sys

import bpy
import bmesh
import numpy as np
from mathutils import Matrix, Vector

# Texture helpers (colour-space handling, PNG writer, channel packing) are shared with the
# tank build through texture_utils.py, which lives next to this script.
# Keep the tracked tools directory free of __pycache__ when importing the shared helpers.
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from texture_utils import (  # noqa: E402  (import must follow the sys.path insert)
    compose_base_color,
    compose_emission,
    compose_normal,
    compose_orm,
    index_textures,
    load_pixels,
    write_png,
)

# --- texture build ----------------------------------------------------------------

# Per-material texture sets pulled from disk by basename (the .blend's own image datablocks
# are unreliable: several point at absolute Windows paths from another project and load 0×0).
TEXTURE_SETS = {
    "rim": {
        "base": "BMW_E30_M3_RIM_Base_color.png",
        "ao": "BMW_E30_M3_RIM_Mixed_AO.png",
        "roughness": "BMW_E30_M3_RIM_Roughness.png",
        "metallic": "BMW_E30_M3_RIM_Metallic.png",
        "normal": "BMW_E30_M3_RIM_Normal_OpenGL.png",
        "base_size": 1024,
        "normal_size": 1024,
        "orm_size": 512,
    },
    "tyre": {
        "base": "BMW_E30_M3_TIRE_Base_color.png",
        "ao": "BMW_E30_M3_TIRE_Mixed_AO.png",
        "roughness": "BMW_E30_M3_TIRE_Roughness.png",
        "normal": "BMW_E30_M3_TIRE_Normal_OpenGL.png",
        "base_size": 512,
        "normal_size": 1024,
        "orm_size": 512,
    },
    # The brake disc and caliper textures in the source archive are baked from the author's separate
    # Polestar 1 project (the .blend stores absolute D:/FINISHED MODELS/Polestar1_Brakes_Final02 paths),
    # so their provenance is a second, undocumented hop. They are replaced with ambientCG CC0 steel
    # (disc) and an untextured painted material (caliper) instead of shipping an unevidenced sub-licence.
    "steel": {
        "source_root": "tank",
        "base": "MetalPlates013_2K-JPG_Color.jpg",
        "ao": "MetalPlates013_2K-JPG_AmbientOcclusion.jpg",
        "roughness": "MetalPlates013_2K-JPG_Roughness.jpg",
        "metallic": "MetalPlates013_2K-JPG_Metalness.jpg",
        "normal": "MetalPlates013_2K-JPG_NormalGL.jpg",
        "base_size": 512,
        "normal_size": 512,
        "orm_size": 256,
    },
    "lens": {
        "base": "BMW_E30_M3_LENS_COLOR.png",
        "normal": "BMW_E30_M3_LENS_NORMAL.png",
        "base_size": 1024,
        "normal_size": 1024,
        "orm_size": 1024,
    },
}

# Textures that carry a third-party mark and are therefore rewritten before use. Each entry is
# recorded in the build report and re-checked by the verification stage (mark-region guard).
#
# T51: the source tyre is a Firestone TZ700, not a BBS. Its NORMAL map embosses the "Firestone"
# wordmark, the Firestone shield, the "245/40 R17" size marking and the safety-warning paragraph;
# the T43 guard only looked at the BASE colour and only at one hand-copied rectangle (rows
# 2140-2440, cols 0-1800), so the normal maps shipped the marks untouched and the wordmark outside
# that rectangle survived. The regions below are measured from the source maps (Temp/t51/probe) in
# SOURCE pixel coordinates (both maps are 4096²), full width, and every affected map is patched:
#
#   bands on the 4096² tyre atlas. The first estimate (0..140, 1140..1490, 2080..2380,
#   3760..4010) was measured again after the patch: a residual-relief row scan of the shipped
#   1024² normal (Temp/t51/residual_rows.ts) still found lettering at 140..190, 1488..1611,
#   2380..2447 and 3676..3759, i.e. just outside each band, so every band is padded to cover the
#   full text line plus a safety margin:
#     0..220       "245/40 R17" + safety-warning text at the tile edge (run found at 36..71)
#     1140..1620   Firestone wordmark + shield, plus the warning line beneath it
#     2000..2470   mirrored size marking + safety-warning paragraph
#     3640..4093   "TZ700" + size marking on the opposite tile (to the atlas bottom edge)
# The atlas repeats the sidewall twice (180°); the four bands cover both repeats. All bands stop
# at the tread blocks, whose normal detail must survive.
MARK_REGIONS = [
    {
        "id": "rim-cap",
        "texture": "rim-basecolor",
        "kind": "disc",
        "reason": "BMW roundel and BMW lettering moulded into the wheel centre cap (base colour AND normal)",
        "source": {
            "base": "BMW_E30_M3_RIM_Base_color.png",
            "normal": "BMW_E30_M3_RIM_Normal_OpenGL.png",
        },
    },
    {
        "id": "tyre-sidewall",
        "texture": "tyre-basecolor",
        "kind": "rect",
        "reason": "Firestone wordmark/shield, TZ700, size marking and safety-warning text on the sidewall",
        "source": {
            "base": "BMW_E30_M3_TIRE_Base_color.png",
            "normal": "BMW_E30_M3_TIRE_Normal_OpenGL.png",
        },
        "rects": [
            {"rowStart": 0, "rowEnd": 220, "colStart": 0, "colEnd": 4096},
            {"rowStart": 1140, "rowEnd": 1620, "colStart": 0, "colEnd": 4096},
            {"rowStart": 2000, "rowEnd": 2470, "colStart": 0, "colEnd": 4096},
            {"rowStart": 3640, "rowEnd": 4093, "colStart": 0, "colEnd": 4096},
        ],
    },
]

# Emission-only materials have a single colour map; no AO/normal data exists for them.
EMISSION_SETS = {
    "headlight": {"emissive": "BMW_E30_M3_HEADLIGHT_REFLECTOR_EMISSION.png", "size": 1024},
    "taillight": {"emissive": "BMW_E30_M3_TAILLIGHT_REFLECTOR_EMISSION_BRAKE_LIGHTS.png", "size": 1024},
}


def index_textures(root):
    """Map every file's basename under `root` to its absolute path."""
    index = {}
    for directory, _subdirectories, files in os.walk(root):
        for name in files:
            index.setdefault(os.path.basename(name), os.path.join(directory, name))
    return index


def blank_rim_cap(base_pixels, region):
    """Blank the whole wheel centre cap in the BASE colour: roundel, black ring and "BMW" letters.

    T36 only filled a disc around the blue roundel quadrants, which left the white "BMW" letters
    (painted on the black ring outside that disc) untouched. The cap is detected as the connected
    region of "non-lip" pixels around the roundel: saturated blue (quadrants), near-black (ring) and
    near-white (letters). Its radius is the 99.5th percentile of those pixel distances, so a stray
    specular highlight elsewhere in the atlas cannot inflate it.

    Returns the measured disc (centre + radius, source pixels) so the same disc can be flattened in
    the NORMAL map — the T47 blocker was exactly the embossed letters surviving there.
    """
    blue = (base_pixels[:, :, 2] > 0.18) & (base_pixels[:, :, 2] > base_pixels[:, :, 0] * 1.8)
    rows, columns = np.nonzero(blue)
    if len(rows) == 0:
        return None

    height, width = base_pixels.shape[0], base_pixels.shape[1]
    center_row = float(rows.mean())
    center_col = float(columns.mean())

    luminance = base_pixels[:, :, :3].mean(axis=2)
    grid_rows, grid_columns = np.ogrid[0:height, 0:width]
    distance = np.hypot(grid_rows - center_row, grid_columns - center_col)
    cap_mask = ((luminance < 0.13) | blue | (luminance > 0.82)) & (distance < 1200)
    cap_distances = distance[cap_mask]
    radius = float(np.percentile(cap_distances, 99.5)) * 1.03

    # Replacement colour: median of an annulus just outside the cap, i.e. the painted centre-cap
    # surface where it meets the polished lip.
    annulus = (distance >= radius * 1.02) & (distance <= radius * 1.25)
    replacement = np.median(base_pixels[annulus][:, :3], axis=0)

    disc = distance <= radius
    base_pixels[disc, 0] = replacement[0]
    base_pixels[disc, 1] = replacement[1]
    base_pixels[disc, 2] = replacement[2]

    region.update(
        {
            "centerRow": round(center_row, 1),
            "centerCol": round(center_col, 1),
            "radius": round(radius, 1),
            "baseColorPatched": True,
            "replacement": [round(float(value), 4) for value in replacement],
        }
    )
    return {"row": center_row, "column": center_col, "radius": radius}


def flatten_normal_disc(normal_pixels, centre, region):
    """Replace a disc in the NORMAL map with one flat, renormalised normal.

    The wheel centre cap is a flat painted surface, so the embossed BMW letters + roundel relief are
    not surface detail worth keeping: the whole disc is replaced by the median unit normal of the
    disc itself. A constant fill makes the removal measurable (the guarded region's deviation has
    zero spread) instead of relying on a threshold against the embossing depth.
    """
    height, width = normal_pixels.shape[0], normal_pixels.shape[1]
    grid_rows, grid_columns = np.ogrid[0:height, 0:width]
    distance = np.hypot(grid_rows - centre["row"], grid_columns - centre["column"])
    disc = distance <= centre["radius"]
    if not disc.any():
        # T65: `patched` is the composite flag consumed by the report; `normalPatched` stays as the
        # per-map fact the verifier reads. They must not disagree (the rim cap reported patched=false
        # in T55d even though this disc had been flattened).
        region["normalPatched"] = False
        region["patched"] = False
        return
    vectors = normal_pixels[disc][:, :3] * 2.0 - 1.0
    median = np.median(vectors, axis=0)
    length = float(np.linalg.norm(median))
    if length < 1e-6:
        median = np.array([0.0, 0.0, 1.0], dtype=np.float32)
    else:
        median = median / length
    normal_pixels[disc, 0] = median[0] * 0.5 + 0.5
    normal_pixels[disc, 1] = median[1] * 0.5 + 0.5
    normal_pixels[disc, 2] = median[2] * 0.5 + 0.5
    region["normalPatched"] = True
    # T65: set the composite map flag too. `flatten_normal_rects` already does this for the tyre;
    # the disc path only set `normalPatched`, so `build_texture_set` composed `patched=false` from a
    # normal entry whose `patched` was still false even though the shipped normal had been flattened.
    region["patched"] = True
    region["normalFill"] = [round(float(value), 4) for value in median]


def blank_tyre_sidewall(base_pixels, region):
    """Erase the sidewall lettering from the BASE colour, band by band.

    A rectangular fill would wipe the fine vertical ribbing that makes the sidewall read as rubber.
    Averaging each column across the band keeps that ribbing (it is vertically consistent) while
    removing the horizontal lettering, which occupies only a fraction of the band height.
    """
    for rect in region["rects"]:
        row_start, row_end = rect["rowStart"], rect["rowEnd"]
        col_start, col_end = rect["colStart"], rect["colEnd"]
        band = base_pixels[row_start:row_end, col_start:col_end, :3]
        column_median = np.median(band, axis=0)
        base_pixels[row_start:row_end, col_start:col_end, :3] = column_median
    region["baseColorPatched"] = True
    region["baseColorMethod"] = "per-column median of each band"
    return region


def flatten_encoded_bands(encoded, rects, source_size=4096):
    """Flatten the same bands in the FINAL 8-bit base colour, after AO is multiplied in.

    The source-space patch removes the lettering, but `compose_base_color` then multiplies the AO map
    (which is not patched) and box-downscales, so the shipped band still carries AO's vertical
    variation. That is why a column-spread gate on the shipped base colour measured 0.05–0.07 even
    though the letters were gone. Re-running the per-column median on the encoded band makes the
    shipped band vertically constant per column again, which is both the visual intent (a clean
    sidewall band) and a measurable claim for the verifier.
    """
    size = encoded.shape[1]
    scale = size / source_size
    for rect in rects:
        row_start = int(round(rect["rowStart"] * scale))
        row_end = min(size, int(round(rect["rowEnd"] * scale)))
        col_start = int(round(rect["colStart"] * scale))
        col_end = min(size, int(round(rect["colEnd"] * scale)))
        if row_end <= row_start:
            continue
        band = encoded[row_start:row_end, col_start:col_end, :3].astype(np.float32)
        column_median = np.median(band, axis=0)
        encoded[row_start:row_end, col_start:col_end, :3] = (column_median + 0.5).astype(np.uint8)
    return encoded


def flatten_normal_rects(normal_pixels, rects, target):
    """Erase the same sidewall lettering from the NORMAL map (T47's blocking finding).

    The tyre normal map embosses the Firestone wordmark, its shield and the warning text, so a
    base-colour-only patch left them readable in raking light. Each band is replaced by its own
    per-column median UNIT normal: the vertical ribbing survives (one value per column), the
    horizontal embossing does not, and the fill is a real unit vector rather than a flat (0.5,0.5,1)
    that would erase the sidewall's curvature along the band.
    """
    for rect in rects:
        row_start, row_end = rect["rowStart"], rect["rowEnd"]
        col_start, col_end = rect["colStart"], rect["colEnd"]
        band = normal_pixels[row_start:row_end, col_start:col_end, :3]
        vectors = band * 2.0 - 1.0
        median = np.median(vectors, axis=0)
        lengths = np.linalg.norm(median, axis=1, keepdims=True)
        lengths[lengths < 1e-6] = 1.0
        median = median / lengths
        normal_pixels[row_start:row_end, col_start:col_end, :3] = median[None, :, :] * 0.5 + 0.5
    target["patched"] = True
    target["method"] = "per-column median unit normal of each band"
    return target


def build_texture_set(name, spec, texture_index, output_directory, report, mark_texture=None):
    """Assemble base-colour (×AO), ORM, and normal PNGs for one material.

    When `mark_texture` is set, the mark regions listed in MARK_REGIONS for that material are
    rewritten in BOTH the base colour and the normal map before the maps are resized. The patched
    region and its source texture are reported so `07-verify.ts` can decode the shipped PNG *and the
    source PNG* and prove (a) the source really carried a mark and (b) the shipped bytes do not.
    """

    index = texture_index if spec.get("source_root") != "tank" else report["_steelTextureIndex"]

    def source(key):
        filename = spec.get(key)
        if not filename:
            return None
        path = index.get(filename)
        if not path:
            raise FileNotFoundError(f"[{name}] texture {filename} not found in {spec.get('source_root', 'the source tree')}")
        pixels, _width, _height = load_pixels(path)
        return pixels

    outputs = {}

    # The mark entry for this material, if any. Copy it so the report can carry per-map facts and the
    # pristine MARK_REGIONS definition stays reusable.
    mark = None
    if mark_texture is not None:
        mark_id = {"rim": "rim-cap", "tyre": "tyre-sidewall"}[mark_texture]
        template = next((entry for entry in MARK_REGIONS if entry["id"] == mark_id), None)
        if template is None:
            raise KeyError(f"[{name}] no MARK_REGIONS entry for {mark_texture}")
        mark = {
            "id": template["id"],
            "kind": template["kind"],
            "reason": template["reason"],
            "source": dict(template["source"]),
            "baseColor": {"texture": f"car-{name}-basecolor.png", "patched": False},
            "normal": {"texture": f"car-{name}-normal.png", "patched": False},
        }
        if "rects" in template:
            mark["rects"] = [dict(rect) for rect in template["rects"]]
        report["markRegions"].append(mark)

    # Base colour: the source multiplied AO into base colour with a Mix node, which glTF cannot
    # express; baking it into the colour map keeps the shading. The marks are painted out first so
    # the baked badge never reaches the texture.
    base = source("base")
    if base is not None:
        cap = None
        if mark is not None:
            if mark["kind"] == "disc":
                cap = blank_rim_cap(base, mark)
                mark["baseColor"]["patched"] = cap is not None
            else:
                blank_tyre_sidewall(base, mark)
                mark["baseColor"]["patched"] = True
        encoded = compose_base_color(base, source("ao"), spec["base_size"])
        if mark is not None and mark["kind"] == "rect":
            flatten_encoded_bands(encoded, mark["rects"])
        base_path = os.path.join(output_directory, f"car-{name}-basecolor.png")
        write_png(base_path, encoded)
        outputs["baseColor"] = base_path

    # ORM: R = occlusion, G = roughness, B = metallic — the glTF channel layout for both the
    # metallicRoughness and occlusion slots, so one texture serves both.
    ao = source("ao")
    roughness = source("roughness")
    metallic = source("metallic")
    if roughness is not None or metallic is not None or ao is not None:
        orm = compose_orm(ao, roughness, metallic, spec["orm_size"])
        orm_path = os.path.join(output_directory, f"car-{name}-orm.png")
        write_png(orm_path, orm)
        outputs["orm"] = orm_path

    # Normal map: resize then renormalise (a box filter shrinks the XY vector). The T47 finding was
    # that the tyre/rim NORMAL maps shipped the embossed marks, so they are flattened here with the
    # same measured regions used for the base colour.
    normal = source("normal")
    if normal is not None:
        if mark is not None:
            if mark["kind"] == "disc" and mark.get("radius"):
                flatten_normal_disc(normal, {"row": mark["centerRow"], "column": mark["centerCol"], "radius": mark["radius"]}, mark["normal"])
            elif mark["kind"] == "rect":
                flatten_normal_rects(normal, mark["rects"], mark["normal"])
        normal_path = os.path.join(output_directory, f"car-{name}-normal.png")
        write_png(normal_path, compose_normal(normal, spec["normal_size"]))
        outputs["normal"] = normal_path

    # The region is fully patched only when both shipped maps were rewritten.
    if mark is not None:
        mark["patched"] = bool(mark["baseColor"]["patched"] and mark["normal"]["patched"])
    return outputs


def build_emission(name, spec, texture_index, output_directory):
    """Write the emissive colour map for a lamp material."""
    source_path = texture_index.get(spec["emissive"])
    if not source_path:
        raise FileNotFoundError(f"[{name}] emissive texture {spec['emissive']} not found")
    pixels, _width, _height = load_pixels(source_path)
    path = os.path.join(output_directory, f"car-{name}-emissive.png")
    write_png(path, compose_emission(pixels, spec["size"]))
    return path


# --- material graph rebuild --------------------------------------------------------


def ensure_gltf_settings_group():
    """Return the `glTF Material Output` node group used to declare an occlusion map.

    Blender's glTF exporter only writes `occlusionTexture` when an image is wired into the
    `Occlusion` input of a node group with this exact name, so the group is created here.
    """
    group = bpy.data.node_groups.get("glTF Material Output")
    if group:
        return group
    group = bpy.data.node_groups.new("glTF Material Output", "ShaderNodeTree")
    group.interface.new_socket("Occlusion", in_out="INPUT", socket_type="NodeSocketFloat")
    group.interface.new_socket("Occlusion", in_out="OUTPUT", socket_type="NodeSocketFloat")
    return group


def load_image_node(nodes, path, colorspace):
    """Create an image texture node bound to a file, with the right colour space."""
    node = nodes.new("ShaderNodeTexImage")
    image = bpy.data.images.load(path, check_existing=False)
    image.colorspace_settings.name = colorspace
    image.name = os.path.basename(path)
    node.image = image
    node.name = os.path.splitext(os.path.basename(path))[0]
    return node


def rebuild_material(
    material,
    *,
    base_color,
    base_factor,
    orm,
    normal,
    emissive,
    metallic,
    roughness,
    alpha,
    blend,
    name,
    clearcoat=None,
):
    """Replace a material's node tree with a glTF-native Principled setup.

    Everything outside the Principled BSDF's texture/factor inputs (Glass BSDF, Mix Shader,
    ColorRamp fresnel, Mix of AO into base colour) is dropped because none of it survives a
    glTF round-trip; the visual equivalent has already been baked into the texture set.
    """
    material.use_nodes = True
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    nodes.clear()
    material.name = name
    material.surface_render_method = "BLENDED" if blend else "DITHERED"

    output = nodes.new("ShaderNodeOutputMaterial")
    output.location = (600, 0)
    principled = nodes.new("ShaderNodeBsdfPrincipled")
    principled.location = (200, 0)
    links.new(principled.outputs["BSDF"], output.inputs["Surface"])

    principled.inputs["Base Color"].default_value = (*base_factor, 1.0)
    principled.inputs["Metallic"].default_value = metallic
    principled.inputs["Roughness"].default_value = roughness
    principled.inputs["Alpha"].default_value = alpha
    if clearcoat is not None:
        # Clear coat carries the car-paint highlight that the source faked with a fresnel
        # ColorRamp; the exporter writes it as KHR_materials_clearcoat.
        principled.inputs["Coat Weight"].default_value = clearcoat
        principled.inputs["Coat Roughness"].default_value = 0.03
    # Emission strength is zero unless the material actually has an emissive map: Blender's
    # Principled emission colour defaults to white, so leaving the strength at 1.0 makes every
    # surface self-illuminate and the exporter writes emissiveFactor [1,1,1] for all of them.
    principled.inputs["Emission Strength"].default_value = 1.0 if emissive else 0.0

    if base_color:
        node = load_image_node(nodes, base_color, "sRGB")
        node.location = (-400, 250)
        links.new(node.outputs["Color"], principled.inputs["Base Color"])

    if orm:
        node = load_image_node(nodes, orm, "Non-Color")
        node.location = (-400, -200)
        separate = nodes.new("ShaderNodeSeparateColor")
        separate.location = (-100, -200)
        links.new(node.outputs["Color"], separate.inputs["Color"])
        # glTF metallicRoughness layout: G = roughness, B = metallic.
        links.new(separate.outputs["Green"], principled.inputs["Roughness"])
        links.new(separate.outputs["Blue"], principled.inputs["Metallic"])

        # Occlusion shares the same file, so the exporter emits one texture for both slots.
        settings = nodes.new("ShaderNodeGroup")
        settings.node_tree = ensure_gltf_settings_group()
        settings.location = (200, -420)
        links.new(node.outputs["Color"], settings.inputs["Occlusion"])

    if normal:
        node = load_image_node(nodes, normal, "Non-Color")
        node.location = (-400, -600)
        normal_map = nodes.new("ShaderNodeNormalMap")
        normal_map.location = (-100, -600)
        links.new(node.outputs["Color"], normal_map.inputs["Color"])
        links.new(normal_map.outputs["Normal"], principled.inputs["Normal"])

    if emissive:
        node = load_image_node(nodes, emissive, "sRGB")
        node.location = (-400, 500)
        links.new(node.outputs["Color"], principled.inputs["Emission Color"])
    return material


# --- scene surgery ----------------------------------------------------------------


def delete_object(name, report):
    """Remove an object by name if present, recording it in the report."""
    obj = bpy.data.objects.get(name)
    if obj:
        bpy.data.objects.remove(obj, do_unlink=True)
        report["droppedObjects"].append(name)


def strip_emblem_faces(body, report):
    """Remove every brand mark from the body without leaving holes.

    The emblems are six loose islands sharing one material whose textures carry the BMW roundel
    and "M3" lettering:
      * two 360-face roundels (bonnet nose, boot lid) that sit over recesses in the panel, and
      * four ~180-213-face lettering plates (front grille, boot, both side trims).
    Deleting a roundel leaves a visible hole, so the roundel islands are repainted. T51: they are
    repainted with the BODY PAINT material, not the blackout material — the blackout fill read as a
    black disc punched through the panel (the "badge delete" blank looked like a hole in the boot and
    bonnet renders). Body paint is an untextured flat colour, so the repainted relief blends into the
    panel. The lettering plates sit on top of solid panels and are deleted outright — repainting them
    would leave red "M3" lettering readable as a mark, which is exactly what the first pass did.
    """
    slot_names = [slot.material.name if slot.material else None for slot in body.material_slots]
    if "BMW_E30_M3_EMBLEMS" not in slot_names:
        report["emblemRemoval"] = "material not present"
        return
    emblem_slot = slot_names.index("BMW_E30_M3_EMBLEMS")
    # Paint, not blackout: the roundel islands are raised relief over the panel, and a black fill
    # turns that relief into a hole. See the docstring.
    paint_slot = slot_names.index("BMW_E30_M3_PAINT")

    mesh = body.data
    bm = bmesh.new()
    bm.from_mesh(mesh)
    bm.faces.ensure_lookup_table()

    # Group the emblem faces into connected islands so "roundel" and "lettering" can be told apart
    # by size instead of by hand-picked coordinates (which drift if the source is re-exported).
    emblem_faces = [face for face in bm.faces if face.material_index == emblem_slot]
    visited = set()
    islands = []
    for face in emblem_faces:
        if face in visited:
            continue
        stack = [face]
        island = []
        visited.add(face)
        while stack:
            current = stack.pop()
            island.append(current)
            for edge in current.edges:
                for neighbour in edge.link_faces:
                    if neighbour.material_index == emblem_slot and neighbour not in visited:
                        visited.add(neighbour)
                        stack.append(neighbour)
        islands.append(island)

    roundel_threshold = 300  # 360-face roundels vs 181-213-face lettering plates
    deleted_faces = 0
    repainted_faces = 0
    for island in islands:
        if len(island) >= roundel_threshold:
            for face in island:
                face.material_index = paint_slot
                repainted_faces += 1
        else:
            bmesh.ops.delete(bm, geom=island, context="FACES")
            deleted_faces += 1 if island else 0
            deleted_faces += len(island) - 1 if island else 0

    bm.to_mesh(mesh)
    bm.free()

    # Drop the now-empty slot and shift every later polygon index down by one.
    mesh.materials.pop(index=emblem_slot)
    for polygon in mesh.polygons:
        if polygon.material_index > emblem_slot:
            polygon.material_index -= 1
    mesh.update()

    report["emblemRemoval"] = {
        "islands": sorted((len(island) for island in islands), reverse=True),
        "roundelsRepaintedPaint": repainted_faces,
        "letteringFacesDeleted": deleted_faces,
        "materialSlot": emblem_slot,
        "trianglesAfter": sum(1 for _ in mesh.loop_triangles),
    }


def apply_transform(objects):
    """Apply location/rotation/scale so mesh coordinates become the object's local space."""
    bpy.ops.object.select_all(action="DESELECT")
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)


def join_objects(objects, name):
    """Join a list of objects into one mesh object and rename it."""
    bpy.ops.object.select_all(action="DESELECT")
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    bpy.ops.object.join()
    joined = bpy.context.view_layer.objects.active
    joined.name = name
    joined.data.name = name
    return joined


def triangulate(obj, report):
    """Triangulate a mesh in place.

    Required before export: Blender's glTF exporter can only generate TANGENT data for
    tris/quads, and the body carries ngons around the wheel arches and window frames. Without
    this the body exports with no tangents and its normal maps shade incorrectly.
    """
    before = len(obj.data.polygons)
    bm = bmesh.new()
    bm.from_mesh(obj.data)
    bmesh.ops.triangulate(bm, faces=bm.faces[:], quad_method="BEAUTY", ngon_method="BEAUTY")
    bm.to_mesh(obj.data)
    bm.free()
    obj.data.update()
    report.setdefault("triangulated", []).append(
        {"object": obj.name, "polygonsBefore": before, "polygonsAfter": len(obj.data.polygons)}
    )


def make_quaternion_axis(axis, angle):
    """Quaternion (w, x, y, z) for a rotation of `angle` radians about a unit axis."""
    sine = math.sin(angle / 2)
    return (math.cos(angle / 2), axis[0] * sine, axis[1] * sine, axis[2] * sine)


def add_clip(obj, clip_name, frames, values, fps, report):
    """Author one object animation clip and park it on a named NLA track.

    NLA tracks are used (instead of a bare active action) because the exporter's
    `NLA_TRACKS` mode names each glTF animation after its track, which gives stable clip ids
    (`spin`, `steer`) regardless of Blender's action naming.
    """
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


def export_glb(path, objects, report, label):
    """Export the selected objects as a self-contained GLB with tangents and clips."""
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
        # Extras are disabled on purpose: the source scene carries megabytes of third-party
        # authoring-tool state (uvpm3/zen_uv/ZenBBQ metadata) that must not leak into the asset.
        export_extras=False,
        export_animations=True,
        export_animation_mode="NLA_TRACKS",
        export_bake_animation=False,
        # Key optimization is off on purpose: collapsing a full-turn quaternion clip to its
        # endpoints turns a 360-degree turret traverse into a static pose, which is exactly the
        # T40 "metadata says 360 but the clip is not" defect.
        export_optimize_animation_size=False,
        export_skins=False,
        export_morph=False,
        export_def_bones=False,
        export_hierarchy_flatten_objs=False,
        export_import_convert_lighting_mode="SPEC",
    )
    report["exports"].append({"label": label, "path": path, "objects": [obj.name for obj in objects], "bytes": os.path.getsize(path)})


# --- main -------------------------------------------------------------------------


def main():
    argv = sys.argv
    args = argv[argv.index("--") + 1 :]
    if len(args) < 6:
        raise SystemExit(
            "usage: car_split.py -- <blend> <textureRoot> <outDir> <texDir> <reportPath> <steelTextureRoot>"
        )
    blend_path, texture_root, out_dir, tex_dir, report_path, steel_texture_root = args[:6]
    os.makedirs(out_dir, exist_ok=True)
    os.makedirs(tex_dir, exist_ok=True)

    report = {
        "source": blend_path,
        "blenderVersion": bpy.app.version_string,
        "droppedObjects": [],
        "clips": [],
        "exports": [],
        "textures": {},
        "materials": [],
        "markRegions": [],
        "notes": [],
    }

    # CC0 steel maps (ambientCG) replace the source's Polestar-derived brake textures.
    report["_steelTextureIndex"] = index_textures(steel_texture_root)

    bpy.ops.wm.open_mainfile(filepath=blend_path)
    scene = bpy.context.scene
    # 24 fps keeps clip durations exact integers in frames (24 frames = 1.0 s).
    scene.render.fps = 24
    scene.render.fps_base = 1.0

    # 1. Drop content that must never reach a runtime asset.
    for name in ["SCENE", "Starlight Sun", "Camera.001"]:
        delete_object(name, report)
    # Brembo logo planes (trademark, and they are single-quad decals).
    for obj in list(bpy.data.objects):
        if obj.name.startswith("Logo_Plane"):
            delete_object(obj.name, report)

    # 2. Pull the wheel part objects out of the scene before any body surgery, so the
    #    body/emblem pass cannot touch them. The rear-left set (".003" suffix) is used
    #    because rear wheels have zero steering rotation in the source.
    wheel_part_names = ["BMW_E30_M3_RIM.003", "BMW_E30_M3_TIRE.003", "Brake_disc.003", "Brembo_Calipers.003"]
    wheel_parts = [bpy.data.objects[name] for name in wheel_part_names]
    wheel_centre_blender = Vector((-0.70945, 1.24086, 0.31069))

    # 3. Re-pivot the wheel to its axle centre and bake the offsets into the mesh.
    for obj in wheel_parts:
        obj.matrix_world = Matrix.Translation(-wheel_centre_blender) @ obj.matrix_world
    apply_transform(wheel_parts)
    caliper = wheel_parts[3]
    caliper.name = "car-brake-caliper"
    caliper.data.name = "car-brake-caliper"
    spin_mesh = join_objects(wheel_parts[:3], "car-wheel-spin")

    # 4. Body surgery: remove the four remaining wheel sets, lamps/cameras, and emblems.
    for obj in list(bpy.data.objects):
        if obj.type in {"LIGHT", "CAMERA", "EMPTY"}:
            delete_object(obj.name, report)
    body = bpy.data.objects["BMW_E30_M3_BODY"]
    for obj in list(bpy.data.objects):
        if obj is body or obj is spin_mesh or obj is caliper:
            continue
        delete_object(obj.name, report)

    strip_emblem_faces(body, report)

    # Everything is exported triangulated: the glTF exporter can only generate tangents for
    # tris/quads, and the body carries ngons around the arches, window frames, and grilles.
    triangulate(spin_mesh, report)
    triangulate(caliper, report)
    triangulate(body, report)

    # Ground normalisation: the tyre's lowest point sits 0.91 mm below z=0 in the source
    # (tyre local z spans ±0.3116 while the axle sits at 0.31069). Shift the body so the
    # contact patch lands exactly on y=0 once the wheel is instanced at y = radius.
    wheel_radius = 0.3116
    ground_shift = wheel_radius - wheel_centre_blender.z
    for vertex in body.data.vertices:
        vertex.co.z += ground_shift
    body.data.update()
    body.name = "car-body"
    body.data.name = "car-body"
    report["groundShift"] = round(ground_shift, 6)
    report["wheelRadius"] = wheel_radius

    # 5. Rebuild textures and materials.
    texture_index = index_textures(texture_root)
    report["textureSourceCount"] = len(texture_index)

    built = {}
    for name, spec in TEXTURE_SETS.items():
        built[name] = build_texture_set(
            name,
            spec,
            texture_index,
            tex_dir,
            report,
            mark_texture=name if name in ("rim", "tyre") else None,
        )
        report["textures"][name] = {key: os.path.basename(value) for key, value in built[name].items()}
    emission = {}
    for name, spec in EMISSION_SETS.items():
        emission[name] = build_emission(name, spec, texture_index, tex_dir)
        report["textures"][name] = {"emissive": os.path.basename(emission[name])}

    # Material rebuilds. Factors come from the source Principled values, except where the
    # source value was physically implausible for the surface (car paint with metallic 1.0
    # and roughness 0.85, glass faked with a Glass BSDF that glTF cannot express).
    rebuild_material(
        bpy.data.materials["BMW_E30_M3_RIM"],
        base_color=built["rim"].get("baseColor"),
        base_factor=(1.0, 1.0, 1.0),
        orm=built["rim"].get("orm"),
        normal=built["rim"].get("normal"),
        emissive=None,
        metallic=1.0,
        roughness=0.5,
        alpha=1.0,
        blend=False,
        name="wheel-rim",
    )
    rebuild_material(
        bpy.data.materials["BMW_E30_M3_TIRE"],
        base_color=built["tyre"].get("baseColor"),
        base_factor=(1.0, 1.0, 1.0),
        orm=built["tyre"].get("orm"),
        normal=built["tyre"].get("normal"),
        emissive=None,
        metallic=0.0,
        roughness=0.75,
        alpha=1.0,
        blend=False,
        name="wheel-tyre",
    )
    rebuild_material(
        bpy.data.materials["Brake_Disc"],
        base_color=built["steel"].get("baseColor"),
        base_factor=(1.0, 1.0, 1.0),
        orm=built["steel"].get("orm"),
        normal=built["steel"].get("normal"),
        emissive=None,
        metallic=1.0,
        roughness=0.42,
        alpha=1.0,
        blend=False,
        name="wheel-brake-disc",
    )
    # The caliper keeps its source geometry but loses its baked texture: that map came from the
    # author's separate Polestar project, so it is replaced with a plain painted red material.
    rebuild_material(
        bpy.data.materials["Brembo_Calipers"],
        base_color=None,
        base_factor=(0.42, 0.018, 0.014),
        orm=None,
        normal=None,
        emissive=None,
        metallic=0.0,
        roughness=0.32,
        alpha=1.0,
        blend=False,
        name="wheel-brake-caliper",
    )
    rebuild_material(
        bpy.data.materials["BMW_E30_M3_LENS"],
        base_color=built["lens"].get("baseColor"),
        base_factor=(1.0, 1.0, 1.0),
        orm=None,
        normal=built["lens"].get("normal"),
        emissive=None,
        metallic=0.0,
        roughness=0.08,
        alpha=0.45,
        blend=True,
        name="car-lens",
    )
    rebuild_material(
        bpy.data.materials["BMW_E30_M3_HEADLIGHT_REFLECTOR"],
        base_color=None,
        base_factor=(0.05, 0.05, 0.05),
        orm=None,
        normal=None,
        emissive=emission["headlight"],
        metallic=1.0,
        roughness=0.3,
        alpha=1.0,
        blend=False,
        name="car-headlight-reflector",
    )
    rebuild_material(
        bpy.data.materials["BMW_E30_M3_TAILLIGHT_REFLECTOR"],
        base_color=None,
        base_factor=(0.08, 0.01, 0.01),
        orm=None,
        normal=None,
        emissive=emission["taillight"],
        metallic=0.6,
        roughness=0.25,
        alpha=1.0,
        blend=False,
        name="car-taillight-reflector",
    )
    rebuild_material(
        bpy.data.materials["BMW_E30_M3_WINDOWS"],
        base_color=None,
        base_factor=(0.015, 0.018, 0.02),
        orm=None,
        normal=None,
        emissive=None,
        metallic=0.0,
        roughness=0.04,
        alpha=0.72,
        blend=True,
        name="car-glass",
    )
    rebuild_material(
        bpy.data.materials["BMW_E30_M3_PAINT"],
        base_color=None,
        base_factor=(0.36, 0.015, 0.012),
        orm=None,
        normal=None,
        emissive=None,
        metallic=0.0,
        roughness=0.32,
        alpha=1.0,
        blend=False,
        name="car-paint",
        clearcoat=1.0,
    )
    rebuild_material(
        bpy.data.materials["BMW_E30_M3_CHROME"],
        base_color=None,
        base_factor=(0.285, 0.285, 0.285),
        orm=None,
        normal=None,
        emissive=None,
        metallic=1.0,
        roughness=0.2,
        alpha=1.0,
        blend=False,
        name="car-chrome",
    )
    rebuild_material(
        bpy.data.materials["BMW_E30_M3_PLASTIC"],
        base_color=None,
        base_factor=(0.012, 0.012, 0.012),
        orm=None,
        normal=None,
        emissive=None,
        metallic=0.0,
        roughness=0.35,
        alpha=1.0,
        blend=False,
        name="car-plastic",
    )
    rebuild_material(
        bpy.data.materials["BMW_E30_M3_BLACKOUT"],
        base_color=None,
        base_factor=(0.008, 0.008, 0.008),
        orm=None,
        normal=None,
        emissive=None,
        metallic=0.0,
        roughness=0.9,
        alpha=1.0,
        blend=False,
        name="car-blackout",
    )
    rebuild_material(
        bpy.data.materials["BMW_E30_M3_SIDE_MIRROR"],
        base_color=None,
        base_factor=(0.62, 0.62, 0.62),
        orm=None,
        normal=None,
        emissive=None,
        metallic=1.0,
        roughness=0.2,
        alpha=1.0,
        blend=False,
        name="car-mirror",
    )

    # Emblem material is gone with its faces; drop it if it survived.
    emblem_material = bpy.data.materials.get("BMW_E30_M3_EMBLEMS")
    if emblem_material:
        bpy.data.materials.remove(emblem_material)

    report["materials"] = [
        {
            "name": material.name,
            "alphaMode": material.surface_render_method,
            "images": [
                node.image.name
                for node in material.node_tree.nodes
                if node.bl_idname == "ShaderNodeTexImage" and node.image
            ],
        }
        for material in bpy.data.materials
        if material.users > 0
    ]

    # 6. Animation clips on the wheel assembly.
    steer_empty = bpy.data.objects.new("car-wheel-steer", None)
    bpy.context.scene.collection.objects.link(steer_empty)
    root_empty = bpy.data.objects.new("car-wheel", None)
    bpy.context.scene.collection.objects.link(root_empty)

    # Hierarchy: car-wheel → car-wheel-steer → (car-wheel-spin, car-brake-caliper).
    spin_mesh.parent = steer_empty
    caliper.parent = steer_empty
    steer_empty.parent = root_empty
    # Empty display size is irrelevant to the export but keeps the scene readable.
    root_empty.empty_display_size = 0.05
    steer_empty.empty_display_size = 0.05

    fps = scene.render.fps
    spin_frames = [0, 6, 12, 18, 24]
    spin_values = [make_quaternion_axis((1, 0, 0), math.radians(angle)) for angle in (0, 90, 180, 270, 360)]
    add_clip(spin_mesh, "spin", spin_frames, spin_values, fps, report)
    # Reverse spin is an AUTHORED clip, not a per-instance "direction: -1" flag: the cinematic
    # schema addresses animation by clip index and has no direction field, and left-side wheels are
    # the same asset yawed 180 degrees, so the same local rotation reads backwards in world space.
    spin_reverse_values = [
        make_quaternion_axis((1, 0, 0), math.radians(angle)) for angle in (0, -90, -180, -270, -360)
    ]
    add_clip(spin_mesh, "spin-reverse", spin_frames, spin_reverse_values, fps, report)

    steer_frames = [0, 12, 24, 36, 48]
    # The clip starts at the centred position so the node's rest transform is identity: the
    # exporter resolves each node's base TRS from the evaluated pose at the current frame, and
    # a clip that began at −20° would bake that angle into the node and rotate the component's
    # rest bounds off the axle axis.
    steer_values = [make_quaternion_axis((0, 0, 1), math.radians(angle)) for angle in (0, -20, 0, 20, 0)]
    add_clip(steer_empty, "steer", steer_frames, steer_values, fps, report)

    # Reset the animated objects to their rest transform before exporting: the resolver
    # writes each node's base TRS from the object's current state, and leaving the last
    # keyframed value there would bake a 20° steering angle (and a spun wheel) into the node
    # transform, shifting the component's rest bounds and its instancing pivot.
    spin_mesh.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
    steer_empty.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
    scene.frame_set(0)

    # 7. Export. The wheel is exported first so its NLA tracks are on clean objects.
    export_glb(os.path.join(out_dir, "car-wheel.glb"), [root_empty, steer_empty, spin_mesh, caliper], report, "car-wheel")
    export_glb(os.path.join(out_dir, "car-body.glb"), [body], report, "car-body")

    # Wheels are instanced four times; the left side is the same asset yawed 180° so the
    # brake disc and caliper face inboard, exactly like a real corner assembly.
    # The extracted wheel is the source's rear-RIGHT corner, whose brake disc sits on its −X side
    # (outboard for a right-hand wheel). So the −X placements keep yaw 0 and the +X placements are
    # yawed 180°; the yaw also flips the spin sense, hence the −1 direction on the +X side.
    # In glTF axes +X is the vehicle's left.
    report["wheelInstances"] = [
        {"id": "wheel-front-left", "position": [0.69729, wheel_radius, 1.35025], "yawDegrees": 180, "spinDirection": -1, "steer": True},
        {"id": "wheel-front-right", "position": [-0.69729, wheel_radius, 1.35025], "yawDegrees": 0, "spinDirection": 1, "steer": True},
        {"id": "wheel-rear-left", "position": [0.70945, wheel_radius, -1.24086], "yawDegrees": 180, "spinDirection": -1, "steer": False},
        {"id": "wheel-rear-right", "position": [-0.70945, wheel_radius, -1.24086], "yawDegrees": 0, "spinDirection": 1, "steer": False},
    ]

    # Structural component description consumed by the TypeScript descriptor stage. Blade facts
    # (which nodes, which clips, which pivot) live here; semantics (roles, groups, runtime
    # parameters, provenance) are added in TypeScript.
    report["components"] = [
        {
            "id": "car-body",
            "label": "BMW E30 M3 body shell (de-badged)",
            "assetFile": "car-body.glb",
            "origin": "vehicle",
            "pivot": [0.0, 0.0, 0.0],
            "nodes": ["car-body"],
            "clips": [],
        },
        {
            "id": "car-wheel",
            "label": "Wheel assembly: rim, tyre, brake disc (spinning) + caliper (static)",
            "assetFile": "car-wheel.glb",
            "origin": "axle",
            "pivot": [0.0, wheel_radius, 0.0],
            "radiusMeters": wheel_radius,
            "nodes": ["car-wheel", "car-wheel-steer", "car-wheel-spin", "car-brake-caliper"],
            "clips": [
                {"id": "spin", "index": 0, "node": "car-wheel-spin", "durationSeconds": 1.0, "loop": "loop"},
                {"id": "spin-reverse", "index": 1, "node": "car-wheel-spin", "durationSeconds": 1.0, "loop": "loop"},
                # `drive-steer` / `drive-steer-reverse` are synthesised after export by merging the spin
                # channel with the steer channel (see src/clips.ts): the Blender exporter cannot emit one
                # glTF animation whose channels target two different objects.
                {"id": "drive-steer", "index": 2, "node": "car-wheel-spin", "durationSeconds": 2.0, "loop": "loop"},
                {"id": "drive-steer-reverse", "index": 3, "node": "car-wheel-spin", "durationSeconds": 2.0, "loop": "loop"},
                {"id": "steer", "index": 4, "node": "car-wheel-steer", "durationSeconds": 2.0, "loop": "loop"},
            ],
        },
    ]

    report["instances"] = [
        {
            "id": "car-body",
            "component": "car-body",
            "parent": None,
            "translation": [0.0, 0.0, 0.0],
            "yawDegrees": 0.0,
            "scale": [1.0, 1.0, 1.0],
            "spinDirection": 1,
            "tags": ["body"],
        }
    ] + [
        {
            "id": instance["id"],
            "component": "car-wheel",
            "parent": None,
            "translation": instance["position"],
            "yawDegrees": instance["yawDegrees"],
            "scale": [1.0, 1.0, 1.0],
            "spinDirection": instance["spinDirection"],
            "tags": ["wheel"] + (["steering"] if instance["steer"] else []),
        }
        for instance in report["wheelInstances"]
    ]

    report["hierarchy"] = {
        "car-wheel": {"children": ["car-wheel-steer"], "animated": False},
        "car-wheel-steer": {"children": ["car-wheel-spin", "car-brake-caliper"], "clip": "steer"},
        "car-wheel-spin": {"children": [], "clip": "spin"},
        "car-brake-caliper": {"children": [], "clip": None},
        "car-body": {"children": [], "clip": None},
    }

    # Texture budget per component, so the report can state the wheel's real cost.
    report["textureBudget"] = {}
    for label, filename in (("car-body", "car-body.glb"), ("car-wheel", "car-wheel.glb")):
        path = os.path.join(out_dir, filename)
        report["textureBudget"][label] = {"assetFile": filename, "bytes": os.path.getsize(path)}

    with open(report_path, "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=2)
    print(f"[car_split] wrote {report_path}")


main()
