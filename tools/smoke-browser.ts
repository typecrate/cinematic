/**
 * Real-browser acceptance smoke for the built cinematic dashboard.
 *
 * What this proves (and what it deliberately does NOT do):
 * - Starts Vite's preview server in-process on an ephemeral loopback port
 *   against the checked-in `dist/` produced by `yarn build`. Nothing is stubbed.
 * - Loads the app in full Playwright Chromium (SwiftShader flags included so a
 *   headless Linux runner without a GPU still executes real WebGL2), waits for
 *   the dashboard's live runtime contract, and inspects the actual wasm-bindgen
 *   responses served from `dist/pkg/` (the copy of public/pkg).
 * - Proves the shipped-policy shape: exactly 13 catalog sources (the promoted
 *   `cinematic.assembly/v1` roots only — no legacy procedural models, no visible
 *   `assets/catalog` rows, no technical-fixture rows), with the preferred startup
 *   person assembly `cinematic.person.scarlet-knight` loaded and ready at
 *   startup (`13 sources · 1 / 13 loaded`).
 * - Pins each of the 13 assembly rows exactly: catalog handle, title, sidebar
 *   group, authored definition id, component count, animation-group/clip
 *   inventory, root placement, and the measured vertex/triangle/part totals in
 *   the card, selection line and scene-details inspector.
 * - Loads the 13 assemblies strictly one at a time (never all environments at
 *   once), waits for the terminal `ready` assembly status and the measured
 *   metrics, then unloads back to `0 / 13` before the next load.
 * - Proves animation with real compositor pixels: the autoplaying `idle` group of
 *   a people assembly and of an animal assembly changes frames over elapsed time;
 *   the static environment assembly is pixel-identical across the same elapsed
 *   time (the static baseline).
 * - Proves vehicle motion through the dashboard: the car's four parameter-scrubbed
 *   wheel groups are structurally pinned, then `group:wheel-front-left` is set to
 *   clip 3 / play / speed 1 through the visible inspector (`Apply animation`), the
 *   leaf rows report the new desired state, and the wheels change real pixels.
 * - Takes control of the startup person once, moves it with W through the real
 *   `set_movement` feed (no canvas focus needed), cycles follow/POV/orbit and
 *   releases: one assembly root means body/head/armour/sword move together.
 * - Verifies the built public tree carries every one of the 58 component GLBs the
 *   58 hidden library manifests reference (plus the two internal technical
 *   fixtures the assembly gate needs).
 * - Requires both prefiltered IBL KTX2 cubemaps in `dist/assets/ibl/` to be
 *   byte-identical to `public/assets/ibl/`, and proves the real page requested both
 *   cubemap URIs with HTTP 200 (same-origin, no failed requests).
 * - Captures the animation/static frame pairs and one final full-page screenshot
 *   under Temp/ (or $CINEMATIC_SMOKE_TEMP) as evidence.
 *
 * Cutscene coverage: the shipped library has no authored cutscene, so this smoke
 * asserts the sidebar exposes zero FILM badges and never fakes a cutscene phase.
 * Cutscene transport/engine semantics remain covered by the Rust core/bevy tests
 * and the assembly browser gate's animation transport; the earlier procedural
 * Tidebreak film is now an engine test fixture.
 *
 * Invocation (never raw node/vitest):
 *   yarn vite-node tools/smoke-browser.ts
 *   yarn vite-node tools/smoke-browser.ts --timeout 600000
 *   CINEMATIC_SMOKE_TIMEOUT_MS=600000 yarn vite-node tools/smoke-browser.ts
 *   CINEMATIC_SMOKE_TEMP=Temp/t71/smoke yarn vite-node tools/smoke-browser.ts
 *
 * Exit code 0 means every assertion passed and the screenshots are in
 * Temp/cinematic-browser.png / cinematic-motion-*.png / cinematic-static-*.png /
 * cinematic-car-*.png (or the $CINEMATIC_SMOKE_TEMP equivalents). Page/console
 * errors are reported; only an explicit narrow allowlist of known benign
 * headless-GPU fallback messages is tolerated.
 */

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { preview, type PreviewServer } from 'vite';
import { createServer } from 'node:net';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = join(packageRoot, 'dist');
const publicDir = join(packageRoot, 'public');
const libraryDir = join(packageRoot, 'assets', 'library', 'assets');
// Prefiltered studio IBL cubemaps the wasm runtime requests unconditionally at
// startup (crates/bevy/src/lib.rs IBL_DIFFUSE_PATH / IBL_SPECULAR_PATH, provenance in
// public/assets/ibl/ATTRIBUTION.md). The build must copy both from public/ to
// dist/ byte-identically and the live page must fetch both same-origin HTTP 200.
const IBL_FILES = [
    'studio_small_08_diffuse_rgb9e5_zstd.ktx2',
    'studio_small_08_specular_rgb9e5_zstd.ktx2'
] as const;
// Bound on waiting for the two response events after runtime ready. The local
// ~1.6 MB KTX2 fetch is issued during wasm startup, so this is generous while
// keeping an unfetched/missing map from waiting the whole suite timeout.
const IBL_RESPONSE_GRACE_MS = 30_000;
// Task-scoped evidence directory. The default keeps the historical Temp/ paths;
// CINEMATIC_SMOKE_TEMP lets a review keep its captures in e.g. Temp/t71/smoke
// instead of overwriting another task's screenshots.
const smokeTemp = process.env.CINEMATIC_SMOKE_TEMP;
const tempDir =
    smokeTemp === undefined ? join(packageRoot, 'Temp') : isAbsolute(smokeTemp) ? smokeTemp : join(packageRoot, smokeTemp);
const screenshotPath = join(tempDir, 'cinematic-browser.png');
const motionAPath = join(tempDir, 'cinematic-motion-a.png');
const motionBPath = join(tempDir, 'cinematic-motion-b.png');
const staticAPath = join(tempDir, 'cinematic-static-a.png');
const staticBPath = join(tempDir, 'cinematic-static-b.png');
const carAPath = join(tempDir, 'cinematic-car-a.png');
const carBPath = join(tempDir, 'cinematic-car-b.png');
const defaultTimeoutMs = 600_000;

/**
 * Exact thumbprint of the accepted shipped catalog: the 13 promoted
 * `cinematic.assembly/v1` roots in their deterministic dashboard order
 * (group label, then title, then id). `modelId` is the dashboard source handle
 * (`data-model-id`), `sourceId` is the authored definition id the engine reports
 * as the entity id. Counts are the renderer's measured instance totals, pinned
 * per assembly so a generator/loader regression fails loudly instead of hiding
 * inside an aggregate. The environment rows are heavy (189/146/112 leaves) and
 * are loaded one at a time.
 */
interface ExpectedAssembly {
    modelId: string;
    title: string;
    group: string;
    sourceId: string;
    components: number;
    vertices: number;
    triangles: number;
    /** Exact `Animation groups` scene-detail row; null when the row is absent. */
    animationGroups: string | null;
    /** Exact `Assembly clips` scene-detail row. */
    clips: string;
    /** Exact authored component table row for the modularity assertion. */
    authoredComponents: string | null;
    /** Evidence file stems for this assembly's frame pair, when captured. */
    motion?: 'people' | 'animal' | 'vehicle' | 'static';
}

const EXPECTED_ASSEMBLIES: readonly ExpectedAssembly[] = [
    {
        modelId: 'assemblies/bay-horse',
        title: 'Bay Horse',
        group: 'CINEMATIC ANIMALS',
        sourceId: 'cinematic.animal.bay-horse.rig',
        components: 1,
        vertices: 28_508,
        triangles: 27_997,
        animationGroups: 'idle (clip 2)',
        clips: '2',
        authoredComponents: null,
        motion: 'animal'
    },
    {
        modelId: 'assemblies/donkey',
        title: 'Donkey',
        group: 'CINEMATIC ANIMALS',
        sourceId: 'cinematic.animal.donkey.rig',
        components: 1,
        vertices: 23_179,
        triangles: 25_998,
        animationGroups: 'idle (clip 2)',
        clips: '2',
        authoredComponents: null
    },
    {
        modelId: 'assemblies/elk',
        title: 'Elk (Old Deer Male)',
        group: 'CINEMATIC ANIMALS',
        sourceId: 'cinematic.animal.elk.rig',
        components: 1,
        vertices: 3_207,
        triangles: 4_924,
        animationGroups: 'idle (clip 1)',
        clips: '1',
        authoredComponents: null
    },
    {
        modelId: 'assemblies/grizzly-bear',
        title: 'Grizzly Bear',
        group: 'CINEMATIC ANIMALS',
        sourceId: 'cinematic.animal.grizzly-bear.rig',
        components: 1,
        vertices: 20_984,
        triangles: 25_997,
        animationGroups: 'idle (clip 0)',
        clips: '0',
        authoredComponents: null
    },
    {
        modelId: 'assemblies/herring-gull',
        title: 'Herring Gull',
        group: 'CINEMATIC ANIMALS',
        sourceId: 'cinematic.animal.herring-gull.rig',
        components: 1,
        vertices: 17_315,
        triangles: 21_997,
        animationGroups: 'idle (clip 3)',
        clips: '3',
        authoredComponents: null
    },
    {
        modelId: 'assemblies/forest-solduc',
        title: 'Forest — Sol Duc conifer slope',
        group: 'CINEMATIC ENVIRONMENT',
        sourceId: 'cinematic.environment.forest-solduc',
        components: 189,
        vertices: 798_219,
        triangles: 905_150,
        animationGroups: null,
        clips: '—',
        authoredComponents: null
    },
    {
        modelId: 'assemblies/landscape-trecime',
        title: 'Landscape — Dolomites alpine basin',
        group: 'CINEMATIC ENVIRONMENT',
        sourceId: 'cinematic.environment.landscape-trecime',
        components: 146,
        vertices: 1_176_401,
        triangles: 988_486,
        animationGroups: null,
        clips: '—',
        authoredComponents: null
    },
    {
        modelId: 'assemblies/shore-pfeiffer',
        title: 'Shore — Pfeiffer Beach cliff-backed cove',
        group: 'CINEMATIC ENVIRONMENT',
        sourceId: 'cinematic.environment.shore-pfeiffer',
        components: 112,
        vertices: 613_175,
        triangles: 1_003_433,
        animationGroups: null,
        clips: '—',
        authoredComponents: null,
        motion: 'static'
    },
    {
        modelId: 'assemblies/forest-ranger',
        title: 'Forest Ranger (modular assembly)',
        group: 'CINEMATIC PEOPLE',
        sourceId: 'cinematic.person.forest-ranger',
        components: 3,
        vertices: 76_486,
        triangles: 131_697,
        animationGroups: 'idle (clip 0)',
        clips: '0',
        authoredComponents:
            'head → cinematic.person.forest-ranger-head · body → cinematic.person.forest-ranger-body · armour → cinematic.person.forest-ranger-armour'
    },
    {
        modelId: 'assemblies/harbour-warden',
        title: 'Harbour Warden (modular assembly)',
        group: 'CINEMATIC PEOPLE',
        sourceId: 'cinematic.person.harbour-warden',
        components: 4,
        vertices: 116_533,
        triangles: 170_128,
        animationGroups: 'idle (clip 0)',
        clips: '0',
        authoredComponents:
            'head → cinematic.person.harbour-warden-head · body → cinematic.person.harbour-warden-body · armour → cinematic.person.harbour-warden-armour · sword → cinematic.person.harbour-warden-sword'
    },
    {
        modelId: 'assemblies/scarlet-knight',
        title: 'Scarlet Knight (modular assembly)',
        group: 'CINEMATIC PEOPLE',
        sourceId: 'cinematic.person.scarlet-knight',
        components: 4,
        vertices: 149_587,
        triangles: 189_058,
        animationGroups: 'idle (clip 0)',
        clips: '0',
        authoredComponents:
            'head → cinematic.person.scarlet-knight-head · body → cinematic.person.scarlet-knight-body · armour → cinematic.person.scarlet-knight-armour · sword → cinematic.person.scarlet-knight-sword',
        motion: 'people'
    },
    {
        modelId: 'assemblies/car',
        title: 'E30-style 1980s coupe (modular, de-badged)',
        group: 'VEHICLES',
        sourceId: 'vehicle.car.e30-style',
        components: 5,
        vertices: 86_980,
        triangles: 115_775,
        animationGroups:
            'wheel-front-left (clip 3) · wheel-front-right (clip 2) · wheel-rear-left (clip 1) · wheel-rear-right (clip 0)',
        clips: '0, 1, 2, 3',
        authoredComponents:
            'body → asset.car.body · wheel-front-left → asset.car.wheel · wheel-front-right → asset.car.wheel · wheel-rear-left → asset.car.wheel · wheel-rear-right → asset.car.wheel',
        motion: 'vehicle'
    },
    {
        modelId: 'assemblies/tank',
        title: 'T-34/85-inspired tank (modular running gear, authored)',
        group: 'VEHICLES',
        sourceId: 'vehicle.tank.t34-85-inspired',
        components: 18,
        vertices: 228_530,
        triangles: 98_080,
        animationGroups:
            'turret (clip 0) · road-wheels-left (clip 1) · road-wheels-right (clip 0) · sprockets-left (clip 1) · sprockets-right (clip 0) · idlers-left (clip 1) · idlers-right (clip 0)',
        clips: '0, 1',
        authoredComponents: null
    }
];
const EXPECTED_CATALOG_SIZE = EXPECTED_ASSEMBLIES.length;
const EXPECTED_GROUPS = [
    'CINEMATIC ANIMALS',
    'CINEMATIC ENVIRONMENT',
    'CINEMATIC PEOPLE',
    'VEHICLES'
];
// The promoted startup default (app.ts `PREFERRED_INITIAL_MODEL_ID`). It is not
// the alphabetically first row: CINEMATIC ANIMALS sorts before CINEMATIC PEOPLE.
const STARTUP_INDEX = EXPECTED_ASSEMBLIES.findIndex(
    (entry) => entry.sourceId === 'cinematic.person.scarlet-knight'
);
assert(STARTUP_INDEX >= 0, 'Startup assembly fixture missing');
const STARTUP = EXPECTED_ASSEMBLIES[STARTUP_INDEX] as ExpectedAssembly;
const EXPECTED_CATALOG_COUNT = `${EXPECTED_CATALOG_SIZE} sources · 1 / ${EXPECTED_CATALOG_SIZE} loaded`;
const EXPECTED_MODELS_COUNT = `1 / ${EXPECTED_CATALOG_SIZE}`;
const EXPECTED_EMPTY_CATALOG_COUNT = `${EXPECTED_CATALOG_SIZE} sources · 0 / ${EXPECTED_CATALOG_SIZE} loaded`;
const EXPECTED_EMPTY_MODELS_COUNT = `0 / ${EXPECTED_CATALOG_SIZE}`;
const EXPECTED_GROUP_LABEL = 't 0, 0, 0 · r 0, 0, 0° · s 1, 1, 1';
const EXPECTED_FORMAT = 'cinematic.assembly/v1 · modular assembly';
// Exact disabled/title contract for an authored inspect-only root. Every shipped
// assembly root is controllable:true, so the enabled title is asserted instead.
const TAKE_CONTROL_TITLE_PREFIX = 'Take control of engine entity ';
// Car wheel groups, in authored leaf order. Before the smoke drives one group the
// manifest's play=false is visible per leaf; after Apply only the addressed group
// flips to playing and the others stay paused.
const CAR_WHEEL_LEAVES = [
    { key: 'wheel-front-left', clip: '3', measured: '8,615 v · 8,932 t · 9 img' },
    { key: 'wheel-front-right', clip: '2', measured: '8,615 v · 8,932 t · 9 img' },
    { key: 'wheel-rear-left', clip: '1', measured: '8,615 v · 8,932 t · 9 img' },
    { key: 'wheel-rear-right', clip: '0', measured: '8,615 v · 8,932 t · 9 img' }
];
const CAR_BODY_MEASURED = '52,520 v · 80,047 t · 4 img';

// Headless CI has no GPU. ANGLE's SwiftShader gives real WebGL2 execution. These
// are launch flags, not app shims; local interactive runs get the same flags.
const CHROMIUM_ARGS = [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader'
];

// Only warnings/errors that are explicitly about the headless software-GL
// fallback are ignored. Anything from the app, wasm initialization, shader
// compilation, or a WebGL driver error remains fatal.
const BENIGN_GPU_MESSAGE_PATTERNS: readonly RegExp[] = [
    /Automatic fallback to software WebGL has been deprecated/i,
    /GroupMarkerNotSet/i,
    /GPU stall due to ReadPixels/i,
    /SwiftShader.*deprecated/i
];

interface SmokeOptions {
    timeoutMs: number;
}

interface IblResponse {
    url: string;
    file: (typeof IBL_FILES)[number];
    status: number;
    contentType: string;
}

interface CatalogCard {
    modelId: string;
    title: string;
    group: string | null;
    state: string | null;
    metrics: string | null;
    checked: boolean;
    /** Assembly readiness badge (`pending|ready|failed`), null while unloaded. */
    assemblyStatus: string | null;
    assemblyText: string | null;
    /** Count of legacy procedural FILM badges on the row (must be zero). */
    filmBadges: number;
}

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
}

function parseOptions(argv: readonly string[]): SmokeOptions {
    let timeoutMs = Number(process.env.CINEMATIC_SMOKE_TIMEOUT_MS ?? defaultTimeoutMs);
    const knownNoops = new Set(CHROMIUM_ARGS);
    for (let index = 0; index < argv.length; index += 1) {
        const arg = argv[index];
        assert(arg !== undefined, 'unreachable argument index');
        if (arg === '--timeout' || arg === '--timeout-ms') {
            const value = argv[index + 1];
            assert(value !== undefined, `${arg} requires a millisecond value`);
            timeoutMs = Number(value);
            index += 1;
            continue;
        }
        if (arg.startsWith('--timeout=') || arg.startsWith('--timeout-ms=')) {
            timeoutMs = Number(arg.slice(arg.indexOf('=') + 1));
            continue;
        }
        // Flags documented as supported are already in CHROMIUM_ARGS; accepting
        // them on the command line keeps CI/docs honest without duplicating them.
        if (knownNoops.has(arg)) continue;
        throw new Error(`Unknown argument "${arg}". Supported: --timeout <ms>, ${CHROMIUM_ARGS.join(', ')}`);
    }
    assert(Number.isFinite(timeoutMs) && timeoutMs >= 5_000, 'Timeout must be a number >= 5000 ms');
    // The full library pass is sequential and loads 486 leaves through SwiftShader;
    // the documented invocation uses 600 s. The hard guard keeps a wedged browser
    // from hanging a session while allowing that budget.
    return { timeoutMs: Math.min(timeoutMs, 1_800_000) };
}

function findFreeLoopbackPort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const probe = createServer();
        probe.unref();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const address = probe.address();
            const port = typeof address === 'object' && address !== null ? address.port : null;
            probe.close((error) => {
                if (error) reject(error);
                else if (port === null || port <= 0) reject(new Error('Could not allocate a loopback port'));
                else resolve(port);
            });
        });
    });
}

/**
 * Built-tree existence check. The 58 component GLBs are derived from the shipped
 * hidden library manifests (the same documents the dashboard registers), so every
 * referenced URI must exist in both the source `public/` tree and the built
 * `dist/` copy. Exact per-family counts plus four pinned representative files keep
 * the derivation honest: a manifest that points at a missing or renamed file fails
 * here before Chromium reports an opaque 404. The two technical fixtures stay in
 * the tree because the assembly browser gate loads them; they are not catalog rows.
 */
function assertBuildArtifacts(): void {
    const required = [
        join(distDir, 'index.html'),
        join(distDir, 'pkg', 'cinematic_engine.js'),
        join(distDir, 'pkg', 'cinematic_engine_bg.wasm'),
        join(distDir, 'assets', 'ibl', IBL_FILES[0]),
        join(distDir, 'assets', 'ibl', IBL_FILES[1]),
        join(distDir, 'assets', 'fixtures', 'BoomBox.glb'),
        join(distDir, 'assets', 'fixtures', 'RiggedFigure.glb'),
        join(distDir, 'assets', 'people', 'scarlet-knight-body.glb'),
        join(distDir, 'assets', 'vehicles', 'tank-track.glb'),
        join(distDir, 'assets', 'environments', 'shore-pfeiffer-terrain.glb'),
        join(distDir, 'assets', 'animals', 'grizzly-bear.glb')
    ];
    const missing = required.filter((path) => !existsSync(path));
    assert(
        missing.length === 0,
        `Built dashboard is incomplete; run \`yarn build\` first. Missing: ${missing.join(', ')}`
    );
    // Hash-compare both built IBL cubemaps against their checked-in public source
    // so a stale or partial dist/ copy cannot silently fall back to analytic light
    // before Chromium runs.
    for (const file of IBL_FILES) {
        const sourcePath = join(publicDir, 'assets', 'ibl', file);
        const builtPath = join(distDir, 'assets', 'ibl', file);
        assert(existsSync(sourcePath), `Missing checked-in IBL source public/assets/ibl/${file}`);
        const sourceHash = createHash('sha256').update(readFileSync(sourcePath)).digest('hex');
        const builtHash = createHash('sha256').update(readFileSync(builtPath)).digest('hex');
        assert(
            sourceHash === builtHash,
            `Built IBL cubemap dist/assets/ibl/${file} does not match public/assets/ibl/${file} ` +
                `(${builtHash} != ${sourceHash}); stale dist/ copy`
        );
    }
    assert(existsSync(libraryDir), `Missing hidden library directory ${libraryDir}`);
    const manifests = readdirSync(libraryDir).filter((file) => file.endsWith('.json'));
    assert(
        manifests.length === 58,
        `Expected 58 hidden component manifests, found ${manifests.length} in assets/library/assets`
    );
    const uris = new Set<string>();
    const familyCounts = new Map<string, number>();
    for (const file of manifests) {
        const manifest = JSON.parse(readFileSync(join(libraryDir, file), 'utf8')) as {
            source?: { uri?: string };
        };
        const uri = manifest.source?.uri;
        assert(
            typeof uri === 'string' && uri.startsWith('assets/'),
            `Hidden manifest ${file} has no document-base-relative asset URI`
        );
        assert(!uris.has(uri), `Two hidden manifests share the URI ${uri}`);
        uris.add(uri);
        const family = uri.split('/')[1] ?? '<missing>';
        familyCounts.set(family, (familyCounts.get(family) ?? 0) + 1);
    }
    assert(uris.size === 58, `Expected 58 distinct component GLBs, found ${uris.size}`);
    assert(
        JSON.stringify([...familyCounts.entries()].sort()) ===
            JSON.stringify([
                ['animals', 5],
                ['environments', 34],
                ['people', 11],
                ['vehicles', 8]
            ]),
        `Public GLB family counts changed: ${JSON.stringify([...familyCounts.entries()].sort())}`
    );
    const missingGlbs = [...uris].filter(
        (uri) => !existsSync(join(publicDir, uri)) || !existsSync(join(distDir, uri))
    );
    assert(
        missingGlbs.length === 0,
        `Component GLBs missing from public/ or dist/: ${missingGlbs.join(', ')}`
    );
    const assets = existsSync(join(distDir, 'assets')) ? readdirSync(join(distDir, 'assets')) : [];
    assert(assets.length > 0, 'dist/assets is empty; run `yarn build`');
}

/**
 * Prove the live page requested both prefiltered IBL cubemaps and got HTTP 200
 * same-origin. Response events are collected from the real page; the fetch is
 * issued during wasm startup, before the runtime's first `ready` snapshot, but
 * the response event can trail it by a tick.
 */
async function assertIblResponses(
    page: Page,
    responses: readonly IblResponse[],
    baseOrigin: string
): Promise<void> {
    const deadline = Date.now() + IBL_RESPONSE_GRACE_MS;
    while (
        IBL_FILES.some((file) => !responses.some((entry) => entry.file === file)) &&
        Date.now() < deadline
    ) {
        await page.waitForTimeout(100);
    }
    for (const file of IBL_FILES) {
        const matches = responses.filter((entry) => entry.file === file);
        assert(
            matches.length > 0,
            `Prefiltered IBL map was not requested: /assets/ibl/${file} ` +
                `(observed: ${JSON.stringify(responses)})`
        );
        const ok = matches.find((entry) => entry.status === 200);
        assert(
            ok !== undefined,
            `Prefiltered IBL map ${file} did not return HTTP 200: ${JSON.stringify(matches)}`
        );
        assert(
            new URL(ok.url).origin === baseOrigin,
            `Prefiltered IBL map ${file} was not same-origin: ${ok.url}`
        );
    }
    console.log(
        `[smoke] served IBL cubemaps: ${IBL_FILES.map((file) => {
            const match = responses.find((entry) => entry.file === file && entry.status === 200);
            return `${match?.url} (${match?.contentType}, HTTP ${match?.status})`;
        }).join(', ')}`
    );
}

async function readDetail(page: Page, label: string): Promise<string | null> {
    return page.evaluate((wanted) => {
        const rows = [...document.querySelectorAll('[data-role="scene-details"] .detail-row')];
        const row = rows.find((entry) => entry.querySelector('dt')?.textContent === wanted);
        return row?.querySelector('dd')?.textContent ?? null;
    }, label);
}

async function waitForDetail(
    page: Page,
    label: string,
    expected: string,
    timeoutMs: number
): Promise<void> {
    try {
        await page.waitForFunction(
            ({ wantedLabel, wantedValue }) => {
                const rows = [...document.querySelectorAll('[data-role="scene-details"] .detail-row')];
                const row = rows.find((entry) => entry.querySelector('dt')?.textContent === wantedLabel);
                return row?.querySelector('dd')?.textContent === wantedValue;
            },
            { wantedLabel: label, wantedValue: expected },
            { timeout: timeoutMs, polling: 200 }
        );
    } catch {
        const actual = await readDetail(page, label);
        throw new Error(`Timed out waiting for "${label}" = "${expected}" (actual: ${actual ?? '<missing>'})`);
    }
}

async function readText(page: Page, selector: string): Promise<string | null> {
    return page.locator(selector).textContent({ timeout: 5_000 });
}

async function waitForText(page: Page, selector: string, expected: string, timeoutMs: number): Promise<void> {
    try {
        await page.waitForFunction(
            ({ target, value }) =>
                document.querySelector(target)?.textContent?.trim().replace(/\s+/g, ' ') === value,
            { target: selector, value: expected },
            { timeout: timeoutMs, polling: 100 }
        );
    } catch {
        throw new Error(
            `Timed out waiting for ${selector} text "${expected}" (actual: ${(await readText(page, selector)) ?? '<missing>'})`
        );
    }
}

function parseVector(text: string | null): { x: number; y: number; z: number } | null {
    const match = /^(-?\d+\.\d+), (-?\d+\.\d+), (-?\d+\.\d+)$/.exec(text?.trim() ?? '');
    if (!match) return null;
    return { x: Number(match[1]), y: Number(match[2]), z: Number(match[3]) };
}

/**
 * Wait for the live runtime and the startup contract. `1 / 13` is asserted as the
 * literal the page renders (module constants are not in scope inside the
 * serialized predicate), so a changed catalog size or startup policy fails loudly.
 */
async function waitForRuntimeReady(page: Page, timeoutMs: number): Promise<void> {
    let outcome: string;
    try {
        const handle = await page.waitForFunction(
            () => {
                const shell = document.querySelector<HTMLElement>('.cinematic-app');
                const status = document.querySelector<HTMLElement>('[data-role="runtime-status"]');
                const models = document.querySelector('[data-role="header-models"]');
                const normalizedModels = models?.textContent?.trim().replace(/\s+/g, ' ');
                if (!shell || !status) return false;
                // `degraded` is also the dashboard's kickoff state while the wasm
                // module is still linking, so it is only fatal once the engine is
                // live (i.e. model loading settled with an error).
                if (status.dataset.status === 'error') return 'failed';
                if (shell.dataset.engine === 'live' && status.dataset.status === 'degraded') {
                    return 'failed';
                }
                if (
                    shell.dataset.engine === 'live' &&
                    status.dataset.status === 'ready' &&
                    normalizedModels === '1 / 13'
                ) {
                    return 'ready';
                }
                return false;
            },
            undefined,
            { timeout: timeoutMs, polling: 250 }
        );
        outcome = String(await handle.jsonValue());
    } catch {
        outcome = 'timeout';
    }
    if (outcome === 'ready') return;

    // Diagnostics are gathered from the real page, not invented. The fallback is
    // a valid static UX but a hard failure for this smoke.
    const diagnostics = await page.evaluate(() => {
        const pick = (selector: string) =>
            document.querySelector<HTMLElement>(selector)?.textContent?.trim().replace(/\s+/g, ' ') ?? '<missing>';
        return {
            engine: document.querySelector<HTMLElement>('.cinematic-app')?.dataset.engine ?? '<missing>',
            runtime: document.querySelector<HTMLElement>('[data-role="runtime-status"]')?.dataset.status ?? '<missing>',
            models: pick('[data-role="header-models"]'),
            stage: pick('[data-role="engine-state-label"]'),
            message: pick('[data-role="stage-message"]'),
            fallback: pick('[data-role="fallback-message"]')
        };
    });
    throw new Error(`Live wasm runtime did not become ready (${outcome}): ${JSON.stringify(diagnostics)}`);
}

async function readCatalogCards(page: Page): Promise<CatalogCard[]> {
    return page.$$eval('.catalog-item[data-model-id]', (nodes) =>
        nodes.map((node) => {
            const item = node as HTMLElement;
            const checkbox = item.querySelector<HTMLInputElement>('[data-action="toggle-model"]');
            const assembly = item.querySelector<HTMLElement>('[data-role="catalog-assembly-status"]');
            return {
                modelId: item.dataset.modelId ?? '',
                title: item.querySelector('.catalog-item-title')?.textContent?.trim() ?? '',
                group: item.closest('.catalog-group')?.querySelector('h3')?.textContent?.trim() ?? null,
                state: (item.querySelector('.model-state') as HTMLElement | null)?.dataset.state ?? null,
                metrics: item.querySelector('.catalog-metrics')?.textContent?.trim() ?? null,
                checked: checkbox?.checked ?? false,
                assemblyStatus: assembly?.dataset.status ?? null,
                assemblyText: assembly?.textContent?.trim() ?? null,
                filmBadges: item.querySelectorAll('[data-role="catalog-film-badge"]').length
            };
        })
    );
}

/**
 * Wait until one assembly row's readiness badge reaches an expected status.
 * `terminal` accepts ready/failed so the caller can assert which terminal state
 * the real renderer reported; there is deliberately no indefinite pending wait.
 */
async function waitForAssemblyStatus(
    page: Page,
    modelId: string,
    expected: 'pending' | 'ready' | 'failed' | 'terminal',
    timeoutMs: number
): Promise<void> {
    try {
        await page.waitForFunction(
            ({ target, wanted }) => {
                const item = document.querySelector<HTMLElement>(
                    `.catalog-item[data-model-id="${target}"]`
                );
                const status = item?.querySelector<HTMLElement>(
                    '[data-role="catalog-assembly-status"]'
                )?.dataset.status;
                if (wanted === 'terminal') return status === 'ready' || status === 'failed';
                return status === wanted;
            },
            { target: modelId, wanted: expected },
            { timeout: timeoutMs, polling: 100 }
        );
    } catch {
        const actual = await page.evaluate((target) => {
            const item = document.querySelector<HTMLElement>(`.catalog-item[data-model-id="${target}"]`);
            const badge = item?.querySelector<HTMLElement>('[data-role="catalog-assembly-status"]');
            return {
                status: badge?.dataset.status ?? null,
                text: badge?.textContent ?? null,
                row: item?.textContent?.trim().replace(/\s+/g, ' ') ?? null
            };
        }, modelId);
        throw new Error(
            `Assembly ${modelId} did not reach status ${expected} (actual: ${JSON.stringify(actual)})`
        );
    }
}

/** Toggle one sidebar load checkbox and wait for its authoritative checked state. */
async function toggleModel(
    page: Page,
    modelId: string,
    shouldLoad: boolean,
    timeoutMs: number
): Promise<void> {
    const selector = `[data-action="toggle-model"][data-model-id="${modelId}"]`;
    await page.locator(selector).click();
    try {
        await page.waitForFunction(
            ({ target, wanted }) => {
                const input = document.querySelector<HTMLInputElement>(target);
                return (
                    input !== null &&
                    input.checked === wanted &&
                    input.getAttribute('aria-checked') === String(wanted)
                );
            },
            { target: selector, wanted: shouldLoad },
            { timeout: timeoutMs, polling: 100 }
        );
    } catch {
        const actual = await page.evaluate((target) => {
            const input = document.querySelector<HTMLInputElement>(target);
            return input
                ? { checked: input.checked, ariaChecked: input.getAttribute('aria-checked') }
                : '<missing>';
        }, selector);
        throw new Error(
            `Toggle ${modelId} did not settle checked=${shouldLoad} (actual: ${JSON.stringify(actual)})`
        );
    }
}

/**
 * Inspect the canvas's real WebGL2 context. This is the same context Bevy's wgpu
 * surface created; getContext('webgl2') returns the existing context instead of
 * constructing a new type. readPixels may be zero because the default drawing
 * buffer is not guaranteed to preserve contents after presentation, so it is
 * reported but the screenshot-pixel check below is the hard nonblank proof.
 */
async function probeCanvas(page: Page): Promise<{
    cssWidth: number;
    cssHeight: number;
    drawingBufferWidth: number;
    drawingBufferHeight: number;
    contextLost: boolean;
    nonZeroPixels: number;
    readPixelsError: number;
}> {
    return page.evaluate(() => {
        const canvas = document.querySelector<HTMLCanvasElement>('#cinematic-canvas');
        if (!canvas) throw new Error('Missing #cinematic-canvas');
        const bounds = canvas.getBoundingClientRect();
        const gl = canvas.getContext('webgl2');
        if (!gl) throw new Error('Canvas has no WebGL2 context (Bevy/webgl2 failed to initialize)');
        const width = gl.drawingBufferWidth;
        const height = gl.drawingBufferHeight;
        const pixels = new Uint8Array(width * height * 4);
        gl.readPixels(0, 0, width, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
        let nonZeroPixels = 0;
        for (let index = 0; index < pixels.length; index += 4) {
            if (pixels[index] !== 0 || pixels[index + 1] !== 0 || pixels[index + 2] !== 0) {
                nonZeroPixels += 1;
            }
        }
        return {
            cssWidth: bounds.width,
            cssHeight: bounds.height,
            drawingBufferWidth: width,
            drawingBufferHeight: height,
            contextLost: gl.isContextLost(),
            nonZeroPixels,
            readPixelsError: gl.getError()
        };
    });
}

/**
 * Measure a PNG screenshot inside Chromium. Used for the actual nonblank-render
 * assertion because it observes what the compositor presented, independent of
 * WebGL drawing-buffer preservation.
 */
async function measurePng(page: Page, png: Buffer): Promise<{
    width: number;
    height: number;
    uniqueColors: number;
    nonDarkRatio: number;
    luminanceRange: number;
}> {
    return page.evaluate(async (base64) => {
        const blob = await (await fetch(`data:image/png;base64,${base64}`)).blob();
        const bitmap = await createImageBitmap(blob);
        const surface = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = surface.getContext('2d', { willReadFrequently: true });
        if (!context) throw new Error('Could not create 2D context for screenshot analysis');
        context.drawImage(bitmap, 0, 0);
        const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
        let min = 255;
        let max = 0;
        let nonDark = 0;
        const colors = new Set<number>();
        for (let index = 0; index < data.length; index += 4) {
            const red = data[index] ?? 0;
            const green = data[index + 1] ?? 0;
            const blue = data[index + 2] ?? 0;
            const luminance = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
            if (luminance < min) min = luminance;
            if (luminance > max) max = luminance;
            if (luminance > 8) nonDark += 1;
            // Coarsen to 5 bits/channel so antialiasing noise does not inflate the
            // count while distinct lit geometry still produces many buckets.
            if (index % 28 === 0) {
                colors.add(((red >> 3) << 10) | ((green >> 3) << 5) | (blue >> 3));
            }
        }
        const pixelCount = data.length / 4;
        return {
            width: bitmap.width,
            height: bitmap.height,
            uniqueColors: colors.size,
            nonDarkRatio: pixelCount > 0 ? nonDark / pixelCount : 0,
            luminanceRange: max - min
        };
    }, png.toString('base64'));
}

/**
 * Hide only the 2D HUD overlays while capturing the WebGL canvas so UI text
 * cannot masquerade as rendered geometry or contaminate pixel diffs. The final
 * full-page screenshot is captured elsewhere without this style.
 */
async function captureCanvasPng(page: Page): Promise<Buffer> {
    const styleId = 'cinematic-smoke-hide-overlays';
    const styleHandle = await page.addStyleTag({
        content:
            '.stage-vignette,.stage-corner,.stage-overlay,.engine-fallback{visibility:hidden !important}'
    });
    await styleHandle.evaluate((node, id) => {
        (node as Element).id = id;
    }, styleId);
    try {
        return await page.locator('#cinematic-canvas').screenshot({ type: 'png' });
    } finally {
        await page.evaluate((id) => document.getElementById(id)?.remove(), styleId);
    }
}

interface PngDiff {
    width: number;
    height: number;
    totalPixels: number;
    /** Pixels whose largest per-channel RGB delta exceeds the visible threshold. */
    changedPixels: number;
    /** Pixels with a strong (>32) per-channel change, i.e. not dithering noise. */
    strongPixels: number;
    /** Tight bounds of changed pixels; null when the frames are identical. */
    bounds: { minX: number; minY: number; maxX: number; maxY: number } | null;
}

/**
 * Decode two PNG screenshots inside Chromium and count changed RGB pixels. This is
 * pure pixel inspection of what the compositor actually presented: no app hook, no
 * production debug export, and no reliance on WebGL buffer preservation. A static
 * scene should diff to zero; an autoplaying idle clip or a driven wheel group must
 * not. Channel threshold 6 ignores sub-visible PNG/AA jitter.
 */
async function comparePng(page: Page, before: Buffer, after: Buffer): Promise<PngDiff> {
    return page.evaluate(
        async ({ beforeBase64, afterBase64 }) => {
            const decode = async (base64: string) => {
                const blob = await (await fetch(`data:image/png;base64,${base64}`)).blob();
                const bitmap = await createImageBitmap(blob);
                const surface = new OffscreenCanvas(bitmap.width, bitmap.height);
                const context = surface.getContext('2d', { willReadFrequently: true });
                if (!context) throw new Error('Could not create 2D context for PNG diff');
                context.drawImage(bitmap, 0, 0);
                return {
                    width: bitmap.width,
                    height: bitmap.height,
                    data: context.getImageData(0, 0, bitmap.width, bitmap.height).data
                };
            };
            const [first, second] = await Promise.all([decode(beforeBase64), decode(afterBase64)]);
            if (first.width !== second.width || first.height !== second.height) {
                throw new Error(
                    `Canvas screenshot size changed ${first.width}x${first.height} -> ${second.width}x${second.height}`
                );
            }
            let changedPixels = 0;
            let strongPixels = 0;
            let minX = Number.POSITIVE_INFINITY;
            let minY = Number.POSITIVE_INFINITY;
            let maxX = -1;
            let maxY = -1;
            for (let index = 0; index < first.data.length; index += 4) {
                const delta = Math.max(
                    Math.abs((first.data[index] ?? 0) - (second.data[index] ?? 0)),
                    Math.abs((first.data[index + 1] ?? 0) - (second.data[index + 1] ?? 0)),
                    Math.abs((first.data[index + 2] ?? 0) - (second.data[index + 2] ?? 0))
                );
                if (delta > 6) {
                    changedPixels += 1;
                    const pixel = index / 4;
                    const x = pixel % first.width;
                    const y = Math.floor(pixel / first.width);
                    if (x < minX) minX = x;
                    if (y < minY) minY = y;
                    if (x > maxX) maxX = x;
                    if (y > maxY) maxY = y;
                }
                if (delta > 32) strongPixels += 1;
            }
            return {
                width: first.width,
                height: first.height,
                totalPixels: first.data.length / 4,
                changedPixels,
                strongPixels,
                bounds: maxX >= 0 ? { minX, minY, maxX, maxY } : null
            };
        },
        { beforeBase64: before.toString('base64'), afterBase64: after.toString('base64') }
    );
}

function writePng(path: string, png: Buffer): void {
    writeFileSync(path, png);
    console.log(`[smoke] wrote ${path} (${png.byteLength} bytes)`);
}

async function measureCanvasRenderer(page: Page): Promise<void> {
    const probe = await probeCanvas(page);
    assert(probe.cssWidth > 0 && probe.cssHeight > 0, `Canvas CSS box is ${probe.cssWidth}x${probe.cssHeight}`);
    assert(
        probe.drawingBufferWidth > 0 && probe.drawingBufferHeight > 0,
        `WebGL drawing buffer is ${probe.drawingBufferWidth}x${probe.drawingBufferHeight}`
    );
    assert(!probe.contextLost, 'WebGL context is lost');
    assert(probe.readPixelsError === 0, `WebGL readPixels/getError returned ${probe.readPixelsError}`);

    const png = await captureCanvasPng(page);
    const stats = await measurePng(page, png);
    console.log(
        `[smoke] canvas ${probe.cssWidth}x${probe.cssHeight} css, ` +
            `${probe.drawingBufferWidth}x${probe.drawingBufferHeight} draw buffer, ` +
            `readPixels non-zero=${probe.nonZeroPixels}`
    );
    console.log(
        `[smoke] canvas pixels ${stats.width}x${stats.height}, ` +
            `unique=${stats.uniqueColors}, nonDarkRatio=${stats.nonDarkRatio.toFixed(3)}, ` +
            `range=${stats.luminanceRange.toFixed(1)}`
    );
    assert(stats.width > 0 && stats.height > 0, 'Canvas screenshot is empty');
    assert(stats.uniqueColors >= 16, `Canvas render is effectively blank (unique colors: ${stats.uniqueColors})`);
    assert(stats.nonDarkRatio >= 0.01, `Canvas render is too dark/blank (non-dark ratio ${stats.nonDarkRatio.toFixed(3)})`);
    assert(stats.luminanceRange >= 12, `Canvas render lacks luminance range (${stats.luminanceRange.toFixed(1)})`);
}

/**
 * Inspect one loaded assembly through the dashboard: open its Scene tab (the
 * inspector panel holding the details + assembly animation form), wait for the
 * authored title, then assert every assembly-specific detail row exactly. Returns
 * the assembly panel summary text for callers that want it.
 */
async function inspectAssembly(
    page: Page,
    entry: ExpectedAssembly,
    timeoutMs: number
): Promise<string> {
    await page.locator(`[data-action="inspect-model"][data-model-id="${entry.modelId}"]`).click();
    await waitForText(page, '[data-role="selection-title"]', entry.title, timeoutMs);
    await page.locator('[data-tab="scene"]').click();
    await waitForDetail(page, 'Format', EXPECTED_FORMAT, timeoutMs);
    await waitForDetail(page, 'Source path', `assets/assemblies/${entry.modelId.split('/')[1]}.json`, timeoutMs);
    await waitForDetail(page, 'Definition ID', entry.sourceId, timeoutMs);
    await waitForDetail(page, 'Root placement', EXPECTED_GROUP_LABEL, timeoutMs);
    await waitForDetail(
        page,
        'Assembly status',
        `Assembly ready · ${entry.components} / ${entry.components} · ${formatCount(entry.vertices)} verts · ${formatCount(entry.triangles)} tris`,
        timeoutMs
    );
    await waitForDetail(page, 'Assembly clips', entry.clips, timeoutMs);
    if (entry.animationGroups) {
        await waitForDetail(page, 'Animation groups', entry.animationGroups, timeoutMs);
    } else {
        // No authored groups: the dashboard must omit the row instead of inventing
        // an empty group table.
        assert(
            (await readDetail(page, 'Animation groups')) === null,
            `${entry.modelId} invented an Animation groups row for a static assembly`
        );
    }
    if (entry.authoredComponents) {
        await waitForDetail(page, 'Authored components', entry.authoredComponents, timeoutMs);
    }
    await waitForDetail(page, 'Engine load', 'loaded', timeoutMs);
    await waitForDetail(page, 'Engine entity', entry.sourceId, timeoutMs);
    await waitForDetail(
        page,
        'Entity metrics',
        `${formatCount(entry.triangles)} tris · ${formatCount(entry.vertices)} verts`,
        timeoutMs
    );
    // Every shipped assembly root is authored controllable:true; the possession
    // action must stay enabled with the exact entity in its title.
    const takeControl = page.locator('[data-action="take-control"]');
    assert(await takeControl.isEnabled(), `Take control disabled for controllable assembly ${entry.modelId}`);
    assert(
        (await takeControl.getAttribute('title'))?.includes(`${TAKE_CONTROL_TITLE_PREFIX}${entry.sourceId}`) === true,
        `Take control title does not name ${entry.sourceId}`
    );
    const summary = (await readText(page, '[data-role="assembly-summary"]')) ?? '';
    const expectedSummary =
        `ready · ${entry.components} / ${entry.components} leaves ready · definition ${entry.sourceId} · ` +
        `${formatCount(entry.vertices)} verts · ${formatCount(entry.triangles)} tris measured`;
    assert(
        summary === expectedSummary,
        `Assembly summary mismatch for ${entry.modelId}: "${summary}" != "${expectedSummary}"`
    );
    return summary;
}

/** Exact sidebar contract for a loaded assembly row. */
async function assertLoadedCard(
    page: Page,
    entry: ExpectedAssembly,
    timeoutMs: number
): Promise<CatalogCard> {
    await waitForText(page, '[data-role="catalog-count"]', EXPECTED_CATALOG_COUNT, timeoutMs);
    await waitForText(page, '[data-role="header-models"]', EXPECTED_MODELS_COUNT, timeoutMs);
    await waitForAssemblyStatus(page, entry.modelId, 'ready', timeoutMs);
    await waitForText(page, '[data-role="header-triangles"]', formatCount(entry.triangles), timeoutMs);
    const cards = await readCatalogCards(page);
    const card = cards.find((candidate) => candidate.modelId === entry.modelId);
    assert(card !== undefined, `Missing catalog card for ${entry.modelId}: ${JSON.stringify(cards)}`);
    const expectedMetrics = `${formatCount(entry.triangles)} tris · ${formatCount(entry.vertices)} verts · ${entry.components} parts`;
    assert(
        card.state === 'loaded' && card.checked === true,
        `Loaded assembly card is not checked/loaded: ${JSON.stringify(card)}`
    );
    assert(card.metrics === expectedMetrics, `Card metrics mismatch for ${entry.modelId}: "${card.metrics}"`);
    assert(
        card.assemblyStatus === 'ready',
        `Loaded assembly badge is not ready: ${JSON.stringify(card)}`
    );
    assert(
        card.assemblyText === `Assembly ready · ${entry.components} / ${entry.components}`,
        `Loaded assembly badge text mismatch: "${card.assemblyText}"`
    );
    const otherLoaded = cards.filter((candidate) => candidate.state === 'loaded' && candidate.modelId !== entry.modelId);
    assert(
        otherLoaded.length === 0,
        `Sequential pass must keep exactly one assembly loaded: ${JSON.stringify(otherLoaded)}`
    );
    return card;
}

/** Exact unloaded state: 0/13, header 0, every row visible/unchecked/no metrics. */
async function assertAllUnloaded(page: Page, timeoutMs: number): Promise<void> {
    await waitForText(page, '[data-role="header-models"]', EXPECTED_EMPTY_MODELS_COUNT, timeoutMs);
    await waitForText(page, '[data-role="catalog-count"]', EXPECTED_EMPTY_CATALOG_COUNT, timeoutMs);
    await waitForText(page, '[data-role="header-triangles"]', '0', timeoutMs);
    const cards = await readCatalogCards(page);
    assert(
        cards.length === EXPECTED_CATALOG_SIZE,
        `Unloaded scene lost source rows: ${cards.length} != ${EXPECTED_CATALOG_SIZE}`
    );
    for (const card of cards) {
        assert(
            card.state === 'unloaded' && card.checked === false,
            `Unloaded source still marked loaded/checked: ${JSON.stringify(card)}`
        );
        assert(
            card.metrics === null && card.assemblyStatus === null,
            `Unloaded source kept live metrics/status: ${JSON.stringify(card)}`
        );
    }
}

function formatCount(value: number): string {
    return new Intl.NumberFormat('en-US').format(value);
}

/** Drive one car wheel group through the visible assembly inspector. */
async function driveCarWheel(
    page: Page,
    timeoutMs: number
): Promise<{ message: string | null; rows: CarComponentRow[]; diff: PngDiff }> {
    const before = await readCarComponentRows(page);
    assert(
        JSON.stringify(before) ===
            JSON.stringify(
                [
                    {
                        key: 'body',
                        status: 'ready',
                        warning: '',
                        clip: '—',
                        play: 'playing',
                        speed: '1',
                        time: '—',
                        measured: CAR_BODY_MEASURED
                    },
                    ...CAR_WHEEL_LEAVES.map((leaf) => ({
                        key: leaf.key,
                        status: 'ready',
                        warning: '',
                        clip: leaf.clip,
                        play: 'paused',
                        speed: '1',
                        time: '—',
                        measured: leaf.measured
                    }))
                ]
            ),
        `Car assembly leaf table changed before the animation command: ${JSON.stringify(before)}`
    );
    const frameA = await captureCanvasPng(page);
    await page.selectOption('[data-role="assembly-animation-target"]', 'group:wheel-front-left');
    await page.fill('[data-role="assembly-animation-clip"]', '3');
    await page.check('[data-role="assembly-animation-play"]');
    await page.fill('[data-role="assembly-animation-speed"]', '1');
    await page.locator('[data-role="assembly-animation-apply"]').click();
    await waitForText(page, '[data-role="assembly-animation-message"]', 'Animation command applied', timeoutMs);
    // The desired state comes back through the snapshot's per-leaf animation row:
    // only the addressed shared group flips to playing, at the requested clip.
    await page.waitForFunction(
        () => {
            const row = document.querySelector<HTMLElement>(
                '[data-role="assembly-component-row"][data-component-key="wheel-front-left"]'
            );
            return (
                row?.querySelector('[data-role="assembly-component-clip"]')?.textContent === '3' &&
                row?.querySelector('[data-role="assembly-component-play"]')?.textContent === 'playing' &&
                (row as HTMLElement).dataset.warning === ''
            );
        },
        undefined,
        { timeout: timeoutMs, polling: 100 }
    );
    const rows = await readCarComponentRows(page);
    assert(
        JSON.stringify(rows) ===
            JSON.stringify(
                [
                    {
                        key: 'body',
                        status: 'ready',
                        warning: '',
                        clip: '—',
                        play: 'playing',
                        speed: '1',
                        time: '—',
                        measured: CAR_BODY_MEASURED
                    },
                    ...CAR_WHEEL_LEAVES.map((leaf) => ({
                        key: leaf.key,
                        status: 'ready',
                        warning: '',
                        clip: leaf.clip,
                        play: leaf.key === 'wheel-front-left' ? 'playing' : 'paused',
                        speed: '1',
                        time: '—',
                        measured: leaf.measured
                    }))
                ]
            ),
        `Car assembly leaf table did not report the commanded wheel state: ${JSON.stringify(rows)}`
    );
    await page.waitForTimeout(700);
    const frameB = await captureCanvasPng(page);
    const diff = await comparePng(page, frameA, frameB);
    writePng(carAPath, frameA);
    writePng(carBPath, frameB);
    return { message: await readText(page, '[data-role="assembly-animation-message"]'), rows, diff };
}

interface CarComponentRow {
    key: string | undefined;
    status: string | undefined;
    warning: string | undefined;
    clip: string | null | undefined;
    play: string | null | undefined;
    speed: string | null | undefined;
    time: string | null | undefined;
    measured: string | null | undefined;
}

async function readCarComponentRows(page: Page): Promise<CarComponentRow[]> {
    return page.$$eval('[data-role="assembly-component-row"]', (rows) =>
        rows.map((row) => ({
            key: (row as HTMLElement).dataset.componentKey,
            status: (row as HTMLElement).dataset.status,
            warning: (row as HTMLElement).dataset.warning,
            clip: row.querySelector('[data-role="assembly-component-clip"]')?.textContent,
            play: row.querySelector('[data-role="assembly-component-play"]')?.textContent,
            speed: row.querySelector('[data-role="assembly-component-speed"]')?.textContent,
            time: row.querySelector('[data-role="assembly-component-time"]')?.textContent,
            measured: row.querySelector('[data-role="assembly-component-measured"]')?.textContent
        }))
    );
}

/**
 * Assert the exact catalog thumbprint: 13 rows in deterministic order with their
 * sidebar groups, and no legacy procedural/external rows or FILM badges. Uses the
 * startup card state (one loaded row, twelve unloaded with no fabricated metrics).
 */
function assertCatalogThumbprint(cards: readonly CatalogCard[]): void {
    assert(
        JSON.stringify(cards.map(({ modelId, title, group }) => ({ modelId, title, group }))) ===
            JSON.stringify(
                EXPECTED_ASSEMBLIES.map(({ modelId, title, group }) => ({ modelId, title, group }))
            ),
        `Catalog mismatch: ${JSON.stringify(cards.map(({ modelId, title, group }) => ({ modelId, title, group })))}`
    );
    assert(
        JSON.stringify([...new Set(cards.map((card) => card.group))]) === JSON.stringify(EXPECTED_GROUPS),
        `Sidebar group order changed: ${JSON.stringify([...new Set(cards.map((card) => card.group))])}`
    );
    for (const card of cards) {
        assert(
            card.filmBadges === 0,
            `Legacy FILM badge reappeared on ${card.modelId}; the shipped library has no cutscene`
        );
        if (card.modelId === STARTUP.modelId) continue;
        assert(
            card.state === 'unloaded' && card.checked === false,
            `Offscreen source was eagerly loaded or hidden: ${JSON.stringify(card)}`
        );
        assert(
            card.metrics === null && card.assemblyStatus === null,
            `Unloaded source invented metrics/status: ${JSON.stringify(card)}`
        );
    }
}

async function main(): Promise<void> {
    const options = parseOptions(process.argv.slice(2));
    mkdirSync(tempDir, { recursive: true });
    assertBuildArtifacts();

    let previewServer: PreviewServer | null = null;
    let browser: Browser | null = null;
    let context: BrowserContext | null = null;
    const pageErrors: string[] = [];
    const consoleErrors: string[] = [];
    const consoleWarnings: string[] = [];
    const wasmResponses: { url: string; status: number; contentType: string }[] = [];
    const iblResponses: IblResponse[] = [];
    const failedResponses: string[] = [];
    const externalRequests: string[] = [];
    const failedRequests: string[] = [];
    let screenshotTaken = false;

    // A wedged browser/preview must not hang the process forever. This is a last
    // resort after the per-wait timeout and cleanup window.
    const watchdog = setTimeout(() => {
        console.error(`[smoke] hard timeout after ${options.timeoutMs + 30_000} ms; exiting`);
        process.exit(1);
    }, options.timeoutMs + 30_000);

    try {
        const port = await findFreeLoopbackPort();
        previewServer = await preview({
            configFile: join(packageRoot, 'vite.config.ts'),
            logLevel: 'warn',
            preview: {
                host: '127.0.0.1',
                port,
                strictPort: true
            }
        });
        const baseUrl = previewServer.resolvedUrls?.local[0] ?? `http://127.0.0.1:${port}/`;
        console.log(`[smoke] preview ${baseUrl}`);

        browser = await chromium.launch({
            headless: true,
            // Full Chromium (not Playwright's headless shell) so the wasm/WebGL2
            // path matches what a user's browser exercises.
            channel: 'chromium',
            args: CHROMIUM_ARGS
        });
        context = await browser.newContext({
            viewport: { width: 1440, height: 1000 },
            deviceScaleFactor: 1
        });
        const page = await context.newPage();
        page.on('pageerror', (error) => {
            pageErrors.push(error.message);
        });
        page.on('console', (message) => {
            const location = message.location();
            const text = `${message.type()}: ${message.text()}${
                location.url ? ` [${location.url}:${location.lineNumber ?? 0}]` : ''
            }`;
            if (message.type() === 'error') consoleErrors.push(text);
            else if (message.type() === 'warning') consoleWarnings.push(text);
        });
        page.on('response', (response) => {
            const url = response.url();
            const status = response.status();
            // The dashboard has no external CDN/network dependency: every fetch
            // must be same-origin. Any cross-origin request or HTTP >=400 is a
            // hard failure at the end, including a missing model/wasm/GLB bundle.
            if (new URL(url).origin !== new URL(baseUrl).origin) externalRequests.push(url);
            if (status >= 400) failedResponses.push(`${status} ${url}`);
            if (url.includes('/pkg/cinematic_engine')) {
                wasmResponses.push({
                    url,
                    status,
                    contentType: response.headers()['content-type'] ?? ''
                });
            }
            // Record each requested prefiltered IBL cubemap URI (same-origin and
            // failure checks are global below).
            for (const file of IBL_FILES) {
                if (new URL(url).pathname.endsWith(`/assets/ibl/${file}`)) {
                    iblResponses.push({
                        url,
                        file,
                        status,
                        contentType: response.headers()['content-type'] ?? ''
                    });
                }
            }
        });
        page.on('requestfailed', (request) => {
            failedRequests.push(`${request.failure()?.errorText ?? 'failed'} ${request.url()}`);
        });

        await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout: options.timeoutMs });
        await page.waitForSelector('#cinematic-canvas', { state: 'attached', timeout: options.timeoutMs });
        await waitForRuntimeReady(page, options.timeoutMs);

        // This is the anti-fallback assertion: the live wasm runtime is mounted and
        // the dashboard is not displaying its static preview card.
        assert(
            (await page.locator('.cinematic-app').getAttribute('data-engine')) === 'live',
            'Dashboard is not in live engine mode'
        );
        assert(
            await page.locator('[data-role="engine-fallback"]').isHidden(),
            'Static engine fallback card is still visible'
        );
        assert(
            (await readText(page, '[data-role="engine-meta"]'))?.includes('Bevy 0.20.1') === true,
            'Engine metadata does not report the pinned Bevy version'
        );

        // The generated JS + binary must have been served from the built pkg/
        // directory, not bundled/imported into the TS app.
        const jsResponse = wasmResponses.find((entry) => entry.url.endsWith('/pkg/cinematic_engine.js'));
        const wasmResponse = wasmResponses.find((entry) =>
            entry.url.endsWith('/pkg/cinematic_engine_bg.wasm')
        );
        assert(jsResponse?.status === 200, `wasm-bindgen JS was not served from pkg/ (${JSON.stringify(wasmResponses)})`);
        assert(wasmResponse?.status === 200, `wasm binary was not served from pkg/ (${JSON.stringify(wasmResponses)})`);
        console.log(
            `[smoke] served ${wasmResponse.url} (${wasmResponse.contentType}, HTTP ${wasmResponse.status})`
        );
        await assertIblResponses(page, iblResponses, new URL(baseUrl).origin);

        await waitForText(page, '[data-role="catalog-count"]', EXPECTED_CATALOG_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="header-models"]', EXPECTED_MODELS_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="header-metric-caption"]', 'triangles', options.timeoutMs);
        await waitForText(page, '[data-role="header-triangles"]', formatCount(STARTUP.triangles), options.timeoutMs);

        // Startup proof: the preferred person assembly (not the alphabetically
        // first animal row) is the only loaded source, and the sidebar exposes
        // exactly the 13 promoted assemblies with no legacy rows.
        const startupCards = await readCatalogCards(page);
        assertCatalogThumbprint(startupCards);
        const startupLoaded = startupCards.filter((card) => card.state === 'loaded');
        assert(
            startupLoaded.length === 1 && startupLoaded[0]?.modelId === STARTUP.modelId,
            `Startup must load exactly ${STARTUP.modelId}: ${JSON.stringify(startupLoaded)}`
        );
        assert(startupLoaded[0]?.checked === true, 'Startup assembly checkbox is not checked');
        assert(
            startupLoaded[0]?.metrics ===
                `${formatCount(STARTUP.triangles)} tris · ${formatCount(STARTUP.vertices)} verts · 4 parts`,
            `Startup card metrics changed: ${startupLoaded[0]?.metrics}`
        );
        await waitForAssemblyStatus(page, STARTUP.modelId, 'ready', options.timeoutMs);
        await inspectAssembly(page, STARTUP, options.timeoutMs);
        assert(
            (await readText(page, '[data-role="stage-control"]')) === 'OBSERVE',
            'Startup assembly unexpectedly reports a controlled/cutscene stage'
        );
        console.log(
            `[smoke] startup default ${STARTUP.sourceId}: ${formatCount(STARTUP.vertices)} vertices, ` +
                `${formatCount(STARTUP.triangles)} triangles, 12 unloaded assembly rows`
        );

        // Unload the startup row so the sequential pass always starts from 0/13.
        await toggleModel(page, STARTUP.modelId, false, options.timeoutMs);
        await assertAllUnloaded(page, options.timeoutMs);
        console.log('[smoke] clear-all: 0 / 13 loaded, canvas and engine still live');

        // ---------- Sequential library pass: one assembly at a time ----------
        // Heavy environments (189/146/112 leaves) are never loaded together, so the
        // smoke keeps its memory/time budget and every row is still exercised.
        for (const entry of EXPECTED_ASSEMBLIES) {
            const started = Date.now();
            await toggleModel(page, entry.modelId, true, options.timeoutMs);
            await waitForAssemblyStatus(page, entry.modelId, 'terminal', options.timeoutMs);
            await waitForAssemblyStatus(page, entry.modelId, 'ready', options.timeoutMs);
            await assertLoadedCard(page, entry, options.timeoutMs);
            await inspectAssembly(page, entry, options.timeoutMs);
            // Let the orbit focus settle before any frame-pair capture.
            await page.waitForTimeout(900);

            if (entry.motion === 'people' || entry.motion === 'animal') {
                // Idle clips autoplay (people clip 0, animals 0-3): real compositor
                // pixels must change over elapsed time.
                const frameA = await captureCanvasPng(page);
                await page.waitForTimeout(1_200);
                const frameB = await captureCanvasPng(page);
                const diff = await comparePng(page, frameA, frameB);
                writePng(motionAPath, frameA);
                writePng(motionBPath, frameB);
                console.log(
                    `[smoke] ${entry.motion} idle motion ${entry.sourceId}: ` +
                        `${diff.changedPixels} changed / ${diff.strongPixels} strong of ${diff.totalPixels} px`
                );
                assert(
                    diff.changedPixels >= 500 && diff.strongPixels >= 50,
                    `${entry.modelId} idle clip did not animate (${diff.changedPixels} changed / ${diff.strongPixels} strong px)`
                );
                assert(diff.bounds !== null, `${entry.modelId} idle frames were identical`);
            }

            if (entry.motion === 'static') {
                // A static environment must render (non-blank) and stay pixel-stable
                // across the same elapsed time; this is the smoke's static baseline.
                const stats = await measurePng(page, await captureCanvasPng(page));
                assert(
                    stats.uniqueColors >= 16 && stats.nonDarkRatio >= 0.01 && stats.luminanceRange >= 12,
                    `Static environment canvas is blank: ${JSON.stringify(stats)}`
                );
                const frameA = await captureCanvasPng(page);
                await page.waitForTimeout(1_000);
                const frameB = await captureCanvasPng(page);
                const diff = await comparePng(page, frameA, frameB);
                writePng(staticAPath, frameA);
                writePng(staticBPath, frameB);
                console.log(
                    `[smoke] static environment ${entry.sourceId}: ${diff.changedPixels} changed / ` +
                        `${diff.strongPixels} strong of ${diff.totalPixels} px, ` +
                        `unique=${stats.uniqueColors}`
                );
                assert(
                    diff.changedPixels <= Math.ceil(diff.totalPixels * 0.001),
                    `Static environment jittered (${diff.changedPixels} px); it must not animate`
                );
                assert(diff.bounds === null, 'Static environment frames were not identical');
            }

            if (entry.motion === 'vehicle') {
                // Real vehicle motion through the dashboard: the car's wheels are
                // parameter-scrubbed groups, so the smoke drives one group and proves
                // the wheels move in compositor pixels.
                const drive = await driveCarWheel(page, options.timeoutMs);
                console.log(
                    `[smoke] car wheel-front-left driven (${drive.message}): ` +
                        `${drive.diff.changedPixels} changed / ${drive.diff.strongPixels} strong px`
                );
                assert(
                    drive.diff.changedPixels >= 200 && drive.diff.strongPixels >= 50,
                    `Car wheel animation produced too few changed pixels (${JSON.stringify(drive.diff)})`
                );
                assert(drive.diff.bounds !== null, 'Car wheel frames were identical');
            }

            if (entry.modelId === STARTUP.modelId) {
                // Possession as one root: the assembly is the possessable entity, so
                // body/head/armour/sword move together. W is fed through the real
                // wasm `set_movement` export without focusing the canvas first.
                await page.locator('[data-action="take-control"]').click();
                await waitForDetail(page, 'Engine controlled', entry.sourceId, options.timeoutMs);
                await waitForText(page, '[data-role="stage-control"]', 'DIRECT', options.timeoutMs);
                await waitForText(page, '[data-role="stage-mode"]', 'CHASE', options.timeoutMs);
                const badges = await page.$$eval('[data-role="state-badges"] .state-badge', (nodes) =>
                    nodes.map((node) => node.textContent?.trim() ?? '')
                );
                assert(
                    JSON.stringify(badges) === JSON.stringify(['LIVE', 'CHASE', 'DIRECT']),
                    `Scene badges do not report live/control state: ${JSON.stringify(badges)}`
                );
                const activeTag = await page.evaluate(() => document.activeElement?.tagName ?? '');
                assert(
                    activeTag !== 'CANVAS',
                    `Take Control path unexpectedly depended on canvas focus (activeElement=${activeTag})`
                );
                const controlHint = (await readText(page, '[data-role="control-hint"]')) ?? '';
                assert(
                    controlHint === 'W/S move · A/D strafe · V views · Esc release',
                    `Unexpected live control hint: ${controlHint}`
                );
                const beforeText = await readDetail(page, 'Entity position');
                const before = parseVector(beforeText);
                assert(before !== null, `Entity position is not numeric before movement: ${beforeText}`);
                await page.keyboard.down('w');
                await page.waitForTimeout(1_200);
                await page.keyboard.up('w');
                await page.waitForTimeout(500);
                const afterText = await readDetail(page, 'Entity position');
                const after = parseVector(afterText);
                assert(after !== null, `Entity position is not numeric after movement: ${afterText}`);
                const moved = Math.hypot(after.x - before.x, after.y - before.y, after.z - before.z);
                assert(
                    moved > 0.25,
                    `W movement did not change the assembly position (${beforeText} -> ${afterText})`
                );
                await page.locator('[data-action="view-follow"]').click();
                await waitForText(page, '[data-role="stage-mode"]', 'CHASE', options.timeoutMs);
                await page.locator('[data-action="view-pov"]').click();
                await waitForText(page, '[data-role="stage-mode"]', 'POV', options.timeoutMs);
                await page.locator('[data-action="view-orbit"]').click();
                await waitForText(page, '[data-role="stage-mode"]', 'ORBIT', options.timeoutMs);
                await page.locator('[data-action="reset-view"]').click();
                await waitForDetail(page, 'Snapshot camera', 'ORBIT', options.timeoutMs);
                await page.locator('[data-action="release"]').click();
                await waitForText(page, '[data-role="stage-control"]', 'OBSERVE', options.timeoutMs);
                await waitForDetail(page, 'Engine controlled', '—', options.timeoutMs);
                console.log(
                    `[smoke] controlled ${entry.sourceId} moved as one root ${beforeText} -> ` +
                        `${afterText} (delta ${moved.toFixed(2)}); camera CHASE/POV/ORBIT cycled`
                );
            }

            await toggleModel(page, entry.modelId, false, options.timeoutMs);
            await assertAllUnloaded(page, options.timeoutMs);
            console.log(
                `[smoke] ${entry.sourceId}: ${entry.components} leaves, ` +
                    `${formatCount(entry.vertices)} verts / ${formatCount(entry.triangles)} tris in ${Date.now() - started} ms`
            );
        }

        // ---------- Final scene + renderer/screenshot evidence ----------
        // Reload the preferred startup person as the final single-source scene. The
        // full library has already been proven; this is the review screenshot.
        await toggleModel(page, STARTUP.modelId, true, options.timeoutMs);
        await waitForAssemblyStatus(page, STARTUP.modelId, 'ready', options.timeoutMs);
        await assertLoadedCard(page, STARTUP, options.timeoutMs);
        await inspectAssembly(page, STARTUP, options.timeoutMs);
        await page.waitForTimeout(600);
        await measureCanvasRenderer(page);
        await page.screenshot({ path: screenshotPath, fullPage: true, animations: 'disabled' });
        screenshotTaken = true;
        const screenshotBytes = statSync(screenshotPath).size;
        console.log(
            `[smoke] screenshot ${screenshotPath} (${screenshotBytes} bytes, startup person 1 / 13, ` +
                `${formatCount(STARTUP.vertices)} verts / ${formatCount(STARTUP.triangles)} tris)`
        );

        // Give late callbacks a moment, then classify browser diagnostics. Page
        // errors are always fatal; console errors only if outside the narrow
        // software-GPU allowlist.
        await page.waitForTimeout(300);
        const fatalConsoleErrors = consoleErrors.filter(
            (message) => !BENIGN_GPU_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))
        );
        const tolerated = consoleErrors.filter((message) =>
            BENIGN_GPU_MESSAGE_PATTERNS.some((pattern) => pattern.test(message))
        );
        if (consoleWarnings.length > 0) {
            console.warn(`[smoke] console warnings (${consoleWarnings.length}):\n${consoleWarnings.join('\n')}`);
        }
        if (tolerated.length > 0) {
            console.warn(`[smoke] tolerated headless GPU fallback messages:\n${tolerated.join('\n')}`);
        }
        assert(pageErrors.length === 0, `Uncaught page errors:\n${pageErrors.join('\n')}`);
        assert(fatalConsoleErrors.length === 0, `Console errors:\n${fatalConsoleErrors.join('\n')}`);
        assert(externalRequests.length === 0, `Unexpected external requests:\n${externalRequests.join('\n')}`);
        assert(failedResponses.length === 0, `Failed HTTP responses:\n${failedResponses.join('\n')}`);
        assert(failedRequests.length === 0, `Failed network requests:\n${failedRequests.join('\n')}`);
        console.log(
            '[smoke] PASS: live wasm, 13 promoted assemblies only, preferred person startup 1/13, ' +
                '13 sequential load/ready/unload passes with exact measured totals, people+animal idle ' +
                'motion, driven car wheel motion, static environment baseline, one-root possession/movement, ' +
                '58 served component GLBs, both prefiltered IBL KTX2 cubemaps served, real WebGL2 pixels, ' +
                'startup-person screenshot'
        );
    } finally {
        clearTimeout(watchdog);
        if (context) await context.close().catch(() => undefined);
        if (browser) await browser.close().catch(() => undefined);
        if (previewServer) await previewServer.close().catch(() => undefined);
        if (screenshotTaken) {
            // tiny summary for CI logs; no throw here so cleanup never masks a real failure
            console.log('[smoke] cleanup complete');
        }
    }
}

try {
    await main();
} catch (cause) {
    console.error(`[smoke] FAIL: ${cause instanceof Error ? cause.message : String(cause)}`);
    process.exitCode = 1;
}
