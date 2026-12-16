"""
Decimate one CC0 source asset to a real-time triangle budget and export a GLB
(T38 environment pipeline).

Input is a Poly Haven glTF download (a production scene with LODs, multiple
variants, empties and several materials). The stage:

  1. imports the .gltf into an empty scene,
  2. picks one representation — one content variant, then its smallest LOD level
     that still carries ~4x the target budget (see `pick_representation`),
  3. joins them, applies transforms, grounds the asset (min Z = 0, centred in XY),
  4. collapses to the recipe's triangle budget with Blender's Decimate modifier
     (preserving UVs), triangulates, and recalculates normals,
  5. sets the material alpha mode the runtime expects (MASK cutout for foliage),
  6. exports a self-contained GLB (embedded JPEG textures, tangents on) and writes
     a build report with source/target/actual triangle counts and metres.

Measured metres are the contract the assembly descriptor uses: the exported GLB is
re-inspected by `lib/glb.ts`, so a wrong scale here fails the pipeline instead of
shipping silently.

Run via the pipeline (isolated HOME/XDG/TMPDIR):
    blender --background --factory-startup --python-exit-code 1 \
        --python scripts/decimate_asset.py -- --spec <build.json>
"""

import json
import os
import re
import sys

import bpy
import mathutils


def read_spec():
    argv = sys.argv
    if "--" not in argv:
        raise SystemExit("decimate_asset.py: no -- arguments")
    args = argv[argv.index("--") + 1:]
    with open(args[args.index("--spec") + 1], "r", encoding="utf-8") as handle:
        return json.load(handle)


def mesh_triangles(obj):
    mesh = obj.data
    return sum(max(0, len(polygon.vertices) - 2) for polygon in mesh.polygons)



def parse_tokens(name):
    """`fir_tree_01_b_LOD0` -> ('b', 0); `grass_bermuda_01_medium_a` -> (None, None)."""
    match = re.search(r"_([a-z])_lod(\d+)$", name.lower())
    if match:
        return match.group(1), int(match.group(2))
    return None, None


def pick_representation(mesh_objects, target_triangles, report, variant_pattern=None, variant_mode='auto'):
    """
    Choose which meshes represent the asset.

    Poly Haven exports mix two orthogonal structures:
      - content variants (`fir_tree_01_a_LOD0`, `..._b_LOD0`, ...): several scans of
        the same species that all sit at the origin — joining them stacks trees;
      - LOD levels (`_LOD0.._LODn`): several detail levels of one asset — joining
        them flattens every level into one blob.

    Rule: pick one variant (alphabetically first, or a recipe `variantPattern`), then
    its smallest LOD that still carries ~4x the target budget. That keeps silhouette
    detail for the collapse pass while making the decimate step far cheaper than
    starting from the 17 M-triangle LOD0 of a pine.
    """
    if variant_mode == "largest":
        heaviest = max(mesh_objects, key=mesh_triangles)
        report["representation"] = {"mode": f"largest:{heaviest.name}", "kept": [heaviest.name], "variants": [obj.name for obj in mesh_objects]}
        return [heaviest]
    if variant_pattern:
        matched = [obj for obj in mesh_objects if variant_pattern in obj.name]
        if matched:
            mesh_objects = matched
        else:
            report.setdefault("warnings", []).append(f"variantPattern {variant_pattern!r} matched no object; using all meshes")

    parsed = [(obj, *parse_tokens(obj.name)) for obj in mesh_objects]
    has_lod = any(lod is not None for _, _, lod in parsed)
    if has_lod:
        variants = sorted({variant for _, variant, lod in parsed if lod is not None and variant is not None})
        # A single-variant file names its LODs without a letter; only real multi-variant
        # files need a choice.
        chosen_variant = variants[0] if len(variants) > 1 else variants[0] if variants else None
        candidates = [
            (lod, obj)
            for obj, variant, lod in parsed
            if lod is not None and (chosen_variant is None or variant == chosen_variant)
        ]
        by_lod = {}
        for lod, obj in candidates:
            by_lod.setdefault(lod, []).append(obj)
        prefer = max(1, int(target_triangles * 4))
        levels = []
        for lod, objects in sorted(by_lod.items()):
            levels.append((lod, sum(mesh_triangles(obj) for obj in objects), objects))
        chosen = next((entry for entry in levels if entry[1] >= prefer), levels[-1])
        report["representation"] = {
            "mode": f"variant:{chosen_variant or '-'}/lod{chosen[0]}",
            "kept": [obj.name for obj in chosen[2]],
            "variants": variants,
            "lodTriangles": {f"lod{lod}": triangles for lod, triangles, _ in levels},
        }
        return chosen[2]

    mode = "all-mesh-objects" if variant_pattern is None else f"pattern:{variant_pattern}"
    report["representation"] = {"mode": mode, "kept": [obj.name for obj in mesh_objects], "lodObjects": 0}
    return mesh_objects


def join_objects(objects):
    """Join into the first object. Selected + active is the only reliable API path."""
    bpy.ops.object.select_all(action="DESELECT")
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    if len(objects) > 1:
        bpy.ops.object.join()
    return bpy.context.view_layer.objects.active


def apply_transform(obj):
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)


def ground_and_centre(obj, scale_to_metres):
    """Uniform scale (optional), then centre XY and put the lowest point on Z=0."""
    if scale_to_metres is not None and scale_to_metres > 0:
        obj.scale = (scale_to_metres, scale_to_metres, scale_to_metres)
        apply_transform(obj)
    corners = [obj.matrix_world @ mathutils.Vector(corner) for corner in obj.bound_box]
    min_z = min(corner.z for corner in corners)
    centre_x = (min(corner.x for corner in corners) + max(corner.x for corner in corners)) / 2
    centre_y = (min(corner.y for corner in corners) + max(corner.y for corner in corners)) / 2
    obj.location = (obj.location.x - centre_x, obj.location.y - centre_y, obj.location.z - min_z)
    apply_transform(obj)


def decimate(obj, target_triangles, report):
    current = mesh_triangles(obj)
    report["sourceTrianglesAfterRepresentation"] = current
    if current <= target_triangles:
        report["decimate"] = {"applied": False, "reason": "source already at or below target", "ratio": 1.0}
        return
    ratio = max(1e-6, target_triangles / current)
    modifier = obj.modifiers.new(name="T38Decimate", type="DECIMATE")
    modifier.decimate_type = "COLLAPSE"
    modifier.ratio = ratio
    # Triangulate inside the modifier so the collapse cannot leave n-gons whose
    # planar triangulation would add triangles after the fact.
    modifier.use_collapse_triangulate = True
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.modifier_apply(modifier=modifier.name)
    report["decimate"] = {"applied": True, "ratio": round(ratio, 6), "before": current, "after": mesh_triangles(obj)}


def ensure_triangles_and_normals(obj):
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.quads_convert_to_tris(quad_method="BEAUTY", ngon_method="BEAUTY")
    bpy.ops.mesh.normals_make_consistent(inside=False)
    bpy.ops.object.mode_set(mode="OBJECT")
    # Smooth shading everywhere except foliage cards, which keep their authored look;
    # the exporter writes per-vertex normals either way.
    bpy.ops.object.shade_smooth()


def alpha_image_node(material, principled):
    """
    The image whose alpha carries foliage coverage.

    Poly Haven foliage puts the cutout in the base-colour texture's alpha channel, so
    the search starts at Base Color and walks back through the one mix node a source
    material may use. Returns None when the material has no alpha-bearing texture.
    """
    if not principled.inputs["Base Color"].is_linked:
        return None
    node = principled.inputs["Base Color"].links[0].from_node
    for _ in range(4):
        if node.type == "TEX_IMAGE":
            return node if node.image is not None and node.image.channels > 3 else None
        following = None
        for socket in node.inputs:
            if socket.is_linked and socket.type in {"RGBA", "VECTOR"}:
                following = socket.links[0].from_node
                break
        if following is None:
            return None
        node = following
    return None


def force_alpha_mask(material, principled):
    """
    Wire an explicit alpha clip into the node tree.

    Blender 4.5's glTF exporter no longer reads `blend_method`; it *detects* the clip
    from the nodes and otherwise writes BLEND (search_node_tree.py
    `gather_alpha_info`/`detect_alpha_clip`: a Math ROUND node maps to
    alphaMode=MASK, alphaCutoff=0.5). The T38 exports relied on `blend_method`, which
    is why grass/leaves shipped BLEND — so the clip is authored as a real node.
    """
    tree = material.node_tree
    nodes = tree.nodes
    links = tree.links
    alpha_input = principled.inputs["Alpha"]
    if alpha_input.is_linked:
        upstream = alpha_input.links[0].from_node
        if upstream.type == "MATH" and upstream.operation in {"ROUND", "GREATER_THAN", "LESS_THAN"}:
            return True
    image = alpha_image_node(material, principled)
    if image is None:
        return False
    for link in list(alpha_input.links):
        links.remove(link)
    clip = nodes.new("ShaderNodeMath")
    clip.operation = "ROUND"
    clip.location = (principled.location.x - 260, principled.location.y - 180)
    links.new(image.outputs["Alpha"], clip.inputs[0])
    links.new(clip.outputs[0], alpha_input)
    return True


def configure_materials(obj, alpha_mode, keep_normal_map, report):
    rows = []
    for slot_index, slot in enumerate(obj.material_slots):
        material = slot.material
        if material is None:
            continue
        # Backface culling is deliberately NOT forced: Poly Haven foliage ships
        # `doubleSided: true` cards, and culling them would punch holes in every
        # grass/fern/shrub instance.
        if hasattr(material, "surface_render_method"):
            material.surface_render_method = "BLENDED" if alpha_mode == "BLEND" else "DITHERED"
        if hasattr(material, "blend_method"):
            # Foliage cards/textures must be MASK in the shipped GLB; BLEND sorts badly
            # and OPAQUE draws the card rectangles.
            material.blend_method = "CLIP" if alpha_mode == "MASK" else "OPAQUE"
        for threshold_name in ("alpha_threshold", "alpha_cutoff"):
            if hasattr(material, threshold_name):
                setattr(material, threshold_name, 0.5)
        if alpha_mode == "MASK" and hasattr(material, "use_transparent_shadow"):
            material.use_transparent_shadow = True

        if material.use_nodes and material.node_tree is not None:
            nodes = material.node_tree.nodes
            removed = []
            if not keep_normal_map:
                # Scatter LODs sit at 0.3-1.5 m on screen: the tangent-space normal
                # detail is invisible and the texture bytes would dominate the file.
                for node in list(nodes):
                    if node.type == "NORMAL_MAP":
                        for link in list(node.inputs["Color"].links):
                            material.node_tree.links.remove(link)
                        nodes.remove(node)
                        removed.append("normal-map")
            # The glTF exporter needs a Principled BSDF to write metallic/roughness;
            # Poly Haven imports provide one, so only record what was found.
            principled = next((node for node in nodes if node.type == "BSDF_PRINCIPLED"), None)
            if alpha_mode == "MASK" and principled is not None:
                if force_alpha_mask(material, principled):
                    removed.append("alpha-clip")
                else:
                    removed.append("alpha-clip-missing-texture")
            rows.append({"slot": slot_index, "material": material.name, "removed": removed, "principled": principled is not None})
        report["materials"] = rows
    return report


def resize_images(tier, report):
    """
    Enforce the texture tier: every imported image is scaled to `tier` on its long
    edge and re-packed, so the shipped GLB carries the tier rather than the source.

    A no-op tier would be a silent VRAM leak: the T38 pipeline declared
    `maxTextureSize` but never passed it, and 2K maps shipped on 900-triangle scatter
    props (1.53 GB of scene VRAM). The build report records every scale so the
    evidence document can prove the tier was applied.
    """
    if tier is None:
        report["resizedImages"] = []
        return
    rows = []
    for image in bpy.data.images:
        if image.size[0] == 0 or image.size[1] == 0:
            continue
        longest = max(image.size[0], image.size[1])
        if longest <= tier:
            continue
        factor = tier / longest
        target = (max(1, int(image.size[0] * factor)), max(1, int(image.size[1] * factor)))
        before = list(image.size)
        image.scale(target[0], target[1])
        image.pack()
        rows.append({"image": image.name, "from": before, "to": list(image.size)})
    report["resizedImages"] = rows


def main():
    spec = read_spec()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    report = {
        "component": spec["component"],
        "scene": spec["scene"],
        "input": spec["input"]["gltf"],
        "blender": bpy.app.version_string,
    }
    if not os.path.exists(spec["input"]["gltf"]):
        raise SystemExit(f"decimate_asset.py: missing {spec['input']['gltf']}")
    bpy.ops.import_scene.gltf(filepath=spec["input"]["gltf"])

    mesh_objects = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
    if not mesh_objects:
        raise SystemExit(f"decimate_asset.py: no mesh objects in {spec['input']['gltf']}")
    report["importedObjects"] = len(bpy.context.scene.objects)
    report["importedMeshObjects"] = len(mesh_objects)
    report["sourceTriangles"] = sum(mesh_triangles(obj) for obj in mesh_objects)

    kept = pick_representation(mesh_objects, spec["targetTriangles"], report, spec.get("variantPattern"), spec.get("variantMode", "auto"))
    for obj in bpy.context.scene.objects:
        if obj.type != "MESH":
            continue
        if obj not in kept:
            bpy.data.objects.remove(obj, do_unlink=True)

    joined = join_objects(kept)
    joined.name = spec["component"]
    apply_transform(joined)
    ground_and_centre(joined, spec.get("scaleToMetres"))

    decimate(joined, spec["targetTriangles"], report)
    ensure_triangles_and_normals(joined)
    configure_materials(joined, spec.get("alphaMode", "OPAQUE"), spec.get("keepNormalMap", True), report)
    resize_images(spec.get("textureTier"), report)

    corners = [joined.matrix_world @ mathutils.Vector(corner) for corner in joined.bound_box]
    size = [
        max(corner.x for corner in corners) - min(corner.x for corner in corners),
        max(corner.y for corner in corners) - min(corner.y for corner in corners),
        max(corner.z for corner in corners) - min(corner.z for corner in corners),
    ]
    report["outputTriangles"] = mesh_triangles(joined)
    report["outputVertices"] = len(joined.data.vertices)
    report["metresXY"] = [round(size[0], 3), round(size[1], 3)]
    report["heightMeters"] = round(size[2], 3)
    report["materials"] = report.get("materials", [])
    report["uvLayers"] = [layer.name for layer in joined.data.uv_layers]
    report["objectsKept"] = report["representation"]["kept"]
    report["scaleApplied"] = spec.get("scaleToMetres") or 1.0

    output = spec["output"]
    os.makedirs(os.path.dirname(output["glb"]), exist_ok=True)
    bpy.ops.object.select_all(action="DESELECT")
    joined.select_set(True)
    bpy.context.view_layer.objects.active = joined
    # Self-contained GLB: images embedded as JPEG, tangents exported (the runtime can
    # skip its own tangent generation), Y-up per glTF convention.
    bpy.ops.export_scene.gltf(
        filepath=output["glb"],
        export_format="GLB",
        use_selection=True,
        export_apply=True,
        export_yup=True,
        export_tangents=True,
        export_normals=True,
        export_texcoords=True,
        export_materials="EXPORT",
        export_image_format="JPEG",
        export_jpeg_quality=82,
        export_animations=False,
        export_cameras=False,
        export_lights=False,
        export_extras=False,
    )

    if output.get("blend"):
        os.makedirs(os.path.dirname(output["blend"]), exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=output["blend"], compress=True)

    # Build report path is passed explicitly so the TS stage reads exactly one file
    # per component (`<work>/<component>.build.json`).
    with open(spec["output"]["build"], "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=4)


main()
