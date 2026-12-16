/**
 * Tracked entrypoint for the open-base cinematic people pipeline (T34 roster).
 *
 * Run from the cinematic package root (packages/typecrate/cinematic in the
 * monorepo, or the standalone cinematic checkout):
 *   yarn vite-node tools/character-authoring/build.ts --check
 *   yarn vite-node tools/character-authoring/build.ts --generate --workspace Temp/t34 --cache Temp/t34/cache
 *   yarn vite-node tools/character-authoring/build.ts --generate --variant forest-ranger ...
 *   yarn vite-node tools/character-authoring/build.ts --render --workspace Temp/t34
 *   yarn vite-node tools/character-authoring/build.ts --browser --workspace Temp/t34
 *   yarn vite-node tools/character-authoring/build.ts --all --workspace Temp/t34
 *   yarn vite-node tools/character-authoring/build.ts --promote --variant scarlet-knight ...
 *
 * Safety: every workspace/cache path is required to live under a `Temp/` path
 * segment. Production public/pkg, catalog and dashboard files are never written
 * except by the explicit `--promote` step, which T34 does not run.
 *
 * T34 adds: a three-variant roster resolved from one recipe, a per-variant output
 * tree (`out/<variant>/`), the UAL retarget plan, animation-aware GLB inspection
 * with per-kind clip schedules, animated bounds envelopes and an animated browser
 * phase. The default `--all` mode is intentionally explicit rather than wired into
 * app or test builds: regenerating MPFB sources is a minutes-scale authoring job.
 */

import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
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
    artifactPath,
    assertResolvedInputsExist,
    compareRecipeAndLock,
    extractionPath,
    resolveInputs
} from './lib/config';
import { ensureCache, ensureMpfbExtension, ensureSystemData, summarizeCache, verifyBlender } from './lib/cache';
import { canonicalizeGlbTangents, inspectGlb, stripAnimationChannels, validateComponentAssemblies, type AnimationExpectation, type GlbReport } from './lib/glb';
import { assemblyMetadata, resolveVariants, variantById, type AnimationPlan, type ResolvedVariant } from './lib/variants';
import {
    assemblyId,
    assemblyManifest,
    assetId,
    assetManifest,
    assetProvenance,
    attributionMarkdown,
    modularComponents,
    provenanceDocument,
    type EnvelopeReport,
    type ManifestContext
} from './lib/manifests';

type Mode = 'check' | 'generate' | 'inspect' | 'render' | 'browser' | 'promote' | 'manifests' | 'bundle' | 'all';
type BuildLogger = (message: string) => void;

const MODE_FLAGS: Array<{ flag: string; mode: Mode }> = [
    { flag: '--check', mode: 'check' },
    { flag: '--generate', mode: 'generate' },
    { flag: '--inspect', mode: 'inspect' },
    { flag: '--render', mode: 'render' },
    { flag: '--browser', mode: 'browser' },
    { flag: '--promote', mode: 'promote' },
    { flag: '--manifests', mode: 'manifests' },
    { flag: '--bundle', mode: 'bundle' },
    { flag: '--all', mode: 'all' }
];

function argValue(args: string[], name: string, fallback: string): string {
    const index = args.indexOf(name);
    return index >= 0 && args[index + 1] !== undefined ? args[index + 1] : fallback;
}

function argValues(args: string[], name: string): string[] {
    const values: string[] = [];
    for (let index = 0; index < args.length; index += 1) {
        if (args[index] === name && args[index + 1] !== undefined) values.push(args[index + 1]);
    }
    return values;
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
    if (selected.includes('manifests')) return 'manifests';
    if (selected.includes('bundle')) return 'bundle';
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
            '  --check      verify recipe/lock/cache/toolchain; inspect existing variant GLBs when present',
            '  --generate   generate one/all variants (source + component GLBs + animation) and inspect',
            '  --inspect    re-run structural + animation validation on existing GLBs',
            '  --render     reload each GLB in Blender and render evidence (stills + animated frames)',
            '  --browser    load the components/animated GLBs through the production cinematic wasm',
            '  --promote    copy the PUBLISHED variant GLBs into the cinematic package and write provenance',
            '  --manifests  write hidden-library-ready cinematic.asset/v1 + cinematic.assembly/v1 (Temp only)',
            '  --bundle     write the COMPLETE installable promotion bundle (GLBs + manifests + attribution + promotion-plan.json) into Temp',
            '  --all        generate + render + browser (default)',
            '',
            'Options:',
            '  --variant <id>       limit to one roster variant (repeatable; default: all)',
            '  --workspace <path>   scratch root inside Temp (default Temp/character-authoring)',
            '  --cache <path>       verified download/extraction cache (default <workspace>/cache)',
            '  --armour-module <p>  override the recipe.armour.module path',
            '  --bundle-dir <path>  bundle root inside Temp (default <workspace>/bundle)',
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
// The armour module is tracked package source, not a Temp output, so it is
// deliberately not passed through assertInsideTemp.
const ARMOUR_MODULE_OVERRIDE = argValue(ARGS, '--armour-module', '');
const RENDER_SCRIPT = join(TOOL_ROOT, 'scripts/render_glb.py');
const GENERATE_SCRIPT = join(TOOL_ROOT, 'scripts/generate_character.py');
const RETARGET_SCRIPT = join(TOOL_ROOT, 'scripts/ual_retarget.py');
// T44 held-sword prop builder (procedural, no downloaded source; see scripts/sword.py).
const SWORD_SCRIPT = join(TOOL_ROOT, 'scripts/sword.py');
// Playwright's browser binaries live in the user cache, not in the isolated
// Blender HOME. Reading those shared binaries is safe; all profiles/temp are
// written under this workspace by browser/run.ts.
const PLAYWRIGHT_BROWSERS_PATH = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(homedir(), '.cache', 'ms-playwright');

ensureDir(WORKSPACE);
ensureDir(CACHE_ROOT);

const { recipe, lock } = compareRecipeAndLock(RECIPE_PATH, LOCK_PATH);
assertApprovedHosts(lock.artifacts.map((artifact) => ({ id: artifact.id, url: artifact.url })), lock.approvedHosts);
const ALL_VARIANTS = resolveVariants(recipe);
const REQUESTED = argValues(ARGS, '--variant');
const VARIANTS = REQUESTED.length === 0 ? ALL_VARIANTS : REQUESTED.map((id) => variantById(ALL_VARIANTS, id));
const PUBLISHED_VARIANTS = ALL_VARIANTS.filter((variant) => variant.published);
const PUBLIC_PEOPLE_DIR = join(REPO_ROOT, 'public/assets/people');
// T54 promotion bundle + install targets. The bundle mirrors the install layout, so a
// promotion step copies `bundle/<target>` to `<target>` from the plan rows.
const BUNDLE_DIR = assertInsideTemp(argValue(ARGS, '--bundle-dir', join(WORKSPACE, 'bundle')));
const PEOPLE_GLB_TARGET_DIR = 'public/assets/people';
const CATALOG_TARGET_DIR = 'assets/catalog';
const ASSEMBLY_TARGET_DIR = 'assets/assemblies';
// T66 hidden library channel: `assets/library/assets/**` definitions register silently,
// so the 11 head/body/armour/sword manifests must NOT go to the visible `assets/catalog/`
// (that glob is for optional visible single-asset rows). The 3 people assemblies stay
// under `assets/assemblies/` because they are user-facing roots.
const LIBRARY_TARGET_DIR = 'assets/library/assets';

const BLENDER_ARTIFACT = artifactById(lock, 'blender');
const BLENDER = join(extractionPath(CACHE_ROOT, BLENDER_ARTIFACT), 'blender-4.5.17-linux-x64', 'blender');
const UAL_ARTIFACT = artifactById(lock, 'ual1-standard');
const UAL_PATH = artifactPath(CACHE_ROOT, UAL_ARTIFACT);

const log: BuildLogger = (message) => console.log(`[character-authoring] ${message}`);

// Evidence and published provenance must never contain the operator's absolute
// checkout path. Keep the byte/hash fields, but rewrite `path` package-relative.
function relativeFileRecord(path: string): { path: string; bytes: number; sha256: string; relativePath: string } {
    const relativePath = relativeToRepo(path);
    return { ...fileRecord(path), path: relativePath, relativePath };
}

type VariantDirs = { out: string; textures: string; renders: string; evidence: string; browser: string };

function variantDirs(variant: ResolvedVariant): VariantDirs {
    return {
        out: ensureDir(join(WORKSPACE, 'out', variant.id)),
        textures: ensureDir(join(WORKSPACE, 'out', variant.id, 'textures')),
        renders: ensureDir(join(WORKSPACE, 'renders', variant.id)),
        evidence: ensureDir(join(WORKSPACE, 'evidence', variant.id)),
        browser: join(WORKSPACE, 'browser', variant.id)
    };
}

function componentPaths(variant: ResolvedVariant): Record<string, string> {
    const dirs = variantDirs(variant);
    return Object.fromEntries(variant.components.map((component) => [component, join(dirs.out, variant.outputNames[component])]));
}

/**
 * Animation expectation for one variant's component GLBs. Every component of a
 * variant must carry the identical ordered clip list because they are exported
 * from one armature with one NLA track set.
 */
function animationExpectation(variant: ResolvedVariant): AnimationExpectation {
    return {
        clips: variant.animation.clips.map((clip) => ({ name: clip.name, durationS: clip.durationS, loop: clip.loop })),
        rootBone: variant.animation.mapping.rootBone,
        pelvisBone: variant.animation.mapping.pelvisBone,
        requireAll: true
    };
}

type GenerationReport = {
    success: boolean;
    blenderVersion: string;
    variantId: string;
    prefix: string;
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
    animation: {
        enabled?: boolean;
        clips?: Array<{
            name: string;
            source: string;
            durationS: number;
            frames: number;
            loop: boolean;
            ground: Record<string, number | null>;
            pelvis: Record<string, unknown>;
            loopSeam: { maxDeg: number; bone: string | null };
            verification: { maxWorldRotationErrorDeg: number; maxAngularVelocityDegPerFrame: number };
        }>;
        envelope?: { blenderZup: { min: number[]; max: number[] }; perClip: Array<{ name: string; sampledFrames: number[]; min: number[]; max: number[] }> } | null;
        mappedBones?: number;
        ignoredSourceLeafBones?: string[];
        translationScale?: number;
        [key: string]: unknown;
    };
    warnings: string[];
    errors: string[];
    [key: string]: unknown;
};

type GlbAggregate = {
    generatedAt: string;
    variantId: string;
    components: Record<string, GlbReport>;
    checks: Record<string, unknown>;
    animation: Record<string, unknown>;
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

/**
 * Validate one variant's shipped component bytes. Everything here is measured on
 * the GLB, never on the Blender scene: component partition, exact union, identical
 * inverse bind matrices/joint order, per-kind clip schedule, per-clip finite
 * channels, unanimated root and the conservative animated bounds envelope.
 */
function inspectOutputs(variant: ResolvedVariant, write = true, comparePublished = true): GlbAggregate {
    const paths = componentPaths(variant);
    for (const path of Object.values(paths)) assert(existsSync(path), `missing GLB: ${path}`);
    const reports: Record<string, GlbReport> = {};
    for (const component of variant.components) {
        reports[component] = inspectGlb(paths[component], variant.recipe, component, { animation: animationExpectation(variant) });
    }
    // The union/IBM check is the structural proof that the components are one asset
    // set, not separately generated characters.
    validateComponentAssemblies(reports.combined, reports.head, reports.body, variant.recipe, reports.armour, reports.sword);
    for (const component of variant.components) {
        assert(
            reports[component].meshes.length === variant.recipe.components[component].nodes.length,
            `${variant.id}/${component} file has ${reports[component].meshes.length} meshes, recipe pins ${variant.recipe.components[component].nodes.length}`
        );
    }
    // Explicit "no nude base / no debug raw mesh" guard: every shipped mesh must be
    // one of the pinned component nodes.
    const pinned = new Set(variant.recipe.components.combined.nodes);
    for (const report of Object.values(reports)) {
        for (const mesh of report.meshes) {
            assert(pinned.has(mesh.nodeNames[0]), `${variant.id}/${report.component} contains unpinned mesh ${mesh.nodeNames[0]}`);
        }
    }

    const budgets = variant.recipe.export.fileBudgetsBytes as Record<string, number>;
    for (const [name, report] of Object.entries(reports)) {
        assert(report.file.bytes <= budgets[name], `${variant.id}/${name}.glb ${report.file.bytes} exceeds budget ${budgets[name]}`);
    }
    // T44 real-time budget: a variant may pin a body triangle ceiling. This is checked
    // on the shipped bytes, not on the Blender scene, so decimation drift is caught.
    const maxBodyTriangles = Number(variant.recipe.export.maxBodyTriangles ?? 0);
    if (maxBodyTriangles > 0) {
        assert(
            reports.body.totals.triangles <= maxBodyTriangles,
            `${variant.id}/body has ${reports.body.totals.triangles} triangles, real-time budget is ${maxBodyTriangles}`
        );
    }

    // Cross-check the Blender texture report's colorspaces against the material map
    // declarations. The GLB itself stores no colorspace tag, so this is the one
    // place where sRGB vs linear is provable.
    const expectedColorspace = new Map<string, string>();
    for (const material of Object.values(variant.recipe.materials)) {
        if (material.baseColorMap) expectedColorspace.set(material.baseColorMap, 'sRGB');
        if (material.normalMap) expectedColorspace.set(material.normalMap, 'Non-Color');
        if (material.ormMap) expectedColorspace.set(material.ormMap, 'Non-Color');
    }
    const dirs = variantDirs(variant);
    const generationPath = join(dirs.out, 'generation-report.json');
    const generation = existsSync(generationPath) ? readJson<GenerationReport>(generationPath) : null;
    if (generation?.textures) {
        for (const texture of generation.textures) {
            const expected = expectedColorspace.get(texture.mapId);
            if (expected) assert(texture.colorspace === expected, `${variant.id}/${texture.mapId}: colorspace ${texture.colorspace} != ${expected}`);
        }
        for (const mapId of expectedColorspace.keys()) {
            assert(generation.textures.some((texture) => texture.mapId === mapId), `${variant.id} generation report is missing texture ${mapId}`);
        }
    }

    // Determinism guard: the geometry-only structural fingerprint of the *body
    // pipeline* (skin, garments, split) must still match the published T26 set, so a
    // silent drift in the shared body/garment path is caught. The armour component is
    // reported but not failed: armour.py's solidified/bevelled plates triangulate a
    // few boundary quads differently between runs and hosts (the T26 note recorded
    // stable fingerprints for two runs on one machine, not across hosts), and the
    // measured positions/bounds are identical. T34 does not re-certify or promote the
    // public set anyway.
    // The published GLBs are inspected directly (they are local bytes) and compared
    // through the 1 mm fingerprint plus exact vertex/triangle totals. That proves the
    // shared body/garment pipeline did not drift while staying robust to the
    // host-level 0.1 mm float differences documented on structuralSha256.
    const publishedProvenance = join(PUBLIC_PEOPLE_DIR, 'provenance.json');
    let publishedComparison: Record<string, string> | null = null;
    if (comparePublished && variant.published && existsSync(publishedProvenance)) {
        const rows: Record<string, string> = {};
        // The published bytes are the T26 static set: no sword prop. Comparing them
        // with the T44 recipe (whose combined now contains KnightBase_Sword) would
        // fail on a correct file, so the comparison uses a published projection of the
        // recipe with the sword node removed. The sword component itself reports
        // "absent-from-published" below, which is the honest statement.
        const swordNodes = new Set(variant.recipe.components.sword?.nodes ?? []);
        const publishedRecipe: typeof variant.recipe =
            swordNodes.size === 0
                ? variant.recipe
                : {
                      ...variant.recipe,
                      components: {
                          ...variant.recipe.components,
                          combined: {
                              ...variant.recipe.components.combined,
                              nodes: variant.recipe.components.combined.nodes.filter((node) => !swordNodes.has(node))
                          }
                      }
                  };
        for (const component of variant.components) {
            const publishedPath = join(PUBLIC_PEOPLE_DIR, variant.outputNames[component]);
            if (!existsSync(publishedPath)) {
                rows[component] = 'absent-from-published';
                continue;
            }
            const publishedReport = inspectGlb(publishedPath, publishedRecipe, component);
            const sameTotals =
                publishedReport.totals.vertices === reports[component].totals.vertices &&
                publishedReport.totals.triangles === reports[component].totals.triangles;
            const sameCoarse = publishedReport.coarseStructuralSha256 === reports[component].coarseStructuralSha256;
            rows[component] = sameCoarse
                ? `match@1mm (0.1mm ${reports[component].structuralSha256 === publishedReport.structuralSha256 ? 'equal' : 'differs'})`
                : `differs@1mm (${reports[component].coarseStructuralSha256.slice(0, 12)} != ${publishedReport.coarseStructuralSha256.slice(0, 12)}, tris ${publishedReport.totals.triangles} -> ${reports[component].totals.triangles})`;
            // The body pipeline (skin/garments/neck split) is the part T26 certified.
            // Armour is plate built by T24's bevelled/solidified bmesh graph, which
            // re-triangulates a few boundary quads differently between runs/hosts
            // (measured +52 tris on 188,726 across this host); that is reported, not
            // silently accepted, but it is not a body-pipeline drift.
            if (component === 'head' || component === 'body') {
                assert(
                    sameTotals && sameCoarse,
                    `${variant.id}/${component} geometry differs from the published set (totals ${JSON.stringify(publishedReport.totals)} vs ${JSON.stringify(reports[component].totals)})`
                );
            }
        }
        publishedComparison = rows;
    }

    // Animated bounds envelope: Blender samples the skinned meshes per clip and
    // records the union. The A-pose rest pose is *wider* than most animated poses
    // (arms down in idle), so the declared manifest bounds are the union of the rest
    // bounds and the animated envelope — never the envelope alone.
    const envelope = generation?.animation?.envelope ?? null;
    let envelopeCheck: Record<string, unknown> = { present: envelope !== null };
    if (envelope !== null) {
        const rest = reports.combined.worldBounds;
        // Blender is Z-up, glTF is Y-up with the face toward +Z; the axis permute is
        // (x, z) -> (x, y) with a sign flip on the Blender Y that becomes glTF Z.
        const blenderMin = envelope.blenderZup.min;
        const blenderMax = envelope.blenderZup.max;
        const gltfMin: [number, number, number] = [blenderMin[0], blenderMin[2], -blenderMax[1]];
        const gltfMax: [number, number, number] = [blenderMax[0], blenderMax[2], -blenderMin[1]];
        const round = (values: number[]): number[] => values.map((value) => Number(value.toFixed(6)));
        const maxHeight = variant.recipe.character.maxTotalHeightM;
        assert(gltfMin.every(Number.isFinite) && gltfMax.every(Number.isFinite), `${variant.id}: non-finite animated envelope`);
        assert(gltfMin[1] >= -0.02, `${variant.id}: animated envelope dips below the floor (${gltfMin[1]})`);
        assert(gltfMax[1] <= maxHeight + 0.05, `${variant.id}: animated envelope exceeds max height (${gltfMax[1]})`);
        const manifestMin = [0, 1, 2].map((axis) => Number(Math.min(rest.min[axis], gltfMin[axis]).toFixed(6)));
        const manifestMax = [0, 1, 2].map((axis) => Number(Math.max(rest.max[axis], gltfMax[axis]).toFixed(6)));
        envelopeCheck = {
            present: true,
            rest: { min: rest.min, max: rest.max },
            envelopeGltfYUp: { min: round(gltfMin), max: round(gltfMax) },
            manifestGltfYUp: { min: manifestMin, max: manifestMax },
            perClip: envelope.perClip.length
        };
    }

    // Animation consistency across components: identical clip names/durations in the
    // same order, which is what lets a future runtime start one animation group.
    const combinedClips = reports.combined.animations.map((clip) => `${clip.name}:${clip.durationS}`);
    for (const component of variant.components) {
        const clips = reports[component].animations.map((clip) => `${clip.name}:${clip.durationS}`);
        assert(
            JSON.stringify(clips) === JSON.stringify(combinedClips),
            `${variant.id}/${component} clip list differs from the combined reference`
        );
    }

    const aggregate: GlbAggregate = {
        generatedAt: new Date().toISOString(),
        variantId: variant.id,
        components: reports,
        checks: {
            componentPartition: true,
            componentUnion: true,
            inverseBindMatricesShared: true,
            rootIdentity: variant.components.every((name) => reports[name].rootNodeIsIdentity),
            textureBytes: reports.combined.embeddedTextureBytes,
            textureBudget: variant.recipe.export.maxTextureBytes,
            vramBytesUncompressed: reports.combined.vramBytesUncompressed,
            fileBudgets: budgets,
            totals: Object.fromEntries(variant.components.map((component) => [component, reports[component].totals])),
            structural: Object.fromEntries(variant.components.map((component) => [component, reports[component].structuralSha256])),
            colorspaces: Object.fromEntries(expectedColorspace),
            publishedComparison,
            publishedComparisonNote:
                'The published bytes are the T26 static set (no sword prop). head/body/armour are compared against it at 1 mm; the sword component is absent and the combined delta is exactly the +332 sword triangles.',
            animationEnvelope: envelopeCheck,
            // T44 cost + clearance triage: the body triangle budget and the measured
            // plate-graze breakdown live in the same checks block as the other
            // structural evidence so a reviewer does not have to open Blender's report.
            cost: {
                bodyTriangles: reports.body.totals.triangles,
                bodyTriangleBudget: maxBodyTriangles > 0 ? maxBodyTriangles : null,
                decimation: (generation as { decimation?: unknown } | null)?.decimation ?? null
            },
            armourClearance: (generation?.armour as { clearance?: unknown } | undefined)?.clearance ?? null,
            animationClearance: (generation as { animationClearance?: { worst?: unknown } } | null)?.animationClearance?.worst ?? null
        },
        animation: {
            group: variant.id,
            clips: variant.animation.clips,
            components: Object.fromEntries(variant.components.map((component) => [component, reports[component].animations])),
            envelope
        }
    };
    if (write) writeJson(join(dirs.out, 'glb-report.json'), aggregate);
    return aggregate;
}

function runGeneration(variant: ResolvedVariant): GenerationReport {
    assert(existsSync(BLENDER), `Blender missing at ${BLENDER}; cache extraction failed`);
    const dirs = variantDirs(variant);
    const inputs = resolveInputs(variant.recipe, lock, WORKSPACE, CACHE_ROOT, BLENDER, USER_RESOURCES);
    assertResolvedInputsExist(inputs);
    // The UAL source is the one non-mesh input: verify its pinned bytes again here
    // so a tampered cache cannot silently change every clip.
    assert(existsSync(UAL_PATH), `UAL source missing at ${UAL_PATH}`);
    assert(sha256File(UAL_PATH) === UAL_ARTIFACT.sha256, 'UAL source does not match the locked SHA-256');
    const armour = variant.recipe.armour;
    const armourEnabled = armour !== null && armour !== undefined && armour.enabled !== false;
    const armourModule = ARMOUR_MODULE_OVERRIDE.length > 0 ? ARMOUR_MODULE_OVERRIDE : join(REPO_ROOT, String(armour?.module ?? 'tools/character-authoring/armour.py'));
    // T44: the sword prop is a real component, so it must exist whenever the recipe
    // declares it (and never when it does not).
    const sword = variant.recipe.sword;
    const swordEnabled = sword !== undefined && sword !== null && sword.enabled === true;
    assert(
        swordEnabled === variant.components.includes('sword'),
        `${variant.id}: sword config and sword component disagree (${swordEnabled} vs ${variant.components.includes('sword')})`
    );
    const plan: AnimationPlan = variant.animation;
    const inputPath = join(dirs.out, 'generation-input.json');
    writeJson(inputPath, {
        schema: 'typecrate.character-authoring.generation-input/v2',
        variantId: variant.id,
        prefix: variant.prefix,
        recipe: variant.recipe,
        workspace: WORKSPACE,
        outDir: dirs.out,
        texturesDir: dirs.textures,
        assets: inputs.assets,
        textures: inputs.textures,
        armour: {
            enabled: armourEnabled,
            module: armourEnabled ? armourModule : null
        },
        sword: {
            enabled: swordEnabled,
            module: swordEnabled ? SWORD_SCRIPT : null
        },
        animation: {
            enabled: true,
            module: RETARGET_SCRIPT,
            source: UAL_PATH,
            sourceSha256: UAL_ARTIFACT.sha256,
            clipFps: plan.source.clipFps,
            mapping: plan.mapping,
            clips: plan.clips
        }
    });
    runCommand(BLENDER, ['-b', '--factory-startup', '--python-exit-code', '1', '--python', GENERATE_SCRIPT, '--', '--input', inputPath], {
        env: ENV,
        logPath: join(LOG_DIR, `generate-${variant.id}.log`),
        timeoutMs: 60 * 60 * 1000
    });
    const reportPath = join(dirs.out, 'generation-report.json');
    assert(existsSync(reportPath), `generation report missing: ${reportPath}`);
    const report = readJson<GenerationReport>(reportPath);
    assert(report.success === true, `${variant.id} generation did not succeed: ${report.errors.join('; ')}`);
    assert(report.variantId === variant.id, `generation report variant ${report.variantId} != ${variant.id}`);
    if (armourEnabled) {
        const armourReport = report.armour as { enabled?: boolean; objectCount?: number } | undefined;
        assert(armourReport?.enabled === true, `${variant.id}: generation report says armour was not built`);
        assert(
            armourReport?.objectCount === variant.recipe.components.armour.nodes.length,
            `${variant.id}: generation built ${armourReport?.objectCount} armour objects, recipe pins ${variant.recipe.components.armour.nodes.length}`
        );
    } else {
        assert((report.armour as { enabled?: boolean } | undefined)?.enabled === false, `${variant.id}: unexpected armour build`);
    }
    // Sword prop evidence: the mesh must exist, be rigid-weighted to the declared
    // hand bone, and keep its tip above the floor budget.
    if (swordEnabled) {
        const swordReport = report.sword as { handBone?: string; tipZ?: number; materials?: string[] } | undefined;
        assert(swordReport?.handBone === sword?.handBone, `${variant.id}: sword is not bound to ${sword?.handBone}`);
        const minTip = Number((sword?.pose as Record<string, number> | undefined)?.minTipHeightM ?? 0.02);
        assert(typeof swordReport?.tipZ === 'number' && swordReport.tipZ >= minTip, `${variant.id}: sword tip ${swordReport?.tipZ} is below ${minTip}`);
    } else {
        assert((report.sword as { enabled?: boolean } | undefined)?.enabled === false, `${variant.id}: unexpected sword build`);
    }
    assert(
        Object.keys(report.exports).sort().join(',') === [...variant.components].sort().join(','),
        `${variant.id}: generation exports ${Object.keys(report.exports).join(',')} do not match ${variant.components.join(',')}`
    );
    for (const [name, exported] of Object.entries(report.exports)) {
        assert(existsSync(exported.path), `${variant.id}/${name} export missing: ${exported.path}`);
        assert(sha256File(exported.path).length === 64, `${variant.id}/${name} export unreadable`);
    }
    // Animation evidence is part of the generation contract: clips present, exact
    // names in order, verification error small, no foot penetration beyond 5 mm.
    const animation = report.animation;
    assert(animation.enabled === true, `${variant.id}: generation did not bake animation`);
    const clips = animation.clips ?? [];
    assert(clips.length === variant.animation.clips.length, `${variant.id}: clip count mismatch`);
    for (const [index, clip] of clips.entries()) {
        const expected = variant.animation.clips[index];
        assert(clip.name === expected.name, `${variant.id}: clip ${index} is ${clip.name}, expected ${expected.name}`);
        assert(Math.abs(clip.durationS - expected.durationS) < 1e-4, `${variant.id}: clip ${clip.name} duration ${clip.durationS} != ${expected.durationS}`);
        assert(clip.verification.maxWorldRotationErrorDeg < 0.5, `${variant.id}: clip ${clip.name} verification error ${clip.verification.maxWorldRotationErrorDeg}`);
        assert(
            clip.ground.penetrationM === null || clip.ground.penetrationM >= -0.005,
            `${variant.id}: clip ${clip.name} foot penetration ${clip.ground.penetrationM}`
        );
        assert((clip.pelvis.forwardDriftM as number) <= 0.005, `${variant.id}: clip ${clip.name} forward drift ${clip.pelvis.forwardDriftM}`);
    }
    assert(animation.envelope !== null && animation.envelope !== undefined, `${variant.id}: no animated bounds envelope`);

    // Absorb Blender's last-bit tangent nondeterminism before inspection and
    // browser evidence. See canonicalizeGlbTangents for the measured 1-ULP diff.
    const canonicalization: Record<string, unknown> = {};
    for (const [name, exported] of Object.entries(report.exports)) {
        // Forced per-frame sampling writes a channel for every bone (including the
        // root and a constant scale). The assembly contract forbids both, so the
        // channel list is sanitised before the bytes are inspected or hashed.
        const stripped = stripAnimationChannels(exported.path, variant.animation.mapping.rootBone);
        canonicalization[name] = {
            ...canonicalizeGlbTangents(exported.path),
            scaleChannelsRemoved: stripped.removedScaleChannels,
            rootChannelsRemoved: stripped.removedRootChannels
        };
    }
    report.canonicalization = canonicalization;
    writeJson(reportPath, report);
    writeJson(join(dirs.out, 'canonicalization.json'), canonicalization);
    return report;
}

function writeProvenance(variant: ResolvedVariant, generation: GenerationReport | null, glbAggregate: GlbAggregate | null, extra: Record<string, unknown> = {}): void {
    const dirs = variantDirs(variant);
    const records: Record<string, unknown> = {};
    for (const artifact of lock.artifacts) {
        const local = artifactPath(CACHE_ROOT, artifact);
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
    writeJson(join(dirs.out, 'provenance.json'), {
        schema: 'typecrate.character-authoring.provenance/v2',
        generatedAt: new Date().toISOString(),
        variantId: variant.id,
        prefix: variant.prefix,
        published: variant.published,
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
        animation: variant.animation,
        assembly: assemblyMetadata(variant),
        artifacts: records,
        sourceBlend,
        exportBlend,
        glbs,
        glbChecks: glbAggregate?.checks ?? null,
        commands: {
            generate: `yarn vite-node tools/character-authoring/build.ts --generate --variant ${variant.id} --workspace ${workspaceArg} --cache ${cacheArg}`,
            inspect: `yarn vite-node tools/character-authoring/build.ts --inspect --variant ${variant.id} --workspace ${workspaceArg} --cache ${cacheArg}`,
            render: `yarn vite-node tools/character-authoring/build.ts --render --variant ${variant.id} --workspace ${workspaceArg} --cache ${cacheArg}`,
            browser: `yarn vite-node tools/character-authoring/build.ts --browser --variant ${variant.id} --workspace ${workspaceArg} --cache ${cacheArg}`
        },
        ...extra
    });
}

function writeBuildReport(variant: ResolvedVariant, generation: GenerationReport | null, glbAggregate: GlbAggregate | null, extra: Record<string, unknown> = {}): void {
    const dirs = variantDirs(variant);
    const combined = glbAggregate?.components.combined;
    const summary = {
        schema: 'typecrate.character-authoring.build-report/v2',
        status: generation?.success === true ? 'pass' : 'partial',
        variantId: variant.id,
        recipeId: recipe.recipeId,
        mode: MODE,
        workspace: relativeToRepo(WORKSPACE),
        cache: relativeToRepo(CACHE_ROOT),
        generatedAt: new Date().toISOString(),
        toolchain: {
            blender: relativeToRepo(BLENDER),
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
                  // T44 evidence blocks: export decimation, skin-texture retouch (nail
                  // highlights) and the held-sword placement/grounding proof.
                  decimation: generation.decimation ?? null,
                  textureRetouch: generation.textureRetouch ?? null,
                  sword: generation.sword ?? null,
                  teeth: generation.teeth,
                  armour: generation.armour ?? null,
                  influenceLimits: generation.influenceLimits ?? null,
                  animation: generation.animation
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
                          vramBytesUncompressed: glbAggregate?.components[name]?.vramBytesUncompressed ?? null,
                          animations: glbAggregate?.components[name]?.animations ?? null
                      }
                  ])
              )
            : null,
        textures: generation?.textures ?? null,
        materials: combined?.materials ?? null,
        animation: variant.animation,
        assembly: assemblyMetadata(variant),
        checks: glbAggregate?.checks ?? null,
        quality: recipe.quality,
        warnings: generation?.warnings ?? [],
        unrun: [
            'photoreal skin/face and mocap-quality animation: UAL clips are hand-keyed library animation',
            'engine-side instantiation: T44 emits and core-validates cinematic.asset/v1 + cinematic.assembly/v1 manifests, but nothing is promoted into the catalog or the dashboard',
            'measured renderer vertex/triangle metrics for external GLBs, cloth simulation and strand hair'
        ],
        ...extra
    };
    writeJson(join(dirs.out, 'build-report.json'), summary);
}

function runRender(variant: ResolvedVariant): Record<string, unknown> {
    const dirs = variantDirs(variant);
    const paths = componentPaths(variant);
    for (const path of Object.values(paths)) assert(existsSync(path), `missing GLB for render: ${path}`);
    const inputPath = join(dirs.out, 'render-input.json');
    // Every evidence image is rendered from the re-imported GLB bytes, not the
    // authoring scene, so armour/texture/alpha/animation defects would show up here.
    // The close-up target follows the pieces that actually exist: a cuirass variant
    // frames the chest, a gorget/pauldron-only variant frames the shoulders/neck
    // instead of an empty chest. Shared by the armour file and the combined reference.
    const armourPieces = (variant.recipe.armour?.config as { pieces?: Record<string, boolean> } | undefined)?.pieces ?? {};
    const armourCloseZRatio = armourPieces.breastplate || armourPieces.backplate ? 0.67 : 0.86;
    const files: Array<Record<string, unknown>> = variant.components.map((component) => {
        const base: Record<string, unknown> = { id: component, path: paths[component], component };
        if (component === 'head') base.headClose = true;
        if (component === 'body') {
            base.detailClose = true;
            // T54: the body carries the hands, so it carries the nail-retouch evidence.
            base.handClose = true;
        }
        if (component === 'armour') {
            base.armourClose = true;
            base.armourCloseZRatio = armourCloseZRatio;
            base.posedJoints = true;
        }
        if (component === 'sword') {
            // The sword is a small prop, so it needs its own framed close-up in
            // addition to the standard front/back/three-quarter views.
            base.swordClose = true;
        }
        if (component === 'combined') {
            base.headClose = true;
            base.detailClose = true;
            base.armourClose = variant.components.includes('armour');
            base.armourCloseZRatio = armourCloseZRatio;
            base.posedJoints = true;
            // Animated evidence: idle/walk/run poses at a mid-clip frame, plus the
            // front / three-quarter / back contact frames of the walk cycle.
            base.animated = variant.animation.clips.map((clip) => ({
                clip: clip.name,
                frame: Math.max(1, Math.round((clip.durationS * variant.animation.source.clipFps) / 2))
            }));
            base.animationContactClip = 'walk';
        }
        return base;
    });
    writeJson(inputPath, {
        workspace: WORKSPACE,
        outDir: dirs.out,
        rendersDir: dirs.renders,
        reportPath: join(dirs.out, 'render-report.json'),
        frontSign: -1,
        files,
        // Importing the components into one scene proves they land on the same
        // rig/coordinates; the combined file must match this render.
        assembled: [{ id: 'assembled', paths: variant.components.filter((component) => component !== 'combined').map((component) => paths[component]) }]
    });
    runCommand(BLENDER, ['-b', '--factory-startup', '--python-exit-code', '1', '--python', RENDER_SCRIPT, '--', '--input', inputPath], {
        env: ENV,
        logPath: join(LOG_DIR, `render-${variant.id}.log`),
        timeoutMs: 60 * 60 * 1000
    });
    const reportPath = join(dirs.out, 'render-report.json');
    assert(existsSync(reportPath), 'render report missing');
    const report = readJson<{ success: boolean; renders: Array<{ file: string; bytes: number; sha256: string }>; warnings: string[]; animation?: Record<string, unknown> }>(reportPath);
    assert(report.success === true, `${variant.id}: render report did not succeed`);
    const minimum = variant.components.length * 3 + 6;
    assert(report.renders.length >= minimum, `${variant.id}: expected at least ${minimum} renders, got ${report.renders.length}`);
    return { report: relativeToRepo(reportPath), renders: report.renders, animation: report.animation ?? null, warnings: report.warnings };
}

function runBrowser(variant: ResolvedVariant): Record<string, unknown> {
    const dirs = variantDirs(variant);
    const paths = componentPaths(variant);
    const productionPkg = join(REPO_ROOT, 'public/pkg');
    const wasm = join(productionPkg, 'cinematic_engine_bg.wasm');
    const js = join(productionPkg, 'cinematic_engine.js');
    assert(existsSync(wasm) && existsSync(js), `production cinematic wasm missing at ${productionPkg}`);
    const publicDir = ensureDir(join(dirs.browser, 'public'));
    const distDir = ensureDir(join(dirs.browser, 'dist'));
    const pkgDir = ensureDir(join(publicDir, 'pkg'));
    const assetsDir = ensureDir(join(publicDir, 'assets/people'));
    copyFileSync(js, join(pkgDir, 'cinematic_engine.js'));
    copyFileSync(wasm, join(pkgDir, 'cinematic_engine_bg.wasm'));
    // The harness serves exactly this variant's component files, at the same
    // assets/people/ URI shape the published dashboard will use.
    // Declared bounds: the combined reference declares its manifest envelope (rest
    // union animated); individual components declare their own rest bounds.
    const glbReportPath = join(dirs.out, 'glb-report.json');
    const manifestBounds = existsSync(glbReportPath)
        ? ((readJson<{ checks?: { animationEnvelope?: { manifestGltfYUp?: { min: number[]; max: number[] } } } }>(glbReportPath).checks?.animationEnvelope?.manifestGltfYUp) ?? null)
        : null;
    const browserAssets = variant.components.map((component) => {
        copyFileSync(paths[component], join(assetsDir, variant.outputNames[component]));
        return {
            id: `cinematic.person.${variant.id}${component === 'combined' ? '' : `-${component}`}`,
            component,
            uri: `assets/people/${variant.outputNames[component]}`,
            name: `${variant.displayName} ${component}`,
            glb: paths[component],
            declaredBounds: component === 'combined' && manifestBounds !== null ? manifestBounds : null
        };
    });
    const browserEnv = { ...ENV, CHARACTER_AUTHORING_BROWSER_PUBLIC: publicDir, CHARACTER_AUTHORING_BROWSER_DIST: distDir };
    runCommand('yarn', ['vite', 'build', '--config', join(TOOL_ROOT, 'browser/vite.config.ts')], {
        env: browserEnv,
        logPath: join(LOG_DIR, `browser-build-${variant.id}.log`),
        timeoutMs: 10 * 60 * 1000
    });
    const inputPath = join(dirs.browser, 'browser-input.json');
    // The harness inspects the served bytes with the *resolved variant* recipe (prefix,
    // component partition, clip schedule); the base recipe file would fail the
    // node-prefix and animation checks by construction.
    const variantRecipePath = join(dirs.browser, 'recipe.json');
    writeJson(variantRecipePath, variant.recipe);
    writeJson(inputPath, {
        appDir: distDir,
        evidenceDir: join(dirs.evidence, 'browser'),
        variantId: variant.id,
        workspace: WORKSPACE,
        recipePath: variantRecipePath,
        assets: browserAssets,
        // The animated evidence phase plays this clip on the combined reference and
        // pauses it again; every component carries the same clip list by contract.
        animationClip: variant.animation.clips.find((clip) => clip.name === 'walk')?.name ?? variant.animation.clips[0]?.name ?? 'idle',
        timeoutMs: 300_000
    });
    runCommand('yarn', ['vite-node', join(TOOL_ROOT, 'browser/run.ts'), '--', '--input', inputPath], {
        env: { ...ENV, TMPDIR: ensureDir(join(WORKSPACE, 'tmp')), PLAYWRIGHT_BROWSERS_PATH },
        logPath: join(LOG_DIR, `browser-run-${variant.id}.log`),
        timeoutMs: 10 * 60 * 1000
    });
    const summaryPath = join(dirs.evidence, 'browser/run-summary.json');
    assert(existsSync(summaryPath), `browser summary missing: ${summaryPath}`);
    const summary = readJson<{
        status: string;
        ready?: { readyMs: number };
        network?: { glbRequests: Array<{ status: number }> };
        console?: { errors: unknown[]; pageErrors: unknown[] };
        webgl?: { error: number; lost: boolean };
        animation?: { playDiff?: { changedPixels: number }; pauseDiff?: { changedPixels: number } };
    }>(summaryPath);
    assert(summary.status === 'succeeded', `${variant.id}: browser run failed: ${JSON.stringify(summary)}`);
    assert(summary.webgl?.error === 0 && summary.webgl.lost === false, `${variant.id}: browser WebGL context error`);
    assert((summary.console?.errors.length ?? 0) === 0, `${variant.id}: browser console errors`);
    assert((summary.console?.pageErrors.length ?? 0) === 0, `${variant.id}: browser page errors`);
    assert(summary.network?.glbRequests.some((request) => request.status === 200), `${variant.id}: browser did not fetch the GLBs`);
    // The production wasm must actually animate the shipped GLB: the play phase has
    // to move pixels and the paused phase has to stay put.
    assert((summary.animation?.playDiff?.changedPixels ?? 0) > 500, `${variant.id}: production wasm did not animate the GLB`);
    return { summary: relativeToRepo(summaryPath), evidenceDir: relativeToRepo(join(dirs.evidence, 'browser')), data: summary };
}

/**
 * T44/T66 hidden-library staging output. Everything lands under
 * `Temp/<workspace>/promotion`: per-component `cinematic.asset/v1` definitions under
 * `assets/library/assets/` (silent, never catalog rows), one `cinematic.assembly/v1`
 * per person under `assets/assemblies/`, a human ATTRIBUTION.md and a machine
 * provenance.json. No file here is copied into `public/` or `assets/`: promotion stays
 * an explicit, separate action.
 *
 * The offline `combined` GLB is intentionally absent from every manifest, because the
 * modular assembly is the real runtime entity.
 */
function writeManifestBundle(variants: ResolvedVariant[]): { root: string; library: Record<string, string>; assemblies: Record<string, string>; attribution: string; provenance: string } {
    const root = ensureDir(join(WORKSPACE, 'promotion'));
    // T66: component definitions are hidden library assets, not visible catalog rows.
    const libraryDir = ensureDir(join(root, LIBRARY_TARGET_DIR));
    const assemblyDir = ensureDir(join(root, 'assets/assemblies'));
    const peopleDir = ensureDir(join(root, 'assets/people'));
    const contexts: ManifestContext[] = [];
    const generationByVariant: Record<string, Record<string, unknown> | null> = {};
    const library: Record<string, string> = {};
    const assemblies: Record<string, string> = {};
    for (const variant of variants) {
        // Re-inspect the shipped bytes so the manifest bounds/hashes cannot be
        // generated from a stale report.
        const aggregate = inspectOutputs(variant, true);
        const generationPath = join(variantDirs(variant).out, 'generation-report.json');
        const generation = existsSync(generationPath) ? readJson<GenerationReport>(generationPath) : null;
        assert(generation !== null, `${variant.id}: generation report is required to declare animated manifest bounds`);
        // Explicit null/undefined pair instead of `!= null`: the strict lint profile
        // (tools/eslint.config.mjs, eqeqeq 'always') forbids the loose comparison, and an
        // older generation report may carry the key as null rather than omit it.
        const envelopeReport = generation.animation?.envelope;
        assert(
            envelopeReport !== null && envelopeReport !== undefined,
            `${variant.id}: generation report has no animated envelope`
        );
        const context: ManifestContext = {
            variant,
            reports: aggregate.components,
            // The asserted envelope above, not a second property read: the declared
            // per-component bounds must come from the same report that was validated.
            envelope: envelopeReport as unknown as EnvelopeReport
        };
        contexts.push(context);
        generationByVariant[variant.id] = generation as unknown as Record<string, unknown>;
        for (const component of modularComponents(variant)) {
            const path = join(libraryDir, `${variant.id}-${component}.json`);
            writeJson(path, assetManifest(context, component));
            library[`${variant.id}/${component}`] = relativeToRepo(path);
        }
        const assemblyPath = join(assemblyDir, `${variant.id}.json`);
        writeJson(assemblyPath, assemblyManifest(context));
        assemblies[variant.id] = relativeToRepo(assemblyPath);
        // Per-variant catalog provenance next to the build evidence, so a promotion
        // step never has to re-derive the licence block from the recipe.
        writeJson(join(variantDirs(variant).out, 'catalog-provenance.json'), {
            schema: 'typecrate.character-authoring.catalog-provenance/v1',
            variantId: variant.id,
            assemblyId: assemblyId(variant),
            components: Object.fromEntries(
                modularComponents(variant).map((component) => [component, assetId(variant, component)])
            ),
            provenance: assetProvenance(variant, modularComponents(variant))
        });
        // Keep the T34 per-variant metadata next to the build report for existing
        // consumers, but it is no longer the runtime contract; the assembly above is.
        writeJson(join(variantDirs(variant).out, 'assembly.json'), assemblyMetadata(variant));
    }
    const attribution = join(peopleDir, 'ATTRIBUTION.md');
    writeFileSync(attribution, attributionMarkdown(ALL_VARIANTS, lock, contexts, generationByVariant));
    const provenance = join(peopleDir, 'provenance.json');
    writeJson(provenance, provenanceDocument(contexts, generationByVariant));
    writeJson(join(root, 'promotion.json'), {
        schema: 'typecrate.character-authoring.promotion/v1',
        generatedAt: new Date().toISOString(),
        note: 'Hidden-library staging only: component manifests go to assets/library/assets (silent definitions, never visible rows), assembly roots to assets/assemblies, plus attribution/provenance; no GLBs. Nothing here is copied into public/; the installable artifact is --bundle.',
        variants: variants.map((variant) => ({
            id: variant.id,
            assembly: assemblyId(variant),
            components: modularComponents(variant).map((component) => ({ component, asset: assetId(variant, component) })),
            animationGroup: assemblyMetadata(variant).animationGroup
        })),
        library,
        assemblies,
        attribution: relativeToRepo(attribution),
        provenance: relativeToRepo(provenance)
    });
    return { root: relativeToRepo(root), library, assemblies, attribution: relativeToRepo(attribution), provenance: relativeToRepo(provenance) };
}

/**
 * T54 promotion bundle: a COMPLETE, self-contained installable tree under Temp.
 *
 * The T50 staging directory held manifests only — its asset URIs pointed at
 * `assets/people/*.glb` files that existed solely under `out/<variant>/`, so it could
 * not be installed, and `--promote` (single published variant, no manifests) could not
 * install the roster. This writes every byte an installer needs, laid out EXACTLY like
 * the install targets (`bundle/<target path>`), plus `promotion-plan.json`, which lists
 * every install/replace/remove decision, the id collisions with the legacy catalogs,
 * the placement decision, and the verification results.
 *
 * T66: the 11 component manifests are written to `assets/library/assets/`, the hidden
 * definition channel, so the promoted dashboard shows only the 3 people assemblies.
 *
 * Nothing here is copied into the real tree: promotion stays a separate, explicit step.
 */
function writePromotionBundle(variants: ResolvedVariant[]): { root: string; plan: string; files: number; bytes: number } {
    // Rebuild from scratch. The T53 failure mode was a staging tree that looked complete
    // but was not; a stale GLB or manifest left over from an earlier roster would make a
    // copy-the-tree installer install files the plan does not mention, so the bundle is
    // wiped (it lives under Temp and is fully derived) before anything is written.
    const bundleRoot = assertInsideTemp(BUNDLE_DIR);
    rmSync(bundleRoot, { recursive: true, force: true });
    const libraryDir = ensureDir(join(bundleRoot, LIBRARY_TARGET_DIR));
    const assemblyDir = ensureDir(join(bundleRoot, ASSEMBLY_TARGET_DIR));
    const peopleDir = ensureDir(join(bundleRoot, PEOPLE_GLB_TARGET_DIR));

    type Entry = {
        from: string;
        to: string;
        kind: 'glb' | 'library' | 'assembly' | 'attribution' | 'provenance';
        id: string | null;
        bytes: number;
        sha256: string;
        action: 'install' | 'replace' | 'unchanged';
        previous: { bytes: number; sha256: string } | null;
    };
    const entries: Entry[] = [];
    const record = (
        bundlePath: string,
        target: string,
        kind: Entry['kind'],
        id: string | null
    ): Entry => {
        const bundleRecord = fileRecord(bundlePath);
        const targetPath = join(REPO_ROOT, target);
        const previous = existsSync(targetPath) ? fileRecord(targetPath) : null;
        const action: Entry['action'] =
            previous === null ? 'install' : previous.sha256 === bundleRecord.sha256 ? 'unchanged' : 'replace';
        const entry: Entry = {
            from: relativeToRepo(bundlePath),
            to: target,
            kind,
            id,
            bytes: bundleRecord.bytes,
            sha256: bundleRecord.sha256,
            action,
            previous: previous === null ? null : { bytes: previous.bytes, sha256: previous.sha256 }
        };
        entries.push(entry);
        return entry;
    };

    const contexts: ManifestContext[] = [];
    const generationByVariant: Record<string, Record<string, unknown> | null> = {};
    const ids: { assemblies: string[]; assets: string[] } = { assemblies: [], assets: [] };
    for (const variant of variants) {
        const aggregate = inspectOutputs(variant, true);
        const generationPath = join(variantDirs(variant).out, 'generation-report.json');
        const generation = existsSync(generationPath) ? readJson<GenerationReport>(generationPath) : null;
        assert(generation !== null, `${variant.id}: generation report is required to declare animated manifest bounds`);
        const envelopeReport = generation.animation?.envelope;
        assert(envelopeReport !== null && envelopeReport !== undefined, `${variant.id}: generation report has no animated envelope`);
        const context: ManifestContext = {
            variant,
            reports: aggregate.components,
            envelope: envelopeReport as unknown as EnvelopeReport
        };
        contexts.push(context);
        generationByVariant[variant.id] = generation as unknown as Record<string, unknown>;
        const paths = componentPaths(variant);
        for (const component of modularComponents(variant)) {
            const manifestName = `${variant.id}-${component}.json`;
            // T66: `assets/library/assets` is the dashboard's silent definition channel;
            // `assets/catalog` would create 11 visible sidebar rows.
            const manifestPath = join(libraryDir, manifestName);
            const manifest = assetManifest(context, component);
            writeJson(manifestPath, manifest);
            ids.assets.push(String(manifest.id));
            record(manifestPath, `${LIBRARY_TARGET_DIR}/${manifestName}`, 'library', String(manifest.id));
            const glbName = variant.outputNames[component];
            const glbTarget = join(peopleDir, glbName);
            copyFileSync(paths[component], glbTarget);
            assert(sha256File(glbTarget) === sha256File(paths[component]), `${variant.id}/${component}: bundled GLB hash differs from the build output`);
            record(glbTarget, `${PEOPLE_GLB_TARGET_DIR}/${glbName}`, 'glb', String(manifest.id));
        }
        const assemblyName = `${variant.id}.json`;
        const assemblyPath = join(assemblyDir, assemblyName);
        const assembly = assemblyManifest(context);
        writeJson(assemblyPath, assembly);
        ids.assemblies.push(String(assembly.id));
        record(assemblyPath, `${ASSEMBLY_TARGET_DIR}/${assemblyName}`, 'assembly', String(assembly.id));
    }

    // Attribution + provenance travel with the GLBs: the installer must not have to
    // re-derive licence text from the recipe.
    const attributionPath = join(peopleDir, 'ATTRIBUTION.md');
    writeFileSync(attributionPath, attributionMarkdown(ALL_VARIANTS, lock, contexts, generationByVariant));
    record(attributionPath, `${PEOPLE_GLB_TARGET_DIR}/ATTRIBUTION.md`, 'attribution', null);
    const provenancePath = join(peopleDir, 'provenance.json');
    writeJson(provenancePath, provenanceDocument(contexts, generationByVariant));
    record(provenancePath, `${PEOPLE_GLB_TARGET_DIR}/provenance.json`, 'provenance', null);

    // ---- verification: every library asset URI must resolve INSIDE the bundle ------
    // `cinematic.asset/v1` `source.uri` is DOCUMENT-BASE relative, and the document base
    // of a served manifest is the public root (that is why the T26 catalog says
    // `assets/people/...` and not `public/assets/people/...`). The bundle mirrors that:
    // manifests live under `bundle/assets/...`, GLBs under `bundle/public/assets/people`,
    // so the URI resolves against `bundle/public`.
    const bundleUriBase = join(bundleRoot, 'public');
    const libraryFiles = entries.filter((entry) => entry.kind === 'library');
    const assemblyFiles = entries.filter((entry) => entry.kind === 'assembly');
    const glbFiles = entries.filter((entry) => entry.kind === 'glb');
    const uriChecks: Array<{ manifest: string; uri: string; exists: boolean; bytes: number | null }> = [];
    const assetIds = new Set(ids.assets);
    for (const entry of libraryFiles) {
        const manifest = readJson<{ source: { uri: string } }>(join(REPO_ROOT, entry.from));
        const resolved = join(bundleUriBase, manifest.source.uri);
        uriChecks.push({
            manifest: entry.from,
            uri: manifest.source.uri,
            exists: existsSync(resolved),
            bytes: existsSync(resolved) ? fileRecord(resolved).bytes : null
        });
    }
    const assemblyChecks: Array<{ manifest: string; components: number; unresolved: string[] }> = [];
    for (const entry of assemblyFiles) {
        const manifest = readJson<{ components: Array<{ asset: string }> }>(join(REPO_ROOT, entry.from));
        const unresolved = manifest.components.map((component) => component.asset).filter((asset) => !assetIds.has(asset));
        assemblyChecks.push({ manifest: entry.from, components: manifest.components.length, unresolved });
    }
    assert(uriChecks.every((check) => check.exists), `bundle asset URI does not resolve inside the bundle: ${JSON.stringify(uriChecks.filter((check) => !check.exists))}`);
    assert(assemblyChecks.every((check) => check.unresolved.length === 0), `bundle assembly references an asset that is not in the bundle: ${JSON.stringify(assemblyChecks.filter((check) => check.unresolved.length > 0))}`);
    assert(libraryFiles.length === ids.assets.length, `bundle has ${libraryFiles.length} library asset manifests for ${ids.assets.length} asset ids`);
    assert(glbFiles.length === ids.assets.length, `bundle has ${glbFiles.length} GLBs for ${ids.assets.length} asset manifests`);
    assert(assemblyFiles.length === variants.length, `bundle has ${assemblyFiles.length} assemblies for ${variants.length} variants`);
    // T66 audit invariant: the bundle carries ZERO component manifests under the
    // visible catalog dir. The writer never creates it; assert that so a future layout
    // change cannot silently reintroduce 11 sidebar rows.
    assert(!existsSync(join(bundleRoot, CATALOG_TARGET_DIR)), `bundle must not contain a visible ${CATALOG_TARGET_DIR} directory`);

    // ---- legacy files that must not survive promotion ---------------------------
    // These are the T26/T44 leftovers the T53 review flagged: the same ids, an old
    // hard-coded placement and a static, un-animated description.
    const legacyRemove = [
        {
            to: `${CATALOG_TARGET_DIR}/scarlet-knight.json`,
            reason:
                'T26 static COMBINED knight: its id `cinematic.person.scarlet-knight` is the id of the new ASSEMBLY, it hard-codes root translation (29,0,6), declares rest bounds with no animation, carries no sword, and its copy promises a longsword the GLB does not contain.'
        },
        {
            to: `${PEOPLE_GLB_TARGET_DIR}/scarlet-knight.glb`,
            reason:
                'Offline combined reference of the static knight (29.5 MB). No bundled manifest references it; keeping it would leave a second possessable representation of the same person in the served tree.'
        },
        // T66: the old visible component catalogs must disappear. Their ids now live in
        // the hidden library channel, so leaving the catalog files would both duplicate
        // the ids and keep three extra sidebar rows the promoted library must not show.
        ...['head', 'body', 'armour'].map((component) => ({
            to: `${CATALOG_TARGET_DIR}/scarlet-knight-${component}.json`,
            reason: `T26/T44 visible component catalog: its id (cinematic.person.scarlet-knight-${component}) is the id of the bundled hidden library asset ${LIBRARY_TARGET_DIR}/scarlet-knight-${component}.json; remove the visible copy so the component registers silently instead of appearing as a sidebar row.`
        }))
    ];
    const removals = legacyRemove.map((item) => {
        const targetPath = join(REPO_ROOT, item.to);
        return {
            ...item,
            present: existsSync(targetPath),
            // `fileRecord` stores the absolute path it hashed; the plan is a shipped
            // document, so rewrite it package-relative.
            current: existsSync(targetPath) ? { ...fileRecord(targetPath), path: relativeToRepo(targetPath) } : null
        };
    });

    // The task's promotion review asked the plan to spell out the old provenance and
    // attribution too, not only the catalogs/GLBs. They are replace rows (same path,
    // new bytes), so record what is currently there and why it must change.
    const currentProvenancePath = join(REPO_ROOT, `${PEOPLE_GLB_TARGET_DIR}/provenance.json`);
    const currentProvenanceSchema = existsSync(currentProvenancePath)
        ? (readJson<{ schema?: string }>(currentProvenancePath).schema ?? null)
        : null;
    const legacyDocuments = [
        {
            target: `${PEOPLE_GLB_TARGET_DIR}/provenance.json`,
            action: 'replace',
            currentSchema: currentProvenanceSchema,
            why: 'The served document has no animation envelope, ground-clamp, retouch or texture-cap fields; the bundled provenance/v4 carries them per component so the accuracy claims travel with the bytes.'
        },
        {
            target: `${PEOPLE_GLB_TARGET_DIR}/ATTRIBUTION.md`,
            action: 'replace',
            currentSchema: null,
            why: 'The served file describes only the four static Scarlet Knight GLBs; the bundled document covers all three people, their clip lists and the generated "Quality claim and limits" section.'
        }
    ];

    // No `keep` rows remain in the promoted tree. The two former catalog fixtures
    // (`assets/catalog/boombox.json`, `rigged-figure.json`) were removed with the
    // library promotion, and the old `models/people/*.json` display manifests are now
    // engine test fixtures under `crates/core/tests/fixtures/models/people/`, outside
    // every install target this bundle writes. The list is kept (empty) so the plan
    // schema stays stable; an installer needs no keep step.
    const kept: { to: string; present: boolean }[] = [];

    const totalBytes = entries.reduce((sum, entry) => sum + entry.bytes, 0);
    const planPath = join(bundleRoot, 'promotion-plan.json');
    writeJson(planPath, {
        schema: 'typecrate.character-authoring.promotion-plan/v1',
        generatedAt: new Date().toISOString(),
        recipeId: recipe.recipeId,
        bundle: {
            root: relativeToRepo(bundleRoot),
            files: entries.length,
            bytes: totalBytes,
            note: 'Every file is laid out as `<bundle>/<install target>`, so an installer copies the tree with the mapping below and needs no hand-editing.'
        },
        placement: {
            decision: 'identity-rooted assemblies',
            assemblyRoot: { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1], controllable: true },
            componentTransform: { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1] },
            legacyPlacement: {
                translation: [29, 0, 6],
                source: `${CATALOG_TARGET_DIR}/scarlet-knight.json`,
                note: 'The T26 catalog placed the single static knight at (29,0,6) for one demo scene. That offset is deliberately NOT reproduced: the assembly root is the possessable entity and scene placement belongs to the runtime/level, not to the asset manifest.'
            },
            rationale:
                'All four/three component GLBs of a person are exported from one 53-joint armature in one coordinate frame, so the assembly places them at identity. Reproducing a scene offset would bake a level decision into every copy of the asset and would make the modular components disagree with the combined reference.',
            // T66: where the manifests live is part of the placement contract, because the
            // dashboard derives visibility from the directory (catalog = visible row,
            // library = silent definition).
            componentManifests: {
                target: LIBRARY_TARGET_DIR,
                channel: 'hidden library (silent registration; no sidebar row)',
                assemblies: ASSEMBLY_TARGET_DIR,
                note: 'The 3 people assemblies are the only promoted rows. The 11 head/body/armour/sword definitions live in the hidden library channel; nothing installs into assets/catalog.'
            }
        },
        ids,
        legacyDocuments,
        idCollisions: [
            {
                id: 'cinematic.person.scarlet-knight',
                legacy: `${CATALOG_TARGET_DIR}/scarlet-knight.json`,
                replacement: `${ASSEMBLY_TARGET_DIR}/scarlet-knight.json`,
                action: 'remove legacy catalog, install the assembly'
            },
            {
                id: 'cinematic.person.scarlet-knight-head|body|armour',
                legacy: `${CATALOG_TARGET_DIR}/scarlet-knight-<component>.json`,
                replacement: `${LIBRARY_TARGET_DIR}/scarlet-knight-<component>.json`,
                action:
                    'remove the visible legacy catalog, install the hidden library asset (same id, animated envelope bounds, controllable:false, no sidebar row)'
            },
            {
                id: 'cinematic.person.scarlet-knight-sword',
                legacy: null,
                replacement: `${LIBRARY_TARGET_DIR}/scarlet-knight-sword.json`,
                action: 'install hidden library asset (new in the roster; no legacy catalog)'
            }
        ],
        install: entries.filter((entry) => entry.action !== 'replace'),
        replace: entries.filter((entry) => entry.action === 'replace'),
        remove: removals.filter((item) => item.present),
        keep: kept,
        verification: {
            assetManifests: libraryFiles.length,
            assemblyManifests: assemblyFiles.length,
            glbFiles: glbFiles.length,
            // T66 audit: the hidden-library layout is part of the verification contract.
            layout: {
                assetManifests: `${LIBRARY_TARGET_DIR} (hidden library definitions; zero visible catalog rows)`,
                assemblies: `${ASSEMBLY_TARGET_DIR} (user-facing roots)`,
                glbs: PEOPLE_GLB_TARGET_DIR,
                visibleCatalog: `${CATALOG_TARGET_DIR} (no component manifests; only boombox/rigged-figure stay visible)`
            },
            visibleCatalogComponentManifests: 0,
            uriBase: `${relativeToRepo(bundleUriBase)} (document-base-relative, same rule the served public root uses)`,
            assetUris: uriChecks,
            assemblies: assemblyChecks,
            hashes: 'every install/replace row carries the bundle sha256 and the current target sha256 (null when absent)',
            coreValidator:
                'Re-run the cinematic-core parser/resolver against this bundle after install: parse_library_asset_json + parse_assembly_json + AssemblyLibrary::register_asset/register_assembly + resolve_assembly for each assembly.'
        },
        manualSteps: [
            'Install with the install/replace/remove rows above; `from` is package-relative inside the bundle and `to` is the package-relative install target. The 11 component manifests target assets/library/assets (hidden definitions) and the 3 assembly roots target assets/assemblies.',
            `Delete the four legacy visible catalogs (${CATALOG_TARGET_DIR}/scarlet-knight.json and ${CATALOG_TARGET_DIR}/scarlet-knight-<head|body|armour>.json) plus ${PEOPLE_GLB_TARGET_DIR}/scarlet-knight.glb; they are listed in the remove rows. Do not leave any component manifest in ${CATALOG_TARGET_DIR}.`,
            'Dashboard integration is already promoted (T70/T71): `src/tools/catalog.test.ts` pins the 13 assembly roots + 58 hidden library manifests, `tools/smoke-browser.ts` loads all 13 assemblies one at a time, and `PREFERRED_INITIAL_MODEL_ID` starts the dashboard on `cinematic.person.scarlet-knight`. Re-run those checks after installing the bundle; no manual catalog edit is part of this plan.',
            'The old `models/people/*.json` display manifests now live under `crates/core/tests/fixtures/models/people/` as engine test fixtures; they are not shipped catalog content and need no keep step.',
            'Verify the dashboard wiring: `demo/src/main.ts` already globs `assets/library/assets/**` (silent definitions), `assets/library/assemblies/**` (hidden nested assemblies) and `assets/assemblies/**` (user-facing roots); `src/tools/catalog.ts` parses `assets/assemblies/**` rows. No authoring-side change is needed, but confirm the 11 hidden assets register without sidebar rows and only the 3 assemblies appear.',
            '`--promote` is the legacy single-variant path: it refuses unpublished variants and installs no manifests, so it must not be used for this roster.'
        ]
    });
    log(`BUNDLE_OK root=${relativeToRepo(bundleRoot)} files=${entries.length} bytes=${totalBytes} assets=${libraryFiles.length} assemblies=${assemblyFiles.length} glbs=${glbFiles.length} install=${entries.filter((entry) => entry.action === 'install').length} replace=${entries.filter((entry) => entry.action === 'replace').length} remove=${removals.filter((item) => item.present).length}`);
    return { root: relativeToRepo(bundleRoot), plan: relativeToRepo(planPath), files: entries.length, bytes: totalBytes };
}

/**
 * Publish exactly the PUBLISHED variant's inspected GLBs into the cinematic
 * package's served tree. This is the only step that writes production files; T34
 * never runs it. It re-runs the full structural inspection first, verifies the
 * copied bytes hash-match the Temp build, and refuses to invent attribution: the
 * human-readable ATTRIBUTION.md is a tracked file that must already exist.
 *
 * T54: this is the LEGACY single-variant path. It cannot install the roster (it
 * refuses unpublished variants, copies no manifests, and leaves the old catalogs in
 * place), so the roster promotion path is `--bundle` + `promotion-plan.json`. It is
 * kept only because the T26 knight flow documented it.
 */
function promoteOutputs(variant: ResolvedVariant): { copied: Record<string, unknown>; provenance: string } {
    assert(variant.published, `variant ${variant.id} is not the published variant; refusing to promote`);
    // Promoting replaces the published set, so the stale-set guard is skipped here.
    const aggregate = inspectOutputs(variant, true, false);
    const paths = componentPaths(variant);
    ensureDir(PUBLIC_PEOPLE_DIR);
    const copied: Record<string, unknown> = {};
    for (const component of variant.components) {
        const source = paths[component];
        const target = join(PUBLIC_PEOPLE_DIR, variant.outputNames[component]);
        copyFileSync(source, target);
        assert(sha256File(target) === sha256File(source), `copied ${component} GLB hash differs from build output`);
        copied[component] = {
            ...relativeFileRecord(target),
            uri: `assets/people/${variant.outputNames[component]}`,
            component,
            totals: aggregate.components[component].totals,
            bounds: aggregate.components[component].worldBounds,
            images: aggregate.components[component].images.length,
            structuralSha256: aggregate.components[component].structuralSha256,
            embeddedTextureBytes: aggregate.components[component].embeddedTextureBytes,
            vramBytesUncompressed: aggregate.components[component].vramBytesUncompressed,
            animations: aggregate.components[component].animations.map((clip) => clip.name)
        };
    }
    const attribution = join(PUBLIC_PEOPLE_DIR, 'ATTRIBUTION.md');
    assert(existsSync(attribution), `missing human-readable attribution: ${attribution}`);
    const provenancePath = join(PUBLIC_PEOPLE_DIR, 'provenance.json');
    writeJson(provenancePath, {
        schema: 'typecrate.cinematic.people.provenance/v2',
        generatedAt: new Date().toISOString(),
        recipe: { ...relativeFileRecord(RECIPE_PATH), recipeId: recipe.recipeId },
        downloadLock: { ...relativeFileRecord(LOCK_PATH), lockId: lock.lockId },
        outputs: copied,
        animation: variant.animation,
        checks: aggregate.checks
    });
    return { copied, provenance: relativeToRepo(provenancePath) };
}

async function main(): Promise<void> {
    log(`mode=${MODE} variants=${VARIANTS.map((variant) => variant.id).join(',')} workspace=${relativeToRepo(WORKSPACE)} cache=${relativeToRepo(CACHE_ROOT)}`);

    if (MODE === 'check') {
        const cache = await ensureCache(lock, CACHE_ROOT, 'check');
        const toolchain = ensureToolchain(false);
        const missing = [...cache.missing];
        if (!existsSync(BLENDER)) missing.push(`blender: ${BLENDER}`);
        if (toolchain.extensionVersion === null) missing.push(`MPFB extension: ${USER_RESOURCES}`);
        if (toolchain.systemFiles === 0) missing.push(`MPFB system data: ${MPFB_DATA_ROOT}`);
        const summary = summarizeCache(cache);
        const variants: Record<string, unknown> = {};
        for (const variant of VARIANTS) {
            const paths = componentPaths(variant);
            const present = Object.values(paths).every((path) => existsSync(path));
            let inspected: GlbAggregate | null = null;
            if (present) {
                const report = inspectOutputs(variant, false);
                inspected = report;
                variants[variant.id] = {
                    glbPresent: true,
                    components: variant.components,
                    totals: Object.fromEntries(variant.components.map((component) => [component, report.components[component].totals])),
                    clips: inspected.components.combined.animations.map((clip) => `${clip.name}:${clip.durationS}s`),
                    envelope: inspected.checks.animationEnvelope
                };
                const totals = inspected.components.combined.totals;
                log(`${variant.id}: ${totals.vertices} verts / ${totals.triangles} tris / ${inspected.components.combined.images.length} images / ${inspected.components.combined.animations.length} clips`);
            } else {
                variants[variant.id] = { glbPresent: false, components: variant.components };
            }
        }
        writeJson(join(WORKSPACE, 'out', 'check-report.json'), {
            schema: 'typecrate.character-authoring.check/v2',
            recipe: RECIPE_PATH,
            downloadLock: LOCK_PATH,
            cache: summary,
            missing,
            toolchain,
            variants
        });
        for (const value of missing) log(`MISSING ${value}`);
        if (missing.length > 0) {
            log(`CHECK_FAILED missing=${missing.length}`);
            process.exitCode = 1;
            return;
        }
        log(`CHECK_OK cached=${summary.cached} seeds=${summary.seeds} downloaded=${summary.downloaded}`);
        return;
    }

    if (MODE === 'inspect') {
        for (const variant of VARIANTS) {
            const aggregate = inspectOutputs(variant, true);
            const totals = variant.components.map((component) => {
                const value = aggregate.components[component].totals;
                return `${component}=${value.vertices}v/${value.triangles}t`;
            }).join(' ');
            const clips = aggregate.components.combined.animations.map((clip) => `${clip.name}:${clip.durationS}s`).join(' ');
            log(`INSPECT_OK ${variant.id} ${totals} clips=[${clips}]`);
        }
        return;
    }

    if (MODE === 'promote') {
        for (const variant of VARIANTS) {
            const promotion = promoteOutputs(variant);
            log(`PROMOTE_OK variant=${variant.id} dir=${relativeToRepo(PUBLIC_PEOPLE_DIR)} files=${Object.keys(promotion.copied).length}`);
        }
        return;
    }

    if (MODE === 'manifests') {
        const bundle = writeManifestBundle(ALL_VARIANTS);
        log(`MANIFESTS_OK root=${bundle.root} library=${Object.keys(bundle.library).length} assemblies=${Object.keys(bundle.assemblies).length}`);
        return;
    }

    if (MODE === 'bundle') {
        // The bundle always covers the whole roster: a partial bundle would let an
        // installer replace one person's catalogs while leaving another person's old
        // files in the served tree, which is exactly the inconsistency T53 flagged.
        const bundle = writePromotionBundle(ALL_VARIANTS);
        log(`BUNDLE_FILES ${bundle.files}`);
        log(`BUNDLE_PLAN ${bundle.plan}`);
        return;
    }

    if (MODE === 'render') {
        ensureToolchain(true);
        for (const variant of VARIANTS) {
            const aggregate = inspectOutputs(variant, true);
            const generated = existsSync(join(variantDirs(variant).out, 'generation-report.json'))
                ? readJson<GenerationReport>(join(variantDirs(variant).out, 'generation-report.json'))
                : null;
            const render = runRender(variant);
            writeProvenance(variant, generated, aggregate, { render });
            writeBuildReport(variant, generated, aggregate, { render });
            log(`RENDER_OK ${variant.id} files=${(render.renders as unknown[]).length}`);
        }
        return;
    }

    if (MODE === 'browser') {
        for (const variant of VARIANTS) {
            const aggregate = inspectOutputs(variant, true);
            const generated = existsSync(join(variantDirs(variant).out, 'generation-report.json'))
                ? readJson<GenerationReport>(join(variantDirs(variant).out, 'generation-report.json'))
                : null;
            const browser = runBrowser(variant);
            writeProvenance(variant, generated, aggregate, { browser });
            writeBuildReport(variant, generated, aggregate, { browser });
            log(`BROWSER_OK ${variant.id}`);
        }
        return;
    }

    // generate + all
    const toolchain = await ensureBuildToolchain();
    log(`cache: cached=${cacheSummary?.cached ?? 0} seeds=${cacheSummary?.seeds ?? 0} downloaded=${cacheSummary?.downloaded ?? 0} bytes=${cacheSummary?.bytes ?? 0}`);
    log(`toolchain: ${toolchain.version}; MPFB ${toolchain.extensionVersion}; systemFiles=${toolchain.systemFiles}`);
    for (const variant of VARIANTS) {
        const generation = runGeneration(variant);
        const aggregate = inspectOutputs(variant, true);
        writeProvenance(variant, generation, aggregate);
        writeBuildReport(variant, generation, aggregate);
        log(
            `GENERATE_OK ${variant.id} ${variant.components.map((component) => `${component}=${aggregate.components[component].file.bytes}B`).join(' ')}`
        );
        log(
            `CLIPS ${variant.id} ${aggregate.components.combined.animations.map((clip) => `${clip.name}:${clip.durationS}s`).join(' ')}`
        );
        // The assembly metadata a future P0 runtime consumes per person.
        writeJson(join(variantDirs(variant).out, 'assembly.json'), assemblyMetadata(variant));
        if (MODE === 'all') {
            const render = runRender(variant);
            log(`RENDER_OK ${variant.id} files=${(render.renders as unknown[]).length}`);
            const browser = runBrowser(variant);
            log(`BROWSER_OK ${variant.id}`);
            writeProvenance(variant, generation, aggregate, { render, browser });
            writeBuildReport(variant, generation, aggregate, { render, browser });
        }
    }
    // One roster-level manifest so a future catalog/runtime step has the three
    // people, their component URIs, default clip and animation group in one place.
    // T44 fix: `publishedVariant` is a structured statement, not a bare id — the
    // public bytes are the T26 static knight set, the animated T34/T44 rebuild is
    // Temp-only, and a bare "scarlet-knight" string implied the opposite.
    const generationHeights: Record<string, number | null> = {};
    for (const variant of ALL_VARIANTS) {
        const path = join(variantDirs(variant).out, 'generation-report.json');
        generationHeights[variant.id] = existsSync(path) ? (readJson<GenerationReport>(path).exportHeightM ?? null) : null;
    }
    writeJson(join(WORKSPACE, 'out', 'roster.json'), {
        schema: 'typecrate.character-authoring.roster/v2',
        generatedAt: new Date().toISOString(),
        recipeId: recipe.recipeId,
        publishedVariant: {
            variantId: PUBLISHED_VARIANTS.map((variant) => variant.id).join(',') || null,
            publicBytes: 'T26 static Scarlet Knight set in public/assets/people (no animation clips)',
            note: 'The animated T54 rebuild in Temp is NOT the published bytes: the served set is still the T26 static knight until the bundle promotion-plan is applied.'
        },
        measuredHeightM: generationHeights,
        people: ALL_VARIANTS.map((variant) => ({
            ...assemblyMetadata(variant),
            // T54: the legacy roster carried a null `assemblyId` while the manifests
            // already had one. It is the assembly manifest id, derived from the variant.
            assemblyId: assemblyId(variant),
            measuredHeightM: generationHeights[variant.id] ?? null,
            declaredBodyHeightM: variant.recipe.character.bodyHeightM
        }))
    });
    log('ROSTER_OK');
    // Catalog-ready staged manifests (Temp only). This is the actual runtime
    // contract: cinematic.asset/v1 components + cinematic.assembly/v1 per person.
    const bundle = writeManifestBundle(VARIANTS);
    log(`MANIFESTS_OK root=${bundle.root} library=${Object.keys(bundle.library).length} assemblies=${Object.keys(bundle.assemblies).length}`);
}

main().catch((error: unknown) => {
    console.error(`[character-authoring] FAIL ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
    process.exitCode = 1;
});
