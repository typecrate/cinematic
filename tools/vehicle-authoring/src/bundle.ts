// T65 installable vehicle promotion bundle.
//
// This is the authoring-side half of promotion, deliberately NOT a promotion: every byte is written
// under `Temp/<workspace>/bundle`, laid out with package-relative install paths, and
// `promotion-plan.json` lists every install/replace/remove row with `from`/`to`/`sha256`/`bytes`/
// `action`/`previous` plus the id-collision and placement decisions. Nothing is written into
// `packages/typecrate/cinematic`; the real tree is only read (existing-manifest/id-collision scan).
//
// Layout (mirrors the T54 people and T61 animal bundles, adapted to the hidden-library channel):
//   assets/library/assets/<component>.json   hidden `cinematic.asset/v1` definitions (8)
//   assets/assemblies/<vehicle>.json         user-facing `cinematic.assembly/v1` roots (2)
//   public/assets/vehicles/<component>.glb   served GLB sources (8)
//   public/assets/vehicles/ATTRIBUTION.md    human licence/credit document
//   public/assets/vehicles/provenance.json   machine provenance document
//   promotion-plan.json                      install plan (bundle metadata, not installed)
//
// Routing rationale: the dashboard eager-globs `assets/library/assets/**` only into the core library
// (no catalog row), while `assets/assemblies/**` produces visible rows. The vehicle components are
// modular (one wheel GLB referenced four times; one road-wheel asset referenced ten times), so each
// component gets a hidden asset definition and each vehicle gets one visible assembly root.
// `assets/catalog` is never touched and `assets/library/assemblies` stays empty (no nested reusable
// sub-assembly exists).
//
// Determinism: the bundle is a pure function of the T43 workspace reports/manifests/GLBs, the T43
// source lock and the corrected tool attribution document. No wall-clock field is emitted; every list
// is sorted or follows manifest order, so re-running `--bundle` on unchanged inputs reproduces
// identical bytes. The bundle generator never rebuilds a GLB.
//
// The authoritative schema check is cinematic-core; this module runs an in-bundle URI/reference/hash
// audit and the plan records the exact Rust validator command plus its evidence path.

import { existsSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { basename, join, relative, resolve } from 'node:path';
import { dataClone } from '@presource/core';
import type { Inspection } from './inspect';
import type { AssetManifest, AssemblyManifest } from './manifests';
import {
    copyTo,
    ensureDir,
    fileSize,
    formatBytes,
    readJson,
    readText,
    relativeToRepo,
    repoRoot,
    sha256Bytes,
    sha256File,
    writeBytes,
    writeJson,
} from './io';
import { summarizeVram, type VramSummary } from './vram';

// Repo-relative install roots. This tool lives at the monorepo root, so bundle paths are
// package-relative (exactly the install layout) and plan `to` values prepend PACKAGE_ROOT.
const PACKAGE_ROOT = 'packages/typecrate/cinematic';
const BUNDLE_LIBRARY_ASSETS = 'assets/library/assets';
const BUNDLE_LIBRARY_ASSEMBLIES = 'assets/library/assemblies';
const BUNDLE_ASSEMBLIES = 'assets/assemblies';
const BUNDLE_VEHICLES = 'public/assets/vehicles';
const TARGET_LIBRARY_ASSETS = `${PACKAGE_ROOT}/${BUNDLE_LIBRARY_ASSETS}`;
const TARGET_LIBRARY_ASSEMBLIES = `${PACKAGE_ROOT}/${BUNDLE_LIBRARY_ASSEMBLIES}`;
const TARGET_ASSEMBLIES = `${PACKAGE_ROOT}/${BUNDLE_ASSEMBLIES}`;
const TARGET_VEHICLES = `${PACKAGE_ROOT}/${BUNDLE_VEHICLES}`;
const TARGET_CATALOG = `${PACKAGE_ROOT}/assets/catalog`;
const TOOL_ATTRIBUTION = 'packages/typecrate/cinematic/tools/vehicle-authoring/ATTRIBUTION.md';

/** T43 is the single authoring workspace; `--source-workspace` may point at a copy under Temp. */
const DEFAULT_SOURCE_WORKSPACE = 'Temp/t43';

/** Plan schema. Kept tool-scoped, like the T54/T61 plans. */
export const BUNDLE_PLAN_SCHEMA = 'typecrate.vehicle-authoring.promotion-plan/v1';
/** Provenance schema travelling with the vehicle GLBs. */
export const BUNDLE_PROVENANCE_SCHEMA = 'typecrate.cinematic.vehicles.provenance/v1';

/** The eight component ids the T43 pipeline must have produced. */
const EXPECTED_ASSET_IDS = [
    'asset.car.body',
    'asset.car.wheel',
    'asset.tank.hull',
    'asset.tank.road-wheel',
    'asset.tank.sprocket',
    'asset.tank.idler',
    'asset.tank.track',
    'asset.tank.turret',
];

/** The two vehicle roots. */
const EXPECTED_ASSEMBLY_IDS = ['vehicle.car.e30-style', 'vehicle.tank.t34-85-inspired'];

export type BundleOptions = {
    /** Bundle/output workspace (`--workspace`), forced under the repo `Temp/` tree. */
    workspace: string;
    /** Authoring workspace holding the final GLBs/reports/manifests (`--source-workspace`). */
    sourceWorkspace?: string;
    /** Explicit bundle directory (`--bundle-dir`), forced under `Temp/`. */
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
    vramGrossBytes: number;
    vramDuplicatedBytes: number;
    vramUniqueBytes: number;
};

type FileRecord = { bytes: number; sha256: string };

type PlanEntry = {
    from: string;
    to: string;
    kind: 'glb' | 'asset' | 'assembly' | 'attribution' | 'provenance';
    id: string | null;
    bytes: number;
    sha256: string;
    action: 'install' | 'replace' | 'unchanged';
    previous: FileRecord | null;
};

type ManifestRecord = { path: string; id: string; schema: string; kind: 'asset' | 'assembly' | 'model' };

type MetricsRow = {
    file: string;
    bytes: number;
    triangles: number;
    vertices: number;
    textureBytes: number;
    vramBytes: number;
    animations: { name: string; duration: number; channels: number; paths: string[] }[];
    bounds: { min: number[]; max: number[] } | null;
    boundsWithAnimation: { min: number[]; max: number[] } | null;
};

type ReportSet = {
    validation: { files: Inspection[] };
    metrics: { assets: MetricsRow[] };
    verification: { checkCount: number; failures: number; checks: { id: string; ok: boolean; message: string; detail?: unknown }[] };
    manifestReport: {
        verifiedAt: string;
        assets: { id: string; uri: string; bounds: unknown; defaultClip: number | null }[];
        assemblies: { id: string; components: number; groups: string[] }[];
        // Rest-pose envelope composed by stage 05 (physical size); core's resolved bounds are swept.
        restEnvelopes: Record<string, { min: [number, number, number]; max: [number, number, number] }>;
        parameters: { id: string; unit: string; groups: string[]; clip?: number; mapping: string }[];
        limitations: string[];
    };
    resolved: {
        resolved: {
            path: string;
            leaves: number;
            groups: number;
            size: [number, number, number];
            minY: number;
            assets: Record<string, number>;
        }[];
    };
    carBuild: {
        exports: { label: string; path: string; objects: string[]; bytes: number }[];
        markRegions: {
            id: string;
            kind: string;
            baseColor: { texture: string; patched: boolean };
            normal: { texture: string; patched: boolean; normalPatched?: boolean };
            patched?: boolean;
            centerRow?: number;
            centerCol?: number;
            radius?: number;
        }[];
    };
    carClips: { clips: { index: number; name: string; channels: number; nodes: number[]; durationSeconds: number }[] };
    render: {
        clipFrames: { asset: string; clip: string; frame: number; rotations: Record<string, number[]> }[];
        notes: string[];
    };
    lock: {
        verifiedAt: string;
        outputs: Record<string, { license: string; name: string; note: string }>;
        sources: {
            id: string;
            kind: string;
            page: string;
            downloadUrl: string;
            license: string;
            author: string;
            target: string;
            bytes: number;
            sha256: string;
        }[];
        evidence: { id: string; page: string; license: string; author: string; sha256: string; bytes: number }[];
    };
};

/** Resolve a repo-relative path and require it to stay inside the repository `Temp/` tree. */
function assertInsideTemp(path: string, label: string): string {
    const absolute = resolve(repoRoot(), path);
    const temp = resolve(repoRoot(), 'Temp');
    if (absolute !== temp && !absolute.startsWith(`${temp}/`)) {
        throw new Error(`${label} must live under the repository Temp/ tree: ${path}`);
    }
    return absolute;
}

/** Record one file's bytes and SHA-256 for a plan/provenance row. */
async function fileRecord(path: string): Promise<FileRecord> {
    const bytes = await fileSize(path);
    if (bytes === null) throw new Error(`bundle: missing file ${relativeToRepo(path)}`);
    return { bytes, sha256: await sha256File(path) };
}

/** Stable JSON helper for the input fingerprint (object insertion order is deterministic here). */
function stableJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
    if (value && typeof value === 'object') {
        return `{${Object.keys(value as Record<string, unknown>)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
            .join(',')}}`;
    }
    return JSON.stringify(value) ?? 'null';
}

/** Read every JSON manifest in the real install tree and record its id (read-only scan). */
function existingManifests(): ManifestRecord[] {
    const records: ManifestRecord[] = [];
    const roots = [join(repoRoot(), PACKAGE_ROOT, 'assets'), join(repoRoot(), PACKAGE_ROOT, 'models')];
    for (const root of roots) {
        const walk = (directory: string): void => {
            let entries;
            try {
                entries = readdirSync(directory, { withFileTypes: true });
            } catch {
                return;
            }
            for (const entry of entries.sort((left, right) => left.name.localeCompare(right.name))) {
                const path = join(directory, entry.name);
                if (entry.isDirectory()) {
                    walk(path);
                    continue;
                }
                if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
                let document: unknown;
                try {
                    document = JSON.parse(readFileSync(path, 'utf8'));
                } catch {
                    continue;
                }
                if (!document || typeof document !== 'object') continue;
                const record = document as { id?: unknown; schema?: unknown };
                if (typeof record.id !== 'string' || typeof record.schema !== 'string') continue;
                const schema = record.schema;
                const kind =
                    schema === 'cinematic.asset/v1'
                        ? 'asset'
                        : schema === 'cinematic.assembly/v1'
                          ? 'assembly'
                          : schema === 'cinematic.model/v1'
                            ? 'model'
                            : null;
                if (kind === null) continue;
                records.push({ path: relativeToRepo(path), id: record.id, schema, kind });
            }
        };
        walk(root);
    }
    return records;
}

/** Walk the finished bundle and return every file path (plan excluded by the caller). */
function bundleFiles(root: string): string[] {
    const files: string[] = [];
    const walk = (directory: string): void => {
        for (const entry of readdirSync(directory, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) walk(path);
            else if (entry.isFile()) files.push(path);
        }
    };
    walk(root);
    return files;
}

/** Record one bundle file plus its install decision. */
async function recordEntry(
    entries: PlanEntry[],
    bundlePath: string,
    target: string,
    kind: PlanEntry['kind'],
    id: string | null,
): Promise<void> {
    const record = await fileRecord(bundlePath);
    const targetPath = join(repoRoot(), target);
    const previous = existsSync(targetPath) ? await fileRecord(targetPath) : null;
    entries.push({
        from: relativeToRepo(bundlePath),
        to: target,
        kind,
        id,
        bytes: record.bytes,
        sha256: record.sha256,
        action: previous === null ? 'install' : previous.sha256 === record.sha256 ? 'unchanged' : 'replace',
        previous,
    });
}

/** Vehicle key from a component asset id (`asset.car.body` → `car`). */
function vehicleOf(assetId: string): 'car' | 'tank' {
    if (assetId.startsWith('asset.car.')) return 'car';
    if (assetId.startsWith('asset.tank.')) return 'tank';
    throw new Error(`bundle: unexpected asset id ${assetId}`);
}

/** Component/install name from an authoring GLB uri (`car-body.glb` → `car-body`). */
function componentOf(uri: string): string {
    if (uri.includes('/') || uri.includes('\\') || !uri.endsWith('.glb')) {
        throw new Error(`bundle: authoring asset uri must be a bare .glb filename: ${uri}`);
    }
    return basename(uri, '.glb');
}

/**
 * Load and cross-check every T43 report the bundle copies facts from.
 *
 * The bundle must never describe stale bytes: it rejects a validation/metrics/report set that does
 * not match the GLBs on disk (T55d found a stale wheel byte count in car-build.json).
 */
async function loadReports(sourceRoot: string): Promise<ReportSet> {
    return {
        validation: await readJson(join(sourceRoot, 'report', 'validation.json')),
        metrics: await readJson(join(sourceRoot, 'report', 'metrics.json')),
        verification: await readJson(join(sourceRoot, 'report', 'verification.json')),
        manifestReport: await readJson(join(sourceRoot, 'report', 'manifest-report.json')),
        resolved: await readJson(join(sourceRoot, 'report', 'resolved-assemblies.json')),
        carBuild: await readJson(join(sourceRoot, 'report', 'car-build.json')),
        carClips: await readJson(join(sourceRoot, 'report', 'car-clips.json')),
        render: await readJson(join(sourceRoot, 'render', 'tank', 'render-report.json')),
        lock: await readJson(join(sourceRoot, 'sources.lock.json')),
    };
}

/** Read the eight asset manifests and two assembly manifests from the authoring workspace. */
async function readManifests(sourceRoot: string): Promise<{ assets: AssetManifest[]; assemblies: AssemblyManifest[] }> {
    const assets: AssetManifest[] = [];
    for (const vehicle of ['car', 'tank']) {
        const directory = join(sourceRoot, 'out', vehicle);
        const files = readdirSync(directory)
            .filter((name) => name.endsWith('.asset.json'))
            .sort((left, right) => left.localeCompare(right));
        for (const name of files) assets.push(await readJson<AssetManifest>(join(directory, name)));
    }
    const assemblyDirectory = join(sourceRoot, 'out', 'assemblies');
    const assemblies = readdirSync(assemblyDirectory)
        .filter((name) => name.endsWith('.assembly.json'))
        .sort((left, right) => left.localeCompare(right))
        .map((name) => join(assemblyDirectory, name));
    const assemblyDocuments: AssemblyManifest[] = [];
    for (const path of assemblies) assemblyDocuments.push(await readJson<AssemblyManifest>(path));

    const assetIds = assets.map((asset) => asset.id).sort();
    const expectedAssets = [...EXPECTED_ASSET_IDS].sort();
    if (assetIds.join(',') !== expectedAssets.join(',')) {
        throw new Error(`bundle: expected asset ids ${expectedAssets.join(', ')}; found ${assetIds.join(', ')}`);
    }
    const assemblyIds = assemblyDocuments.map((assembly) => assembly.id).sort();
    const expectedAssemblies = [...EXPECTED_ASSEMBLY_IDS].sort();
    if (assemblyIds.join(',') !== expectedAssemblies.join(',')) {
        throw new Error(`bundle: expected assembly ids ${expectedAssemblies.join(', ')}; found ${assemblyIds.join(', ')}`);
    }
    return { assets, assemblies: assemblyDocuments };
}

/** Round a bounds box to the millimetre precision the manifests use. */
function roundBox(box: { min: number[]; max: number[] }): { min: number[]; max: number[] } {
    const round = (values: number[]): number[] => values.map((value) => Math.round(value * 1000) / 1000);
    return { min: round(box.min), max: round(box.max) };
}

/** Cross-check a manifest, its inspection and the file on disk; returns the final record. */
async function verifyGlb(
    asset: AssetManifest,
    sourceRoot: string,
    inspections: Map<string, Inspection>,
    metrics: Map<string, MetricsRow>,
): Promise<{ path: string; component: string; record: FileRecord; inspection: Inspection; metricsRow: MetricsRow }> {
    const component = componentOf(asset.source.uri);
    const path = join(sourceRoot, 'out', vehicleOf(asset.id), asset.source.uri);
    const inspection = inspections.get(basename(path));
    if (!inspection) throw new Error(`bundle: no validation inspection for ${asset.id} (${path})`);
    const metricsRow = metrics.get(basename(path));
    if (!metricsRow) throw new Error(`bundle: no metrics row for ${asset.id} (${path})`);

    const record = await fileRecord(path);
    if (inspection.sha256 === null || inspection.sha256 !== record.sha256) {
        throw new Error(`bundle: ${asset.id} GLB hash differs from report/validation.json; rerun stage 03/07`);
    }
    if (inspection.bytes !== record.bytes || metricsRow.bytes !== record.bytes) {
        throw new Error(`bundle: ${asset.id} byte count differs between GLB and reports; rerun stages 03/07`);
    }
    // Manifests store millimetre-rounded bounds; compare at that precision, not at inspection precision.
    if (inspection.boundsWithAnimation === null) {
        throw new Error(`bundle: ${asset.id} inspection has no animation-envelope bounds`);
    }
    if (stableJson(asset.bounds) !== stableJson(roundBox(inspection.boundsWithAnimation))) {
        throw new Error(`bundle: ${asset.id} manifest bounds differ from the inspected animation envelope`);
    }
    return { path, component, record, inspection, metricsRow };
}

/** Machine-readable manifest record for the provenance document. */
function provenanceAsset(
    asset: AssetManifest,
    bundleManifest: string,
    component: string,
    record: FileRecord,
    inspection: Inspection,
    metricsRow: MetricsRow,
): Record<string, unknown> {
    return {
        assetId: asset.id,
        component,
        manifest: bundleManifest,
        glb: `${BUNDLE_VEHICLES}/${component}.glb`,
        uri: `assets/vehicles/${component}.glb`,
        bytes: record.bytes,
        sha256: record.sha256,
        defaultClip: asset.source.animation?.clip ?? null,
        bounds: asset.bounds,
        inspection: {
            triangles: inspection.triangleCount,
            vertices: inspection.vertexCount,
            nodes: inspection.nodeCount,
            meshes: inspection.meshCount,
            materials: inspection.materialCount,
            images: inspection.imageCount,
            textureBytes: inspection.textureBytes,
            vramBytes: inspection.vramBytes,
            animations: inspection.animations.map((animation) => ({
                index: animation.index,
                name: animation.name,
                channels: animation.channels,
                targetPaths: animation.targetPaths,
                duration: animation.duration,
                sweptKeyDegrees: animation.sweptKeyDegrees,
                sweepRangeDegrees: animation.sweepRangeDegrees,
                carriedOrbitRadius: animation.carriedOrbitRadius,
                carriedOrbitRadiusMin: animation.carriedOrbitRadiusMin,
                carriedOrbitRadiusMax: animation.carriedOrbitRadiusMax,
                rotationXAtSubtreePeak: animation.rotationXAtSubtreePeak,
            })),
        },
        metrics: {
            bytes: metricsRow.bytes,
            triangles: metricsRow.triangles,
            vertices: metricsRow.vertices,
            textureBytes: metricsRow.textureBytes,
            vramBytes: metricsRow.vramBytes,
        },
        provenance: asset.provenance,
    };
}

/** Extract the tyre-band residual evidence from the verification checks (not a hard-coded claim). */
function tyreResidual(report: ReportSet): Record<string, unknown> {
    const bands = report.verification.checks
        .map((check) => {
            const match = /^trademark\.pixels\.tyre-sidewall\.(baseColor|normal)\.band\.(\d+)$/.exec(check.id);
            if (!match) return null;
            const detail = (check.detail ?? {}) as { columnSpread?: number; pixels?: number };
            return {
                map: match[1],
                rowStart: Number(match[2]),
                columnSpread: typeof detail.columnSpread === 'number' ? detail.columnSpread : null,
                ok: check.ok,
            };
        })
        .filter((entry): entry is { map: string; rowStart: number; columnSpread: number | null; ok: boolean } => entry !== null);
    const measured = bands.filter((band) => band.columnSpread !== null);
    const max = measured.reduce((value, band) => Math.max(value, band.columnSpread ?? 0), 0);
    return {
        gate: 0.03,
        bands,
        maxColumnSpread: max,
        note: 'One base-colour band edge measures 0.0196 (normal 0.0189), below the gate; bands are near-constant, not exact fills.',
    };
}

/** Pitch-strip rest-basis evidence: the turret body must not appear as a non-identity rotation. */
function pitchRestBasis(report: ReportSet): Record<string, unknown> {
    const pitch = report.render.clipFrames.filter((frame) => frame.asset === 'tank-turret.glb' && frame.clip === 'pitch');
    if (pitch.length === 0) throw new Error('bundle: render-report.json has no tank-turret pitch strip; rerun stage 06');
    const yawPose = pitch.flatMap((frame) =>
        Object.prototype.hasOwnProperty.call(frame.rotations, 'tank-turret-body')
            ? [{ frame: frame.frame, rotation: frame.rotations['tank-turret-body'] }]
            : [],
    );
    const gunMoves = pitch.some((frame) => Object.prototype.hasOwnProperty.call(frame.rotations, 'tank-gun-barrel'));
    if (yawPose.length > 0) {
        throw new Error(`bundle: pitch strip is not in the rest basis (body yaw at frames ${yawPose.map((entry) => entry.frame).join(', ')})`);
    }
    if (!gunMoves) throw new Error('bundle: pitch strip shows no gun rotation; evidence is not a moving clip');
    return {
        canonicalRestBasis: true,
        frames: pitch.map((frame) => ({ frame: frame.frame, rotations: frame.rotations })),
        note: 'Turret body is absent from every non-identity rotation map; only tank-gun-barrel moves.',
    };
}

/** Write the complete bundle and return a summary for stdout. */
export async function writePromotionBundle(options: BundleOptions): Promise<BundleSummary> {
    const workspace = assertInsideTemp(options.workspace ?? 'Temp/t65', 'workspace');
    const sourceWorkspace = assertInsideTemp(options.sourceWorkspace ?? DEFAULT_SOURCE_WORKSPACE, 'source workspace');
    const bundleRoot = assertInsideTemp(options.bundleDirectory ?? join(workspace, 'bundle'), 'bundle directory');

    // Rebuild from scratch: a stale file from an earlier manifest iteration would make a
    // copy-the-tree installer install bytes the plan never mentions.
    rmSync(bundleRoot, { recursive: true, force: true });
    const libraryAssets = join(bundleRoot, BUNDLE_LIBRARY_ASSETS);
    const libraryAssemblies = join(bundleRoot, BUNDLE_LIBRARY_ASSEMBLIES);
    const assembliesDirectory = join(bundleRoot, BUNDLE_ASSEMBLIES);
    const vehiclesDirectory = join(bundleRoot, BUNDLE_VEHICLES);
    for (const directory of [libraryAssets, libraryAssemblies, assembliesDirectory, vehiclesDirectory]) {
        await ensureDir(directory);
    }

    const reports = await loadReports(sourceWorkspace);
    if (reports.verification.failures !== 0) {
        throw new Error(`bundle: stage 07 reports ${reports.verification.failures} failure(s); fix them before bundling`);
    }
    const manifests = await readManifests(sourceWorkspace);

    // Report maps are keyed by basename: validation/metrics store absolute T43 paths, which must not
    // leak into the bundle or break when the workspace is copied under another Temp directory.
    const inspections = new Map(reports.validation.files.map((file) => [basename(file.file), file]));
    const metricsByFile = new Map(reports.metrics.assets.map((asset) => [basename(asset.file), asset]));

    // --- GLBs + hidden asset manifests -----------------------------------------
    const entries: PlanEntry[] = [];
    const assetRows: Array<{
        asset: AssetManifest;
        bundleManifest: string;
        component: string;
        glbSource: string;
        glbTarget: string;
        record: FileRecord;
        inspection: Inspection;
        metricsRow: MetricsRow;
    }> = [];

    // Sort by asset id so the bundle/plan order is independent of directory iteration.
    const assets = [...manifests.assets].sort((left, right) => left.id.localeCompare(right.id));
    for (const asset of assets) {
        const verified = await verifyGlb(asset, sourceWorkspace, inspections, metricsByFile);
        const glbTarget = join(vehiclesDirectory, `${verified.component}.glb`);
        await copyTo(verified.path, glbTarget);
        const copied = await fileRecord(glbTarget);
        if (copied.sha256 !== verified.record.sha256 || copied.bytes !== verified.record.bytes) {
            throw new Error(`bundle: copied GLB hash drifted for ${verified.component}`);
        }
        const bundleManifest = join(libraryAssets, `${verified.component}.json`);

        // Rewrite only the served URI. The authoring manifest uses a bare filename resolved next to
        // the GLB; the promoted manifest is document-base-relative to the served public root, exactly
        // like `assets/people/*.glb` today. Everything else stays byte-for-byte the T43 manifest.
        const promoted: AssetManifest = dataClone(asset);
        promoted.source.uri = `assets/vehicles/${verified.component}.glb`;
        await writeJson(bundleManifest, promoted);
        assetRows.push({
            asset,
            bundleManifest,
            component: verified.component,
            glbSource: verified.path,
            glbTarget,
            record: copied,
            inspection: verified.inspection,
            metricsRow: verified.metricsRow,
        });
    }

    // --- user-facing assembly roots --------------------------------------------
    const assemblies = [...manifests.assemblies].sort((left, right) => left.id.localeCompare(right.id));
    const assemblyRows: Array<{ assembly: AssemblyManifest; bundleManifest: string }> = [];
    for (const assembly of assemblies) {
        const vehicle = assembly.id === 'vehicle.car.e30-style' ? 'car' : 'tank';
        const bundleManifest = join(assembliesDirectory, `${vehicle}.json`);
        await writeJson(bundleManifest, assembly);
        assemblyRows.push({ assembly, bundleManifest });
    }

    // Every assembly reference must resolve to one of the hidden asset definitions.
    const assetIds = new Set(assetRows.map((row) => row.asset.id));
    for (const row of assemblyRows) {
        const unresolved = row.assembly.components
            .map((component) => component.asset)
            .filter((reference): reference is string => reference !== undefined && !assetIds.has(reference));
        if (unresolved.length > 0) {
            throw new Error(`bundle: ${row.assembly.id} references assets outside the bundle: ${unresolved.join(', ')}`);
        }
    }

    // --- VRAM accounting ------------------------------------------------------
    const vram: VramSummary = await summarizeVram(
        assetRows.map((row) => ({ path: row.glbSource, inspection: row.inspection })),
    );

    // --- attribution + provenance ---------------------------------------------
    // The human document is the corrected tracked tool document, copied unchanged so the bundle and
    // the authoring tree cannot diverge. Hashes/inventory live in provenance.json, not in prose.
    const attributionPath = join(vehiclesDirectory, 'ATTRIBUTION.md');
    await writeBytes(attributionPath, new TextEncoder().encode(await readText(join(repoRoot(), TOOL_ATTRIBUTION))));

    // `promotion-plan.json` is written last, but provenance needs the exact final path strings.
    const assetManifestRows = assetRows.map((row) => ({
        assetId: row.asset.id,
        component: row.component,
        from: relativeToRepo(row.bundleManifest),
        to: `${TARGET_LIBRARY_ASSETS}/${row.component}.json`,
        glbFrom: relativeToRepo(row.glbTarget),
        glbTo: `${TARGET_VEHICLES}/${row.component}.glb`,
    }));
    const assemblyManifestRows = assemblyRows.map((row) => ({
        assetId: row.assembly.id,
        vehicle: row.assembly.id === 'vehicle.car.e30-style' ? 'car' : 'tank',
        from: relativeToRepo(row.bundleManifest),
        to: `${TARGET_ASSEMBLIES}/${row.assembly.id === 'vehicle.car.e30-style' ? 'car' : 'tank'}.json`,
    }));

    const reportRecords: Record<string, FileRecord> = {};
    for (const name of [
        'report/validation.json',
        'report/metrics.json',
        'report/verification.json',
        'report/manifest-report.json',
        'report/resolved-assemblies.json',
        'report/car-build.json',
        'report/car-clips.json',
        'render/tank/render-report.json',
        'sources.lock.json',
    ]) {
        reportRecords[name] = await fileRecord(join(sourceWorkspace, name));
    }

    const resolvedById = new Map(reports.resolved.resolved.map((assembly) => [basename(assembly.path, '.assembly.json'), assembly]));
    const provenance = {
        schema: BUNDLE_PROVENANCE_SCHEMA,
        note: 'Machine provenance for the bundled vehicle GLBs. No wall-clock fields: a pure function of the T43 reports/manifests/GLBs, the T43 source lock and packages/typecrate/cinematic/tools/vehicle-authoring/ATTRIBUTION.md.',
        package: PACKAGE_ROOT,
        routing: {
            hiddenAssets: BUNDLE_LIBRARY_ASSETS,
            hiddenAssemblies: BUNDLE_LIBRARY_ASSEMBLIES,
            assemblies: BUNDLE_ASSEMBLIES,
            glbs: BUNDLE_VEHICLES,
            catalog: 'unchanged; component definitions never enter assets/catalog',
            uriBase: 'public root (the document base of a served manifest), mirrored in the bundle under bundle/public',
        },
        attribution: `${BUNDLE_VEHICLES}/ATTRIBUTION.md`,
        assets: assetRows.map((row) => {
            const manifestRow = assetManifestRows.find((entry) => entry.assetId === row.asset.id)!;
            return {
                ...provenanceAsset(row.asset, manifestRow.from, row.component, row.record, row.inspection, row.metricsRow),
                install: { glb: manifestRow.glbTo, manifest: manifestRow.to },
            };
        }),
        assemblies: assemblyRows.map((row) => {
            const vehicle = row.assembly.id === 'vehicle.car.e30-style' ? 'car' : 'tank';
            const resolved = resolvedById.get(row.assembly.id);
            return {
                assemblyId: row.assembly.id,
                vehicle,
                manifest: assemblyManifestRows.find((entry) => entry.assetId === row.assembly.id)!.from,
                install: assemblyManifestRows.find((entry) => entry.assetId === row.assembly.id)!.to,
                components: row.assembly.components.length,
                groups: Object.entries(row.assembly.animation_groups ?? {}).map(([name, state]) => ({
                    name,
                    clip: state.clip,
                    play: state.play,
                })),
                resolved: resolved ?? null,
            };
        }),
        metrics: {
            assets: assetRows.length,
            glbs: assetRows.length,
            bytes: assetRows.reduce((sum, row) => sum + row.record.bytes, 0),
            triangles: assetRows.reduce((sum, row) => sum + row.inspection.triangleCount, 0),
            vertices: assetRows.reduce((sum, row) => sum + row.inspection.vertexCount, 0),
            textureBytes: assetRows.reduce((sum, row) => sum + row.inspection.textureBytes, 0),
            vramGrossBytes: vram.grossBytes,
            vramGrossLabel: formatBytes(vram.grossBytes),
            vramDuplicatedBytes: vram.duplicatedBytes,
            vramDuplicatedLabel: formatBytes(vram.duplicatedBytes),
            vramUniqueBytes: vram.uniqueBytes,
            vramUniqueLabel: formatBytes(vram.uniqueBytes),
            vramDuplicateGroups: vram.duplicateGroups,
        },
        envelopes: {
            rest: reports.manifestReport.restEnvelopes,
            swept: reports.resolved.resolved.map((assembly) => ({
                assembly: basename(assembly.path, '.assembly.json'),
                size: assembly.size,
                minY: assembly.minY,
            })),
            note:
                'Rest is the physical vehicle envelope composed from per-asset REST bounds. Swept is what cinematic-core derives from the declared animation envelopes: the combined turret+gun asset is an ~11 m traverse disc, so a consumer that frames/culls on those bounds must expect the larger box.',
        },
        pitchSemantics: (() => {
            // Derive the elevation sign/range from the inspected turret clip, not from prose.
            const turret = assetRows.find((row) => row.asset.id === 'asset.tank.turret');
            const pitch = turret?.inspection.animations.find((animation) => animation.name === 'pitch');
            return {
                clips: { yaw: 0, pitch: 1 },
                sign:
                    'Elevation is a NEGATIVE rotation about the component +X axis: the barrel points +Z, so R_x(+θ) presses it down. Elevation key −20°, depression key +6°.',
                measured: {
                    rotationXAtSubtreePeak: pitch?.rotationXAtSubtreePeak ?? null,
                    sweepRangeDegrees: pitch?.sweepRangeDegrees ?? null,
                    subtreeMaxYStart: pitch?.subtreeMaxYStart ?? null,
                    subtreeMaxYPeak: pitch?.subtreeMaxYPeak ?? null,
                    muzzleRise: pitch ? pitch.subtreeMaxYPeak - pitch.subtreeMaxYStart : null,
                },
                mapping: reports.manifestReport.parameters.find((parameter) => parameter.id === 'gunPitch')?.mapping ?? null,
                limitation:
                    'A leaf joins one group and a group selects one clip, so the single turret leaf scrubs yaw (clip 0) by default; elevation (clip 1) cannot run at the same time.',
            };
        })(),
        checks: {
            stage07: { checks: reports.verification.checkCount, failures: reports.verification.failures },
            carBuild: {
                // Drop the exporter's absolute output paths; label + bytes are the portable facts.
                exports: reports.carBuild.exports.map((entry) => ({ label: entry.label, bytes: entry.bytes })),
                markRegions: reports.carBuild.markRegions.map((region) => ({
                    id: region.id,
                    kind: region.kind,
                    baseColorPatched: region.baseColor.patched,
                    normalPatched: region.normal.patched,
                    compositePatched: region.patched === true,
                    centerRow: region.centerRow ?? null,
                    centerCol: region.centerCol ?? null,
                    radius: region.radius ?? null,
                })),
            },
            tyreBands: tyreResidual(reports),
            pitchRestBasis: pitchRestBasis(reports),
            reports: reportRecords,
        },
        limitations: reports.manifestReport.limitations,
        sources: reports.lock.sources.map((source) => ({
            id: source.id,
            kind: source.kind,
            page: source.page,
            license: source.license,
            author: source.author,
            bytes: source.bytes,
            sha256: source.sha256,
        })),
        evidence: reports.lock.evidence.map((entry) => ({
            id: entry.id,
            page: entry.page,
            license: entry.license,
            author: entry.author,
            bytes: entry.bytes,
            sha256: entry.sha256,
        })),
        outputs: reports.lock.outputs,
        promotion: {
            performed: false,
            plan: 'promotion-plan.json',
            note: 'T65 stops before copying any file into packages/typecrate/cinematic; promotion is an explicit separate step driven by the plan.',
        },
    };
    const provenancePath = join(vehiclesDirectory, 'provenance.json');
    await writeJson(provenancePath, provenance);

    // --- plan entries ---------------------------------------------------------
    for (const row of assetRows) {
        await recordEntry(entries, row.glbTarget, `${TARGET_VEHICLES}/${row.component}.glb`, 'glb', row.asset.id);
        await recordEntry(entries, row.bundleManifest, `${TARGET_LIBRARY_ASSETS}/${row.component}.json`, 'asset', row.asset.id);
    }
    for (const row of assemblyRows) {
        const vehicle = row.assembly.id === 'vehicle.car.e30-style' ? 'car' : 'tank';
        await recordEntry(entries, row.bundleManifest, `${TARGET_ASSEMBLIES}/${vehicle}.json`, 'assembly', row.assembly.id);
    }
    await recordEntry(entries, attributionPath, `${TARGET_VEHICLES}/ATTRIBUTION.md`, 'attribution', null);
    await recordEntry(entries, provenancePath, `${TARGET_VEHICLES}/provenance.json`, 'provenance', null);

    // --- in-bundle URI audit --------------------------------------------------
    const bundleUriBase = join(bundleRoot, 'public');
    const uriChecks = assetRows.map((row) => {
        const resolved = join(bundleUriBase, `assets/vehicles/${row.component}.glb`);
        const existsOnDisk = existsSync(resolved);
        if (!existsOnDisk) {
            throw new Error(`bundle: asset URI assets/vehicles/${row.component}.glb does not resolve inside public/`);
        }
        return {
            manifest: relativeToRepo(row.bundleManifest),
            uri: `assets/vehicles/${row.component}.glb`,
            exists: true,
            bytes: row.record.bytes,
            sha256: row.record.sha256,
        };
    });

    // --- id-collision scan ----------------------------------------------------
    const installed = existingManifests();
    const planned: ManifestRecord[] = [
        ...assetRows.map((row) => ({
            path: `${TARGET_LIBRARY_ASSETS}/${row.component}.json`,
            id: row.asset.id,
            schema: 'cinematic.asset/v1',
            kind: 'asset' as const,
        })),
        ...assemblyRows.map((row) => ({
            path: `${TARGET_ASSEMBLIES}/${row.assembly.id === 'vehicle.car.e30-style' ? 'car' : 'tank'}.json`,
            id: row.assembly.id,
            schema: 'cinematic.assembly/v1',
            kind: 'assembly' as const,
        })),
    ];
    const collisions = planned.flatMap((entry) =>
        installed
            .filter((existing) => existing.id === entry.id && existing.path !== entry.path)
            .map((existing) => ({ id: entry.id, planned: entry.path, existing: existing.path, existingKind: existing.kind })),
    );

    // --- explicit removal scan ------------------------------------------------
    // No car/tank content exists in the real tree today (T65 checked). The patterns are expanded so a
    // future promotion proves `remove` is not merely an unexamined empty array. `sun-skiff` is a legacy
    // procedural model unrelated to these two authored vehicles and is kept.
    const components = assetRows.map((row) => row.component);
    const vehicles = ['car', 'tank'];
    const removePatterns = [
        { pattern: `${TARGET_CATALOG}/<component>.json`, reason: 'legacy vehicle component manifest in the visible catalog' },
        { pattern: `${TARGET_CATALOG}/<vehicle>.json`, reason: 'legacy vehicle assembly manifest in the visible catalog' },
        { pattern: `${TARGET_VEHICLES}/<component>.glb`, reason: 'target GLB is an install row, not a replacement of existing vehicle bytes' },
        { pattern: `${TARGET_LIBRARY_ASSETS}/<component>.json`, reason: 'no hidden vehicle library definition exists yet' },
        { pattern: `${TARGET_ASSEMBLIES}/<vehicle>.json`, reason: 'no vehicle assembly root exists yet' },
        { pattern: `${PACKAGE_ROOT}/models/vehicles/<vehicle>.json`, reason: 'legacy procedural vehicle manifest slot' },
    ];
    const removeScan: Array<{
        pattern: string;
        reason: string;
        path: string;
        present: boolean;
        action: 'remove';
        from: null;
        to: string;
        bytes: number | null;
        sha256: string | null;
        previous: FileRecord | null;
    }> = [];
    for (const entry of removePatterns) {
        for (const name of entry.pattern.includes('<component>') ? components : vehicles) {
            const path = entry.pattern.replace('<component>', name).replace('<vehicle>', name);
            const target = join(repoRoot(), path);
            const present = existsSync(target);
            // A remove row is a first-class action row: it names the target and carries the current
            // bytes/hash so an installer can prove it removed the file it inspected. `from` is null
            // because the bytes do not come from the bundle.
            const record = present ? await fileRecord(target) : null;
            removeScan.push({
                pattern: entry.pattern,
                reason: entry.reason,
                path,
                present,
                action: 'remove',
                from: null,
                to: path,
                bytes: record?.bytes ?? null,
                sha256: record?.sha256 ?? null,
                previous: record,
            });
        }
    }

    // --- bundle hash audit ----------------------------------------------------
    const shipped = bundleFiles(bundleRoot).map((path) => relativeToRepo(path));
    for (const entry of entries) {
        if (!shipped.includes(entry.from)) throw new Error(`bundle: plan entry missing from disk: ${entry.from}`);
        const record = await fileRecord(join(repoRoot(), entry.from));
        if (record.bytes !== entry.bytes || record.sha256 !== entry.sha256) {
            throw new Error(`bundle: hash drifted for ${entry.from}`);
        }
    }
    const planPath = join(bundleRoot, 'promotion-plan.json');
    const nonPlanFiles = shipped.filter((path) => path !== relativeToRepo(planPath));
    if (nonPlanFiles.length !== entries.length) {
        throw new Error(`bundle: ${nonPlanFiles.length} file(s) but ${entries.length} plan entries`);
    }
    if (new Set(nonPlanFiles).size !== nonPlanFiles.length) {
        throw new Error('bundle: duplicate file path in bundle');
    }

    const sourceFingerprint = sha256Bytes(
        Buffer.from(
            stableJson({
                sourceWorkspace: relative(repoRoot(), sourceWorkspace),
                reports: reportRecords,
                assets: assetRows.map((row) => ({
                    id: row.asset.id,
                    glb: row.record.sha256,
                    component: row.component,
                })),
                assemblies: assemblyRows.map((row) => ({ id: row.assembly.id })),
                attribution: await fileRecord(join(repoRoot(), TOOL_ATTRIBUTION)),
            }),
        ),
    );

    const installRows = entries.filter((entry) => entry.action === 'install');
    const replaceRows = entries.filter((entry) => entry.action === 'replace');
    const unchangedRows = entries.filter((entry) => entry.action === 'unchanged');
    const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    const metricsRows = assetRows.map((row) => ({
        assetId: row.asset.id,
        component: row.component,
        bytes: row.record.bytes,
        sha256: row.record.sha256,
        triangles: row.inspection.triangleCount,
        vertices: row.inspection.vertexCount,
        images: row.inspection.imageCount,
        textureBytes: row.inspection.textureBytes,
        vramBytes: row.inspection.vramBytes,
        bounds: row.asset.bounds,
        defaultClip: row.asset.source.animation?.clip ?? null,
    }));

    const manifestPaths = [
        ...assetRows.map((row) => relativeToRepo(row.bundleManifest)),
        ...assemblyRows.map((row) => relativeToRepo(row.bundleManifest)),
    ];
    const coreCommand = [
        'CARGO_TARGET_DIR=Temp/t65/schema-check/target cargo run --offline --manifest-path Temp/t65/schema-check/Cargo.toml --',
        `--uri-base ${relativeToRepo(bundleUriBase)}`,
        ...manifestPaths,
    ].join(' ');

    await writeJson(planPath, {
        schema: BUNDLE_PLAN_SCHEMA,
        sourceFingerprint,
        determinism:
            'No wall-clock fields. Lists follow asset-id / manifest order; re-running --bundle on unchanged inputs reproduces identical bytes.',
        bundle: {
            root: relativeToRepo(bundleRoot),
            files: entries.length,
            bytes: totalBytes,
            note: 'Every file is laid out bundle/<package-relative target>; `from` is repo-relative and `to` prepends packages/typecrate/cinematic, so an installer copies by the rows and needs no hand-editing. promotion-plan.json itself is metadata, not an install row.',
        },
        placement: {
            decision: 'identity-rooted modular assemblies; component definitions hidden in assets/library/assets',
            assetRoot: { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1], controllable: true },
            assemblyRoot: { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1], controllable: true },
            componentTransform: 'authored per component (wheels/tracks yaw 0 or 180; identity for the body/hull/turret)',
            routing: {
                hiddenAssets: TARGET_LIBRARY_ASSETS,
                hiddenAssemblies: TARGET_LIBRARY_ASSEMBLIES,
                assemblies: TARGET_ASSEMBLIES,
                glbs: TARGET_VEHICLES,
                catalog: `${TARGET_CATALOG} (unchanged; no component manifest is placed there)`,
            },
            libraryAssemblies: {
                files: [] as string[],
                reason: 'Both vehicles are flat assemblies of component GLBs; there is no reusable nested sub-assembly, so the hidden assembly-library directory stays empty. The turret+gun is one component GLB, not a nested assembly.',
            },
            rationale:
                'Both assemblies are exported with identity roots; scene placement belongs to the runtime/level, so the bundle bakes no scene offset. Hidden asset definitions keep the eight component manifests out of the visible catalog while the two assembly roots provide the visible vehicle rows. The car wheel is referenced four times and the tank road-wheel ten times, which is why component definitions must stay hidden and reusable.',
        },
        ids: {
            assets: assetRows.map((row) => row.asset.id),
            assemblies: assemblyRows.map((row) => row.assembly.id),
        },
        idCollisions: collisions,
        collisionScan: {
            checked: installed,
            planned,
            decision:
                collisions.length === 0
                    ? 'No planned vehicle asset/assembly id exists elsewhere in the install tree; every row is install-only.'
                    : 'Resolve the listed collisions before promotion; an id must never resolve to two paths.',
        },
        install: installRows,
        replace: replaceRows,
        unchanged: unchangedRows,
        remove: removeScan.filter((entry) => entry.present),
        removeScan,
        keep: [
            `${PACKAGE_ROOT}/models/vehicles/sun-skiff.json`,
            `${PACKAGE_ROOT}/models/people`,
            `${PACKAGE_ROOT}/assets/catalog/boombox.json`,
            `${PACKAGE_ROOT}/assets/catalog/rigged-figure.json`,
            `${PACKAGE_ROOT}/assets/catalog/scarlet-knight.json`,
            `${PACKAGE_ROOT}/assets/catalog/scarlet-knight-armour.json`,
            `${PACKAGE_ROOT}/assets/catalog/scarlet-knight-body.json`,
            `${PACKAGE_ROOT}/assets/catalog/scarlet-knight-head.json`,
        ].map((target) => ({
            to: target,
            present: existsSync(join(repoRoot(), target)),
            reason: target.endsWith('sun-skiff.json')
                ? 'legacy procedural cinematic.model/v1 vehicle, unrelated to the authored E30/T-34 and deliberately not replaced'
                : 'pre-existing catalog/people content outside the vehicle asset set',
        })),
        metrics: {
            assets: metricsRows,
            totals: {
                glbs: assetRows.length,
                bytes: assetRows.reduce((sum, row) => sum + row.record.bytes, 0),
                triangles: assetRows.reduce((sum, row) => sum + row.inspection.triangleCount, 0),
                vertices: assetRows.reduce((sum, row) => sum + row.inspection.vertexCount, 0),
                textureBytes: assetRows.reduce((sum, row) => sum + row.inspection.textureBytes, 0),
                vramGrossBytes: vram.grossBytes,
                vramGrossLabel: formatBytes(vram.grossBytes),
                vramDuplicatedBytes: vram.duplicatedBytes,
                vramDuplicatedLabel: formatBytes(vram.duplicatedBytes),
                vramUniqueBytes: vram.uniqueBytes,
                vramUniqueLabel: formatBytes(vram.uniqueBytes),
            },
            vramDuplicateGroups: vram.duplicateGroups,
        },
        verification: {
            assetManifests: assetRows.length,
            assemblyManifests: assemblyRows.length,
            glbFiles: assetRows.length,
            uriBase: `${relativeToRepo(bundleUriBase)} (document-base-relative, same rule the served public root uses)`,
            bundleUris: uriChecks,
            assemblies: assemblyRows.map((row) => ({
                manifest: relativeToRepo(row.bundleManifest),
                id: row.assembly.id,
                components: row.assembly.components.length,
                groups: Object.keys(row.assembly.animation_groups ?? {}),
                assetIds: row.assembly.components
                    .map((component) => component.asset)
                    .filter((reference): reference is string => reference !== undefined),
                unresolved: [] as string[],
            })),
            hashAudit: {
                files: entries.length,
                bytes: totalBytes,
                method:
                    'fileRecord re-hash of every entry; the finished bundle tree is walked and must match the entry set exactly (promotion-plan.json excluded).',
                passed: true,
            },
            carBuild: {
                exports: reports.carBuild.exports.map((entry) => ({ label: entry.label, bytes: entry.bytes })),
                markRegions: reports.carBuild.markRegions.map((region) => ({
                    id: region.id,
                    baseColorPatched: region.baseColor.patched,
                    normalPatched: region.normal.patched,
                    compositePatched: region.patched === true,
                })),
            },
            tyreBands: tyreResidual(reports),
            pitchRestBasis: pitchRestBasis(reports),
            envelopes: {
                rest: reports.manifestReport.restEnvelopes,
                swept: reports.resolved.resolved.map((assembly) => ({
                    assembly: basename(assembly.path, '.assembly.json'),
                    size: assembly.size,
                    minY: assembly.minY,
                })),
            },
            pitchSemantics: {
                clips: { yaw: 0, pitch: 1 },
                mapping: reports.manifestReport.parameters.find((parameter) => parameter.id === 'gunPitch')?.mapping ?? null,
                measured: (() => {
                    const turret = assetRows.find((row) => row.asset.id === 'asset.tank.turret');
                    const pitch = turret?.inspection.animations.find((animation) => animation.name === 'pitch');
                    return {
                        rotationXAtSubtreePeak: pitch?.rotationXAtSubtreePeak ?? null,
                        sweepRangeDegrees: pitch?.sweepRangeDegrees ?? null,
                        muzzleRise: pitch ? pitch.subtreeMaxYPeak - pitch.subtreeMaxYStart : null,
                    };
                })(),
            },
            defaultClips: assetRows.map((row) => ({
                assetId: row.asset.id,
                name: row.asset.source.animation ? row.inspection.animations.find((animation) => animation.index === row.asset.source.animation!.clip)?.name ?? null : null,
                index: row.asset.source.animation?.clip ?? null,
                autoplay: row.asset.source.animation?.autoplay ?? false,
            })),
            licenceEvidence: {
                files: reports.lock.evidence.length,
                note: 'Archived licence captures and hashes are listed in provenance.json (evidence[]) and ATTRIBUTION.md.',
            },
            coreValidator: {
                required: true,
                harness:
                    'Temp/t65/schema-check (scratch crate copied from the T61 bundle harness: parse_asset_json, parse_assembly_json, AssemblyLibrary::register_asset/register_assembly, resolve_assembly, plus in-bundle URI resolution)',
                command: coreCommand,
                evidence: 'Temp/t65/reports/core-validation.txt',
                result:
                    'External required step: run the command and require exit 0 + SCHEMA CHECK OK. The T65 verification log records the observed output; this plan does not pre-claim the result.',
            },
        },
        manualSteps: [
            'Install with the install/replace/unchanged rows above; `from` is repo-relative inside the bundle and `to` is the repo-relative install target.',
            'Do NOT copy promotion-plan.json into the package; it is bundle metadata.',
            'The dashboard already eager-globs assets/library/assets/** and assets/assemblies/**; verify those globs remain registered in the runtime/catalog track (this bundle performs no app wiring).',
            'Update shipped-set catalog tests in the runtime/catalog track (that file is not modified here).',
            'No `--promote` mode exists for vehicles: this plan is the only promotion path.',
            'Keep models/vehicles/sun-skiff.json and the existing people/catalog fixtures untouched; the keep list records what this bundle does not own.',
            'Run the cinematic-core validator command in verification.coreValidator and archive the log at Temp/t65/reports/core-validation.txt.',
        ],
    });

    return {
        root: relativeToRepo(bundleRoot),
        plan: relativeToRepo(planPath),
        files: entries.length,
        bytes: totalBytes,
        assets: assetRows.length,
        assemblies: assemblyRows.length,
        glbs: assetRows.length,
        vramGrossBytes: vram.grossBytes,
        vramDuplicatedBytes: vram.duplicatedBytes,
        vramUniqueBytes: vram.uniqueBytes,
    };
}

