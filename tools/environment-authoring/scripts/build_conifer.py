"""
Build a real-time conifer from a scanned tree: decimated trunk/branches plus a
baked alpha-MASK canopy card cross (T45 P0-2).

WHY THIS EXISTS (measured): Poly Haven conifers model every needle cluster as its
own tiny plane cluster. Blender's collapse decimator therefore erases the canopy at
any real-time budget — `fir_tree_01` (4.17 M) decimated to 60 k AND to 200 k both
render as bare sticks (evidence: Temp/t45/logs/fir200-inspect), while the source
keeps a full canopy. Spending 150–200 k triangles on real needle geometry is not
available, so the canopy becomes an impostor:

  1. import the source, pick one variant + a LOD level that still has detail,
  2. split the mesh by material: "twig"/needle faces vs everything else
     (bark/trunk/dead branches),
  3. bake the twig subset to an RGBA atlas with an *albedo-only render* through an
     orthographic camera (emission shader, transparent film): colour in RGB, canopy
     coverage in alpha. Two orthogonal projections are packed side by side so the
     crossed cards do not all show the same silhouette,
  4. decimate the woody subset to the recipe budget and join it with N crossed
     cards (2 triangles each) sized to the canopy bounding box,
  5. export a GLB whose canopy material is alphaMode MASK with cutoff 0.5 (P1),
     and write a build report the pipeline validates.

Cards use one material and one image; the bark keeps its own PBR maps. The result is
a self-contained GLB that the canonical asset manifest can describe exactly like any
other component.

Run via the pipeline (isolated HOME/XDG/TMPDIR):
    blender --background --factory-startup --python-exit-code 1 \
        --python scripts/build_conifer.py -- --spec <conifer.json>
"""

import json
import math
import os
import sys

import bpy
import mathutils


def read_spec():
    argv = sys.argv
    if "--" not in argv:
        raise SystemExit("build_conifer.py: no -- arguments")
    args = argv[argv.index("--") + 1:]
    with open(args[args.index("--spec") + 1], "r", encoding="utf-8") as handle:
        return json.load(handle)


def mesh_triangles(obj):
    return sum(max(0, len(polygon.vertices) - 2) for polygon in obj.data.polygons)


def lod_index(name):
    lowered = name.lower()
    token = lowered.rsplit("lod", 1)
    if len(token) != 2:
        return None
    suffix = token[1].split(".")[0].split("_")[0]
    return int(suffix) if suffix.isdigit() else None


def variant_letter(name):
    # `fir_tree_01_a_LOD0` -> "a"; a file without a variant token returns None.
    lowered = name.lower()
    if "_lod" not in lowered:
        return None
    head = lowered.rsplit("_lod", 1)[0]
    tail = head.rsplit("_", 1)[-1]
    return tail if len(tail) == 1 and tail.isalpha() else None


def pick_tree(mesh_objects, target, report):
    """One content variant, the smallest LOD that still carries ~4x the budget."""
    parsed = [(obj, variant_letter(obj.name), lod_index(obj.name)) for obj in mesh_objects]
    variants = sorted({variant for _, variant, lod in parsed if variant is not None and lod is not None})
    chosen_variant = variants[0] if variants else None
    if chosen_variant is not None:
        parsed = [entry for entry in parsed if entry[1] == chosen_variant]
    with_lod = [(obj, lod) for obj, _, lod in parsed if lod is not None]
    if with_lod:
        levels = {}
        for obj, lod in with_lod:
            levels.setdefault(lod, []).append(obj)
        prefer = max(1, int(target * 4))
        ordered = sorted(levels.items())
        choice = None
        for lod, objects in ordered:
            triangles = sum(mesh_triangles(obj) for obj in objects)
            choice = (lod, triangles, objects)
            if triangles >= prefer:
                break
        report["representation"] = {"mode": f"variant:{chosen_variant}/lod{choice[0]}", "lodTriangles": {f"lod{lod}": sum(mesh_triangles(o) for o in objs) for lod, objs in ordered}, "variants": variants}
        return choice[2]
    report["representation"] = {"mode": "all-mesh-objects", "lodTriangles": {}, "variants": variants}
    return [obj for obj, _, _ in parsed]


def join(objects, name):
    bpy.ops.object.select_all(action="DESELECT")
    for obj in objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = objects[0]
    if len(objects) > 1:
        bpy.ops.object.join()
    joined = bpy.context.view_layer.objects.active
    joined.name = name
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)
    return joined


def separate_by_needle(obj, needle_keywords):
    """Split the object into (woody, needle) objects by material name."""
    woody_materials = []
    needle_materials = []
    for slot in obj.material_slots:
        material = slot.material
        name = (material.name if material is not None else "").lower()
        if any(keyword in name for keyword in needle_keywords):
            needle_materials.append(slot.material)
        else:
            woody_materials.append(slot.material)
    if not needle_materials:
        raise SystemExit(f"build_conifer.py: no needle material found (materials: {[m.name for m in woody_materials]})")

    # Split by material into two objects, then delete the opposite half from each.
    bpy.ops.object.select_all(action="DESELECT")
    obj.select_set(True)
    bpy.context.view_layer.objects.active = obj
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.separate(type="MATERIAL")
    bpy.ops.object.mode_set(mode="OBJECT")

    parts = [o for o in bpy.context.selected_objects if o.type == "MESH"]
    woody = []
    needles = []
    for part in parts:
        materials = [slot.material for slot in part.material_slots if slot.material is not None]
        is_needle = any(mat in needle_materials for mat in materials)
        (needles if is_needle else woody).append(part)
    if not needles:
        raise SystemExit("build_conifer.py: material split produced no needle object")
    return woody, needles


def make_emission_material(name, image):
    """
    Albedo capture with correct coverage: emission for colour, transparent BSDF for
    the gaps, mixed by the needle texture's own alpha.

    Feeding alpha into emission strength instead (the first attempt) would render the
    gaps between needle planes as opaque black and the card would come out as a filled
    rectangle — the atlas alpha has to come from the texture, not from film coverage.
    """
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    for node in list(nodes):
        if node.type != "OUTPUT_MATERIAL":
            nodes.remove(node)
    output = next(node for node in nodes if node.type == "OUTPUT_MATERIAL")
    emission = nodes.new("ShaderNodeEmission")
    transparent = nodes.new("ShaderNodeBsdfTransparent")
    mix = nodes.new("ShaderNodeMixShader")
    tex = nodes.new("ShaderNodeTexImage")
    tex.image = image
    tex.interpolation = "Linear"
    links.new(tex.outputs["Color"], emission.inputs["Color"])
    links.new(transparent.outputs["BSDF"], mix.inputs[1])
    links.new(emission.outputs["Emission"], mix.inputs[2])
    if image.channels > 3:
        links.new(tex.outputs["Alpha"], mix.inputs["Fac"])
    else:
        mix.inputs["Fac"].default_value = 1.0
    links.new(mix.outputs["Shader"], output.inputs["Surface"])
    return material


def canopy_texture(needle_objects):
    """The needle material's base-colour image, which is what the cards must show."""
    for obj in needle_objects:
        for slot in obj.material_slots:
            material = slot.material
            if material is None or not material.use_nodes:
                continue
            for node in material.node_tree.nodes:
                if node.type == "TEX_IMAGE" and node.image is not None:
                    # The first image on a twig material is its diffuse map in every
                    # Poly Haven foliage export; normal/arm maps come later in the tree.
                    return node.image
    raise SystemExit("build_conifer.py: needle material has no image texture")


def bake_atlas(spec, needle_objects, image, bbox_min, bbox_max, report):
    """
    Render the needle subset twice (front, side) into one RGBA atlas.

    Orthographic projection, emission-only shading, transparent film: what lands in
    the atlas is the canopy's own colour and coverage, which is exactly what a card
    impostor needs. 1 sample is enough because there is no lighting to integrate.
    """
    scene = bpy.context.scene
    edge = int(spec["canopy"]["atlasEdge"])
    half = edge // 2

    # Hide everything except the needles for the bake.
    hidden = []
    for obj in bpy.context.scene.objects:
        if obj.type == "MESH" and obj not in needle_objects:
            hidden.append((obj, obj.hide_render))
            obj.hide_render = True

    material = make_emission_material("T38CanopyBake", image)
    for obj in needle_objects:
        obj.data.materials.clear()
        obj.data.materials.append(material)

    centre = mathutils.Vector(((bbox_min.x + bbox_max.x) / 2, (bbox_min.y + bbox_max.y) / 2, (bbox_min.z + bbox_max.z) / 2))
    height = bbox_max.z - bbox_min.z
    width = max(bbox_max.x - bbox_min.x, bbox_max.y - bbox_min.y)
    ortho = max(width, height) * 1.02

    camera_data = bpy.data.cameras.new("T38CanopyCamera")
    camera_data.type = "ORTHO"
    camera_data.ortho_scale = ortho
    camera = bpy.data.objects.new("T38CanopyCamera", camera_data)
    scene.collection.objects.link(camera)
    scene.camera = camera

    world = bpy.data.worlds.new("T38BakeWorld")
    scene.world = world
    world.use_nodes = True
    world.node_tree.nodes["Background"].inputs["Color"].default_value = (0, 0, 0, 0)
    world.node_tree.nodes["Background"].inputs["Strength"].default_value = 0.0

    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 1
    scene.cycles.use_denoising = False
    scene.render.film_transparent = True
    scene.render.resolution_x = half
    scene.render.resolution_y = edge
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.render.image_settings.color_mode = "RGBA"
    scene.view_settings.view_transform = "Standard"

    strips = []
    # Front (-Y) and side (+X) projections: two silhouettes for the crossed cards.
    for index, direction in enumerate([mathutils.Vector((0, -1, 0)), mathutils.Vector((1, 0, 0))]):
        camera.location = centre + direction * (ortho * 2.0)
        camera.rotation_euler = (centre - camera.location).to_track_quat("-Z", "Y").to_euler()
        path = os.path.join(spec["output"]["atlasDir"], f"canopy-strip-{index}.png")
        scene.render.filepath = path
        bpy.ops.render.render(write_still=True)
        strips.append(path)

    # Compose the two strips side by side into the final atlas with straight pixels.
    atlas = bpy.data.images.new("T38CanopyAtlas", width=edge, height=edge, alpha=True)
    pixels = [0.0] * (edge * edge * 4)
    for index, path in enumerate(strips):
        strip = bpy.data.images.load(path, check_existing=False)
        strip.colorspace_settings.name = "sRGB"
        strip_pixels = list(strip.pixels)
        width = strip.size[0]
        height = strip.size[1]
        for row in range(height):
            for column in range(width):
                source = (row * width + column) * 4
                target = (row * edge + column + index * half) * 4
                pixels[target : target + 4] = strip_pixels[source : source + 4]
        bpy.data.images.remove(strip)
    atlas.pixels = pixels
    atlas.filepath_raw = os.path.join(spec["output"]["atlasDir"], "canopy-atlas.png")
    atlas.file_format = "PNG"
    atlas.save()

    # Restore visibility so the woody part can be exported.
    for obj, previous in hidden:
        obj.hide_render = previous
    for obj in needle_objects:
        bpy.data.objects.remove(obj, do_unlink=True)
    bpy.data.objects.remove(camera, do_unlink=True)

    report["atlas"] = {"path": atlas.filepath_raw, "edge": edge, "strips": 2}
    return atlas


def project_box_uvs(obj, tiling):
    """
    Box-projected UVs for the remeshed trunk.

    Voxel remesh discards UV layers, and the glTF exporter then omits TEXCOORD_0 — the
    inspector rightly rejects that (every environment primitive must sample a material).
    Dominant-axis projection matches the terrain technique and is seamless enough for a
    bark map seen from 20+ m.
    """
    mesh = obj.data
    if mesh.uv_layers.get("UVMap") is not None:
        return
    layer = mesh.uv_layers.new(name="UVMap")
    for polygon in mesh.polygons:
        normal = polygon.normal
        ax, ay, az = abs(normal.x), abs(normal.y), abs(normal.z)
        for loop_index in polygon.loop_indices:
            co = mesh.vertices[mesh.loops[loop_index].vertex_index].co
            if az >= ax and az >= ay:
                u, v = co.x, co.y
            elif ax >= ay:
                u, v = co.y, co.z
            else:
                u, v = co.x, co.z
            layer.data[loop_index].uv = (u / tiling, v / tiling)


def resize_images(tier, exempt, report):
    """
    Apply the texture tier to the imported bark maps (the generated canopy atlas is
    exempt: its edge is the recipe's `canopy.atlasEdge`). Same mechanism as
    decimate_asset.py: `image.scale()` + `pack()` so the shipped GLB carries the tier,
    not the 1k/2k source.
    """
    rows = []
    for image in bpy.data.images:
        if image.name in exempt or image.size[0] == 0 or image.size[1] == 0:
            continue
        longest = max(image.size[0], image.size[1])
        if longest <= tier:
            continue
        factor = tier / longest
        before = list(image.size)
        image.scale(max(1, int(image.size[0] * factor)), max(1, int(image.size[1] * factor)))
        image.pack()
        rows.append({"image": image.name, "from": before, "to": list(image.size)})
    report["resizedImages"] = rows


def drop_normal_maps(objects, report):
    """Scatter-tier LODs do not carry tangent-space detail worth the bytes."""
    dropped = []
    for obj in objects:
        for slot in obj.material_slots:
            material = slot.material
            if material is None or material.node_tree is None:
                continue
            for node in list(material.node_tree.nodes):
                if node.type == "NORMAL_MAP":
                    for link in list(node.inputs["Color"].links):
                        material.node_tree.links.remove(link)
                    material.node_tree.nodes.remove(node)
                    dropped.append(material.name)
    report["droppedNormalMaps"] = dropped


def make_card_material(atlas):
    material = bpy.data.materials.new("T38CanopyCards")
    material.use_nodes = True
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    principled = next(node for node in nodes if node.type == "BSDF_PRINCIPLED")
    tex = nodes.new("ShaderNodeTexImage")
    tex.image = atlas
    tex.interpolation = "Linear"
    links.new(tex.outputs["Color"], principled.inputs["Base Color"])
    if atlas.channels > 3:
        # Blender 4.5's glTF exporter derives alphaMode from the NODE TREE: a Math
        # ROUND (or compare) between the texture alpha and Principled Alpha exports as
        # MASK + cutoff 0.5, while a direct alpha link exports as BLEND. The first card
        # build linked alpha straight through and the gate caught OPAQUE,BLEND.
        clip = nodes.new("ShaderNodeMath")
        clip.operation = "ROUND"
        clip.location = (-260, -180)
        links.new(tex.outputs["Alpha"], clip.inputs[0])
        links.new(clip.outputs[0], principled.inputs["Alpha"])
    principled.inputs["Roughness"].default_value = 0.85
    principled.inputs["Metallic"].default_value = 0.0
    # MASK + cutoff is the shipped contract (P1): the exporter writes
    # alphaMode=MASK/alphaCutoff from these two properties in Blender 4.5.
    material.blend_method = "CLIP"
    material.alpha_threshold = 0.5
    material.use_backface_culling = False
    if hasattr(material, "surface_render_method"):
        material.surface_render_method = "DITHERED"
    return material


def build_cards(spec, atlas, bbox_min, bbox_max):
    """Crossed quads covering the canopy box; `cards` is rounded up to an even count."""
    count = max(2, int(spec["canopy"]["cards"]))
    if count % 2 == 1:
        count += 1
    centre = mathutils.Vector(((bbox_min.x + bbox_max.x) / 2, (bbox_min.y + bbox_max.y) / 2, (bbox_min.z + bbox_max.z) / 2))
    width = max(bbox_max.x - bbox_min.x, bbox_max.y - bbox_min.y)
    height = bbox_max.z - bbox_min.z
    half_width = width / 2
    vertices = []
    faces = []
    uvs = []
    for index in range(count):
        angle = math.pi * index / count
        dx = math.cos(angle) * half_width
        dy = math.sin(angle) * half_width
        base = len(vertices)
        vertices.extend(
            [
                (centre.x - dx, centre.y - dy, bbox_min.z),
                (centre.x + dx, centre.y + dy, bbox_min.z),
                (centre.x + dx, centre.y + dy, bbox_max.z),
                (centre.x - dx, centre.y - dy, bbox_max.z),
            ]
        )
        # Each pair of cards uses one half of the atlas, alternating, so both baked
        # projections are visible instead of eight copies of one silhouette.
        u0 = 0.0 if index % 2 == 0 else 0.5
        u1 = u0 + 0.5
        faces.append((base, base + 1, base + 2, base + 3))
        uvs.append([(u0, 0.0), (u1, 0.0), (u1, 1.0), (u0, 1.0)])

    mesh = bpy.data.meshes.new("T38CanopyCardsMesh")
    mesh.from_pydata(vertices, [], faces)
    mesh.update()
    uv_layer = mesh.uv_layers.new(name="UVMap")
    for polygon in mesh.polygons:
        corner = uvs[polygon.index]
        for local, loop_index in enumerate(polygon.loop_indices):
            uv_layer.data[loop_index].uv = corner[local]
        polygon.use_smooth = False
    mesh.materials.append(make_card_material(atlas))
    cards = bpy.data.objects.new("T38CanopyCards", mesh)
    bpy.context.scene.collection.objects.link(cards)
    return cards, height


def main():
    spec = read_spec()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    report = {"component": spec["component"], "scene": spec["scene"], "blender": bpy.app.version_string, "canopy": spec["canopy"]["mode"]}
    bpy.ops.import_scene.gltf(filepath=spec["input"]["gltf"])
    meshes = [obj for obj in bpy.context.scene.objects if obj.type == "MESH"]
    if not meshes:
        raise SystemExit("build_conifer.py: no mesh objects in source")
    report["importedTriangles"] = sum(mesh_triangles(obj) for obj in meshes)

    picked = pick_tree(meshes, spec["targetTriangles"], report)
    for obj in meshes:
        if obj not in picked:
            bpy.data.objects.remove(obj, do_unlink=True)
    tree = join(picked, spec["component"])

    bbox = [tree.matrix_world @ mathutils.Vector(corner) for corner in tree.bound_box]
    bbox_min = mathutils.Vector((min(v.x for v in bbox), min(v.y for v in bbox), min(v.z for v in bbox)))
    bbox_max = mathutils.Vector((max(v.x for v in bbox), max(v.y for v in bbox), max(v.z for v in bbox)))

    woody, needles = separate_by_needle(tree, spec.get("needleKeywords", ["twig", "needle", "leaf"]))
    needle_triangles = sum(mesh_triangles(obj) for obj in needles)
    woody_triangles = sum(mesh_triangles(obj) for obj in woody)
    report["split"] = {"needleTriangles": needle_triangles, "woodyTriangles": woody_triangles}

    # Canopy box: the needle subset's own bounds, slightly grown so cards overhang.
    needle_points = []
    for obj in needles:
        needle_points.extend([obj.matrix_world @ mathutils.Vector(corner) for corner in obj.bound_box])
    canopy_min = mathutils.Vector((min(v.x for v in needle_points), min(v.y for v in needle_points), min(v.z for v in needle_points)))
    canopy_max = mathutils.Vector((max(v.x for v in needle_points), max(v.y for v in needle_points), max(v.z for v in needle_points)))
    grow = 0.02 * max(canopy_max.x - canopy_min.x, canopy_max.y - canopy_min.y, canopy_max.z - canopy_min.z)
    canopy_min -= mathutils.Vector((grow, grow, 0))
    canopy_max += mathutils.Vector((grow, grow, 0))

    image = canopy_texture(needles)
    atlas = bake_atlas(spec, needles, image, canopy_min, canopy_max, report)

    # Woody geometry: decimate to the budget and ground it at z = 0.
    woody_object = join(woody, f"{spec['component']}-woody")
    current = mesh_triangles(woody_object)
    if current > spec["targetTriangles"]:
        # Background card trees cannot reach 1–3 k by collapse alone: the bark/branch
        # mesh is thousands of disconnected strips and collapse stalls at ~7.9 k
        # (measured, Temp/t45/logs/decimate-floor.py). A voxel remesh first welds the
        # strips into one solid, and the collapse then reaches the budget exactly
        # (Temp/t45/logs/remesh-floor.py: 110,700 → 3,532 @ 0.12 m → 1,800).
        if spec["targetTriangles"] <= 3000:
            voxel = max(0.03, min(0.15, (bbox_max.z - bbox_min.z) / 150.0))
            remesh = woody_object.modifiers.new(name="T45Remesh", type="REMESH")
            remesh.mode = "VOXEL"
            remesh.voxel_size = voxel
            remesh.use_smooth_shade = False
            bpy.context.view_layer.objects.active = woody_object
            bpy.ops.object.modifier_apply(modifier=remesh.name)
            report["woodyRemesh"] = {"voxelMeters": round(voxel, 3), "triangles": mesh_triangles(woody_object)}
            current = mesh_triangles(woody_object)
        modifier = woody_object.modifiers.new(name="T45Decimate", type="DECIMATE")
        modifier.decimate_type = "COLLAPSE"
        modifier.ratio = max(1e-6, spec["targetTriangles"] / current)
        modifier.use_collapse_triangulate = True
        bpy.context.view_layer.objects.active = woody_object
        bpy.ops.object.modifier_apply(modifier=modifier.name)
    bpy.ops.object.select_all(action="DESELECT")
    woody_object.select_set(True)
    bpy.context.view_layer.objects.active = woody_object
    bpy.ops.object.mode_set(mode="EDIT")
    bpy.ops.mesh.select_all(action="SELECT")
    bpy.ops.mesh.quads_convert_to_tris(quad_method="BEAUTY", ngon_method="BEAUTY")
    bpy.ops.mesh.normals_make_consistent(inside=False)
    bpy.ops.object.mode_set(mode="OBJECT")
    bpy.ops.object.shade_smooth()
    if "woodyRemesh" in report:
        # Bark tiling is nominal (1.5 m); the card tree is never seen close enough for
        # texel density to matter, but the UV layer must exist for the export to be valid.
        project_box_uvs(woody_object, 1.5)

    cards, canopy_height = build_cards(spec, atlas, canopy_min, canopy_max)

    # Ground the whole tree: lowest woody point becomes z = 0, XY centred on the trunk.
    all_objects = [woody_object, cards]
    points = []
    for obj in all_objects:
        points.extend([obj.matrix_world @ mathutils.Vector(corner) for corner in obj.bound_box])
    min_z = min(v.z for v in points)
    centre_x = (min(v.x for v in points) + max(v.x for v in points)) / 2
    centre_y = (min(v.y for v in points) + max(v.y for v in points)) / 2
    for obj in all_objects:
        obj.location = (obj.location.x - centre_x, obj.location.y - centre_y, obj.location.z - min_z)
    bpy.ops.object.select_all(action="DESELECT")
    for obj in all_objects:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = woody_object
    bpy.ops.object.transform_apply(location=True, rotation=True, scale=True)

    # `sourceTrianglesAfterRepresentation` mirrors decimate_asset.py's report key: the
    # pipeline uses it to size the acceptance window (the triangle count the chosen
    # variant/LOD actually contributed before decimation).
    report["sourceTrianglesAfterRepresentation"] = report["split"]["needleTriangles"] + report["split"]["woodyTriangles"]
    report["outputTriangles"] = sum(mesh_triangles(obj) for obj in all_objects)
    report["woodyTriangles"] = mesh_triangles(woody_object)
    report["canopyTriangles"] = mesh_triangles(cards)
    report["cards"] = int(cards.data.polygons.__len__())
    report["canopyHeightMeters"] = round(canopy_height, 3)
    report["needleSourceTriangles"] = needle_triangles
    report["images"] = [{"name": image.name, "size": list(image.size)}]

    output = spec["output"]
    os.makedirs(os.path.dirname(output["glb"]), exist_ok=True)
    # The atlas must ride inside the GLB, so pack it before export. Texture tier applies
    # to the bark maps only (the atlas edge is the canopy spec's own choice).
    atlas.pack()
    atlas_name = atlas.name
    resize_images(int(spec.get("textureTier") or 1024), {atlas_name}, report)
    if not spec.get("keepNormalMap", True):
        drop_normal_maps(all_objects, report)
    bpy.ops.export_scene.gltf(
        filepath=output["glb"],
        export_format="GLB",
        use_selection=True,
        export_apply=True,
        export_yup=True,
        export_tangents=False,
        export_normals=True,
        export_texcoords=True,
        export_materials="EXPORT",
        export_image_format="AUTO",
        export_animations=False,
        export_cameras=False,
        export_lights=False,
    )
    with open(output["build"], "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=4)


main()
