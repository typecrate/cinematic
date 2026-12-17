/**
 * T67/T69 installable environment promotion bundle.
 *
 * This module is the authoring-side half of promotion, deliberately NOT a promotion:
 * every byte is written under `Temp/<workspace>/bundle`, laid out with the
 * package-relative install paths, and `promotion-plan.json` lists every
 * install/replace/remove row with `from`/`to`/`sha256`/`bytes`/`action`/`previous`
 * plus the id-collision and placement decisions. Nothing is copied into the real
 * package tree.
 *
 * Layout (mirrors the T61 animal bundle, adapted to the environment content):
 *   assets/library/assets/<component>.json    hidden `cinematic.asset/v1` definitions
 *   assets/assemblies/<scene>.json            user-facing `cinematic.assembly/v1` roots
 *   public/assets/environments/<component>.glb component GLBs, terrain included
 *   public/assets/environments/ATTRIBUTION.md human licence/credit document
 *   public/assets/environments/provenance.json machine provenance document
 *   promotion-plan.json                       install plan (bundle metadata, not installed)
 *
 * Routing rationale: the dashboard registers `assets/library/assets/**` only into the
 * core library (no catalog row), while `assets/assemblies/**` produces one visible row
 * per scene. Component definitions therefore never flood the sidebar; `assets/catalog`
 * is never touched and `assets/library/assemblies/` stays empty because an environment
 * scene is a root, not a reusable nested assembly.
 *
 * Manifest correction (the only source-manifest change): T57c emitted
 * `source.uri = assets/environment/<scene>/<component>.glb`, but the promoted layout
 * serves a FLAT `public/assets/environments/<component>.glb`. The bundle rewrites only
 * that URI (id/name/group/description/bounds/root/provenance are byte-for-byte the
 * validated T57c definition), re-validates the rewritten manifest through the TS mirror
 * and cinematic-core, and records the rewrite in the provenance document.
 *
 * Determinism: the bundle is a pure function of the T57c evidence/manifests/GLBs, the
 * pinned download lock and the recipes. No wall-clock fields are emitted and every
 * list is produced in recipe order, so re-running `--bundle` on unchanged inputs
 * reproduces identical bytes.
 *
 * The authoritative schema check is cinematic-core (`parse_asset_json`,
 * `parse_assembly_json`, `AssemblyLibrary`, `resolve_assembly`) plus an in-bundle URI
 * resolution. `--bundle` runs that harness when `Temp/<workspace>/schema-check`
 * exists and records the actual report in the plan/provenance; when the harness is
 * absent the bundle still writes, with `coreValidator.result = 'not run'` so a plan
 * can never claim a validation that did not happen.
 */

import { copyFileSync, existsSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import type { AssetManifest, AssemblyManifest, EnvironmentEvidence } from './canonical';
import { validateAssetManifest, validateAssemblyManifest } from './canonical';
import type { SourceManifest } from './downloads';
import type { SceneRecipe, Vec3 } from './scene';
import {
    REPO_ROOT,
    TOOL_ROOT,
    assert,
    ensureDir,
    fileBytes,
    readJson,
    resolveRepoPath,
    run,
    sha256File,
    sha256Text,
    writeJson
} from './util';
import { scenes as allScenes } from '../scenes';

// Install roots are repo-relative because this tool lives at the monorepo root.
// Bundle-internal paths are package-relative (exactly the task layout); install
// targets prepend PACKAGE_ROOT.
const PACKAGE_ROOT = 'packages/typecrate/cinematic';
const BUNDLE_LIBRARY_ASSETS = 'assets/library/assets';
const BUNDLE_LIBRARY_ASSEMBLIES = 'assets/library/assemblies';
const BUNDLE_ASSEMBLIES = 'assets/assemblies';
const BUNDLE_ENVIRONMENTS = 'public/assets/environments';
const TARGET_LIBRARY_ASSETS = `${PACKAGE_ROOT}/${BUNDLE_LIBRARY_ASSETS}`;
const TARGET_LIBRARY_ASSEMBLIES = `${PACKAGE_ROOT}/${BUNDLE_LIBRARY_ASSEMBLIES}`;
const TARGET_ASSEMBLIES = `${PACKAGE_ROOT}/${BUNDLE_ASSEMBLIES}`;
const TARGET_ENVIRONMENTS = `${PACKAGE_ROOT}/${BUNDLE_ENVIRONMENTS}`;
const TARGET_CATALOG = `${PACKAGE_ROOT}/assets/catalog`;
// T57c's served path (singular, scene subdirectories). It is NOT the promoted layout;
// the removal scan lists it explicitly so a stale mirror cannot survive a promotion.
const LEGACY_ENVIRONMENT_ROOT = `${PACKAGE_ROOT}/public/assets/environment`;

const DEFAULT_SOURCE_WORKSPACE = 'Temp/t57c';
/** Plan schema. Tool-scoped like the T61 animal plan. */
export const BUNDLE_PLAN_SCHEMA = 'typecrate.environment-authoring.promotion-plan/v1';
/** Provenance schema travelling with the GLBs. */
export const BUNDLE_PROVENANCE_SCHEMA = 'typecrate.cinematic.environments.provenance/v1';

export type BundleOptions = {
    /** Bundle/output workspace (`--workspace`), forced under Temp. */
    workspace: string;
    /** Authoring workspace holding the validated T57c outputs (`--source-workspace`). */
    sourceWorkspace?: string;
    /** Explicit bundle directory (`--bundle-dir`), forced under Temp. */
    bundleDirectory?: string;
};

export type BundleSummary = {
    root: string;
    plan: string;
    files: number;
    bytes: number;
    assets: number;
    assemblies: number;
    glbs: number;
    scenes: SceneMetrics[];
};

type FileRecord = { path: string; bytes: number; sha256: string };

type LockArtifact = { asset: string; kind: 'model' | 'texture' | 'hdri'; resolution: string; role: string; filename: string; url: string; bytes: number; md5: string; sha256: string; licence: string; credit: string };
type DownloadLock = { schema: string; lockId: string; notes: string[]; artifacts: LockArtifact[] };
type DemLock = { schema: string; source: string; licence: string; url: string; encoding: string; tiles: Array<{ z: number; x: number; y: number; url: string; sha256: string; bytes: number; scenes: string[] }> };

type ComponentRecord = {
    id: string;
    kind: EnvironmentEvidence['components'][number]['kind'];
    file: string;
    assetId: string;
    uri: string;
    bundledPath: string;
    bytes: number;
    sha256: string;
    triangles: number;
    vertices: number;
    materials: string[];
    alphaModes: Record<string, number>;
    images: Array<{ name: string; width: number; height: number; bytes: number; sha256: string }>;
    vramBytes: number;
    manifestSource: string;
    manifestBundled: string;
    manifestBytes: number;
    manifestSha256: string;
    uriRewrite: { from: string; to: string };
};

type SceneMetrics = {
    scene: string;
    title: string;
    anchor: SceneRecipe['anchor'];
    assemblyId: string;
    assemblyManifest: string;
    assetIds: string[];
    glbFiles: number;
    glbBytes: number;
    assetManifestFiles: number;
    triangles: { total: number; terrain: number; propUnique: number; propPlaced: number; placedTotal: number; uniqueTotal: number };
    components: { total: number; terrain: number; props: number };
    leaves: number;
    groups: number;
    bounds: { min: Vec3; max: Vec3 } | null;
    size: Vec3 | null;
    textures: { shippedVramBytes: number; uniqueVramBytes: number; images: number; maxEdge: number; duplicatesAcrossComponents: number; duplicatesVramBytes: number };
    trees: { hero: number; card: number; canopy: number };
    terrain: {
        bands: number;
        triangles: number;
        projection: string;
        gatesOk: boolean;
        seam: EnvironmentEvidence['terrain']['seam'];
        uvSeams: EnvironmentEvidence['terrain']['uvSeams'];
        skirtStats: EnvironmentEvidence['terrain']['skirtStats'];
        bandStats: EnvironmentEvidence['terrain']['bandStats'];
        slopeMetric: string;
    };
    renderEvidence: {
        stills: number;
        eyeLevel: number;
        orbit: number;
        orbitEyeMetersRange: [number, number] | null;
        claim: string;
        previewWater: boolean;
        files: string[];
    };
};

type SceneBundle = {
    scene: SceneRecipe;
    evidence: EnvironmentEvidence;
    assembly: AssemblyManifest;
    metrics: SceneMetrics;
    components: ComponentRecord[];
    assetIds: string[];
};

type PlanEntry = {
    from: string;
    to: string;
    kind: 'glb' | 'asset' | 'assembly' | 'attribution' | 'provenance';
    id: string | null;
    bytes: number;
    sha256: string;
    action: 'install' | 'replace' | 'unchanged';
    previous: { bytes: number; sha256: string } | null;
};

type InstalledManifest = { path: string; id: string; schema: string; kind: 'asset' | 'assembly' | 'model' };
type CollisionScanScope = {
    root: string;
    included: string[];
    schemas: string[];
    excludedDirectories: string[];
    filesInspected: number;
    manifests: number;
    unreadableJson: number;
    skippedLargeFiles: number;
    note: string;
};

type CoreResolved = { manifest: string; id: string; leaves: number; groups: number; bounds: { min: Vec3; max: Vec3 }; size: Vec3 };
type CoreResult = {
    report: FileRecord;
    assets: number;
    assemblies: number;
    uris: number;
    leaves: number;
    resolved: CoreResolved[];
    output: string;
};

/** Bundle paths must stay under the repository Temp tree (never the package). */
function assertInsideTemp(path: string): string {
    const resolved = resolveRepoPath(path);
    const rel = relative(REPO_ROOT, resolved);
    assert(rel.length > 0 && !rel.startsWith(`..${sep}`) && rel.split(sep).includes('Temp'), `bundle path must be inside Temp/: ${resolved}`);
    return resolved;
}

function relativeToRepo(path: string): string {
    return relative(REPO_ROOT, path).split(sep).join('/');
}

/**
 * Normalize a recorded path for the bundle documents: repo-internal absolute paths
 * become repo-relative, external paths are kept verbatim. Bundle documents must not
 * embed the author's checkout prefix, or the same inputs would produce different
 * bytes on another machine (determinism gate).
 */
function portablePath(value: string): string {
    return value.startsWith(`${REPO_ROOT}${sep}`) ? relativeToRepo(value) : value;
}

function fileRecord(path: string): FileRecord {
    assert(existsSync(path), `missing bundle input: ${relativeToRepo(path)}`);
    return { path: relativeToRepo(path), bytes: fileBytes(path), sha256: sha256File(path) };
}

/** Deterministic JSON (sorted keys) for the source fingerprint. */
function stableValue(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(stableValue);
    if (value !== null && typeof value === 'object') {
        const object = value as Record<string, unknown>;
        const out: Record<string, unknown> = {};
        for (const key of Object.keys(object).sort()) out[key] = stableValue(object[key]);
        return out;
    }
    return value;
}

function stableJson(value: unknown): string {
    return JSON.stringify(stableValue(value));
}

function recordEntry(entries: PlanEntry[], bundlePath: string, target: string, kind: PlanEntry['kind'], id: string | null): PlanEntry {
    const record = fileRecord(bundlePath);
    const targetPath = join(REPO_ROOT, target);
    const previous = existsSync(targetPath) ? { bytes: fileBytes(targetPath), sha256: sha256File(targetPath) } : null;
    const entry: PlanEntry = {
        from: record.path,
        to: target,
        kind,
        id,
        bytes: record.bytes,
        sha256: record.sha256,
        action: previous === null ? 'install' : previous.sha256 === record.sha256 ? 'unchanged' : 'replace',
        previous
    };
    entries.push(entry);
    return entry;
}

/** Recursively list every bundle file (used by the hash audit). */
function bundleFiles(root: string): string[] {
    const files: string[] = [];
    const walk = (directory: string): void => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) walk(path);
            else files.push(path);
        }
    };
    walk(root);
    return files.sort();
}

/** VRAM estimate matching the environment pipeline: RGBA8 + full mip chain. */
function imageVram(image: { width: number; height: number }): number {
    return image.width * image.height * 4 * (4 / 3);
}

/**
 * Copy one component GLB, rewrite its asset URI, and write the hidden definition.
 *
 * Gates:
 *  - the source GLB hash must equal the T57c evidence hash (final bytes are the ones
 *    the validated scene describes);
 *  - the copied GLB is re-hashed, so a copy/truncation bug cannot pass;
 *  - the source asset manifest must be the T57c definition with the scene-subdirectory
 *    URI; only `source.uri` is rewritten, then the TS schema mirror must accept it;
 *  - the manifest id must equal the evidence asset id and the assembly reference.
 */
function copyComponent(
    scene: SceneRecipe,
    evidence: EnvironmentEvidence,
    component: EnvironmentEvidence['components'][number],
    context: { sourceRoot: string; environments: string; libraryAssets: string },
    entries: PlanEntry[]
): ComponentRecord {
    const sourceGlb = join(context.sourceRoot, 'assets', component.file);
    assert(existsSync(sourceGlb), `${scene.id}/${component.id}: missing component GLB ${relativeToRepo(sourceGlb)}`);
    const sourceRecord = fileRecord(sourceGlb);
    assert(sourceRecord.sha256 === component.sha256, `${scene.id}/${component.id}: GLB sha256 ${sourceRecord.sha256} != evidence ${component.sha256}`);
    assert(sourceRecord.bytes > 0, `${scene.id}/${component.id}: empty GLB`);

    const bundledGlb = join(context.environments, component.file);
    copyFileSync(sourceGlb, bundledGlb);
    assert(fileBytes(bundledGlb) === sourceRecord.bytes, `${scene.id}/${component.id}: bundled GLB size drifted during copy`);
    assert(sha256File(bundledGlb) === component.sha256, `${scene.id}/${component.id}: bundled GLB hash differs from the validated evidence`);

    const manifestSource = join(context.sourceRoot, 'assets', `${component.id}.asset.json`);
    const manifest = readJson<AssetManifest>(manifestSource);
    assert(manifest.id === component.assetId, `${scene.id}/${component.id}: source manifest id ${manifest.id} != evidence ${component.assetId}`);
    const expectedOld = `assets/environment/${scene.id}/${component.file}`;
    assert(manifest.source.uri === expectedOld, `${scene.id}/${component.id}: unexpected T57c URI ${manifest.source.uri} (expected ${expectedOld})`);
    const uri = `assets/environments/${component.file}`;
    const rewritten: AssetManifest = { ...manifest, source: { ...manifest.source, uri } };
    const problems = validateAssetManifest(rewritten);
    assert(problems.length === 0, `${scene.id}/${component.id}: rewritten asset manifest invalid: ${problems.join('; ')}`);
    const manifestBundled = join(context.libraryAssets, `${component.id}.json`);
    writeJson(manifestBundled, rewritten);
    recordEntry(entries, bundledGlb, `${TARGET_ENVIRONMENTS}/${component.file}`, 'glb', component.assetId);
    recordEntry(entries, manifestBundled, `${TARGET_LIBRARY_ASSETS}/${component.id}.json`, 'asset', component.assetId);

    const bundled = fileRecord(bundledGlb);
    const manifestRecord = fileRecord(manifestBundled);
    const images = evidence.textures.images
        .filter((image) => image.components.includes(component.id))
        .map((image) => ({ name: image.name, width: image.width, height: image.height, bytes: image.bytes, sha256: image.sha256 }));
    return {
        id: component.id,
        kind: component.kind,
        file: component.file,
        assetId: component.assetId,
        uri,
        bundledPath: `${BUNDLE_ENVIRONMENTS}/${component.file}`,
        bytes: bundled.bytes,
        sha256: bundled.sha256,
        triangles: component.triangles,
        vertices: component.vertices,
        materials: component.materialSlots,
        alphaModes: component.alphaModes,
        images,
        vramBytes: Math.round(images.reduce((total, image) => total + imageVram(image), 0)),
        manifestSource: relativeToRepo(manifestSource),
        manifestBundled: `${BUNDLE_LIBRARY_ASSETS}/${component.id}.json`,
        manifestBytes: manifestRecord.bytes,
        manifestSha256: manifestRecord.sha256,
        uriRewrite: { from: expectedOld, to: uri }
    };
}

/** Collect one scene's components, assembly root and metrics from the T57c outputs. */
function collectScene(scene: SceneRecipe, sourceWorkspace: string, environments: string, libraryAssets: string, assemblies: string, entries: PlanEntry[]): SceneBundle {
    const root = join(sourceWorkspace, 'out', scene.id);
    const evidence = readJson<EnvironmentEvidence>(join(root, 'evidence', `${scene.id}.evidence.json`));
    const assemblySource = join(root, `${scene.id}.assembly.json`);
    const assembly = readJson<AssemblyManifest>(assemblySource);
    const assemblyProblems = validateAssemblyManifest(assembly);
    assert(assemblyProblems.length === 0, `${scene.id}: source assembly invalid: ${assemblyProblems.join('; ')}`);
    assert(assembly.id === `cinematic.environment.${scene.id}`, `${scene.id}: unexpected assembly id ${assembly.id}`);
    assert(assembly.components.length === evidence.placements.length + 1, `${scene.id}: ${assembly.components.length} leaves != ${evidence.placements.length} placements + terrain`);
    assert(assembly.components[0]?.name === `${scene.id}-terrain`, `${scene.id}: terrain is not the first assembly component`);

    const components = evidence.components.map((component) => copyComponent(scene, evidence, component, { sourceRoot: root, environments, libraryAssets }, entries));
    assert(components.length === scene.assets.length + 1, `${scene.id}: ${components.length} components != ${scene.assets.length} recipe assets + terrain`);
    const assetIds = components.map((component) => component.assetId);
    const known = new Set(assetIds);
    for (const assemblyComponent of assembly.components) {
        assert(known.has(assemblyComponent.asset), `${scene.id}: assembly references ${assemblyComponent.asset}, which is not in the bundle`);
    }
    const terrain = evidence.components.find((component) => component.kind === 'terrain');
    assert(terrain !== undefined, `${scene.id}: evidence has no terrain component`);

    // Copy the assembly root byte-for-byte: only the asset URIs changed, and the
    // assembly references asset IDs, never URIs. Re-write through writeJson so the
    // bundle's JSON formatting is the pipeline's canonical formatting.
    const assemblyBundled = join(assemblies, `${scene.id}.json`);
    writeJson(assemblyBundled, assembly);
    recordEntry(entries, assemblyBundled, `${TARGET_ASSEMBLIES}/${scene.id}.json`, 'assembly', assembly.id);

    const propComponents = components.filter((component) => component.kind !== 'terrain');
    const propUnique = propComponents.reduce((total, component) => total + component.triangles, 0);
    const glbBytes = components.reduce((total, component) => total + component.bytes, 0);
    const renderPreview = evidence.renders.some((render) => render.previewWater);
    const metrics: SceneMetrics = {
        scene: scene.id,
        title: scene.title,
        anchor: scene.anchor,
        assemblyId: assembly.id,
        assemblyManifest: `${BUNDLE_ASSEMBLIES}/${scene.id}.json`,
        assetIds,
        glbFiles: components.length,
        glbBytes,
        assetManifestFiles: components.length,
        triangles: {
            total: evidence.budget.uniqueTriangles,
            terrain: evidence.budget.terrainTriangles,
            propUnique,
            propPlaced: evidence.budget.propPlacedTriangles,
            placedTotal: evidence.budget.placedTriangles,
            uniqueTotal: evidence.budget.uniqueTriangles
        },
        components: { total: components.length, terrain: 1, props: components.length - 1 },
        leaves: assembly.components.length,
        groups: 0,
        bounds: null,
        size: null,
        textures: {
            shippedVramBytes: Math.round(evidence.textures.shippedVramBytes),
            uniqueVramBytes: Math.round(evidence.textures.uniqueVramBytes),
            images: evidence.textures.images.length,
            maxEdge: evidence.textures.maxEdge,
            duplicatesAcrossComponents: evidence.textures.duplicatesAcrossComponents,
            duplicatesVramBytes: Math.round(evidence.textures.duplicatesVramBytes)
        },
        trees: { hero: evidence.metrics.heroTrees, card: evidence.metrics.cardTrees, canopy: evidence.metrics.canopyInstances },
        terrain: {
            bands: evidence.terrain.bandStats.length,
            triangles: evidence.budget.terrainTriangles,
            projection: evidence.terrain.projection,
            gatesOk: evidence.terrain.gates.ok && (evidence.terrain.seam === null || evidence.terrain.seam.ok),
            seam: evidence.terrain.seam,
            uvSeams: evidence.terrain.uvSeams,
            skirtStats: evidence.terrain.skirtStats,
            bandStats: evidence.terrain.bandStats,
            slopeMetric: evidence.terrain.slopeMetric
        },
        renderEvidence: {
            stills: evidence.renderClaim.stills,
            eyeLevel: evidence.renderClaim.eyeLevel,
            orbit: evidence.renderClaim.orbit,
            orbitEyeMetersRange: evidence.renderClaim.orbitEyeMetersRange,
            claim: evidence.renderClaim.text,
            previewWater: renderPreview,
            files: evidence.renders.map((render) => render.file)
        }
    };
    return { scene, evidence, assembly, metrics, components, assetIds };
}

/** Source tables used by attribution/provenance. */
function uniqueSourceIds(): { models: string[]; textures: string[]; hdris: string[] } {
    const models = new Set<string>();
    const textures = new Set<string>();
    const hdris = new Set<string>();
    for (const scene of allScenes) {
        for (const tier of scene.assets) models.add(tier.polyhavenId);
        for (const material of scene.terrain.materials) textures.add(material.polyhavenId);
        hdris.add(scene.ibl.hdriId);
    }
    return { models: [...models].sort(), textures: [...textures].sort(), hdris: [...hdris].sort() };
}

function assetTotals(lock: DownloadLock): Map<string, { kind: LockArtifact['kind']; bytes: number; files: number; sha256: string }> {
    const totals = new Map<string, { kind: LockArtifact['kind']; bytes: number; files: number; sha256: string }>();
    for (const artifact of lock.artifacts) {
        const entry = totals.get(artifact.asset) ?? { kind: artifact.kind, bytes: 0, files: 0, sha256: '' };
        entry.bytes += artifact.bytes;
        entry.files += 1;
        // The first artifact hash is a stable representative; provenance.json lists all.
        if (entry.sha256 === '') entry.sha256 = artifact.sha256;
        totals.set(artifact.asset, entry);
    }
    return totals;
}

/** Case-insensitive file check used by the manual-install plan. */
function presentTarget(target: string): boolean {
    return existsSync(join(REPO_ROOT, target));
}

/**
 * Enumerate every existing `cinematic.asset/v1`, `cinematic.assembly/v1` and
 * `cinematic.model/v1` id in the checkout, except authoring scratch and build output.
 *
 * T68 found the T67 scan only read the 6 catalog manifests. The promotion plan now
 * records the full scope: a recursive JSON scan from the repository root, skipping
 * only `.git`, `node_modules`, any `Temp/` scratch tree, `dist/` build output, Rust
 * `target/`, coverage and tool caches. That covers `packages/**`, `models/**` and
 * `assets/**`, including the cinematic.model/v1 landscape ids that share the
 * environment namespace. `collisionScan.scope` records the roots and skip rules so a
 * reviewer can reproduce the scope; the plan's `checked` array is every hit.
 */
function existingManifests(): { records: InstalledManifest[]; scope: CollisionScanScope } {
    const records: InstalledManifest[] = [];
    const schemas = ['cinematic.asset/v1', 'cinematic.assembly/v1', 'cinematic.model/v1'];
    const kindBySchema: Record<string, InstalledManifest['kind']> = {
        'cinematic.asset/v1': 'asset',
        'cinematic.assembly/v1': 'assembly',
        'cinematic.model/v1': 'model'
    };
    const excludedDirectories = ['.git', 'node_modules', 'Temp', 'dist', '.rust', 'target', 'coverage', '.vite', '.cache', 'build'];
    let filesInspected = 0;
    let unreadableJson = 0;
    let skippedLargeFiles = 0;
    const walk = (directory: string): void => {
        for (const entry of readdirSync(directory, { withFileTypes: true })) {
            if (entry.isDirectory()) {
                if (excludedDirectories.includes(entry.name)) continue;
                walk(join(directory, entry.name));
                continue;
            }
            if (!entry.isFile() || !entry.name.toLowerCase().endsWith('.json')) continue;
            const path = join(directory, entry.name);
            const text = readFileSync(path, 'utf8');
            filesInspected += 1;
            if (text.length > 5 * 1024 * 1024) {
                skippedLargeFiles += 1;
                continue;
            }
            if (!text.includes('cinematic.')) continue;
            let raw: Record<string, unknown>;
            try {
                raw = JSON.parse(text) as Record<string, unknown>;
            } catch {
                unreadableJson += 1;
                continue;
            }
            if (typeof raw.schema !== 'string' || !schemas.includes(raw.schema) || typeof raw.id !== 'string') continue;
            records.push({ path: relativeToRepo(path), id: raw.id, schema: raw.schema, kind: kindBySchema[raw.schema] });
        }
    };
    walk(REPO_ROOT);
    records.sort((left, right) => left.path.localeCompare(right.path));
    return {
        records,
        scope: {
            root: '.',
            included: ['**/*.json (checkout root, recursive)', 'covers packages/**/assets/**, packages/**/models/**, top-level assets/** and models/**'],
            schemas,
            excludedDirectories,
            filesInspected,
            manifests: records.length,
            unreadableJson,
            skippedLargeFiles,
            note: 'Recursive checkout scan; excludes the listed directories only. Every JSON file outside them is inspected (files >5 MiB are counted and skipped), and every manifest whose schema is one of the three cinematic id namespaces is recorded in `checked`. Temp/ is excluded because it is authoring scratch, not installable content.'
        }
    };
}

/**
 * Run the cinematic-core harness over the finished bundle.
 *
 * The harness is a scratch crate under `Temp/<workspace>/schema-check` (the same
 * pattern as the T57c `--rust` stage): it parses/registers every manifest, resolves
 * every assembly, prints leaves/groups/bounds, and resolves each asset + leaf URI
 * against `bundle/public`. Returns null when the crate is absent; the caller records
 * `not run` instead of pretending it passed.
 */
function runCoreValidation(workspace: string, bundleRoot: string, manifests: string[], log: ReturnType<typeof import('./util').createLog>): CoreResult | null {
    const harness = join(workspace, 'schema-check');
    if (!existsSync(join(harness, 'Cargo.toml'))) return null;
    // `--offline` keeps the validation pass hermetic: the scratch crate only depends on
    // the in-repo cinematic-core path crate, whose registry dependencies are already in
    // the cargo cache from the T57c `--rust` stage.
    const build = run('cargo', ['build', '--offline', '--quiet', '--manifest-path', join(harness, 'Cargo.toml')], { quiet: true, timeoutMs: 15 * 60 * 1000 });
    if (build.status !== 0) throw new Error(`bundle core harness build failed:\n${build.stderr.slice(-2000)}`);
    const metadata = run('cargo', ['metadata', '--offline', '--no-deps', '--format-version', '1', '--manifest-path', join(harness, 'Cargo.toml')], { quiet: true }).stdout;
    const targetDir = (JSON.parse(metadata) as { target_directory: string }).target_directory;
    const uriBase = relativeToRepo(join(bundleRoot, 'public'));
    const result = run(join(targetDir, 'debug', 't67-schema-check'), ['--uri-base', uriBase, ...manifests.map(relativeToRepo)], { quiet: true, timeoutMs: 10 * 60 * 1000 });
    const reportPath = join(ensureDir(join(workspace, 'reports')), 'core-validation.txt');
    writeFileSync(reportPath, `${result.stdout}${result.stderr}`);
    if (result.status !== 0) throw new Error(`cinematic-core rejected the environment bundle:\n${result.stdout.slice(-3000)}\n${result.stderr.slice(-3000)}`);
    const lines = result.stdout.trim().split('\n');
    const resolved: CoreResolved[] = [];
    const pattern = /^RESOLVED (.+) id=(.+) leaves=(\d+) groups=(\d+) bounds=min\[(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)\] max\[(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)\] size\[(-?[\d.]+),(-?[\d.]+),(-?[\d.]+)\]$/;
    for (const line of lines) {
        const match = pattern.exec(line);
        if (match === null) continue;
        resolved.push({
            manifest: match[1],
            id: match[2],
            leaves: Number(match[3]),
            groups: Number(match[4]),
            bounds: { min: [Number(match[5]), Number(match[6]), Number(match[7])], max: [Number(match[8]), Number(match[9]), Number(match[10])] },
            size: [Number(match[11]), Number(match[12]), Number(match[13])]
        });
    }
    const assets = lines.filter((line) => line.startsWith('ASSET OK')).length;
    const assemblies = lines.filter((line) => line.startsWith('ASSEMBLY OK')).length;
    const uris = lines.filter((line) => line.startsWith('URI OK')).length;
    const leaves = lines.filter((line) => line.startsWith('  LEAF ')).length;
    const summaryLine = lines.find((line) => line.startsWith('SCHEMA CHECK OK'));
    assert(summaryLine !== undefined, `bundle core harness did not report SCHEMA CHECK OK:\n${result.stdout.slice(-2000)}`);
    // The authoritative count gate (34/3/34) runs in the caller, which knows the
    // scene/component totals; here it is enough that every manifest kind was seen.
    assert(assets > 0 && assemblies > 0, `bundle core harness counts are inconsistent: assets=${assets} assemblies=${assemblies}`);
    log('core validated', { assets, assemblies, uris, leaves, resolved: resolved.length, report: relativeToRepo(reportPath) });
    return { report: fileRecord(reportPath), assets, assemblies, uris, leaves, resolved, output: summaryLine };
}

/** Human-readable licence/credit document, deterministic from the lock/evidence. */
function attributionMarkdown(
    sourceWorkspace: string,
    workspace: string,
    scenes: SceneBundle[],
    lock: DownloadLock,
    lockRecord: FileRecord,
    sources: SourceManifest,
    sourcesRecord: FileRecord,
    demLock: DemLock,
    demRecord: FileRecord,
    summaryRecord: FileRecord,
    core: CoreResult | null,
    blender: { version: string; sha256: string } | null
): string {
    const totals = assetTotals(lock);
    const ids = uniqueSourceIds();
    const authors = new Map(sources.models.map((model) => [model.id, model.authors.join(', ')]));
    const lines: string[] = [];
    lines.push('# Cinematic environment scenes — attribution and provenance');
    lines.push('');
    lines.push('Three installable environment assemblies and their 34 `cinematic.asset/v1`');
    lines.push('component definitions live in this bundle. The GLBs are served from this');
    lines.push('directory; the component definitions are routed to the hidden library channel so');
    lines.push('they do not become catalog rows:');
    lines.push('');
    lines.push(`- hidden component definitions: \`${BUNDLE_LIBRARY_ASSETS}/<component>.json\``);
    lines.push(`- user-facing scene roots: \`${BUNDLE_ASSEMBLIES}/<scene>.json\``);
    lines.push(`- served GLBs (terrain included): \`${BUNDLE_ENVIRONMENTS}/<component>.glb\``);
    lines.push('');
    lines.push('`provenance.json` (next to this file) records the exact SHA-256 and byte count of');
    lines.push('every bundled GLB and manifest, the terrain band/seam metrics, render evidence,');
    lines.push(`the full source lock (${lock.artifacts.length} files) and the licence evidence captured during`);
    lines.push('authoring.');
    lines.push('');
    lines.push('## Scenes');
    lines.push('');
    lines.push('| Scene | Assembly | Leaves | Terrain tris | Prop placed tris | GLB files | GLB bytes | Shipped VRAM |');
    lines.push('|---|---|---:|---:|---:|---:|---:|---:|');
    for (const { scene, metrics } of scenes) {
        lines.push(
            `| ${scene.title} (\`${scene.id}\`) | \`${metrics.assemblyId}\` | ${metrics.leaves} | ${metrics.triangles.terrain.toLocaleString('en-US')} | ${metrics.triangles.propPlaced.toLocaleString('en-US')} | ${metrics.glbFiles} | ${metrics.glbBytes.toLocaleString('en-US')} | ${(metrics.textures.shippedVramBytes / 1024 / 1024).toFixed(2)} MiB |`
        );
    }
    lines.push('');
    lines.push('Component GLBs:');
    lines.push('');
    lines.push('| Component | Kind | Bytes | Triangles | SHA-256 |');
    lines.push('|---|---|---:|---:|---|');
    for (const { components } of scenes) {
        for (const component of components) {
            lines.push(`| \`${component.file}\` | ${component.kind} | ${component.bytes.toLocaleString('en-US')} | ${component.triangles.toLocaleString('en-US')} | \`${component.sha256}\` |`);
        }
    }
    lines.push('');
    lines.push('Evidence stills (not bundled; SHA-256 and bytes recorded for promotion checks):');
    lines.push('');
    lines.push('| Scene | File | Bytes | SHA-256 |');
    lines.push('|---|---|---:|---|');
    for (const { scene, evidence } of scenes) {
        for (const render of evidence.renders) {
            lines.push(`| ${scene.id} | \`${render.file}\` | ${render.bytes.toLocaleString('en-US')} | \`${render.sha256}\` |`);
        }
    }
    lines.push('');
    lines.push('## Licences');
    lines.push('');
    lines.push('### Poly Haven models, texture sets and HDRIs — CC0 1.0');
    lines.push('');
    lines.push('All scanned models, terrain texture sets and evidence-render HDRIs are from Poly');
    lines.push('Haven (`https://polyhaven.com/`) under CC0 1.0');
    lines.push('(`https://creativecommons.org/publicdomain/zero/1.0/`). CC0 requires no');
    lines.push('attribution; the credits below are retained for provenance completeness.');
    lines.push('');
    lines.push('| Source | Kind | Author | Page | Files | Bytes | Licence |');
    lines.push('|---|---|---|---|---:|---:|---|');
    for (const id of ids.models) {
        const entry = totals.get(id);
        lines.push(`| \`${id}\` | model | ${authors.get(id) ?? 'Poly Haven contributor'} | https://polyhaven.com/a/${id} | ${entry?.files ?? 0} | ${(entry?.bytes ?? 0).toLocaleString('en-US')} | CC0 1.0 |`);
    }
    for (const id of ids.textures) {
        const entry = totals.get(id);
        lines.push(`| \`${id}\` | texture set | Poly Haven | https://polyhaven.com/a/${id} | ${entry?.files ?? 0} | ${(entry?.bytes ?? 0).toLocaleString('en-US')} | CC0 1.0 |`);
    }
    for (const id of ids.hdris) {
        const entry = totals.get(id);
        lines.push(`| \`${id}\` | HDRI | Poly Haven | https://polyhaven.com/a/${id} | ${entry?.files ?? 0} | ${(entry?.bytes ?? 0).toLocaleString('en-US')} | CC0 1.0 |`);
    }
    lines.push('');
    lines.push('### Terrain DEM — CC BY 4.0');
    lines.push('');
    lines.push('Terrain macro shape comes from the AWS Open Data terrain-tiles bucket');
    lines.push('(`https://registry.opendata.aws/terrain-tiles/`, Tilezen/Mapzen Terrarium');
    lines.push('encoding), which aggregates NASA SRTM (public domain), USGS/GMTED and ETOPO1.');
    lines.push('The tiles are CC-BY-4.0 (`https://creativecommons.org/licenses/by/4.0/`).');
    lines.push('');
    lines.push('Required attribution: “Terrain: AWS Open Data terrain-tiles (Tilezen/Mapzen;');
    lines.push('SRTM NASA, USGS/GMTED, ETOPO1), licensed CC-BY-4.0, modified by bilinear');
    lines.push('resampling to the scene grid, datum shift to scene y = 0, and documented');
    lines.push('procedural micro-relief.”');
    lines.push('');
    lines.push('The bundle ships derived geometry, not the DEM tiles. The pinned tile list');
    lines.push(`(${demLock.tiles.length} tiles, SHA-256 each) is in \`provenance.json\`; the tile lock`);
    lines.push(`itself is \`${demRecord.path}\` (${demRecord.bytes} bytes, SHA-256 \`${demRecord.sha256}\`).`);
    lines.push('');
    lines.push('### Blender — GPL-3.0-or-later tooling, not redistributed');
    lines.push('');
    if (blender === null) {
        lines.push('Blender was used only as build tooling; the binary is not part of this bundle.');
    } else {
        lines.push(`Blender ${blender.version} (SHA-256 \`${blender.sha256}\`) was used only as build tooling. The binary is not part of this bundle.`);
    }
    lines.push('');
    lines.push('### Content policy');
    lines.push('');
    lines.push('No NonCommercial, NoDerivatives or account-gated content is included. Every source');
    lines.push('is a public, no-login download pinned in the lock file; the raw source files');
    lines.push('stay in the Temp authoring workspace and are not redistributed. In particular, the');
    lines.push('three scene-specific environment evidence HDRIs listed above are not redistributed');
    lines.push('with this bundle; the separate global runtime Studio Small 08 IBL source and its');
    lines.push('derived KTX2 cubemaps are redistributed under `public/assets/ibl/` (see that');
    lines.push("directory's `ATTRIBUTION.md`).");
    lines.push('');
    lines.push('## Modification statements');
    lines.push('');
    lines.push('Every component GLB is the T69 authored result (T57c recipes, rebuilt terrain), not byte-identical source');
    lines.push('geometry:');
    lines.push('');
    lines.push('- Poly Haven model scans were decimated to per-tier triangle budgets, their images downscaled to 512/1024 px tiers, normal maps dropped below 1024 px, and foliage converted to alpha-MASK materials. Four near conifers were rebuilt as baked canopy cards (the source needle subset is baked to an alpha atlas and applied to crossed quads); the surrounding trunks/branches are scanned geometry.');
    lines.push('- Terrain is generated from the DEM (bilinear resampling, datum shift) plus disclosed procedural micro-relief; it uses per-band Poly Haven texture sets, charted planar UVs (one fixed basis per flat/steep-sector chart with vertices split at chart boundaries), upward-only band fringes with a coherent dither, a COLOR_0 macro-variation tint and a border skirt. The shore additionally uses an authored water-domain cut, a dry-beach lift and a dropped edge; no water surface geometry ships.');
    lines.push('- All placements are authored against the sampled source-workspace heightmap; waterline props use absolute Y. The assembly root and the terrain component are identity transforms; prop transforms are scene-frame translations/yaw/scale.');
    lines.push('- The evidence stills are lit by the CC0 HDRI recorded per scene; the runtime uses the authored SH/sun values plus one global prefiltered Studio Small 08 IBL pair under `public/assets/ibl/` (not these scene-specific HDRIs), with the analytic gradient as fallback. The shore stills contain a Blender-only preview water plane that is not shipped geometry.');
    lines.push('');
    lines.push('Per-scene authored composition:');
    lines.push('');
    for (const { scene } of scenes) {
        lines.push(`### ${scene.title} (\`${scene.id}\`)`);
        lines.push('');
        lines.push(`- Anchor: ${scene.anchor.place} (${scene.anchor.lat}, ${scene.anchor.lon}). ${scene.anchor.rationale}`);
        for (const note of scene.notes) lines.push(`- ${note}`);
        lines.push('');
    }
    lines.push('## Runtime VRAM / load policy');
    lines.push('');
    lines.push(`- One environment assembly is loaded at a time; each component GLB is a separate URI and is uploaded once. Scatter instances reuse the loaded GLB (no per-instance texture or geometry upload).`);
    lines.push(`- Per-scene texture VRAM is gated at 256 MiB; measured shipped totals: ${scenes.map(({ scene, metrics }) => `${scene.id} ${(metrics.textures.shippedVramBytes / 1024 / 1024).toFixed(2)} MiB`).join(', ')}.`);
    lines.push('- Cross-GLB duplicate images are counted and gated per scene (the forest declares 3 duplicates / 12.00 MiB; the other scenes declare zero).');
    lines.push('- Proposed combined promotion envelope: environment ≤ 256 MiB + loaded characters ≤ 128 MiB + vehicles ≤ 64 MiB + animals ≤ 64 MiB ≤ 512 MiB total. The character/vehicle/animal numbers are owned by their tracks; only the environment side is measured here.');
    lines.push('');
    lines.push('## Quality claim and remaining limitations');
    lines.push('');
    lines.push('- Game-grade environment assets from CC0 scans/DEMs; no scan/photoreal or surveyed-accuracy claim is made.');
    lines.push('- Lighting is the authored sun/SH values plus one global prefiltered Studio Small 08 IBL pair (`public/assets/ibl/`, analytic gradient fallback); the scene-specific CC0 HDRIs are evidence-render references only and are not redistributed, and no per-scene IBL textures ship. Evidence stills use the recorded CC0 HDRIs. The runtime sun is inside the 5° gate; full authored-minus-measured azimuth/elevation errors:');
    for (const { scene, evidence } of scenes) {
        lines.push(`  - ${scene.id}: ${evidence.lighting.sunAligned.azimuthDeg}° azimuth / ${evidence.lighting.sunAligned.elevationDeg}° elevation.`);
    }
    lines.push(
        `- Terrain UV seam gate: max UV edge / (max world edge / tiling) must be ≤ 10 in every non-skirt band (zero violating faces). Per-scene measured non-skirt/skirt violations: ${scenes
            .map(({ scene, metrics }) => `${scene.id} ${metrics.terrain.uvSeams.nonSkirtViolatingFaces}/${metrics.terrain.uvSeams.skirtViolatingFaces}`)
            .join(', ')}.`
    );
    lines.push('- No LOD chains, colliders, runtime water surface or destruction; the shore preview water is Blender-only and excluded from promotion evidence.');
    lines.push('- Card canopies replace needle geometry on the four hero conifers and the background card trees; this is a real-time representation, not the scanned needle mesh.');
    lines.push('- Declared asset bounds are the inspector’s sampled world AABBs (flat axes padded by 1 mm). They are framing/pivot contracts, not collision hulls.');
    lines.push('- DEM posts are ~5 m (zoom 15); detail below that is procedural and disclosed per scene. The shore is a 5 m DEM beach with an authored waterline.');
    lines.push('- Visual inspection is quantitative only: terrain band/seam/UV gates, GLB metrics and render metadata were verified, but the stills were not eye-reviewed in the T69 run.');
    lines.push('- The evidence stills (12 PNGs) are not part of this bundle; they live in the authoring workspace and each SHA-256/byte count is recorded in `provenance.json` and the plan render evidence.');
    lines.push('');
    lines.push('## Verification');
    lines.push('');
    lines.push(`- Source workspace: \`${relativeToRepo(sourceWorkspace)}\` (read-only input; the pinned lock pins every source file).`);
    lines.push(`- Download lock: \`${lockRecord.path}\` (${lockRecord.bytes} bytes, SHA-256 \`${lockRecord.sha256}\`; ${lock.artifacts.length} artifacts). The lock is pinned in this checkout; \`packages/typecrate/cinematic/tools/environment-authoring/\` is currently untracked and will be tracked when the tool tree is promoted.`);
    lines.push(`- Sources manifest: \`${sourcesRecord.path}\` (${sourcesRecord.bytes} bytes, SHA-256 \`${sourcesRecord.sha256}\`).`);
    lines.push(`- Validation evidence: \`${summaryRecord.path}\` plus \`${relativeToRepo(join(sourceWorkspace, 'reports/validation.json'))}\`.`);
    lines.push(
        core === null
            ? '- cinematic-core validator: NOT RUN in this workspace (scratch harness missing). The plan records the exact command for the required external pass.'
            : `- cinematic-core validator: \`${core.output}\` — ${core.assets} assets, ${core.assemblies} assemblies, ${core.uris} URIs; every assembly resolved (${core.leaves} leaves total). Report: \`${core.report.path}\`.`
    );
    lines.push(`- Bundle command: \`yarn vite-node packages/typecrate/cinematic/tools/environment-authoring/build.ts --bundle --workspace ${relativeToRepo(workspace)} --source-workspace ${relativeToRepo(sourceWorkspace)}\`.`);
    lines.push('');
    return `${lines.join('\n')}\n`;
}

/** Machine provenance document (no wall-clock fields). */
function provenanceDocument(
    sourceWorkspace: string,
    bundleWorkspace: string,
    bundleRoot: string,
    scenes: SceneBundle[],
    lock: DownloadLock,
    lockRecord: FileRecord,
    sources: SourceManifest,
    sourcesRecord: FileRecord,
    demLock: DemLock,
    demRecord: FileRecord,
    summaryRecord: FileRecord,
    validationRecord: FileRecord,
    core: CoreResult | null,
    blender: { version: string; sha256: string; path: string } | null,
    policy: unknown,
    limitations: string[]
): Record<string, unknown> {
    const ids = uniqueSourceIds();
    const sceneRecords = scenes.map(({ scene, evidence, assembly, metrics, components }) => ({
        scene: scene.id,
        title: scene.title,
        anchor: scene.anchor,
        assemblyId: assembly.id,
        assemblyManifest: metrics.assemblyManifest,
        assembly: fileRecord(join(bundleRoot, BUNDLE_ASSEMBLIES, `${scene.id}.json`)),
        assetIds: metrics.assetIds,
        leaves: metrics.leaves,
        groups: metrics.groups,
        metrics,
        terrain: {
            sizeMeters: evidence.terrain.sizeMeters,
            resolution: evidence.terrain.resolution,
            datumMeters: evidence.terrain.datumMeters,
            sceneRangeMeters: evidence.terrain.sceneRangeMeters,
            absoluteDemRangeMeters: evidence.terrain.absoluteDemRangeMeters,
            projection: evidence.terrain.projection,
            bandBoundary: evidence.terrain.bandBoundary,
            materials: evidence.terrain.materials,
            bandStats: evidence.terrain.bandStats,
            bandTriangles: evidence.terrain.bandTriangles,
            uvSeams: evidence.terrain.uvSeams,
            skirtStats: evidence.terrain.skirtStats,
            slopeMetric: evidence.terrain.slopeMetric,
            gates: evidence.terrain.gates,
            seam: evidence.terrain.seam,
            waterLevelMeters: evidence.terrain.waterLevelMeters,
            waterSurfaceMeters: evidence.terrain.waterSurfaceMeters,
            heightmapSource: evidence.terrain.heightmapSource,
            heightmapLicence: evidence.terrain.heightmapLicence,
            heightmapTiles: evidence.terrain.heightmapTiles,
            proceduralDetailMeters: evidence.terrain.proceduralDetailMeters
        },
        lighting: evidence.lighting,
        textures: {
            shippedBytes: evidence.textures.shippedBytes,
            shippedVramBytes: evidence.textures.shippedVramBytes,
            uniqueVramBytes: evidence.textures.uniqueVramBytes,
            maxEdge: evidence.textures.maxEdge,
            duplicatesAcrossComponents: evidence.textures.duplicatesAcrossComponents,
            duplicatesVramBytes: evidence.textures.duplicatesVramBytes,
            duplicates: evidence.textures.duplicates,
            dedupPolicy: evidence.textures.dedupPolicy
        },
        trees: metrics.trees,
        animation: { groups: metrics.groups, defaultClips: [] as string[], note: 'No animation groups or default clips: environments are static assemblies.' },
        renderClaim: evidence.renderClaim,
        renders: evidence.renders.map((render) => ({ ...render, hdriPath: portablePath(render.hdriPath) })),
        components: components.map((component) => ({
            id: component.id,
            kind: component.kind,
            file: component.file,
            assetId: component.assetId,
            path: component.bundledPath,
            uri: component.uri,
            bytes: component.bytes,
            sha256: component.sha256,
            triangles: component.triangles,
            vertices: component.vertices,
            materials: component.materials,
            alphaModes: component.alphaModes,
            images: component.images,
            vramBytes: component.vramBytes,
            manifest: { source: component.manifestSource, bundled: component.manifestBundled, bytes: component.manifestBytes, sha256: component.manifestSha256 },
            uriRewrite: component.uriRewrite
        }))
    }));

    return {
        schema: BUNDLE_PROVENANCE_SCHEMA,
        note: 'Machine provenance for the bundled environment GLBs and manifests. No wall-clock fields: the document is a pure function of the source-workspace evidence/manifests/GLBs, the pinned lock and the recipes.',
        routing: {
            package: PACKAGE_ROOT,
            hiddenAssets: BUNDLE_LIBRARY_ASSETS,
            hiddenAssemblies: BUNDLE_LIBRARY_ASSEMBLIES,
            assemblies: BUNDLE_ASSEMBLIES,
            glbs: BUNDLE_ENVIRONMENTS,
            catalog: 'unchanged; component definitions never enter assets/catalog',
            legacy: LEGACY_ENVIRONMENT_ROOT
        },
        attribution: `${BUNDLE_ENVIRONMENTS}/ATTRIBUTION.md`,
        sourceWorkspace: relativeToRepo(sourceWorkspace),
        manifestCorrection: {
            reason: 'T57c emitted scene-subdirectory URIs; the promoted layout serves a flat public/assets/environments directory.',
            changedField: 'source.uri',
            records: scenes.flatMap(({ scene, components }) =>
                components.map((component) => ({ scene: scene.id, component: component.id, from: component.uriRewrite.from, to: component.uriRewrite.to }))
            )
        },
        inputs: {
            downloadLock: lockRecord,
            sources: sourcesRecord,
            demLock: demRecord,
            summary: summaryRecord,
            validation: validationRecord,
            sourceReports: scenes.map(({ scene }) => ({
                scene: scene.id,
                evidence: fileRecord(join(sourceWorkspace, 'out', scene.id, 'evidence', `${scene.id}.evidence.json`)),
                terrainAnalysis: fileRecord(join(sourceWorkspace, 'out', scene.id, 'reports', 'terrain.analysis.json')),
                ibl: fileRecord(join(sourceWorkspace, 'out', scene.id, 'reports', 'ibl.json')),
                render: fileRecord(join(sourceWorkspace, 'out', scene.id, 'renders', 'render.json'))
            }))
        },
        toolchain: {
            pipeline: 'packages/typecrate/cinematic/tools/environment-authoring/build.ts --bundle',
            bundleCommand: `yarn vite-node packages/typecrate/cinematic/tools/environment-authoring/build.ts --bundle --workspace ${relativeToRepo(bundleWorkspace)} --source-workspace ${relativeToRepo(sourceWorkspace)}`,
            blender: blender === null ? null : { version: blender.version, sha256: blender.sha256, path: portablePath(blender.path), redistributed: false },
            renderer: 'Blender Cycles CPU, 48 samples, 960x540, AgX; evidence-only stills (not bundled)',
            coreValidator: `cinematic-core parse_asset_json / parse_assembly_json / AssemblyLibrary / resolve_assembly via ${relativeToRepo(join(bundleWorkspace, 'schema-check'))}`
        },
        licences: {
            'CC0 1.0': {
                url: 'https://creativecommons.org/publicdomain/zero/1.0/',
                appliesTo: { models: ids.models, textures: ids.textures, hdris: ids.hdris },
                requirement: 'No attribution required; Poly Haven credits are retained voluntarily.',
                shareAlike: false
            },
            'CC-BY-4.0': {
                url: 'https://creativecommons.org/licenses/by/4.0/',
                appliesTo: { dem: demLock.source, tiles: demLock.tiles.length },
                attribution: 'Terrain: AWS Open Data terrain-tiles (Tilezen/Mapzen; SRTM NASA, USGS/GMTED, ETOPO1), licensed CC-BY-4.0, modified by bilinear resampling, datum shift and documented procedural micro-relief.',
                requirement: 'Attribution required; modifications disclosed. No share-alike.',
                shareAlike: false
            },
            'GPL-3.0-or-later': {
                url: 'https://www.blender.org/about/license/',
                appliesTo: { tool: 'Blender', redistributed: false },
                requirement: 'Build tooling only; the Blender binary is not redistributed with the bundle.'
            }
        },
        sources: {
            models: sources.models.map((model) => ({ id: model.id, resolution: model.resolution, polycount: model.polycount, authors: model.authors, page: `https://polyhaven.com/a/${model.id}`, files: lock.artifacts.filter((artifact) => artifact.asset === model.id).length, bytes: lock.artifacts.filter((artifact) => artifact.asset === model.id).reduce((total, artifact) => total + artifact.bytes, 0) })),
            textures: sources.textures.map((texture) => ({ id: texture.id, resolution: texture.resolution, maps: texture.files.map((file) => file.map), page: `https://polyhaven.com/a/${texture.id}`, files: texture.files.length, bytes: texture.files.reduce((total, file) => total + file.bytes, 0) })),
            hdris: sources.hdris.map((hdri) => ({ id: hdri.id, resolution: hdri.resolution, page: `https://polyhaven.com/a/${hdri.id}`, bytes: hdri.bytes })),
            dem: demLock,
            lockArtifacts: lock.artifacts
        },
        scenes: sceneRecords,
        checks: {
            bundleFiles: 'Every GLB and manifest is hash-checked after copy; the plan lists from/to/sha256/bytes for every file and the finished tree is re-walked against those rows.',
            manifestCorrection: 'Only source.uri changed (scene subdirectory -> flat environments directory); every rewritten manifest is re-validated by the TS mirror and cinematic-core.',
            uris: 'Every asset source.uri and every resolved leaf uri must point at a bundled GLB under bundle/public.',
            uvSeams: 'Every bundled terrain is re-measured from TEXCOORD_0: max UV edge / (max world edge / tiling) must be ≤10 in every non-skirt band with zero violating faces; the border skirt is reported under its own allowance. The T69 rebuild measures zero non-skirt and zero skirt violations in all three scenes (T57c had 85,061/45,763/159,054 non-skirt violations).',
            renderHashes: 'Every evidence PNG records sha256 and bytes in the source evidence, and the same values are repeated in this document and the plan render evidence; the stills are not bundled.',
            slopeMetric: 'The recipe band gates use averaged smooth vertex-normal slope (T56 metric); geometric face-normal slope and both below-20° counts are recorded per band.',
            core: core === null ? { status: 'not-run', reason: `scratch harness ${relativeToRepo(join(bundleWorkspace, 'schema-check'))} missing` } : { status: 'pass', report: core.report, assets: core.assets, assemblies: core.assemblies, uris: core.uris, leaves: core.leaves, resolved: core.resolved }
        },
        policy,
        limitations,
        promotion: {
            performed: false,
            plan: 'promotion-plan.json',
            note: 'T69 stops before copying any file into packages/typecrate/cinematic; promotion is an explicit separate step driven by the plan.'
        }
    };
}

/**
 * Entrypoint: write the complete bundle and return a summary for stdout.
 * Every write is forced under Temp by `assertInsideTemp`; the real package tree
 * is only ever READ (status/hashes for the plan).
 */
export function writePromotionBundle(options: BundleOptions, log: ReturnType<typeof import('./util').createLog>): BundleSummary {
    const workspace = assertInsideTemp(options.workspace);
    const sourceWorkspace = assertInsideTemp(options.sourceWorkspace ?? DEFAULT_SOURCE_WORKSPACE);
    const bundleRoot = assertInsideTemp(options.bundleDirectory ?? join(workspace, 'bundle'));

    // Rebuild from scratch: a stale file left over from an earlier scene set would make
    // a copy-the-tree installer install bytes the plan never mentions.
    rmSync(bundleRoot, { recursive: true, force: true });
    const libraryAssets = ensureDir(join(bundleRoot, BUNDLE_LIBRARY_ASSETS));
    const assemblies = ensureDir(join(bundleRoot, BUNDLE_ASSEMBLIES));
    const environments = ensureDir(join(bundleRoot, BUNDLE_ENVIRONMENTS));
    // Explicitly create (and leave empty) the hidden assembly channel: an environment
    // scene is a root, not a nested reusable assembly.
    ensureDir(join(bundleRoot, BUNDLE_LIBRARY_ASSEMBLIES));

    const lockPath = join(TOOL_ROOT, 'recipe', 'environment.download.lock.json');
    const lock = readJson<DownloadLock>(lockPath);
    assert(lock.schema === 'typecrate.environment-authoring.downloads/v1', `unsupported lock schema ${lock.schema}`);
    const lockRecord = fileRecord(lockPath);
    const sourcesPath = join(sourceWorkspace, 'reports', 'sources.json');
    const sources = readJson<SourceManifest>(sourcesPath);
    const sourcesRecord = fileRecord(sourcesPath);
    const demPath = join(sourceWorkspace, 'reports', 'dem-tiles.lock.json');
    const demRecord = fileRecord(demPath);
    const demLock = readJson<DemLock>(demPath);
    const summaryPath = join(sourceWorkspace, 'reports', 'environment-summary.json');
    const summaryRecord = fileRecord(summaryPath);
    const summary = readJson<{ validation?: { ok?: boolean }; runtimeVramPolicy?: unknown; limitations?: string[]; renderEvidence?: unknown }>(summaryPath);
    const validationPath = join(sourceWorkspace, 'reports', 'validation.json');
    const validationRecord = fileRecord(validationPath);
    const validation = readJson<{ ok?: boolean; failures?: string[] }>(validationPath);
    assert(validation.ok === true && (validation.failures ?? []).length === 0, `source workspace validation is not green: ${JSON.stringify(validation.failures ?? [])}`);
    assert(summary.validation?.ok !== false, 'source summary reports a failed validation');
    const runPath = join(sourceWorkspace, 'reports', 'run.json');
    const runReport = readJson<{ blender?: { version?: string; sha256?: string; path?: string } }>(runPath);
    const blender = runReport.blender?.version !== undefined && runReport.blender.sha256 !== undefined && runReport.blender.path !== undefined
        ? { version: runReport.blender.version, sha256: runReport.blender.sha256, path: runReport.blender.path }
        : null;
    const rustPath = join(sourceWorkspace, 'reports', 'rust-resolved.json');
    const rustResolved = existsSync(rustPath) ? readJson<{ scenes: Array<{ scene: string; leaves: number; assemblyBounds: { min: number[]; max: number[] }; terrainBounds: { min: number[]; max: number[] } }> }>(rustPath) : null;

    const entries: PlanEntry[] = [];
    const scenes = allScenes.map((scene) => collectScene(scene, sourceWorkspace, environments, libraryAssets, assemblies, entries));

    // ---- in-bundle URI/reference audit ---------------------------------------
    // `source.uri` is document-base relative; the document base of a served manifest
    // is the public root, which the bundle mirrors under `bundle/public`.
    const bundleUriBase = join(bundleRoot, 'public');
    const uriChecks: Array<{ manifest: string; uri: string; exists: boolean; bytes: number | null; sha256: string | null }> = [];
    for (const { components } of scenes) {
        for (const component of components) {
            const resolved = join(bundleUriBase, component.uri);
            const exists = existsSync(resolved);
            assert(exists, `${component.id}: asset URI ${component.uri} does not resolve inside the bundle`);
            assert(component.uri.endsWith(`/${component.file}`), `${component.id}: asset URI must name the bundled GLB`);
            const record = fileRecord(resolved);
            assert(record.sha256 === component.sha256, `${component.id}: bundled URI bytes do not match the component hash`);
            uriChecks.push({ manifest: `${BUNDLE_LIBRARY_ASSETS}/${component.id}.json`, uri: component.uri, exists, bytes: record.bytes, sha256: record.sha256 });
        }
    }
    const assetIds = new Set(scenes.flatMap((scene) => scene.assetIds));
    const assemblyChecks: Array<{ scene: string; manifest: string; id: string; components: number; assetIds: string[]; unresolved: string[]; groups: string[]; defaultClips: string[] }> = [];
    for (const { scene, assembly } of scenes) {
        const unresolved = assembly.components.map((component) => component.asset).filter((reference) => !assetIds.has(reference));
        assert(unresolved.length === 0, `${scene.id}: assembly references an asset not in the bundle: ${unresolved.join(', ')}`);
        assemblyChecks.push({
            scene: scene.id,
            manifest: `${BUNDLE_ASSEMBLIES}/${scene.id}.json`,
            id: assembly.id,
            components: assembly.components.length,
            assetIds: [...new Set(assembly.components.map((component) => component.asset))].sort(),
            unresolved,
            groups: [],
            defaultClips: []
        });
    }

    // ---- core validation -----------------------------------------------------
    // Run before attribution/provenance/plan so all three can cite the real result.
    const manifestPaths = [
        ...scenes.flatMap(({ components }) => components.map((component) => join(libraryAssets, `${component.id}.json`))),
        ...scenes.map(({ scene }) => join(assemblies, `${scene.id}.json`))
    ].sort();
    const core = runCoreValidation(workspace, bundleRoot, manifestPaths, log);
    if (core !== null) {
        // 34 component definitions, 3 scene roots and 34 asset URIs are the expected
        // environment totals; derive them so a future scene addition cannot silently
        // pass a stale hardcoded gate.
        const expectedAssets = scenes.reduce((total, scene) => total + scene.components.length, 0);
        const expectedAssemblies = scenes.length;
        assert(
            core.assets === expectedAssets && core.assemblies === expectedAssemblies && core.uris === expectedAssets,
            `core validator counts assets=${core.assets} assemblies=${core.assemblies} uris=${core.uris}, expected ${expectedAssets}/${expectedAssemblies}/${expectedAssets}`
        );
        const leafTotal = scenes.reduce((total, scene) => total + scene.metrics.leaves, 0);
        assert(core.leaves === leafTotal, `core validator leaves ${core.leaves} != expected ${leafTotal}`);
        for (const { scene, metrics } of scenes) {
            const resolved = core.resolved.find((entry) => entry.manifest.endsWith(`/${scene.id}.json`));
            assert(resolved !== undefined, `core validator did not resolve ${scene.id}`);
            assert(resolved.leaves === metrics.leaves, `core ${scene.id} leaves ${resolved.leaves} != ${metrics.leaves}`);
            assert(resolved.groups === 0, `core ${scene.id} groups ${resolved.groups} != 0`);
            for (let axis = 0; axis < 3; axis += 1) assert(resolved.size[axis] > 0, `core ${scene.id} degenerate bounds`);
            metrics.bounds = { min: resolved.bounds.min, max: resolved.bounds.max };
            metrics.size = resolved.size;
            const prior = rustResolved?.scenes.find((entry) => entry.scene === scene.id);
            if (prior !== undefined) {
                for (let axis = 0; axis < 3; axis += 1) {
                    assert(Math.abs(prior.assemblyBounds.min[axis] - resolved.bounds.min[axis]) <= 0.01, `core ${scene.id} min[${axis}] ${resolved.bounds.min[axis]} != T57c rust ${prior.assemblyBounds.min[axis]}`);
                    assert(Math.abs(prior.assemblyBounds.max[axis] - resolved.bounds.max[axis]) <= 0.01, `core ${scene.id} max[${axis}] ${resolved.bounds.max[axis]} != T57c rust ${prior.assemblyBounds.max[axis]}`);
                }
            }
        }
    } else {
        log('WARNING core validator not run', { harness: `${relativeToRepo(join(workspace, 'schema-check'))} (missing)` });
    }

    // ---- attribution + provenance -------------------------------------------
    const limitations = [
        ...(summary.limitations ?? []),
        'The 12 evidence PNGs are not bundled; their paths, hashes and claims stay in the authoring workspace and are recorded in provenance.json.',
        'Only source.uri was corrected on the asset manifests (scene subdirectory -> flat public/assets/environments). All other manifest fields are the source-workspace definitions (T57c recipe, rebuilt T69 geometry).',
        'No runtime animation/groups exist in the assemblies; groups=0, default clips = none.',
        'Declared component bounds are the inspector sampled world AABBs (flat axes padded by 1 mm); they are framing/pivot contracts, not collision hulls.',
        'The shore evidence stills contain a Blender-only preview water plane marked previewWater/excluded-blender-preview; it is not shipped geometry and no water surface ships.'
    ];
    const attributionPath = join(environments, 'ATTRIBUTION.md');
    // The document records the executed core result; write it after the core run.
    writeFileSync(
        attributionPath,
        attributionMarkdown(sourceWorkspace, workspace, scenes, lock, lockRecord, sources, sourcesRecord, demLock, demRecord, summaryRecord, core, blender)
    );
    recordEntry(entries, attributionPath, `${TARGET_ENVIRONMENTS}/ATTRIBUTION.md`, 'attribution', null);

    const provenancePath = join(environments, 'provenance.json');
    writeJson(
        provenancePath,
        provenanceDocument(
            sourceWorkspace,
            workspace,
            bundleRoot,
            scenes,
            lock,
            lockRecord,
            sources,
            sourcesRecord,
            demLock,
            demRecord,
            summaryRecord,
            validationRecord,
            core,
            blender,
            summary.runtimeVramPolicy ?? null,
            limitations
        )
    );
    recordEntry(entries, provenancePath, `${TARGET_ENVIRONMENTS}/provenance.json`, 'provenance', null);

    // ---- bundle hash audit ---------------------------------------------------
    // Walk the finished tree and prove each file except the plan matches exactly one
    // entry (and vice versa). This is the "all bundled files hash-checked" gate.
    const shipped = bundleFiles(bundleRoot).map(relativeToRepo);
    for (const entry of entries) {
        assert(shipped.includes(entry.from), `bundle entry missing from disk: ${entry.from}`);
        const record = fileRecord(join(REPO_ROOT, entry.from));
        assert(record.bytes === entry.bytes && record.sha256 === entry.sha256, `bundle hash drifted for ${entry.from}`);
    }
    const nonPlanFiles = shipped.filter((path) => path !== relativeToRepo(join(bundleRoot, 'promotion-plan.json')));
    assert(nonPlanFiles.length === entries.length, `bundle has ${nonPlanFiles.length} files but ${entries.length} plan entries`);
    assert(new Set(nonPlanFiles).size === nonPlanFiles.length, 'bundle contains duplicate file paths');
    assert(readdirSync(join(bundleRoot, BUNDLE_LIBRARY_ASSEMBLIES)).length === 0, 'hidden assembly-library directory must stay empty');

    // ---- id-collision / removal scan ----------------------------------------
    const installedScan = existingManifests();
    const installed = installedScan.records;
    const planned: InstalledManifest[] = [
        ...scenes.flatMap(({ components }) =>
            components.map((component) => ({ path: `${TARGET_LIBRARY_ASSETS}/${component.id}.json`, id: component.assetId, schema: 'cinematic.asset/v1', kind: 'asset' as const }))
        ),
        ...scenes.map(({ scene, assembly }) => ({ path: `${TARGET_ASSEMBLIES}/${scene.id}.json`, id: assembly.id, schema: 'cinematic.assembly/v1', kind: 'assembly' as const }))
    ];
    const collisions = planned.flatMap((entry) =>
        installed
            .filter((existing) => existing.id === entry.id && existing.path !== entry.path)
            .map((existing) => ({ id: entry.id, planned: entry.path, existing: existing.path, existingKind: existing.kind }))
    );

    // No environment content exists in the real tree today. The scan still expands
    // every legacy/target pattern per component/scene so a future promotion can prove
    // `remove` is not merely an unexamined empty array.
    const removePatterns = [
        { pattern: `${TARGET_CATALOG}/<component>.json`, reason: 'component definitions must stay hidden; a visible catalog row is wrong' },
        { pattern: `${TARGET_LIBRARY_ASSETS}/<component>.json`, reason: 'hidden definition slot (a present file is a replace row, not a remove)' },
        { pattern: `${TARGET_ENVIRONMENTS}/<component>.glb`, reason: 'served GLB slot (a present file is a replace row, not a remove)' },
        { pattern: `${LEGACY_ENVIRONMENT_ROOT}/<scene>/<component>.glb`, reason: 'T57c scene-subdirectory URI tree; not the promoted layout' },
        { pattern: `${TARGET_CATALOG}/<scene>.json`, reason: 'a scene root must never be a visible single-asset catalog row' },
        { pattern: `${TARGET_ASSEMBLIES}/<scene>.json`, reason: 'assembly root slot (a present file is a replace row, not a remove)' },
        { pattern: `${TARGET_LIBRARY_ASSEMBLIES}/<scene>.json`, reason: 'environment scenes are user-facing roots, not nested library assemblies' }
    ];
    const components = scenes.flatMap(({ scene, components: list }) => list.map((component) => ({ scene: scene.id, component: component.id, file: component.file })));
    // One row per DISTINCT target path: scene-level patterns would otherwise repeat
    // the same path once per component (34 identical rows per scene pattern).
    const removeScan = [
        ...new Map(
            removePatterns
                .flatMap((entry) =>
                    components.map(({ scene, component, file }) => {
                        const path = entry.pattern.replace('<component>', component).replace('<scene>', scene).replace('<component>.glb', file);
                        return { ...entry, scene, component, path, present: presentTarget(path) };
                    })
                )
                .map((entry) => [entry.path, entry])
        ).values()
    ];
    const installTargets = new Set(entries.map((entry) => entry.to));
    const remove = removeScan.filter((entry) => entry.present && !installTargets.has(entry.path));
    const keep = [
        `${TARGET_CATALOG}/boombox.json`,
        `${TARGET_CATALOG}/rigged-figure.json`,
        `${TARGET_CATALOG}/scarlet-knight.json`,
        `${TARGET_CATALOG}/scarlet-knight-armour.json`,
        `${TARGET_CATALOG}/scarlet-knight-body.json`,
        `${TARGET_CATALOG}/scarlet-knight-head.json`,
        `${PACKAGE_ROOT}/models/people`,
        `${PACKAGE_ROOT}/models`,
        `${PACKAGE_ROOT}/assets/example.asset.json`,
        `${PACKAGE_ROOT}/public/assets/people`,
        `${PACKAGE_ROOT}/public/assets/animals`,
        `${PACKAGE_ROOT}/public/assets/vehicles`
    ].map((target) => ({ to: target, present: presentTarget(target) }));

    // ---- plan ----------------------------------------------------------------
    const installRows = entries.filter((entry) => entry.action === 'install');
    const replaceRows = entries.filter((entry) => entry.action === 'replace');
    const unchangedRows = entries.filter((entry) => entry.action === 'unchanged');
    const totalBytes = entries.reduce((total, entry) => total + entry.bytes, 0);
    const sourceFingerprint = sha256Text(
        stableJson({
            lock: lockRecord.sha256,
            sources: sourcesRecord.sha256,
            summary: summaryRecord.sha256,
            scenes: scenes.map(({ scene, assembly, components: list }) => ({
                scene: scene.id,
                assembly: fileRecord(join(assemblies, `${scene.id}.json`)).sha256,
                assemblyId: assembly.id,
                components: list.map((component) => ({ id: component.id, sha256: component.sha256, manifest: component.manifestSha256 }))
            }))
        })
    );

    const planPath = join(bundleRoot, 'promotion-plan.json');
    writeJson(planPath, {
        schema: BUNDLE_PLAN_SCHEMA,
        sourceFingerprint,
        determinism: 'No wall-clock fields. Lists follow recipe/component order; re-running --bundle on unchanged inputs reproduces identical bytes.',
        bundle: {
            root: relativeToRepo(bundleRoot),
            files: entries.length,
            bytes: totalBytes,
            note: 'Every file is laid out bundle/<package-relative target>; the `from` column is repo-relative and `to` prepends packages/typecrate/cinematic, so an installer copies by the rows and needs no hand-editing. promotion-plan.json itself is metadata, not an install row.'
        },
        placement: {
            decision: 'scene-rooted identity assemblies; terrain first identity component; component definitions hidden in assets/library/assets',
            assetRoot: { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1] },
            assemblyRoot: { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1], controllable: true },
            componentTransform: { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1] },
            terrainComponent: {
                role: 'first identity leaf in every scene assembly',
                note: 'The terrain is one component per scene, not a prop instance; removing it would make the assembly a prop-only leaf set and exclude the ground from the resolved bounds.'
            },
            componentLeaves: scenes.map(({ scene, metrics }) => ({ scene: scene.id, leaves: metrics.leaves, terrain: 1, props: metrics.leaves - 1 })),
            routing: {
                hiddenAssets: TARGET_LIBRARY_ASSETS,
                hiddenAssemblies: TARGET_LIBRARY_ASSEMBLIES,
                assemblies: TARGET_ASSEMBLIES,
                glbs: TARGET_ENVIRONMENTS,
                catalog: `${TARGET_CATALOG} (unchanged; no component manifest is placed there)`,
                legacy: `${LEGACY_ENVIRONMENT_ROOT} (not used; removal scan)`
            },
            libraryAssemblies: {
                files: [] as string[],
                reason: 'Each environment scene is a user-facing root; there is no reusable nested environment sub-assembly, so the hidden assembly-library directory stays empty.'
            },
            rationale:
                'The T57c scene frame is X east / Y up / Z north in metres with the terrain centred on the identity root. The assembly root is the scene placement handle and carries no offset; prop transforms are already resolved in that frame. Component definitions are hidden so 34 GLBs do not become 34 catalog rows; the three assembly roots provide exactly one visible row per scene.'
        },
        ids: {
            assets: scenes.flatMap(({ components: list }) => list.map((component) => component.assetId)),
            assemblies: scenes.map(({ assembly }) => assembly.id)
        },
        idCollisions: collisions,
        collisionScan: {
            scope: installedScan.scope,
            checked: installed,
            planned,
            decision:
                collisions.length === 0
                    ? 'No planned asset/assembly id exists in any checked cinematic.asset/v1, cinematic.assembly/v1 or cinematic.model/v1 manifest; every row is install/replace at its intended slot.'
                    : 'Resolve the listed collisions before promotion; an id must never resolve to two paths.'
        },
        install: installRows,
        replace: replaceRows,
        unchanged: unchangedRows,
        remove,
        removeScan,
        keep,
        metrics: scenes.map(({ metrics }) => metrics),
        verification: {
            assetManifests: scenes.reduce((total, { components: list }) => total + list.length, 0),
            assemblyManifests: scenes.length,
            glbFiles: scenes.reduce((total, { components: list }) => total + list.length, 0),
            uriBase: `${relativeToRepo(bundleUriBase)} (document-base-relative, same rule the served public root uses)`,
            bundleUris: uriChecks,
            assemblies: core === null
                ? assemblyChecks
                : assemblyChecks.map((check) => {
                      const resolved = core.resolved.find((entry) => entry.manifest.endsWith(`/${check.scene}.json`));
                      return { ...check, leaves: resolved?.leaves ?? null, groups: resolved?.groups ?? null, bounds: resolved?.bounds ?? null, size: resolved?.size ?? null, defaultClips: [] as string[] };
                  }),
            hashAudit: {
                files: entries.length,
                bytes: totalBytes,
                method: 'fileRecord re-hash of every entry; the finished bundle tree is walked and must match the entry set exactly (promotion-plan.json excluded).',
                passed: true
            },
            uvSeamGate: scenes.map(({ scene, metrics }) => ({
                scene: scene.id,
                metric: metrics.terrain.uvSeams.metric,
                ratioThreshold: metrics.terrain.uvSeams.ratioThreshold,
                nonSkirtViolatingFaces: metrics.terrain.uvSeams.nonSkirtViolatingFaces,
                skirtViolatingFaces: metrics.terrain.uvSeams.skirtViolatingFaces,
                skirtMaxViolatingFaces: metrics.terrain.uvSeams.skirtMaxViolatingFaces,
                bands: metrics.terrain.uvSeams.bands
            })),
            slopeMetric: scenes.map(({ scene, metrics }) => ({
                scene: scene.id,
                definition: metrics.terrain.slopeMetric,
                bandStats: metrics.terrain.bandStats.map((band) => ({
                    material: band.material,
                    skirt: band.skirt,
                    triangles: band.triangles,
                    facesBelow20DegSmooth: band.facesBelow20DegSmooth,
                    facesBelow20DegGeometric: band.facesBelow20DegGeometric,
                    p10SlopeDeg: band.p10SlopeDeg,
                    p50SlopeDeg: band.p50SlopeDeg,
                    p10GeomSlopeDeg: band.p10GeomSlopeDeg,
                    p50GeomSlopeDeg: band.p50GeomSlopeDeg
                }))
            })),
            renderStills: scenes.flatMap(({ scene, evidence }) =>
                evidence.renders.map((render) => ({ scene: scene.id, file: render.file, label: render.label, kind: render.kind, previewWater: render.previewWater, promotionUse: render.promotionUse, bytes: render.bytes, sha256: render.sha256 }))
            ),
            coreValidator: {
                required: true,
                harness: `${relativeToRepo(join(workspace, 'schema-check'))} (scratch crate wrapping cinematic-core parse/register/resolve + in-bundle URI resolution)`,
                command: `cargo run --offline --quiet --manifest-path ${relativeToRepo(join(workspace, 'schema-check'))}/Cargo.toml -- --uri-base ${relativeToRepo(bundleUriBase)} ${BUNDLE_LIBRARY_ASSETS}/*.json ${BUNDLE_ASSEMBLIES}/*.json`,
                evidence: core === null ? null : core.report.path,
                result:
                    core === null
                        ? 'NOT RUN — scratch harness missing'
                        : `PASS: ${core.assets} assets, ${core.assemblies} assemblies, ${core.uris} URIs, ${core.leaves} resolved leaves; every assembly resolved with non-degenerate bounds`,
                resolved: core === null ? [] : core.resolved,
                note: 'Authoritative cinematic-core parse/register/resolve pass. The bundle generator rewrote source.uri and re-validated every manifest; this pass confirms the exact installed bytes.'
            },
            renderEvidence: scenes.map(({ scene, evidence }) => ({
                scene: scene.id,
                sourceWorkspace: relativeToRepo(sourceWorkspace),
                renderReport: `${relativeToRepo(sourceWorkspace)}/out/${scene.id}/renders/render.json`,
                claim: evidence.renderClaim.text,
                stills: evidence.renders.map((render) => ({ file: render.file, label: render.label, kind: render.kind, eyeMeters: render.eyeMeters, distanceMeters: render.distanceMeters, previewWater: render.previewWater, promotionUse: render.promotionUse, hdriPath: portablePath(render.hdriPath), sha256: render.sha256, bytes: render.bytes }))
            }))
        },
        manualSteps: [
            'Install with the install/replace/unchanged rows above; `from` is repo-relative inside the bundle and `to` is the repo-relative install target.',
            'Do NOT copy promotion-plan.json into the package; it is bundle metadata.',
            'Register the dashboard globs (hidden assets under assets/library/assets, assembly roots under assets/assemblies, GLBs under public/assets/environments) in the runtime/catalog track; this bundle performs no app wiring.',
            'Update shipped-set/catalog tests in the runtime/catalog track (that file is not modified here).',
            'No `--promote` mode exists for environments: this plan is the only promotion path.',
            'Keep the existing people/animals/vehicles/fixtures untouched; the keep list records what this bundle does not own.',
            'The bundle keeps the original T57c evidence in the source workspace; copy it to the promotion record only if the release process requires it, and never into public/.',
            'The authoring tool tree packages/typecrate/cinematic/tools/environment-authoring/** is currently UNTRACKED in this checkout (T69 finding 3). Promotion must add that tree together with the pinned lock file, or re-pin the lock in the promotion record; this bundle only installs content.'
        ]
    });

    return {
        root: relativeToRepo(bundleRoot),
        plan: relativeToRepo(planPath),
        files: entries.length,
        bytes: totalBytes,
        assets: scenes.reduce((total, { components: list }) => total + list.length, 0),
        assemblies: scenes.length,
        glbs: scenes.reduce((total, { components: list }) => total + list.length, 0),
        scenes: scenes.map(({ metrics }) => metrics)
    };
}
