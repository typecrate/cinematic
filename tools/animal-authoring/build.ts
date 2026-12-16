/**
 * T37 animal authoring entrypoint.
 *
 * Reproducible pipeline for the accepted no-login animal roster. All outputs
 * stay under the repository `Temp/` tree (default workspace `Temp/t37`); no
 * public asset, catalog or runtime file is written. Raw sources are read from
 * the T33 archive (`Temp/t33/`) and hash-gated by the recipe.
 *
 * Commands (run from the repository root, TypeScript via vite-node):
 *   yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --check
 *   yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --blender
 *   yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --optimize
 *   yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --elk
 *   yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --verify
 *   yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --render
 *   yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --assembly
 *   yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --lock
 *   yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --bundle [--workspace Temp/t61]
 *   yarn vite-node packages/typecrate/cinematic/tools/animal-authoring/build.ts --all [--workspace Temp/t37]
 *
 * Blender is pinned to 4.5.9 and downloaded by `--blender` into the workspace;
 * HOME/XDG/TMPDIR are redirected there too, so nothing installs globally.
 * `--all` stops after visual/animation evidence and descriptors; promotion to
 * the cinematic catalog is deliberately out of scope.
 *
 * `--bundle` is the T61 installable-bundle mode. It reads the FINAL outputs from
 * `--source-workspace` (default `Temp/t37`), re-hashes them against the tracked
 * lock, re-inspects the copied bytes, re-emits the hidden `cinematic.asset/v1`
 * definitions under `assets/library/assets/` and the user-facing
 * `cinematic.assembly/v1` roots under `assets/assemblies/`, and writes
 * `promotion-plan.json` plus attribution/provenance. It never regenerates an
 * animal and never writes into the real package tree.
 */

import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { inspectGlb, type GlbReport } from './lib/glb';
import {
    BLENDER_SHA256,
    BLENDER_URL,
    BLENDER_VERSION,
    LOCK_PATH,
    TOOL_ROOT,
    argFlags,
    argValue,
    assert,
    assertInsideTemp,
    blenderBinary,
    ensureDir,
    fileRecord,
    fileSize,
    readJson,
    relativeToRepo,
    runBlender,
    runChecked,
    sha256File,
    writeJson,
    writeText,
    type JsonRecord
} from './lib/util';
import { loadRecipe, speciesById, verifySource, type AnimalRecipe, type SpeciesSpec } from './lib/recipe';
import { validateGlbReport, type Violation } from './lib/validate';
import { assemblySummary, buildAssemblyBundle, validateAssetManifest, validateAssemblyManifest, type AssemblyBundle } from './lib/assembly';
import { buildLock, evidenceRecords, modificationsFor, type OutputRecord } from './lib/provenance';
import { writePromotionBundle } from './lib/bundle';
import { applyAssetMetadata } from './lib/glb-edit';
import { arrayEach } from '@presource/core';

type Mode = 'check' | 'blender' | 'optimize' | 'elk' | 'verify' | 'render' | 'assembly' | 'lock' | 'bundle' | 'all';

const MODE_FLAGS: Array<{ flag: string; mode: Mode }> = [
    { flag: '--check', mode: 'check' },
    { flag: '--blender', mode: 'blender' },
    { flag: '--optimize', mode: 'optimize' },
    { flag: '--elk', mode: 'elk' },
    { flag: '--verify', mode: 'verify' },
    { flag: '--render', mode: 'render' },
    { flag: '--assembly', mode: 'assembly' },
    { flag: '--lock', mode: 'lock' },
    { flag: '--bundle', mode: 'bundle' },
    { flag: '--all', mode: 'all' }
];

type Paths = {
    workspace: string;
    out: string;
    reports: string;
    logs: string;
    renders: string;
    assemblies: string;
    tmp: string;
};

function makePaths(workspaceArgument: string): Paths {
    const workspace = assertInsideTemp(workspaceArgument);
    return {
        workspace,
        out: ensureDir(join(workspace, 'out')),
        reports: ensureDir(join(workspace, 'reports')),
        logs: ensureDir(join(workspace, 'reports/logs')),
        renders: ensureDir(join(workspace, 'renders')),
        assemblies: ensureDir(join(workspace, 'out/assemblies')),
        tmp: ensureDir(join(workspace, 'tmp'))
    };
}

function outputPath(paths: Paths, species: SpeciesSpec): string {
    return join(paths.out, species.id, `${species.id}.glb`);
}

function blenderReportPath(paths: Paths, species: SpeciesSpec): string {
    return join(paths.out, species.id, `${species.id}.blender.json`);
}

function inspectionPath(paths: Paths, species: SpeciesSpec): string {
    return join(paths.reports, `${species.id}.inspect.json`);
}

function selectedSpecies(recipe: AnimalRecipe, flags: Set<string>, args: string[]): SpeciesSpec[] {
    const ids: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
        if (args[index] === '--species' && args[index + 1] !== undefined) ids.push(args[index + 1]);
    }
    if (ids.length === 0) return recipe.species;
    const chosen = ids.map((id) => speciesById(recipe, id));
    void flags;
    return chosen;
}

/**
 * Restore the credit line/extras the Blender exporter drops and strip an inert
 * clearcoat extension. Runs on the final exported bytes for every pipeline.
 */
function stampAttribution(species: SpeciesSpec, path: string): void {
    const result = applyAssetMetadata(path, {
        copyright: species.source.copyright,
        extras: {
            title: species.label,
            author: species.source.author,
            license: species.source.license,
            licenseUrl: species.source.licenseUrl,
            source: species.source.url,
            sourceSha256: species.source.sha256,
            modifications: modificationsFor(species)
        }
    });
    log(`  metadata: copyright restored, ${result.stripped} inactive clearcoat extension(s) stripped`);
}

function log(message: string): void {
    process.stdout.write(`${message}\n`);
}

function printViolations(label: string, violations: Violation[]): void {
    arrayEach(violations, ({ value }) => {
        log(`  ${label} [${value.code}] ${value.message}`);
    });
}

/** Download/extract the pinned Blender build into the workspace (no global install). */
function ensureBlender(paths: Paths): string {
    const binary = blenderBinary(paths.workspace);
    if (existsSync(binary)) {
        const version = runChecked(binary, ['--version'], { env: { ...process.env, HOME: join(paths.workspace, 'blender/home') } }).stdout.split('\n')[0];
        log(`Blender present: ${version}`);
        return binary;
    }
    const archive = join(paths.tmp, `blender-${BLENDER_VERSION}.tar.xz`);
    if (!existsSync(archive) || sha256File(archive) !== BLENDER_SHA256) {
        log(`Downloading Blender ${BLENDER_VERSION} (${BLENDER_URL})`);
        runChecked('curl', ['-sSL', '--fail', '-o', archive, BLENDER_URL]);
    }
    const digest = sha256File(archive);
    assert(digest === BLENDER_SHA256, `Blender archive sha256 ${digest} != pinned ${BLENDER_SHA256}`);
    log(`Extracting Blender into ${relativeToRepo(join(paths.workspace, 'blender'))}`);
    runChecked('tar', ['-xf', archive, '-C', join(paths.workspace, 'blender')]);
    assert(existsSync(binary), `Blender binary missing after extraction: ${binary}`);
    const version = runChecked(binary, ['--version'], { env: { ...process.env, HOME: join(paths.workspace, 'blender/home') } }).stdout.split('\n')[0];
    log(`Blender ready: ${version}`);
    return binary;
}

/** Shared Blender manifest: scripts never re-derive recipe values themselves. */
function speciesManifest(species: SpeciesSpec, paths: Paths, sourcePath: string): JsonRecord {
    return {
        id: species.id,
        label: species.label,
        source: sourcePath,
        output: outputPath(paths, species),
        report: blenderReportPath(paths, species),
        targetTris: species.targetTris,
        maxTextureEdge: species.maxTextureEdge,
        clips: species.clips.map((clip) => clip.name),
        loopClips: species.clips.filter((clip) => clip.loop).map((clip) => clip.name),
        airborneClips: species.clips.filter((clip) => clip.airborne === true).map((clip) => clip.name),
        walk: species.walk ?? null
    };
}

/**
 * Delete a stale output/report pair before a Blender run and require a fresh
 * report afterwards. Blender exits 0 even when its Python script raises, so the
 * presence + contents of the report (not the process status) are the real gate.
 */
function resetStage(output: string, report: string): void {
    if (existsSync(output)) rmSync(output);
    if (existsSync(report)) rmSync(report);
}

function assertStageReport(reportPath: string, label: string): void {
    assert(existsSync(reportPath), `${label}: Blender report missing (script crashed before writing it)`);
    const report = readJson<{ schema?: string; errors?: string[]; warnings?: string[] }>(reportPath);
    assert(typeof report.schema === 'string', `${label}: malformed Blender report`);
    assert((report.errors ?? []).length === 0, `${label}: Blender errors: ${(report.errors ?? []).join('; ')}`);
}

function runOptimize(recipe: AnimalRecipe, speciesList: SpeciesSpec[], paths: Paths): void {
    const binary = ensureBlender(paths);
    const script = join(TOOL_ROOT, 'scripts/optimize_glb.py');
    arrayEach(speciesList, ({ value: species }) => {
        if (species.pipeline !== 'glb-optimize') return;
        const source = verifySource(species);
        const input = join(paths.tmp, `${species.id}.optimize.json`);
        writeJson(input, speciesManifest(species, paths, source.path));
        ensureDir(join(paths.out, species.id));
        resetStage(outputPath(paths, species), blenderReportPath(paths, species));
        log(`Optimizing ${species.id}: ${Math.round(fileSize(source.path) / 1024)} KiB source`);
        runBlender(binary, script, ['--input', input], { workspace: paths.workspace, logDir: paths.logs, label: `optimize-${species.id}` });
        assert(existsSync(outputPath(paths, species)), `${species.id}: optimized GLB missing`);
        assertStageReport(blenderReportPath(paths, species), species.id);
        stampAttribution(species, outputPath(paths, species));
        log(`  -> ${relativeToRepo(outputPath(paths, species))} (${Math.round(fileSize(outputPath(paths, species)) / 1024)} KiB)`);
    });
}

function runElk(recipe: AnimalRecipe, speciesList: SpeciesSpec[], paths: Paths): void {
    const binary = ensureBlender(paths);
    const script = join(TOOL_ROOT, 'scripts/convert_elk.py');
    arrayEach(speciesList, ({ value: species }) => {
        if (species.pipeline !== 'blend-convert') return;
        const source = verifySource(species);
        const input = join(paths.tmp, `${species.id}.convert.json`);
        writeJson(input, speciesManifest(species, paths, source.path));
        ensureDir(join(paths.out, species.id));
        resetStage(outputPath(paths, species), blenderReportPath(paths, species));
        log(`Converting elk: ${relativeToRepo(source.path)}`);
        runBlender(binary, script, ['--input', input], { workspace: paths.workspace, logDir: paths.logs, label: `convert-${species.id}` });
        assert(existsSync(outputPath(paths, species)), `${species.id}: converted GLB missing`);
        assertStageReport(blenderReportPath(paths, species), species.id);
        stampAttribution(species, outputPath(paths, species));
        log(`  -> ${relativeToRepo(outputPath(paths, species))} (${Math.round(fileSize(outputPath(paths, species)) / 1024)} KiB)`);
    });
}

type VerifyOutcome = {
    species: SpeciesSpec;
    report: GlbReport;
    errors: Violation[];
    warnings: Violation[];
    reportPath: string;
};

function runVerify(recipe: AnimalRecipe, speciesList: SpeciesSpec[], paths: Paths): VerifyOutcome[] {
    const outcomes: VerifyOutcome[] = [];
    let failed = false;
    arrayEach(speciesList, ({ value: species }) => {
        const path = outputPath(paths, species);
        assert(existsSync(path), `${species.id}: missing output ${relativeToRepo(path)}; run --optimize/--elk first`);
        log(`Inspecting ${species.id}`);
        const report = inspectGlb(path);
        const sourceReport = species.pipeline === 'glb-optimize'
            ? inspectGlb(verifySource(species).path, { sampleAnimation: false })
            : undefined;
        const { errors, warnings } = validateGlbReport(report, species, sourceReport);
        const reportPath = inspectionPath(paths, species);
        const sourceSummary = sourceReport === undefined ? undefined : {
            path: relativeToRepo(verifySource(species).path),
            bytes: sourceReport.bytes,
            sha256: sourceReport.sha256,
            tris: Math.round(sourceReport.tris),
            materials: sourceReport.materials.map((material) => ({ name: material.name, doubleSided: material.doubleSided })),
            joints: sourceReport.skins[0]?.joints ?? 0,
            clips: sourceReport.clips.map((clip) => clip.name)
        };
        writeJson(reportPath, {
            schema: 'animal-inspection/v1',
            species: species.id,
            report,
            source: sourceSummary,
            validation: { errors, warnings }
        });
        const summary = report.clips.map((clip) => `${clip.name} ${clip.durationS.toFixed(2)}s`).join(', ');
        log(`  tris ${Math.round(report.tris)}, joints ${report.skins[0]?.joints ?? 0}, textures ${report.images.length}, bytes ${report.bytes}`);
        log(`  clips: ${summary}`);
        log(`  ground: min ${Math.min(...report.clips.map((clip) => clip.groundMinY)).toFixed(4)} m; loop seams <= ${Math.max(...report.clips.filter((clip) => clip.name !== '').map((clip) => clip.loopSeamDeg)).toFixed(2)} deg`);
        if (warnings.length > 0) {
            log(`  ${warnings.length} warning(s)`);
            printViolations('WARN', warnings);
        }
        if (errors.length > 0) {
            failed = true;
            log(`  ${errors.length} error(s)`);
            printViolations('ERROR', errors);
        }
        outcomes.push({ species, report, errors, warnings, reportPath });
    });
    assert(!failed, `verification failed for ${outcomes.filter((outcome) => outcome.errors.length > 0).map((outcome) => outcome.species.id).join(', ')}`);
    return outcomes;
}

/**
 * Render manifest: for each species, the default/idle clip, the terrain walk
 * and the fastest locomotion clip (flight for the gull), two frames each. The
 * Blender script re-imports the shipped GLB, so evidence covers actual bytes.
 */
function runRender(speciesList: SpeciesSpec[], paths: Paths, outcomes?: VerifyOutcome[]): void {
    const binary = ensureBlender(paths);
    const script = join(TOOL_ROOT, 'scripts/render_glb.py');
    const reports = new Map<string, GlbReport>();
    arrayEach(outcomes ?? [], ({ value }) => reports.set(value.species.id, value.report));
    const manifestSpecies: JsonRecord[] = [];
    arrayEach(speciesList, ({ value: species }) => {
        const path = outputPath(paths, species);
        assert(existsSync(path), `${species.id}: missing output for render`);
        const report = reports.get(species.id) ?? inspectGlb(path, { sampleAnimation: false });
        const pick = (names: string[]): string | undefined => names.find((name) => species.clips.some((clip) => clip.name === name));
        const idleName = species.clips.find((clip) => clip.default === true)?.name ?? 'Idle';
        const walkName = pick(['Walk', 'Trot']) ?? idleName;
        const runName = pick(['Run', 'Gallop', 'Fly', 'Glide']) ?? walkName;
        const framesFor = (clipName: string): number[] => {
            const measured = report.clips.find((clip) => clip.name === clipName);
            const duration = measured?.durationS ?? 1;
            return [Number((duration * 0.15).toFixed(3)), Number((duration * 0.55).toFixed(3))];
        };
        manifestSpecies.push({
            id: species.id,
            path,
            frontSign: -1,
            clips: [
                { name: idleName, frames: framesFor(idleName), kind: 'idle' },
                { name: walkName, frames: framesFor(walkName), kind: 'walk' },
                { name: runName, frames: framesFor(runName), kind: 'run' }
            ]
        });
    });
    const manifestPath = join(paths.tmp, 'render.json');
    writeJson(manifestPath, {
        rendersDir: paths.renders,
        reportPath: join(paths.reports, 'render-report.json'),
        fps: 24,
        species: manifestSpecies
    });
    log(`Rendering ${manifestSpecies.length} species x 3 clips x 2 frames`);
    runBlender(binary, script, ['--input', manifestPath], { workspace: paths.workspace, logDir: paths.logs, label: 'render', timeoutMs: 30 * 60 * 1000 });
    const reportPath = join(paths.reports, 'render-report.json');
    assert(existsSync(reportPath), 'render report missing');
    const report = readJson<{ renders?: unknown[]; errors?: string[]; warnings?: string[] }>(reportPath);
    assert((report.errors ?? []).length === 0, `render errors: ${(report.errors ?? []).join('; ')}`);
    log(`  ${report.renders?.length ?? 0} render(s) written; ${(report.warnings ?? []).length} warning(s)`);
}

function runAssembly(outcomes: VerifyOutcome[], paths: Paths): AssemblyBundle[] {
    const bundles: AssemblyBundle[] = [];
    arrayEach(outcomes, ({ value }) => {
        const context = {
            path: relativeToRepo(outputPath(paths, value.species)),
            modifications: modificationsFor(value.species),
            evidence: [
                ...evidenceRecords().map((entry) => entry.path),
                ...(existsSync(join(paths.reports, 'render-report.json')) ? [join(paths.reports, 'render-report.json')] : []),
                ...(existsSync(join(paths.reports, 'schema-validation.txt')) ? [join(paths.reports, 'schema-validation.txt')] : [])
            ],
            reportPath: value.reportPath,
            errors: value.errors.length,
            warnings: value.warnings.length
        };
        const bundle = buildAssemblyBundle(value.species, value.report, context);
        // Schema assertions mirror the Rust `deny_unknown_fields` contracts; a
        // manifest that drifts from cinematic.asset/v1 or assembly/v1 must fail
        // here, long before a future catalog promotion.
        const problems = [...validateAssetManifest(bundle.asset), ...validateAssemblyManifest(bundle.assembly)];
        assert(problems.length === 0, `${value.species.id}: manifest schema errors: ${problems.join('; ')}`);
        const base = join(paths.assemblies, value.species.id);
        writeJson(`${base}.asset.json`, bundle.asset);
        writeJson(`${base}.assembly.json`, bundle.assembly);
        writeJson(`${base}.evidence.json`, bundle.evidence);
        bundles.push(bundle);
        log(`Assembly ${bundle.assembly.id}: ${bundle.assembly.components.length} component(s), default ${bundle.asset.source.animation.clip} (${bundle.evidence.clips.find((clip) => clip.default)?.name ?? '?'}), group ${Object.keys(bundle.assembly.animation_groups).join(', ')}`);
        log(`  asset ${bundle.asset.id} uri ${bundle.asset.source.uri} bounds ${JSON.stringify(bundle.asset.bounds)}`);
    });
    return bundles;
}

function runLock(recipe: AnimalRecipe, speciesList: SpeciesSpec[], paths: Paths): void {
    const outputs: OutputRecord[] = [];
    const modifications: Record<string, string[]> = {};
    arrayEach(speciesList, ({ value: species }) => {
        const path = outputPath(paths, species);
        assert(existsSync(path), `${species.id}: cannot lock missing output`);
        const record = fileRecord(path);
        const reportPath = inspectionPath(paths, species);
        assert(existsSync(reportPath), `${species.id}: cannot lock missing inspection report`);
        outputs.push({
            species: species.id,
            path: record.path,
            bytes: record.bytes,
            sha256: record.sha256,
            report: relativeToRepo(reportPath),
            reportSha256: sha256File(reportPath)
        });
        modifications[species.id] = modificationsFor(species);
    });
    const lock = buildLock({ species: recipe.species, outputs, modifications });
    writeJson(LOCK_PATH, lock);
    log(`Lock written: ${relativeToRepo(LOCK_PATH)} (${outputs.length} outputs, ${evidenceRecords().length} evidence files)`);
}

function runCheck(recipe: AnimalRecipe, speciesList: SpeciesSpec[]): void {
    arrayEach(speciesList, ({ value: species }) => {
        const source = verifySource(species);
        log(`source ok ${species.id}: ${source.sha256.slice(0, 12)}… ${source.bytes} bytes`);
    });
    if (existsSync(LOCK_PATH)) {
        const lock = readJson<{ recipe?: { sha256?: string }; sources?: Array<{ species: string; sha256: string }> }>(LOCK_PATH);
        assert(lock.recipe?.sha256 === sha256File(join(TOOL_ROOT, 'recipe/animals.recipe.json')), 'lock is stale: recipe hash changed');
        arrayEach(lock.sources ?? [], ({ value }) => {
            const species = recipe.species.find((candidate) => candidate.id === value.species);
            assert(species !== undefined, `lock references unknown species ${value.species}`);
            assert(value.sha256 === species.source.sha256, `lock source hash mismatch for ${value.species}`);
        });
        log(`lock ok: ${lock.sources?.length ?? 0} source records`);
    } else {
        log('lock: not written yet');
    }
    log(`recipe ok: ${recipe.species.length} species, Blender ${BLENDER_VERSION} (${BLENDER_SHA256.slice(0, 12)}…)`);
}

function writeManifest(paths: Paths, recipe: AnimalRecipe, outcomes: VerifyOutcome[]): void {
    const speciesRows: JsonRecord[] = [];
    arrayEach(outcomes, ({ value }) => {
        speciesRows.push({
            id: value.species.id,
            label: value.species.label,
            output: fileRecord(outputPath(paths, value.species)),
            report: relativeToRepo(value.reportPath),
            tris: Math.round(value.report.tris),
            joints: value.report.skins[0]?.joints ?? 0,
            textures: value.report.images.length,
            bytes: value.report.bytes,
            clips: value.report.clips.map((clip) => ({ name: clip.name, durationS: Number(clip.durationS.toFixed(3)), loopSeamDeg: Number(clip.loopSeamDeg.toFixed(3)), loopSeamTranslationM: Number(clip.loopSeamTranslationM.toFixed(4)), groundMinY: Number(clip.groundMinY.toFixed(4)), groundMaxFrameMinY: Number(clip.groundMaxFrameMinY.toFixed(4)), rootWorldDriftM: Number(clip.rootWorldDriftM.toFixed(4)), rootWorldNetDriftM: Number(clip.rootWorldNetDriftM.toFixed(4)) })),
            errors: value.errors,
            warnings: value.warnings
        });
    });
    writeJson(join(paths.reports, 't37-manifest.json'), {
        schema: 'animal-authoring.manifest/v1',
        roster: recipe.roster,
        blender: { version: BLENDER_VERSION, url: BLENDER_URL, sha256: BLENDER_SHA256 },
        workspace: relativeToRepo(paths.workspace),
        species: speciesRows,
        limitations: [
            'Vinish sources are semi-realistic, game-grade assets; this roster does not claim scan/photoreal quality.',
            'Decimation and per-frame ground clamping alter the source animation curves; the exported clips are the authored T37 result, not byte-identical source motion.',
            'The elk keeps its original low-poly density (4,924 tris) and 512 px maps; its Walk is an original procedural FK gait, not motion capture.',
            'Herring-gull Fly/Glide are airborne clips: Glide legitimately never touches the ground, and Fly dips ~2 cm below the plane at one frame (source motion, preserved).',
            'No production-wasm loader playback was exercised: the manifests validate/resolve through cinematic-core, but T37 does not build the wasm app or register the assets.'
        ],
        validation: {
            schemaValidation: existsSync(join(paths.reports, 'schema-validation.txt')) ? relativeToRepo(join(paths.reports, 'schema-validation.txt')) : null,
            renderReport: existsSync(join(paths.reports, 'render-report.json')) ? relativeToRepo(join(paths.reports, 'render-report.json')) : null,
            renders: readJson<{ renders?: unknown[] }>(join(paths.reports, 'render-report.json')).renders?.length ?? 0
        },
        stoppedBefore: ['runtime loader integration', 'catalog promotion', 'public asset copy']
    });
    const lines = speciesRows.map((row) => `${row.id}\t${row.tris} tris\t${row.joints} joints\t${row.bytes} B`);
    writeText(join(paths.reports, 't37-summary.txt'), `${lines.join('\n')}\n`);
}

function main(): void {
    const args = process.argv.slice(2);
    const flags = argFlags(args);
    const selectedModes = MODE_FLAGS.filter((entry) => flags.has(entry.flag)).map((entry) => entry.mode);
    assert(selectedModes.length > 0, `no mode given; use one of ${MODE_FLAGS.map((entry) => entry.flag).join(' ')}`);
    const workspaceArgument = argValue(args, '--workspace', 'Temp/t37') ?? 'Temp/t37';
    const recipe = loadRecipe();
    const speciesList = selectedSpecies(recipe, flags, args);
    const modes = selectedModes.includes('all') ? (['blender', 'optimize', 'elk', 'verify', 'render', 'assembly', 'lock'] as Mode[]) : selectedModes;

    // Bundle mode is a pure read of the source workspace, so it must not create the
    // usual out/reports/renders scaffolding in its own `--workspace` first. It can
    // also be combined with later modes for a chained run.
    if (modes.includes('bundle')) {
        const summary = writePromotionBundle(recipe, speciesList, {
            workspace: workspaceArgument,
            sourceWorkspace: argValue(args, '--source-workspace', 'Temp/t37') ?? 'Temp/t37',
            bundleDirectory: argValue(args, '--bundle-dir')
        });
        log(
            `BUNDLE_OK root=${summary.root} plan=${summary.plan} files=${summary.files} bytes=${summary.bytes} assets=${summary.assets} assemblies=${summary.assemblies} glbs=${summary.glbs}`
        );
    }
    if (modes.every((mode) => mode === 'bundle')) {
        log('done: bundle');
        return;
    }

    const paths = makePaths(workspaceArgument);
    let verified: VerifyOutcome[] | undefined;
    if (modes.includes('check')) runCheck(recipe, speciesList);
    if (modes.includes('blender')) ensureBlender(paths);
    if (modes.includes('optimize')) runOptimize(recipe, speciesList, paths);
    if (modes.includes('elk')) runElk(recipe, speciesList, paths);
    if (modes.includes('verify')) verified = runVerify(recipe, speciesList, paths);
    if (modes.includes('render')) runRender(speciesList, paths, verified);
    if (modes.includes('assembly')) {
        const outcomes = verified ?? runVerify(recipe, speciesList, paths);
        const bundles = runAssembly(outcomes, paths);
        const summaries = bundles.map((bundle) => assemblySummary(bundle));
        writeJson(join(paths.reports, 'assemblies.json'), {
            schema: 'animal-authoring.assemblies/v1',
            note: 'cinematic.asset/v1 + cinematic.assembly/v1 manifests emitted to Temp only; no promotion.',
            assemblies: summaries
        });
    }
    if (modes.includes('lock')) runLock(recipe, speciesList, paths);
    if (verified !== undefined) writeManifest(paths, recipe, verified);
    log(`done: ${modes.join(', ')}`);
}

main();
