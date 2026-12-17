/**
 * Environment authoring CLI — T57c completion of the T52 rework of the T45 bounded rework of T38.
 *
 * Turns three scene recipes (shore / forest / landscape) into *canonical* runtime
 * content plus the evidence that justifies it:
 *
 *   1. `--fetch`         Poly Haven CC0 models/texture sets/HDRIs (+ pinned lock)
 *   2. `--probe-sources` Blender-measured report per imported source file
 *   3. `--terrain`       real DEM heightmaps (Terrarium tiles) → r16 grids
 *   4. `--components`    decimation to per-tier budgets; conifer tiers go through the
 *                        baked canopy-card path (`build_conifer.py`, P0-2)
 *   5. `--mesh-terrain`  heightmap → metric terrain GLB (upward-only band fringe +
 *                        dither, charted planar UVs, COLOR_0 macro variation,
 *                        skirt) + the T57c band/seam geometry gates
 *   6. `--ibl`           HDRI photometry + L2 SH irradiance; per-scene KTX2
 *                        prefiltering stays deferred (the runtime loads one shared
 *                        Studio Small 08 pair from public/assets/ibl/)
 *   7. `--assets`        canonical `cinematic.asset/v1` per GLB + one
 *                        `cinematic.assembly/v1` per scene (terrain FIRST, identity)
 *                        + `environment-evidence/v1`
 *   8. `--validate`      gates: canonical schema, byte-level GLB inspection, terrain
 *                        band/seam geometry, T69 UV-seam gate (0 faces >10x in every
 *                        non-skirt band; skirt gated separately), texture VRAM/edge/
 *                        duplicate budget, alpha modes, canopy coverage, scatter
 *                        determinism, lock completeness, render claim accuracy, sun alignment
 *   9. `--rust`          the SAME manifests through the real cinematic-core parser,
 *                        including the terrain leaf and assembly bounds
 *  10. `--render`        HDRI-lit evidence stills: one eye-level view (1.7 m) + three
 *                        orbit views (26–196 m). 3 of 12 stills are eye level; the
 *                        claim is recorded as `renderClaim`, never as "12 eye-level".
 *                        A missing HDRI is a hard failure and the path lands in render.json
 *  11. `--lock`          rewrite the pinned download/recipe lock from an existing
 *                        sources.json (no re-download)
 *  12. `--summary`       one machine-readable report of everything above
 *  13. `--bundle`        write the installable T67/T69 promotion bundle under
 *                        `Temp/<workspace>/bundle` from the FINAL validated outputs
 *                        (default source `Temp/t57c`); validate the bundle manifests
 *                        with the scratch cinematic-core harness, hash-audit every
 *                        file and emit the promotion plan. Writes nothing outside Temp.
 *
 * Canonical invocation (repository root):
 *   yarn vite-node packages/typecrate/cinematic/tools/environment-authoring/build.ts --all --workspace Temp/t57c
 *   yarn vite-node packages/typecrate/cinematic/tools/environment-authoring/build.ts --bundle --workspace Temp/t67
 *
 * Every output path goes through `assertWritable` (`Temp/**` or this tool tree), so
 * nothing is promoted into `public/`, the catalog or the runtime.
 */

import { copyFileSync, existsSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, sep } from 'node:path';
import { sceneById, scenes as allScenes } from './scenes';
import { createSampler, textureTierFor, type SceneRecipe, type Vec3 } from './lib/scene';
import { buildHeightmap, writeHeightmap, type Heightmap } from './lib/dem';
import { encodeGray16Png } from './lib/png';
import { fetchSources, sceneLockSnapshot, verifyLock, writeLock, type SceneLockSnapshot, type SourceManifest } from './lib/downloads';
import { emitAsset, emitAssembly, validateAssemblyManifest, validateAssetManifest, type AssetManifest, type EnvironmentEvidence, type TextureEvidence } from './lib/canonical';
import { inspectGlb, type GlbReport } from './lib/glb';
import { prepareIbl, type IblResult } from './lib/ibl';
import { generateScatter } from './lib/scatter';
import { analyseSceneTerrain, type TerrainAnalysisReport } from './lib/terrain';
import { argValue, argValues, assert, assertWritable, createLog, ensureDir, mb, parseArgs, readJson, round, run, runBlender, sha256File, writeJson } from './lib/util';
import { writePromotionBundle } from './lib/bundle';

type Stage = 'fetch' | 'probe-sources' | 'terrain' | 'components' | 'mesh-terrain' | 'ibl' | 'assets' | 'validate' | 'rust' | 'render' | 'lock' | 'summary';

const STAGES: Stage[] = ['fetch', 'probe-sources', 'terrain', 'components', 'mesh-terrain', 'ibl', 'assets', 'validate', 'rust', 'render', 'lock', 'summary'];
const TOOL_ROOT = assertWritable('packages/typecrate/cinematic/tools/environment-authoring');
const SCRIPTS = join(TOOL_ROOT, 'scripts');

/** Repo-relative display for log lines and reports (workspace paths are absolute). */
function displayPath(path: string): string {
    const marker = `${sep}Temp${sep}`;
    const index = path.indexOf(marker);
    return index >= 0 ? path.slice(index + 1) : path;
}

/** SHA-256 and byte count for a rendered still. T69 makes the attribution claim
 *  ("cited by path/hash") mechanically true and lets --validate detect stale PNGs. */
function stillFacts(directory: string, file: string): { sha256: string; bytes: number } {
    const path = join(directory, file);
    assert(existsSync(path), `missing render still ${path}`);
    return { sha256: sha256File(path), bytes: statSync(path).size };
}

/** Scene workspace layout: GLBs, canonical manifests, evidence, renders, reports. */
function sceneDirs(workspace: string, scene: SceneRecipe) {
    const root = assertWritable(join(workspace, 'out', scene.id));
    return {
        root,
        models: join(root, 'models'),
        assets: join(root, 'assets'),
        evidence: join(root, 'evidence'),
        terrain: join(root, 'terrain'),
        ibl: join(root, 'ibl'),
        renders: join(root, 'renders'),
        reports: join(root, 'reports'),
        work: assertWritable(join(workspace, 'work', scene.id))
    };
}

/**
 * Eye-level camera solve shared by `--assets` (evidence) and `--render` (stills).
 *
 * The aim follows the authored pitch line at eye height: `eye + tan(pitch) * distance`.
 * The old evidence recorded `sampler.heightAt(target) + eyeHeight` instead, which on
 * the shore claimed a 10.04 m look-at height while the still was aimed at 0.51 m
 * (T56 blocker 10). `--validate` now compares `camera.lookAtMeters` with the
 * eye-level render target, so the two cannot drift apart again.
 */
function eyeLevelSolve(scene: SceneRecipe, sampler: ReturnType<typeof createSampler>): { position: Vec3; target: Vec3; eyeMeters: number; azimuthDeg: number } | null {
    const spec = scene.camera.eyeLevel;
    if (spec === undefined) return null;
    const [ex, ez] = spec.position;
    const [tx, tz] = spec.target;
    const eye = sampler.heightAt(ex, ez) + scene.camera.eyeHeightMeters;
    const distance = Math.hypot(tx - ex, tz - ez);
    const pitch = ((spec.pitchDeg ?? 0) * Math.PI) / 180;
    return {
        position: [round(ex, 2), round(eye, 2), round(ez, 2)],
        target: [round(tx, 2), round(eye + Math.tan(pitch) * distance, 2), round(tz, 2)],
        eyeMeters: round(scene.camera.eyeHeightMeters, 2),
        azimuthDeg: round(((Math.atan2(tz - ez, tx - ex) * 180) / Math.PI + 360) % 360, 1)
    };
}

function blenderInfo(blender: string): { path: string; version: string; sha256: string } {
    const version = run(blender, ['--background', '--version'], { quiet: true }).stdout.split('\n')[0]?.trim() ?? 'unknown';
    return { path: blender, version, sha256: sha256File(blender) };
}

/** Blender binary: `--blender`, `$BLENDER_BIN`, the pipeline symlink, the sibling
 *  character-pipeline cache (same pinned 4.5.17 build), then PATH. */
function resolveBlender(explicit: string | undefined, workspace: string): string {
    const candidates = [
        explicit,
        process.env.BLENDER_BIN,
        join(workspace, 'env', 'blender'),
        join(workspace, '..', 't38', 'env', 'blender'),
        'packages/typecrate/cinematic/Temp/t34/cache/extracted/blender/blender-4.5.17-linux-x64/blender',
        '/usr/bin/blender'
    ].filter((candidate): candidate is string => candidate !== undefined);
    for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
    }
    throw new Error('no Blender found — pass --blender <path> or set BLENDER_BIN');
}

function loadManifest(workspace: string): SourceManifest {
    const path = join(workspace, 'reports', 'sources.json');
    if (!existsSync(path)) throw new Error(`missing ${path} — run --fetch first`);
    return readJson<SourceManifest>(path);
}

function modelSource(manifest: SourceManifest, id: string): { gltf: string; directory: string } {
    const model = manifest.models.find((candidate) => candidate.id === id);
    if (model === undefined) throw new Error(`model ${id} is not in the source manifest — run --fetch`);
    return { gltf: model.gltf, directory: model.directory };
}

function textureSources(manifest: SourceManifest, id: string): Array<{ map: string; path: string }> {
    const texture = manifest.textures.find((candidate) => candidate.id === id);
    if (texture === undefined) throw new Error(`texture set ${id} is not in the source manifest — run --fetch`);
    return texture.files.map((file) => ({ map: file.map, path: file.path }));
}

function hdriSource(manifest: SourceManifest, id: string): string {
    const hdri = manifest.hdris.find((candidate) => candidate.id === id);
    if (hdri === undefined) throw new Error(`HDRI ${id} is not in the source manifest — run --fetch`);
    return hdri.path;
}

// --- Stages -------------------------------------------------------------------

/**
 * Rewrite the pinned download/recipe lock from an existing `sources.json`.
 *
 * T57c: the lock's per-scene snapshot grew (terrain bands/fringe/water, sun, camera,
 * render policy, duplicate-image caps), and `--validate` deep-compares it. Re-running
 * `--fetch` just to refresh the snapshot would re-verify 2 GB of sources; `--lock`
 * rebuilds it from the already-fetched manifest without touching the network.
 */
async function stageLock(workspace: string, log: ReturnType<typeof createLog>): Promise<void> {
    const manifest = loadManifest(workspace);
    const lock = writeLock(TOOL_ROOT, allScenes, manifest);
    log('lock', { files: lock.files, bytes: mb(lock.bytes), path: lock.path.replace(TOOL_ROOT, 'packages/typecrate/cinematic/tools/environment-authoring') });
}

async function stageFetch(workspace: string, cache: string, _scenes: SceneRecipe[], log: ReturnType<typeof createLog>): Promise<void> {
    log('fetching CC0 sources from Poly Haven (no login)');
    // Fetch EVERY recipe, not just `--scene` selections: sources.json and the lock are
    // repository-level inputs that `--assets`/`--validate` read for all scenes, and a
    // scoped fetch would drop the unselected scenes' pinned files (T52 regression).
    const result = await fetchSources(workspace, allScenes, cache);
    writeJson(join(ensureDir(join(workspace, 'reports')), 'sources.json'), result.manifest);
    const lock = writeLock(TOOL_ROOT, allScenes, result.manifest);
    const verify = verifyLock(workspace, lock.path);
    log('lock', { files: lock.files, bytes: mb(lock.bytes), checked: verify.checked, failed: verify.failed.length, path: lock.path.replace(TOOL_ROOT, 'packages/typecrate/cinematic/tools/environment-authoring') });
    if (verify.failed.length > 0) throw new Error(`source verification failed: ${JSON.stringify(verify.failed.slice(0, 3))}`);
}

async function stageProbeSources(workspace: string, blender: string, scenes: SceneRecipe[], log: ReturnType<typeof createLog>): Promise<void> {
    const manifest = loadManifest(workspace);
    const reportDir = ensureDir(join(workspace, 'reports', 'sources-probe'));
    for (const model of manifest.models) {
        const reportPath = join(reportDir, `${model.id}.json`);
        const specPath = join(reportDir, `${model.id}.spec.json`);
        writeJson(specPath, { gltf: model.gltf, report: reportPath });
        const result = runBlender(blender, join(SCRIPTS, 'probe_asset.py'), ['--spec', specPath], join(workspace, 'env'));
        if (result.status !== 0) throw new Error(`probe failed for ${model.id}: ${result.stderr.slice(-800)}`);
        const report = readJson<{ totals: { triangles: number; meshObjects: number } }>(reportPath);
        log('probed', { id: model.id, sourceTriangles: report.totals.triangles, meshes: report.totals.meshObjects, apiPolycount: model.polycount, seconds: result.seconds });
    }
    for (const scene of scenes) {
        for (const tier of scene.assets) {
            const probe = readJson<{ totals: { triangles: number } }>(join(reportDir, `${tier.polyhavenId}.json`));
            if (tier.targetTriangles >= probe.totals.triangles) {
                log('WARNING tier target is not below source density', { component: tier.component, target: tier.targetTriangles, source: probe.totals.triangles });
            }
        }
    }
}

const heightmapCache = new Map<string, Heightmap>();

async function heightmapFor(workspace: string, scene: SceneRecipe, log: ReturnType<typeof createLog>): Promise<Heightmap> {
    const cached = heightmapCache.get(scene.id);
    if (cached !== undefined) return cached;
    const spec = scene.terrain.heightmap;
    const heightmap = await buildHeightmap(workspace, {
        lat: spec.lat,
        lon: spec.lon,
        sizeMeters: spec.sizeMeters,
        resolution: spec.resolution,
        zoom: spec.zoom,
        datumMeters: spec.datumMeters,
        detail: spec.detail,
        // The shore edge profile is applied in lib/dem so the r16 (mesh), the sampler
        // (placements/camera) and the evidence share the exact same surface.
        shore: scene.terrain.waterPlane
    });
    const dirs = sceneDirs(workspace, scene);
    const range = Math.max(1e-6, heightmap.max - heightmap.min);
    const normalized = new Float32Array(heightmap.heights.length);
    for (let index = 0; index < heightmap.heights.length; index += 1) normalized[index] = (heightmap.heights[index] - heightmap.min) / range;
    writeFileSync(join(ensureDir(dirs.terrain), 'heightmap.png'), encodeGray16Png(heightmap.resolution, heightmap.resolution, normalized));
    writeHeightmap(dirs.root, heightmap);
    // DEM tile lock: one workspace-level file pinning every tile the scenes used.
    writeJson(join(ensureDir(join(workspace, 'reports')), `heightmap-${scene.id}.json`), {
        scene: scene.id,
        resolution: heightmap.resolution,
        sizeMeters: heightmap.sizeMeters,
        datumMeters: heightmap.datumMeters,
        minMeters: round(heightmap.min, 2),
        maxMeters: round(heightmap.max, 2),
        demMinMeters: round(heightmap.demMin, 2),
        demMaxMeters: round(heightmap.demMax, 2),
        detail: heightmap.detail,
        source: heightmap.source,
        tiles: heightmap.tiles
    });
    heightmapCache.set(scene.id, heightmap);
    log('heightmap', { scene: scene.id, min: round(heightmap.min, 2), max: round(heightmap.max, 2), dem: [round(heightmap.demMin, 2), round(heightmap.demMax, 2)], tiles: heightmap.tiles.length });
    return heightmap;
}

/** Union of every scene's DEM tiles, written as an explicit pinned lock. */
function writeDemLock(workspace: string, sceneMaps: Array<{ scene: string; heightmap: Heightmap }>): { path: string; tiles: number } {
    const seen = new Map<string, { z: number; x: number; y: number; url: string; sha256: string; bytes: number; scenes: string[] }>();
    for (const { scene, heightmap } of sceneMaps) {
        for (const tile of heightmap.tiles) {
            const key = `${tile.z}/${tile.x}/${tile.y}`;
            const existing = seen.get(key);
            if (existing === undefined) seen.set(key, { z: tile.z, x: tile.x, y: tile.y, url: tile.url, sha256: tile.sha256, bytes: tile.bytes, scenes: [scene] });
            else existing.scenes.push(scene);
        }
    }
    const path = join(ensureDir(join(workspace, 'reports')), 'dem-tiles.lock.json');
    writeJson(path, {
        schema: 'environment-authoring.dem-tiles/v1',
        source: 'AWS Open Data terrain-tiles (Tilezen/Mapzen Terrarium)',
        licence: 'CC-BY-4.0 — attribution required: includes NASA SRTM, USGS/GMTED, ETOPO1',
        url: 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png',
        encoding: 'terrarium-rgb: elevation_m = (R*256 + G + B/256) - 32768',
        tiles: [...seen.values()].sort((left, right) => left.url.localeCompare(right.url))
    });
    return { path, tiles: seen.size };
}

async function stageTerrain(workspace: string, scenes: SceneRecipe[], log: ReturnType<typeof createLog>): Promise<void> {
    const maps: Array<{ scene: string; heightmap: Heightmap }> = [];
    for (const scene of scenes) maps.push({ scene: scene.id, heightmap: await heightmapFor(workspace, scene, log) });
    const lock = writeDemLock(workspace, maps);
    log('dem lock', { tiles: lock.tiles, path: displayPath(lock.path) });
}

export type ComponentBuild = {
    component: string;
    glb: string;
    build: {
        outputTriangles: number;
        importedTriangles: number;
        sourceTriangles: number;
        sourceTrianglesAfterRepresentation: number;
        representation: { mode: string };
        resizedImages?: Array<{ image: string; from: number[]; to: number[] }>;
        canopy?: string;
        cards?: number;
        canopyTriangles?: number;
        canopyHeightMeters?: number;
        woodyTriangles?: number;
        split?: { needleTriangles: number; woodyTriangles: number };
        atlas?: { path: string; edge: number; strips: number };
        needlesSourceTriangles?: number;
    };
    report: GlbReport;
};

async function stageComponents(workspace: string, blender: string, scenes: SceneRecipe[], log: ReturnType<typeof createLog>, only: string[], componentFilter: string[]): Promise<void> {
    const manifest = loadManifest(workspace);
    const built = new Set<string>();
    for (const scene of scenes) {
        if (only.length > 0 && !only.includes(scene.id)) continue;
        const dirs = sceneDirs(workspace, scene);
        ensureDir(dirs.models);
        ensureDir(dirs.reports);
        ensureDir(join(dirs.work, 'atlas'));
        for (const tier of scene.assets) {
            if (componentFilter.length > 0 && !componentFilter.includes(tier.component)) continue;
            const key = `${scene.id}:${tier.component}`;
            if (built.has(key)) continue;
            built.add(key);
            const source = modelSource(manifest, tier.polyhavenId);
            const tierEdge = textureTierFor(tier);
            const glbPath = join(dirs.models, `${tier.component}.glb`);
            const buildPath = join(dirs.work, `${tier.component}.build.json`);
            const common = {
                component: tier.component,
                scene: scene.id,
                input: { gltf: source.gltf },
                targetTriangles: tier.targetTriangles,
                textureTier: tierEdge,
                alphaMode: tier.alphaMode ?? 'OPAQUE',
                variantMode: tier.variantMode ?? 'auto',
                variantPattern: tier.variantPattern ?? null,
                // Scatter LODs sit at 0.3–1.5 m on screen: the tangent-space normal detail
                // is invisible and the texture bytes would dominate the file.
                keepNormalMap: tierEdge >= 1024,
                output: { glb: glbPath, blend: join(dirs.work, `${tier.component}.blend`), build: buildPath, atlasDir: join(dirs.work, 'atlas') }
            };
            const specPath = join(dirs.work, `${tier.component}.spec.json`);
            writeJson(specPath, common);
            const started = Date.now();
            const script = tier.canopy !== undefined ? 'build_conifer.py' : 'decimate_asset.py';
            const spec = tier.canopy !== undefined ? { ...common, canopy: tier.canopy, needleKeywords: ['twig', 'needle', 'leaf'] } : common;
            writeJson(specPath, spec);
            const result = runBlender(blender, join(SCRIPTS, script), ['--spec', specPath], join(workspace, 'env'));
            if (result.status !== 0) throw new Error(`${script} failed for ${tier.component}:\n${result.stdout.slice(-1500)}\n${result.stderr.slice(-1500)}`);
            const build = readJson<ComponentBuild['build']>(buildPath);
            const report = inspectGlb(glbPath, tier.component, {
                // Ceiling is the tier budget (+4 %) or the declared `maxTriangles` floor
                // for geometry that provably cannot collapse further (measured leaves).
                maxTriangles: tier.maxTriangles ?? Math.ceil(Math.min(tier.targetTriangles, build.sourceTrianglesAfterRepresentation) * 1.04),
                minTriangles: Math.floor(Math.min(tier.targetTriangles, build.sourceTrianglesAfterRepresentation) * 0.6),
                minHeightMeters: 0.05,
                maxHeightMeters: 120
            });
            // P1 gate at build time: a foliage tier must ship MASK materials, and no
            // environment GLB may ship BLEND (it sorts badly at runtime).
            if (tier.alphaMode === 'MASK') {
                const modes = new Set(report.materials.map((material) => material.alphaMode));
                assert(modes.has('MASK'), `${tier.component}: declared MASK but shipped ${[...modes].join(',')}`);
            }
            assert(!report.materials.some((material) => material.alphaMode === 'BLEND'), `${tier.component}: ships a BLEND material`);
            writeJson(join(dirs.reports, `component-${tier.component}.json`), report);
            writeJson(join(dirs.reports, `component-${tier.component}.build.json`), build);
            log('component', {
                scene: scene.id,
                component: tier.component,
                path: tier.canopy === undefined ? 'decimate' : 'canopy-cards',
                representation: build.representation.mode,
                importedTriangles: build.importedTriangles,
                sourceTriangles: build.sourceTrianglesAfterRepresentation,
                triangles: report.totals.triangles,
                cards: build.cards ?? null,
                canopyTriangles: build.canopyTriangles ?? null,
                needlesIn: build.split?.needleTriangles ?? null,
                textureTier: tierEdge,
                textures: mb(report.embeddedTextureBytes),
                seconds: round((Date.now() - started) / 1000, 1)
            });
        }
        // Orphan quarantine (T57c blocker 11): a component removed from the recipe left
        // its GLB in models/ (landscape-wall.glb) and any later packaging step could
        // sweep it into promotion. A full build prunes everything that is not a current
        // component or the scene terrain; a `--component` scoped rebuild never prunes
        // (the other components' GLBs are the input of that run).
        if (componentFilter.length === 0) {
            const expected = new Set<string>([...scene.assets.map((tier) => `${tier.component}.glb`), `${scene.id}-terrain.glb`]);
            for (const entry of readdirSync(dirs.models)) {
                if (!entry.endsWith('.glb') || expected.has(entry)) continue;
                rmSync(join(dirs.models, entry), { force: true });
                log('orphan removed', { scene: scene.id, file: entry });
            }
        }
    }
}

async function stageMeshTerrain(workspace: string, blender: string, scenes: SceneRecipe[], log: ReturnType<typeof createLog>, only: string[]): Promise<void> {
    const manifest = loadManifest(workspace);
    for (const scene of scenes) {
        if (only.length > 0 && !only.includes(scene.id)) continue;
        await heightmapFor(workspace, scene, log);
        const dirs = sceneDirs(workspace, scene);
        const materials = scene.terrain.materials.map((material) => ({
            material: material.material,
            tilingMeters: material.tilingMeters,
            elevationBand: material.elevationBand,
            // `slope` bands are excluded from the elevation chain in build_terrain.py;
            // they only take faces steeper than `steepRockAboveDeg` (T57c forest rock).
            assignment: material.assignment ?? 'elevation',
            resolution: material.resolution,
            maps: textureSources(manifest, material.polyhavenId).filter((file) => material.maps.includes(file.map))
        }));
        const spec = {
            scene: scene.id,
            heightmap: join(dirs.terrain, 'heightmap.r16'),
            heightmapMeta: join(dirs.terrain, 'heightmap.json'),
            output: { glb: join(dirs.models, `${scene.id}-terrain.glb`), blend: join(dirs.work, `${scene.id}-terrain.blend`), build: join(dirs.work, `${scene.id}-terrain.build.json`) },
            waterLevel: scene.terrain.waterLevel ?? null,
            waterPlane: scene.terrain.waterPlane ?? null,
            steepRockAboveDeg: scene.terrain.steepRockAboveDeg ?? 38,
            slopeOverrideMinHeightMeters: scene.terrain.slopeOverrideMinHeightMeters ?? null,
            skirtMeters: scene.terrain.skirtMeters ?? 0,
            macroVariationMeters: scene.terrain.macroVariationMeters ?? 0,
            bandJitterMeters: scene.terrain.bandJitterMeters ?? 0,
            bandFringeMeters: scene.terrain.bandFringeMeters ?? 0,
            bandBlendMeters: scene.terrain.bandBlendMeters ?? 0,
            materials
        };
        const specPath = join(dirs.work, `${scene.id}-terrain.spec.json`);
        writeJson(specPath, spec);
        const result = runBlender(blender, join(SCRIPTS, 'build_terrain.py'), ['--spec', specPath], join(workspace, 'env'));
        if (result.status !== 0) throw new Error(`terrain build failed for ${scene.id}:\n${result.stdout.slice(-1500)}\n${result.stderr.slice(-1500)}`);
        const build = readJson<{ triangles: number; objects: Array<{ name: string; triangles: number; material: string; projection?: string; faceMinHeight?: number; faceMaxHeight?: number }>; sizeMeters: [number, number]; minHeight: number; maxHeight: number; vertices: number; skirtMeters: number | null }>(join(dirs.work, `${scene.id}-terrain.build.json`));
        const report = inspectGlb(spec.output.glb, `${scene.id}-terrain`, {
            maxTriangles: scene.terrain.heightmap.resolution ** 2 * 2 + 8192,
            minTriangles: Math.floor(scene.terrain.heightmap.resolution ** 2 * 0.4),
            expectedMaterials: build.objects.length,
            minHeightMeters: 1,
            maxHeightMeters: 2000
        });
        // T57c band/seam gates, measured from the exported bytes (not the Blender
        // report): this is the same measurement T56 made when it found rock on the
        // shore beach and the hard landscape contour. A failure here stops the build.
        const analysis = analyseSceneTerrain(spec.output.glb, scene);
        writeJson(join(dirs.reports, 'terrain.json'), report);
        writeJson(join(dirs.reports, 'terrain.build.json'), build);
        writeJson(join(dirs.reports, 'terrain.analysis.json'), analysis.report);
        const gateFailures = analysis.result.faceFailures.concat(analysis.result.uvFailures, analysis.result.seam?.failures ?? []);
        log('terrain mesh', {
            scene: scene.id,
            triangles: report.totals.triangles,
            materials: report.materials.map((material) => material.name),
            bounds: report.sizeMeters,
            skirt: build.skirtMeters,
            textures: mb(report.embeddedTextureBytes),
            bands: analysis.report.bands.map((band) => `${band.material}:h${band.minHeightMeters}..${band.maxHeightMeters}/flat${band.flatBelow10Deg}`),
            uvSeams: {
                nonSkirt: analysis.report.uvSeams.nonSkirtViolatingFaces,
                skirt: analysis.report.uvSeams.skirtViolatingFaces,
                worst: analysis.report.uvSeams.bands.reduce((worst, band) => Math.max(worst, band.worstRatio), 0)
            },
            seam: analysis.report.seam === null ? null : { overlapP50: analysis.report.seam.verticalOverlapP50Meters, boundarySpan: analysis.report.seam.boundaryHeightSpanMeters },
            gates: gateFailures.length
        });
        if (gateFailures.length > 0) throw new Error(`terrain gates failed for ${scene.id}:\n${gateFailures.join('\n')}`);
    }
}

async function stageIbl(workspace: string, scenes: SceneRecipe[], log: ReturnType<typeof createLog>, only: string[]): Promise<void> {
    const manifest = loadManifest(workspace);
    for (const scene of scenes) {
        if (only.length > 0 && !only.includes(scene.id)) continue;
        const dirs = sceneDirs(workspace, scene);
        const result: IblResult = await prepareIbl({
            workspace,
            sceneId: scene.id,
            hdriId: scene.ibl.hdriId,
            hdriPath: hdriSource(manifest, scene.ibl.hdriId),
            outputDir: dirs.ibl,
            meta: { sunAzimuthDeg: scene.ibl.sunAzimuthDeg, sunElevationDeg: scene.ibl.sunElevationDeg, note: scene.ibl.note }
        });
        writeJson(join(dirs.reports, 'ibl.json'), result);
        log('ibl', { scene: scene.id, status: result.status, measuredSun: [round(result.analysis.sunAzimuthDeg, 1), round(result.analysis.sunElevationDeg, 1)], sh: result.sh !== null });
    }
}

/** Copy a GLB into the assets directory so manifest URIs and files agree. */
function stageGlb(workspace: string, scene: SceneRecipe, component: string, sourcePath: string): string {
    const dirs = sceneDirs(workspace, scene);
    const target = join(dirs.assets, `${component}.glb`);
    // The asset manifest's URI points at `assets/environment/<scene>/<component>.glb`,
    // so that exact relative layout is reproduced here for the Rust harness and any
    // future promotion step.
    ensureDir(dirs.assets);
    copyFileSync(sourcePath, target);
    return target;
}

async function stageAssets(workspace: string, scenes: SceneRecipe[], log: ReturnType<typeof createLog>, only: string[]): Promise<void> {
    const manifest = loadManifest(workspace);
    for (const scene of scenes) {
        if (only.length > 0 && !only.includes(scene.id)) continue;
        const dirs = sceneDirs(workspace, scene);
        const heightmap = await heightmapFor(workspace, scene, log);
        const sampler = createSampler({ heights: heightmap.heights, resolution: heightmap.resolution, sizeMeters: heightmap.sizeMeters, metresPerPost: heightmap.metresPerPost });
        const heightmapMeta = readJson<{ source: { name: string; licence: string; url: string }; tiles: Array<{ z: number; x: number; y: number; url: string; sha256: string }> }>(join(dirs.terrain, 'heightmap.json'));
        const terrainReport = readJson<GlbReport>(join(dirs.reports, 'terrain.json'));
        // T57c band/seam evidence measured from the shipped GLB by --mesh-terrain.
        const terrainAnalysis = readJson<TerrainAnalysisReport>(join(dirs.reports, 'terrain.analysis.json'));
        const ibl = readJson<IblResult>(join(dirs.reports, 'ibl.json'));
        // Tool provenance: the pinned Blender identity from the run report (the binary is
        // tooling only and is never redistributed with the assets).
        const runReportPath = join(workspace, 'reports', 'run.json');
        const runReport = existsSync(runReportPath) ? readJson<{ blender?: { version: string } }>(runReportPath) : null;
        // Carry forward an existing render report: `--assets` re-emits the evidence document
        // (the GLB hashes change whenever terrain or a component is rebuilt), and without
        // this it would erase the render evidence the `--render` stage had already recorded.
        const renderReportPath = join(dirs.renders, 'render.json');
        const renderReport = existsSync(renderReportPath)
            ? readJson<{ renders: Array<{ file: string }>; views: Array<{ label: string; eyeMeters: number; position: Vec3; target: Vec3 }>; lighting: { hdriPath: string }; previewWater?: { used: boolean; blenderOnly: boolean; note: string } }>(renderReportPath)
            : null;
        const assetIdsByComponent = new Map<string, string>();
        const assetManifests: string[] = [];
        const components: EnvironmentEvidence['components'] = [];

        // Terrain manifest first: every scene is anchored by its ground.
        stageGlb(workspace, scene, `${scene.id}-terrain`, join(dirs.models, `${scene.id}-terrain.glb`));
        const terrainAsset = emitAsset({
            directory: dirs.assets,
            scene,
            component: `${scene.id}-terrain`,
            report: terrainReport,
            licence: 'CC-BY-4.0',
            author: 'Tilezen/Mapzen terrain-tiles (SRTM, USGS/GMTED, ETOPO1) + Poly Haven CC0 texture sets',
            url: 'https://registry.opendata.aws/terrain-tiles/',
            attribution: 'Terrain: AWS Open Data terrain-tiles (CC-BY-4.0), DEM modified by bilinear resampling and procedural micro-relief. Textures: Poly Haven CC0.',
            description: `Terrain heightfield for ${scene.title}: ${scene.terrain.heightmap.sizeMeters[0]} m DEM-derived grid with Poly Haven CC0 material bands.`
        });
        assetManifests.push(terrainAsset.manifestPath);
        assetIdsByComponent.set(`${scene.id}-terrain`, terrainAsset.manifest.id);
        components.push({
            id: `${scene.id}-terrain`,
            kind: 'terrain',
            assetId: terrainAsset.manifest.id,
            file: terrainAsset.fileName,
            sha256: terrainReport.file.sha256,
            triangles: terrainReport.totals.triangles,
            vertices: terrainReport.totals.vertices,
            sizeMeters: terrainReport.sizeMeters,
            materialSlots: terrainReport.materials.map((material) => material.name),
            alphaModes: countAlphaModes(terrainReport),
            canopy: undefined
        });

        for (const tier of scene.assets) {
            const report = readJson<GlbReport>(join(dirs.reports, `component-${tier.component}.json`));
            const build = readJson<ComponentBuild['build']>(join(dirs.reports, `component-${tier.component}.build.json`));
            stageGlb(workspace, scene, tier.component, join(dirs.models, `${tier.component}.glb`));
            const info = manifest.models.find((candidate) => candidate.id === tier.polyhavenId);
            const asset = emitAsset({
                directory: dirs.assets,
                scene,
                component: tier.component,
                report,
                licence: 'CC0-1.0',
                author: info?.authors.join(', ') ?? 'Poly Haven contributor',
                url: `https://polyhaven.com/a/${tier.polyhavenId}`,
                attribution: `Poly Haven CC0 1.0 — ${tier.polyhavenId}. Decimated${tier.canopy === undefined ? '' : ', canopy rebuilt as baked alpha-mask cards'} for real-time use.`,
                description: `${tier.role} ${tier.component} from ${tier.polyhavenId}${tier.canopy === undefined ? '' : ' (card canopy)'}.`
            });
            assetManifests.push(asset.manifestPath);
            assetIdsByComponent.set(tier.component, asset.manifest.id);
            components.push({
                id: tier.component,
                kind: tier.role,
                assetId: asset.manifest.id,
                file: asset.fileName,
                sha256: report.file.sha256,
                triangles: report.totals.triangles,
                vertices: report.totals.vertices,
                sizeMeters: report.sizeMeters,
                materialSlots: report.materials.map((material) => material.name),
                alphaModes: countAlphaModes(report),
                canopy: tier.canopy === undefined ? undefined : {
                    mode: 'cards',
                    cards: build.cards ?? 0,
                    atlasEdge: tier.canopy.atlasEdge,
                    // Card geometry only: `canopyTriangles` from the conifer build report.
                    canopyTriangles: build.canopyTriangles ?? 0,
                    // Coverage evidence: the card box must span a real canopy on a real
                    // needle subset, otherwise the tree decimated into bare sticks.
                    canopyHeightMeters: round(build.canopyHeightMeters ?? 0, 3),
                    treeHeightMeters: round(report.sizeMeters[1], 3),
                    coverage: round((build.canopyHeightMeters ?? 0) / Math.max(1e-6, report.sizeMeters[1]), 3),
                    needleSourceTriangles: build.split?.needleTriangles ?? 0
                }
            });
        }

        // Placements: unique first (recipe order), then scatter instances.
        const placements: EnvironmentEvidence['placements'] = [];
        const resolvedPlacements: Array<{ component: string; kind: 'unique' | 'scatter'; instance: number | null; position: Vec3; rotationYDeg: number; scale: number }> = [];
        for (const tier of scene.assets) {
            for (const [index, placement] of (tier.placements ?? []).entries()) {
                const y = placement.absoluteY ?? sampler.heightAt(placement.x, placement.z) + (placement.yOffset ?? 0);
                const position: Vec3 = [round(placement.x, 3), round(y, 3), round(placement.z, 3)];
                resolvedPlacements.push({ component: tier.component, kind: 'unique', instance: null, position, rotationYDeg: placement.rotationYDeg, scale: placement.scale });
                placements.push({
                    component: tier.component,
                    assemblyComponent: '',
                    kind: 'unique',
                    instance: null,
                    position,
                    rotationYDeg: placement.rotationYDeg,
                    scale: placement.scale,
                    // groundY is ALWAYS the terrain height under the placement, even when
                    // absoluteY pins the asset (T57c blocker 10: the pier recorded -3 as
                    // "ground" while the sand is at ~0.1 m). `position` keeps the pinned Y.
                    groundY: round(sampler.heightAt(placement.x, placement.z), 3),
                    slopeDeg: round(sampler.slopeDegAt(placement.x, placement.z), 2),
                    note: placement.note ?? `unique ${index}`
                });
            }
            if (tier.scatter !== undefined) {
                const instances = generateScatter(tier.scatter, sampler);
                for (const [index, instance] of instances.entries()) {
                    resolvedPlacements.push({ component: tier.component, kind: 'scatter', instance: index, position: instance.position, rotationYDeg: instance.rotationYDeg, scale: instance.scale });
                    placements.push({
                        component: tier.component,
                        assemblyComponent: '',
                        kind: 'scatter',
                        instance: index,
                        position: instance.position,
                        rotationYDeg: instance.rotationYDeg,
                        scale: instance.scale,
                        groundY: instance.groundY,
                        slopeDeg: instance.slopeDeg,
                        note: null
                    });
                }
            }
        }

        // Scene root: the terrain centre on the datum. It MUST stay at the origin: the
        // assembly root transform composes with every component transform, so any Y here
        // would lift all placements off the terrain (the heightmap already puts the
        // ground at y = 0 by construction).
        const sceneRoot: Vec3 = [0, 0, 0];
        // The terrain is an identity component of the assembly (T57c blocker 1): prop-only
        // assemblies resolved to 111/188/145 leaves and bounds that excluded the ground.
        // With it the leaf counts are 112/189/146 and the AABB is the terrain tile.
        const terrainComponent = `${scene.id}-terrain`;
        const assembly = emitAssembly({
            directory: dirs.root,
            scene,
            sceneRootMeters: sceneRoot,
            assetIdsByComponent,
            terrain: { component: terrainComponent, assetId: terrainAsset.manifest.id },
            placements: resolvedPlacements
        });
        placements.forEach((placement, index) => {
            // componentNames[0] is the terrain; placements start at index 1.
            placement.assemblyComponent = assembly.componentNames[index + 1];
        });

        // Texture accounting across the shipped GLBs (per-GLB uploads: identical images in
        // two files are two GPU uploads, so totals are additive and `unique` is only
        // informational).
        const textures = collectTextures(dirs, components);
        const placedTriangles = components.reduce((total, component) => {
            const instances = placements.filter((placement) => placement.component === component.id).length;
            return total + component.triangles * Math.max(1, instances);
        }, 0);
        const uniqueTriangles = components.reduce((total, component) => total + component.triangles, 0);
        // T57c: report the terrain and the props separately. A "complete scene" claim must
        // include the terrain component; a prop-only total must never be presented as one.
        const terrainTriangles = terrainReport.totals.triangles;
        const propPlacedTriangles = placedTriangles - terrainTriangles;
        const propUniqueTriangles = uniqueTriangles - terrainTriangles;
        const demTiles = heightmapMeta.tiles;
        const eye = eyeLevelSolve(scene, sampler);
        // Authored vs measured sun: the evidence render adds a sun lamp next to the HDRI, so
        // the authored direction must follow the HDRI photometry (T57c blocker 7).
        const sunDeltaAzimuth = round(((scene.ibl.sunAzimuthDeg - ibl.analysis.sunAzimuthDeg + 540) % 360) - 180, 2);
        const sunDeltaElevation = round(scene.ibl.sunElevationDeg - ibl.analysis.sunElevationDeg, 2);
        const cardTreesHeroes = scene.assets.filter((tier) => tier.canopy !== undefined && tier.role === 'hero').reduce((total, tier) => total + (tier.placements?.length ?? tier.scatter?.count ?? 0), 0);
        // T57c blocker 8: `cardTrees` is the BACKGROUND card trees only (forest: 32);
        // `canopyInstances` is every card tree including the 4 heroes (36).
        const cardTreesBackground = scene.assets.filter((tier) => tier.canopy !== undefined && tier.role !== 'hero').reduce((total, tier) => total + (tier.placements?.length ?? tier.scatter?.count ?? 0), 0);
        const canopyInstances = cardTreesHeroes + cardTreesBackground;
        // Render claim: derived from the actual still set, never hand-written.
        const renders: EnvironmentEvidence['renders'] = (renderReport?.views ?? []).map((view, index) => {
            const kind: 'eye-level' | 'orbit' = view.label === 'eye-level' ? 'eye-level' : 'orbit';
            const previewWater = renderReport?.previewWater?.used === true;
            const file = renderReport?.renders[index]?.file ?? '';
            const facts = file === '' ? { sha256: '', bytes: 0 } : stillFacts(dirs.renders, file);
            return {
                file,
                label: view.label,
                kind,
                eyeMeters: view.eyeMeters,
                distanceMeters: round(Math.hypot(view.position[0] - view.target[0], view.position[1] - view.target[1], view.position[2] - view.target[2]), 2),
                targetMeters: view.target,
                previewWater,
                promotionUse: previewWater ? 'excluded-blender-preview' : 'evidence',
                hdriPath: renderReport?.lighting.hdriPath ?? '',
                sha256: facts.sha256,
                bytes: facts.bytes
            };
        });
        const orbitEyes = renders.filter((render) => render.kind === 'orbit').map((render) => render.eyeMeters);
        const renderClaim: EnvironmentEvidence['renderClaim'] = {
            stills: renders.length,
            eyeLevel: renders.filter((render) => render.kind === 'eye-level').length,
            orbit: renders.filter((render) => render.kind === 'orbit').length,
            orbitEyeMetersRange: orbitEyes.length === 0 ? null : [round(Math.min(...orbitEyes), 2), round(Math.max(...orbitEyes), 2)],
            text:
                renders.length === 0
                    ? 'no evidence stills yet — run --render'
                    : `${renders.filter((render) => render.kind === 'eye-level').length} eye-level still(s) at ${scene.camera.eyeHeightMeters} m + ${renders.filter((render) => render.kind === 'orbit').length} orbit still(s) at ${round(Math.min(...orbitEyes), 1)}–${round(Math.max(...orbitEyes), 1)} m above local ground (not eye level)`
        };
        const evidence: EnvironmentEvidence = {
            schema: 'environment-evidence/v1',
            id: scene.id,
            title: scene.title,
            sceneRootMeters: sceneRoot,
            anchor: scene.anchor,
            camera:
                eye === null
                    ? null
                    : {
                          eyeHeightMeters: scene.camera.eyeHeightMeters,
                          eyeLevelMeters: eye.position,
                          // The ACTUAL render aim (pitch line), not a ground point.
                          lookAtMeters: eye.target,
                          targetGroundMeters: eye.target[1],
                          note: 'Aim follows the authored pitch line at eye height; --validate compares it with the eye-level render target (T57c blocker 10).'
                      },
            promotion: { targetDir: `assets/environment/${scene.id}`, promoted: false, catalog: false },
            canonical: { assetManifests: assetManifests.map((path) => path.replace(dirs.root, '').replace(/^\//, '')), assemblyManifest: `${scene.id}.assembly.json` },
            terrain: {
                sizeMeters: scene.terrain.heightmap.sizeMeters,
                resolution: scene.terrain.heightmap.resolution,
                componentTriangles: terrainTriangles,
                bandTriangles: terrainAnalysis.bands.map((band) => ({ material: band.material, triangles: band.triangles, skirt: band.skirt })),
                datumMeters: scene.terrain.heightmap.datumMeters,
                sceneRangeMeters: [round(heightmap.min, 2), round(heightmap.max, 2)],
                absoluteDemRangeMeters: [round(heightmap.demMin, 2), round(heightmap.demMax, 2)],
                heightmapSource: heightmapMeta.source.name,
                heightmapLicence: heightmapMeta.source.licence,
                heightmapTiles: demTiles.map((tile) => ({ z: tile.z, x: tile.x, y: tile.y, url: tile.url, sha256: tile.sha256 })),
                proceduralDetailMeters: scene.terrain.heightmap.detail,
                waterLevelMeters: scene.terrain.waterLevel ?? null,
                waterSurfaceMeters: scene.terrain.waterSurface ?? null,
                materials: scene.terrain.materials.map((material) => ({ material: material.material, textureSet: material.polyhavenId, tilingMeters: material.tilingMeters, elevationBand: material.elevationBand, assignment: material.assignment ?? 'elevation' })),
                projection:
                    'charted planar UV: one top-down flat chart + up to eight steep-normal sector charts per band, each with one fixed linear basis; vertices split per chart so no triangle mixes projections (T69; the T57c per-vertex basis caused 409x UV jumps)',
                macroVariation: scene.terrain.macroVariationMeters === undefined ? 'none' : `COLOR_0 tint, ${scene.terrain.macroVariationMeters} m wavelength`,
                bandBoundary: {
                    mode: (scene.terrain.bandGates ?? []).some((gate) => gate.minFaceHeightMeters === undefined && gate.minFaceSlopeDeg !== undefined) ? 'slope' : 'upward-fringe',
                    fringeMeters: scene.terrain.bandFringeMeters ?? 0,
                    blendMeters: scene.terrain.bandBlendMeters ?? 0,
                    slopeOverrideMinHeightMeters: scene.terrain.slopeOverrideMinHeightMeters ?? null,
                    steepRockAboveDeg: scene.terrain.steepRockAboveDeg ?? 38
                },
                bandStats: terrainAnalysis.bands.map((band) => ({
                    material: band.material,
                    skirt: band.skirt,
                    triangles: band.triangles,
                    minHeightMeters: band.minHeightMeters,
                    maxHeightMeters: band.maxHeightMeters,
                    p50HeightMeters: band.p50HeightMeters,
                    p10SlopeDeg: band.p10SlopeDeg,
                    p50SlopeDeg: band.p50SlopeDeg,
                    p90SlopeDeg: band.p90SlopeDeg,
                    p10GeomSlopeDeg: band.p10GeomSlopeDeg,
                    p50GeomSlopeDeg: band.p50GeomSlopeDeg,
                    p90GeomSlopeDeg: band.p90GeomSlopeDeg,
                    flatBelow10Deg: band.flatBelow10Deg,
                    steepAbove45Deg: band.steepAbove45Deg,
                    facesBelow20DegSmooth: band.facesBelow20DegSmooth,
                    facesBelow20DegGeometric: band.facesBelow20DegGeometric,
                    uv: band.uv
                })),
                uvSeams: {
                    metric: terrainAnalysis.uvSeams.metric,
                    ratioThreshold: terrainAnalysis.uvSeams.ratioThreshold,
                    nonSkirtViolatingFaces: terrainAnalysis.uvSeams.nonSkirtViolatingFaces,
                    skirtViolatingFaces: terrainAnalysis.uvSeams.skirtViolatingFaces,
                    skirtMaxViolatingFaces: terrainAnalysis.uvSeams.skirtMaxViolatingFaces,
                    bands: terrainAnalysis.uvSeams.bands.map((band) => ({
                        material: band.material,
                        skirt: band.skirt,
                        tilingMeters: band.tilingMeters,
                        triangles: band.triangles,
                        violatingFaces: band.violatingFaces,
                        violatingShare: band.violatingShare,
                        over50Faces: band.over50Faces,
                        worstRatio: band.worstRatio,
                        maxUvEdge: band.maxUvEdge,
                        maxWorldEdge: band.maxWorldEdge
                    }))
                },
                slopeMetric: terrainAnalysis.slopeMetric,
                skirtStats: terrainAnalysis.bands
                    .filter((band) => band.skirt)
                    .map((band) => ({
                        material: band.material,
                        triangles: band.triangles,
                        minHeightMeters: band.minHeightMeters,
                        maxHeightMeters: band.maxHeightMeters,
                        p10SlopeDeg: band.p10SlopeDeg,
                        p50SlopeDeg: band.p50SlopeDeg,
                        p90SlopeDeg: band.p90SlopeDeg,
                        uv: { violatingFaces: band.uv.violatingFaces, worstRatio: band.uv.worstRatio }
                    })),
                gates: { ok: terrainAnalysis.gates.ok, failures: [...terrainAnalysis.gates.faceFailures, ...terrainAnalysis.gates.uvFailures] },
                seam:
                    terrainAnalysis.seam === null
                        ? null
                        : {
                              ...terrainAnalysis.seam,
                              gate: terrainAnalysis.seam.gate,
                              failures: terrainAnalysis.seam.failures
                          }
            },
            budget: {
                placedTriangles,
                uniqueTriangles,
                terrainTriangles,
                propPlacedTriangles,
                propUniqueTriangles,
                targetTriangles: scene.budget.targetTriangles,
                maxTriangles: scene.budget.maxTriangles,
                maxVramBytes: scene.budget.maxVramBytes,
                maxTextureEdge: scene.budget.maxTextureEdge,
                componentFiles: components.length,
                bytes: components.reduce((total, component) => total + statSync(join(dirs.assets, component.file)).size, 0),
                maxDuplicateImages: scene.budget.maxDuplicateImages,
                maxDuplicateVramBytes: scene.budget.maxDuplicateVramBytes
            },
            components,
            placements,
            textures,
            lighting: {
                mode: 'analytic',
                disclosure:
                    'The runtime applies one global prefiltered Studio Small 08 IBL pair (public/assets/ibl/, with an analytic gradient fallback) plus the authored sun/SH values recorded here. The scene-specific CC0 HDRIs are evidence-render references only and are not redistributed; the shipped GLBs do not contain one, and no per-scene IBL textures ship.',
                sun: { azimuthDeg: scene.ibl.sunAzimuthDeg, elevationDeg: scene.ibl.sunElevationDeg },
                sunMeasured: { azimuthDeg: round(ibl.analysis.sunAzimuthDeg, 2), elevationDeg: round(ibl.analysis.sunElevationDeg, 2) },
                sunAligned: { azimuthDeg: sunDeltaAzimuth, elevationDeg: sunDeltaElevation, toleranceDeg: 5 },
                sunDisclosure:
                    `Authored analytic sun ${scene.ibl.sunAzimuthDeg}°/${scene.ibl.sunElevationDeg}° vs HDRI photometry ` +
                    `${round(ibl.analysis.sunAzimuthDeg, 2)}°/${round(ibl.analysis.sunElevationDeg, 2)}°: ` +
                    `azimuth delta ${sunDeltaAzimuth}°, elevation delta ${sunDeltaElevation}° (both inside the 5° gate). ` +
                    'The evidence render sun lamp uses the same direction, so the still is not lit from two directions (T57c blocker 7).',
                hdriReferenceForEvidenceRenders: { id: scene.ibl.hdriId, licence: 'CC0-1.0', url: `https://polyhaven.com/a/${scene.ibl.hdriId}`, note: 'downloaded only for evidence renders and photometry; not embedded in any GLB' },
                shIrradiance: ibl.sh === null ? null : ibl.sh.coefficients
            },
            ibl: {
                status: 'deferred',
                reason:
                    'Per-scene IBL stays deferred: this pipeline does not embed prefiltered KTX2 in a GLB, and the scene HDRIs are evidence-render references only. The runtime instead applies one shared prefiltered Studio Small 08 IBL pair under public/assets/ibl/ with an analytic gradient fallback.',
                followUpCommands: ibl.followUp?.commands ?? []
            },
            provenance: {
                assets: scene.assets.map((tier) => ({
                    id: tier.polyhavenId,
                    licence: 'CC0-1.0',
                    url: `https://polyhaven.com/a/${tier.polyhavenId}`,
                    modifications: `decimated to ${tier.targetTriangles} triangles${tier.canopy === undefined ? '' : ' with the needle canopy replaced by baked alpha-mask cards'}, textures ${textureTierFor(tier)} px tier`,
                    sourceTriangles: manifest.models.find((candidate) => candidate.id === tier.polyhavenId)?.polycount ?? null
                })),
                textures: scene.terrain.materials.map((material) => ({ id: material.polyhavenId, licence: 'CC0-1.0', url: `https://polyhaven.com/a/${material.polyhavenId}`, maps: material.maps })),
                hdris: [
                    {
                        id: scene.ibl.hdriId,
                        // Every HDRI this pipeline fetches is Poly Haven CC0; recording the
                        // licence + URL here (and in lighting) keeps the claim checkable.
                        licence: 'CC0-1.0',
                        url: `https://polyhaven.com/a/${scene.ibl.hdriId}`,
                        modifications: `downloaded at ${scene.ibl.resolution}, used for evidence-render lighting and sun photometry only; never embedded in a shipped GLB`
                    }
                ],
                heightmap: {
                    source: heightmapMeta.source.name,
                    licence: heightmapMeta.source.licence,
                    url: 'https://registry.opendata.aws/terrain-tiles/',
                    modifications:
                        'bilinear resampling to the scene grid, datum shift to scene y = 0, procedural fractal micro-relief (amplitude disclosed in terrain.proceduralDetailMeters)'
                },
                tools: [
                    { name: 'Blender', version: runReport?.blender?.version ?? 'unknown', licence: 'GPL-3.0-or-later — build tooling, never redistributed with the assets' },
                    { name: 'Vite / vite-node', version: 'repo toolchain', licence: 'MIT — build tooling' }
                ]
            },
            renders,
            renderClaim,
            metrics: {
                componentCount: components.length,
                terrainComponents: components.filter((component) => component.kind === 'terrain').length,
                propComponents: components.filter((component) => component.kind !== 'terrain').length,
                placements: placements.length,
                heroTrees: cardTreesHeroes,
                // Background card trees only (32 in the forest), not 36 (T57c blocker 8).
                cardTrees: cardTreesBackground,
                canopyInstances,
                terrainTriangles,
                propPlacedTriangles
            }
        };
        // Drop stale promotion-mirror files from earlier passes (a removed tier otherwise
        // leaves an orphan GLB + asset manifest beside the canonical set).
        const current = new Set(components.map((component) => component.file).concat(components.map((component) => component.id)));
        for (const entry of readdirSync(dirs.assets)) {
            const stem = entry.endsWith('.asset.json') ? entry.slice(0, -'.asset.json'.length) : entry.endsWith('.glb') ? entry.slice(0, -'.glb'.length) : null;
            if (stem !== null && !current.has(`${stem}.glb`) && !current.has(`${stem}.asset.json`) && !current.has(stem)) {
                if (entry.endsWith('.glb') && current.has(stem)) continue;
                rmSync(join(dirs.assets, entry), { force: true });
            }
        }
        writeJson(join(ensureDir(dirs.evidence), `${scene.id}.evidence.json`), evidence);
        log('assets', {
            scene: scene.id,
            assetManifests: assetManifests.length,
            // The assembly has one leaf per prop placement plus the terrain (T57c).
            assemblyComponents: assembly.componentNames.length,
            placedTriangles,
            terrainTriangles,
            propPlacedTriangles,
            uniqueTriangles,
            vram: mb(textures.shippedVramBytes),
            maxEdge: textures.maxEdge,
            duplicates: `${textures.duplicatesAcrossComponents}/${mb(textures.duplicatesVramBytes)}`,
            heroTrees: evidence.metrics.heroTrees,
            cardTrees: evidence.metrics.cardTrees,
            canopyInstances: evidence.metrics.canopyInstances,
            renderClaim: evidence.renderClaim.text
        });
    }
}

function countAlphaModes(report: GlbReport): Record<string, number> {
    const counts: Record<string, number> = {};
    for (const material of report.materials) counts[material.alphaMode] = (counts[material.alphaMode] ?? 0) + 1;
    return counts;
}

/**
 * Texture evidence across one scene's GLBs.
 *
 * Every GLB embeds its own images, so two files carrying the same texture are two
 * GPU uploads at runtime: `shippedVramBytes` is the honest number and `uniqueVramBytes`
 * only says how much a future atlas/shared-texture pipeline could save.
 */
function collectTextures(dirs: ReturnType<typeof sceneDirs>, components: EnvironmentEvidence['components']): EnvironmentEvidence['textures'] {
    const images: TextureEvidence[] = [];
    for (const component of components) {
        const report = readJson<GlbReport>(join(dirs.reports, component.kind === 'terrain' ? 'terrain.json' : `component-${component.id}.json`));
        for (const image of report.images) {
            const edge = Math.max(image.width, image.height);
            images.push({
                name: image.name,
                sha256: image.sha256,
                width: image.width,
                height: image.height,
                bytes: image.bytes,
                vramBytes: image.width * image.height * 4 * (4 / 3),
                tier: edge >= 2048 ? 2048 : edge >= 1024 ? 1024 : 512,
                components: [component.id]
            });
        }
    }
    const unique = new Map<string, number>();
    for (const image of images) unique.set(image.sha256, image.vramBytes);
    const duplicateCount = images.length - unique.size;
    // T57c blocker 9: a real duplicate-image gate needs the cost and the owners, not
    // just a count. Duplicate VRAM is `(n-1) * vram` per payload: one upload is paid
    // for either way, every extra GLB carrying the same bytes is the waste.
    const owners = new Map<string, { name: string; width: number; height: number; vramBytes: number; components: string[] }>();
    for (const component of components) {
        const report = readJson<GlbReport>(join(dirs.reports, component.kind === 'terrain' ? 'terrain.json' : `component-${component.id}.json`));
        for (const image of report.images) {
            const entry = owners.get(image.sha256) ?? { name: image.name, width: image.width, height: image.height, vramBytes: image.width * image.height * 4 * (4 / 3), components: [] };
            if (!entry.components.includes(component.id)) entry.components.push(component.id);
            owners.set(image.sha256, entry);
        }
    }
    const duplicates = [...owners.entries()]
        .filter(([, entry]) => entry.components.length > 1)
        .map(([sha256, entry]) => ({ sha256, name: entry.name, width: entry.width, height: entry.height, components: entry.components.slice().sort() }));
    const duplicatesVramBytes = [...owners.values()].reduce((total, entry) => total + entry.vramBytes * Math.max(0, entry.components.length - 1), 0);
    return {
        images,
        shippedBytes: images.reduce((total, image) => total + image.bytes, 0),
        shippedVramBytes: images.reduce((total, image) => total + image.vramBytes, 0),
        uniqueVramBytes: [...unique.values()].reduce((total, value) => total + value, 0),
        maxEdge: images.reduce((max, image) => Math.max(max, image.width, image.height), 0),
        duplicatesAcrossComponents: duplicateCount,
        duplicatesVramBytes,
        duplicates,
        dedupPolicy:
            'Textures are deduplicated inside every GLB (one image index per identical byte payload). Across GLBs, glTF embeds images per file and the runtime asset model loads one URI per component, so identical images in two components are two uploads: they are counted here and the VRAM gate uses the shipped total. External/shared textures would need runtime support and are out of scope.'
    };
}

async function stageValidate(workspace: string, scenes: SceneRecipe[], log: ReturnType<typeof createLog>, only: string[]): Promise<void> {
    const summary: Array<Record<string, unknown>> = [];
    const failures: string[] = [];
    for (const scene of scenes) {
        if (only.length > 0 && !only.includes(scene.id)) continue;
        const dirs = sceneDirs(workspace, scene);
        const evidencePath = join(dirs.evidence, `${scene.id}.evidence.json`);
        assert(existsSync(evidencePath), `validate: missing evidence ${evidencePath} — run --assets`);
        const evidence = readJson<EnvironmentEvidence>(evidencePath);

        // 1. Canonical schema (TS mirror of the Rust rules; --rust is authoritative).
        const assetErrors: string[] = [];
        for (const relative of evidence.canonical.assetManifests) {
            const manifest = readJson<AssetManifest>(join(dirs.root, relative));
            assetErrors.push(...validateAssetManifest(manifest).map((error) => `${relative}: ${error}`));
        }
        const assemblyManifest = readJson<ReturnType<typeof emitAssembly>['manifest']>(join(dirs.root, evidence.canonical.assemblyManifest));
        const assemblyErrors = validateAssemblyManifest(assemblyManifest);
        // Every component asset id must exist as a manifest in this scene.
        const knownAssets = new Set(evidence.canonical.assetManifests.map((relative) => readJson<AssetManifest>(join(dirs.root, relative)).id));
        for (const component of assemblyManifest.components) {
            if (!knownAssets.has(component.asset)) assetErrors.push(`assembly references unknown asset ${component.asset}`);
        }
        // T57c blocker 1: the terrain must be the first assembly component, identity
        // transformed, and one leaf per prop placement must follow it. Leaf counts are
        // 112/189/146 for shore/forest/landscape and `--rust` re-checks them.
        const terrainAssetManifestPath = evidence.canonical.assetManifests.find((relative) => relative.includes('-terrain.asset.json'));
        const terrainAsset = terrainAssetManifestPath === undefined ? null : readJson<AssetManifest>(join(dirs.root, terrainAssetManifestPath));
        const assemblyTerrain = assemblyManifest.components[0];
        if (assemblyTerrain === undefined || !assemblyTerrain.name.endsWith('-terrain')) failures.push(`validate: ${scene.id} assembly does not start with the terrain component`);
        else {
            if (terrainAsset !== null && assemblyTerrain.asset !== terrainAsset.id) failures.push(`validate: ${scene.id} assembly terrain references ${assemblyTerrain.asset}, expected ${terrainAsset.id}`);
            const identity = assemblyTerrain.transform;
            if (identity.translation.some((value) => value !== 0) || identity.rotation_deg.some((value) => value !== 0) || identity.scale.some((value) => value !== 1)) {
                failures.push(`validate: ${scene.id} assembly terrain transform is not identity`);
            }
            if (terrainAsset !== null) {
                // Bounds-inclusion is verified against the REAL resolver in `--rust`
                // (RESOLVED bounds must contain the terrain asset AABB). Here we only
                // assert that the manifest's terrain leaf points at the terrain asset.
                if (!evidence.components.some((component) => component.kind === 'terrain' && component.assetId === terrainAsset.id)) {
                    failures.push(`validate: ${scene.id} terrain asset is not listed as the terrain component`);
                }
            }
        }
        if (assemblyManifest.components.length !== evidence.placements.length + 1) {
            failures.push(`validate: ${scene.id} assembly has ${assemblyManifest.components.length} leaves, expected ${evidence.placements.length} placements + 1 terrain`);
        }
        for (const placement of evidence.placements) {
            if (!assemblyManifest.components.some((component) => component.name === placement.assemblyComponent)) {
                failures.push(`validate: ${scene.id} placement ${placement.component} references missing assembly leaf ${placement.assemblyComponent}`);
                break;
            }
        }
        failures.push(...assetErrors, ...assemblyErrors.map((error) => `assembly: ${error}`));

        // 2. Byte-level GLB re-inspection + hash equality with the evidence.
        for (const component of evidence.components) {
            const report = inspectGlb(join(dirs.assets, component.file), component.id, { maxTriangles: component.triangles + 4, minTriangles: Math.floor(component.triangles * 0.9) });
            if (report.file.sha256 !== component.sha256) failures.push(`validate: ${component.id} sha256 differs from evidence`);
            if (report.totals.triangles !== component.triangles) failures.push(`validate: ${component.id} triangle count differs from evidence`);
            // 4. Alpha modes: foliage components must be MASK, nothing may be BLEND.
            if (component.kind !== 'terrain' && report.materials.some((material) => material.alphaMode === 'BLEND')) failures.push(`validate: ${component.id} ships BLEND`);
            const tier = scene.assets.find((candidate) => candidate.component === component.id);
            if (tier?.alphaMode === 'MASK' && !report.materials.some((material) => material.alphaMode === 'MASK')) failures.push(`validate: ${component.id} declared MASK but ships none`);
            for (const material of report.materials) {
                if (material.alphaMode !== 'MASK') continue;
                // glTF's default alphaCutoff is 0.5; an explicit value must be that cutoff
                // too, or the foliage coverage changes at runtime.
                if (material.alphaCutoff !== null && material.alphaCutoff !== 0.5) failures.push(`validate: ${component.id} MASK material ${material.name} cutoff ${material.alphaCutoff} != 0.5`);
            }
            // 5. Canopy coverage (P0-2): a card tree must ship real card geometry, an
            // embedded alpha atlas of the declared edge, and a canopy box that covers a
            // real share of the tree. Coverage is canopyHeight/treeHeight from the build
            // report, so a tree whose needles were decimated away (the T42 bare-conifer
            // failure) cannot pass by just having four quads at its base.
            if (tier?.canopy !== undefined) {
                const canopy = component.canopy;
                if (canopy === undefined) failures.push(`validate: ${component.id} has no canopy evidence`);
                else {
                    const expected = tier.canopy.cards % 2 === 1 ? tier.canopy.cards + 1 : tier.canopy.cards;
                    if (canopy.cards !== expected) failures.push(`validate: ${component.id} ships ${canopy.cards} cards, recipe asks ${expected}`);
                    if (canopy.cards < 3) failures.push(`validate: ${component.id} has ${canopy.cards} cards, minimum is 3`);
                    if (canopy.canopyTriangles !== canopy.cards * 2) failures.push(`validate: ${component.id} canopy triangles ${canopy.canopyTriangles} do not match ${canopy.cards} cards`);
                    if (canopy.canopyTriangles > tier.canopy.maxCanopyTriangles) failures.push(`validate: ${component.id} canopy ${canopy.canopyTriangles} tris over ceiling ${tier.canopy.maxCanopyTriangles}`);
                    if (canopy.atlasEdge !== tier.canopy.atlasEdge) failures.push(`validate: ${component.id} atlas edge ${canopy.atlasEdge} != recipe ${tier.canopy.atlasEdge}`);
                    if (canopy.coverage < 0.55) failures.push(`validate: ${component.id} canopy covers ${canopy.coverage} of tree height, minimum is 0.55 (bare conifer)`);
                    if (canopy.coverage > 1.05) failures.push(`validate: ${component.id} canopy covers ${canopy.coverage} of tree height, over 1.05`);
                    if (canopy.needleSourceTriangles < 100_000) failures.push(`validate: ${component.id} has no real needle source (${canopy.needleSourceTriangles} tris) to justify a card canopy`);
                    const atlasImage = report.images.find((image) => image.width === canopy.atlasEdge && image.height === canopy.atlasEdge && image.mimeType === 'image/png');
                    if (atlasImage === undefined) failures.push(`validate: ${component.id} embeds no ${canopy.atlasEdge}px PNG canopy atlas`);
                }
            }
        }

        // 3. Texture budget gates. The shipped total is what the GPU pays: identical
        // images inside one GLB share an index, but each GLB embeds its own copy.
        if (evidence.textures.shippedVramBytes > scene.budget.maxVramBytes) {
            failures.push(`validate: ${scene.id} texture VRAM ${mb(evidence.textures.shippedVramBytes)} exceeds ${mb(scene.budget.maxVramBytes)}`);
        }
        if (evidence.textures.uniqueVramBytes > scene.budget.maxVramBytes) {
            failures.push(`validate: ${scene.id} unique texture VRAM ${mb(evidence.textures.uniqueVramBytes)} exceeds ${mb(scene.budget.maxVramBytes)}`);
        }
        if (evidence.textures.maxEdge > scene.budget.maxTextureEdge) {
            failures.push(`validate: ${scene.id} texture edge ${evidence.textures.maxEdge} exceeds ${scene.budget.maxTextureEdge}`);
        }
        for (const image of evidence.textures.images) {
            if (image.tier > scene.budget.maxTextureEdge) failures.push(`validate: ${scene.id} image ${image.name} at ${image.tier}px exceeds maxTextureEdge ${scene.budget.maxTextureEdge}`);
        }

        // 3b. Cross-GLB duplicate-image gate (T57c blocker 9). The old report only
        // counted duplicates and claimed a policy; this gate is what makes the claim real.
        if (evidence.textures.duplicatesAcrossComponents > scene.budget.maxDuplicateImages) {
            failures.push(`validate: ${scene.id} has ${evidence.textures.duplicatesAcrossComponents} duplicate image uploads, budget allows ${scene.budget.maxDuplicateImages}: ${evidence.textures.duplicates.map((duplicate) => duplicate.name).join(', ')}`);
        }
        if (evidence.textures.duplicatesVramBytes > scene.budget.maxDuplicateVramBytes) {
            failures.push(`validate: ${scene.id} duplicate images cost ${mb(evidence.textures.duplicatesVramBytes)}, budget allows ${mb(scene.budget.maxDuplicateVramBytes)}`);
        }
        if (evidence.textures.duplicates.length !== evidence.textures.duplicatesAcrossComponents) {
            failures.push(`validate: ${scene.id} duplicate evidence rows (${evidence.textures.duplicates.length}) do not match the duplicate count ${evidence.textures.duplicatesAcrossComponents}`);
        }

        // 3c. Terrain band/seam gates re-measured from the SHIPPED asset (not the build
        // report): no rock on the shore beach, no limestone below the landscape bound,
        // no flat slope-assigned rock, and a real blended seam. Then the recorded
        // evidence must agree with the measurement (stale numbers fail).
        const terrainComponent = evidence.components.find((component) => component.kind === 'terrain');
        assert(terrainComponent !== undefined, `validate: ${scene.id} has no terrain component`);
        const measuredTerrain = analyseSceneTerrain(join(dirs.assets, terrainComponent.file), scene);
        failures.push(...measuredTerrain.result.faceFailures.map((failure) => `validate: ${failure}`));
        failures.push(...measuredTerrain.result.uvFailures.map((failure) => `validate: UV seam ${failure}`));
        failures.push(...(measuredTerrain.result.seam?.failures ?? []).map((failure) => `validate: ${failure}`));
        const recordedTerrain = readJson<TerrainAnalysisReport>(join(dirs.reports, 'terrain.analysis.json'));
        if (JSON.stringify(recordedTerrain.bands.map((band) => [band.material, band.triangles])) !== JSON.stringify(measuredTerrain.report.bands.map((band) => [band.material, band.triangles]))) {
            failures.push(`validate: ${scene.id} terrain.analysis.json band counts do not match the shipped terrain GLB (run --mesh-terrain)`);
        }
        if (JSON.stringify(evidence.terrain.bandStats) !== JSON.stringify(measuredTerrain.report.bands.map((band) => ({
            material: band.material,
            skirt: band.skirt,
            triangles: band.triangles,
            minHeightMeters: band.minHeightMeters,
            maxHeightMeters: band.maxHeightMeters,
            p50HeightMeters: band.p50HeightMeters,
            p10SlopeDeg: band.p10SlopeDeg,
            p50SlopeDeg: band.p50SlopeDeg,
            p90SlopeDeg: band.p90SlopeDeg,
            p10GeomSlopeDeg: band.p10GeomSlopeDeg,
            p50GeomSlopeDeg: band.p50GeomSlopeDeg,
            p90GeomSlopeDeg: band.p90GeomSlopeDeg,
            flatBelow10Deg: band.flatBelow10Deg,
            steepAbove45Deg: band.steepAbove45Deg,
            facesBelow20DegSmooth: band.facesBelow20DegSmooth,
            facesBelow20DegGeometric: band.facesBelow20DegGeometric,
            uv: band.uv
        })))) {
            failures.push(`validate: ${scene.id} evidence bandStats do not match the shipped terrain GLB (run --assets)`);
        }
        const measuredUv = measuredTerrain.report.uvSeams;
        const recordedUv = evidence.terrain.uvSeams;
        const uvBandsMatch =
            JSON.stringify(recordedUv.bands) ===
            JSON.stringify(
                measuredUv.bands.map((band) => ({
                    material: band.material,
                    skirt: band.skirt,
                    tilingMeters: band.tilingMeters,
                    triangles: band.triangles,
                    violatingFaces: band.violatingFaces,
                    violatingShare: band.violatingShare,
                    over50Faces: band.over50Faces,
                    worstRatio: band.worstRatio,
                    maxUvEdge: band.maxUvEdge,
                    maxWorldEdge: band.maxWorldEdge
                }))
            );
        if (!uvBandsMatch || recordedUv.nonSkirtViolatingFaces !== measuredUv.nonSkirtViolatingFaces || recordedUv.skirtViolatingFaces !== measuredUv.skirtViolatingFaces) {
            failures.push(`validate: ${scene.id} evidence uvSeams do not match the shipped terrain GLB (run --assets)`);
        }
        if (recordedUv.nonSkirtViolatingFaces !== 0) failures.push(`validate: ${scene.id} non-skirt UV seam gate is not zero (${recordedUv.nonSkirtViolatingFaces})`);
        if (recordedUv.skirtViolatingFaces > recordedUv.skirtMaxViolatingFaces) failures.push(`validate: ${scene.id} skirt UV seam gate ${recordedUv.skirtViolatingFaces} exceeds ${recordedUv.skirtMaxViolatingFaces}`);
        if (evidence.terrain.slopeMetric !== measuredTerrain.report.slopeMetric) failures.push(`validate: ${scene.id} evidence slopeMetric does not match the measured definition`);
        if (JSON.stringify(evidence.terrain.skirtStats) !== JSON.stringify(measuredTerrain.report.bands.filter((band) => band.skirt).map((band) => ({
            material: band.material,
            triangles: band.triangles,
            minHeightMeters: band.minHeightMeters,
            maxHeightMeters: band.maxHeightMeters,
            p10SlopeDeg: band.p10SlopeDeg,
            p50SlopeDeg: band.p50SlopeDeg,
            p90SlopeDeg: band.p90SlopeDeg,
            uv: { violatingFaces: band.uv.violatingFaces, worstRatio: band.uv.worstRatio }
        })))) {
            failures.push(`validate: ${scene.id} evidence skirtStats do not match the shipped terrain GLB (run --assets)`);
        }
        if (terrainComponent.triangles !== measuredTerrain.report.totalTriangles) {
            failures.push(`validate: ${scene.id} terrain component triangle count ${terrainComponent.triangles} != measured ${measuredTerrain.report.totalTriangles}`);
        }
        if (JSON.stringify(evidence.terrain.seam) !== JSON.stringify(measuredTerrain.report.seam)) {
            failures.push(`validate: ${scene.id} evidence terrain.seam does not match the shipped terrain GLB (run --mesh-terrain + --assets)`);
        }
        // Terrain and prop accounting must add up and be reported separately (T57c
        // blocker 1: a scene is not complete without its terrain).
        if (evidence.metrics.terrainTriangles !== terrainComponent.triangles) failures.push(`validate: ${scene.id} metrics.terrainTriangles != terrain component triangles`);
        if (evidence.budget.terrainTriangles + evidence.budget.propPlacedTriangles !== evidence.budget.placedTriangles) {
            failures.push(`validate: ${scene.id} budget split terrain ${evidence.budget.terrainTriangles} + props ${evidence.budget.propPlacedTriangles} != placed ${evidence.budget.placedTriangles}`);
        }
        if (evidence.metrics.propPlacedTriangles !== evidence.budget.propPlacedTriangles) failures.push(`validate: ${scene.id} metrics.propPlacedTriangles != budget.propPlacedTriangles`);
        if (evidence.metrics.terrainComponents !== 1) failures.push(`validate: ${scene.id} has ${evidence.metrics.terrainComponents} terrain component(s), expected 1`);
        if (evidence.metrics.propComponents !== evidence.components.length - 1) failures.push(`validate: ${scene.id} prop component count ${evidence.metrics.propComponents} != ${evidence.components.length - 1}`);

        // 3d. Card-tree metric: background card trees vs heroes are distinct claims
        // (T56 blocker 8: the forest is 32 background + 4 heroes, not "36 card trees").
        const expectedHeroes = scene.assets.filter((tier) => tier.canopy !== undefined && tier.role === 'hero').reduce((total, tier) => total + (tier.placements?.length ?? tier.scatter?.count ?? 0), 0);
        const expectedBackground = scene.assets.filter((tier) => tier.canopy !== undefined && tier.role !== 'hero').reduce((total, tier) => total + (tier.placements?.length ?? tier.scatter?.count ?? 0), 0);
        if (evidence.metrics.heroTrees !== expectedHeroes) failures.push(`validate: ${scene.id} heroTrees ${evidence.metrics.heroTrees} != recipe ${expectedHeroes}`);
        if (evidence.metrics.cardTrees !== expectedBackground) failures.push(`validate: ${scene.id} cardTrees ${evidence.metrics.cardTrees} != background recipe ${expectedBackground} (heroes are counted separately)`);
        if (evidence.metrics.canopyInstances !== expectedHeroes + expectedBackground) failures.push(`validate: ${scene.id} canopyInstances ${evidence.metrics.canopyInstances} != ${expectedHeroes + expectedBackground}`);
        if (evidence.metrics.placements !== evidence.placements.length) failures.push(`validate: ${scene.id} metrics.placements != placements`);

        // 3e. Orphan components cannot be swept into promotion: every GLB in models/ and
        // assets/ must belong to a current component (T57c blocker 11, landscape-wall.glb).
        const expectedModels = new Set([...scene.assets.map((tier) => `${tier.component}.glb`), `${scene.id}-terrain.glb`]);
        for (const entry of readdirSync(dirs.models)) {
            if (entry.endsWith('.glb') && !expectedModels.has(entry)) failures.push(`validate: ${scene.id} orphan model ${entry} is not a component of this scene (remove or quarantine)`);
        }
        const expectedAssets = new Set(evidence.components.map((component) => component.file));
        for (const entry of readdirSync(dirs.assets)) {
            if (entry.endsWith('.glb') && !expectedAssets.has(entry)) failures.push(`validate: ${scene.id} orphan asset GLB ${entry} is not referenced by the evidence`);
        }

        // 6. Scatter determinism: regenerate the layout and compare with the evidence.
        const heightmap = await heightmapFor(workspace, scene, log);
        const sampler = createSampler({ heights: heightmap.heights, resolution: heightmap.resolution, sizeMeters: heightmap.sizeMeters, metresPerPost: heightmap.metresPerPost });
        for (const tier of scene.assets) {
            if (tier.scatter === undefined) continue;
            const regenerated = generateScatter(tier.scatter, sampler);
            const recorded = evidence.placements.filter((placement) => placement.component === tier.component && placement.kind === 'scatter');
            if (regenerated.length !== recorded.length) failures.push(`validate: ${tier.component} scatter count ${recorded.length} != regenerated ${regenerated.length}`);
            for (let index = 0; index < Math.min(regenerated.length, recorded.length); index += 1) {
                const left = regenerated[index];
                const right = recorded[index];
                if (JSON.stringify(left.position) !== JSON.stringify(right.position) || left.scale !== right.scale) {
                    failures.push(`validate: ${tier.component} scatter instance ${index} is not deterministic`);
                    break;
                }
            }
        }

        // 6b. Render evidence + claim accuracy (T57c blockers 5/6/10). A missing HDRI
        // must be a hard failure (render_scene.py exits non-zero), so any render document
        // that claims an HDRI that is no longer on disk is stale evidence and fails here
        // too. The claim is derived from the stills: exactly ONE eye-level view at
        // 1.6–2.0 m and THREE orbit views (26–196 m above local ground), never "12
        // eye-level stills".
        const renderDocPath = join(dirs.renders, 'render.json');
        const renderDoc = existsSync(renderDocPath)
            ? readJson<{ previewWater?: { used: boolean; blenderOnly: boolean; note: string }; lighting?: { hdriPath: string } }>(renderDocPath)
            : null;
        if (evidence.renders.length > 0) {
            const labels = evidence.renders.map((render) => render.label).sort();
            const expected = ['eye-level', 'far', 'mid', 'near'];
            if (JSON.stringify(labels) !== JSON.stringify(expected)) failures.push(`validate: ${scene.id} render evidence labels ${labels.join(',')} != ${expected.join(',')}`);
            const eyeRenders = evidence.renders.filter((render) => render.kind === 'eye-level');
            const orbitRenders = evidence.renders.filter((render) => render.kind === 'orbit');
            if (eyeRenders.length !== 1) failures.push(`validate: ${scene.id} has ${eyeRenders.length} eye-level stills, expected exactly 1`);
            if (orbitRenders.length !== 3) failures.push(`validate: ${scene.id} has ${orbitRenders.length} orbit stills, expected 3`);
            const eye = eyeRenders[0];
            if (eye !== undefined && (eye.eyeMeters < 1.6 || eye.eyeMeters > 2.0)) failures.push(`validate: ${scene.id} eye-level render stands at ${eye.eyeMeters} m, outside 1.6-2.0 m`);
            for (const orbit of orbitRenders) {
                if (orbit.eyeMeters <= 5) failures.push(`validate: ${scene.id} orbit ${orbit.label} stands ${orbit.eyeMeters} m above ground and is labelled orbit; label it eye-level or raise it`);
            }
            // The machine-readable claim must match the data it describes.
            const claim = evidence.renderClaim;
            if (claim.stills !== evidence.renders.length || claim.eyeLevel !== eyeRenders.length || claim.orbit !== orbitRenders.length) {
                failures.push(`validate: ${scene.id} renderClaim ${claim.stills}/${claim.eyeLevel}/${claim.orbit} stills does not match evidence ${evidence.renders.length}/${eyeRenders.length}/${orbitRenders.length}`);
            }
            const orbitEyes = orbitRenders.map((render) => render.eyeMeters);
            if (claim.orbitEyeMetersRange !== null && orbitEyes.length > 0) {
                const range = claim.orbitEyeMetersRange;
                if (Math.abs(range[0] - Math.min(...orbitEyes)) > 0.05 || Math.abs(range[1] - Math.max(...orbitEyes)) > 0.05) {
                    failures.push(`validate: ${scene.id} renderClaim orbit range ${range.join('–')} does not match measured ${Math.min(...orbitEyes)}–${Math.max(...orbitEyes)}`);
                }
            }
            if (claim.stills > 0 && (!claim.text.startsWith(`${claim.eyeLevel} eye-level still(s)`) || !claim.text.includes(`${claim.orbit} orbit still(s)`))) {
                failures.push(`validate: ${scene.id} renderClaim text is not derived from the still set: ${claim.text}`);
            }
            // camera.lookAtMeters must equal the eye-level render target (T57c blocker 10).
            if (evidence.camera === null) failures.push(`validate: ${scene.id} has render evidence but no camera block`);
            else if (eye !== undefined) {
                for (let axis = 0; axis < 3; axis += 1) {
                    if (Math.abs(evidence.camera.lookAtMeters[axis] - eye.targetMeters[axis]) > 0.05) {
                        failures.push(`validate: ${scene.id} camera.lookAtMeters ${evidence.camera.lookAtMeters.join(',')} != eye-level render target ${eye.targetMeters.join(',')} (T57c blocker 10)`);
                        break;
                    }
                }
            }
            // Preview water: a Blender-only surface is either absent or clearly marked and
            // excluded from promotion evidence (T57c blocker 6).
            const previewUsed = renderDoc?.previewWater?.used === true;
            if (previewUsed && renderDoc?.previewWater?.blenderOnly !== true) failures.push(`validate: ${scene.id} render preview water is used but not marked blenderOnly`);
            if (previewUsed && scene.terrain.waterPlane === undefined) failures.push(`validate: ${scene.id} render preview water is used in a scene with no authored shoreline`);
            for (const render of evidence.renders) {
                if (render.previewWater !== previewUsed) failures.push(`validate: ${scene.id} render ${render.label} previewWater flag does not match render.json`);
                const expectedUse = previewUsed ? 'excluded-blender-preview' : 'evidence';
                if (render.promotionUse !== expectedUse) failures.push(`validate: ${scene.id} render ${render.label} promotionUse ${render.promotionUse} != ${expectedUse}`);
                if (!isAbsolute(render.hdriPath)) failures.push(`validate: ${scene.id} render ${render.label} records a non-absolute HDRI path`);
                else if (!existsSync(render.hdriPath)) failures.push(`validate: ${scene.id} render ${render.label} HDRI is missing: ${render.hdriPath}`);
                if (!existsSync(join(dirs.renders, render.file))) failures.push(`validate: ${scene.id} render file ${render.file} is missing`);
                else {
                    const facts = stillFacts(dirs.renders, render.file);
                    if (render.sha256 !== facts.sha256 || render.bytes !== facts.bytes) {
                        failures.push(`validate: ${scene.id} render ${render.label} sha256/bytes are stale (${render.bytes}/${render.sha256.slice(0, 12)} vs ${facts.bytes}/${facts.sha256.slice(0, 12)}) — re-run --assets/--render`);
                    }
                }
            }
        }
        // 6c. Runtime analytic sun vs measured HDRI sun (T57c blocker 7): the evidence
        // render adds a sun lamp next to the HDRI, so a large mismatch lights the scene
        // from two directions. Recomputed from the recipe + photometry, not read back.
        const iblReport = readJson<IblResult>(join(dirs.reports, 'ibl.json'));
        const sunDeltaAzimuth = ((scene.ibl.sunAzimuthDeg - iblReport.analysis.sunAzimuthDeg + 540) % 360) - 180;
        const sunDeltaElevation = scene.ibl.sunElevationDeg - iblReport.analysis.sunElevationDeg;
        const sunTolerance = 5;
        if (Math.abs(sunDeltaAzimuth) > sunTolerance || Math.abs(sunDeltaElevation) > sunTolerance) {
            failures.push(`validate: ${scene.id} runtime sun ${scene.ibl.sunAzimuthDeg}°/${scene.ibl.sunElevationDeg}° is ${round(sunDeltaAzimuth, 1)}°/${round(sunDeltaElevation, 1)}° from the measured HDRI sun (tolerance ${sunTolerance}°)`);
        }
        if (Math.abs(evidence.lighting.sunAligned.azimuthDeg - round(sunDeltaAzimuth, 2)) > 0.05 || Math.abs(evidence.lighting.sunAligned.elevationDeg - round(sunDeltaElevation, 2)) > 0.05) {
            failures.push(`validate: ${scene.id} evidence sunAligned does not match the recomputed mismatch`);
        }

        // 7. Lock completeness: every asset id, texture set and HDRI must be locked; the
        // lock's COMPLETE recipe snapshot (built by sceneLockSnapshot) must match the
        // current recipe — terrain bands/fringe/water, sun, camera, render policy and the
        // duplicate-image caps included (T57c blocker 12); DEM tiles must be pinned with
        // the same hashes the terrain used.
        const lock = readJson<{
            artifacts: Array<{ asset: string; kind: string }>;
            scenes: SceneLockSnapshot[];
        }>(join(TOOL_ROOT, 'recipe', 'environment.download.lock.json'));
        const lockedAssets = new Set(lock.artifacts.filter((artifact) => artifact.kind === 'model').map((artifact) => artifact.asset));
        const lockedTextures = new Set(lock.artifacts.filter((artifact) => artifact.kind === 'texture').map((artifact) => artifact.asset));
        const lockedHdris = new Set(lock.artifacts.filter((artifact) => artifact.kind === 'hdri').map((artifact) => artifact.asset));
        for (const tier of scene.assets) if (!lockedAssets.has(tier.polyhavenId)) failures.push(`validate: ${tier.polyhavenId} is not in the download lock`);
        for (const material of scene.terrain.materials) if (!lockedTextures.has(material.polyhavenId)) failures.push(`validate: ${material.polyhavenId} is not in the download lock`);
        if (!lockedHdris.has(scene.ibl.hdriId)) failures.push(`validate: ${scene.ibl.hdriId} is not in the download lock`);
        const lockScene = lock.scenes.find((candidate) => candidate.id === scene.id);
        if (lockScene === undefined) failures.push(`validate: ${scene.id} is absent from the download lock`);
        else {
            const expectedSnapshot = sceneLockSnapshot(scene);
            const differing = (Object.keys(expectedSnapshot) as Array<keyof SceneLockSnapshot>).filter(
                (key) => JSON.stringify(lockScene[key]) !== JSON.stringify(expectedSnapshot[key])
            );
            if (differing.length > 0) {
                failures.push(`validate: lock recipe snapshot for ${scene.id} is stale/partial (differs in ${differing.join(', ')}) — run --lock`);
            }
        }
        const demLock = readJson<{ tiles: Array<{ url: string; sha256: string }> }>(join(workspace, 'reports', 'dem-tiles.lock.json'));
        for (const tile of evidence.terrain.heightmapTiles) {
            const locked = demLock.tiles.find((candidate) => candidate.url === tile.url);
            if (locked === undefined || locked.sha256 !== tile.sha256) failures.push(`validate: ${scene.id} DEM tile ${tile.url} is not pinned`);
        }

        // 8. Triangle budget (terrain + props) and the rendered-claim completeness.
        if (evidence.budget.placedTriangles > scene.budget.maxTriangles) {
            failures.push(`validate: ${scene.id} places ${evidence.budget.placedTriangles} triangles over budget ${scene.budget.maxTriangles}`);
        }
        if (evidence.budget.terrainTriangles <= 0) failures.push(`validate: ${scene.id} has no terrain triangles — a scene claim without terrain is incomplete`);
        if (evidence.renders.length === 0) failures.push(`validate: ${scene.id} has no render evidence — run --render`);

        summary.push({
            scene: scene.id,
            assetManifests: evidence.canonical.assetManifests.length,
            assemblyComponents: evidence.canonical.assemblyManifest === '' ? 0 : assemblyManifest.components.length,
            components: evidence.components.length,
            terrainComponents: evidence.metrics.terrainComponents,
            propComponents: evidence.metrics.propComponents,
            placements: evidence.placements.length,
            scatterInstances: evidence.placements.filter((placement) => placement.kind === 'scatter').length,
            placedTriangles: evidence.budget.placedTriangles,
            uniqueTriangles: evidence.budget.uniqueTriangles,
            terrainTriangles: evidence.budget.terrainTriangles,
            propPlacedTriangles: evidence.budget.propPlacedTriangles,
            propUniqueTriangles: evidence.budget.propUniqueTriangles,
            heroTrees: evidence.metrics.heroTrees,
            cardTrees: evidence.metrics.cardTrees,
            canopyInstances: evidence.metrics.canopyInstances,
            textureVramBytes: evidence.textures.shippedVramBytes,
            uniqueTextureVramBytes: evidence.textures.uniqueVramBytes,
            duplicateImages: evidence.textures.duplicatesAcrossComponents,
            duplicateVramBytes: evidence.textures.duplicatesVramBytes,
            textureBytes: evidence.textures.shippedBytes,
            maxTextureEdge: evidence.textures.maxEdge,
            iblStatus: evidence.ibl.status,
            lightingMode: evidence.lighting.mode,
            sunAligned: evidence.lighting.sunAligned,
            bandGates: evidence.terrain.gates.ok,
            uvSeams: {
                nonSkirtViolatingFaces: evidence.terrain.uvSeams.nonSkirtViolatingFaces,
                skirtViolatingFaces: evidence.terrain.uvSeams.skirtViolatingFaces,
                skirtMaxViolatingFaces: evidence.terrain.uvSeams.skirtMaxViolatingFaces,
                worstRatio: evidence.terrain.uvSeams.bands.reduce((worst, band) => Math.max(worst, band.worstRatio), 0)
            },
            slopeMetric: evidence.terrain.slopeMetric,
            seam:
                evidence.terrain.seam === null
                    ? null
                    : {
                          changesPerTransect: evidence.terrain.seam.changesPerTransect,
                          boundaryHeightSpanMeters: evidence.terrain.seam.boundaryHeightSpanMeters,
                          upperFacesBelowBoundary: evidence.terrain.seam.upperFacesBelowBoundary,
                          floorFacesAboveBoundary: evidence.terrain.seam.floorFacesAboveBoundary,
                          floorShareAboveBoundary: evidence.terrain.seam.floorShareAboveBoundary
                      },
            renderClaim: evidence.renderClaim
        });
        log('validated', {
            scene: scene.id,
            placedTriangles: evidence.budget.placedTriangles,
            terrainTriangles: evidence.budget.terrainTriangles,
            propPlacedTriangles: evidence.budget.propPlacedTriangles,
            vram: mb(evidence.textures.shippedVramBytes),
            duplicates: `${evidence.textures.duplicatesAcrossComponents}/${mb(evidence.textures.duplicatesVramBytes)}`,
            maxEdge: evidence.textures.maxEdge,
            heroTrees: evidence.metrics.heroTrees,
            cardTrees: evidence.metrics.cardTrees,
            failures: failures.length
        });
    }
    writeJson(join(ensureDir(join(workspace, 'reports')), 'validation.json'), {
        schema: 'environment-authoring.validation/v1',
        scenes: summary,
        failures,
        ok: failures.length === 0
    });
    if (failures.length > 0) throw new Error(`validate: ${failures.length} gate(s) failed:\n${failures.slice(0, 12).join('\n')}`);
}

/** Run the real cinematic-core parser over every emitted manifest. */
async function stageRust(workspace: string, scenes: SceneRecipe[], log: ReturnType<typeof createLog>, only: string[]): Promise<void> {
    const harness = join(assertWritable(workspace), 'schema-check');
    if (!existsSync(join(harness, 'Cargo.toml'))) throw new Error(`missing Rust harness at ${harness}`);
    const files: string[] = [];
    for (const scene of scenes) {
        if (only.length > 0 && !only.includes(scene.id)) continue;
        const dirs = sceneDirs(workspace, scene);
        const evidence = readJson<EnvironmentEvidence>(join(dirs.evidence, `${scene.id}.evidence.json`));
        for (const relative of evidence.canonical.assetManifests) files.push(join(dirs.root, relative));
        files.push(join(dirs.root, evidence.canonical.assemblyManifest));
    }
    // Build once, then run: the harness prints one line per manifest plus a resolved
    // leaf/bounds line per assembly, which is what the report quotes.
    const build = run('cargo', ['build', '--quiet', '--manifest-path', join(harness, 'Cargo.toml')], { quiet: true, timeoutMs: 15 * 60 * 1000 });
    if (build.status !== 0) throw new Error(`cargo build failed:\n${build.stderr.slice(-2000)}`);
    const binary = run('cargo', ['metadata', '--no-deps', '--format-version', '1', '--manifest-path', join(harness, 'Cargo.toml')], { quiet: true }).stdout;
    const targetDir = (JSON.parse(binary) as { target_directory: string }).target_directory;
    const result = run(join(targetDir, 'debug', 'environment-schema-check'), files, { quiet: true, timeoutMs: 5 * 60 * 1000 });
    const reportPath = join(ensureDir(join(workspace, 'reports')), 'schema-validation.txt');
    writeFileSync(reportPath, `${result.stdout}${result.stderr}`);
    if (result.status !== 0) throw new Error(`cinematic-core rejected the manifests:\n${result.stdout.slice(-2000)}\n${result.stderr.slice(-2000)}`);
    const lines = result.stdout.trim().split('\n');
    // T57c blocker 1, verified by the REAL resolver: the terrain leaf must resolve and
    // the assembly AABB must contain the terrain asset AABB. A prop-only leaf set (the
    // T52 111/188/145 counts) fails the leaf assertion here.
    const resolvedPattern = /^RESOLVED (.+) leaves=(\d+) groups=(\d+) bounds=min\[(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)\] max\[(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)\]$/;
    const resolved = new Map<string, { leaves: number; bounds: { min: Vec3; max: Vec3 } }>();
    for (const line of lines) {
        const match = resolvedPattern.exec(line);
        if (match === null) continue;
        resolved.set(match[1], {
            leaves: Number(match[2]),
            bounds: { min: [Number(match[4]), Number(match[5]), Number(match[6])], max: [Number(match[7]), Number(match[8]), Number(match[9])] }
        });
    }
    const rustScenes: Array<Record<string, unknown>> = [];
    const failures: string[] = [];
    for (const scene of scenes) {
        if (only.length > 0 && !only.includes(scene.id)) continue;
        const dirs = sceneDirs(workspace, scene);
        const evidence = readJson<EnvironmentEvidence>(join(dirs.evidence, `${scene.id}.evidence.json`));
        const assemblyPath = join(dirs.root, evidence.canonical.assemblyManifest);
        const resolvedAssembly = resolved.get(assemblyPath);
        if (resolvedAssembly === undefined) {
            failures.push(`rust: no RESOLVED line for ${scene.id}`);
            continue;
        }
        const expectedLeaves = evidence.placements.length + 1;
        if (resolvedAssembly.leaves !== expectedLeaves) failures.push(`rust: ${scene.id} resolved ${resolvedAssembly.leaves} leaves, expected ${expectedLeaves} (placements + terrain)`);
        const terrainRelative = evidence.canonical.assetManifests.find((relative) => relative.includes('-terrain.asset.json'));
        if (terrainRelative === undefined) failures.push(`rust: ${scene.id} has no terrain asset manifest`);
        else {
            const terrainAsset = readJson<AssetManifest>(join(dirs.root, terrainRelative));
            for (let axis = 0; axis < 3; axis += 1) {
                const low = terrainAsset.bounds.min[axis];
                const high = terrainAsset.bounds.max[axis];
                if (resolvedAssembly.bounds.min[axis] > low + 0.01 || resolvedAssembly.bounds.max[axis] < high - 0.01) {
                    failures.push(
                        `rust: ${scene.id} resolved bounds axis ${axis} [${resolvedAssembly.bounds.min[axis]}, ${resolvedAssembly.bounds.max[axis]}] do not contain the terrain AABB [${low}, ${high}]`
                    );
                }
            }
            rustScenes.push({ scene: scene.id, leaves: resolvedAssembly.leaves, expectedLeaves, assemblyBounds: resolvedAssembly.bounds, terrainBounds: terrainAsset.bounds });
        }
    }
    writeJson(join(ensureDir(join(workspace, 'reports')), 'rust-resolved.json'), {
        schema: 'environment-authoring.rust-resolved/v1',
        scenes: rustScenes,
        failures
    });
    if (failures.length > 0) throw new Error(`rust schema: ${failures.join('\n')}`);
    log('rust schema', {
        manifests: lines.filter((line) => line.startsWith('ASSET OK') || line.startsWith('ASSEMBLY OK')).length,
        resolved: lines.filter((line) => line.startsWith('RESOLVED')).length,
        leaves: rustScenes.map((entry) => `${entry.scene}:${entry.leaves}`),
        report: displayPath(reportPath)
    });
}

async function stageRender(workspace: string, blender: string, scenes: SceneRecipe[], log: ReturnType<typeof createLog>, only: string[]): Promise<void> {
    for (const scene of scenes) {
        if (only.length > 0 && !only.includes(scene.id)) continue;
        const dirs = sceneDirs(workspace, scene);
        const evidence = readJson<EnvironmentEvidence>(join(dirs.evidence, `${scene.id}.evidence.json`));
        const heightmap = await heightmapFor(workspace, scene, log);
        const sampler = createSampler({ heights: heightmap.heights, resolution: heightmap.resolution, sizeMeters: heightmap.sizeMeters, metresPerPost: heightmap.metresPerPost });
        // Orbit centre: the recipe's basin/trail centre when given, else the centroid of
        // the unique placements (a scatter-only scene has no unique props).
        const focus = evidence.placements.filter((placement) => placement.kind === 'unique');
        const cx = scene.camera.orbitCenter?.[0] ?? (focus.length > 0 ? focus.reduce((total, placement) => total + placement.position[0], 0) / focus.length : 0);
        const cz = scene.camera.orbitCenter?.[1] ?? (focus.length > 0 ? focus.reduce((total, placement) => total + placement.position[2], 0) / focus.length : 0);
        const groundCenter = sampler.heightAt(cx, cz);
        const target: Vec3 = [round(cx, 2), round(groundCenter + scene.camera.eyeHeightMeters * 2.2, 2), round(cz, 2)];
        const extent = Math.max(scene.terrain.heightmap.sizeMeters[0], scene.terrain.heightmap.sizeMeters[1]);
        const clearance = scene.camera.clearanceMeters ?? 14;
        // Highest terrain between two XZ points: an orbit camera can sit 100 m from the
        // target and still be below a ridge on the way, which is how T38's near views
        // ended up inside a hillside.
        const ridgeBetween = (from: [number, number], to: [number, number]): number => {
            let highest = Number.NEGATIVE_INFINITY;
            for (let step = 0; step <= 24; step += 1) {
                const t = step / 24;
                highest = Math.max(highest, sampler.heightAt(from[0] + (to[0] - from[0]) * t, from[1] + (to[1] - from[1]) * t));
            }
            return highest;
        };

        // Eye-level first (1.6–2 m above the ground, aimed by the recipe), then the
        // near/mid/far orbits lifted over the terrain between camera and centre. The
        // solve is shared with --assets (eyeLevelSolve) so the recorded lookAt is the
        // actual render target (T57c blocker 10).
        const views: Array<{ label: string; kind: 'eye-level' | 'orbit'; azimuthDeg: number; position: Vec3; target: Vec3; eyeMeters: number; distanceMeters: number }> = [];
        const eyeSolve = eyeLevelSolve(scene, sampler);
        if (eyeSolve !== null) {
            views.push({
                label: 'eye-level',
                kind: 'eye-level',
                azimuthDeg: eyeSolve.azimuthDeg,
                position: eyeSolve.position,
                target: eyeSolve.target,
                eyeMeters: eyeSolve.eyeMeters,
                distanceMeters: round(Math.hypot(eyeSolve.position[0] - eyeSolve.target[0], eyeSolve.position[1] - eyeSolve.target[1], eyeSolve.position[2] - eyeSolve.target[2]), 2)
            });
        }
        scene.camera.azimuthsDeg.forEach((azimuth, index) => {
            const radians = (azimuth * Math.PI) / 180;
            const factor = scene.camera.distanceFactors[Math.min(index, scene.camera.distanceFactors.length - 1)] ?? 0.3;
            const pitchDeg = scene.camera.pitchDeg[Math.min(index, scene.camera.pitchDeg.length - 1)] ?? 12;
            const distance = Math.max(18, extent * factor);
            const pitch = (pitchDeg * Math.PI) / 180;
            const position: Vec3 = [
                round(cx + Math.cos(radians) * distance, 2),
                0,
                round(cz + Math.sin(radians) * distance, 2)
            ];
            const ridge = ridgeBetween([cx, cz], [position[0], position[2]]);
            const eye = Math.max(target[1] + distance * Math.sin(pitch), ridge + clearance, sampler.heightAt(position[0], position[2]) + clearance);
            position[1] = round(eye, 2);
            views.push({
                label: ['near', 'mid', 'far'][index] ?? `view${index + 1}`,
                kind: 'orbit',
                azimuthDeg: azimuth,
                position,
                target,
                // Ground-relative camera height: the claim says these are orbit surveys,
                // NOT eye-level stills (T57c blocker 5).
                eyeMeters: round(eye - sampler.heightAt(position[0], position[2]), 2),
                distanceMeters: round(Math.hypot(position[0] - target[0], position[1] - target[1], position[2] - target[2]), 2)
            });
        });
        const spec = {
            scene: scene.id,
            root: dirs.root,
            terrain: `./models/${scene.id}-terrain.glb`,
            components: evidence.components.filter((component) => component.kind !== 'terrain').map((component) => ({ id: component.id, file: `./models/${component.file}` })),
            placements: evidence.placements.map((placement) => ({ component: placement.component, position: placement.position, rotationYDeg: placement.rotationYDeg, scale: placement.scale })),
            // The source manifest stores ABSOLUTE paths. T38 re-joined the workspace
            // prefix here (`join(workspace, join(workspace, ...))`), Blender could not find
            // the file and silently fell back to a flat blue world; render_scene.py now
            // hard-fails on a missing HDRI and the resolved path lands in render.json.
            ibl: {
                hdri: (() => {
                    const path = hdriSource(loadManifest(workspace), scene.ibl.hdriId);
                    // T38 doubled the workspace prefix and Blender silently fell back to a
                    // flat blue world. The path must be absolute AND on disk before Blender
                    // is even started; render_scene.py repeats both checks.
                    assert(isAbsolute(path), `render: HDRI path is not absolute: ${path}`);
                    assert(existsSync(path), `render: HDRI is missing: ${path}`);
                    return path;
                })(),
                sun: { sunAzimuthDeg: evidence.lighting.sun.azimuthDeg, sunElevationDeg: evidence.lighting.sun.elevationDeg }
            },
            previewWater:
                scene.terrain.waterPlane === undefined
                    ? null
                    : {
                          level: scene.terrain.waterSurface ?? 0,
                          // T57c: 6000 m (was 1200) so the plane edge is beyond the visible
                          // horizon at the orbit distances (26–196 m), not a rectangular
                          // table. Still a Blender-only preview: it is NOT shipped geometry
                          // and every still that contains it is marked
                          // promotionUse=excluded-blender-preview (T56 blocker 6).
                          size: Math.max(3000, scene.terrain.heightmap.sizeMeters[0] * 30),
                          // 8 m inland of the authored cut: the shoreline ramp crosses y = 0
                          // ~3 m inland of the cut and the dry lift reaches ≥ 0.35 m by
                          // side = 6, so the plane's edge is buried under the dry beach.
                          // The visible waterline is the terrain/water crossing, never the
                          // plane edge (T57c blocker 6; the T52 "+16" edge ended on a beach
                          // dip and left a straight step).
                          xMax: scene.terrain.waterPlane.point[0] + 8,
                          blenderOnly: true,
                          note: 'Blender-only preview surface for the evidence stills; no water geometry is exported or promoted. Marked in render.json and excluded from promotion evidence.'
                      },
            output: { dir: dirs.renders },
            views
        };
        const specPath = join(dirs.work, `${scene.id}-render.spec.json`);
        writeJson(specPath, spec);
        const result = runBlender(blender, join(SCRIPTS, 'render_scene.py'), ['--spec', specPath], join(workspace, 'env'));
        if (result.status !== 0) throw new Error(`render failed for ${scene.id}:\n${result.stdout.slice(-1200)}\n${result.stderr.slice(-1200)}`);
        const report = readJson<{
            renders: Array<{ file: string; bytes: number; seconds: number }>;
            engine: string;
            samples: number;
            lighting: { hdriPath: string; sun?: { sunAzimuthDeg: number; sunElevationDeg: number } };
            previewWater?: { used: boolean; blenderOnly: boolean; note: string };
        }>(join(dirs.renders, 'render.json'));
        // Blender's report is the only proof of how the stills were lit and from where.
        // Assert it here so a partial or wrong-HDRI render never reaches the evidence.
        assert(report.renders.length === views.length, `render: ${scene.id} produced ${report.renders.length}/${views.length} stills`);
        assert(report.lighting.hdriPath === spec.ibl.hdri, `render: ${scene.id} report HDRI ${report.lighting.hdriPath} != spec ${spec.ibl.hdri}`);
        const eyeView = views.find((view) => view.label === 'eye-level');
        assert(eyeView !== undefined, `render: ${scene.id} has no eye-level view`);
        assert(eyeView.eyeMeters >= 1.6 && eyeView.eyeMeters <= 2.0, `render: ${scene.id} eye-level eye is ${eyeView.eyeMeters} m, outside 1.6-2.0 m`);
        const previewUsed = report.previewWater?.used === true;
        evidence.renders = spec.views.map((view, index) => {
            const file = report.renders[index]?.file ?? '';
            const facts = file === '' ? { sha256: '', bytes: 0 } : stillFacts(dirs.renders, file);
            return {
                file,
                label: view.label,
                kind: view.kind,
                eyeMeters: view.eyeMeters,
                distanceMeters: view.distanceMeters,
                targetMeters: view.target,
                previewWater: previewUsed,
                promotionUse: previewUsed ? 'excluded-blender-preview' : 'evidence',
                hdriPath: report.lighting.hdriPath,
                sha256: facts.sha256,
                bytes: facts.bytes
            };
        });
        const orbitEyes = evidence.renders.filter((render) => render.kind === 'orbit').map((render) => render.eyeMeters);
        evidence.renderClaim = {
            stills: evidence.renders.length,
            eyeLevel: evidence.renders.filter((render) => render.kind === 'eye-level').length,
            orbit: evidence.renders.filter((render) => render.kind === 'orbit').length,
            orbitEyeMetersRange: orbitEyes.length === 0 ? null : [round(Math.min(...orbitEyes), 2), round(Math.max(...orbitEyes), 2)],
            text: `${evidence.renders.filter((render) => render.kind === 'eye-level').length} eye-level still(s) at ${scene.camera.eyeHeightMeters} m + ${evidence.renders.filter((render) => render.kind === 'orbit').length} orbit still(s) at ${round(Math.min(...orbitEyes), 1)}–${round(Math.max(...orbitEyes), 1)} m above local ground (not eye level)`
        };
        writeJson(join(dirs.evidence, `${scene.id}.evidence.json`), evidence);
        log('rendered', {
            scene: scene.id,
            engine: report.engine,
            samples: report.samples,
            files: report.renders.length,
            hdri: report.lighting.hdriPath.split('/').slice(-2).join('/'),
            claim: evidence.renderClaim.text,
            previewWater: previewUsed,
            seconds: result.seconds
        });
    }
}

/** Aggregate every stage report into the machine-readable task summary. */
async function stageSummary(workspace: string, scenes: SceneRecipe[], log: ReturnType<typeof createLog>, only: string[]): Promise<void> {
    const validation = readJson<{ scenes: Array<Record<string, unknown>>; failures: string[]; ok: boolean }>(join(workspace, 'reports', 'validation.json'));
    const rows: Array<Record<string, unknown>> = [];
    for (const scene of scenes) {
        if (only.length > 0 && !only.includes(scene.id)) continue;
        const dirs = sceneDirs(workspace, scene);
        const evidence = readJson<EnvironmentEvidence>(join(dirs.evidence, `${scene.id}.evidence.json`));
        // Summary is the final stage: the four-view render evidence must exist, and the
        // stills must have been lit by an HDRI that is still on disk (the T42 "missing
        // HDRI" failure produced nine silently flat renders).
        if (evidence.renders.length !== 4) throw new Error(`summary: ${scene.id} has ${evidence.renders.length} render(s), expected eye-level + near/mid/far — run --render`);
        for (const render of evidence.renders) {
            if (!existsSync(render.hdriPath)) throw new Error(`summary: ${scene.id} render ${render.label} HDRI is missing: ${render.hdriPath}`);
            if (!existsSync(join(dirs.renders, render.file))) throw new Error(`summary: ${scene.id} render file is missing: ${render.file}`);
        }
        rows.push({
            id: scene.id,
            title: scene.title,
            anchor: scene.anchor,
            sceneRootMeters: evidence.sceneRootMeters,
            // Canonical completeness: the assembly leaves (placements + terrain) and the
            // terrain-first identity component are part of the row, so a report can never
            // present a prop-only leaf set as a scene (T57c blocker 1).
            assembly: {
                manifest: evidence.canonical.assemblyManifest,
                leaves: readJson<{ components: Array<{ name: string; asset: string; transform: { translation: Vec3; scale: Vec3 } }> }>(join(dirs.root, evidence.canonical.assemblyManifest)).components.length,
                terrainFirst: readJson<{ components: Array<{ name: string }> }>(join(dirs.root, evidence.canonical.assemblyManifest)).components[0]?.name.endsWith('-terrain') ?? false,
                propLeaves: evidence.placements.length,
                terrainLeaves: 1
            },
            terrain: evidence.terrain,
            budget: evidence.budget,
            components: evidence.components,
            placements: { total: evidence.placements.length, scatter: evidence.placements.filter((placement) => placement.kind === 'scatter').length },
            textures: {
                shippedBytes: evidence.textures.shippedBytes,
                shippedVramBytes: evidence.textures.shippedVramBytes,
                uniqueVramBytes: evidence.textures.uniqueVramBytes,
                maxEdge: evidence.textures.maxEdge,
                images: evidence.textures.images.length,
                duplicatesAcrossComponents: evidence.textures.duplicatesAcrossComponents,
                duplicatesVramBytes: evidence.textures.duplicatesVramBytes,
                duplicates: evidence.textures.duplicates,
                byTier: [512, 1024, 2048].map((tier) => ({
                    tier,
                    images: evidence.textures.images.filter((image) => image.tier === tier).length,
                    vramBytes: evidence.textures.images.filter((image) => image.tier === tier).reduce((total, image) => total + image.vramBytes, 0)
                }))
            },
            metrics: evidence.metrics,
            lighting: {
                mode: evidence.lighting.mode,
                sun: evidence.lighting.sun,
                sunMeasured: evidence.lighting.sunMeasured,
                sunAligned: evidence.lighting.sunAligned,
                sunDisclosure: evidence.lighting.sunDisclosure,
                disclosure: evidence.lighting.disclosure
            },
            ibl: evidence.ibl,
            renders: evidence.renders,
            renderClaim: evidence.renderClaim
        });
    }
    const sceneRows = rows as Array<{
        id: string;
        terrain: EnvironmentEvidence['terrain'];
        budget: EnvironmentEvidence['budget'];
        textures: EnvironmentEvidence['textures'];
        metrics: EnvironmentEvidence['metrics'];
        lighting: EnvironmentEvidence['lighting'];
        renderClaim: EnvironmentEvidence['renderClaim'];
        renders: EnvironmentEvidence['renders'];
    }>;
    const maxSceneVramBytes = Math.max(...sceneRows.map((row) => row.textures.shippedVramBytes));
    // Dynamic blend accounting: the limitation text must quote the measured GLB numbers,
    // not a number typed into the source and left to drift.
    const landscapeSeam = sceneRows.find((row) => row.id === 'landscape-trecime')?.terrain.seam ?? null;
    const landscapeBlendText =
        landscapeSeam === null
            ? 'no landscape seam gate recorded'
            : `limestone below 120 m = ${landscapeSeam.upperFacesBelowBoundary} faces; grass above 120 m = ${landscapeSeam.floorFacesAboveBoundary} faces (${round((landscapeSeam.floorShareAboveBoundary ?? 0) * 100, 1)} % of the grass band) inside the authored blend`;
    // T69 disclosure: slope counts use two definitions and UV seams are quoted per band
    // (non-skirt gates must be zero; skirts have their own allowance).
    const forestRow = sceneRows.find((row) => row.id === 'forest-solduc');
    const forestRock = forestRow?.terrain.bandStats.find((band) => band.material === 'forest-rock' && !band.skirt);
    const forestSlopeText =
        forestRock === undefined
            ? 'forest rock slope counts unavailable'
            : `forest-rock below 20°: ${forestRock.facesBelow20DegSmooth}/${forestRock.triangles} on the gate metric (averaged smooth vertex normals) and ${forestRock.facesBelow20DegGeometric}/${forestRock.triangles} on geometric face normals; the 3 % gate uses the smooth metric to match T56`;
    const uvText = sceneRows
        .map((row) => {
            const skirt = row.terrain.uvSeams.bands
                .filter((band) => band.skirt)
                .map((band) => `${band.material} ${band.violatingFaces}/${band.triangles} (worst ${band.worstRatio}x)`)
                .join(', ');
            return `${row.id}: non-skirt ${row.terrain.uvSeams.nonSkirtViolatingFaces}, skirt ${row.terrain.uvSeams.skirtViolatingFaces}${skirt === '' ? '' : ` [${skirt}]`}`;
        })
        .join('; ');
    const sunText = sceneRows
        .map((row) => `${row.id} ${row.lighting.sunAligned.azimuthDeg}°/${row.lighting.sunAligned.elevationDeg}°`)
        .join(', ');
    const totalEyeLevel = sceneRows.reduce((total, row) => total + row.renderClaim.eyeLevel, 0);
    const totalOrbit = sceneRows.reduce((total, row) => total + row.renderClaim.orbit, 0);
    const summary = {
        schema: 'environment-authoring.summary/v1',
        task: 'T69',
        generated: new Date().toISOString(),
        workspace,
        scenes: rows,
        validation: { ok: validation.ok, gates: validation.scenes.length, failures: validation.failures },
        totals: {
            scenes: rows.length,
            placedTriangles: sceneRows.reduce((total, row) => total + row.budget.placedTriangles, 0),
            uniqueTriangles: sceneRows.reduce((total, row) => total + row.budget.uniqueTriangles, 0),
            terrainTriangles: sceneRows.reduce((total, row) => total + row.budget.terrainTriangles, 0),
            propPlacedTriangles: sceneRows.reduce((total, row) => total + row.budget.propPlacedTriangles, 0),
            propUniqueTriangles: sceneRows.reduce((total, row) => total + row.budget.propUniqueTriangles, 0),
            textureVramBytes: sceneRows.reduce((total, row) => total + row.textures.shippedVramBytes, 0),
            uniqueTextureVramBytes: sceneRows.reduce((total, row) => total + row.textures.uniqueVramBytes, 0),
            duplicateVramBytes: sceneRows.reduce((total, row) => total + row.textures.duplicatesVramBytes, 0),
            maxSceneVramBytes,
            heroTrees: sceneRows.reduce((total, row) => total + row.metrics.heroTrees, 0),
            cardTrees: sceneRows.reduce((total, row) => total + row.metrics.cardTrees, 0),
            canopyInstances: sceneRows.reduce((total, row) => total + row.metrics.canopyInstances, 0),
            renders: sceneRows.reduce((total, row) => total + row.renders.length, 0),
            eyeLevelRenders: totalEyeLevel,
            orbitRenders: totalOrbit
        },
        // T57c blocker 13: a global VRAM/load policy for promoting an environment next to
        // people/vehicles/animals. The environment number is measured; the other tracks own
        // their own budgets, so the policy is a hard envelope + a call for their numbers.
        runtimeVramPolicy: {
            environmentSceneMaxBytes: Math.max(...sceneRows.map((row) => row.budget.maxVramBytes)),
            measuredMaxSceneBytes: maxSceneVramBytes,
            measuredMaxScene: sceneRows.reduce((worst, row) => (row.textures.shippedVramBytes === maxSceneVramBytes ? row.id : worst), ''),
            duplicateBytes: sceneRows.reduce((total, row) => total + row.textures.duplicatesVramBytes, 0),
            loadPolicy:
                'One environment assembly is loaded at a time; each component GLB is a separate URI and is uploaded once. Scatter instances reuse the loaded GLB (no per-instance texture or geometry upload). The duplicate-image gate bounds cross-GLB re-uploads per scene.',
            combinedEnvelope:
                'Proposed promotion envelope: environment scene ≤ 256 MiB texture VRAM (gated here) + loaded characters ≤ 128 MiB + vehicles ≤ 64 MiB + animals ≤ 64 MiB ≤ 512 MiB total. Character/vehicle/animal tracks must state their measured per-scene VRAM before this is enforced; the environment side alone is verified.',
            disclosure:
                'Measured environment scenes stay inside the 256 MiB per-scene ceiling. The combined envelope is a policy proposal, not a verified runtime measurement.'
        },
        renderEvidence: {
            stills: sceneRows.reduce((total, row) => total + row.renders.length, 0),
            eyeLevel: totalEyeLevel,
            orbit: totalOrbit,
            claim: `${totalEyeLevel} eye-level still(s) + ${totalOrbit} orbit still(s) — the near/mid/far views are orbit surveys, not eye level (T57c blocker 5).`,
            previewWater:
                'The shore stills contain a Blender-only preview water plane (marked previewWater/blenderOnly in render.json and promotionUse=excluded-blender-preview in the evidence). It is not shipped geometry and is excluded from promotion evidence (T57c blocker 6).'
        },
        limitations: [
            'Canopy cards replace needle geometry: measured evidence shows collapse removes the needles at 60 k and 200 k, so hero conifers keep their complete scanned woody subset (~110–113 k) and use baked MASK cards for the canopy (150–200 k of real needle geometry is not present in the source).',
            `Terrain UVs are charted planar (T69): one top-down flat chart plus up to eight steep-normal sector charts per band, with vertices split at chart boundaries. The gate measures max UV edge / (max world edge / tiling) and requires zero faces over 10x in every non-skirt band; measured: ${uvText}.`,
            `Lighting ships as the authored sun/SH values plus one global prefiltered Studio Small 08 IBL pair (public/assets/ibl/, analytic gradient fallback); the scene-specific CC0 HDRIs remain evidence-render references only and are not redistributed. The evidence stills are lit by the CC0 HDRI recorded in render.json. The runtime sun stays inside the 5° gate; full authored-minus-measured azimuth/elevation errors: ${sunText}.`,
            'Terrain has no ambient-occlusion texture (the Blender exporter path does not emit ARM red); roughness/metallic come from ARM green/blue.',
            'DEM posts are ~5 m (zoom 15); detail below that is procedural and disclosed per scene.',
            'Texture dedup is per GLB: glTF embeds images and the runtime loads one URI per component, so an image shared by two components is two uploads. Duplicate uploads are counted AND gated per scene. Forest reduced 4 → 3 (22.37 → 12.00 MiB) by moving the sapling to a 512 tier; the residue is the fir/pine hero scans carrying identical trunk_a diffuse/normal bytes (2 × 5.33 MiB) plus the sapling/pine-card 512 bark ARM (1.33 MiB). Downscaling the hero bark would trade close-up detail for VRAM, so the remainder is declared.',
            `The landscape massif is a 5 m DEM flank: its 44–48° faces read as a smooth ridge, not a vertical Dolomite wall. The grass/limestone boundary is an upward-only 6 m fringe + 6 m coherent dither, measured by seamGate (≥ 1.6 material changes per crossing XZ transect and a ≥ 5 m boundary height span); ${landscapeBlendText}.`,
            `The forest rock band is slope-assigned (>26°, grey marble_cliff_01) with no elevation seam; rock therefore appears on steep cut banks, not as a continuous upper band. ${forestSlopeText}.`,
            'The shore beach is a 5 m DEM flat with an authored waterline; the cliff scan is not shipped (one-sided Y-up scan) and the DEM limestone band stands in for it. The shore rock band gates apply to the NON-SKIRT band only; the border skirt is measured separately in terrain.skirtStats and its own UV gate.',
            'Visual inspection is quantitative only in this run: terrain band/seam/UV statistics, GLB geometry gates and render metadata are verified, but the PNG stills were not eye-reviewed (no media viewer used). The renders are re-emitted for the affected scenes.',
            'No LOD chains, colliders, water surface or runtime integration; nothing promoted to public/ or the catalog.'
        ]
    };
    const summaryPath = join(ensureDir(join(workspace, 'reports')), 'environment-summary.json');
    writeJson(summaryPath, summary);
    // Task-named aliases so the deliverable path is discoverable; t57c remains for
    // readers/tools that still consume the previous task name.
    writeJson(join(workspace, 'reports', 't69-summary.json'), summary);
    writeJson(join(workspace, 'reports', 't57c-summary.json'), summary);
    log('summary', {
        path: displayPath(summaryPath),
        scenes: rows.length,
        placedTriangles: summary.totals.placedTriangles,
        terrainTriangles: summary.totals.terrainTriangles,
        vram: mb(summary.totals.textureVramBytes),
        maxScene: mb(summary.totals.maxSceneVramBytes),
        renders: `${summary.totals.eyeLevelRenders} eye-level + ${summary.totals.orbitRenders} orbit`,
        failures: validation.failures.length
    });
}

async function main(): Promise<void> {
    const args = parseArgs(process.argv.slice(2));
    const workspace = assertWritable(argValue(args, 'workspace', 'Temp/t57c') as string);
    const cache = assertWritable(argValue(args, 'cache', join(workspace, 'cache')) as string);
    const log = createLog('t57c');
    const sceneIds = argValues(args, 'scene');
    const selected = sceneIds.length === 0 ? allScenes : sceneIds.map((id) => sceneById(id));
    const only = sceneIds.length === 0 ? [] : sceneIds;
    // `--bundle` is a standalone write mode: it consumes the FINAL validated outputs
    // (default `Temp/t57c`), never the recipe, so it must not require Blender or any
    // stage flags. Everything it writes is forced under Temp by the bundle module.
    if (args.flags.has('bundle')) {
        const sourceWorkspace = assertWritable(argValue(args, 'source-workspace', 'Temp/t57c') as string);
        const bundleDirectory = argValue(args, 'bundle-dir', join(workspace, 'bundle')) as string;
        const summary = writePromotionBundle({ workspace, sourceWorkspace, bundleDirectory }, log);
        log('bundle', { root: summary.root, plan: summary.plan, files: summary.files, bytes: summary.bytes, assets: summary.assets, assemblies: summary.assemblies, glbs: summary.glbs });
        for (const metrics of summary.scenes) {
            log(`  ${metrics.scene}`, {
                assembly: metrics.assemblyId,
                leaves: metrics.leaves,
                groups: metrics.groups,
                glbs: metrics.glbFiles,
                glbBytes: metrics.glbBytes,
                triangles: metrics.triangles.total,
                terrainTriangles: metrics.triangles.terrain,
                shippedVram: mb(metrics.textures.shippedVramBytes),
                uniqueVram: mb(metrics.textures.uniqueVramBytes),
                duplicates: `${metrics.textures.duplicatesAcrossComponents} / ${mb(metrics.textures.duplicatesVramBytes)}`
            });
        }
        return;
    }
    const requested = args.flags.has('all') ? STAGES : STAGES.filter((stage) => args.flags.has(stage));
    if (requested.length === 0) {
        process.stdout.write(`usage: yarn vite-node packages/typecrate/cinematic/tools/environment-authoring/build.ts --all --workspace Temp/t57c\n       yarn vite-node packages/typecrate/cinematic/tools/environment-authoring/build.ts --bundle --workspace Temp/t67 [--source-workspace Temp/t57c] [--bundle-dir <Temp path>]\nstages: ${STAGES.map((stage) => `--${stage}`).join(' ')}\n`);
        return;
    }
    ensureDir(workspace);
    const blender = resolveBlender(argValue(args, 'blender'), workspace);
    const info = blenderInfo(blender);
    log('workspace', { path: workspace, scenes: selected.map((scene) => scene.id), stages: requested, blender: info.version });
    writeJson(join(ensureDir(join(workspace, 'reports')), 'run.json'), {
        schema: 'environment-authoring.run/v1',
        workspace,
        cache,
        scenes: selected.map((scene) => scene.id),
        stages: requested,
        blender: info,
        started: new Date().toISOString()
    });
    for (const stage of requested) {
        const started = Date.now();
        switch (stage) {
            case 'fetch':
                await stageFetch(workspace, cache, selected, log);
                break;
            case 'probe-sources':
                await stageProbeSources(workspace, blender, selected, log);
                break;
            case 'terrain':
                await stageTerrain(workspace, selected, log);
                break;
            case 'components':
                await stageComponents(workspace, blender, selected, log, only, argValues(args, 'component'));
                break;
            case 'mesh-terrain':
                await stageMeshTerrain(workspace, blender, selected, log, only);
                break;
            case 'ibl':
                await stageIbl(workspace, selected, log, only);
                break;
            case 'assets':
                await stageAssets(workspace, selected, log, only);
                break;
            case 'validate':
                await stageValidate(workspace, selected, log, only);
                break;
            case 'rust':
                await stageRust(workspace, selected, log, only);
                break;
            case 'render':
                await stageRender(workspace, blender, selected, log, only);
                break;
            case 'lock':
                await stageLock(workspace, log);
                break;
            case 'summary':
                await stageSummary(workspace, selected, log, only);
                break;
        }
        log(`stage ${stage} done`, { seconds: round((Date.now() - started) / 1000, 1) });
    }
}

main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
    process.exitCode = 1;
});
