/**
 * Source acquisition stage: Poly Haven models/texture sets/HDRIs → `Temp/t38/sources`.
 *
 * The fetch is driven by the scene recipes, so only what a scene references is
 * downloaded (a full Poly Haven collection is many GB of 8k scans). Every file is
 * verified against the publisher's md5 + size, then pinned into the lock file
 * `recipe/environment.download.lock.json` with its SHA-256.
 *
 * No login, no API key: Poly Haven's public API + `dl.polyhaven.org` direct
 * downloads are used exclusively (the brief restricts this task to no-login
 * sources).
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { planHdri, planModel, planTexture, POLYHAVEN_CREDIT, POLYHAVEN_LICENSE } from './polyhaven';
import { textureTierFor } from './scene';
import type { SceneRecipe } from './scene';
import { assert, download, ensureDir, mapPool, readJson, sha256File, writeJson } from './util';

export type LockedFile = {
    asset: string;
    kind: 'model' | 'texture' | 'hdri';
    resolution: string;
    role: string;
    filename: string;
    url: string;
    bytes: number;
    md5: string;
    sha256: string;
};

export type SourceManifest = {
    schema: 'typecrate.environment-authoring.sources/v1';
    workspace: string;
    licence: string;
    credit: string;
    models: Array<{ id: string; resolution: string; directory: string; gltf: string; bytes: number; files: number; polycount: number | null; dimensionsMeters: [number, number, number] | null; authors: string[] }>;
    textures: Array<{ id: string; resolution: string; files: Array<{ map: string; path: string; bytes: number }> }>;
    hdris: Array<{ id: string; resolution: string; path: string; bytes: number }>;
    files: LockedFile[];
    totalBytes: number;
};

export type FetchResult = { manifest: SourceManifest; modelDirs: Map<string, { gltf: string; directory: string }> };

/**
 * Fetch every source a scene set references. Returns the on-disk `.gltf` path per
 * Poly Haven model id so the Blender stage needs no path guessing.
 */
export async function fetchSources(workspace: string, scenes: SceneRecipe[], cacheRoot: string, resolution: { model: '1k' | '2k' } = { model: '1k' }): Promise<FetchResult> {
    const modelIds = new Map<string, string>();
    const textureIds = new Map<string, { resolution: string; maps: string[] }>();
    const hdriIds = new Map<string, string>();
    for (const scene of scenes) {
        for (const tier of scene.assets) {
            // Two tiers can share one Poly Haven model (hero + background card tree);
            // the highest requested source resolution wins so the decimator always has
            // detail to throw away. Only a 2K texture tier needs the 2K download: the
            // 512/1024 tiers are produced by downscaling the 1K set inside Blender.
            const wanted: '1k' | '2k' = textureTierFor(tier) === 2048 ? '2k' : resolution.model;
            const previous = modelIds.get(tier.polyhavenId);
            if (previous === undefined || wanted === '2k') modelIds.set(tier.polyhavenId, wanted);
        }
        for (const material of scene.terrain.materials) {
            const previous = textureIds.get(material.polyhavenId);
            const merged = new Set([...(previous?.maps ?? []), ...material.maps]);
            textureIds.set(material.polyhavenId, { resolution: material.resolution, maps: [...merged].sort() });
        }
        hdriIds.set(scene.ibl.hdriId, scene.ibl.resolution);
    }

    const files: LockedFile[] = [];
    let totalBytes = 0;

    // Bounded concurrency: one connection is throttled to ~1 MB/s by the CDN, so
    // four asset archives in flight cuts a full fetch from ~an hour to ~15 minutes.
    // Results are collected per item and concatenated in sorted id order, so the
    // lock file stays deterministic regardless of completion order.
    const modelEntries = [...modelIds.entries()].sort(([left], [right]) => left.localeCompare(right));
    const modelResults = await mapPool(modelEntries, 4, async ([id, sourceResolution]) => {
        const plan = await planModel(cacheRoot, id, sourceResolution);
        const directory = ensureDir(join(workspace, 'sources', 'model', id));
        let gltfPath = '';
        const locked: LockedFile[] = [];
        for (const file of plan.files) {
            const destination = join(directory, file.relative);
            const result = await download(file.url, destination, { bytes: file.size, md5: file.md5 });
            locked.push({ asset: id, kind: 'model', resolution: sourceResolution, role: file.role, filename: file.relative, url: file.url, bytes: result.bytes, md5: result.md5, sha256: result.sha256 });
            if (file.role === 'model') gltfPath = destination;
        }
        return {
            locked,
            model: {
                id,
                resolution: sourceResolution,
                directory,
                gltf: gltfPath,
                bytes: plan.bytes,
                files: plan.files.length,
                polycount: plan.info.polycount ?? null,
                dimensionsMeters: plan.info.dimensions as [number, number, number] | null,
                authors: Object.keys(plan.info.authors ?? {})
            } satisfies SourceManifest['models'][number]
        };
    });
    const models: SourceManifest['models'] = [];
    const modelDirs = new Map<string, { gltf: string; directory: string }>();
    for (const entry of modelResults) {
        files.push(...entry.locked);
        totalBytes += entry.locked.reduce((total, file) => total + file.bytes, 0);
        models.push(entry.model);
        modelDirs.set(entry.model.id, { gltf: entry.model.gltf, directory: entry.model.directory });
    }

    const textureEntries = [...textureIds.entries()].sort(([left], [right]) => left.localeCompare(right));
    const textureResults = await mapPool(textureEntries, 3, async ([id, request]) => {
        const plan = await planTexture(cacheRoot, id, request.resolution, request.maps);
        const directory = ensureDir(join(workspace, 'sources', 'texture', id));
        const locked: LockedFile[] = [];
        const entries: SourceManifest['textures'][number]['files'] = [];
        for (const file of plan.files) {
            const destination = join(directory, file.relative);
            const result = await download(file.url, destination, { bytes: file.size, md5: file.md5 });
            locked.push({ asset: id, kind: 'texture', resolution: request.resolution, role: file.role, filename: file.relative, url: file.url, bytes: result.bytes, md5: result.md5, sha256: result.sha256 });
            entries.push({ map: file.role.replace('map:', ''), path: destination, bytes: result.bytes });
        }
        return { locked, texture: { id, resolution: request.resolution, files: entries } satisfies SourceManifest['textures'][number] };
    });
    const textures: SourceManifest['textures'] = [];
    for (const entry of textureResults) {
        files.push(...entry.locked);
        totalBytes += entry.locked.reduce((total, file) => total + file.bytes, 0);
        textures.push(entry.texture);
    }

    const hdriEntries = [...hdriIds.entries()].sort(([left], [right]) => left.localeCompare(right));
    const hdriResults = await mapPool(hdriEntries, 2, async ([id, hdriResolution]) => {
        const plan = await planHdri(cacheRoot, id, hdriResolution);
        const destination = join(ensureDir(join(workspace, 'sources', 'hdri')), plan.files[0].relative);
        const result = await download(plan.files[0].url, destination, { bytes: plan.files[0].size, md5: plan.files[0].md5 });
        return {
            locked: { asset: id, kind: 'hdri' as const, resolution: hdriResolution, role: 'hdri', filename: plan.files[0].relative, url: plan.files[0].url, bytes: result.bytes, md5: result.md5, sha256: result.sha256 },
            hdri: { id, resolution: hdriResolution, path: destination, bytes: result.bytes }
        };
    });
    const hdris: SourceManifest['hdris'] = [];
    for (const entry of hdriResults) {
        files.push(entry.locked);
        totalBytes += entry.locked.bytes;
        hdris.push(entry.hdri);
    }

    const manifest: SourceManifest = {
        schema: 'typecrate.environment-authoring.sources/v1',
        workspace,
        licence: POLYHAVEN_LICENSE,
        credit: POLYHAVEN_CREDIT,
        models,
        textures,
        hdris,
        files,
        totalBytes
    };
    assert(manifest.files.every((file) => file.sha256.length === 64), 'fetch: a source file has no sha256');
    return { manifest, modelDirs };
}

/**
 * The recipe snapshot stored per scene in the pinned lock (T57c).
 *
 * Why this exists: `--validate` used to check only the download-critical fields
 * (components, texture tiers, HDRI, a partial budget). Terrain bands, the water cut
 * and the evidence camera were baked into manifests/evidence but were not pinned, so
 * a recipe edit could ride on a stale lock (T56 blocker 12). Both `writeLock` and
 * `--validate` build the snapshot through THIS function, so a deep JSON comparison is
 * a complete staleness check. `role` strings keep the runtime-input vs evidence-only
 * distinction explicit.
 */
export type SceneLockSnapshot = {
    id: string;
    models: Array<{ component: string; polyhavenId: string; role: string; targetTriangles: number; textureTier: number; canopy: string | null }>;
    terrainTextures: Array<{ polyhavenId: string; resolution: string; maps: string[] }>;
    terrain: {
        role: 'runtime-input: baked into the terrain GLB';
        heightmap: { sizeMeters: [number, number]; resolution: number; zoom: number; datumMeters: number; detail: { amplitudeMeters: number; octaves: number; seed: number } };
        bands: Array<{ material: string; polyhavenId: string; resolution: string; maps: string[]; tilingMeters: number; elevationBand: [number, number]; assignment: 'elevation' | 'slope' }>;
        bandBoundary: { fringeMeters: number; blendMeters: number; jitterMeters: number; steepRockAboveDeg: number; slopeOverrideMinHeightMeters: number | null };
        water: { level: number | null; surface: number | null; plane: SceneRecipe['terrain']['waterPlane'] | null };
        projection: 'slope-planar-per-vertex';
        bandGates: NonNullable<SceneRecipe['terrain']['bandGates']>;
        seamGate: SceneRecipe['terrain']['seamGate'] | null;
        skirtMeters: number;
        macroVariationMeters: number;
    };
    hdri: { id: string; resolution: string; sunAzimuthDeg: number; sunElevationDeg: number };
    /** Evidence-only: the stills are not runtime inputs, but they must be reproducible. */
    camera: SceneRecipe['camera'] & { role: 'evidence-only: render framing, not a runtime input' };
    renderPolicy: { views: string[]; eyeLevelViews: number; orbitViews: number; note: string };
    budget: { targetTriangles: number; maxTriangles: number; maxVramBytes: number; maxTextureEdge: number; maxDuplicateImages: number; maxDuplicateVramBytes: number };
};

export function sceneLockSnapshot(scene: SceneRecipe): SceneLockSnapshot {
    return {
        id: scene.id,
        models: scene.assets.map((tier) => ({ component: tier.component, polyhavenId: tier.polyhavenId, role: tier.role, targetTriangles: tier.targetTriangles, textureTier: textureTierFor(tier), canopy: tier.canopy?.mode ?? null })),
        terrainTextures: scene.terrain.materials.map((material) => ({ polyhavenId: material.polyhavenId, resolution: material.resolution, maps: material.maps })),
        terrain: {
            role: 'runtime-input: baked into the terrain GLB',
            heightmap: {
                sizeMeters: scene.terrain.heightmap.sizeMeters,
                resolution: scene.terrain.heightmap.resolution,
                zoom: scene.terrain.heightmap.zoom,
                datumMeters: scene.terrain.heightmap.datumMeters,
                detail: scene.terrain.heightmap.detail
            },
            bands: scene.terrain.materials.map((material) => ({
                material: material.material,
                polyhavenId: material.polyhavenId,
                resolution: material.resolution,
                maps: material.maps,
                tilingMeters: material.tilingMeters,
                elevationBand: material.elevationBand,
                assignment: material.assignment ?? 'elevation'
            })),
            bandBoundary: {
                fringeMeters: scene.terrain.bandFringeMeters ?? 0,
                blendMeters: scene.terrain.bandBlendMeters ?? 0,
                jitterMeters: scene.terrain.bandJitterMeters ?? 0,
                steepRockAboveDeg: scene.terrain.steepRockAboveDeg ?? 38,
                slopeOverrideMinHeightMeters: scene.terrain.slopeOverrideMinHeightMeters ?? null
            },
            water: {
                level: scene.terrain.waterLevel ?? null,
                surface: scene.terrain.waterSurface ?? null,
                plane: scene.terrain.waterPlane ?? null
            },
            projection: 'slope-planar-per-vertex',
            bandGates: scene.terrain.bandGates ?? [],
            seamGate: scene.terrain.seamGate ?? null,
            skirtMeters: scene.terrain.skirtMeters ?? 0,
            macroVariationMeters: scene.terrain.macroVariationMeters ?? 0
        },
        hdri: { id: scene.ibl.hdriId, resolution: scene.ibl.resolution, sunAzimuthDeg: scene.ibl.sunAzimuthDeg, sunElevationDeg: scene.ibl.sunElevationDeg },
        camera: { ...scene.camera, role: 'evidence-only: render framing, not a runtime input' },
        renderPolicy: {
            views: ['eye-level', 'near', 'mid', 'far'],
            eyeLevelViews: 1,
            orbitViews: 3,
            note: 'One eye-level still at 1.7 m plus three orbit surveys (near/mid/far). The orbit views are NOT eye level; the evidence renderClaim states their ground-relative heights.'
        },
        budget: {
            targetTriangles: scene.budget.targetTriangles,
            maxTriangles: scene.budget.maxTriangles,
            maxVramBytes: scene.budget.maxVramBytes,
            maxTextureEdge: scene.budget.maxTextureEdge,
            maxDuplicateImages: scene.budget.maxDuplicateImages,
            maxDuplicateVramBytes: scene.budget.maxDuplicateVramBytes
        }
    };
}

/**
 * Write the pinned download lock. It is the only download authority for a
 * rebuild: assets, resolutions and hashes are pinned per scene so the pipeline
 * cannot silently drift when Poly Haven republishes a file. T57c: the per-scene
 * recipe snapshot now also pins terrain bands, water, camera and render policy.
 */
export function writeLock(toolRoot: string, scenes: SceneRecipe[], manifest: SourceManifest): { path: string; files: number; bytes: number } {
    const path = join(toolRoot, 'recipe', 'environment.download.lock.json');
    writeJson(path, {
        schema: 'typecrate.environment-authoring.downloads/v1',
        lockId: 't57c-environment-shore-forest-landscape',
        approvedHosts: ['api.polyhaven.com', 'dl.polyhaven.org', 's3.amazonaws.com', 'download.blender.org'],
        notes: [
            'Only no-login, public sources appear here: Poly Haven CC0 assets, the AWS Open Data terrain-tiles bucket (CC-BY-4.0 attribution), and Blender (GPL tooling, never redistributed).',
            'Every file is size- and MD5-verified against the publisher manifest at download time, then pinned by SHA-256 here.',
            'Blender (GPL tooling) is not fetched by this pipeline: the run reuses the pinned 4.5.17 LTS build already extracted by the sibling character-authoring cache (packages/typecrate/cinematic/Temp/t34/cache) and records its path, version and binary SHA-256 in <workspace>/reports/run.json.',
            'Scenes: ' + scenes.map((scene) => scene.id).join(', ') + '.',
            'Poly Haven models are delivered as .gltf + textures/ sidecars; the lock keeps the relative layout so an unzip/verify is byte-reproducible.',
            'Terrain DEM tiles ARE pinned: every fetched tile URL and SHA-256 is written into out/<scene>/terrain/heightmap.json, and the tile hashes are duplicated into reports/dem-tiles.lock.json so a rebuild can verify the exact bytes the terrain was built from.',
            'The scenes[] block is a COMPLETE recipe snapshot built by `sceneLockSnapshot` (components, tiers, terrain bands/fringe/water, HDRI + sun, camera, render policy, budget incl. duplicate-image caps). `--lock` or `--fetch` rewrites it; `--validate` fails when it no longer matches the recipes, so a changed budget/band/camera cannot ride on a stale download lock.',
            'Role labels: terrain is a runtime input (baked into the GLB); the camera block is evidence-only render framing, not a runtime input.'
        ],
        scenes: scenes.map(sceneLockSnapshot),
        artifacts: manifest.files.map((file) => ({
            asset: file.asset,
            kind: file.kind,
            resolution: file.resolution,
            role: file.role,
            filename: file.filename,
            url: file.url,
            bytes: file.bytes,
            md5: file.md5,
            sha256: file.sha256,
            licence: POLYHAVEN_LICENSE,
            credit: POLYHAVEN_CREDIT
        }))
    });
    return { path, files: manifest.files.length, bytes: manifest.totalBytes };
}

/** Re-hash every locked file that still exists in the workspace (offline check). */
export function verifyLock(workspace: string, manifestPath: string): { checked: number; failed: Array<{ asset: string; filename: string; expected: string; actual: string | null }> } {
    const manifest = readJson<{ artifacts: Array<{ asset: string; kind: 'model' | 'texture' | 'hdri'; filename: string; sha256: string }> }>(manifestPath);
    const failed: Array<{ asset: string; filename: string; expected: string; actual: string | null }> = [];
    let checked = 0;
    for (const artifact of manifest.artifacts) {
        // Path layout mirrors `fetchSources`: model/texture files keep the asset
        // subdirectory, HDRI files sit flat under sources/hdri.
        const path =
            artifact.kind === 'hdri'
                ? join(workspace, 'sources', 'hdri', artifact.filename)
                : join(workspace, 'sources', artifact.kind, artifact.asset, artifact.filename);
        const actual = existsSync(path) ? sha256File(path) : null;
        checked += 1;
        if (actual !== artifact.sha256) failed.push({ asset: artifact.asset, filename: artifact.filename, expected: artifact.sha256, actual });
    }
    return { checked, failed };
}
