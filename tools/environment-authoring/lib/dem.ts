/**
 * Real-world heightmap acquisition and sampling (T38 terrain stage).
 *
 * Source: the AWS Open Data "terrain-tiles" bucket (`elevation-tiles-prod`),
 * produced by Mapzen/Tilezen from public-domain and CC-BY elevation datasets
 * (NASA SRTM, USGS/GMTED, ETOPO1). No account, token or login is involved and
 * the bucket is world-readable. Tiles use the "Terrarium" encoding — a 256×256
 * 8-bit RGB PNG where `elevation_metres = (R * 256 + G + B / 256) - 32768`.
 *
 * Why this source: the task allows USGS 3DEP / Copernicus DEM / authored maps.
 * 3DEP's API needs a signed request and the Copernicus COG bucket needs a GeoTIFF
 * decoder (no GDAL in this isolated environment), while Terrarium is a plain PNG
 * decodable with `node:zlib`. Its native post spacing here is ~5 m at zoom 15,
 * which is coarser than 30 m-class DEMs are in theory but is the same order of
 * real detail and is what the published tiles actually carry (verified: the
 * bucket has no zoom 16 for these tiles).
 *
 * Honesty rules encoded below:
 *   - Macro shape comes from the DEM; the grid is bilinear-sampled, never invented.
 *   - Micro-relief that the DEM cannot carry is *procedural* and is recorded as
 *     such (`detail` block in `terrain.heightmap.json`), never presented as data.
 *   - Every fetched tile's URL, byte size and SHA-256 is written into the report.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { assert, download, ensureDir, seededRandom, sha256File, writeJson } from './util';
import { decodePng } from './png';

export const TERRARIUM_BASE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium';
export const TERRARIUM_LICENSE = 'CC-BY-4.0 (Tilezen/Mapzen terrain-tiles; SRTM NASA public domain, USGS/GMTED, ETOPO1)';

export type TileCoordinate = { z: number; x: number; y: number };

/** Web-Mercator tile coordinate for a latitude/longitude pair. */
export function tileCoordinate(lat: number, lon: number, z: number): TileCoordinate {
    const n = 2 ** z;
    const x = Math.floor(((lon + 180) / 360) * n);
    const latRad = (lat * Math.PI) / 180;
    const y = Math.floor(((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n);
    return { z, x, y };
}

/** Ground metres per DEM pixel at a latitude and zoom level (Web-Mercator scale). */
export function metresPerPixel(lat: number, z: number): number {
    return (156543.03392804097 * Math.cos((lat * Math.PI) / 180)) / 2 ** z;
}

type DecodedTile = { tile: TileCoordinate; width: number; height: number; elevation: Float32Array; sha256: string; bytes: number; url: string; cached: boolean };

const tileCache = new Map<string, DecodedTile>();

/**
 * Fetch and decode one Terrarium tile, memoised per process and on disk.
 * Elevation is stored metres-above-sea-level in a Float32Array row-major.
 */
export async function loadTile(workspace: string, tile: TileCoordinate): Promise<DecodedTile> {
    const key = `${tile.z}/${tile.x}/${tile.y}`;
    const memo = tileCache.get(key);
    if (memo !== undefined) return memo;
    const url = `${TERRARIUM_BASE}/${key}.png`;
    const destination = join(workspace, 'dem', `${key}.png`);
    const result = await download(url, destination);
    const raster = decodePng(readFileSync(destination));
    const count = raster.width * raster.height;
    const elevation = new Float32Array(count);
    for (let index = 0; index < count; index += 1) {
        const at = index * raster.channels;
        const red = raster.data[at];
        const green = raster.data[at + 1];
        const blue = raster.data[at + 2];
        elevation[index] = red * 256 + green + blue / 256 - 32768;
    }
    const decoded: DecodedTile = {
        tile,
        width: raster.width,
        height: raster.height,
        elevation,
        sha256: sha256File(destination),
        bytes: result.bytes,
        url,
        cached: !result.downloaded
    };
    tileCache.set(key, decoded);
    return decoded;
}

/** Bilinear elevation lookup in a tile's local pixel space. */
function sampleTile(tile: DecodedTile, pixelX: number, pixelY: number): number {
    const x = Math.max(0, Math.min(tile.width - 1.001, pixelX));
    const y = Math.max(0, Math.min(tile.height - 1.001, pixelY));
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const at = (column: number, row: number): number => tile.elevation[row * tile.width + column];
    const top = at(x0, y0) * (1 - fx) + at(x0 + 1, y0) * fx;
    const bottom = at(x0, y0 + 1) * (1 - fx) + at(x0 + 1, y0 + 1) * fx;
    return top * (1 - fy) + bottom * fy;
}

export type HeightmapRequest = {
    lat: number;
    lon: number;
    sizeMeters: [number, number];
    resolution: number;
    zoom: number;
    /** Absolute elevation mapped to scene y = 0 (see `TerrainRecipe.heightmap`). */
    datumMeters: number;
    detail: { amplitudeMeters: number; octaves: number; seed: number };
    /**
     * Authored shore edge (see `TerrainRecipe.waterPlane`). Applied to the final grid
     * here — NOT in the Blender script — so the r16 the mesh is built from, the sampler
     * that resolves placements/cameras, and the evidence all describe one surface.
     */
    shore?: { point: [number, number, number]; normal: [number, number, number]; dropMeters?: number; dropRangeMeters?: number; liftMeters?: number };
};

export type Heightmap = {
    resolution: number;
    sizeMeters: [number, number];
    metresPerPost: [number, number];
    heights: Float32Array;
    min: number;
    max: number;
    demMin: number;
    demMax: number;
    datumMeters: number;
    detail: HeightmapRequest['detail'];
    tiles: Array<{ z: number; x: number; y: number; url: string; bytes: number; sha256: string; cached: boolean }>;
    source: { name: string; url: string; licence: string; nativeMetresPerPixel: number; encoding: 'terrarium-rgb' };
};

/** Deterministic 2D value noise (smoothstep interpolation) for procedural micro-relief. */
function valueNoise(random: () => number, size: number): Float32Array {
    const grid = new Float32Array(size * size);
    for (let index = 0; index < grid.length; index += 1) grid[index] = random();
    return grid;
}

function noiseAt(grid: Float32Array, size: number, x: number, y: number): number {
    const wrapped = (value: number): number => ((value % size) + size) % size;
    const x0 = Math.floor(x);
    const y0 = Math.floor(y);
    const fx = x - x0;
    const fy = y - y0;
    const sx = fx * fx * (3 - 2 * fx);
    const sy = fy * fy * (3 - 2 * fy);
    const at = (column: number, row: number): number => grid[wrapped(row) * size + wrapped(column)];
    const top = at(x0, y0) * (1 - sx) + at(x0 + 1, y0) * sx;
    const bottom = at(x0, y0 + 1) * (1 - sx) + at(x0 + 1, y0 + 1) * sx;
    return (top * (1 - sy) + bottom * sy) * 2 - 1;
}

/**
 * Shape the water/beach edge into a submerged ramp plus a dry inland lift.
 *
 * The T52 pipeline first applied this in `build_terrain.py`; the r16 and the TS sampler
 * then disagreed about the beach height (placements sat 0.4 m below the mesh and the
 * waterline was a plateau). The profile lives here now, before writeHeightmap.
 */
function applyShoreProfile(
    heights: Float32Array,
    grid: { resolution: number; sizeMeters: [number, number]; metresPerPost: [number, number] },
    shore: { point: [number, number, number]; normal: [number, number, number]; dropMeters?: number; dropRangeMeters?: number; liftMeters?: number }
): void {
    const drop = shore.dropMeters ?? 0;
    const span = shore.dropRangeMeters ?? 0;
    const lift = shore.liftMeters ?? 0;
    if (span <= 0 || (drop <= 0 && lift <= 0)) return;
    const { resolution, sizeMeters, metresPerPost } = grid;
    for (let row = 0; row < resolution; row += 1) {
        for (let column = 0; column < resolution; column += 1) {
            const x = -sizeMeters[0] / 2 + column * metresPerPost[0];
            const z = sizeMeters[1] / 2 - row * metresPerPost[1];
            const side = (x - shore.point[0]) * shore.normal[0] + (z - shore.point[2]) * shore.normal[2];
            if (side < 0 || side > span) continue;
            const t = side / span;
            const smooth = t * t * (3 - 2 * t);
            const profile = -drop + (drop + lift) * smooth;
            const index = row * resolution + column;
            heights[index] = heights[index] * t + profile * (1 - t);
            // Dry inland half: a 5 m DEM beach can sit at +0.05 m, so blending straight
            // to the natural height leaves a wide wet shelf at the waterline.
            const dryT = Math.min(1, Math.max(0, (t - 0.4) / 0.6));
            const dry = lift * (dryT * dryT * (3 - 2 * dryT));
            heights[index] = Math.max(heights[index], dry);
        }
    }
}

/**
 * Build the scene heightmap: DEM macro shape (bilinear, real data) plus
 * deterministic fractal detail (procedural, documented amplitude).
 *
 * `resolution` is the number of grid posts per axis; a 257-post grid over 160 m
 * is 0.625 m spacing, i.e. 257² = 65,536 posts and 131,072 triangles.
 */
export async function buildHeightmap(workspace: string, request: HeightmapRequest): Promise<Heightmap> {
    const [width, depth] = request.sizeMeters;
    const resolution = request.resolution;
    // Grid posts must be 2^n + 1 so every quad splits evenly and the Blender stage's
    // triangle arithmetic is exact (257 → 256 cells → 131,072 triangles).
    const cells = resolution - 1;
    assert(cells >= 2 && (cells & (cells - 1)) === 0, `terrain resolution must be 2^n + 1 (got ${resolution})`);
    const metresPerPixelDem = metresPerPixel(request.lat, request.zoom);
    const metresPerPost: [number, number] = [width / (resolution - 1), depth / (resolution - 1)];

    // Every tile the extent touches is fetched so the bilinear sampler never
    // reads past a tile border; the list is recorded in the report for provenance.
    const halfWidthPx = width / 2 / metresPerPixelDem;
    const halfDepthPx = depth / 2 / metresPerPixelDem;
    const centrePixel = webMercatorPixel(request.lat, request.lon, request.zoom);
    const minTile = {
        x: Math.floor((centrePixel.x - halfWidthPx) / 256),
        y: Math.floor((centrePixel.y - halfDepthPx) / 256)
    };
    const maxTile = {
        x: Math.floor((centrePixel.x + halfWidthPx) / 256),
        y: Math.floor((centrePixel.y + halfDepthPx) / 256)
    };
    ensureDir(join(workspace, 'dem'));
    const tiles: DecodedTile[] = [];
    for (let tileY = minTile.y; tileY <= maxTile.y; tileY += 1) {
        for (let tileX = minTile.x; tileX <= maxTile.x; tileX += 1) {
            tiles.push(await loadTile(workspace, { z: request.zoom, x: tileX, y: tileY }));
        }
    }

    // Bilinear DEM sample in global Web-Mercator pixel space, resolved to the tile
    // that owns the pixel. Longitude runs +X (east), latitude runs +Z (north) in
    // the scene frame; mercator Y grows southwards so the Z axis is negated.
    const sampleDem = (sceneX: number, sceneZ: number): number => {
        const pixelX = centrePixel.x + sceneX / metresPerPixelDem;
        const pixelY = centrePixel.y - sceneZ / metresPerPixelDem;
        const tileX = Math.floor(pixelX / 256);
        const tileY = Math.floor(pixelY / 256);
        const tile = tiles.find((candidate) => candidate.tile.x === tileX && candidate.tile.y === tileY);
        if (tile === undefined) {
            // Extent rounding can reach one pixel outside the fetched ring; fall
            // back to the nearest fetched tile instead of inventing elevation.
            const nearest = tiles.reduce((best, candidate) =>
                Math.abs(candidate.tile.x - tileX) + Math.abs(candidate.tile.y - tileY) <
                Math.abs(best.tile.x - tileX) + Math.abs(best.tile.y - tileY)
                    ? candidate
                    : best
            );
            return sampleTile(nearest, pixelX - nearest.tile.x * 256, pixelY - nearest.tile.y * 256);
        }
        return sampleTile(tile, pixelX - tileX * 256, pixelY - tileY * 256);
    };

    const heights = new Float32Array(resolution * resolution);
    let demMin = Number.POSITIVE_INFINITY;
    let demMax = Number.NEGATIVE_INFINITY;
    for (let row = 0; row < resolution; row += 1) {
        for (let column = 0; column < resolution; column += 1) {
            const sceneX = -width / 2 + column * metresPerPost[0];
            const sceneZ = depth / 2 - row * metresPerPost[1];
            const value = sampleDem(sceneX, sceneZ);
            heights[row * resolution + column] = value;
            demMin = Math.min(demMin, value);
            demMax = Math.max(demMax, value);
        }
    }

    // Shift absolute DEM elevations onto the scene datum: the recipe names the
    // elevation that becomes y = 0 (sea surface for the shore, valley floor for the
    // forest, basin floor for the alpine scene). `demMin`/`demMax` stay absolute so
    // the report can state both frames.
    for (let index = 0; index < heights.length; index += 1) heights[index] -= request.datumMeters;

    // Fractal detail: octave 0 uses a 64-cell lattice over the whole extent
    // (~2.5 m features on a 160 m map), each further octave doubles the frequency
    // and halves the amplitude. Amplitude is scaled by local steepness so cliff
    // faces stay crisp while flats get gentle undulation.
    if (request.detail.amplitudeMeters > 0) {
        const random = seededRandom(request.detail.seed);
        const octaves: Array<{ grid: Float32Array; size: number; frequency: number; amplitude: number }> = [];
        let amplitude = request.detail.amplitudeMeters;
        let cells = 64;
        for (let octave = 0; octave < request.detail.octaves; octave += 1) {
            const size = cells + 1;
            octaves.push({ grid: valueNoise(random, size), size, frequency: cells / width, amplitude });
            cells *= 2;
            amplitude *= 0.5;
        }
        const sampleSlope = (column: number, row: number): number => {
            const left = heights[row * resolution + Math.max(0, column - 1)];
            const right = heights[row * resolution + Math.min(resolution - 1, column + 1)];
            const down = heights[Math.max(0, row - 1) * resolution + column];
            const up = heights[Math.min(resolution - 1, row + 1) * resolution + column];
            const dx = (right - left) / (2 * metresPerPost[0]);
            const dz = (up - down) / (2 * metresPerPost[1]);
            return Math.hypot(dx, dz);
        };
        for (let row = 0; row < resolution; row += 1) {
            for (let column = 0; column < resolution; column += 1) {
                const sceneX = -width / 2 + column * metresPerPost[0];
                const sceneZ = depth / 2 - row * metresPerPost[1];
                let detail = 0;
                for (const octave of octaves) {
                    // Lattice coordinates: one cell = `size - 1` cells across the
                    // full extent, so `sceneX * cells / width` is the sample point.
                    detail += noiseAt(octave.grid, octave.size, sceneX * octave.frequency + 32, sceneZ * octave.frequency + 32) * octave.amplitude;
                }
                const slope = sampleSlope(column, row);
                // Flat ground keeps the full detail; near-vertical faces keep 20 %.
                const slopeFactor = 1 / (1 + slope * slope * 0.08);
                heights[row * resolution + column] += detail * slopeFactor;
            }
        }
    }

    // Authored shore edge: drop the cut below the water, blend into a dry beach. This
    // must happen BEFORE min/max and before writeHeightmap, so every consumer agrees.
    if (request.shore !== undefined) {
        applyShoreProfile(heights, { resolution, sizeMeters: [width, depth], metresPerPost }, request.shore);
    }

    let min = Number.POSITIVE_INFINITY;
    let max = Number.NEGATIVE_INFINITY;
    for (const value of heights) {
        min = Math.min(min, value);
        max = Math.max(max, value);
    }

    return {
        resolution,
        sizeMeters: [width, depth],
        metresPerPost,
        heights,
        min,
        max,
        demMin,
        demMax,
        datumMeters: request.datumMeters,
        detail: request.detail,
        tiles: tiles.map((tile) => ({ z: tile.tile.z, x: tile.tile.x, y: tile.tile.y, url: tile.url, bytes: tile.bytes, sha256: tile.sha256, cached: tile.cached })),
        source: {
            name: 'AWS Open Data terrain-tiles (Tilezen/Mapzen Terrarium)',
            url: `${TERRARIUM_BASE}/{z}/{x}/{y}.png`,
            licence: TERRARIUM_LICENSE,
            nativeMetresPerPixel: metresPerPixelDem,
            encoding: 'terrarium-rgb'
        }
    };
}

/** Global Web-Mercator pixel coordinates (world-pixel origin at lon -180, lat 85.05). */
export function webMercatorPixel(lat: number, lon: number, z: number): { x: number; y: number } {
    const n = 256 * 2 ** z;
    const latRad = (lat * Math.PI) / 180;
    return {
        x: ((lon + 180) / 360) * n,
        y: ((1 - Math.log(Math.tan(latRad) + 1 / Math.cos(latRad)) / Math.PI) / 2) * n
    };
}

/**
 * Persist a heightmap for Blender: `heightmap.r16` is a raw little-endian
 * uint16 grid (row-major, north row first) and `heightmap.json` carries the
 * metric bounds so the mesh is rebuilt at exact scale. The raw format keeps the
 * Blender side free of PNG decoding while staying byte-exact for validation.
 */
export function writeHeightmap(workspace: string, heightmap: Heightmap): { r16: string; meta: string; resolution: number; rangeMeters: number } {
    const r16 = join(workspace, 'terrain', 'heightmap.r16');
    const meta = join(workspace, 'terrain', 'heightmap.json');
    ensureDir(join(workspace, 'terrain'));
    const range = Math.max(1e-6, heightmap.max - heightmap.min);
    const buffer = Buffer.alloc(heightmap.heights.length * 2);
    for (let index = 0; index < heightmap.heights.length; index += 1) {
        const normalized = (heightmap.heights[index] - heightmap.min) / range;
        buffer.writeUInt16LE(Math.max(0, Math.min(65535, Math.round(normalized * 65535))), index * 2);
    }
    writeFileSync(r16, buffer);
    writeJson(meta, {
        schema: 'typecrate.environment-authoring.heightmap/v1',
        resolution: heightmap.resolution,
        sizeMeters: heightmap.sizeMeters,
        metresPerPost: heightmap.metresPerPost,
        minMeters: Number(heightmap.min.toFixed(3)),
        maxMeters: Number(heightmap.max.toFixed(3)),
        rangeMeters: Number(range.toFixed(3)),
        datumMeters: heightmap.datumMeters,
        demMinMeters: Number(heightmap.demMin.toFixed(3)),
        demMaxMeters: Number(heightmap.demMax.toFixed(3)),
        frameNote: 'minMeters/maxMeters are scene-frame (datum already subtracted); demMinMeters/demMaxMeters are absolute metres above sea level',
        detail: heightmap.detail,
        source: heightmap.source,
        tiles: heightmap.tiles,
        r16: { path: 'heightmap.r16', encoding: 'uint16-le', normalized: '0 = minMeters, 65535 = maxMeters' }
    });
    // eslint-disable-next-line no-restricted-syntax -- Buffer write is the raw format
    return { r16, meta, resolution: heightmap.resolution, rangeMeters: Number(range.toFixed(3)) };
}
