/**
 * Canonical runtime manifests + evidence sidecar for environment scenes (T45/T52/T57c).
 *
 * The T38 documents were an invented schema and would be rejected by
 * `parse_assembly_json` (`deny_unknown_fields`, different field names). This module
 * emits the *real* formats, mirroring `tools/animal-authoring/lib/assembly.ts`'s
 * separation:
 *
 *   cinematic.asset/v1       crates/core/src/asset.rs    — one imported GLB
 *   cinematic.assembly/v1    crates/core/src/assembly.rs — component tree of assets
 *   environment-evidence/v1  (this file)                 — not a runtime schema:
 *                            placements, budgets, textures, provenance, lighting
 *
 * WHY an assembly per scene: the runtime resolves a definition into one leaf per
 * component, so the terrain + 111/188/145 prop instances become 112/189/146 real
 * leaves the renderer instantiates from the already-loaded source GLBs (no
 * duplicated geometry). The terrain is an identity component, so the assembly AABB
 * contains the ground the props stand on (T56 blocker 1). The component cap is 256
 * and the resolved-leaf cap 512, which is why scatter is expanded into components
 * here instead of a private "placements" array.
 *
 * URI policy: `source.uri` is document-base-relative, lowercase `.glb`, no leading
 * `/`, no `..`. We emit the path the file WOULD be served from after promotion
 * (`assets/environment/<scene>/<name>.glb`) and record `promotion.promoted: false`
 * in the evidence — nothing is copied into `public/`.
 */

import type { GlbReport } from './glb';
import type { SceneRecipe, TerrainSeamGate, Vec3 } from './scene';
import { assert, round, writeJson } from './util';

export type AssetTransform = { translation: Vec3; rotation_deg: Vec3; scale: Vec3 };
export type AssetRootDocument = { transform: AssetTransform; controllable: boolean };

/** `cinematic.asset/v1` — exactly the fields accepted by `AssetFile`. */
export type AssetManifest = {
    schema: 'cinematic.asset/v1';
    id: string;
    name: string;
    group: string;
    description: string;
    source: { uri: string; scene: number };
    bounds: { min: Vec3; max: Vec3 };
    root: AssetRootDocument;
    provenance: { license: string; author: string; url: string; attribution: string };
};

/** `cinematic.assembly/v1` — exactly the fields accepted by `AssemblyFile`. */
export type AssemblyManifest = {
    schema: 'cinematic.assembly/v1';
    id: string;
    name: string;
    group: string;
    description: string;
    root: AssetRootDocument;
    components: Array<{ name: string; asset: string; transform: AssetTransform }>;
};

export type TextureEvidence = {
    name: string;
    sha256: string;
    width: number;
    height: number;
    bytes: number;
    /** RGBA8 + full mip chain: what a WebGL2 upload costs. */
    vramBytes: number;
    tier: 512 | 1024 | 2048;
    /** Components that embed this image (identical bytes ⇒ one GPU upload per GLB). */
    components: string[];
};

/** Non-runtime evidence bundle kept beside the manifests. */
export type EnvironmentEvidence = {
    schema: 'environment-evidence/v1';
    id: string;
    title: string;
    sceneRootMeters: Vec3;
    anchor: SceneRecipe['anchor'];
    /**
     * Runtime camera placement for the scene. `eyeLevelMeters` is an eye-level standing
     * position solved against the heightmap; `lookAtMeters` is the ACTUAL aim of the
     * eye-level evidence render (the authored pitch line solved in `--render`), not a
     * ground point under the target — T56 blocker 10 caught the old mismatch
     * (shore: 10.04 m claimed vs 0.51 m rendered).
     */
    camera: {
        eyeHeightMeters: number;
        eyeLevelMeters: Vec3;
        lookAtMeters: Vec3;
        /** Height of the authored aim target above the scene frame (metres). */
        targetGroundMeters: number;
        note: string;
    } | null;
    promotion: { targetDir: string; promoted: false; catalog: false };
    canonical: { assetManifests: string[]; assemblyManifest: string };
    terrain: {
        sizeMeters: [number, number];
        resolution: number;
        componentTriangles: number;
        /** Terrain triangles per material band (the shipped GLB, skirt included). */
        bandTriangles: Array<{ material: string; triangles: number; skirt: boolean }>;
        datumMeters: number;
        sceneRangeMeters: [number, number];
        absoluteDemRangeMeters: [number, number];
        heightmapSource: string;
        heightmapLicence: string;
        heightmapTiles: Array<{ z: number; x: number; y: number; url: string; sha256: string }>;
        proceduralDetailMeters: { amplitudeMeters: number; octaves: number; seed: number };
        waterLevelMeters: number | null;
        waterSurfaceMeters: number | null;
        materials: Array<{ material: string; textureSet: string; tilingMeters: number; elevationBand: [number, number]; assignment: 'elevation' | 'slope' }>;
        projection: string;
        macroVariation: string;
        /** Boundary model: upward-only fringe + quad-scale dither (T57c). */
        bandBoundary: { mode: 'upward-fringe' | 'slope'; fringeMeters: number; blendMeters: number; slopeOverrideMinHeightMeters: number | null; steepRockAboveDeg: number };
        /** Per-band geometry measured from the shipped GLB (`lib/terrain.ts`). */
        bandStats: Array<{
            material: string;
            skirt: boolean;
            triangles: number;
            minHeightMeters: number;
            maxHeightMeters: number;
            p50HeightMeters: number;
            p10SlopeDeg: number;
            p50SlopeDeg: number;
            p90SlopeDeg: number;
            p10GeomSlopeDeg: number;
            p50GeomSlopeDeg: number;
            p90GeomSlopeDeg: number;
            flatBelow10Deg: number;
            steepAbove45Deg: number;
            facesBelow20DegSmooth: number;
            facesBelow20DegGeometric: number;
            uv: {
                metric: string;
                tilingMeters: number;
                triangles: number;
                violatingFaces: number;
                violatingShare: number;
                over50Faces: number;
                worstRatio: number;
                maxUvEdge: number;
                maxWorldEdge: number;
            };
        }>;
        /** T69 UV seam gate (non-skirt must be 0; skirt has its own allowance). */
        uvSeams: {
            metric: string;
            ratioThreshold: number;
            nonSkirtViolatingFaces: number;
            skirtViolatingFaces: number;
            skirtMaxViolatingFaces: number;
            bands: Array<{ material: string; skirt: boolean; tilingMeters: number; triangles: number; violatingFaces: number; violatingShare: number; over50Faces: number; worstRatio: number; maxUvEdge: number; maxWorldEdge: number }>;
        };
        /** Slope metric definition disclosed with both smooth and geometric counts. */
        slopeMetric: string;
        /** Border-skirt geometry, quantified separately from the non-skirt band gates. */
        skirtStats: Array<{ material: string; triangles: number; minHeightMeters: number; maxHeightMeters: number; p10SlopeDeg: number; p50SlopeDeg: number; p90SlopeDeg: number; uv: { violatingFaces: number; worstRatio: number } }>;
        gates: { ok: boolean; failures: string[] };
        seam: (TerrainSeamMetrics & { gate: TerrainSeamGate | null; ok: boolean; failures: string[] }) | null;
    };
    budget: {
        /** Whole scene, including one terrain instance. */
        placedTriangles: number;
        uniqueTriangles: number;
        /** Of the placed total: terrain component and placed props. */
        terrainTriangles: number;
        propPlacedTriangles: number;
        propUniqueTriangles: number;
        targetTriangles: number;
        maxTriangles: number;
        maxVramBytes: number;
        maxTextureEdge: number;
        componentFiles: number;
        bytes: number;
        maxDuplicateImages: number;
        maxDuplicateVramBytes: number;
    };
    components: Array<{
        id: string;
        kind: 'terrain' | 'hero' | 'prop' | 'vegetation';
        assetId: string;
        file: string;
        sha256: string;
        triangles: number;
        vertices: number;
        sizeMeters: Vec3;
        materialSlots: string[];
        alphaModes: Record<string, number>;
        /**
         * Card-canopy accounting (P0-2). `coverage` is canopyHeight / treeHeight from the
         * conifer build report; `--validate` requires a real canopy (≥ 0.55) and a real
         * needle source, so a tree that lost its foliage to the decimator cannot pass.
         */
        canopy?: {
            mode: 'cards' | 'geometry';
            cards: number;
            atlasEdge: number;
            canopyTriangles: number;
            canopyHeightMeters: number;
            treeHeightMeters: number;
            coverage: number;
            needleSourceTriangles: number;
        };
    }>;
    placements: Array<{
        component: string;
        assemblyComponent: string;
        kind: 'unique' | 'scatter';
        instance: number | null;
        position: Vec3;
        rotationYDeg: number;
        scale: number;
        /** Terrain height under the placement, always in the scene frame (pier: ~0.1 m, not absoluteY -3). */
        groundY: number;
        slopeDeg: number | null;
        note: string | null;
    }>;
    textures: {
        images: TextureEvidence[];
        shippedBytes: number;
        shippedVramBytes: number;
        uniqueVramBytes: number;
        maxEdge: number;
        duplicatesAcrossComponents: number;
        /** VRAM those duplicate uploads cost (gated by budget.maxDuplicateVramBytes). */
        duplicatesVramBytes: number;
        /** One row per duplicated image payload, with the components carrying it. */
        duplicates: Array<{ sha256: string; name: string; width: number; height: number; components: string[] }>;
        /**
         * Why duplicates are counted rather than removed: every GLB embeds its own
         * images (glTF has no shared-texture reference without external `.bin` sidecars,
         * which the runtime's single-URI asset model does not load), so two components
         * carrying the same bytes are two GPU uploads. The gate uses the shipped total.
         */
        dedupPolicy: string;
    };
    lighting: {
        mode: 'analytic';
        disclosure: string;
        sun: { azimuthDeg: number; elevationDeg: number };
        /** Sun implied by the HDRI's brightest texels (photometry, not authored). */
        sunMeasured: { azimuthDeg: number; elevationDeg: number };
        /** Authored minus measured: the runtime analytic sun must follow the HDRI. */
        sunAligned: { azimuthDeg: number; elevationDeg: number; toleranceDeg: number };
        sunDisclosure: string;
        hdriReferenceForEvidenceRenders: { id: string; licence: string; url: string; note: string } | null;
        shIrradiance: { r: number[]; g: number[]; b: number[] } | null;
    };
    ibl: { status: 'deferred'; reason: string; followUpCommands: string[] };
    provenance: {
        assets: Array<{ id: string; licence: string; url: string; modifications: string; sourceTriangles: number | null }>;
        textures: Array<{ id: string; licence: string; url: string; maps: string[] }>;
        hdris: Array<{ id: string; licence: string; url: string; modifications: string }>;
        heightmap: { source: string; licence: string; url: string; modifications: string };
        tools: Array<{ name: string; version: string; licence: string }>;
    };
    renders: Array<{
        file: string;
        label: string;
        /** `eye-level` is the only human-height still; near/mid/far are orbit views. */
        kind: 'eye-level' | 'orbit';
        eyeMeters: number;
        /** Distance from the camera to the render target (metres). */
        distanceMeters: number;
        targetMeters: Vec3;
        /**
         * True when the still contains a Blender-only preview plane that is NOT shipped
         * geometry (shore water). Such stills are marked `promotionUse: 'excluded'`.
         */
        previewWater: boolean;
        promotionUse: 'excluded-blender-preview' | 'evidence';
        hdriPath: string;
        /** SHA-256 of the still on disk (T69: the attribution claim is checkable). */
        sha256: string;
        /** Byte count of the still on disk. */
        bytes: number;
    }>;
    metrics: {
        componentCount: number;
        terrainComponents: number;
        propComponents: number;
        placements: number;
        heroTrees: number;
        /** Background card trees only (T56 blocker 8: 32, not the 36 that includes 4 heroes). */
        cardTrees: number;
        /** Every baked-canopy instance, heroes included (32 + 4 = 36 in the forest). */
        canopyInstances: number;
        terrainTriangles: number;
        propPlacedTriangles: number;
    };
    /** Machine-readable claim used by the report + `--validate` claim-accuracy gate. */
    renderClaim: {
        stills: number;
        eyeLevel: number;
        orbit: number;
        orbitEyeMetersRange: [number, number] | null;
        text: string;
    };
};

/** Seam metrics measured on 4 m XZ columns from the terrain GLB (T57c). */
export type TerrainSeamMetrics = {
    materials: [string, string];
    boundaryMeters: number;
    transitionMeters: number;
    zoneCells: number;
    mixedCells: number;
    mixedCellShare: number;
    seamTransects: number;
    seamChanges: number;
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

// --- Canonical emitters -------------------------------------------------------

const GROUP = 'cinematic.environment';

/** Local AABB of an exported component GLB, expanded so no axis is degenerate. */
function declaredBounds(report: GlbReport): { min: Vec3; max: Vec3 } {
    const min: Vec3 = [0, 0, 0];
    const max: Vec3 = [0, 0, 0];
    for (let axis = 0; axis < 3; axis += 1) {
        const low = report.worldBounds.min[axis];
        const high = report.worldBounds.max[axis];
        // Core rejects zero-thickness axes (pivot/radius degenerate). A flat canopy card
        // or a single-sided plane would fail, so the AABB is padded by 1 mm on any axis
        // whose extent rounds to zero. This is a declared-bounds convention, not a mesh
        // edit: the GLB keeps its exact geometry.
        const padded = high - low < 1e-3 ? 1e-3 : 0;
        min[axis] = round(low - padded, 4);
        max[axis] = round(high + padded, 4);
        assert(min[axis] < max[axis], `declaredBounds: axis ${axis} is not min<max`);
    }
    return { min, max };
}

export type AssetEmission = {
    manifest: AssetManifest;
    /** File name under `assets/`, i.e. the last URI segment. */
    fileName: string;
    manifestPath: string;
};

/**
 * One `cinematic.asset/v1` per GLB. The declared bounds are the inspector's
 * measured world AABB (core never inspects the GLB, so these values are the pivot
 * and camera-framing contract).
 */
export function emitAsset(params: {
    directory: string;
    scene: SceneRecipe;
    component: string;
    report: GlbReport;
    licence: string;
    author: string;
    url: string;
    attribution: string;
    description: string;
}): AssetEmission {
    const { scene, component, report } = params;
    const fileName = `${component}.glb`;
    const manifest: AssetManifest = {
        schema: 'cinematic.asset/v1',
        id: `${GROUP}.${scene.id}.${component}`,
        name: `${scene.title} — ${component}`,
        group: GROUP,
        description: params.description.slice(0, 1000),
        source: { uri: `assets/environment/${scene.id}/${fileName}`, scene: 0 },
        bounds: declaredBounds(report),
        root: { transform: { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1] }, controllable: true },
        provenance: {
            license: params.licence.slice(0, 64),
            author: params.author.slice(0, 256),
            url: params.url,
            attribution: params.attribution.slice(0, 1000)
        }
    };
    const manifestPath = `${params.directory}/${component}.asset.json`;
    writeJson(manifestPath, manifest);
    return { manifest, fileName, manifestPath };
}

/**
 * One `cinematic.assembly/v1` per scene. The terrain is the FIRST component (identity
 * transform, T57c): without it every assembly was a prop-only leaf set whose bounds
 * ignored the ground it stands on (T56 blocker 1). Then every placed instance becomes
 * a component referencing a shared asset id, so the runtime loads each GLB once and
 * spawns one leaf per instance. Component order is deterministic (terrain, then
 * recipe order, unique placements first, then scatter instances).
 */
export function emitAssembly(params: {
    directory: string;
    scene: SceneRecipe;
    sceneRootMeters: Vec3;
    assetIdsByComponent: Map<string, string>;
    /** Terrain component id + asset id. Emitted first as an identity leaf. */
    terrain: { component: string; assetId: string };
    placements: Array<{ component: string; kind: 'unique' | 'scatter'; instance: number | null; position: Vec3; rotationYDeg: number; scale: number }>;
}): { manifest: AssemblyManifest; manifestPath: string; componentNames: string[] } {
    const { scene, placements, assetIdsByComponent } = params;
    const components: AssemblyManifest['components'] = [];
    const names = new Set<string>();
    const identity = { translation: [0, 0, 0] as Vec3, rotation_deg: [0, 0, 0] as Vec3, scale: [1, 1, 1] as Vec3 };
    // The terrain keeps component order stable for readers and its bounds drive the
    // assembly AABB: the 200 m shore tile, not the 88 m prop cluster, is the scene.
    components.push({ name: params.terrain.component, asset: params.terrain.assetId, transform: identity });
    names.add(params.terrain.component);
    for (const placement of placements) {
        const assetId = assetIdsByComponent.get(placement.component);
        assert(assetId !== undefined, `assembly: no asset manifest for ${placement.component}`);
        const suffix = placement.kind === 'unique' ? `u${components.length}` : `s${placement.instance ?? components.length}`;
        // ≤64 chars: the component name is a path segment in the runtime leaf key.
        const name = `${placement.component}-${suffix}`.slice(0, 64);
        assert(!names.has(name), `assembly: duplicate component name ${name}`);
        names.add(name);
        components.push({
            name,
            asset: assetId,
            transform: {
                translation: placement.position,
                // Assembly TRS is [pitch_x, yaw_y, roll_z] degrees applied Ry*Rx*Rz,
                // so a scene yaw around +Y is exactly rotation_deg[1].
                rotation_deg: [0, placement.rotationYDeg, 0],
                scale: [placement.scale, placement.scale, placement.scale]
            }
        });
    }
    assert(components.length <= 256, `assembly: ${components.length} components exceed the 256 runtime cap`);
    const manifest: AssemblyManifest = {
        schema: 'cinematic.assembly/v1',
        id: `${GROUP}.${scene.id}`,
        name: scene.title.slice(0, 128),
        group: GROUP,
        description: `${scene.anchor.place} — ${components.length} components${scene.terrain.waterSurface === undefined ? '' : ', water surface authored as runtime work'}`.slice(0, 1000),
        root: { transform: { translation: params.sceneRootMeters, rotation_deg: [0, 0, 0], scale: [1, 1, 1] }, controllable: true },
        components
    };
    const manifestPath = `${params.directory}/${scene.id}.assembly.json`;
    writeJson(manifestPath, manifest);
    return { manifest, manifestPath, componentNames: components.map((component) => component.name) };
}

// --- Mirrors of the runtime validation (fail fast before the Rust harness) -----

const ASSET_FIELDS = ['schema', 'id', 'name', 'group', 'description', 'source', 'bounds', 'root', 'provenance'];
const ASSEMBLY_FIELDS = ['schema', 'id', 'name', 'group', 'description', 'root', 'components'];
const TRANSFORM_FIELDS = ['translation', 'rotation_deg', 'scale'];

function keysAre(value: object, expected: string[]): boolean {
    const keys = Object.keys(value).sort();
    const wanted = [...expected].sort();
    return keys.length === wanted.length && keys.every((key, index) => key === wanted[index]);
}

function isVec3(value: unknown): value is Vec3 {
    return Array.isArray(value) && value.length === 3 && value.every((item) => typeof item === 'number' && Number.isFinite(item));
}

function identifierValid(value: string, maxLength: number): boolean {
    return value.length > 0 && value.length <= maxLength && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value);
}

/**
 * Same URI rule as `validate_asset`: relative, `.glb`, no scheme, no leading `/`,
 * no `%`, no `.`/`..` segment, ASCII whitelist, ≤512 bytes.
 */
export function assetUriValid(uri: string): boolean {
    if (uri.length === 0 || uri.length > 512) return false;
    if (!/^(?:[A-Za-z0-9._~-]+\/)+[A-Za-z0-9._~-]+\.glb$/.test(uri)) return false;
    if (uri.startsWith('/') || uri.includes('%') || uri.includes('\\') || uri.includes('//')) return false;
    if (uri.split('/').some((segment) => segment === '.' || segment === '..')) return false;
    return true;
}

/** Mirror of the asset rules that our emitted documents can violate. */
export function validateAssetManifest(asset: AssetManifest): string[] {
    const errors: string[] = [];
    if (!keysAre(asset, ASSET_FIELDS)) errors.push('asset: unexpected/missing top-level fields');
    if (asset.schema !== 'cinematic.asset/v1') errors.push('asset: wrong schema');
    if (!identifierValid(asset.id, 128)) errors.push(`asset: invalid id ${asset.id}`);
    if (asset.name.trim().length === 0 || asset.name.length > 128) errors.push('asset: invalid name');
    if (!identifierValid(asset.group, 64)) errors.push('asset: invalid group');
    if (asset.description.length > 1000) errors.push('asset: description too long');
    if (!keysAre(asset.source, ['uri', 'scene'])) errors.push('asset: source fields');
    if (!assetUriValid(asset.source.uri)) errors.push(`asset: invalid uri ${asset.source.uri}`);
    if (!Number.isInteger(asset.source.scene) || asset.source.scene < 0 || asset.source.scene > 4096) errors.push('asset: scene');
    if (!keysAre(asset.bounds, ['min', 'max'])) errors.push('asset: bounds fields');
    if (!isVec3(asset.bounds.min) || !isVec3(asset.bounds.max)) errors.push('asset: bounds vectors');
    else {
        for (let axis = 0; axis < 3; axis += 1) {
            if (!(asset.bounds.min[axis] < asset.bounds.max[axis])) errors.push(`asset: bounds axis ${axis} not min<max`);
            if (Math.abs(asset.bounds.min[axis]) > 10000 || Math.abs(asset.bounds.max[axis]) > 10000) errors.push(`asset: bounds axis ${axis} outside ±10000`);
        }
    }
    if (!keysAre(asset.root, ['transform', 'controllable'])) errors.push('asset: root fields');
    if (!keysAre(asset.root.transform, TRANSFORM_FIELDS)) errors.push('asset: transform fields');
    if (!isVec3(asset.root.transform.translation) || !isVec3(asset.root.transform.rotation_deg) || !isVec3(asset.root.transform.scale)) errors.push('asset: transform vectors');
    if (asset.root.transform.scale.some((value) => !(value > 0 && value <= 1000))) errors.push('asset: transform scale range');
    if (!keysAre(asset.provenance, ['license', 'author', 'url', 'attribution'])) errors.push('asset: provenance fields');
    if (asset.provenance.license.length === 0 || asset.provenance.license.length > 64) errors.push('asset: provenance license');
    if (asset.provenance.author.length === 0 || asset.provenance.author.length > 256) errors.push('asset: provenance author');
    if (!/^https:\/\//.test(asset.provenance.url) || asset.provenance.url.length > 512) errors.push('asset: provenance url');
    if (asset.provenance.attribution.length === 0 || asset.provenance.attribution.length > 1000) errors.push('asset: provenance attribution');
    return errors;
}

/** Mirror of the assembly rules that our emitted documents can violate. */
export function validateAssemblyManifest(assembly: AssemblyManifest): string[] {
    const errors: string[] = [];
    if (!keysAre(assembly, ASSEMBLY_FIELDS)) errors.push('assembly: unexpected/missing top-level fields');
    if (assembly.schema !== 'cinematic.assembly/v1') errors.push('assembly: wrong schema');
    if (!identifierValid(assembly.id, 128)) errors.push(`assembly: invalid id ${assembly.id}`);
    if (assembly.name.trim().length === 0 || assembly.name.length > 128) errors.push('assembly: invalid name');
    if (!identifierValid(assembly.group, 64)) errors.push('assembly: invalid group');
    if (assembly.description.length > 1000) errors.push('assembly: description too long');
    if (!keysAre(assembly.root, ['transform', 'controllable'])) errors.push('assembly: root fields');
    if (!keysAre(assembly.root.transform, TRANSFORM_FIELDS)) errors.push('assembly: root transform fields');
    if (assembly.components.length === 0) errors.push('assembly: no components');
    if (assembly.components.length > 256) errors.push(`assembly: ${assembly.components.length} components exceed 256`);
    const names = new Set<string>();
    for (const component of assembly.components) {
        if (!keysAre(component, ['name', 'asset', 'transform'])) errors.push(`assembly: component ${component.name} fields`);
        if (!identifierValid(component.name, 64)) errors.push(`assembly: invalid component name ${component.name}`);
        if (names.has(component.name)) errors.push(`assembly: duplicate component ${component.name}`);
        names.add(component.name);
        if (!identifierValid(component.asset, 128)) errors.push(`assembly: invalid asset id ${component.asset}`);
        if (!keysAre(component.transform, TRANSFORM_FIELDS)) errors.push(`assembly: transform ${component.name}`);
        if (!isVec3(component.transform.translation) || !isVec3(component.transform.rotation_deg) || !isVec3(component.transform.scale)) errors.push(`assembly: transform vectors ${component.name}`);
        if (component.transform.scale.some((value) => !(value > 0 && value <= 1000))) errors.push(`assembly: transform scale ${component.name}`);
        if (component.transform.translation.some((value) => Math.abs(value) > 100000)) errors.push(`assembly: translation ${component.name} outside ±100000`);
    }
    return errors;
}
