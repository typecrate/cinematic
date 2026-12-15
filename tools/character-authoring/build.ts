/**
 * Tracked entrypoint for the open-base cinematic knight character pipeline.
 *
 * Run from the cinematic package root (packages/typecrate/cinematic in the
 * monorepo, or the standalone cinematic checkout):
 *   yarn vite-node tools/character-authoring/build.ts --check
 *   yarn vite-node tools/character-authoring/build.ts --generate --workspace Temp/t26
 *   yarn vite-node tools/character-authoring/build.ts --render --workspace Temp/t26
 *   yarn vite-node tools/character-authoring/build.ts --browser --workspace Temp/t26
 *   yarn vite-node tools/character-authoring/build.ts --all --workspace Temp/t26
 *
 * Safety: every workspace/cache path is required to live under a `Temp/` path
 * segment. Production public/pkg, catalog and dashboard files are never written.
 *
 * The default `--all` mode is intentionally explicit rather than wired into app
 * or test builds: regenerating the MPFB source is a minutes-scale authoring job,
 * not a per-build step.
 */

import { copyFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
import {
    REPO_ROOT,
    TOOL_ROOT,
    assert,
    assertApprovedHosts,
    assertInsideTemp,
    blenderEnvironment,
    ensureDir,
    fileRecord,
    readJson,
    relativeToRepo,
    runCommand,
    sha256File,
    writeJson
} from './lib/util';
import {
    LOCK_PATH,
    RECIPE_PATH,
    artifactById,
    assertResolvedInputsExist,
    compareRecipeAndLock,
    extractionPath,
    resolveInputs
} from './lib/config';
import { ensureCache, ensureMpfbExtension, ensureSystemData, summarizeCache, verifyBlender } from './lib/cache';
import { canonicalizeGlbTangents, inspectGlb, validateComponentAssemblies, type GlbReport } from './lib/glb';

type Mode = 'check' | 'generate' | 'inspect' | 'render' | 'browser' | 'promote' | 'all';
type BuildLogger = (message: string) => void;

const MODE_FLAGS: Array<{ flag: string; mode: Mode }> = [
    { flag: '--check', mode: 'check' },
    { flag: '--generate', mode: 'generate' },
    { flag: '--inspect', mode: 'inspect' },
    { flag: '--render', mode: 'render' },
    { flag: '--browser', mode: 'browser' },
    { flag: '--promote', mode: 'promote' },
    { flag: '--all', mode: 'all' }
];

function argValue(args: string[], name: string, fallback: string): string {
    const index = args.indexOf(name);
    return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
}

function hasFlag(args: string[], name: string): boolean {
    return args.includes(name);
}

function parseMode(args: string[]): Mode {
    const selected = MODE_FLAGS.filter((entry) => args.includes(entry.flag)).map((entry) => entry.mode);
    if (selected.includes('all')) return 'all';
    if (selected.includes('check')) return 'check';
    if (selected.includes('generate')) return 'generate';
    if (selected.includes('inspect')) return 'inspect';
    if (selected.includes('render')) return 'render';
    if (selected.includes('browser')) return 'browser';
    if (selected.includes('promote')) return 'promote';
    // A bare invocation is the complete evidence build. `--check` remains the
    // cheap validation mode for CI or a pre-flight review.
    return 'all';
}

function usage(): void {
    console.log(
        [
            'yarn vite-node tools/character-authoring/build.ts [mode] [options]',
            '',
            'Modes:',
            '  --check      verify recipe/lock/cache/toolchain; inspect existing GLBs when present',
            '  --generate   verify cache, generate source + combined/head/body/armour GLBs, inspect them',
            '  --inspect    re-run structural validation on existing GLBs',
            '  --render     reload each GLB in Blender and render evidence',
            '  --browser    load all four GLBs through production cinematic wasm in a scratch browser',
            '  --promote    copy the four final GLBs into the cinematic package and write provenance',
            '  --all        generate + render + browser (default)',
            '',
            'Options:',
            '  --workspace <path>   scratch root inside Temp (default Temp/character-authoring)',
            '  --cache <path>       verified download/extraction cache (default <workspace>/cache)',
            '  --with-armour        accepted for compatibility; armour is always on',
            '  --armour-module <p>  override the recipe.armour.module path',
            '  --help'
        ].join('\n')
    );
}

const ARGS = process.argv.slice(2);
if (hasFlag(ARGS, '--help')) {
    usage();
    process.exit(0);
}

const MODE = parseMode(ARGS);
const WORKSPACE = assertInsideTemp(argValue(ARGS, '--workspace', 'Temp/character-authoring'));
const CACHE_ROOT = assertInsideTemp(argValue(ARGS, '--cache', join(WORKSPACE, 'cache')));
const LOG_DIR = ensureDir(join(WORKSPACE, 'logs'));
const ENV = blenderEnvironment(WORKSPACE);
const USER_RESOURCES = join(WORKSPACE, 'blender-resources');
const MPFB_DATA_ROOT = join(USER_RESOURCES, 'extensions', '.user', 'user_default', 'mpfb', 'data');
// Armour is part of the final asset set and there is no shipped unarmoured variant:
// the `body` component already is the headless body+clothes debug view. `--with-armour`
// stays accepted so a T23-era command line keeps working.
const WITH_ARMOUR = true;
// The armour module is tracked package source, not a Temp output, so it is
// deliberately not passed through assertInsideTemp. The default comes from the
// recipe after the recipe/lock are loaded; an explicit flag still wins.
const ARMOUR_MODULE_OVERRIDE = argValue(ARGS, '--armour-module', '');
const OUT_DIR = join(WORKSPACE, 'out');
const RENDERS_DIR = join(WORKSPACE, 'renders');
const EVIDENCE_DIR = join(WORKSPACE, 'evidence');
const BLOB_DIR = join(WORKSPACE, 'browser');
// Playwright's browser binaries live in the user cache, not in the isolated
// Blender HOME. Reading those shared binaries is safe; all profiles/temp are
// written under this workspace by browser/run.ts.
const PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright');

mkdirSync(WORKSPACE, { recursive: true });
mkdirSync(CACHE_ROOT, { recursive: true });
mkdirSync(OUT_DIR, { recursive: true });
mkdirSync(RENDERS_DIR, { recursive: true });
mkdirSync(EVIDENCE_DIR, { recursive: true });

const { recipe, lock } = compareRecipeAndLock(RECIPE_PATH, LOCK_PATH);
assertApprovedHosts(lock.artifacts.map((artifact) => ({ id: artifact.id, url: artifact.url })), lock.approvedHosts);

// Armour module + output locations are data-driven and package-relative. REPO_ROOT
// now resolves to the cinematic package root, so the four final GLBs live in its
// served public tree; raw .blend sources never leave Temp.
const ARMOUR_MODULE = ARMOUR_MODULE_OVERRIDE.length > 0
    ? ARMOUR_MODULE_OVERRIDE
    : join(REPO_ROOT, String(recipe.armour?.module ?? 'tools/character-authoring/armour.py'));
const PUBLIC_PEOPLE_DIR = join(REPO_ROOT, 'public/assets/people');
const OUTPUT_NAMES = recipe.export.outputNames as Record<string, string>;
const COMPONENTS = ['combined', 'head', 'body', 'armour'] as const;
type ComponentName = (typeof COMPONENTS)[number];

const BLENDER_ARTIFACT = artifactById(lock, 'blender');
const BLENDER = join(extractionPath(CACHE_ROOT, BLENDER_ARTIFACT), 'blender-4.5.17-linux-x64', 'blender');

const log: BuildLogger = (message) => console.log(`[character-authoring] ${message}`);

// Evidence and published provenance must never contain the operator's absolute
// checkout path. Keep the byte/hash fields, but rewrite `path` package-relative.
function relativeFileRecord(path: string): { path: string; bytes: number; sha256: string; relativePath: string } {
    const relativePath = relativeToRepo(path);
    return { ...fileRecord(path), path: relativePath, relativePath };
}

type GenerationReport = {
    success: boolean;
    blenderVersion: string;
    heightNormalization: Record<string, number>;
    exportHeightM: number;
    groundShiftM: number;
    helperRemoval: { before: number; after: number };
    assets: Record<string, { object: string; vertices: number; polygons: number }>;
    textures: Array<{ mapId: string; path: string; bytes: number; width: number; height: number; colorspace: string; sha256: string }>;
    exports: Record<string, { path: string; bytes: number; objects: string[] }>;
    exportObjects: Array<{ name: string; vertices: number; polygons: number; triangles: number; materials: string[]; modifiers: string[]; vertexGroups: number }>;
    split: Record<string, unknown>;
    skinning: Record<string, unknown>;
    sourceBlend: { path: string; bytes: number };
    exportBlend: { path: string; bytes: number };
    garmentPush: Record<string, { moved: number; minSignedDistanceM: number }>;
    teeth: { ratio: number; vertices: number; polygons: number };
    warnings: string[];
    errors: string[];
    [key: string]: unknown;
};

type GlbAggregate = {
    generatedAt: string;
    components: Record<string, GlbReport>;
    checks: Record<string, unknown>;
};

let cacheSummary: ReturnType<typeof summarizeCache> | null = null;

function ensureToolchain(requireBlender: boolean): { version: string; extensionVersion: string | null; systemFiles: number } {
    if (!existsSync(BLENDER)) {
        assert(!requireBlender, `Blender missing at ${BLENDER}; run --generate once to populate the cache`);
        return { version: 'missing', extensionVersion: null, systemFiles: 0 };
    }
    const version = verifyBlender(BLENDER, ENV, LOG_DIR);
    const manifest = join(USER_RESOURCES, 'extensions', 'user_default', 'mpfb', 'blender_manifest.toml');
    let extensionVersion: string | null = null;
    if (!existsSync(manifest)) {
        assert(!requireBlender, `MPFB extension missing at ${manifest}; run --generate once to install it`);
    } else {
        extensionVersion = readFileSync(manifest, 'utf8').match(/^version\s*=\s*"([^"]+)"/m)?.[1] ?? null;
    }
    let systemFiles = 0;
    if (existsSync(join(MPFB_DATA_ROOT, 'clothes'))) {
        const result = ensureSystemData(join(CACHE_ROOT, 'extracted', 'makehuman-system'), MPFB_DATA_ROOT, 'check');
        systemFiles = result.files;
    } else {
        assert(!requireBlender, `MPFB system data missing at ${MPFB_DATA_ROOT}; run --generate once`);
    }
    return { version, extensionVersion, systemFiles };
}

async function ensureBuildToolchain(): Promise<{ cache: Awaited<ReturnType<typeof ensureCache>>; version: string; extensionVersion: string | null; systemFiles: number }> {
    const cache = await ensureCache(lock, CACHE_ROOT, 'build');
    cacheSummary = summarizeCache(cache);
    assert(cache.missing.length === 0, `cache verification failed: ${cache.missing.join('\n')}`);
    ensureDir(USER_RESOURCES);
    const extension = ensureMpfbExtension(BLENDER, artifactById(lock, 'mpfb') ? join(CACHE_ROOT, 'downloads', artifactById(lock, 'mpfb').filename) : '', USER_RESOURCES, ENV, LOG_DIR);
    const systemExtraction = extractionPath(CACHE_ROOT, artifactById(lock, 'makehuman-system'));
    const system = ensureSystemData(systemExtraction, MPFB_DATA_ROOT, 'build');
    const version = verifyBlender(BLENDER, ENV, LOG_DIR);
    return { cache, version, extensionVersion: extension.version, systemFiles: system.files };
}

function componentPaths(): Record<ComponentName, string> {
    return {
        combined: join(OUT_DIR, OUTPUT_NAMES.combined),
        head: join(OUT_DIR, OUTPUT_NAMES.head),
        body: join(OUT_DIR, OUTPUT_NAMES.body),
        armour: join(OUT_DIR, OUTPUT_NAMES.armour)
    };
}

function inspectOutputs(write = true, comparePublished = true): GlbAggregate {
    const paths = componentPaths();
    for (const path of Object.values(paths)) assert(existsSync(path), `missing GLB: ${path}`);
    const combined = inspectGlb(paths.combined, recipe, 'combined');
    const head = inspectGlb(paths.head, recipe, 'head');
    const body = inspectGlb(paths.body, recipe, 'body');
    const armour = inspectGlb(paths.armour, recipe, 'armour');
    // The union/IBM check is the structural proof that the four published files
    // are one asset set, not four separately generated characters.
    validateComponentAssemblies(combined, head, body, armour, recipe);
    assert(
        armour.meshes.length === recipe.components.armour.nodes.length,
        `armour file has ${armour.meshes.length} meshes, recipe pins ${recipe.components.armour.nodes.length}`
    );
    assert(
        combined.meshes.length === recipe.components.combined.nodes.length,
        `combined file has ${combined.meshes.length} meshes, recipe pins ${recipe.components.combined.nodes.length}`
    );
    // Explicit "no nude base / no debug raw mesh" guard: every published mesh must
    // be one of the pinned component nodes.
    const pinned = new Set(recipe.components.combined.nodes);
    for (const report of [combined, head, body, armour]) {
        for (const mesh of report.meshes) {
            assert(pinned.has(mesh.nodeNames[0]), `${report.component} contains unpinned mesh ${mesh.nodeNames[0]}`);
        }
    }

    const budgets = recipe.export.fileBudgetsBytes as Record<string, number>;
    for (const [name, report] of Object.entries({ combined, head, body, armour })) {
        assert(report.file.bytes <= budgets[name], `${name}.glb ${report.file.bytes} exceeds budget ${budgets[name]}`);
    }

    // Cross-check the Blender texture report's colorspaces and the material map
    // declarations. The GLB itself stores no colorspace tag, so this is the one
    // place where sRGB vs linear is provable.
    const expectedColorspace = new Map<string, string>();
    for (const material of Object.values(recipe.materials)) {
        if (material.baseColorMap) expectedColorspace.set(material.baseColorMap, 'sRGB');
        if (material.normalMap) expectedColorspace.set(material.normalMap, 'Non-Color');
        if (material.ormMap) expectedColorspace.set(material.ormMap, 'Non-Color');
    }
    const generationPath = join(OUT_DIR, 'generation-report.json');
    const generation = existsSync(generationPath) ? readJson<GenerationReport>(generationPath) : null;
    if (generation?.textures) {
        for (const texture of generation.textures) {
            const expected = expectedColorspace.get(texture.mapId);
            if (expected) assert(texture.colorspace === expected, `${texture.mapId}: colorspace ${texture.colorspace} != ${expected}`);
        }
        for (const mapId of expectedColorspace.keys()) {
            assert(
                generation.textures.some((texture) => texture.mapId === mapId),
                `generation report is missing texture ${mapId}`
            );
        }
    }

    const reports: Record<ComponentName, GlbReport> = { combined, head, body, armour };

    // Deterministic-regeneration guard: byte hashes of armour-bearing files vary
    // only because Blender's exporter splits vertices differently across identical
    // runs (same positions/triangles/materials). The structural fingerprint is
    // stable, so a fresh build must match the published set or the published GLBs
    // are stale and need `--generate` + `--promote`.
    const publishedProvenance = join(PUBLIC_PEOPLE_DIR, 'provenance.json');
    if (comparePublished && existsSync(publishedProvenance)) {
        const published = readJson<{ outputs?: Record<string, { structuralSha256?: string }> }>(publishedProvenance);
        for (const component of COMPONENTS) {
            const expected = published.outputs?.[component]?.structuralSha256;
            if (expected === undefined) continue;
            assert(
                reports[component].structuralSha256 === expected,
                `${component} structural fingerprint ${reports[component].structuralSha256} != published ${expected}; rebuild and re-promote`
            );
        }
    }

    const aggregate: GlbAggregate = {
        generatedAt: new Date().toISOString(),
        components: reports,
        checks: {
            componentPartition: true,
            armourUnion: true,
            inverseBindMatricesShared: true,
            rootIdentity: COMPONENTS.every((name) => reports[name].rootNodeIsIdentity),
            textureBytes: combined.embeddedTextureBytes,
            textureBudget: recipe.export.maxTextureBytes,
            vramBytesUncompressed: combined.vramBytesUncompressed,
            fileBudgets: budgets,
            totals: {
                combined: combined.totals,
                head: head.totals,
                body: body.totals,
                armour: armour.totals
            },
            structural: Object.fromEntries(COMPONENTS.map((component) => [component, reports[component].structuralSha256])),
            colorspaces: Object.fromEntries(expectedColorspace)
        }
    };
    if (write) writeJson(join(OUT_DIR, 'glb-report.json'), aggregate);
    return aggregate;
}

function runGeneration(): GenerationReport {
    assert(existsSync(BLENDER), `Blender missing at ${BLENDER}; cache extraction failed`);
    const inputs = resolveInputs(recipe, lock, WORKSPACE, CACHE_ROOT, BLENDER, USER_RESOURCES);
    assertResolvedInputsExist(inputs);
    const inputPath = join(OUT_DIR, 'generation-input.json');
    writeJson(inputPath, {
        recipePath: RECIPE_PATH,
        lockPath: LOCK_PATH,
        workspace: WORKSPACE,
        outDir: OUT_DIR,
        texturesDir: join(OUT_DIR, 'textures'),
        assets: inputs.assets,
        textures: inputs.textures,
        armour: {
            enabled: WITH_ARMOUR,
            module: WITH_ARMOUR ? ARMOUR_MODULE : null
        }
    });
    runCommand(BLENDER, ['-b', '--factory-startup', '--python', join(TOOL_ROOT, 'scripts/generate_character.py'), '--', '--input', inputPath], {
        env: ENV,
        logPath: join(LOG_DIR, 'generate.log'),
        timeoutMs: 30 * 60 * 1000
    });
    const reportPath = join(OUT_DIR, 'generation-report.json');
    assert(existsSync(reportPath), `generation report missing: ${reportPath}`);
    const report = readJson<GenerationReport>(reportPath);
    assert(report.success === true, `generation did not succeed: ${report.errors.join('; ')}`);
    const armourReport = report.armour as { enabled?: boolean; objectCount?: number; clearance?: Record<string, number> } | undefined;
    assert(armourReport?.enabled === true, 'generation report says armour was not built; final exports require it');
    assert(
        armourReport?.objectCount === recipe.components.armour.nodes.length,
        `generation built ${armourReport?.objectCount} armour objects, recipe pins ${recipe.components.armour.nodes.length}`
    );
    assert(
        Object.keys(report.exports).sort().join(',') === [...COMPONENTS].sort().join(','),
        `generation exports ${Object.keys(report.exports).join(',')} do not match ${COMPONENTS.join(',')}`
    );
    for (const [name, exported] of Object.entries(report.exports)) {
        assert(existsSync(exported.path), `${name} export missing: ${exported.path}`);
        assert(sha256File(exported.path).length === 64, `${name} export unreadable`);
    }
    // Absorb Blender's last-bit tangent nondeterminism before inspection and
    // browser evidence. See canonicalizeGlbTangents for the measured 1-ULP diff.
    const canonicalization: Record<string, unknown> = {};
    for (const [name, exported] of Object.entries(report.exports)) {
        canonicalization[name] = canonicalizeGlbTangents(exported.path);
    }
    report.canonicalization = canonicalization;
    writeJson(reportPath, report);
    writeJson(join(OUT_DIR, 'canonicalization.json'), canonicalization);
    return report;
}

function writeProvenance(generation: GenerationReport | null, glbAggregate: GlbAggregate | null, extra: Record<string, unknown> = {}): void {
    const records: Record<string, unknown> = {};
    for (const artifact of lock.artifacts) {
        const local =
            artifact.kind === 'zip-member'
                ? join(CACHE_ROOT, 'downloads', 'materials', artifact.filename)
                : join(CACHE_ROOT, 'downloads', artifact.filename);
        records[artifact.id] = existsSync(local)
            ? { ...relativeFileRecord(local), license: artifact.license, provenance: artifact.provenance }
            : { localPath: relativeToRepo(local), verified: false, license: artifact.license, provenance: artifact.provenance };
    }
    const sourceBlend = generation?.sourceBlend && existsSync(generation.sourceBlend.path) ? relativeFileRecord(generation.sourceBlend.path) : null;
    const exportBlend = generation?.exportBlend && existsSync(generation.exportBlend.path) ? relativeFileRecord(generation.exportBlend.path) : null;
    const glbs: Record<string, unknown> = {};
    if (generation) {
        for (const [name, exported] of Object.entries(generation.exports)) {
            if (existsSync(exported.path)) {
                glbs[name] = {
                    ...relativeFileRecord(exported.path),
                    objects: exported.objects,
                    structuralSha256: glbAggregate?.components[name]?.structuralSha256 ?? null
                };
            }
        }
    }
    const workspaceArg = relativeToRepo(WORKSPACE);
    const cacheArg = relativeToRepo(CACHE_ROOT);
    writeJson(join(OUT_DIR, 'provenance.json'), {
        schema: 'typecrate.character-authoring.provenance/v1',
        generatedAt: new Date().toISOString(),
        recipe: relativeFileRecord(RECIPE_PATH),
        downloadLock: relativeFileRecord(LOCK_PATH),
        environment: {
            repo: '.',
            workspace: workspaceArg,
            cache: cacheArg,
            blender: relativeToRepo(BLENDER),
            blenderVersion: generation?.blenderVersion ?? null,
            isolatedEnv: {
                HOME: relativeToRepo(ENV.HOME ?? ''),
                XDG_CONFIG_HOME: relativeToRepo(ENV.XDG_CONFIG_HOME ?? ''),
                XDG_CACHE_HOME: relativeToRepo(ENV.XDG_CACHE_HOME ?? ''),
                BLENDER_USER_RESOURCES: relativeToRepo(ENV.BLENDER_USER_RESOURCES ?? ''),
                TMPDIR: relativeToRepo(ENV.TMPDIR ?? '')
            }
        },
        cache: cacheSummary,
        artifacts: records,
        sourceBlend,
        exportBlend,
        glbs,
        glbChecks: glbAggregate?.checks ?? null,
        commands: {
            generate: `yarn vite-node tools/character-authoring/build.ts --generate --workspace ${workspaceArg} --cache ${cacheArg}`,
            inspect: `yarn vite-node tools/character-authoring/build.ts --inspect --workspace ${workspaceArg} --cache ${cacheArg}`,
            render: `yarn vite-node tools/character-authoring/build.ts --render --workspace ${workspaceArg} --cache ${cacheArg}`,
            browser: `yarn vite-node tools/character-authoring/build.ts --browser --workspace ${workspaceArg} --cache ${cacheArg}`
        },
        ...extra
    });
}

function writeBuildReport(generation: GenerationReport | null, glbAggregate: GlbAggregate | null, extra: Record<string, unknown> = {}): void {
    const combined = glbAggregate?.components.combined;
    const summary = {
        schema: 'typecrate.character-authoring.build-report/v1',
        status: generation?.success === true ? 'pass' : 'partial',
        recipeId: recipe.recipeId,
        mode: MODE,
        workspace: relativeToRepo(WORKSPACE),
        cache: relativeToRepo(CACHE_ROOT),
        generatedAt: new Date().toISOString(),
        toolchain: {
            blender: BLENDER,
            blenderVersion: generation?.blenderVersion ?? null,
            lesson: 'pinned Blender 4.5.17 LTS; MPFB 2.0.18; Temp-isolated BLENDER_USER_RESOURCES'
        },
        source: generation
            ? {
                  blend: fileRecord(generation.sourceBlend.path),
                  exportBlend: fileRecord(generation.exportBlend.path),
                  heightNormalization: generation.heightNormalization,
                  exportHeightM: generation.exportHeightM,
                  groundShiftM: generation.groundShiftM,
                  helperRemoval: generation.helperRemoval,
                  split: generation.split,
                  canonicalization: generation.canonicalization,
                  skinning: generation.skinning,
                  garmentPush: generation.garmentPush,
                  teeth: generation.teeth,
                  armour: generation.armour ?? null,
                  influenceLimits: generation.influenceLimits ?? null
              }
            : null,
        glbs: generation
            ? Object.fromEntries(
                  Object.entries(generation.exports).map(([name, exported]) => [
                      name,
                      {
                          ...fileRecord(exported.path),
                          objects: exported.objects,
                          totals: glbAggregate?.components[name]?.totals ?? null,
                          bounds: glbAggregate?.components[name]?.worldBounds ?? null,
                          images: glbAggregate?.components[name]?.images.length ?? null,
                          textureBytes: glbAggregate?.components[name]?.embeddedTextureBytes ?? null,
                          vramBytesUncompressed: glbAggregate?.components[name]?.vramBytesUncompressed ?? null
                      }
                  ])
              )
            : null,
        textures: generation?.textures ?? null,
        materials: combined?.materials ?? null,
        checks: glbAggregate?.checks ?? null,
        quality: recipe.quality,
        warnings: generation?.warnings ?? [],
        unrun: [
            'animation/clip export, facial morphs, runtime LOD and KTX2 for the character set',
            'measured renderer vertex/triangle metrics for external GLBs',
            'production IBL/environment lighting, cloth simulation and strand hair'
        ],
        ...extra
    };
    writeJson(join(OUT_DIR, 'build-report.json'), summary);
}

function runRender(): Record<string, unknown> {
    const paths = componentPaths();
    for (const path of Object.values(paths)) assert(existsSync(path), `missing GLB for render: ${path}`);
    const inputPath = join(OUT_DIR, 'render-input.json');
    writeJson(inputPath, {
        workspace: WORKSPACE,
        outDir: OUT_DIR,
        rendersDir: RENDERS_DIR,
        reportPath: join(OUT_DIR, 'render-report.json'),
        frontSign: -1,
        // Every evidence image is rendered from the re-imported GLB bytes, not the
        // authoring scene, so armour/texture/alpha defects would show up here.
        files: [
            { id: 'combined', path: paths.combined, component: 'combined', headClose: true, detailClose: true, armourClose: true, posedJoints: true },
            { id: 'head', path: paths.head, component: 'head', headClose: true },
            { id: 'body', path: paths.body, component: 'body', detailClose: true },
            { id: 'armour', path: paths.armour, component: 'armour', armourClose: true, posedJoints: true }
        ],
        // Importing the three components into one scene proves they land on the
        // same rig/coordinates; the combined file must match this render.
        assembled: [{ id: 'assembled', paths: [paths.head, paths.body, paths.armour] }]
    });
    runCommand(BLENDER, ['-b', '--factory-startup', '--python', join(TOOL_ROOT, 'scripts/render_glb.py'), '--', '--input', inputPath], {
        env: ENV,
        logPath: join(LOG_DIR, 'render.log'),
        timeoutMs: 30 * 60 * 1000
    });
    const reportPath = join(OUT_DIR, 'render-report.json');
    assert(existsSync(reportPath), `render report missing: ${reportPath}`);
    const report = readJson<{ success: boolean; renders: Array<{ file: string; bytes: number; sha256: string }>; warnings: string[]; skinning?: Record<string, unknown> }>(reportPath);
    assert(report.success === true, 'render report did not succeed');
    assert(report.renders.length >= 18, `expected at least 18 renders, got ${report.renders.length}`);
    return { report: relativeToRepo(reportPath), renders: report.renders, skinning: report.skinning ?? null, warnings: report.warnings };
}

function runBrowser(): Record<string, unknown> {
    const paths = componentPaths();
    const productionPkg = join(REPO_ROOT, 'public/pkg');
    const wasm = join(productionPkg, 'cinematic_engine_bg.wasm');
    const js = join(productionPkg, 'cinematic_engine.js');
    assert(existsSync(wasm) && existsSync(js), `production cinematic wasm missing at ${productionPkg}`);
    const publicDir = ensureDir(join(BLOB_DIR, 'public'));
    const distDir = ensureDir(join(BLOB_DIR, 'dist'));
    const pkgDir = ensureDir(join(publicDir, 'pkg'));
    const assetsDir = ensureDir(join(publicDir, 'assets/people'));
    copyFileSync(js, join(pkgDir, 'cinematic_engine.js'));
    copyFileSync(wasm, join(pkgDir, 'cinematic_engine_bg.wasm'));
    // The harness serves exactly the four files under test, at the same
    // assets/people/ URI shape the published dashboard will use.
    const browserAssets = COMPONENTS.map((component) => {
        const uri = `assets/people/${OUTPUT_NAMES[component]}`;
        copyFileSync(paths[component], join(assetsDir, OUTPUT_NAMES[component]));
        return {
            id: `cinematic.person.scarlet-knight${component === 'combined' ? '' : `-${component}`}`,
            component,
            uri,
            name: `Scarlet Knight ${component}`,
            glb: paths[component]
        };
    });
    const browserEnv = {
        ...ENV,
        CHARACTER_AUTHORING_BROWSER_PUBLIC: publicDir,
        CHARACTER_AUTHORING_BROWSER_DIST: distDir
    };
    runCommand('yarn', ['vite', 'build', '--config', join(TOOL_ROOT, 'browser/vite.config.ts')], {
        env: browserEnv,
        logPath: join(LOG_DIR, 'browser-build.log'),
        timeoutMs: 10 * 60 * 1000
    });
    const inputPath = join(BLOB_DIR, 'browser-input.json');
    writeJson(inputPath, {
        appDir: distDir,
        evidenceDir: join(EVIDENCE_DIR, 'browser'),
        // The Playwright harness keeps its persistent Chromium profile and temp
        // files inside the task workspace, never in /tmp or the user's home.
        workspace: WORKSPACE,
        recipePath: RECIPE_PATH,
        assets: browserAssets,
        timeoutMs: 240_000
    });
    runCommand('yarn', ['vite-node', join(TOOL_ROOT, 'browser/run.ts'), '--', '--input', inputPath], {
        env: {
            ...ENV,
            TMPDIR: ensureDir(join(WORKSPACE, 'tmp')),
            PLAYWRIGHT_BROWSERS_PATH
        },
        logPath: join(LOG_DIR, 'browser-run.log'),
        timeoutMs: 10 * 60 * 1000
    });
    const summaryPath = join(EVIDENCE_DIR, 'browser/run-summary.json');
    assert(existsSync(summaryPath), `browser summary missing: ${summaryPath}`);
    const summary = readJson<{ status: string; ready?: { readyMs: number }; network?: { glbRequests: Array<{ status: number }> }; console?: { errors: unknown[]; pageErrors: unknown[] }; webgl?: { error: number; lost: boolean } }>(summaryPath);
    assert(summary.status === 'succeeded', `browser run failed: ${JSON.stringify(summary)}`);
    assert(summary.webgl?.error === 0 && summary.webgl.lost === false, 'browser WebGL context error');
    assert((summary.console?.errors.length ?? 0) === 0, 'browser console errors');
    assert((summary.console?.pageErrors.length ?? 0) === 0, 'browser page errors');
    assert(summary.network?.glbRequests.some((request) => request.status === 200), 'browser did not fetch the GLBs');
    return { summary: relativeToRepo(summaryPath), evidenceDir: relativeToRepo(join(EVIDENCE_DIR, 'browser')), data: summary };
}

/**
 * Publish exactly the four inspected GLBs into the cinematic package's served
 * tree. This is the only step that writes production files; it re-runs the full
 * structural inspection first, verifies the copied bytes hash-match the Temp
 * build, and refuses to invent attribution: the human-readable ATTRIBUTION.md is
 * a tracked file that must already exist.
 */
function promoteOutputs(): { copied: Record<string, unknown>; provenance: string } {
    assert(WITH_ARMOUR, 'promotion requires the armour-integrated build');
    // Promoting replaces the published set, so the stale-set guard is skipped here.
    const aggregate = inspectOutputs(true, false);
    const paths = componentPaths();
    ensureDir(PUBLIC_PEOPLE_DIR);
    const copied: Record<string, unknown> = {};
    for (const component of COMPONENTS) {
        const source = paths[component];
        const target = join(PUBLIC_PEOPLE_DIR, OUTPUT_NAMES[component]);
        copyFileSync(source, target);
        assert(sha256File(target) === sha256File(source), `copied ${component} GLB hash differs from build output`);
        copied[component] = {
            ...relativeFileRecord(target),
            uri: `assets/people/${OUTPUT_NAMES[component]}`,
            component,
            totals: aggregate.components[component].totals,
            bounds: aggregate.components[component].worldBounds,
            images: aggregate.components[component].images.length,
            structuralSha256: aggregate.components[component].structuralSha256,
            embeddedTextureBytes: aggregate.components[component].embeddedTextureBytes,
            vramBytesUncompressed: aggregate.components[component].vramBytesUncompressed
        };
    }
    const attribution = join(PUBLIC_PEOPLE_DIR, 'ATTRIBUTION.md');
    assert(existsSync(attribution), `missing human-readable attribution: ${attribution}`);
    // Record the one bounded T26 fit calibration in the published evidence. The
    // values are read back from the recipe, so the provenance cannot drift from
    // the config that actually generated the GLBs.
    const armourFit = recipe.armour?.config as
        | { clearance_mm?: { bust?: number }; fit?: { bust_amp?: number } }
        | undefined;
    const provenancePath = join(PUBLIC_PEOPLE_DIR, 'provenance.json');
    writeJson(provenancePath, {
        schema: 'typecrate.cinematic.people.provenance/v1',
        generatedAt: new Date().toISOString(),
        recipe: { ...relativeFileRecord(RECIPE_PATH), recipeId: recipe.recipeId },
        downloadLock: { ...relativeFileRecord(LOCK_PATH), lockId: lock.lockId },
        toolchain: {
            blender: 'pinned Blender 4.5.17 LTS (download lock; not redistributed)',
            gltfGenerator: aggregate.components.combined.asset.generator ?? null
        },
        attribution: relativeToRepo(attribution),
        calibration: {
            scope: 'breastplate fit',
            bustClearanceMm: armourFit?.clearance_mm?.bust ?? null,
            bustSweepAmplitude: armourFit?.fit?.bust_amp ?? null,
            note: 'Recipe-only fit calibration: torso-level bust clearance with reduced sweep; no sculpt, rig or material redesign.'
        },
        outputs: copied,
        checks: aggregate.checks,
        licenses: {
            characterSource: 'MakeHuman/MPFB stock assets are CC0-1.0; Blender and the MPFB add-on are GPL tooling and are not redistributed',
            plateSteel: 'ambientCG Metal009 CC0-1.0 (Lennart Demes)',
            bootLeather: 'ambientCG Leather026 CC0-1.0 (Lennart Demes)',
            skirtFabric: 'Poly Haven terlenka CC0-1.0',
            armourGeometry: 'custom generated plate from tools/character-authoring/armour.py; CC0-1.0 dedication, no third-party armour model',
            tooling: 'tools/character-authoring/** is pipeline source (GPL-3.0-compatible project tooling); exported meshes/textures remain the CC0 asset set'
        },
        commands: {
            build: `yarn vite-node tools/character-authoring/build.ts --all --workspace ${relativeToRepo(WORKSPACE)} --cache ${relativeToRepo(CACHE_ROOT)}`,
            promote: `yarn vite-node tools/character-authoring/build.ts --promote --workspace ${relativeToRepo(WORKSPACE)} --cache ${relativeToRepo(CACHE_ROOT)}`
        }
    });
    return { copied, provenance: relativeToRepo(provenancePath) };
}

async function main(): Promise<void> {
    log(`mode=${MODE} workspace=${relativeToRepo(WORKSPACE)} cache=${relativeToRepo(CACHE_ROOT)}`);

    if (MODE === 'check') {
        const cache = await ensureCache(lock, CACHE_ROOT, 'check');
        const toolchain = ensureToolchain(false);
        const missing = [...cache.missing];
        if (!existsSync(BLENDER)) missing.push(`blender: ${BLENDER}`);
        if (toolchain.extensionVersion === null) missing.push(`MPFB extension: ${USER_RESOURCES}`);
        if (toolchain.systemFiles === 0) missing.push(`MPFB system data: ${MPFB_DATA_ROOT}`);
        const summary = summarizeCache(cache);
        let inspected: GlbAggregate | null = null;
        if (COMPONENTS.every((component) => existsSync(componentPaths()[component]))) {
            inspected = inspectOutputs(false);
            const totals = inspected.components.combined.totals;
            log(`existing combined GLB: ${totals.vertices} verts / ${totals.triangles} tris / ${inspected.components.combined.images.length} images`);
        }
        writeJson(join(OUT_DIR, 'check-report.json'), {
            schema: 'typecrate.character-authoring.check/v1',
            recipe: RECIPE_PATH,
            downloadLock: LOCK_PATH,
            cache: summary,
            missing,
            toolchain,
            glbPresent: inspected !== null,
            glbTotals: inspected?.components.combined.totals ?? null,
            componentTotals: inspected
                ? Object.fromEntries(COMPONENTS.map((component) => [component, inspected.components[component].totals]))
                : null
        });
        for (const value of missing) log(`MISSING ${value}`);
        if (missing.length > 0) {
            log(`CHECK_FAILED missing=${missing.length}`);
            process.exitCode = 1;
            return;
        }
        log(`CHECK_OK cached=${summary.cached} seeds=${summary.seeds} downloaded=${summary.downloaded} glb=${inspected ? 'valid' : 'absent'}`);
        return;
    }

    if (MODE === 'inspect') {
        const aggregate = inspectOutputs(true);
        const totals = COMPONENTS.map((component) => {
            const value = aggregate.components[component].totals;
            return `${component}=${value.vertices}v/${value.triangles}t`;
        }).join(' ');
        log(`INSPECT_OK ${totals}`);
        return;
    }

    if (MODE === 'promote') {
        const promotion = promoteOutputs();
        log(`PROMOTE_OK dir=${relativeToRepo(PUBLIC_PEOPLE_DIR)} files=${Object.keys(promotion.copied).length}`);
        return;
    }

    if (MODE === 'render') {
        ensureToolchain(true);
        const generated = existsSync(join(OUT_DIR, 'generation-report.json')) ? readJson<GenerationReport>(join(OUT_DIR, 'generation-report.json')) : null;
        const aggregate = inspectOutputs(true);
        const render = runRender();
        writeProvenance(generated, aggregate, { render });
        writeBuildReport(generated, aggregate, { render });
        log(`RENDER_OK files=${(render.renders as unknown[]).length}`);
        return;
    }

    if (MODE === 'browser') {
        const aggregate = inspectOutputs(true);
        const generated = existsSync(join(OUT_DIR, 'generation-report.json')) ? readJson<GenerationReport>(join(OUT_DIR, 'generation-report.json')) : null;
        const browser = runBrowser();
        writeProvenance(generated, aggregate, { browser });
        writeBuildReport(generated, aggregate, { browser });
        log('BROWSER_OK');
        return;
    }

    // generate + all
    const toolchain = await ensureBuildToolchain();
    log(`cache: cached=${cacheSummary?.cached ?? 0} seeds=${cacheSummary?.seeds ?? 0} downloaded=${cacheSummary?.downloaded ?? 0} bytes=${cacheSummary?.bytes ?? 0}`);
    log(`toolchain: ${toolchain.version}; MPFB ${toolchain.extensionVersion}; systemFiles=${toolchain.systemFiles}`);
    const generation = runGeneration();
    const aggregate = inspectOutputs(true);
    writeProvenance(generation, aggregate);
    log(
        `GENERATE_OK ${COMPONENTS.map((component) => `${component}=${aggregate.components[component].file.bytes}B`).join(' ')}`
    );
    log(
        `STRUCTURAL ${COMPONENTS.map((component) => `${component}=${aggregate.components[component].structuralSha256.slice(0, 12)}`).join(' ')}`
    );
    writeBuildReport(generation, aggregate);
    if (MODE === 'all') {
        const render = runRender();
        log(`RENDER_OK files=${(render.renders as unknown[]).length}`);
        const browser = runBrowser();
        log('BROWSER_OK');
        writeProvenance(generation, aggregate, { render, browser });
        writeBuildReport(generation, aggregate, { render, browser });
    }
}

main().catch((error: unknown) => {
    console.error(`[character-authoring] FAIL ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    process.exitCode = 1;
});
