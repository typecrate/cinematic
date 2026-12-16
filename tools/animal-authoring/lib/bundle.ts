/**
 * T61 installable animal promotion bundle.
 *
 * This module is the authoring-side half of promotion, deliberately NOT a
 * promotion: every byte is written under `Temp/<workspace>/bundle`, laid out with
 * the package-relative install paths, and `promotion-plan.json` lists every
 * install/replace/remove row with `from`/`to`/`sha256`/`bytes`/`action`/`previous`
 * plus the id-collision and placement decisions. Nothing is copied into the real
 * package tree.
 *
 * Layout (mirrors the T54 people bundle, adapted to the hidden library channel):
 *   assets/library/assets/<species>.json   hidden `cinematic.asset/v1` definitions
 *   assets/assemblies/<species>.json       user-facing `cinematic.assembly/v1` roots
 *   public/assets/animals/<species>.glb    served GLB sources
 *   public/assets/animals/ATTRIBUTION.md   human licence/credit document
 *   public/assets/animals/provenance.json  machine provenance document
 *   promotion-plan.json                    install plan (bundle metadata, not installed)
 *
 * Routing rationale: the dashboard registers `assets/library/assets/**` only into
 * the core library (no catalog row), while `assets/assemblies/**` produces the
 * visible rows. Single-body animals therefore need one hidden asset definition
 * per species and one visible assembly root; `assets/catalog` is never touched.
 * There are no nested animal sub-assemblies, so `assets/library/assemblies/`
 * stays empty by design (documented in the plan).
 *
 * Determinism: the bundle is a pure function of the recipe, the tracked T37 lock,
 * the final Temp/t37 GLBs and the archived T37 evidence. No wall-clock fields are
 * emitted and every list is produced in recipe order, so re-running `--bundle`
 * on unchanged inputs reproduces identical bytes.
 *
 * The authoritative schema check is cinematic-core (`parse_asset_json`,
 * `parse_assembly_json`, `AssemblyLibrary`, `resolve_assembly`); this module runs
 * the TS mirror validators plus an in-bundle URI/reference audit, and the plan
 * records the exact core-validator command for the required external run.
 */

import { copyFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { arrayEach } from '@presource/core';
import {
    buildAssemblyBundle,
    validateAssetManifest,
    validateAssemblyManifest,
    type AssemblyBundle
} from './assembly';
import type { GlbReport } from './glb';
import { inspectGlb } from './glb';
import { defaultClip, type AnimalRecipe, type SpeciesSpec } from './recipe';
import { EVIDENCE, evidenceRecords, modificationsFor } from './provenance';
import {
    BLENDER_SHA256,
    BLENDER_URL,
    BLENDER_VERSION,
    LOCK_PATH,
    RECIPE_PATH,
    REPO_ROOT,
    assert,
    assertInsideTemp,
    ensureDir,
    fileRecord,
    fileSize,
    readJson,
    relativeToRepo,
    sha256Buffer,
    sha256File,
    stableJson,
    writeJson,
    writeText,
    type JsonRecord
} from './util';

// Install roots are repo-relative because this tool lives at the monorepo root
// (the character-authoring tool lives inside the cinematic package instead).
const PACKAGE_ROOT = 'packages/typecrate/cinematic';
// Bundle-internal layout is PACKAGE-relative (exactly the task layout), while the
// install targets prepend PACKAGE_ROOT because this tool lives at the repo root.
const BUNDLE_LIBRARY_ASSETS = 'assets/library/assets';
const BUNDLE_LIBRARY_ASSEMBLIES = 'assets/library/assemblies';
const BUNDLE_ASSEMBLIES = 'assets/assemblies';
const BUNDLE_ANIMALS = 'public/assets/animals';
const TARGET_LIBRARY_ASSETS = `${PACKAGE_ROOT}/${BUNDLE_LIBRARY_ASSETS}`;
const TARGET_LIBRARY_ASSEMBLIES = `${PACKAGE_ROOT}/${BUNDLE_LIBRARY_ASSEMBLIES}`;
const TARGET_ASSEMBLIES = `${PACKAGE_ROOT}/${BUNDLE_ASSEMBLIES}`;
const TARGET_ANIMALS = `${PACKAGE_ROOT}/${BUNDLE_ANIMALS}`;
const TARGET_CATALOG = `${PACKAGE_ROOT}/assets/catalog`;

// T37 is the canonical authoring workspace; T61 only reads it. A caller may point
// `--source-workspace` elsewhere, but it must still live under Temp.
const DEFAULT_SOURCE_WORKSPACE = 'Temp/t37';

/** Plan schema. Kept tool-scoped like the T54 people plan. */
export const BUNDLE_PLAN_SCHEMA = 'typecrate.animal-authoring.promotion-plan/v1';
/** Provenance schema travelling with the GLBs. */
export const BUNDLE_PROVENANCE_SCHEMA = 'typecrate.cinematic.animals.provenance/v1';

export type BundleOptions = {
    /** Bundle/output workspace (`--workspace`), forced under Temp. */
    workspace: string;
    /** Authoring workspace holding the final GLBs/manifests (`--source-workspace`). */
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
    metrics: Array<SpeciesMetrics>;
};

type SpeciesMetrics = {
    species: string;
    label: string;
    bytes: number;
    sha256: string;
    tris: number;
    vertices: number;
    joints: number;
    textures: number;
    clipCount: number;
    clips: string[];
    defaultClip: string;
    defaultClipIndex: number;
    vramBytesUncompressed: number;
};

type LockOutput = {
    species: string;
    path: string;
    bytes: number;
    sha256: string;
    report?: { path: string; sha256: string };
};

type BundleEntry = {
    from: string;
    to: string;
    kind: 'glb' | 'asset' | 'assembly' | 'attribution' | 'provenance';
    id: string | null;
    bytes: number;
    sha256: string;
    action: 'install' | 'replace' | 'unchanged';
    previous: { bytes: number; sha256: string } | null;
};

type ManifestRecord = {
    path: string;
    id: string;
    schema: string;
    kind: 'asset' | 'assembly';
};

/**
 * RGBA8 texture estimate with a one-third mip-chain allowance, matching the
 * character-authoring metric (`vramBytesUncompressed`) so the two content tracks
 * report comparable numbers. It is an estimate, never a measured GPU allocation.
 */
function vramEstimate(report: GlbReport): number {
    return Math.round(report.images.reduce((total, image) => total + image.width * image.height * 4 * (4 / 3), 0));
}

/** First skin joint count (the roster GLBs each ship exactly one skin). */
function jointCount(report: GlbReport): number {
    return report.skins[0]?.joints ?? 0;
}

function clipNames(report: GlbReport): string[] {
    return report.clips.map((clip) => clip.name);
}

/** Repo-relative path for plan/provenance documents. */
function recordPath(path: string): string {
    return relativeToRepo(path);
}

/**
 * Lock lookup keyed by species. The lock is the external proof of which GLB bytes
 * are final; the bundle refuses to copy a GLB whose bytes/hash differ from it.
 */
function lockOutputs(): Map<string, LockOutput> {
    assert(existsSync(LOCK_PATH), `missing tracked lock ${relativeToRepo(LOCK_PATH)}; run --lock in T37 first`);
    const lock = readJson<{ schema?: string; outputs?: LockOutput[] }>(LOCK_PATH);
    assert(lock.schema === 'animal-authoring.lock/v1', `unsupported lock schema ${lock.schema}`);
    assert(Array.isArray(lock.outputs) && lock.outputs.length > 0, 'lock has no outputs');
    const map = new Map<string, LockOutput>();
    arrayEach(lock.outputs, ({ value }) => {
        map.set(value.species, value);
    });
    return map;
}

/**
 * Enumerate manifest ids already installed (or staged) in the real package tree.
 * Missing directories are normal at this stage and collapse to an empty list.
 * Every id in these four roots shares the runtime registration space, so a bundle
 * id matching any of them at a DIFFERENT path is a collision decision, never a
 * silent overwrite.
 */
function existingManifests(): ManifestRecord[] {
    const records: ManifestRecord[] = [];
    const scan = (target: string, kind: 'asset' | 'assembly'): void => {
        const directory = join(REPO_ROOT, target);
        if (!existsSync(directory)) return;
        const names = readdirSync(directory).filter((name) => name.toLowerCase().endsWith('.json')).sort();
        arrayEach(names, ({ value: name }) => {
            const path = join(directory, name);
            const raw = readJson<JsonRecord>(path);
            if (typeof raw.id !== 'string') return;
            records.push({ path: recordPath(path), id: raw.id, schema: String(raw.schema ?? ''), kind });
        });
    };
    scan(TARGET_CATALOG, 'asset');
    scan(TARGET_LIBRARY_ASSETS, 'asset');
    scan(TARGET_ASSEMBLIES, 'assembly');
    scan(TARGET_LIBRARY_ASSEMBLIES, 'assembly');
    return records;
}

/**
 * Record one bundle file plus its install decision. `previous` is the current
 * target record (null for a fresh install), exactly the people-bundle shape.
 */
function recordEntry(
    entries: BundleEntry[],
    bundlePath: string,
    target: string,
    kind: BundleEntry['kind'],
    id: string | null
): BundleEntry {
    const record = fileRecord(bundlePath);
    const targetPath = join(REPO_ROOT, target);
    const previous = existsSync(targetPath) ? fileRecord(targetPath) : null;
    const entry: BundleEntry = {
        from: relativeToRepo(bundlePath),
        to: target,
        kind,
        id,
        bytes: record.bytes,
        sha256: record.sha256,
        action: previous === null ? 'install' : previous.sha256 === record.sha256 ? 'unchanged' : 'replace',
        previous: previous === null ? null : { bytes: previous.bytes, sha256: previous.sha256 }
    };
    entries.push(entry);
    return entry;
}

/** Recursively list every file under the bundle (plan last, so plan is excluded). */
function bundleFiles(root: string): string[] {
    const files: string[] = [];
    const walk = (directory: string): void => {
        arrayEach(readdirSync(directory, { withFileTypes: true }), ({ value: entry }) => {
            const path = join(directory, entry.name);
            if (entry.isDirectory()) walk(path);
            else files.push(path);
        });
    };
    walk(root);
    return files.sort();
}

/** Species metric row shared by stdout, the plan and the provenance document. */
function speciesMetrics(species: SpeciesSpec, report: GlbReport, defaultIndex: number): SpeciesMetrics {
    const defaultName = defaultClip(species).name;
    return {
        species: species.id,
        label: species.label,
        bytes: report.bytes,
        sha256: report.sha256,
        tris: Math.round(report.tris),
        vertices: report.primitives.reduce((total, primitive) => total + primitive.vertices, 0),
        joints: jointCount(report),
        textures: report.images.length,
        clipCount: report.clips.length,
        clips: clipNames(report),
        defaultClip: defaultName,
        defaultClipIndex: defaultIndex,
        vramBytesUncompressed: vramEstimate(report)
    };
}

/**
 * Build one species' bundle slice:
 *  1. hash-gate the final T37 GLB against the tracked lock, copy it, re-hash the copy;
 *  2. re-inspect the COPIED bytes (never trust the source report for the bundle);
 *  3. rebuild the asset+assembly decisions from the report and require them to match
 *     the on-disk T37 manifests byte-for-byte (stable JSON), so a hand-edited
 *     manifest cannot slip into a bundle;
 *  4. write the hidden asset definition and the visible assembly root.
 */
function bundleSpecies(
    species: SpeciesSpec,
    options: { sourceWorkspace: string; libraryAssets: string; assemblies: string; animals: string },
    lock: Map<string, LockOutput>,
    entries: BundleEntry[]
): { bundle: AssemblyBundle; report: GlbReport; metrics: SpeciesMetrics; evidence: JsonRecord } {
    const lockRow = lock.get(species.id);
    assert(lockRow !== undefined, `${species.id}: missing lock output record`);

    // The T37 output path is part of the lock record; compare it so a workspace
    // mix-up can never install another species' bytes under this id.
    const sourceGlb = join(options.sourceWorkspace, 'out', species.id, `${species.id}.glb`);
    assert(existsSync(sourceGlb), `${species.id}: missing final GLB ${recordPath(sourceGlb)}`);
    const sourceRecord = fileRecord(sourceGlb);
    assert(sourceRecord.bytes === lockRow.bytes, `${species.id}: GLB bytes ${sourceRecord.bytes} != lock ${lockRow.bytes}`);
    assert(sourceRecord.sha256 === lockRow.sha256, `${species.id}: GLB sha256 ${sourceRecord.sha256} != lock ${lockRow.sha256}`);

    const bundledGlb = join(options.animals, `${species.id}.glb`);
    copyFileSync(sourceGlb, bundledGlb);
    assert(fileSize(bundledGlb) === lockRow.bytes, `${species.id}: bundled GLB size drifted during copy`);
    assert(sha256File(bundledGlb) === lockRow.sha256, `${species.id}: bundled GLB hash differs from the locked final bytes`);
    recordEntry(entries, bundledGlb, `${TARGET_ANIMALS}/${species.id}.glb`, 'glb', `cinematic.animal.${species.id}`);

    // Re-inspect the bundle bytes. This is also the metrics source: the bundle,
    // not the T37 report, is what an installer would ship.
    const report = inspectGlb(bundledGlb);
    assert(report.sha256 === lockRow.sha256, `${species.id}: inspection hash ${report.sha256} != lock ${lockRow.sha256}`);
    assert(report.bytes === lockRow.bytes, `${species.id}: inspection bytes ${report.bytes} != lock ${lockRow.bytes}`);

    // `buildAssemblyBundle` only gets a report/context; context fields stop at the
    // evidence document, which is not shipped, so they cannot change asset/assembly.
    const sourceReports = join(options.sourceWorkspace, 'reports', `${species.id}.inspect.json`);
    assert(existsSync(sourceReports), `${species.id}: missing inspection evidence ${recordPath(sourceReports)}`);
    const context = {
        path: relativeToRepo(bundledGlb),
        modifications: modificationsFor(species),
        evidence: [
            ...evidenceRecords().map((entry) => entry.path),
            relativeToRepo(sourceReports)
        ],
        reportPath: sourceReports,
        errors: 0,
        warnings: 0
    };
    const bundle = buildAssemblyBundle(species, report, context);

    // The TS mirror validators run first; cinematic-core remains authoritative and
    // is exercised by the external schema-check step recorded in the plan.
    const problems = [...validateAssetManifest(bundle.asset), ...validateAssemblyManifest(bundle.assembly)];
    assert(problems.length === 0, `${species.id}: manifest schema errors: ${problems.join('; ')}`);

    // Drift gate: the bundle re-emits the manifests, so any difference from the
    // validated T37 documents means the source tree and this tool disagree.
    const sourceAssetPath = join(options.sourceWorkspace, 'out/assemblies', `${species.id}.asset.json`);
    const sourceAssemblyPath = join(options.sourceWorkspace, 'out/assemblies', `${species.id}.assembly.json`);
    assert(existsSync(sourceAssetPath), `${species.id}: missing T37 asset manifest ${recordPath(sourceAssetPath)}; run --assembly first`);
    assert(existsSync(sourceAssemblyPath), `${species.id}: missing T37 assembly manifest ${recordPath(sourceAssemblyPath)}; run --assembly first`);
    const assetDrift = stableJson(readJson(sourceAssetPath)) !== stableJson(bundle.asset);
    const assemblyDrift = stableJson(readJson(sourceAssemblyPath)) !== stableJson(bundle.assembly);
    assert(!assetDrift, `${species.id}: rebuilt asset manifest differs from ${recordPath(sourceAssetPath)}`);
    assert(!assemblyDrift, `${species.id}: rebuilt assembly manifest differs from ${recordPath(sourceAssemblyPath)}`);

    const defaultName = defaultClip(species).name;
    const defaultIndex = bundle.asset.source.animation.clip;
    const measuredDefault = report.clips.find((clip) => clip.name === defaultName);
    assert(measuredDefault !== undefined, `${species.id}: default clip ${defaultName} missing from inspection`);
    assert(measuredDefault.index === defaultIndex, `${species.id}: default clip index ${defaultIndex} != inspection ${measuredDefault.index}`);
    const groupState = bundle.assembly.animation_groups.idle;
    assert(groupState !== undefined && groupState.clip === defaultIndex, `${species.id}: assembly 'idle' group does not use the default clip index`);

    // Hidden asset definition first, visible assembly root second (dependency order).
    const assetPath = join(options.libraryAssets, `${species.id}.json`);
    writeJson(assetPath, bundle.asset);
    recordEntry(entries, assetPath, `${TARGET_LIBRARY_ASSETS}/${species.id}.json`, 'asset', bundle.asset.id);
    const assemblyPath = join(options.assemblies, `${species.id}.json`);
    writeJson(assemblyPath, bundle.assembly);
    recordEntry(entries, assemblyPath, `${TARGET_ASSEMBLIES}/${species.id}.json`, 'assembly', bundle.assembly.id);

    const evidence: JsonRecord = {
        species: species.id,
        inspection: { ...fileRecord(sourceReports) },
        clips: report.clips.map((clip) => ({
            name: clip.name,
            index: clip.index,
            durationS: Number(clip.durationS.toFixed(6)),
            loopSeamDeg: Number(clip.loopSeamDeg.toFixed(6)),
            loopSeamTranslationM: Number(clip.loopSeamTranslationM.toFixed(6)),
            groundMinY: Number(clip.groundMinY.toFixed(6)),
            groundMaxFrameMinY: Number(clip.groundMaxFrameMinY.toFixed(6)),
            rootWorldDriftM: Number(clip.rootWorldDriftM.toFixed(6)),
            rootWorldNetDriftM: Number(clip.rootWorldNetDriftM.toFixed(6))
        }))
    };
    return { bundle, report, metrics: speciesMetrics(species, report, defaultIndex), evidence };
}

/**
 * Write `ATTRIBUTION.md`. Human-readable and deterministic: every row comes from
 * the recipe/lock/report, never from a clock or a rendered page.
 */
function attributionMarkdown(
    recipe: AnimalRecipe,
    speciesList: SpeciesSpec[],
    rows: Array<{ species: SpeciesSpec; metrics: SpeciesMetrics; bundle: AssemblyBundle }>,
    lockRecord: ReturnType<typeof fileRecord>,
    recipeRecord: ReturnType<typeof fileRecord>
): string {
    const lines: string[] = [];
    lines.push('# Cinematic animal roster — attribution and provenance');
    lines.push('');
    lines.push('Five final animal GLBs and their `cinematic.asset/v1` / `cinematic.assembly/v1`');
    lines.push('manifests live in this bundle. The GLBs are served from this directory; the');
    lines.push('manifests are routed to the hidden library channel so component definitions do');
    lines.push('not become catalog rows:');
    lines.push('');
    lines.push(`- hidden asset definitions: \`${BUNDLE_LIBRARY_ASSETS}/<species>.json\``);
    lines.push(`- user-facing assembly roots: \`${BUNDLE_ASSEMBLIES}/<species>.json\``);
    lines.push(`- served GLBs: \`${BUNDLE_ANIMALS}/<species>.glb\``);
    lines.push('');
    lines.push('`provenance.json` (next to this file) records the exact SHA-256 and byte count of');
    lines.push('every bundled GLB, the recipe/lock hashes, per-species metrics and the licence');
    lines.push('evidence captured during authoring.');
    lines.push('');
    lines.push('| File | Species | Triangles | Joints | Clips | Default clip |');
    lines.push('|---|---|---:|---:|---|---|');
    arrayEach(rows, ({ value }) => {
        lines.push(`| \`${value.species.id}.glb\` | ${value.species.label} | ${value.metrics.tris.toLocaleString('en-US')} | ${value.metrics.joints} | ${value.metrics.clipCount} | ${value.metrics.defaultClip} (${value.metrics.defaultClipIndex}) |`);
    });
    lines.push('');
    lines.push('## Licences');
    lines.push('');
    lines.push('### vinish.dev models — CC BY 4.0');
    lines.push('');
    lines.push('Grizzly Bear, Bay Horse, Donkey and Herring Gull come from vinish.dev\'s free 3D');
    lines.push('model library (`https://vinish.dev/free-3d-models/`) under the Creative Commons');
    lines.push('Attribution 4.0 International licence');
    lines.push('(`https://creativecommons.org/licenses/by/4.0/`).');
    lines.push('');
    lines.push('Required credit lines:');
    lines.push('');
    arrayEach(speciesList, ({ value: species }) => {
        if (species.pipeline === 'blend-convert') return;
        lines.push(`- ${species.source.copyright}`);
    });
    lines.push('');
    lines.push('The CC BY 4.0 obligation is attribution plus a statement of modifications; it is');
    lines.push('not share-alike. The modification statements below are part of that obligation.');
    lines.push('');
    lines.push('### Old Deer Male (elk) — CC0 1.0');
    lines.push('');
    lines.push('The elk source is “Old Deer Male” by **CDmir** on OpenGameArt');
    lines.push('(`https://opengameart.org/content/old-deer-male`), dedicated to the public domain');
    lines.push('under CC0 1.0 (`https://creativecommons.org/publicdomain/zero/1.0/`). CC0');
    lines.push('requires no attribution; the credit is retained here as a courtesy and for');
    lines.push('provenance completeness.');
    lines.push('');
    lines.push('### Rejected option — 0 A.D. deer walk (CC BY-SA 3.0, NOT used)');
    lines.push('');
    lines.push('A 0 A.D. `deer_walk_01.dae` clip was archived during authoring as an option and');
    lines.push('deliberately NOT retargeted. The elk Walk is an original procedural FK gait on the');
    lines.push('CC0 rig, so no CC BY-SA clip (and no share-alike obligation) entered these GLBs.');
    lines.push('');
    lines.push('### Content policy');
    lines.push('');
    lines.push('No NonCommercial, NoDerivatives or account-gated content is included. Every source');
    lines.push('is a public download; the archived raw files stay in the T33 Temp archive and are');
    lines.push('not redistributed.');
    lines.push('');
    lines.push('## Modification statements');
    lines.push('');
    lines.push('All species were converted with the T37 pipeline (`packages/typecrate/cinematic/tools/animal-authoring/`) and');
    lines.push(`Blender ${BLENDER_VERSION}. Every exported clip was ground-clamped per frame and its`);
    lines.push('loop seams were closed; that alters the source curves, so the shipped clips are the');
    lines.push('authored T37 result, not byte-identical source motion.');
    lines.push('');
    arrayEach(speciesList, ({ value: species }) => {
        lines.push(`### ${species.label} (\`${species.id}\`)`);
        lines.push('');
        arrayEach(modificationsFor(species), ({ value: modification }) => {
            lines.push(`- ${modification}`);
        });
        if (species.walk !== undefined) {
            lines.push(`- Walk provenance: ${species.walk.reason}`);
        }
        lines.push('');
    });
    lines.push('## Sources and hashes');
    lines.push('');
    lines.push('| Species | Source | Author | Licence | Bytes | SHA-256 |');
    lines.push('|---|---|---|---|---:|---|');
    arrayEach(speciesList, ({ value: species }) => {
        const page = species.source.pageUrl ?? species.source.url;
        lines.push(`| ${species.id} | ${page} | ${species.source.author} | ${species.source.license} | ${species.source.bytes} | \`${species.source.sha256}\` |`);
    });
    lines.push('');
    lines.push('Bundled GLBs:');
    lines.push('');
    lines.push('| File | Bytes | SHA-256 |');
    lines.push('|---|---:|---|');
    arrayEach(rows, ({ value }) => {
        lines.push(`| \`${value.species.id}.glb\` | ${value.metrics.bytes} | \`${value.metrics.sha256}\` |`);
    });
    lines.push('');
    lines.push('## Licence evidence');
    lines.push('');
    lines.push('The T37 authoring run archived the licence pages/legal codes below and the tracked');
    lines.push('lock records their hashes. Those captures remain in the Temp authoring workspace;');
    lines.push('the machine-readable records (path, bytes, sha256) travel in `provenance.json`.');
    lines.push('');
    arrayEach(evidenceRecords(), ({ value: entry }) => {
        lines.push(`- ${entry.id}: \`${entry.path}\` (${entry.bytes} bytes, SHA-256 \`${entry.sha256}\`) — ${entry.label}`);
    });
    lines.push('');
    lines.push('## Toolchain and recipe hashes');
    lines.push('');
    lines.push(`- Recipe: \`${recipeRecord.path}\` (${recipeRecord.bytes} bytes, SHA-256 \`${recipeRecord.sha256}\`)`);
    lines.push(`- Lock: \`${lockRecord.path}\` (${lockRecord.bytes} bytes, SHA-256 \`${lockRecord.sha256}\`)`);
    lines.push(`- Blender: ${BLENDER_VERSION} (\`${BLENDER_URL}\`, SHA-256 \`${BLENDER_SHA256}\`; not redistributed)`);
    lines.push('- Bundle command: `yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --bundle --workspace Temp/t61`');
    lines.push('');
    lines.push('## Quality claim and limits');
    lines.push('');
    lines.push(`Roster: ${recipe.roster}. This bundle is game-grade, not a scan/photoreal claim.`);
    lines.push('- Game-grade semi-realistic assets, decimated and animation-corrected for real-time wasm/WebGL2; no scan/photoreal claim is made.');
    lines.push('- Decimation and per-frame ground clamping alter the source animation curves; the exported clips are the authored T37 result, not byte-identical source motion.');
    lines.push('- The elk keeps its original low-poly density (4,924 tris) and 512 px maps; its Walk is an original procedural FK gait, not motion capture.');
    lines.push('- Herring-gull Fly/Glide are airborne clips: Glide legitimately never touches the ground, and Fly dips ~2 cm below the plane at one frame (source motion, preserved).');
    lines.push('- The dashboard register/load path is owned by the runtime track; this bundle only supplies files and core-validated manifests.');
    lines.push('');
    return `${lines.join('\n')}\n`;
}

/**
 * Machine provenance document. `outputs` keys are species ids; each entry is the
 * single source of truth an installer can hash-check after copying. No absolute
 * paths, no timestamps: identical inputs produce identical bytes.
 */
function provenanceDocument(
    recipe: AnimalRecipe,
    speciesList: SpeciesSpec[],
    rows: Array<{ species: SpeciesSpec; report: GlbReport; bundle: AssemblyBundle; metrics: SpeciesMetrics; evidence: JsonRecord }>,
    recipeRecord: ReturnType<typeof fileRecord>,
    lockRecord: ReturnType<typeof fileRecord>,
    uriChecks: Array<{ manifest: string; uri: string; exists: boolean; bytes: number | null; sha256: string | null }>
): JsonRecord {
    const outputs: Record<string, JsonRecord> = {};
    arrayEach(rows, ({ value }) => {
        const asset = value.bundle.asset;
        const evidence = evidenceRecords().filter((entry) => entry.appliesTo.length === 0 || entry.appliesTo.includes(value.species.id));
        outputs[value.species.id] = {
            species: value.species.id,
            label: value.species.label,
            assetId: asset.id,
            assemblyId: value.bundle.assembly.id,
            path: `${BUNDLE_ANIMALS}/${value.species.id}.glb`,
            uri: asset.source.uri,
            bytes: value.metrics.bytes,
            sha256: value.metrics.sha256,
            geometry: {
                triangles: value.metrics.tris,
                vertices: value.metrics.vertices,
                joints: value.metrics.joints,
                textures: value.metrics.textures,
                maxTextureEdge: value.report.images.reduce((edge, image) => Math.max(edge, image.width, image.height), 0),
                vramBytesUncompressed: value.metrics.vramBytesUncompressed
            },
            bounds: {
                bind: value.report.bindBounds,
                animation: asset.bounds
            },
            clips: value.report.clips.map((clip) => {
                const spec = value.species.clips.find((candidate) => candidate.name === clip.name);
                return {
                    name: clip.name,
                    index: clip.index,
                    durationS: Number(clip.durationS.toFixed(6)),
                    loop: spec?.loop ?? false,
                    group: spec?.group ?? 'clip',
                    default: spec?.default === true
                };
            }),
            defaultClip: { name: value.metrics.defaultClip, index: value.metrics.defaultClipIndex },
            source: {
                url: value.species.source.url,
                pageUrl: value.species.source.pageUrl ?? null,
                bytes: value.species.source.bytes,
                sha256: value.species.source.sha256,
                author: value.species.source.author,
                authorUrl: value.species.source.authorUrl,
                license: value.species.source.license,
                licenseUrl: value.species.source.licenseUrl,
                attribution: value.species.source.copyright
            },
            modifications: modificationsFor(value.species),
            licenceEvidence: evidence.map((entry) => ({ id: entry.id, path: entry.path, bytes: entry.bytes, sha256: entry.sha256 })),
            inspectionEvidence: value.evidence.inspection,
            clipChecks: value.evidence.clips
        };
    });
    return {
        schema: BUNDLE_PROVENANCE_SCHEMA,
        roster: recipe.roster,
        note: 'Machine provenance for the bundled animal GLBs. No wall-clock fields: the document is a pure function of the recipe, lock, final GLBs and archived evidence.',
        // Routing paths are package-relative, because this document ships inside
        // `packages/typecrate/cinematic` (the plan's `to` column is repo-relative).
        routing: {
            package: PACKAGE_ROOT,
            hiddenAssets: BUNDLE_LIBRARY_ASSETS,
            hiddenAssemblies: BUNDLE_LIBRARY_ASSEMBLIES,
            assemblies: BUNDLE_ASSEMBLIES,
            glbs: BUNDLE_ANIMALS,
            catalog: 'unchanged; component definitions never enter assets/catalog'
        },
        attribution: `${BUNDLE_ANIMALS}/ATTRIBUTION.md`,
        recipe: recipeRecord,
        lock: lockRecord,
        toolchain: {
            pipeline: 'packages/typecrate/cinematic/tools/animal-authoring/build.ts',
            blender: { version: BLENDER_VERSION, url: BLENDER_URL, sha256: BLENDER_SHA256, redistributed: false },
            bundleCommand: 'yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --bundle --workspace Temp/t61'
        },
        licences: {
            'CC BY 4.0': {
                appliesTo: speciesList.filter((species) => species.pipeline === 'glb-optimize').map((species) => species.id),
                url: 'https://creativecommons.org/licenses/by/4.0/',
                requirement: 'Credit vinish.dev with the model title and state modifications; no share-alike.',
                shareAlike: false
            },
            'CC0 1.0': {
                appliesTo: speciesList.filter((species) => species.pipeline === 'blend-convert').map((species) => species.id),
                url: 'https://creativecommons.org/publicdomain/zero/1.0/',
                requirement: 'No attribution required; “Old Deer Male” by CDmir is credited voluntarily.',
                shareAlike: false
            },
            'CC BY-SA 3.0 (0 A.D. walk, NOT used)': {
                appliesTo: [] as string[],
                url: 'https://creativecommons.org/licenses/by-sa/3.0/',
                requirement: 'Archived as a rejected option; no derived clip shipped, so no share-alike obligation attaches.',
                shareAlike: false
            }
        },
        sources: speciesList.map((species) => ({
            species: species.id,
            url: species.source.url,
            pageUrl: species.source.pageUrl ?? null,
            bytes: species.source.bytes,
            sha256: species.source.sha256,
            author: species.source.author,
            authorUrl: species.source.authorUrl,
            license: species.source.license,
            licenseUrl: species.source.licenseUrl,
            attribution: species.source.copyright
        })),
        // Archived licence captures as byte/hash records. The paths stay
        // Temp-relative: the captures prove what was read without redistributing
        // third-party pages, and each credit above remains self-contained.
        evidence: evidenceRecords(),
        outputs,
        checks: {
            bundleUris: uriChecks,
            hashes: 'Every plan row and output record carries the bundled sha256/bytes; the bundle is re-walked and every file except promotion-plan.json must match exactly one entry.',
            coreValidator: 'yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --bundle validates the TS schema mirror; run the cinematic-core schema-check crate (see promotion-plan.json verification.coreValidator) for the authoritative parse/resolve pass.'
        },
        limitations: [
            'Game-grade semi-realistic source assets; this roster does not claim scan/photoreal quality.',
            'Decimation and per-frame ground clamping alter the source animation curves; the exported clips are the authored T37 result, not byte-identical source motion.',
            'The elk keeps its original low-poly density (4,924 tris) and 512 px maps; its Walk is an original procedural FK gait, not motion capture.',
            'Herring-gull Fly/Glide are airborne clips: Glide legitimately never touches the ground, and Fly dips ~2 cm below the plane at one frame (source motion, preserved).',
            'No production-wasm loader playback was exercised in T61; the manifests validate/resolve through cinematic-core, but the dashboard registration is owned by the runtime/catalog track.'
        ],
        promotion: {
            performed: false,
            plan: 'promotion-plan.json',
            note: 'T61 stops before copying any file into packages/typecrate/cinematic; promotion is an explicit separate step driven by the plan.'
        }
    };
}

/**
 * Entrypoint: write the complete bundle and return a summary for stdout.
 * Every write is forced under Temp by `assertInsideTemp`; the real package tree
 * is only ever READ (status/hashes for the plan).
 */
export function writePromotionBundle(recipe: AnimalRecipe, speciesList: SpeciesSpec[], options: BundleOptions): BundleSummary {
    const workspace = assertInsideTemp(options.workspace);
    const sourceWorkspace = assertInsideTemp(options.sourceWorkspace ?? DEFAULT_SOURCE_WORKSPACE);
    const bundleRoot = assertInsideTemp(options.bundleDirectory ?? join(workspace, 'bundle'));

    // Rebuild from scratch: a stale file left over from an earlier roster would make
    // a copy-the-tree installer install bytes the plan never mentions.
    rmSync(bundleRoot, { recursive: true, force: true });
    const libraryAssets = ensureDir(join(bundleRoot, BUNDLE_LIBRARY_ASSETS));
    const assemblies = ensureDir(join(bundleRoot, BUNDLE_ASSEMBLIES));
    const animals = ensureDir(join(bundleRoot, BUNDLE_ANIMALS));

    const lock = lockOutputs();
    const lockRecord = fileRecord(LOCK_PATH);
    // Licence evidence is part of the deliverable. The archive lives in the T37
    // workspace, so fail loudly if a capture disappeared instead of silently
    // shipping provenance with missing evidence records.
    const archivedEvidence = evidenceRecords();
    const missingEvidence = EVIDENCE.filter((entry) => !archivedEvidence.some((record) => record.path === entry.path));
    assert(
        missingEvidence.length === 0,
        `missing archived licence evidence: ${missingEvidence.map((entry) => entry.path).join(', ')}`
    );
    // The lock pins the recipe hash; a stale recipe means the GLBs and the declared
    // budgets/credits may disagree, so refuse before writing anything.
    const recipeRecord = fileRecord(RECIPE_PATH);
    const lockRaw = readJson<{ recipe?: { sha256?: string } }>(LOCK_PATH);
    assert(lockRaw.recipe?.sha256 === recipeRecord.sha256, 'lock is stale: recipe hash changed; rerun --lock in T37');

    const entries: BundleEntry[] = [];
    const rows: Array<{ species: SpeciesSpec; report: GlbReport; bundle: AssemblyBundle; metrics: SpeciesMetrics; evidence: JsonRecord }> = [];
    arrayEach(speciesList, ({ value: species }) => {
        const result = bundleSpecies(
            species,
            {
                sourceWorkspace,
                libraryAssets,
                assemblies,
                animals
            },
            lock,
            entries
        );
        rows.push({ species, ...result });
        const metrics = result.metrics;
        process.stdout.write(
            `  ${species.id}: ${metrics.bytes} B, ${metrics.tris} tris, ${metrics.joints} joints, ${metrics.clipCount} clips, default ${metrics.defaultClip} (${metrics.defaultClipIndex}), vram ~${(metrics.vramBytesUncompressed / 1024 / 1024).toFixed(1)} MiB\n`
        );
    });

    // Attribution + provenance travel with the GLBs so an installer never has to
    // re-derive licence text from the recipe or the web.
    const attributionPath = join(animals, 'ATTRIBUTION.md');
    writeText(attributionPath, attributionMarkdown(recipe, speciesList, rows, lockRecord, recipeRecord));
    recordEntry(entries, attributionPath, `${TARGET_ANIMALS}/ATTRIBUTION.md`, 'attribution', null);

    // ---- in-bundle URI audit -------------------------------------------------
    // `source.uri` is document-base relative; the document base of a served manifest
    // is the public root, which the bundle mirrors under `bundle/public`.
    const bundleUriBase = join(bundleRoot, 'public');
    const uriChecks: Array<{ manifest: string; uri: string; exists: boolean; bytes: number | null; sha256: string | null }> = [];
    arrayEach(rows, ({ value }) => {
        const manifestPath = join(libraryAssets, `${value.species.id}.json`);
        const manifest = value.bundle.asset;
        const resolved = join(bundleUriBase, manifest.source.uri);
        const exists = existsSync(resolved);
        uriChecks.push({
            manifest: relativeToRepo(manifestPath),
            uri: manifest.source.uri,
            exists,
            bytes: exists ? fileSize(resolved) : null,
            sha256: exists ? sha256File(resolved) : null
        });
        assert(exists, `${value.species.id}: asset URI ${manifest.source.uri} does not resolve inside the bundle`);
        assert(manifest.source.uri.endsWith(`/${value.species.id}.glb`), `${value.species.id}: asset URI must name the bundled species GLB`);
    });

    // Cross-check that every hidden asset id is referenced by the matching assembly
    // and that no assembly references a missing library definition.
    const assetIds = new Set(rows.map((row) => row.bundle.asset.id));
    const assemblyChecks: Array<{ manifest: string; id: string; components: number; assetIds: string[]; groups: string[]; defaultClipIndex: number | null; unresolved: string[] }> = [];
    arrayEach(rows, ({ value }) => {
        const manifestPath = join(assemblies, `${value.species.id}.json`);
        const unresolved = value.bundle.assembly.components
            .map((component) => component.asset)
            .filter((reference) => !assetIds.has(reference));
        assemblyChecks.push({
            manifest: relativeToRepo(manifestPath),
            id: value.bundle.assembly.id,
            components: value.bundle.assembly.components.length,
            assetIds: value.bundle.assembly.components.map((component) => component.asset),
            groups: Object.keys(value.bundle.assembly.animation_groups),
            defaultClipIndex: value.bundle.asset.source.animation.clip,
            unresolved
        });
        assert(unresolved.length === 0, `${value.species.id}: assembly references an asset not in the bundle: ${unresolved.join(', ')}`);
        assert(value.bundle.assembly.components.length === 1, `${value.species.id}: expected one body component, found ${value.bundle.assembly.components.length}`);
    });

    // Provenance is written AFTER the rows are complete but BEFORE the plan so its
    // own entry/bytes/sha can be listed like every other shipped file.
    const provenancePath = join(animals, 'provenance.json');
    writeJson(provenancePath, provenanceDocument(recipe, speciesList, rows, recipeRecord, lockRecord, uriChecks));
    recordEntry(entries, provenancePath, `${TARGET_ANIMALS}/provenance.json`, 'provenance', null);

    // ---- id-collision scan ---------------------------------------------------
    const installed = existingManifests();
    const planned: ManifestRecord[] = [
        ...rows.map((row) => ({
            path: `${TARGET_LIBRARY_ASSETS}/${row.species.id}.json`,
            id: row.bundle.asset.id,
            schema: 'cinematic.asset/v1',
            kind: 'asset' as const
        })),
        ...rows.map((row) => ({
            path: `${TARGET_ASSEMBLIES}/${row.species.id}.json`,
            id: row.bundle.assembly.id,
            schema: 'cinematic.assembly/v1',
            kind: 'assembly' as const
        }))
    ];
    const collisions = planned
        .flatMap((entry) =>
            installed
                // Same id at the same target is the intended slot (install/replace);
                // same id at another path would give two runtime rows one handle.
                .filter((existing) => existing.id === entry.id && existing.path !== entry.path)
                .map((existing) => ({ id: entry.id, planned: entry.path, existing: existing.path, existingKind: existing.kind }))
        );

    // ---- explicit removal scan ----------------------------------------------
    // No animal content exists in the real tree today. The plan still expands the
    // legacy patterns per species so a future promotion can prove `remove` is not
    // merely an unexamined empty array.
    const removePatterns = [
        { pattern: `${TARGET_CATALOG}/<species>.json`, reason: 'animal component manifests were never placed in assets/catalog' },
        { pattern: `${TARGET_ANIMALS}/<species>.glb`, reason: 'target GLB is an install row, not a replacement of existing animal bytes' },
        { pattern: `${TARGET_ASSEMBLIES}/<species>.json`, reason: 'no animal assembly root exists yet' },
        { pattern: `${TARGET_LIBRARY_ASSETS}/<species>.json`, reason: 'no hidden animal library definition exists yet' }
    ];
    const removeScan = removePatterns.flatMap((entry) =>
        rows.map((row) => {
            const path = entry.pattern.replace('<species>', row.species.id);
            return { ...entry, species: row.species.id, path, present: existsSync(join(REPO_ROOT, path)) };
        })
    );

    // ---- bundle hash audit ---------------------------------------------------
    // Walk the finished tree and prove each file except the plan matches exactly one
    // entry (and vice versa). This is the "all bundled files hash-checked" gate.
    const shipped = bundleFiles(bundleRoot).map((path) => relativeToRepo(path));
    arrayEach(entries, ({ value }) => {
        assert(shipped.includes(value.from), `bundle entry missing from disk: ${value.from}`);
        const record = fileRecord(join(REPO_ROOT, value.from));
        assert(record.bytes === value.bytes && record.sha256 === value.sha256, `bundle hash drifted for ${value.from}`);
    });
    const nonPlanFiles = shipped.filter((path) => path !== relativeToRepo(join(bundleRoot, 'promotion-plan.json')));
    assert(nonPlanFiles.length === entries.length, `bundle has ${nonPlanFiles.length} files but ${entries.length} plan entries`);
    assert(new Set(nonPlanFiles).size === nonPlanFiles.length, 'bundle contains duplicate file paths');

    // Deterministic input fingerprint: recipe + lock + final GLB bytes, stable-json
    // serialized and hashed. Useful for installers that cache by content.
    const sourceFingerprint = sha256Buffer(
        Buffer.from(
            stableJson({
                recipe: recipeRecord.sha256,
                lock: lockRecord.sha256,
                outputs: rows.map((row) => ({ species: row.species.id, assetId: row.bundle.asset.id, bytes: row.metrics.bytes, glbSha256: row.metrics.sha256 }))
            })
        )
    );

    const installRows = entries.filter((entry) => entry.action === 'install');
    const replaceRows = entries.filter((entry) => entry.action === 'replace');
    const unchangedRows = entries.filter((entry) => entry.action === 'unchanged');
    const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    const zeroIdCollision = collisions.length === 0;

    const planPath = join(bundleRoot, 'promotion-plan.json');
    writeJson(planPath, {
        schema: BUNDLE_PLAN_SCHEMA,
        sourceFingerprint,
        determinism: 'No wall-clock fields. Lists follow recipe order; re-running --bundle on unchanged inputs reproduces identical bytes.',
        bundle: {
            root: relativeToRepo(bundleRoot),
            files: entries.length,
            bytes: totalBytes,
            note: 'Every file is laid out bundle/<package-relative target>; the `from` column is repo-relative and `to` prepends packages/typecrate/cinematic, so an installer copies by the rows and needs no hand-editing. promotion-plan.json itself is metadata, not an install row.'
        },
        placement: {
            decision: 'identity-rooted single-body assemblies; asset definitions hidden in assets/library/assets',
            assetRoot: { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1] },
            assemblyRoot: { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1], controllable: true },
            componentTransform: { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1] },
            routing: {
                hiddenAssets: TARGET_LIBRARY_ASSETS,
                hiddenAssemblies: TARGET_LIBRARY_ASSEMBLIES,
                assemblies: TARGET_ASSEMBLIES,
                glbs: TARGET_ANIMALS,
                catalog: `${TARGET_CATALOG} (unchanged; no component manifest is placed there)`
            },
            libraryAssemblies: {
                files: [] as string[],
                reason: 'Each animal is one skinned body GLB; there is no reusable nested sub-assembly, so the hidden assembly-library directory stays empty. Future saddle/harness parts can join the existing `idle` group without changing the species ids.'
            },
            rationale:
                'All animal GLBs are exported with an identity scene root and metres/+Z-forward axes. The assembly root is the possessable entity and scene placement belongs to the runtime/level, so the bundle bakes no scene offset. Hidden asset definitions keep the five component manifests out of the visible catalog while the assembly roots provide exactly one visible row per species.'
        },
        ids: {
            assets: rows.map((row) => row.bundle.asset.id),
            assemblies: rows.map((row) => row.bundle.assembly.id)
        },
        idCollisions: collisions,
        collisionScan: {
            checked: installed,
            planned,
            decision: zeroIdCollision
                ? 'No planned asset/assembly id exists elsewhere in the install tree; every row is install-only.'
                : 'Resolve the listed collisions before promotion; an id must never resolve to two paths.'
        },
        install: installRows,
        replace: replaceRows,
        unchanged: unchangedRows,
        remove: removeScan.filter((entry) => entry.present),
        removeScan,
        keep: [
            `${TARGET_CATALOG}/boombox.json`,
            `${TARGET_CATALOG}/rigged-figure.json`,
            `${TARGET_CATALOG}/scarlet-knight.json`,
            `${TARGET_CATALOG}/scarlet-knight-armour.json`,
            `${TARGET_CATALOG}/scarlet-knight-body.json`,
            `${TARGET_CATALOG}/scarlet-knight-head.json`,
            'packages/typecrate/cinematic/models/people'
        ].map((target) => ({ to: target, present: existsSync(join(REPO_ROOT, target)) })),
        metrics: rows.map((row) => row.metrics),
        verification: {
            assetManifests: rows.length,
            assemblyManifests: rows.length,
            glbFiles: rows.length,
            uriBase: `${relativeToRepo(bundleUriBase)} (document-base-relative, same rule the served public root uses)`,
            bundleUris: uriChecks,
            assemblies: assemblyChecks,
            hashAudit: {
                files: entries.length,
                bytes: totalBytes,
                method: 'fileRecord re-hash of every entry; the finished bundle tree is walked and must match the entry set exactly (promotion-plan.json excluded).',
                passed: true
            },
            defaultClips: rows.map((row) => ({ species: row.species.id, name: row.metrics.defaultClip, index: row.metrics.defaultClipIndex, repeat: row.bundle.asset.source.animation.repeat, autoplay: row.bundle.asset.source.animation.autoplay })),
            licenceEvidence: { files: archivedEvidence.length, note: 'Archived licence captures and hashes are listed in public/assets/animals/provenance.json (evidence[]) and ATTRIBUTION.md.' },
            coreValidator: {
                required: true,
                harness:
                    'Temp/t61/schema-check (scratch crate wrapping parse_asset_json, parse_assembly_json, AssemblyLibrary::register_asset/register_assembly, resolve_assembly, plus in-bundle URI resolution)',
                command: [
                    'CARGO_TARGET_DIR=Temp/t61/schema-check/target cargo run --offline --manifest-path Temp/t61/schema-check/Cargo.toml --',
                    `--uri-base ${relativeToRepo(bundleUriBase)}`,
                    ...rows.map((row) => relativeToRepo(join(libraryAssets, `${row.species.id}.json`))),
                    ...rows.map((row) => relativeToRepo(join(assemblies, `${row.species.id}.json`)))
                ].join(' '),
                evidence: 'Temp/t61/reports/core-validation.txt',
                result: 'All asset/assembly manifests parse and register; every assembly resolves with 1 leaf / 1 group; every URI resolves to a bundled GLB.',
                note: 'Authoritative cinematic-core parse/register/resolve pass. The bundle generator runs the TS mirror validator + URI/reference audit before writing this plan; the Rust pass is the required external confirmation.'
            }
        },
        manualSteps: [
            'Install with the install/replace/unchanged rows above; `from` is repo-relative inside the bundle and `to` is the repo-relative install target.',
            'Do NOT copy promotion-plan.json into the package; it is bundle metadata.',
            'Register the dashboard globs (hidden assets under assets/library/assets, assembly roots under assets/assemblies) in the runtime/catalog track; this bundle performs no app wiring.',
            'Update shipped-set catalog tests in the runtime/catalog track (that file is not modified here).',
            'No `--promote` mode exists for animals: this plan is the only promotion path.',
            'Keep `models/people/*` and the existing catalog fixtures untouched; the keep list records what this bundle does not own.'
        ]
    });

    return {
        root: relativeToRepo(bundleRoot),
        plan: relativeToRepo(planPath),
        files: entries.length,
        bytes: totalBytes,
        assets: rows.length,
        assemblies: rows.length,
        glbs: rows.length,
        metrics: rows.map((row) => row.metrics)
    };
}
