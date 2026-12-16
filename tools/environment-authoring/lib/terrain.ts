/**
 * Terrain GLB geometry analysis + band gates (T57c, UV seam gate T69).
 *
 * T56 reviewed the T52 terrain by reading the shipped GLB and found:
 *   - 35,078 shore-rock faces below the 0.7 m sand top (24,876 of them flat), i.e.
 *     wall-projected marble strips painted across the beach;
 *   - 8,610 limestone faces below 120 m and 13,238 grass faces above 120 m on the
 *     landscape, i.e. a hard stair-stepped elevation contour;
 *   - a 40 m forest rock band whose boundary read as a straight diagonal.
 *
 * This module re-measures the exact artefact from the GLB bytes (triangle centroid
 * height and smooth-normal slope, the same quantities T56 used) and evaluates the
 * recipe's `bandGates` / `seamGate`. It is called twice: once by `--mesh-terrain`
 * (fail the build) and once by `--validate` (fail the promotion gate), so a stale
 * build report cannot mask a bad mesh.
 *
 * The seam metric is deliberately about BLENDING, not about a clean contour: a hard
 * elevation boundary is crossed once per XZ transect and has no material on the wrong
 * side of the nominal bound; a fringed/dithered boundary interleaves the two materials
 * across several metres of height. `changesPerTransect`, `floorFacesAboveBoundary` and
 * the boundary height span therefore measure "is the transition a blend".
 */

import { parseGlb, type Gltf } from './glb';
import { assert, round } from './util';
import type { SceneRecipe, TerrainFaceGate, TerrainSeamGate } from './scene';

/** One material band measured from the shipped terrain GLB. */
export type TerrainUvBand = {
    /** Human-readable metric definition (same for every band). */
    metric: string;
    tilingMeters: number;
    triangles: number;
    /** Faces whose max UV edge exceeds UV_SEAM_RATIO x the tiled world edge. */
    violatingFaces: number;
    violatingShare: number;
    over50Faces: number;
    worstRatio: number;
    maxUvEdge: number;
    maxWorldEdge: number;
};

export type TerrainBandGeometry = {
    material: string;
    skirt: boolean;
    triangles: number;
    minHeightMeters: number;
    maxHeightMeters: number;
    p10HeightMeters: number;
    p50HeightMeters: number;
    p90HeightMeters: number;
    p10SlopeDeg: number;
    p50SlopeDeg: number;
    p90SlopeDeg: number;
    /** Geometric face-normal slope percentiles (cross-product normal, no averaging). */
    p10GeomSlopeDeg: number;
    p50GeomSlopeDeg: number;
    p90GeomSlopeDeg: number;
    flatBelow10Deg: number;
    steepAbove45Deg: number;
    /** The T68 claim metric, measured from averaged smooth vertex normals. */
    facesBelow20DegSmooth: number;
    /** The same threshold measured from geometric face normals, for disclosure. */
    facesBelow20DegGeometric: number;
    /** T69 UV seam metric measured from the shipped TEXCOORD_0 accessor. */
    uv: TerrainUvBand;
    /** Per-triangle samples kept for gate evaluation (scene frame, metres / degrees). */
    heights: Float32Array;
    slopes: Float32Array;
};

/** Seam metrics measured on 4 m XZ columns from the terrain GLB. */
export type TerrainSeamMeasurement = {
    materials: [string, string];
    boundaryMeters: number;
    transitionMeters: number;
    zoneCells: number;
    mixedCells: number;
    /** Informational: 4 m zone cells containing both materials (patch-edge density). */
    mixedCellShare: number;
    /** XZ transects (rows/columns) in the zone that cross the boundary at least once. */
    seamTransects: number;
    /** Total dominant-material changes along those transects. */
    seamChanges: number;
    /**
     * Mean material changes per crossing transect. A hard contour = 1.0 (cross once);
     * an interleaved/dithered/ditched boundary crosses repeatedly (> 1.6).
     */
    changesPerTransect: number | null;
    floorFaces: number;
    floorFacesAboveBoundary: number;
    floorShareAboveBoundary: number | null;
    upperFaces: number;
    upperFacesBelowBoundary: number;
    upperShareBelowBoundary: number | null;
    verticalOverlapP50Meters: number | null;
    verticalOverlapMaxMeters: number | null;
    boundaryHeightP10Meters: number | null;
    boundaryHeightP90Meters: number | null;
    boundaryHeightSpanMeters: number | null;
};

export type TerrainCell = {
    x: number;
    z: number;
    /** Every triangle centroid height in this cell (for the zone mean). */
    heights: number[];
    /** Triangle count per material in this cell. */
    materialCount: Map<string, number>;
    /** Lowest triangle centroid height per material in this cell. */
    materialMin: Map<string, number>;
    /** Highest triangle centroid height per material in this cell. */
    materialMax: Map<string, number>;
};

export type TerrainGeometry = {
    bands: TerrainBandGeometry[];
    totalTriangles: number;
    /** 4 m XZ columns with per-material heights, used for the seam metric. */
    cells: Map<string, TerrainCell>;
};

const CELL_METERS = 4;
/**
 * T68 UV seam metric. For each triangle: worst UV edge divided by
 * (worst world edge / tilingMeters). A linear chart projection gives ~1; a projection
 * that changes basis between the triangle's corners gives large values (T57c: up to
 * 409x). Non-skirt bands must have ZERO faces over this threshold.
 */
export const UV_SEAM_RATIO = 10;
/** Border skirts are authored walls with their own closed-ring arc mapping; this is
 *  their separate allowance, reported independently from the non-skirt gate. */
export const SKIRT_MAX_UV_VIOLATING_FACES = 2;
const UV_METRIC =
    'max TEXCOORD_0 edge / (max world-space edge / tilingMeters); >10x means the UV basis changes inside a triangle';


/** Read a float VEC3/SCALAR accessor into a flat array (stride-aware). */
function readFloats(gltf: Gltf, bin: Buffer, index: number): Float32Array {
    const accessor = gltf.accessors?.[index];
    assert(accessor !== undefined, `terrain: accessor ${index} missing`);
    assert(accessor.bufferView !== undefined, `terrain: accessor ${index} has no bufferView`);
    assert(accessor.componentType === 5126, `terrain: accessor ${index} is not float32`);
    const view = gltf.bufferViews?.[accessor.bufferView];
    assert(view !== undefined, `terrain: bufferView ${accessor.bufferView} missing`);
    const components = accessor.type === 'VEC3' ? 3 : accessor.type === 'VEC2' ? 2 : 1;
    const stride = view.byteStride ?? components * 4;
    const base = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    const out = new Float32Array(accessor.count * components);
    for (let element = 0; element < accessor.count; element += 1) {
        for (let component = 0; component < components; component += 1) {
            out[element * components + component] = data.getFloat32(base + element * stride + component * 4, true);
        }
    }
    return out;
}

/** Read an index accessor (uint16/uint32) into a flat array. */
function readIndices(gltf: Gltf, bin: Buffer, index: number): Uint32Array {
    const accessor = gltf.accessors?.[index];
    assert(accessor !== undefined, `terrain: accessor ${index} missing`);
    assert(accessor.bufferView !== undefined, `terrain: accessor ${index} has no bufferView`);
    const view = gltf.bufferViews?.[accessor.bufferView];
    assert(view !== undefined, `terrain: bufferView ${accessor.bufferView} missing`);
    const width = accessor.componentType === 5125 ? 4 : accessor.componentType === 5123 ? 2 : 1;
    const stride = view.byteStride ?? width;
    const base = (view.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const data = new DataView(bin.buffer, bin.byteOffset, bin.byteLength);
    const out = new Uint32Array(accessor.count);
    for (let element = 0; element < accessor.count; element += 1) {
        const at = base + element * stride;
        out[element] = width === 4 ? data.getUint32(at, true) : width === 2 ? data.getUint16(at, true) : data.getUint8(at);
    }
    return out;
}

function percentile(sorted: Float32Array, fraction: number): number {
    if (sorted.length === 0) return 0;
    const at = Math.min(sorted.length - 1, Math.max(0, Math.floor(sorted.length * fraction)));
    return sorted[at];
}

/**
 * Measure every terrain material band from the shipped GLB.
 *
 * Triangles are grouped by material name; `<rock>-skirt` objects are flagged and
 * excluded from the band gates (the skirt is an authored border wall, not terrain
 * surface). Two slope quantities are recorded:
 *  - smooth-normal slope: averaged vertex NORMAL, exactly the way T56 measured it and
 *    the metric the recipe band gates use;
 *  - geometric face-normal slope: cross product of the triangle edges.
 * T68 found the forest rock "5/27,742 below 20deg" claim used the smooth metric while
 * geometric normals give 658; both are reported in every band row and the analysis
 * records which one gates.
 *
 * The T69 UV seam metric reads TEXCOORD_0 from the same triangles:
 *   ratio = max UV edge / (max world edge / tilingMeters)
 * Non-skirt bands must have zero faces over UV_SEAM_RATIO; skirts are measured with
 * their own closed-ring arc mapping and reported separately.
 */
export function analyseTerrainGeometry(path: string, tilingMeters: Record<string, number> = {}): TerrainGeometry {
    const { gltf, bin } = parseGlb(path);
    const materials = gltf.materials ?? [];
    type Bucket = { heights: number[]; slopes: number[]; geomSlopes: number[]; uv: TerrainUvBand };
    const buckets = new Map<string, Bucket>();
    const cells: TerrainGeometry['cells'] = new Map();
    let totalTriangles = 0;

    for (const mesh of gltf.meshes ?? []) {
        for (const primitive of mesh.primitives) {
            const materialName = primitive.material !== undefined ? materials[primitive.material]?.name ?? `#${primitive.material}` : 'unmaterialed';
            const tiling = tilingMeters[materialName] ?? tilingMeters[materialName.replace(/-skirt$/, '')] ?? 1;
            const bucket =
                buckets.get(materialName) ??
                ({
                    heights: [],
                    slopes: [],
                    geomSlopes: [],
                    uv: { metric: UV_METRIC, tilingMeters: tiling, triangles: 0, violatingFaces: 0, violatingShare: 0, over50Faces: 0, worstRatio: 0, maxUvEdge: 0, maxWorldEdge: 0 }
                } satisfies Bucket);
            buckets.set(materialName, bucket);
            const positionIndex = primitive.attributes['POSITION'];
            const normalIndex = primitive.attributes['NORMAL'];
            const uvIndex = primitive.attributes['TEXCOORD_0'];
            assert(positionIndex !== undefined && normalIndex !== undefined, `${path}: terrain primitive ${materialName} lacks POSITION/NORMAL`);
            assert(uvIndex !== undefined, `${path}: terrain primitive ${materialName} lacks TEXCOORD_0 (UV seam gate needs it)`);
            assert(primitive.indices !== undefined, `${path}: terrain primitive ${materialName} is not indexed`);
            const positions = readFloats(gltf, bin, positionIndex);
            const normals = readFloats(gltf, bin, normalIndex);
            const uvs = readFloats(gltf, bin, uvIndex);
            const indices = readIndices(gltf, bin, primitive.indices);
            totalTriangles += Math.floor(indices.length / 3);
            for (let at = 0; at + 2 < indices.length; at += 3) {
                const ia = indices[at];
                const ib = indices[at + 1];
                const ic = indices[at + 2];
                const ax = positions[ia * 3];
                const ay = positions[ia * 3 + 1];
                const az = positions[ia * 3 + 2];
                const bx = positions[ib * 3];
                const by = positions[ib * 3 + 1];
                const bz = positions[ib * 3 + 2];
                const dx = positions[ic * 3];
                const dy = positions[ic * 3 + 1];
                const dz = positions[ic * 3 + 2];
                const cx = (ax + bx + dx) / 3;
                const cy = (ay + by + dy) / 3;
                const cz = (az + bz + dz) / 3;
                const nx = (normals[ia * 3] + normals[ib * 3] + normals[ic * 3]) / 3;
                const ny = (normals[ia * 3 + 1] + normals[ib * 3 + 1] + normals[ic * 3 + 1]) / 3;
                const nz = (normals[ia * 3 + 2] + normals[ib * 3 + 2] + normals[ic * 3 + 2]) / 3;
                const length = Math.hypot(nx, ny, nz) || 1;
                // 0° = horizontal, 90° = vertical wall.
                const slope = (Math.acos(Math.min(1, Math.abs(ny / length))) * 180) / Math.PI;
                // Geometric face normal (right-hand cross product), for the disclosed
                // second rock-slope measurement.
                const e1x = bx - ax;
                const e1y = by - ay;
                const e1z = bz - az;
                const e2x = dx - ax;
                const e2y = dy - ay;
                const e2z = dz - az;
                const gx = e1y * e2z - e1z * e2y;
                const gy = e1z * e2x - e1x * e2z;
                const gz = e1x * e2y - e1y * e2x;
                const glength = Math.hypot(gx, gy, gz) || 1;
                const geomSlope = (Math.acos(Math.min(1, Math.abs(gy / glength))) * 180) / Math.PI;
                bucket.heights.push(cy);
                bucket.slopes.push(slope);
                bucket.geomSlopes.push(geomSlope);
                bucket.uv.triangles += 1;
                if (bucket.uv.tilingMeters !== tiling) {
                    // One tiling per material is an invariant; record would be ambiguous.
                    throw new Error(`${path}: material ${materialName} appears with two tilings (${bucket.uv.tilingMeters}, ${tiling})`);
                }

                const worldEdge = Math.max(Math.hypot(bx - ax, by - ay, bz - az), Math.hypot(dx - bx, dy - by, dz - bz), Math.hypot(ax - dx, ay - dy, az - dz));
                const uvEdge = Math.max(
                    Math.hypot(uvs[ib * 2] - uvs[ia * 2], uvs[ib * 2 + 1] - uvs[ia * 2 + 1]),
                    Math.hypot(uvs[ic * 2] - uvs[ib * 2], uvs[ic * 2 + 1] - uvs[ib * 2 + 1]),
                    Math.hypot(uvs[ia * 2] - uvs[ic * 2], uvs[ia * 2 + 1] - uvs[ic * 2 + 1])
                );
                if (worldEdge > 1e-9) {
                    const ratio = uvEdge / (worldEdge / tiling);
                    bucket.uv.maxUvEdge = Math.max(bucket.uv.maxUvEdge, uvEdge);
                    bucket.uv.maxWorldEdge = Math.max(bucket.uv.maxWorldEdge, worldEdge);
                    bucket.uv.worstRatio = Math.max(bucket.uv.worstRatio, ratio);
                    if (ratio > UV_SEAM_RATIO) bucket.uv.violatingFaces += 1;
                    if (ratio > 50) bucket.uv.over50Faces += 1;
                }

                const key = `${Math.floor(cx / CELL_METERS)}:${Math.floor(cz / CELL_METERS)}`;
                const cell = cells.get(key) ?? { x: Math.floor(cx / CELL_METERS), z: Math.floor(cz / CELL_METERS), heights: [], materialCount: new Map<string, number>(), materialMin: new Map<string, number>(), materialMax: new Map<string, number>() };
                cell.heights.push(cy);
                cell.materialCount.set(materialName, (cell.materialCount.get(materialName) ?? 0) + 1);
                cell.materialMin.set(materialName, Math.min(cell.materialMin.get(materialName) ?? Number.POSITIVE_INFINITY, cy));
                cell.materialMax.set(materialName, Math.max(cell.materialMax.get(materialName) ?? Number.NEGATIVE_INFINITY, cy));
                cells.set(key, cell);
            }
        }
    }

    const bands: TerrainBandGeometry[] = [...buckets.entries()].map(([material, bucket]) => {
        const heights = Float32Array.from(bucket.heights);
        const slopes = Float32Array.from(bucket.slopes);
        const geomSlopes = Float32Array.from(bucket.geomSlopes);
        const sortedHeights = Float32Array.from(heights).sort();
        const sortedSlopes = Float32Array.from(slopes).sort();
        const sortedGeomSlopes = Float32Array.from(geomSlopes).sort();
        const uv = {
            ...bucket.uv,
            violatingShare: round(bucket.uv.violatingFaces / Math.max(1, bucket.uv.triangles), 4),
            worstRatio: round(bucket.uv.worstRatio, 3),
            maxUvEdge: round(bucket.uv.maxUvEdge, 3),
            maxWorldEdge: round(bucket.uv.maxWorldEdge, 3)
        };
        return {
            material,
            skirt: material.endsWith('-skirt'),
            triangles: heights.length,
            minHeightMeters: round(sortedHeights[0] ?? 0, 3),
            maxHeightMeters: round(sortedHeights[sortedHeights.length - 1] ?? 0, 3),
            p10HeightMeters: round(percentile(sortedHeights, 0.1), 3),
            p50HeightMeters: round(percentile(sortedHeights, 0.5), 3),
            p90HeightMeters: round(percentile(sortedHeights, 0.9), 3),
            p10SlopeDeg: round(percentile(sortedSlopes, 0.1), 2),
            p50SlopeDeg: round(percentile(sortedSlopes, 0.5), 2),
            p90SlopeDeg: round(percentile(sortedSlopes, 0.9), 2),
            p10GeomSlopeDeg: round(percentile(sortedGeomSlopes, 0.1), 2),
            p50GeomSlopeDeg: round(percentile(sortedGeomSlopes, 0.5), 2),
            p90GeomSlopeDeg: round(percentile(sortedGeomSlopes, 0.9), 2),
            flatBelow10Deg: slopes.reduce((count, value) => count + (value < 10 ? 1 : 0), 0),
            steepAbove45Deg: slopes.reduce((count, value) => count + (value > 45 ? 1 : 0), 0),
            facesBelow20DegSmooth: slopes.reduce((count, value) => count + (value < 20 ? 1 : 0), 0),
            facesBelow20DegGeometric: geomSlopes.reduce((count, value) => count + (value < 20 ? 1 : 0), 0),
            uv,
            heights,
            slopes
        };
    });

    return { bands, totalTriangles, cells };
}

/** Evaluate one material's face gates; returns human-readable failures. */
function evaluateFaceGate(geometry: TerrainGeometry, gate: TerrainFaceGate): string[] {
    const failures: string[] = [];
    const band = geometry.bands.find((candidate) => candidate.material === gate.material && !candidate.skirt);
    if (band === undefined) return [`terrain gate: material ${gate.material} is absent from the GLB`];
    if (gate.minFaceHeightMeters !== undefined && band.minHeightMeters < gate.minFaceHeightMeters) {
        const below = band.heights.reduce((count, value) => count + (value < gate.minFaceHeightMeters! ? 1 : 0), 0);
        failures.push(`${gate.material}: ${below} faces below ${gate.minFaceHeightMeters} m (lowest ${band.minHeightMeters} m)`);
    }
    if (gate.maxFaceHeightMeters !== undefined && band.maxHeightMeters > gate.maxFaceHeightMeters) {
        const above = band.heights.reduce((count, value) => count + (value > gate.maxFaceHeightMeters! ? 1 : 0), 0);
        failures.push(`${gate.material}: ${above} faces above ${gate.maxFaceHeightMeters} m (highest ${band.maxHeightMeters} m)`);
    }
    if (gate.minFaceSlopeDeg !== undefined) {
        const flat = band.slopes.reduce((count, value) => count + (value < gate.minFaceSlopeDeg! ? 1 : 0), 0);
        const share = flat / Math.max(1, band.triangles);
        const allowed = gate.maxSlopeViolationShare ?? 0;
        if (share > allowed) failures.push(`${gate.material}: ${flat}/${band.triangles} faces (${round(share, 3)}) flatter than ${gate.minFaceSlopeDeg}°, allowed ${allowed}`);
    }
    if (gate.maxFlatFacesBelow !== undefined) {
        const limit = gate.maxFlatFacesBelow;
        let count = 0;
        for (let index = 0; index < band.triangles; index += 1) {
            if (band.heights[index] < limit.heightMeters && band.slopes[index] < limit.slopeDeg) count += 1;
        }
        if (count > limit.maxCount) failures.push(`${gate.material}: ${count} flat (<${limit.slopeDeg}°) faces below ${limit.heightMeters} m, allowed ${limit.maxCount} (wall-projection zebra)`);
    }
    return failures;
}

/**
 * Seam metric between two materials on 4 m XZ columns.
 *
 * A hard contour produces columns where the two materials meet at one height: the
 * vertical overlap (highest floor face − lowest upper face in the same column) is ~0.
 * A fringed/dithered boundary overlaps vertically across the blend width. The
 * boundary-span metric additionally proves the boundary midpoint is not a contour.
 */
export function measureTerrainSeam(geometry: TerrainGeometry, gate: TerrainSeamGate): TerrainSeamMeasurement {
    const [floorMaterial, upperMaterial] = gate.materials;
    let zoneCells = 0;
    let mixedCells = 0;
    const overlaps: number[] = [];
    const boundaryHeights: number[] = [];
    // Dominant material per zone cell, keyed by the 4 m column so the transect scan
    // below can walk rows/columns in order.
    const zone = new Map<string, { x: number; z: number; material: string }>();
    for (const [key, cell] of geometry.cells) {
        const floorCount = cell.materialCount.get(floorMaterial) ?? 0;
        const upperCount = cell.materialCount.get(upperMaterial) ?? 0;
        if (floorCount + upperCount === 0) continue;
        const meanHeight = cell.heights.reduce((total, value) => total + value, 0) / cell.heights.length;
        if (Math.abs(meanHeight - gate.boundaryMeters) > gate.transitionMeters) continue;
        zoneCells += 1;
        zone.set(key, { x: cell.x, z: cell.z, material: floorCount >= upperCount ? floorMaterial : upperMaterial });
        if (floorCount > 0 && upperCount > 0) {
            mixedCells += 1;
            const floorHigh = cell.materialMax.get(floorMaterial) ?? meanHeight;
            const upperLow = cell.materialMin.get(upperMaterial) ?? meanHeight;
            overlaps.push(floorHigh - upperLow);
            boundaryHeights.push((floorHigh + upperLow) / 2);
        }
    }
    // Transect scan: walk each zone row (constant z) and column (constant x) in 4 m
    // steps and count dominant-material changes. A hard boundary is crossed once per
    // transect; a blended boundary is crossed back and forth.
    const rows = new Map<number, Array<{ x: number; material: string }>>();
    const columns = new Map<number, Array<{ z: number; material: string }>>();
    for (const cell of zone.values()) {
        const row = rows.get(cell.z) ?? [];
        row.push({ x: cell.x, material: cell.material });
        rows.set(cell.z, row);
        const column = columns.get(cell.x) ?? [];
        column.push({ z: cell.z, material: cell.material });
        columns.set(cell.x, column);
    }
    let seamTransects = 0;
    let seamChanges = 0;
    const scan = (items: Array<{ material: string }>): void => {
        let changes = 0;
        for (let index = 1; index < items.length; index += 1) if (items[index].material !== items[index - 1].material) changes += 1;
        if (changes === 0) return;
        seamTransects += 1;
        seamChanges += changes;
    };
    for (const row of rows.values()) scan(row.sort((left, right) => left.x - right.x));
    for (const column of columns.values()) scan(column.sort((left, right) => left.z - right.z));
    // Material-on-the-wrong-side accounting. `upperFacesBelowBoundary` must be zero
    // (the upward-only classification guarantees it); `floorFacesAboveBoundary` is the
    // authored blend and is capped as a share of the floor band.
    const floorBand = geometry.bands.find((band) => band.material === floorMaterial && !band.skirt);
    const upperBand = geometry.bands.find((band) => band.material === upperMaterial && !band.skirt);
    let floorFacesAboveBoundary = 0;
    if (floorBand !== undefined) for (let index = 0; index < floorBand.triangles; index += 1) if (floorBand.heights[index] > gate.boundaryMeters) floorFacesAboveBoundary += 1;
    let upperFacesBelowBoundary = 0;
    if (upperBand !== undefined) for (let index = 0; index < upperBand.triangles; index += 1) if (upperBand.heights[index] < gate.boundaryMeters) upperFacesBelowBoundary += 1;
    const floorFaces = floorBand?.triangles ?? 0;
    const upperFaces = upperBand?.triangles ?? 0;
    const sortedOverlaps = overlaps.slice().sort((left, right) => left - right);
    const sortedBoundaries = boundaryHeights.slice().sort((left, right) => left - right);
    const at = (values: number[], fraction: number): number | null => (values.length === 0 ? null : round(values[Math.min(values.length - 1, Math.floor(values.length * fraction))], 3));
    const p10 = at(sortedBoundaries, 0.1);
    const p90 = at(sortedBoundaries, 0.9);
    return {
        materials: gate.materials,
        boundaryMeters: gate.boundaryMeters,
        transitionMeters: gate.transitionMeters,
        zoneCells,
        mixedCells,
        mixedCellShare: round(mixedCells / Math.max(1, zoneCells), 4),
        seamTransects,
        seamChanges,
        changesPerTransect: seamTransects === 0 ? null : round(seamChanges / seamTransects, 3),
        floorFaces,
        floorFacesAboveBoundary,
        floorShareAboveBoundary: floorFaces === 0 ? null : round(floorFacesAboveBoundary / floorFaces, 4),
        upperFaces,
        upperFacesBelowBoundary,
        upperShareBelowBoundary: upperFaces === 0 ? null : round(upperFacesBelowBoundary / upperFaces, 4),
        verticalOverlapP50Meters: at(sortedOverlaps, 0.5),
        verticalOverlapMaxMeters: sortedOverlaps.length === 0 ? null : round(sortedOverlaps[sortedOverlaps.length - 1], 3),
        boundaryHeightP10Meters: p10,
        boundaryHeightP90Meters: p90,
        boundaryHeightSpanMeters: p10 === null || p90 === null ? null : round(p90 - p10, 3)
    };
}

export type TerrainGateResult = {
    ok: boolean;
    faceFailures: string[];
    uvFailures: string[];
    seam: { measurement: TerrainSeamMeasurement; gate: TerrainSeamGate; failures: string[] } | null;
};

/** Serializable band row (the per-face sample arrays stay in memory only). */
export type TerrainBandRow = Omit<TerrainBandGeometry, 'heights' | 'slopes'>;

/** Machine-readable terrain analysis written beside terrain.json (T69). */
export type TerrainAnalysisReport = {
    schema: 'environment-authoring.terrain-analysis/v1';
    scene: string;
    totalTriangles: number;
    bands: TerrainBandRow[];
    gates: { ok: boolean; faceFailures: string[]; uvFailures: string[] };
    /** T69 UV seam gate summary; the same per-band numbers are also in bands[].uv. */
    uvSeams: {
        metric: string;
        ratioThreshold: number;
        nonSkirtViolatingFaces: number;
        skirtViolatingFaces: number;
        skirtMaxViolatingFaces: number;
        bands: Array<{ material: string; skirt: boolean } & TerrainUvBand>;
    };
    /**
     * The band gates use averaged smooth vertex-normal slope (T56 metric); geometric
     * face-normal slopes and the below-20deg counts are disclosed separately.
     */
    slopeMetric: string;
    seam: (TerrainSeamMeasurement & { gate: TerrainSeamGate | null; ok: boolean; failures: string[] }) | null;
};

/** Measure + gate one scene's shipped terrain GLB. */
export function analyseSceneTerrain(path: string, scene: SceneRecipe): { report: TerrainAnalysisReport; geometry: TerrainGeometry; result: TerrainGateResult } {
    // Tiling is an authored per-material value; the skirt uses the last band's tiling.
    const tilings: Record<string, number> = {};
    for (const material of scene.terrain.materials) {
        tilings[material.material] = material.tilingMeters;
        tilings[`${material.material}-skirt`] = material.tilingMeters;
    }
    const geometry = analyseTerrainGeometry(path, tilings);
    const result = evaluateTerrainGates(geometry, scene);
    const uvBands = geometry.bands.map((band) => ({ material: band.material, skirt: band.skirt, ...band.uv }));
    const report: TerrainAnalysisReport = {
        schema: 'environment-authoring.terrain-analysis/v1',
        scene: scene.id,
        totalTriangles: geometry.totalTriangles,
        bands: geometry.bands.map(({ heights: _heights, slopes: _slopes, ...row }) => row),
        gates: { ok: result.faceFailures.length === 0 && result.uvFailures.length === 0, faceFailures: result.faceFailures, uvFailures: result.uvFailures },
        uvSeams: {
            metric: UV_METRIC,
            ratioThreshold: UV_SEAM_RATIO,
            nonSkirtViolatingFaces: uvBands.filter((band) => !band.skirt).reduce((total, band) => total + band.violatingFaces, 0),
            skirtViolatingFaces: uvBands.filter((band) => band.skirt).reduce((total, band) => total + band.violatingFaces, 0),
            skirtMaxViolatingFaces: SKIRT_MAX_UV_VIOLATING_FACES,
            bands: uvBands
        },
        slopeMetric:
            'recipe band gates use averaged smooth vertex-normal slope (T56 metric); geometric face-normal slope, p10/p50/p90GeomSlopeDeg and facesBelow20DegGeometric are reported for disclosure',
        seam:
            result.seam === null
                ? null
                : { ...result.seam.measurement, gate: result.seam.gate, ok: result.seam.failures.length === 0, failures: result.seam.failures }
    };
    return { report, geometry, result };
}

/** Evaluate every authored terrain gate for one scene against the measured GLB. */
export function evaluateTerrainGates(geometry: TerrainGeometry, scene: SceneRecipe): TerrainGateResult {
    const faceFailures: string[] = [];
    for (const gate of scene.terrain.bandGates ?? []) faceFailures.push(...evaluateFaceGate(geometry, gate));
    // UV seam gate: every non-skirt band must have ZERO faces over 10x; the border
    // skirt has a separate allowance because its arc ring is authored wall geometry.
    const uvFailures: string[] = [];
    for (const band of geometry.bands) {
        const allowed = band.skirt ? SKIRT_MAX_UV_VIOLATING_FACES : 0;
        if (band.uv.violatingFaces > allowed) {
            uvFailures.push(
                `${band.material}: ${band.uv.violatingFaces}/${band.triangles} ${band.skirt ? 'skirt' : 'non-skirt'} faces exceed ${UV_SEAM_RATIO}x UV/world edge ratio (worst ${band.uv.worstRatio}x, allowed ${allowed})`
            );
        }
    }
    let seam: TerrainGateResult['seam'] = null;
    if (scene.terrain.seamGate !== undefined) {
        const gate = scene.terrain.seamGate;
        const measurement = measureTerrainSeam(geometry, gate);
        const failures: string[] = [];
        if (measurement.mixedCells === 0) {
            failures.push(`seam ${gate.materials[0]}/${gate.materials[1]}: no 4 m column contains both materials in the transition zone — the boundary is a hard line, not a blend`);
        } else {
            if ((measurement.changesPerTransect ?? 0) < gate.minChangesPerTransect) {
                failures.push(
                    `seam ${gate.materials[0]}/${gate.materials[1]}: ${measurement.seamChanges} material changes over ${measurement.seamTransects} crossing transects (${measurement.changesPerTransect} per transect), need ${gate.minChangesPerTransect} — the boundary is crossed once, i.e. a contour line`
                );
            }
            if ((measurement.upperShareBelowBoundary ?? 0) > gate.maxUpperShareBelowBoundary) {
                failures.push(
                    `seam ${gate.materials[0]}/${gate.materials[1]}: ${measurement.upperFacesBelowBoundary} upper-band faces sit below ${gate.boundaryMeters} m (allowed ${gate.maxUpperShareBelowBoundary} share)`
                );
            }
            if ((measurement.floorShareAboveBoundary ?? 1) > gate.maxFloorShareAboveBoundary) {
                failures.push(
                    `seam ${gate.materials[0]}/${gate.materials[1]}: ${measurement.floorFacesAboveBoundary}/${measurement.floorFaces} floor faces (${measurement.floorShareAboveBoundary}) sit above ${gate.boundaryMeters} m, allowed ${gate.maxFloorShareAboveBoundary} — band mixing is out of control`
                );
            }
            if ((measurement.boundaryHeightSpanMeters ?? 0) < gate.minBoundaryHeightSpanMeters) {
                failures.push(
                    `seam ${gate.materials[0]}/${gate.materials[1]}: boundary height span ${measurement.boundaryHeightSpanMeters} m, need ${gate.minBoundaryHeightSpanMeters} m — the boundary is flat/straight`
                );
            }
        }
        seam = { measurement, gate, failures };
    }
    return {
        ok: faceFailures.length === 0 && uvFailures.length === 0 && (seam === null || seam.failures.length === 0),
        faceFailures,
        uvFailures,
        seam
    };
}
