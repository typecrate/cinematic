"""
Build a metric terrain GLB from a DEM heightmap (T45 -> T57c rework).

Input: `heightmap.r16` + `heightmap.json` (from `lib/dem.ts`) and one material band
per Poly Haven CC0 texture set. Output: a GLB with one mesh object per material
band, real metres, projection-correct UVs, smooth normals, a macro-variation vertex
colour channel and a border skirt.

T57c rework, driven by the T56 review:
  * CLASSIFICATION — the material boundary is no longer a signed height jitter. An
    upward-only multi-octave fringe (`bandFringeMeters`, [0, amp]) moves a boundary
    up and the floor band fringes above it; the upper band can never appear below its
    nominal bound (the old jitter painted 35,078 marble faces on the shore beach).
    `bandBlendMeters` compares a low-frequency noise threshold against a probability
    rising with height, so the transition is interleaved patches instead of a 1 m
    stair-stepped contour (landscape).
  * SLOPE-ASSIGNED BANDS — `assignment: "slope"` bands are excluded from the
    elevation chain and only take faces steeper than `steepRockAboveDeg`. The forest
    rock band is slope-assigned: its old 40 m elevation boundary read as a straight
    diagonal across a uniform slope.
  * SLOPE OVERRIDE FLOOR — `slopeOverrideMinHeightMeters` keeps the 18 deg shore
    override off the beach, whose own 0.3 m micro-relief is steeper than the
    threshold in places.
  * PROJECTION — one projection per band was a "wall" (u = north/east, v = height)
    for the whole limestone band, so every non-vertical face got a constant v and the
    texture collapsed into vertical smears. T57c then derived a per-VERTEX slope-plane
    basis from each smoothed vertex normal; that removed the band-wide smear but made
    the UV basis change across a triangle, producing extreme UV edge jumps (T68: up to
    409x the world edge at the same tiling). T69 replaces it with CHARTED PLANAR UVs:
    every face is assigned to one chart (a top-down flat chart or one of eight
    steep-normal sectors), each chart has ONE fixed linear basis, and vertices are
    split per chart. A triangle can therefore never sample two different projections:
    UV edges stay isometric (ratio ~1) inside every face, while chart boundaries are
    deliberate UV seams. The `uvSeamGate` in lib/terrain.ts measures the shipped faces
    and requires zero faces over 10x in every non-skirt band; the skirt has its own
    closed-ring arc mapping and a separate gate.
  * REPORT — per-band face statistics (height/slope percentiles, flat/steep counts)
    instead of the stale empty `bands: []`.
  * COORDINATES — Blender is Z-up, the exporter writes Y-up as (x, z, -y). The scene
    is X east / Y up / Z north, so a scene point is authored as Blender (x, -z, y).
  * MACRO VARIATION / SKIRT — unchanged: COLOR_0 fBm tint and a border skirt.

Run via the pipeline (isolated HOME/XDG/TMPDIR):
    blender --background --factory-startup --python-exit-code 1 \
        --python scripts/build_terrain.py -- --spec <terrain.json>
"""

import json
import math
import os
import struct
import sys

import bpy


def read_spec():
    argv = sys.argv
    if "--" not in argv:
        raise SystemExit("build_terrain.py: no -- arguments")
    args = argv[argv.index("--") + 1:]
    with open(args[args.index("--spec") + 1], "r", encoding="utf-8") as handle:
        return json.load(handle)


def read_heightmap(spec):
    with open(spec["heightmapMeta"], "r", encoding="utf-8") as handle:
        meta = json.load(handle)
    resolution = meta["resolution"]
    count = resolution * resolution
    with open(spec["heightmap"], "rb") as handle:
        raw = handle.read()
    if len(raw) != count * 2:
        raise SystemExit(f"build_terrain.py: r16 has {len(raw)} bytes, expected {count * 2}")
    values = struct.unpack(f"<{count}H", raw)
    low = meta["minMeters"]
    span = meta["rangeMeters"]
    heights = [low + (value / 65535.0) * span for value in values]
    return meta, heights


def hash_noise(x, z, seed=17):
    """Deterministic value noise in -1..1 from world metres (integer hash + smooth)."""
    def blend(value):
        return value * value * (3 - 2 * value)

    x0 = math.floor(x)
    z0 = math.floor(z)
    fx = blend(x - x0)
    fz = blend(z - z0)

    def lattice(ix, iz):
        n = (ix * 374761393 + iz * 668265263 + seed * 2246822519) & 0xFFFFFFFF
        n = (n ^ (n >> 13)) * 1274126177 & 0xFFFFFFFF
        return ((n ^ (n >> 16)) & 0xFFFF) / 32767.5 - 1.0

    top = lattice(x0, z0) * (1 - fx) + lattice(x0 + 1, z0) * fx
    bottom = lattice(x0, z0 + 1) * (1 - fx) + lattice(x0 + 1, z0 + 1) * fx
    return top * (1 - fz) + bottom * fz


def band_fringe(x, z, amplitude):
    """
    Upward-only material-boundary offset in [0, amplitude].

    Three octaves at 1.5x / 0.55x / 0.2x the amplitude scale, contrast-stretched so
    the offset actually reaches both ends of its range: an unstretched sum of noises
    clusters around amplitude/2 (the T57c first pass measured only 5 m of boundary
    height variation on a 12 m fringe). The result is never negative, so an upper band
    can never be assigned below its nominal lower bound — the property the shore band
    gate relies on.
    """
    if amplitude <= 0:
        return 0.0
    scale = max(8.0, amplitude * 1.5)
    value = (
        0.75 * hash_noise(x / scale, z / scale, 7)
        + 0.18 * hash_noise(x / (scale * 0.37), z / (scale * 0.37), 23)
        + 0.07 * hash_noise(x / (scale * 0.11), z / (scale * 0.11), 41)
    )
    return min(1.0, max(0.0, 0.5 + value)) * amplitude


def macro_tint(x, z, wavelength):
    """Two-octave fBm tint used as COLOR_0 (keeps tiling repetition from reading)."""
    if wavelength <= 0:
        return 1.0
    value = 0.55 * hash_noise(x / wavelength, z / wavelength, 11) + 0.25 * hash_noise(x / (wavelength * 0.37), z / (wavelength * 0.37), 29)
    return max(0.78, min(1.15, 1.0 + value))


def make_material(name, maps, tiling, macro_variation):
    """Principled material from a Poly Haven texture set, with optional COLOR_0 tint."""
    material = bpy.data.materials.new(name)
    material.use_nodes = True
    nodes = material.node_tree.nodes
    links = material.node_tree.links
    principled = next(node for node in nodes if node.type == "BSDF_PRINCIPLED")
    principled.inputs["Metallic"].default_value = 0.0
    principled.inputs["Roughness"].default_value = 0.85

    by_map = {entry["map"]: entry["path"] for entry in maps}

    def add_image(path, non_color, y):
        image = bpy.data.images.load(path, check_existing=True)
        if non_color:
            image.colorspace_settings.name = "Non-Color"
        node = nodes.new("ShaderNodeTexImage")
        node.image = image
        node.interpolation = "Linear"
        node.location = (-900, y)
        return node

    color_output = None
    if "Diffuse" in by_map:
        diffuse = add_image(by_map["Diffuse"], non_color=False, y=200)
        color_output = diffuse.outputs["Color"]

    if macro_variation:
        # COLOR_0 multiply: the exporter writes the vertex colour attribute and glTF
        # multiplies it into base colour, which is what makes the tint visible at
        # runtime with no extra texture.
        attribute = nodes.new("ShaderNodeVertexColor")
        attribute.layer_name = "T45Macro"
        attribute.location = (-900, -50)
        mix = nodes.new("ShaderNodeMixRGB")
        mix.blend_type = "MULTIPLY"
        mix.inputs["Fac"].default_value = 1.0
        mix.location = (-500, 150)
        if color_output is not None:
            links.new(color_output, mix.inputs["Color1"])
        links.new(attribute.outputs["Color"], mix.inputs["Color2"])
        color_output = mix.outputs["Color"]

    if color_output is not None:
        links.new(color_output, principled.inputs["Base Color"])

    if "arm" in by_map:
        arm = add_image(by_map["arm"], non_color=True, y=-250)
        separate = nodes.new("ShaderNodeSeparateColor")
        separate.location = (-500, -250)
        links.new(arm.outputs["Color"], separate.inputs["Color"])
        links.new(separate.outputs["Green"], principled.inputs["Roughness"])
        links.new(separate.outputs["Blue"], principled.inputs["Metallic"])

    if "nor_gl" in by_map:
        normal = add_image(by_map["nor_gl"], non_color=True, y=-500)
        normal_map = nodes.new("ShaderNodeNormalMap")
        normal_map.location = (-500, -500)
        normal_map.inputs["Strength"].default_value = 1.0
        links.new(normal.outputs["Color"], normal_map.inputs["Color"])
        links.new(normal_map.outputs["Normal"], principled.inputs["Normal"])

    material["t57_tiling_meters"] = tiling
    return material


def project_uv(axis, u_pos, v_pos, tiling):
    """u along the chart's stable horizontal axis, v along its fixed ascent axis."""
    return u_pos / tiling, v_pos / tiling


# A face at or below this slope is a floor-like face and uses the top-down chart.
# Above it the face is assigned to one of UV_STEEP_SECTORS azimuth sectors, each with
# a fixed slope-plane basis. Both sides are linear projections, so a triangle can
# never mix two bases (the T68 409x UV jump).
UV_FLAT_MAX_DEG = 30.0
UV_STEEP_SECTORS = 8


def band_u_axis(faces):
    """
    Pick the band's stable horizontal U axis from its faces' summed horizontal normals.

    This is one choice per band (never per face), so the flat chart's texture never
    rotates 90 deg between neighbouring quads.
    """
    east = sum(abs(normal[0]) for _corners, normal, _slope in faces)
    north = sum(abs(normal[1]) for _corners, normal, _slope in faces)
    return "north" if east >= north else "east"


def chart_key(quad, flat_max_deg=UV_FLAT_MAX_DEG):
    """
    Assign one face to exactly one chart.

    Flat faces get the top-down chart; steep faces are bucketed into eight horizontal
    normal sectors. The sector is a function of the smoothed face normal, so it is
    deterministic and does not depend on vertex order.
    """
    if quad["slope"] <= flat_max_deg:
        return "flat"
    nx, ny, _nz = quad["normal"]
    angle = math.atan2(nx, ny)
    sector = int(math.floor(((angle + math.pi) / (2.0 * math.pi)) * UV_STEEP_SECTORS)) % UV_STEEP_SECTORS
    return f"steep{sector}"


def chart_basis(key, quads, flat_axis):
    """
    Return one fixed linear basis for a chart: (kind, u_axis, ascent_vector).

    A steep chart averages its faces' normals ONCE; every vertex in the chart is then
    projected with that same ascent vector. `up - n*(n.up)` gives the slope-length
    direction for the average slope. The flat chart uses the band's horizontal axis
    and the other horizontal axis as V (top-down).
    """
    if key == "flat":
        return "flat", flat_axis, None
    nx = sum(quad["normal"][0] for quad in quads)
    ny = sum(quad["normal"][1] for quad in quads)
    nz = sum(abs(quad["normal"][2]) for quad in quads)
    length = math.sqrt(nx * nx + ny * ny + nz * nz) or 1.0
    nx, ny, nz = nx / length, ny / length, nz / length
    axis = "north" if abs(nx) >= abs(ny) else "east"
    ax, ay, az = -nx * nz, -ny * nz, 1.0 - nz * nz
    ascent = math.sqrt(ax * ax + ay * ay + az * az)
    if ascent < 0.2:
        # Degenerate for a steep chart, but keep the basis valid: fall back to height.
        return "steep", axis, (0.0, 0.0, 1.0)
    return "steep", axis, (ax / ascent, ay / ascent, az / ascent)


def chart_uv(basis, position, tiling):
    """
    Project one vertex with the chart's fixed linear basis.

    Blender coordinates are (x east, y = -north, z up). Flat: u/v are the two
    horizontal axes. Steep: u is the horizontal axis and v is the position projected
    onto the chart's fixed ascent vector (slope length on the chart's mean plane).
    """
    kind, axis, ascent = basis
    if axis == "north":
        u = position[1]
        horizontal_v = position[0]
    else:
        u = position[0]
        horizontal_v = position[1]
    if kind == "flat":
        v = horizontal_v
    else:
        v = position[0] * ascent[0] + position[1] * ascent[1] + position[2] * ascent[2]
    return project_uv(axis, u, v, tiling)


def build(spec, meta, heights, report):
    width_m, depth_m = meta["sizeMeters"]
    resolution = meta["resolution"]
    per_post_x, per_post_z = meta["metresPerPost"]
    water = spec.get("waterLevel")
    water_plane = spec.get("waterPlane")
    steep_limit = math.radians(spec.get("steepRockAboveDeg", 38))
    slope_floor = spec.get("slopeOverrideMinHeightMeters")
    slope_floor = None if slope_floor is None else float(slope_floor)
    bands = spec["materials"]
    jitter = float(spec.get("bandJitterMeters") or 0.0)
    fringe = float(spec.get("bandFringeMeters") or 0.0)
    blend = float(spec.get("bandBlendMeters") or 0.0)
    macro = float(spec.get("macroVariationMeters") or 0.0)
    skirt = float(spec.get("skirtMeters") or 0.0)
    # The shore edge profile (drop ramp + dry inland lift) is already baked into the r16
    # by lib/dem.ts, so the mesh, sampler and evidence agree on the beach height.

    def assignment(index):
        return bands[index].get("assignment", "elevation")

    elevation_chain = [index for index in range(len(bands)) if assignment(index) == "elevation"]
    slope_bands = [index for index in range(len(bands)) if assignment(index) == "slope"]
    if not elevation_chain:
        raise SystemExit("build_terrain.py: no elevation-assigned material band")
    rock_index = len(bands) - 1

    def height_at(column, row):
        return heights[row * resolution + column]

    def scene_x(column):
        return -width_m / 2 + column * per_post_x

    def scene_z(row):
        return depth_m / 2 - row * per_post_z

    # --- Pass 1: quad geometry, water cut and smoothed vertex normals -----------
    # A quad's corners are emitted in Blender order: x = scene x, y = -scene z,
    # z = height. The winding below gives an upward normal, which every later
    # slope/classification step relies on.
    quads = []
    vertex_normal_sums = {}
    for row in range(resolution - 1):
        for column in range(resolution - 1):
            corners = [(column, row), (column + 1, row), (column + 1, row + 1), (column, row + 1)]
            mean_height = sum(height_at(c, r) for c, r in corners) / 4.0
            centre_x = (scene_x(column) + scene_x(column + 1)) / 2
            centre_z = (scene_z(row) + scene_z(row + 1)) / 2
            if water is not None and mean_height < water - 0.05:
                continue
            if water_plane is not None:
                normal = water_plane["normal"]
                point = water_plane["point"]
                side = (centre_x - point[0]) * normal[0] + (centre_z - point[2]) * normal[2]
                # Curved shoreline: the shoreline jitter (bandJitterMeters) wobbles the
                # water cut so the beach edge is not a ruler-straight line. It is NOT
                # used for material bands any more (see the module header).
                if jitter > 0 and abs(side) < jitter * 4:
                    side += hash_noise(centre_x / 7.0, centre_z / 7.0, 43) * jitter
                if side < 0:
                    continue
            points = [(scene_x(c), -scene_z(r), height_at(c, r)) for c, r in corners]
            a, b, c = points[0], points[1], points[2]
            e1 = (b[0] - a[0], b[1] - a[1], b[2] - a[2])
            e2 = (c[0] - a[0], c[1] - a[1], c[2] - a[2])
            normal = (e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0])
            length = math.sqrt(sum(value * value for value in normal)) or 1.0
            normal = tuple(value / length for value in normal)
            for corner in corners:
                total = vertex_normal_sums.get(corner, (0.0, 0.0, 0.0))
                vertex_normal_sums[corner] = (total[0] + normal[0], total[1] + normal[1], total[2] + normal[2])
            quads.append({"corners": corners, "points": points, "mean": mean_height, "min": min(height_at(c, r) for c, r in corners), "centre": (centre_x, centre_z)})

    vertex_normals = {}
    for key, total in vertex_normal_sums.items():
        length = math.sqrt(sum(value * value for value in total)) or 1.0
        vertex_normals[key] = (total[0] / length, total[1] / length, total[2] / length)

    def quad_normal(quad):
        """Averaged smoothed vertex normal of the quad (the exporter's smooth normal)."""
        nx = sum(vertex_normals[corner][0] for corner in quad["corners"]) / 4.0
        ny = sum(vertex_normals[corner][1] for corner in quad["corners"]) / 4.0
        nz = sum(vertex_normals[corner][2] for corner in quad["corners"]) / 4.0
        length = math.sqrt(nx * nx + ny * ny + nz * nz) or 1.0
        return (nx / length, ny / length, nz / length)

    def face_slope(quad):
        """Slope from the quad's averaged smoothed vertex normals (T56's measure)."""
        normal = quad_normal(quad)
        return math.acos(min(1.0, abs(normal[2])))

    # --- Pass 2: material classification ---------------------------------------
    band_faces = [[] for _ in bands]
    band_vertices = [{} for _ in bands]
    for quad in quads:
        # Band selection uses the quad's LOWEST corner, not its mean: an upper band may
        # only claim a quad whose whole footprint is above the fringed boundary, so no
        # triangle centroid in that band can sit below it (the shore gate requires rock
        # ≥ the sand-band top). This is the classification-side guarantee; lib/terrain.ts
        # re-measures the exported triangles independently.
        gate_height = quad["min"]
        centre_x, centre_z = quad["centre"]
        slope = face_slope(quad)
        quad["normal"] = quad_normal(quad)
        # Elevation chain: the highest elevation band whose fringed lower bound the
        # quad reaches. The fringe is upward-only, so band i never appears below its
        # nominal lower bound; the floor band is what fringes above it.
        chosen = elevation_chain[0]
        chosen_low = bands[chosen]["elevationBand"][0] + band_fringe(centre_x, centre_z, fringe)
        for index in elevation_chain:
            low = bands[index]["elevationBand"][0]
            local_low = low + band_fringe(centre_x, centre_z, fringe)
            if gate_height >= local_low:
                chosen = index
                chosen_low = local_low
        # Quad-scale dither: probability rises 0 -> 1 over `blend` metres above the
        # fringed boundary; the fallback is always the next lower elevation band, and
        # since local_low >= nominal low the upper band still never crosses below the
        # nominal boundary. The threshold is a low-frequency noise field (not a per-quad
        # coin flip): it makes coherent grass/rock patches whose edges sweep through the
        # whole blend zone, which is what a visible blend needs. A per-quad flip mixed
        # only in a 2 m shell around one height (6.5 m measured span, T57c first pass).
        chain_position = elevation_chain.index(chosen)
        if blend > 0 and chain_position > 0:
            probability = min(1.0, max(0.0, (gate_height - chosen_low) / blend))
            # Contrast-stretched so the threshold field uses most of 0..1; a sum of
            # noises clusters at 0.5 and collapsed the blend into one 5 m shell.
            threshold = min(1.0, max(0.0, 0.5 + 0.85 * (
                0.7 * hash_noise(centre_x / max(4.0, blend * 1.2), centre_z / max(4.0, blend * 1.2), 71)
                + 0.3 * hash_noise(centre_x / 2.0, centre_z / 2.0, 73)
            )))
            if threshold > probability:
                chosen = elevation_chain[chain_position - 1]
        # Slope override: steep faces take the slope-assigned band (or the last band),
        # but never below the recipe's floor. The shore floor keeps its 18 deg override
        # off the beach (T56 blocker 2).
        if slope > steep_limit and (slope_floor is None or gate_height >= slope_floor):
            chosen = slope_bands[0] if slope_bands else rock_index
        quad["band"] = chosen
        quad["slope"] = math.degrees(slope)
        band_faces[chosen].append(quad)
        for corner in quad["corners"]:
            band_vertices[chosen].setdefault(corner, len(band_vertices[chosen]))

    report["geometry"] = {
        "quads": len(quads),
        "bandFringeMeters": fringe,
        "bandBlendMeters": blend,
        "bandJitterMeters": jitter,
        "steepRockAboveDeg": spec.get("steepRockAboveDeg", 38),
        "slopeOverrideMinHeightMeters": slope_floor,
        "elevationChain": [bands[index]["material"] for index in elevation_chain],
        "slopeBands": [bands[index]["material"] for index in slope_bands],
    }

    # --- Pass 3: per-band charted meshes -------------------------------------
    objects = []
    for index, entry in enumerate(bands):
        faces = band_faces[index]
        if not faces:
            continue
        tiling = float(entry["tilingMeters"])
        axis = band_u_axis([(quad["corners"], quad["normal"], quad["slope"]) for quad in faces])

        # T69 chart assignment. Every quad belongs to exactly ONE chart, and each chart
        # has one fixed linear basis. Vertices are keyed by (grid corner, chart), so a
        # chart boundary duplicates positions instead of letting a triangle interpolate
        # between two projections (the T68 UV discontinuity).
        chart_faces = {}
        for quad in faces:
            key = chart_key(quad)
            chart_faces.setdefault(key, []).append(quad)
        chart_order = ["flat"] + [f"steep{sector}" for sector in range(UV_STEEP_SECTORS)]
        chart_order = [key for key in chart_order if key in chart_faces]
        charts = {}
        for key in chart_order:
            basis = chart_basis(key, chart_faces[key], axis)
            charts[key] = {
                "basis": basis,
                "faces": len(chart_faces[key]),
                "triangles": len(chart_faces[key]) * 2,
                "mode": basis[0],
                "axis": basis[1],
            }

        cache = {}
        vertices = []
        slot_normals = []
        for key in chart_order:
            for quad in chart_faces[key]:
                for corner in quad["corners"]:
                    cache_key = (corner, key)
                    if cache_key in cache:
                        continue
                    slot = len(vertices)
                    cache[cache_key] = slot
                    vertices.append((scene_x(corner[0]), -scene_z(corner[1]), height_at(corner[0], corner[1])))
                    slot_normals.append(vertex_normals[corner])

        vertex_uvs = [None] * len(vertices)
        for (corner, key), slot in cache.items():
            vertex_uvs[slot] = chart_uv(charts[key]["basis"], vertices[slot], tiling)

        triangles = []
        face_uvs = []
        for quad in faces:
            key = chart_key(quad)
            a = cache[(quad["corners"][0], key)]
            b = cache[(quad["corners"][1], key)]
            c = cache[(quad["corners"][2], key)]
            d = cache[(quad["corners"][3], key)]
            for tri in ((a, b, c), (a, c, d)):
                triangles.append(tri)
                face_uvs.append([vertex_uvs[vertex] for vertex in tri])

        mesh = bpy.data.meshes.new(f"{entry['material']}_mesh")
        mesh.from_pydata(vertices, [], triangles)
        mesh.update()
        obj = bpy.data.objects.new(f"{spec['scene']}-{entry['material']}", mesh)
        bpy.context.scene.collection.objects.link(obj)

        # Preserve the ORIGINAL smoothed vertex normals across the UV-split vertices.
        # Letting Blender recompute normals from each chart's face subset would turn
        # every chart boundary into a visible shading crease as well as a UV seam.

        uv_layer = mesh.uv_layers.new(name="UVMap")
        for polygon in mesh.polygons:
            uvs = face_uvs[polygon.index]
            for local, loop_index in enumerate(polygon.loop_indices):
                uv_layer.data[loop_index].uv = uvs[local]

        # COLOR_0 macro variation (glTF multiplies it into base colour).
        if macro > 0:
            colors = mesh.color_attributes.new(name="T45Macro", type="FLOAT_COLOR", domain="POINT")
            for vertex_index, vertex in enumerate(mesh.vertices):
                tint = macro_tint(vertex.co.x, -vertex.co.y, macro)
                colors.data[vertex_index].color = (tint, tint, tint, 1.0)

        for polygon in mesh.polygons:
            polygon.use_smooth = True
        try:
            mesh.normals_split_custom_set_from_vertices(slot_normals)
        except AttributeError:
            # Older Blender API: smooth shading still works; only the seam normal
            # preservation is unavailable. The exporter remains valid.
            pass
        mesh.materials.append(make_material(entry["material"], entry["maps"], tiling, macro > 0))

        # Face-centroid statistics (what lib/terrain.ts measures on the exported GLB):
        # heights are the mean of the four corners; slopes come from the smooth normals.
        face_heights = sorted(quad["mean"] for quad in faces)
        face_slopes = sorted(quad["slope"] for quad in faces)

        def percentile(values, fraction):
            return values[min(len(values) - 1, max(0, int(len(values) * fraction)))]

        steep_charts = sum(1 for key in chart_order if key != "flat")
        objects.append(
            {
                "object": obj,
                "name": obj.name,
                "material": entry["material"],
                "triangles": len(triangles),
                "vertices": len(vertices),
                "meanHeight": round(sum(face_heights) / max(1, len(face_heights)), 2),
                "faceMinHeight": round(face_heights[0], 3),
                "faceMaxHeight": round(face_heights[-1], 3),
                "faceP50Height": round(percentile(face_heights, 0.5), 3),
                "faceP10SlopeDeg": round(percentile(face_slopes, 0.1), 2),
                "faceP50SlopeDeg": round(percentile(face_slopes, 0.5), 2),
                "faceP90SlopeDeg": round(percentile(face_slopes, 0.9), 2),
                "flatBelow10Deg": sum(1 for slope in face_slopes if slope < 10.0),
                "steepAbove45Deg": sum(1 for slope in face_slopes if slope > 45.0),
                "projection": f"charted-planar:{axis}:flat+{steep_charts}steep@{UV_FLAT_MAX_DEG:g}deg",
                "uvCharts": [{"chart": key, **charts[key]} for key in chart_order],
                "band": {
                    "elevationBand": entry["elevationBand"],
                    "assignment": assignment(index),
                    "tilingMeters": tiling,
                },
            }
        )

    # Border skirt: a vertical wall from every grid edge post down by `skirtMeters`,
    # using the rock band material. Without it the DEM slab shows an open horizon edge.
    if skirt > 0:
        rock = bands[rock_index]
        ring = []
        for column in range(resolution):
            ring.append((column, 0))
        for row in range(1, resolution):
            ring.append((resolution - 1, row))
        for column in range(resolution - 2, -1, -1):
            ring.append((column, resolution - 1))
        for row in range(resolution - 2, 0, -1):
            ring.append((0, row))
        skirt_vertices = []
        for column, row in ring:
            skirt_vertices.append((scene_x(column), -scene_z(row), height_at(column, row)))
        skirt_vertices.extend([(x, y, z - skirt) for x, y, z in skirt_vertices])
        count = len(ring)
        # UVs run along the border arc length. The ring is closed by a pair of duplicated
        # vertices carrying arc = perimeter, so the last quad does NOT jump from
        # perimeter back to 0 (the T68 skirt 100-185x wrap seam).
        arc = [0.0]
        for index in range(1, count):
            previous = skirt_vertices[index - 1]
            current = skirt_vertices[index]
            arc.append(arc[-1] + math.hypot(current[0] - previous[0], current[1] - previous[1]))
        perimeter = arc[-1] + math.hypot(
            skirt_vertices[0][0] - skirt_vertices[count - 1][0],
            skirt_vertices[0][1] - skirt_vertices[count - 1][1],
        )
        top_close = len(skirt_vertices)
        skirt_vertices.append(skirt_vertices[0])
        bottom_close = len(skirt_vertices)
        skirt_vertices.append(skirt_vertices[count])
        skirt_faces = []
        for index in range(count):
            top_a = index
            top_b = index + 1 if index + 1 < count else top_close
            bottom_a = index + count
            bottom_b = index + 1 + count if index + 1 < count else bottom_close
            skirt_faces.append((top_a, top_b, bottom_b))
            skirt_faces.append((top_a, bottom_b, bottom_a))
        mesh = bpy.data.meshes.new("skirt_mesh")
        mesh.from_pydata(skirt_vertices, [], skirt_faces)
        mesh.update()
        uv_layer = mesh.uv_layers.new(name="UVMap")
        # Along-border arc length gives the skirt a stable horizontal U; the vertical V is
        # the drop below the rim. Projecting X/Z smeared the wall texture vertically wherever
        # the border ran north-south.
        tiling = float(rock["tilingMeters"])
        uv_by_vertex = [(arc[index] / tiling, 0.0) for index in range(count)]
        uv_by_vertex.extend((arc[index] / tiling, -skirt / tiling) for index in range(count))
        uv_by_vertex.append((perimeter / tiling, 0.0))
        uv_by_vertex.append((perimeter / tiling, -skirt / tiling))
        for polygon in mesh.polygons:
            for loop_index in polygon.loop_indices:
                uv_layer.data[loop_index].uv = uv_by_vertex[mesh.loops[loop_index].vertex_index]
        obj = bpy.data.objects.new(f"{spec['scene']}-skirt", mesh)
        bpy.context.scene.collection.objects.link(obj)
        mesh.materials.append(make_material(f"{rock['material']}-skirt", rock["maps"], float(rock["tilingMeters"]), False))
        objects.append(
            {
                "object": obj,
                "name": obj.name,
                "material": f"{rock['material']}-skirt",
                "triangles": len(skirt_faces),
                "vertices": len(skirt_vertices),
                "meanHeight": 0.0,
                "faceMinHeight": None,
                "faceMaxHeight": None,
                "projection": "border-arc-closed",
                "band": {"elevationBand": None, "assignment": "border-skirt", "tilingMeters": tiling},
            }
        )
    return objects


def main():
    spec = read_spec()
    bpy.ops.wm.read_factory_settings(use_empty=True)
    meta, heights = read_heightmap(spec)
    if not os.path.exists(spec["heightmapMeta"]):
        raise SystemExit(f"build_terrain.py: missing {spec['heightmapMeta']}")
    report = {"scene": spec["scene"], "blender": bpy.app.version_string}
    objects = build(spec, meta, heights, report)
    if not objects:
        raise SystemExit("build_terrain.py: no terrain faces survived the water filter")

    bpy.ops.object.select_all(action="DESELECT")
    for entry in objects:
        entry["object"].select_set(True)
    bpy.context.view_layer.objects.active = objects[0]["object"]

    output = spec["output"]
    os.makedirs(os.path.dirname(output["glb"]), exist_ok=True)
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
        export_image_format="JPEG",
        export_jpeg_quality=85,
        export_animations=False,
        export_cameras=False,
        export_lights=False,
        export_all_vertex_colors=True,
    )
    if output.get("blend"):
        os.makedirs(os.path.dirname(output["blend"]), exist_ok=True)
        bpy.ops.wm.save_as_mainfile(filepath=output["blend"], compress=True)

    report.update(
        {
            "resolution": meta["resolution"],
            "sizeMeters": meta["sizeMeters"],
            "metresPerPost": meta["metresPerPost"],
            "minHeight": meta["minMeters"],
            "maxHeight": meta["maxMeters"],
            "waterLevel": spec.get("waterLevel"),
            "triangles": sum(entry["triangles"] for entry in objects),
            "vertices": sum(entry["vertices"] for entry in objects),
            "skirtMeters": spec.get("skirtMeters"),
            "materials": [
                {
                    "material": entry["material"],
                    "elevationBand": entry["elevationBand"],
                    "assignment": entry.get("assignment", "elevation"),
                    "tilingMeters": entry["tilingMeters"],
                }
                for entry in spec["materials"]
            ],
            "objects": [{key: value for key, value in entry.items() if key != "object"} for entry in objects],
        }
    )
    with open(output["build"], "w", encoding="utf-8") as handle:
        json.dump(report, handle, indent=4)


main()
