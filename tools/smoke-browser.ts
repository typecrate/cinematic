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
 * - Proves the startup policy: exactly one deterministic source is loaded
 *   (`architecture/relay-spire`, header `1 / 15`); the other fourteen catalog
 *   sources stay visible as unloaded rows with source estimates (procedural) or
 *   no fabricated metrics (external GLB assets).
 * - Loads the non-default Tidebreak Cove film through its sidebar checkbox and
 *   proves its live metrics are exactly +9,168 verts / +16,884 tris, then unloads
 *   it again without disturbing any other source row.
 * - Toggles the default off (0/15, still live), loads all fifteen through the
 *   sidebar checkboxes, verifies the recorded all-model totals (35,355 verts /
 *   52,304 tris), awaits ready status for all six external GLB sources, inspects
 *   every loaded source, and unload/reloads one source to prove no duplicate
 *   roots. Inspection also pins possession affordances: Take control is disabled
 *   for the three legacy inspect-only components, the three cinematic GLB
 *   components and both fixtures, and enabled for the combined cinematic knight,
 *   the legacy combined character and the controllable scene roots.
 * - Exercises select/take-control on Sun Skiff, follow/POV/orbit/reset, and W
 *   movement through the dashboard's set_movement feed without focusing the canvas,
 *   asserting UI/snapshot consequences (the native canvas-focus path is also run).
 * - Takes control of the combined cinematic GLB knight once, moves it with W and
 *   releases it: one root per source, so movement can never separate the head,
 *   body and armour components (the component/combined union is pinned by the
 *   standalone character browser gate).
 * - Unloads the controlled Sun Skiff from its checkbox and asserts the snapshot no
 *   longer controls/selects it, input is not stuck, and the remaining fourteen
 *   roots stay loaded.
 * - Drives the authored Tidebreak Arrival cutscene through the real wasm seam:
 *   play/pause/resume/seek/stop, frozen keyed time while paused, a repeat seek back
 *   to the same second after playback advances, CUTSCENE/DIRECT/OBSERVE stage
 *   authority, take-control auto-pause + explicit resume, Stop-while-controlled
 *   keeping DIRECT/selection/live movement, completion without loop wrap,
 *   unload-while-playing, and no autoplay of another source.
 * - Captures two paused-canvas PNGs over real elapsed time and compares their RGB
 *   pixels to prove the JSON wave motion animates ambient water while the keyed
 *   timeline is frozen; a static-scene capture baseline guards render noise.
 * - The dashboard's static fallback is intentionally valid UX, but this smoke
 *   treats it as failure: it requires shell[data-engine="live"] and status ready.
 *
 * Invocation (never raw node/vitest):
 *   yarn vite-node tools/smoke-browser.ts
 *   yarn vite-node tools/smoke-browser.ts --timeout 120000
 *   CINEMATIC_SMOKE_TIMEOUT_MS=90000 yarn vite-node tools/smoke-browser.ts
 *   CINEMATIC_SMOKE_TEMP=Temp/t26/smoke yarn vite-node tools/smoke-browser.ts
 *
 * Exit code 0 means every assertion passed and the screenshot is in
 * Temp/cinematic-browser.png (or $CINEMATIC_SMOKE_TEMP/cinematic-browser.png). Page/console errors are reported; only an explicit
 * narrow allowlist of known benign headless-GPU fallback messages is tolerated.
 */

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { preview, type PreviewServer } from 'vite';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = join(packageRoot, 'dist');
// Task-scoped evidence directory. The default keeps the historical Temp/ paths;
// CINEMATIC_SMOKE_TEMP lets a review keep its captures in e.g. Temp/t26/smoke
// instead of overwriting another task's screenshots.
const smokeTemp = process.env.CINEMATIC_SMOKE_TEMP;
const tempDir =
    smokeTemp === undefined ? join(packageRoot, 'Temp') : isAbsolute(smokeTemp) ? smokeTemp : join(packageRoot, smokeTemp);
const screenshotPath = join(tempDir, 'cinematic-browser.png');
const waveAPath = join(tempDir, 'cinematic-wave-a.png');
const waveBPath = join(tempDir, 'cinematic-wave-b.png');
const defaultTimeoutMs = 120_000;

// Exact thumbprint of the accepted catalog. The IDs here are the dashboard's
// source handles (`data-model-id`) while the engine entity ids are the authored
// dotted ids below. Per-model live counts are pinned as well, so a generator
// regression in any source fails loudly instead of hiding inside an aggregate
// total. Tideglass/Crystal/Skiff/Spire are the original four (7,357 verts /
// 11,708 tris); Tidebreak Cove adds 9,168 / 16,884. The modular character group
// adds four documents (combined + head/body/armour) from one shared builder, so
// the all-catalog total counts the same meshes four times. The four cinematic GLB
// sources and the two external GLB fixtures register 0 measured metrics (the renderer does not report counts yet),
// so they contribute nothing to the totals; their readiness is asserted through
// the additive `asset.status` badge instead.
interface ExpectedCatalogEntry {
    modelId: string;
    title: string;
    entityId: string;
    controllable: boolean;
    vertices: number;
    triangles: number;
    /** Served GLB URI for `cinematic.asset/v1` rows. */
    assetUri?: string;
    /** Declared default animation on the manifest (may animate on screen). */
    animated?: boolean;
}

const EXPECTED_CATALOG: readonly ExpectedCatalogEntry[] = [
    {
        modelId: 'architecture/relay-spire',
        title: 'Relay Spire',
        entityId: 'architecture.relay-spire',
        controllable: true,
        vertices: 1537,
        triangles: 1888
    },
    // Final cinematic GLB knight set (`assets/catalog/scarlet-knight*.json`,
    // group `cinematic.people`). Four files from one source scene; the combined
    // actor is the only possessable one. They are external rows, so the renderer
    // reports readiness but no measured vertex/triangle metrics (0 here).
    {
        modelId: 'catalog/scarlet-knight',
        title: 'Scarlet Knight (cinematic GLB)',
        entityId: 'cinematic.person.scarlet-knight',
        controllable: true,
        vertices: 0,
        triangles: 0,
        assetUri: 'assets/people/scarlet-knight.glb'
    },
    {
        modelId: 'catalog/scarlet-knight-armour',
        title: 'Scarlet Knight Armour (inspect-only component)',
        entityId: 'cinematic.person.scarlet-knight-armour',
        controllable: false,
        vertices: 0,
        triangles: 0,
        assetUri: 'assets/people/scarlet-knight-armour.glb'
    },
    {
        modelId: 'catalog/scarlet-knight-body',
        title: 'Scarlet Knight Body (inspect-only component)',
        entityId: 'cinematic.person.scarlet-knight-body',
        controllable: false,
        vertices: 0,
        triangles: 0,
        assetUri: 'assets/people/scarlet-knight-body.glb'
    },
    {
        modelId: 'catalog/scarlet-knight-head',
        title: 'Scarlet Knight Head (inspect-only component)',
        entityId: 'cinematic.person.scarlet-knight-head',
        controllable: false,
        vertices: 0,
        triangles: 0,
        assetUri: 'assets/people/scarlet-knight-head.glb'
    },
    {
        modelId: 'landscapes/crystal-grove',
        title: 'Crystal Grove',
        entityId: 'landscape.crystal-grove',
        controllable: true,
        vertices: 1185,
        triangles: 1764
    },
    {
        modelId: 'landscapes/tidebreak-cove',
        title: 'Tidebreak Cove',
        entityId: 'landscape.tidebreak-cove',
        controllable: true,
        vertices: 9168,
        triangles: 16_884
    },
    {
        modelId: 'landscapes/tideglass-isle',
        title: 'Tideglass Isle',
        entityId: 'landscape.tideglass-isle',
        controllable: true,
        vertices: 3686,
        triangles: 6908
    },
    // Modular character group. All four documents overlap by design in the same
    // person-local frame: the combined source is the controllable actor, while the
    // head/body/armour sources are inspect-only components. Loading all fifteen
    // catalog sources (this smoke's aggregate phase) is safe but intentionally
    // renders four coincident character copies; never use that state for movement.
    {
        modelId: 'people/scarlet-knight',
        title: 'Scarlet Knight',
        entityId: 'people.scarlet-knight',
        controllable: true,
        vertices: 9415,
        triangles: 11_856
    },
    {
        modelId: 'people/scarlet-knight-armour',
        title: 'Scarlet Knight Armour',
        entityId: 'people.scarlet-knight-armour',
        controllable: false,
        vertices: 4118,
        triangles: 5160
    },
    {
        modelId: 'people/scarlet-knight-body',
        title: 'Scarlet Knight Body',
        entityId: 'people.scarlet-knight-body',
        controllable: false,
        vertices: 2440,
        triangles: 2640
    },
    {
        modelId: 'people/scarlet-knight-head',
        title: 'Scarlet Knight Head',
        entityId: 'people.scarlet-knight-head',
        controllable: false,
        vertices: 2857,
        triangles: 4056
    },
    // Provisional external GLB fixtures (`assets/catalog/**` manifests). The
    // dashboard group label is TECHNICAL FIXTURES, which sorts after PEOPLE and
    // before VEHICLES, so startup still picks architecture/relay-spire. Both are
    // authored `controllable:false`; selection/inspection remain available.
    {
        modelId: 'catalog/boombox',
        title: 'PBR BoomBox (technical rendering fixture)',
        entityId: 'fixture.boombox',
        controllable: false,
        vertices: 0,
        triangles: 0,
        assetUri: 'assets/fixtures/BoomBox.glb'
    },
    {
        modelId: 'catalog/rigged-figure',
        title: 'Rigged Figure (technical rendering fixture)',
        entityId: 'fixture.rigged-figure',
        controllable: false,
        vertices: 0,
        triangles: 0,
        assetUri: 'assets/fixtures/RiggedFigure.glb',
        animated: true
    },
    {
        modelId: 'vehicles/sun-skiff',
        title: 'Sun Skiff',
        entityId: 'vehicle.sun-skiff',
        controllable: true,
        vertices: 949,
        triangles: 1148
    }
];
const EXPECTED_TOTAL_VERTICES = 35_355;
const EXPECTED_TOTAL_TRIANGLES = 52_304;
const EXPECTED_DEFAULT_VERTICES = 1537;
const EXPECTED_DEFAULT_TRIANGLES = 1888;
const EXPECTED_FOUR_MODEL_VERTICES = 7357;
const EXPECTED_FOUR_MODEL_TRIANGLES = 11_708;
const EXPECTED_MODULAR_VERTICES = 18_830;
const EXPECTED_MODULAR_TRIANGLES = 23_712;
const EXPECTED_CATALOG_COUNT = '15 sources · 1 / 15 loaded';
const EXPECTED_MODELS_COUNT = '1 / 15';
const EXPECTED_TWO_CATALOG_COUNT = '15 sources · 2 / 15 loaded';
const EXPECTED_TWO_MODELS_COUNT = '2 / 15';
const EXPECTED_ALL_CATALOG_COUNT = '15 sources · 15 / 15 loaded';
const EXPECTED_ALL_MODELS_COUNT = '15 / 15';
const EXPECTED_EMPTY_CATALOG_COUNT = '15 sources · 0 / 15 loaded';
const EXPECTED_EMPTY_MODELS_COUNT = '0 / 15';
// Fourteen roots stay loaded after one source is removed (Sun Skiff unload and
// the unload-while-playing cutscene phase). Eight roots is the procedural-only
// state used for the static pixel-diff baseline after all six external GLB
// sources are removed.
const EXPECTED_TEN_CATALOG_COUNT = '15 sources · 14 / 15 loaded';
const EXPECTED_TEN_MODELS_COUNT = '14 / 15';
const EXPECTED_EIGHT_CATALOG_COUNT = '15 sources · 8 / 15 loaded';
const EXPECTED_EIGHT_MODELS_COUNT = '8 / 15';
// Exact disabled/title contract for an authored inspect-only root. The source
// catalog and snapshot already carry the flag; the dashboard must not offer an
// enabled possession action that Rust would reject.
const INSPECT_ONLY_CONTROL_TITLE = 'Inspect-only · this entity is authored controllable:false';
// The first sorted source is the only one startup may load.
const DEFAULT_LOADED_MODEL = EXPECTED_CATALOG[0];
const LEGACY_FOUR_MODEL_IDS: ReadonlySet<string> = new Set([
    'architecture/relay-spire',
    'landscapes/crystal-grove',
    'landscapes/tideglass-isle',
    'vehicles/sun-skiff'
]);

function expectedModelById(modelId: string): (typeof EXPECTED_CATALOG)[number] {
    const entry = EXPECTED_CATALOG.find((candidate) => candidate.modelId === modelId);
    assert(entry !== undefined, `Missing expected catalog entry ${modelId}`);
    return entry;
}

const TIDEBREAK_MODEL = expectedModelById('landscapes/tidebreak-cove');
const TIDEGLASS_MODEL = expectedModelById('landscapes/tideglass-isle');
// Sun Skiff remains the controlled-movement fixture; the modular character adds
// inspect-only components and must not displace this regression flow.
const SUN_SKIFF_MODEL = expectedModelById('vehicles/sun-skiff');
// The authored clip id is the real wasm play_cutscene handle, never the source
// folder path (landscapes/tidebreak-cove) or the engine entity id.
const TIDEBREAK_CUTSCENE_ID = 'tidebreak-arrival';
const TIDEBREAK_CUTSCENE_NAME = 'Tidebreak Arrival';
const TIDEBREAK_CUTSCENE_DURATION = 22;
// Scenic time for the final beach screenshot: inside the authored 10.5s camera
// key segment, so the paused viewport is a deliberate cinematic frame.
const TIDEBREAK_SCENIC_TIME = 10.5;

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

interface CatalogCard {
    modelId: string;
    title: string;
    state: string | null;
    metrics: string | null;
    checked: boolean;
    /** External-asset readiness badge (`pending|ready|failed`), null for procedural. */
    assetStatus: string | null;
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
    // Bound the workstation smoke so a wedged browser cannot hang a session;
    // CI passes no flag and gets the 120 s default.
    return { timeoutMs: Math.min(timeoutMs, 300_000) };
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

function assertBuildArtifacts(): void {
    const required = [
        join(distDir, 'index.html'),
        join(distDir, 'pkg', 'cinematic_engine.js'),
        join(distDir, 'pkg', 'cinematic_engine_bg.wasm'),
        // External fixtures are served from Vite's public tree; a missing copy must
        // fail before Chromium reports an opaque HTTP 404/failed asset instead.
        join(distDir, 'assets', 'fixtures', 'BoomBox.glb'),
        join(distDir, 'assets', 'fixtures', 'RiggedFigure.glb'),
        // Final cinematic knight set: all four files must be in the built public tree.
        join(distDir, 'assets', 'people', 'scarlet-knight.glb'),
        join(distDir, 'assets', 'people', 'scarlet-knight-head.glb'),
        join(distDir, 'assets', 'people', 'scarlet-knight-body.glb'),
        join(distDir, 'assets', 'people', 'scarlet-knight-armour.glb')
    ];
    const missing = required.filter((path) => !existsSync(path));
    assert(
        missing.length === 0,
        `Built dashboard is incomplete; run \`yarn build\` first. Missing: ${missing.join(', ')}`
    );
    const assets = existsSync(join(distDir, 'assets')) ? readdirSync(join(distDir, 'assets')) : [];
    assert(assets.length > 0, 'dist/assets is empty; run `yarn build`');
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
                    // Literal because Playwright serializes this function into the
                    // page; module constants are not in scope there.
                    normalizedModels === '1 / 15'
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
            return {
                modelId: item.dataset.modelId ?? '',
                title: item.querySelector('.catalog-item-title')?.textContent?.trim() ?? '',
                state: (item.querySelector('.model-state') as HTMLElement | null)?.dataset.state ?? null,
                metrics: item.querySelector('.catalog-metrics')?.textContent?.trim() ?? null,
                checked: checkbox?.checked ?? false,
                assetStatus:
                    (item.querySelector('[data-role="catalog-asset-status"]') as HTMLElement | null)
                        ?.dataset.status ?? null
            };
        })
    );
}

/**
 * Wait until an external row's additive asset badge reaches an expected status.
 * `terminal` accepts ready/failed so the caller can assert which terminal state
 * the real renderer reported; there is deliberately no indefinite pending wait.
 */
async function waitForAssetStatus(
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
                    '[data-role="catalog-asset-status"]'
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
            const badge = item?.querySelector<HTMLElement>('[data-role="catalog-asset-status"]');
            return {
                status: badge?.dataset.status ?? null,
                text: badge?.textContent ?? null,
                row: item?.textContent?.trim().replace(/\s+/g, ' ') ?? null
            };
        }, modelId);
        throw new Error(
            `Asset ${modelId} did not reach status ${expected} (actual: ${JSON.stringify(actual)})`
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

function parseVertexCount(metrics: string | null): number {
    const match = /([\d,]+)\s+verts/.exec(metrics ?? '');
    if (!match?.[1]) return 0;
    return Number(match[1].replaceAll(',', ''));
}

function parseTriangleCount(metrics: string | null): number {
    const match = /([\d,]+)\s+tris/.exec(metrics ?? '');
    if (!match?.[1]) return 0;
    return Number(match[1].replaceAll(',', ''));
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
 * Decode two PNG screenshots inside Chromium and count changed RGB pixels. This
 * is pure pixel inspection of what the compositor actually presented: no app
 * hook, no production debug export, and no reliance on WebGL buffer preservation.
 * A static scene should diff to zero; a paused cutscene over the animated ocean
 * must not. Channel threshold 6 ignores sub-visible PNG/AA jitter while remaining
 * far below the wave lighting change.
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

async function selectModel(
    page: Page,
    modelId: string,
    title: string,
    entityId: string,
    timeoutMs: number,
    controllable = true
): Promise<void> {
    // Inspection is a separate control from the load checkbox; clicking the card
    // body no longer selects (loading must never imply selection).
    await page.locator(`[data-action="inspect-model"][data-model-id="${modelId}"]`).click();
    await waitForText(page, '[data-role="selection-title"]', title, timeoutMs);
    await waitForDetail(page, 'Engine selected', entityId, timeoutMs);
    const takeControl = page.locator('[data-action="take-control"]');
    const disabled = await takeControl.isDisabled();
    assert(
        disabled === !controllable,
        `Take control disabled=${disabled} for ${modelId}, expected disabled=${!controllable}`
    );
    if (controllable) {
        const controlTitle = await takeControl.getAttribute('title');
        assert(
            controlTitle?.includes(`Take control of engine entity ${entityId}`) === true,
            `Controllable ${modelId} lost its explicit take-control title: ${controlTitle}`
        );
    } else {
        const controlTitle = await takeControl.getAttribute('title');
        assert(
            controlTitle === INSPECT_ONLY_CONTROL_TITLE,
            `Inspect-only ${modelId} title ${controlTitle} != ${INSPECT_ONLY_CONTROL_TITLE}`
        );
    }
}

async function exerciseModelControl(
    page: Page,
    modelId: string,
    title: string,
    entityId: string,
    timeoutMs: number
): Promise<void> {
    await selectModel(page, modelId, title, entityId, timeoutMs);
    await page.locator('[data-action="take-control"]').click();
    await waitForDetail(page, 'Engine controlled', entityId, timeoutMs);
    await waitForText(page, '[data-role="stage-control"]', 'DIRECT', timeoutMs);
    await waitForText(page, '[data-role="stage-mode"]', 'CHASE', timeoutMs);
    const badges = await page.$$eval('[data-role="state-badges"] .state-badge', (nodes) =>
        nodes.map((node) => node.textContent?.trim() ?? '')
    );
    assert(
        JSON.stringify(badges) === JSON.stringify(['LIVE', 'CHASE', 'DIRECT']),
        `Scene badges do not report live/control state: ${JSON.stringify(badges)}`
    );
}

/**
 * The snapshot-owned timeline in seconds. The visible `cutscene-time` text is
 * floored to whole seconds, so the seek input's valueAsNumber is the precise UI
 * clock exposed by the dashboard (still snapshot data; the UI never advances it).
 */
async function readCutsceneSeconds(page: Page): Promise<number> {
    return page.evaluate(() => {
        const input = document.querySelector<HTMLInputElement>('[data-role="cutscene-seek"]');
        return input?.valueAsNumber ?? Number.NaN;
    });
}

/**
 * Atomically read the selection transport's precise clock and mm:ss text. Scoping
 * to `[data-role="cutscene-transport"]` removes any ambiguity if the independent
 * active-foreign strip briefly shares the document; the two values come from one
 * snapshot render, so their agreement is itself an assertion.
 */
async function readCutsceneUiClock(page: Page): Promise<{ seconds: number; text: string }> {
    return page.evaluate(() => {
        const root = document.querySelector<HTMLElement>('[data-role="cutscene-transport"]');
        const input = root?.querySelector<HTMLInputElement>('[data-role="cutscene-seek"]');
        const text = root?.querySelector('[data-role="cutscene-time"]')?.textContent ?? '';
        return { seconds: input?.valueAsNumber ?? Number.NaN, text };
    });
}

async function waitForCutsceneSeconds(
    page: Page,
    minimum: number,
    maximum: number,
    timeoutMs: number
): Promise<number> {
    try {
        await page.waitForFunction(
            ({ low, high }) => {
                const input = document.querySelector<HTMLInputElement>('[data-role="cutscene-seek"]');
                const value = input?.valueAsNumber ?? Number.NaN;
                return Number.isFinite(value) && value >= low && value <= high;
            },
            { low: minimum, high: maximum },
            { timeout: timeoutMs, polling: 100 }
        );
        return readCutsceneSeconds(page);
    } catch {
        throw new Error(
            `Cutscene time never reached [${minimum}, ${maximum}] (actual: ${await readCutsceneSeconds(page)})`
        );
    }
}

async function waitForSnapshotCutscene(
    page: Page,
    pattern: RegExp,
    timeoutMs: number
): Promise<string> {
    try {
        await page.waitForFunction(
            (source) => {
                const rows = [...document.querySelectorAll('[data-role="scene-details"] .detail-row')];
                const row = rows.find((entry) => entry.querySelector('dt')?.textContent === 'Snapshot cutscene');
                const text = row?.querySelector('dd')?.textContent ?? '';
                return new RegExp(source).test(text);
            },
            pattern.source,
            { timeout: timeoutMs, polling: 100 }
        );
    } catch {
        const actual = await readDetail(page, 'Snapshot cutscene');
        throw new Error(`Snapshot cutscene never matched ${pattern} (actual: ${actual ?? '<missing>'})`);
    }
    const actual = await readDetail(page, 'Snapshot cutscene');
    assert(actual !== null && pattern.test(actual), `Snapshot cutscene changed after wait: ${actual ?? '<missing>'}`);
    return actual;
}

/**
 * Move the real range input and fire the same `input` event a pointer/keyboard
 * seek emits. No wasm method is called directly, so the browser acceptance also
 * covers the dashboard's seek wiring. The UI's dedupe ignores the second change
 * event for the same value.
 */
async function seekCutscene(page: Page, seconds: number): Promise<void> {
    await page.locator('[data-role="cutscene-seek"]').evaluate((node, value) => {
        const input = node as HTMLInputElement;
        input.value = String(value);
        input.dispatchEvent(new Event('input', { bubbles: true }));
        input.dispatchEvent(new Event('change', { bubbles: true }));
    }, seconds);
}

async function readCutsceneBadges(page: Page): Promise<string[]> {
    return page.$$eval('[data-role="state-badges"] .state-badge', (nodes) =>
        nodes.map((node) => node.textContent?.trim() ?? '')
    );
}

/** Assert per-model live card counts exactly, not just the aggregate total. */
function assertCardMetrics(cards: readonly CatalogCard[], modelId: string, vertices: number, triangles: number): void {
    const card = cards.find((entry) => entry.modelId === modelId);
    assert(card !== undefined, `Missing catalog card for ${modelId}: ${JSON.stringify(cards)}`);
    assert(
        parseVertexCount(card.metrics) === vertices,
        `${modelId} vertices ${parseVertexCount(card.metrics)} != ${vertices} (${card.metrics})`
    );
    assert(
        parseTriangleCount(card.metrics) === triangles,
        `${modelId} triangles ${parseTriangleCount(card.metrics)} != ${triangles} (${card.metrics})`
    );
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
            // hard failure at the end, including a missing model/wasm bundle.
            if (new URL(url).origin !== new URL(baseUrl).origin) externalRequests.push(url);
            if (status >= 400) failedResponses.push(`${status} ${url}`);
            if (url.includes('/pkg/cinematic_engine')) {
                wasmResponses.push({
                    url,
                    status,
                    contentType: response.headers()['content-type'] ?? ''
                });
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

        await waitForText(page, '[data-role="catalog-count"]', EXPECTED_CATALOG_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="header-models"]', EXPECTED_MODELS_COUNT, options.timeoutMs);
        assert(
            (await readText(page, '[data-role="header-metric-caption"]'))?.trim() === 'triangles',
            'Header still shows source estimates instead of live engine triangle counts'
        );

        // Startup proof: exactly the first sorted source is loaded; the other ten
        // remain visible as unloaded sources with honest source estimates
        // (procedural) or no fabricated metrics (external GLB fixtures). The
        // default totals must stay exactly the legacy Relay Spire counts.
        const startupCards = await readCatalogCards(page);
        const shape = startupCards.map(({ modelId, title }) => ({ modelId, title }));
        assert(
            JSON.stringify(shape) === JSON.stringify(EXPECTED_CATALOG.map(({ modelId, title }) => ({ modelId, title }))),
            `Catalog mismatch: ${JSON.stringify(shape)}`
        );
        assert(
            startupCards.length === EXPECTED_CATALOG.length,
            `Expected ${EXPECTED_CATALOG.length} source rows, got ${startupCards.length}`
        );
        const loadedAtStartup = startupCards.filter((card) => card.state === 'loaded');
        assert(
            loadedAtStartup.length === 1 && loadedAtStartup[0]?.modelId === DEFAULT_LOADED_MODEL.modelId,
            `Startup must load exactly ${DEFAULT_LOADED_MODEL.modelId}: ${JSON.stringify(startupCards)}`
        );
        assert(loadedAtStartup[0]?.checked === true, 'Default loaded source checkbox is not checked');
        assertCardMetrics(
            startupCards,
            DEFAULT_LOADED_MODEL.modelId,
            EXPECTED_DEFAULT_VERTICES,
            EXPECTED_DEFAULT_TRIANGLES
        );
        for (const card of startupCards.slice(1)) {
            assert(
                card.state === 'unloaded' && card.checked === false,
                `Offscreen source was eagerly loaded or hidden: ${JSON.stringify(card)}`
            );
            const entry = expectedModelById(card.modelId);
            if (entry.assetUri) {
                // External GLB rows must not invent source metrics or a pre-load
                // readiness badge; the manifest's URI/provenance is inspectable
                // locally, but renderer status only exists after load.
                assert(
                    card.metrics === null,
                    `External fixture displayed fabricated metrics before load: ${JSON.stringify(card)}`
                );
                assert(
                    card.assetStatus === null,
                    `Unloaded external fixture showed a live asset status: ${JSON.stringify(card)}`
                );
            } else {
                assert(
                    card.metrics?.includes('source est.') === true,
                    `Unloaded source lacks an explicit source-estimate metric: ${JSON.stringify(card)}`
                );
            }
        }
        const startupTriangleText = (await readText(page, '[data-role="header-triangles"]')) ?? '';
        const startupTriangles = Number(startupTriangleText.replaceAll(',', ''));
        assert(
            startupTriangles === EXPECTED_DEFAULT_TRIANGLES,
            `Header triangles ${startupTriangleText} != default ${EXPECTED_DEFAULT_TRIANGLES}`
        );
        assert(
            (await page.locator('.catalog-item[data-model-id] [data-role="catalog-film-badge"]').count()) === 1,
            'Exactly Tidebreak Cove must carry the sidebar FILM badge at startup'
        );
        console.log(
            `[smoke] startup default ${DEFAULT_LOADED_MODEL.entityId}: ${EXPECTED_DEFAULT_VERTICES} vertices, ` +
                `${startupTriangles} triangles, ${startupCards.length - loadedAtStartup.length} unloaded sources`
        );

        // ---------- Non-default film source: inspect, exact delta, unload ----------
        // Tidebreak is not the startup default. Inspecting the unloaded source must
        // work locally (raw JSON/source metrics/cutscene metadata) while all engine
        // actions whose target is not loaded stay disabled.
        await page
            .locator(`[data-action="inspect-model"][data-model-id="${TIDEBREAK_MODEL.modelId}"]`)
            .click();
        await waitForText(page, '[data-role="selection-title"]', TIDEBREAK_MODEL.title, options.timeoutMs);
        await waitForDetail(page, 'Source path', 'landscapes/tidebreak-cove.json', options.timeoutMs);
        await waitForDetail(page, 'Cutscene', TIDEBREAK_CUTSCENE_NAME, options.timeoutMs);
        await waitForDetail(page, 'Cutscene ID', TIDEBREAK_CUTSCENE_ID, options.timeoutMs);
        await waitForDetail(page, 'Cutscene duration', '00:22 · one-shot', options.timeoutMs);
        await waitForDetail(page, 'Cutscene keys', '5 camera · 0 tracks', options.timeoutMs);
        assert(
            await page.locator('[data-action="take-control"]').isDisabled(),
            'Take control enabled for an inspected but unloaded Tidebreak source'
        );
        assert(
            await page.locator('[data-action="cutscene-play"]').isDisabled(),
            'Play enabled for an unloaded Tidebreak source'
        );
        assert(
            (await readText(page, '[data-role="cutscene-title"]')) === TIDEBREAK_CUTSCENE_NAME,
            'Selected film transport does not expose the authored cutscene title before load'
        );
        assert(
            await page.locator('[data-role="cutscene-loop"]').isHidden(),
            'Non-loop Tidebreak transport showed the LOOP tag'
        );

        // Checkbox load of the non-default source. The live card metrics are the
        // exact generated counts and the header must move by exactly that delta.
        await toggleModel(page, TIDEBREAK_MODEL.modelId, true, options.timeoutMs);
        await waitForText(page, '[data-role="header-models"]', EXPECTED_TWO_MODELS_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="catalog-count"]', EXPECTED_TWO_CATALOG_COUNT, options.timeoutMs);
        const tidebreakLoadedCards = await readCatalogCards(page);
        assertCardMetrics(
            tidebreakLoadedCards,
            TIDEBREAK_MODEL.modelId,
            TIDEBREAK_MODEL.vertices,
            TIDEBREAK_MODEL.triangles
        );
        assertCardMetrics(
            tidebreakLoadedCards,
            DEFAULT_LOADED_MODEL.modelId,
            EXPECTED_DEFAULT_VERTICES,
            EXPECTED_DEFAULT_TRIANGLES
        );
        const tidebreakLoadedVertices = tidebreakLoadedCards.reduce(
            (total, card) => total + parseVertexCount(card.metrics),
            0
        );
        assert(
            tidebreakLoadedVertices === EXPECTED_DEFAULT_VERTICES + TIDEBREAK_MODEL.vertices,
            `Relay + Tidebreak vertices ${tidebreakLoadedVertices} != ${EXPECTED_DEFAULT_VERTICES + TIDEBREAK_MODEL.vertices}`
        );
        const tidebreakTriangleText = (await readText(page, '[data-role="header-triangles"]')) ?? '';
        const tidebreakTriangles = Number(tidebreakTriangleText.replaceAll(',', ''));
        assert(
            tidebreakTriangles === EXPECTED_DEFAULT_TRIANGLES + TIDEBREAK_MODEL.triangles,
            `Relay + Tidebreak triangles ${tidebreakTriangles} != ${EXPECTED_DEFAULT_TRIANGLES + TIDEBREAK_MODEL.triangles}`
        );
        assert(
            await page
                .locator(
                    `.catalog-item[data-model-id="${TIDEBREAK_MODEL.modelId}"] [data-role="catalog-film-badge"]`
                )
                .isVisible(),
            'Tidebreak card did not expose its FILM badge after load'
        );
        assert(
            (await page.locator(`[data-action="cutscene-play"]`).isEnabled()) === true,
            'Play stayed disabled for the loaded Tidebreak film'
        );
        console.log(
            `[smoke] Tidebreak loaded: +${TIDEBREAK_MODEL.vertices} verts / ` +
                `+${TIDEBREAK_MODEL.triangles} tris (header ${tidebreakLoadedVertices} verts, ` +
                `${tidebreakTriangles} tris)`
        );

        // Remove the non-default source again. Every other row must stay exactly
        // as it was (only Relay loaded) and the aggregate metrics must fall back.
        await toggleModel(page, TIDEBREAK_MODEL.modelId, false, options.timeoutMs);
        await waitForText(page, '[data-role="header-models"]', EXPECTED_MODELS_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="catalog-count"]', EXPECTED_CATALOG_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="header-triangles"]', '1,888', options.timeoutMs);
        const afterTidebreakUnload = await readCatalogCards(page);
        assert(
            afterTidebreakUnload.filter((card) => card.state === 'loaded').map((card) => card.modelId).join(',') ===
                DEFAULT_LOADED_MODEL.modelId,
            `Tidebreak unload disturbed other source rows: ${JSON.stringify(afterTidebreakUnload)}`
        );
        assertCardMetrics(
            afterTidebreakUnload,
            DEFAULT_LOADED_MODEL.modelId,
            EXPECTED_DEFAULT_VERTICES,
            EXPECTED_DEFAULT_TRIANGLES
        );
        console.log('[smoke] Tidebreak unloaded: only Relay Spire remains checked/loaded');

        // Toggle the default OFF: the scene may legitimately be empty, but the
        // engine/canvas stay live (not degraded) and all source rows remain.
        await toggleModel(page, DEFAULT_LOADED_MODEL.modelId, false, options.timeoutMs);
        await waitForText(page, '[data-role="header-models"]', EXPECTED_EMPTY_MODELS_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="catalog-count"]', EXPECTED_EMPTY_CATALOG_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="header-triangles"]', '0', options.timeoutMs);
        const emptyCards = await readCatalogCards(page);
        assert(
            emptyCards.length === EXPECTED_CATALOG.length &&
                emptyCards.every((card) => card.state === 'unloaded' && card.checked === false),
            `Clear-all did not leave every source visible/unloaded: ${JSON.stringify(emptyCards)}`
        );
        assert(
            (await page.locator('.cinematic-app').getAttribute('data-engine')) === 'live',
            'Engine left live mode when the last model was unloaded'
        );
        assert(
            (await page.locator('[data-role="runtime-status"]').getAttribute('data-status')) === 'ready',
            'Engine degraded after clear-all instead of keeping an empty ready scene'
        );
        assert(
            await page.locator('[data-role="engine-fallback"]').isHidden(),
            'Static fallback appeared after clear-all'
        );
        const emptyCanvas = await page.evaluate(() => {
            const canvas = document.querySelector<HTMLCanvasElement>('#cinematic-canvas');
            const bounds = canvas?.getBoundingClientRect();
            return { width: bounds?.width ?? 0, height: bounds?.height ?? 0, contextLost: canvas?.getContext('webgl2')?.isContextLost() ?? true };
        });
        assert(
            emptyCanvas.width > 0 && emptyCanvas.height > 0 && !emptyCanvas.contextLost,
            `Canvas stopped being live after clear-all: ${JSON.stringify(emptyCanvas)}`
        );
        assert(
            await page.locator('[data-action="take-control"]').isDisabled(),
            'Take control enabled without a selection after clear-all'
        );
        assert(
            (await readText(page, '[data-role="selection-title"]'))?.trim() === 'No asset selected',
            'Clear-all left a stale selection'
        );
        console.log('[smoke] clear-all: 0 / 15 loaded, canvas and engine still live');

        // Re-load ALL fifteen sources through the sidebar toggles. This proves the
        // controls load any source (not just the startup default) and that the app
        // never lost the sources when the scene was empty. External rows must reach
        // a terminal renderer status; no fabricated metrics are expected.
        for (const entry of EXPECTED_CATALOG) {
            await toggleModel(page, entry.modelId, true, options.timeoutMs);
            if (entry.assetUri) {
                await waitForAssetStatus(page, entry.modelId, 'terminal', options.timeoutMs);
            }
        }
        await waitForText(page, '[data-role="header-models"]', EXPECTED_ALL_MODELS_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="catalog-count"]', EXPECTED_ALL_CATALOG_COUNT, options.timeoutMs);
        const allCards = await readCatalogCards(page);
        assert(
            allCards.every((card) => card.state === 'loaded' && card.checked === true),
            `Not every source loaded from its checkbox: ${JSON.stringify(allCards)}`
        );
        // All external GLB rows are registered synchronously, but the renderer
        // still has to fetch/decode/spawn their GLBs. Await ready per row (not just
        // "not pending") and pin the zero-metrics/no-fabrication semantics on the
        // refreshed cards (the snapshot poll repaints them after readiness).
        for (const entry of EXPECTED_CATALOG) {
            if (!entry.assetUri) continue;
            await waitForAssetStatus(page, entry.modelId, 'ready', options.timeoutMs);
        }
        const readyCards = await readCatalogCards(page);
        for (const entry of EXPECTED_CATALOG) {
            if (!entry.assetUri) continue;
            const card = readyCards.find((candidate) => candidate.modelId === entry.modelId);
            assert(card !== undefined, `Missing catalog card for ${entry.modelId}: ${JSON.stringify(readyCards)}`);
            assert(
                card.assetStatus === 'ready',
                `External fixture is not ready after awaiting its badge: ${JSON.stringify(card)}`
            );
            assert(
                card.metrics === null,
                `External fixture fabricated measured metrics: ${JSON.stringify(card)}`
            );
        }
        const allVertexTotal = allCards.reduce((total, card) => total + parseVertexCount(card.metrics), 0);
        assert(
            allVertexTotal === EXPECTED_TOTAL_VERTICES,
            `Rendered vertex total ${allVertexTotal} != expected ${EXPECTED_TOTAL_VERTICES} (${JSON.stringify(allCards)})`
        );
        const allCardTriangles = allCards.reduce(
            (total, card) => total + parseTriangleCount(card.metrics),
            0
        );
        assert(
            allCardTriangles === EXPECTED_TOTAL_TRIANGLES,
            `Rendered triangle total ${allCardTriangles} != expected ${EXPECTED_TOTAL_TRIANGLES} (${JSON.stringify(allCards)})`
        );
        // Per-source counts, not just the aggregate: catches a correct total built
        // from compensating per-model generator regressions.
        for (const entry of EXPECTED_CATALOG) {
            assertCardMetrics(allCards, entry.modelId, entry.vertices, entry.triangles);
        }
        const allTriangleText = (await readText(page, '[data-role="header-triangles"]')) ?? '';
        const allTriangles = Number(allTriangleText.replaceAll(',', ''));
        assert(
            allTriangles === EXPECTED_TOTAL_TRIANGLES,
            `Header triangles ${allTriangles} != expected ${EXPECTED_TOTAL_TRIANGLES} with all sources loaded`
        );
        console.log(
            `[smoke] toggled all: ${allCards.length} sources, ${allVertexTotal} vertices, ${allTriangles} triangles`
        );
        // Explicit legacy-scene invariant: the original four scene totals did not
        // move when Tidebreak Cove or the modular character group was added.
        const legacyFour = EXPECTED_CATALOG.filter((entry) => LEGACY_FOUR_MODEL_IDS.has(entry.modelId));
        assert(
            legacyFour.reduce((total, entry) => total + entry.vertices, 0) === EXPECTED_FOUR_MODEL_VERTICES &&
                legacyFour.reduce((total, entry) => total + entry.triangles, 0) === EXPECTED_FOUR_MODEL_TRIANGLES,
            'Legacy four-model totals changed while adding Tidebreak Cove / modular character'
        );
        // The modular group is one character emitted as combined + three component
        // documents; pin its contribution separately from the scene totals.
        const modularFour = EXPECTED_CATALOG.filter((entry) => entry.modelId.startsWith('people/'));
        assert(
            modularFour.length === 4 &&
                modularFour.reduce((total, entry) => total + entry.vertices, 0) === EXPECTED_MODULAR_VERTICES &&
                modularFour.reduce((total, entry) => total + entry.triangles, 0) === EXPECTED_MODULAR_TRIANGLES,
            'Modular character source totals changed'
        );

        // Every loaded source must be individually inspectable through the live
        // snapshot. The three legacy character components are authored controllable=false;
        // selectModel asserts their Take control action is disabled with the
        // inspect-only title, while every controllable root keeps the enabled action.
        // This loop leaves Sun Skiff as the browser control/movement fixture.
        for (const entry of EXPECTED_CATALOG) {
            await selectModel(
                page,
                entry.modelId,
                entry.title,
                entry.entityId,
                options.timeoutMs,
                entry.controllable
            );
            if (entry.assetUri) {
                // External inspection must expose the served URI, terminal status and
                // provenance from the manifest while never claiming measured metrics.
                await waitForDetail(page, 'Asset source', entry.assetUri, options.timeoutMs);
                await waitForDetail(page, 'Asset status', 'ready', options.timeoutMs);
                const externalMetrics = await readDetail(page, 'Entity metrics');
                assert(
                    externalMetrics === '—',
                    `External fixture invented entity metrics: ${externalMetrics}`
                );
                const license = await readDetail(page, 'License');
                assert(
                    license !== null && license.length > 0,
                    `External fixture is missing license provenance: ${entry.modelId}`
                );
            }
        }
        console.log(
            `[smoke] inspected all loaded sources (control disabled for people components and GLB fixtures): ` +
                `${EXPECTED_CATALOG.map((entry) => entry.entityId).join(', ')}`
        );

        // Possess the combined cinematic GLB knight once. This proves the external
        // actor is controllable and moves as a single root (the four files were
        // exported from one rig; components are inspect-only and were never loaded
        // into this controlled state). It does not disturb Sun Skiff, which runs
        // the dedicated control/movement regression next.
        const cinematicKnight = expectedModelById('catalog/scarlet-knight');
        await exerciseModelControl(
            page,
            cinematicKnight.modelId,
            cinematicKnight.title,
            cinematicKnight.entityId,
            options.timeoutMs
        );
        const knightBeforeText = await readDetail(page, 'Entity position');
        const knightBefore = parseVector(knightBeforeText);
        assert(knightBefore !== null, `Knight position is not numeric before movement: ${knightBeforeText}`);
        await page.keyboard.down('w');
        await page.waitForTimeout(800);
        await page.keyboard.up('w');
        await page.waitForTimeout(400);
        const knightAfterText = await readDetail(page, 'Entity position');
        const knightAfter = parseVector(knightAfterText);
        assert(knightAfter !== null, `Knight position is not numeric after movement: ${knightAfterText}`);
        const knightMoved = Math.hypot(
            knightAfter.x - knightBefore.x,
            knightAfter.y - knightBefore.y,
            knightAfter.z - knightBefore.z
        );
        assert(knightMoved > 0.2, `Combined cinematic knight did not move (${knightBeforeText} -> ${knightAfterText})`);
        await page.locator('[data-action="release"]').click();
        await waitForText(page, '[data-role="stage-control"]', 'OBSERVE', options.timeoutMs);
        await waitForDetail(page, 'Engine controlled', '—', options.timeoutMs);
        console.log(
            `[smoke] combined cinematic knight moved as one root ${knightBeforeText} -> ` +
                `${knightAfterText} (delta ${knightMoved.toFixed(2)})`
        );

        // Unload + reload one source: a duplicate load would throw inside the
        // dashboard (visible as an error card/page error), so totals must return.
        const reloadedEntry = TIDEGLASS_MODEL;
        await toggleModel(page, reloadedEntry.modelId, false, options.timeoutMs);
        await waitForText(page, '[data-role="header-models"]', EXPECTED_TEN_MODELS_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="catalog-count"]', EXPECTED_TEN_CATALOG_COUNT, options.timeoutMs);
        await toggleModel(page, reloadedEntry.modelId, true, options.timeoutMs);
        await waitForText(page, '[data-role="header-models"]', EXPECTED_ALL_MODELS_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="catalog-count"]', EXPECTED_ALL_CATALOG_COUNT, options.timeoutMs);
        const afterReload = await readCatalogCards(page);
        assert(
            afterReload.reduce((total, card) => total + parseVertexCount(card.metrics), 0) ===
                EXPECTED_TOTAL_VERTICES,
            `Reload of ${reloadedEntry.modelId} changed the all-model vertex total: ${JSON.stringify(afterReload)}`
        );
        console.log(`[smoke] unload/reload ${reloadedEntry.entityId} kept ${EXPECTED_TOTAL_VERTICES} vertices`);

        await measureCanvasRenderer(page);

        // Controlled-model exercise: Sun Skiff moves through the real wasm
        // set_movement export and all camera modes. (The character's combined root
        // is also controllable, but components are inspect-only by design.)
        const controlledModel = SUN_SKIFF_MODEL;
        await exerciseModelControl(
            page,
            controlledModel.modelId,
            controlledModel.title,
            controlledModel.entityId,
            options.timeoutMs
        );

        // Normal user flow: Take Control leaves the button focused; the dashboard
        // feeds WASD through the real wasm set_movement export, so movement must
        // work WITHOUT first clicking/focusing the canvas. This is the regression
        // guard for "keyboard feed unavailable" in the live runtime.
        const activeTag = await page.evaluate(() => document.activeElement?.tagName ?? '');
        assert(
            activeTag !== 'CANVAS',
            `Take Control path unexpectedly depended on canvas focus (activeElement=${activeTag})`
        );
        const controlHintText = (await readText(page, '[data-role="control-hint"]')) ?? '';
        assert(
            !controlHintText.includes('keyboard feed unavailable'),
            `Live control displays an unavailable keyboard feed: ${controlHintText}`
        );
        assert(
            controlHintText === 'W/S move · A/D strafe · V views · Esc release',
            `Unexpected live control hint: ${controlHintText}`
        );
        const beforePositionText = await readDetail(page, 'Entity position');
        const beforePosition = parseVector(beforePositionText);
        assert(beforePosition !== null, `Entity position is not a numeric vector before movement: ${beforePositionText}`);
        await page.keyboard.down('w');
        await page.waitForTimeout(1_200);
        await page.keyboard.up('w');
        await page.waitForTimeout(500);
        const afterPositionText = await readDetail(page, 'Entity position');
        const afterPosition = parseVector(afterPositionText);
        assert(afterPosition !== null, `Entity position is not a numeric vector after movement: ${afterPositionText}`);
        const moved = Math.hypot(
            afterPosition.x - beforePosition.x,
            afterPosition.y - beforePosition.y,
            afterPosition.z - beforePosition.z
        );
        assert(moved > 0.25, `W movement did not change the entity position (${beforePositionText} -> ${afterPositionText})`);
        console.log(`[smoke] W movement without canvas focus ${beforePositionText} -> ${afterPositionText} (delta ${moved.toFixed(2)})`);

        // Existing native path remains exercised separately: clicking the canvas
        // gives winit focus and W then moves through Bevy's own keyboard input too.
        await page.locator('#cinematic-canvas').click({ position: { x: 200, y: 200 } });
        assert(
            await page.evaluate(() => document.activeElement?.id === 'cinematic-canvas'),
            'Canvas click did not focus the native viewport'
        );
        const nativeBeforeText = await readDetail(page, 'Entity position');
        const nativeBefore = parseVector(nativeBeforeText);
        assert(nativeBefore !== null, `Entity position is not numeric before native-focus movement: ${nativeBeforeText}`);
        await page.keyboard.down('w');
        await page.waitForTimeout(800);
        await page.keyboard.up('w');
        await page.waitForTimeout(500);
        const nativeAfterText = await readDetail(page, 'Entity position');
        const nativeAfter = parseVector(nativeAfterText);
        assert(nativeAfter !== null, `Entity position is not numeric after native-focus movement: ${nativeAfterText}`);
        const nativeMoved = Math.hypot(
            nativeAfter.x - nativeBefore.x,
            nativeAfter.y - nativeBefore.y,
            nativeAfter.z - nativeBefore.z
        );
        assert(
            nativeMoved > 0.25,
            `W movement with native canvas focus did not change position (${nativeBeforeText} -> ${nativeAfterText})`
        );
        console.log(`[smoke] W movement with canvas focus ${nativeBeforeText} -> ${nativeAfterText} (delta ${nativeMoved.toFixed(2)})`);

        await page.locator('[data-action="view-follow"]').click();
        await waitForText(page, '[data-role="stage-mode"]', 'CHASE', options.timeoutMs);
        await page.locator('[data-action="view-pov"]').click();
        await waitForText(page, '[data-role="stage-mode"]', 'POV', options.timeoutMs);
        await page.locator('[data-action="view-orbit"]').click();
        await waitForText(page, '[data-role="stage-mode"]', 'ORBIT', options.timeoutMs);
        await page.locator('[data-action="reset-view"]').click();
        await waitForText(page, '[data-role="stage-mode"]', 'ORBIT', options.timeoutMs);
        await waitForDetail(page, 'Snapshot camera', 'ORBIT', options.timeoutMs);

        // Unload the CONTROLLED model from its sidebar checkbox instead of pressing
        // Release. The snapshot must clear control/selection, held input must be
        // released, and the remaining ten loaded roots stay nonzero.
        await toggleModel(page, controlledModel.modelId, false, options.timeoutMs);
        await waitForText(page, '[data-role="header-models"]', EXPECTED_TEN_MODELS_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="catalog-count"]', EXPECTED_TEN_CATALOG_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="stage-control"]', 'OBSERVE', options.timeoutMs);
        await waitForText(page, '[data-role="selection-title"]', 'No asset selected', options.timeoutMs);
        await waitForDetail(page, 'Engine controlled', '—', options.timeoutMs);
        await waitForDetail(page, 'Engine selected', '—', options.timeoutMs);
        await waitForDetail(page, 'Model metrics', '14', options.timeoutMs);
        await waitForDetail(page, 'Entities', '14', options.timeoutMs);
        const remainingCards = await readCatalogCards(page);
        const remainingLoaded = remainingCards.filter((card) => card.state === 'loaded');
        const remainingVertices = remainingLoaded.reduce(
            (total, card) => total + parseVertexCount(card.metrics),
            0
        );
        const expectedRemainingVertices = EXPECTED_TOTAL_VERTICES - controlledModel.vertices;
        assert(
            remainingCards.length === EXPECTED_CATALOG.length &&
                remainingCards.find((card) => card.modelId === controlledModel.modelId)?.state ===
                    'unloaded',
            `Unloaded controlled row disappeared instead of becoming an unloaded source: ${JSON.stringify(remainingCards)}`
        );
        assert(
            remainingLoaded.length === 14 && remainingVertices === expectedRemainingVertices,
            `Remaining loaded roots ${remainingVertices} != ${expectedRemainingVertices}: ${JSON.stringify(remainingCards)}`
        );
        // No stuck input: with the native canvas focused, holding W after control
        // ended must not re-enter DIRECT or move a removed root; page/console errors
        // are classified at the end.
        await page.locator('#cinematic-canvas').click({ position: { x: 200, y: 200 } });
        await page.keyboard.down('w');
        await page.waitForTimeout(800);
        await page.keyboard.up('w');
        await page.waitForTimeout(400);
        await waitForText(page, '[data-role="stage-control"]', 'OBSERVE', options.timeoutMs);
        assert(
            (await readText(page, '[data-role="selection-title"]'))?.trim() === 'No asset selected',
            'Post-unload W press selected a removed source'
        );
        assert(
            (await readDetail(page, 'Entity position')) === null,
            'Post-unload UI still renders a controlled entity position'
        );
        assert(
            (await readDetail(page, 'Engine controlled')) === '—',
            'Post-unload UI still reports an engine-controlled root'
        );
        console.log(
            `[smoke] unloaded controlled ${controlledModel.entityId}: 14 models, ${remainingVertices} vertices, OBSERVE, no stuck input`
        );

        // Reload Sun Skiff so the cutscene phase runs with the full fifteen-source
        // scene; the authored cutscene camera is world-space and must coexist with
        // every loaded root.
        await toggleModel(page, controlledModel.modelId, true, options.timeoutMs);
        await waitForText(page, '[data-role="header-models"]', EXPECTED_ALL_MODELS_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="catalog-count"]', EXPECTED_ALL_CATALOG_COUNT, options.timeoutMs);
        await waitForDetail(page, 'Model metrics', '15', options.timeoutMs);
        await waitForDetail(page, 'Entities', '15', options.timeoutMs);

        // ---------- Tidebreak Arrival: real wasm cutscene transport ----------
        // Inspect the loaded film source. The selection transport owns Play and
        // renders entirely from the authored JSON + Rust snapshot.
        await selectModel(
            page,
            TIDEBREAK_MODEL.modelId,
            TIDEBREAK_MODEL.title,
            TIDEBREAK_MODEL.entityId,
            options.timeoutMs
        );
        await waitForText(page, '[data-role="cutscene-title"]', TIDEBREAK_CUTSCENE_NAME, options.timeoutMs);
        await waitForDetail(page, 'Cutscene duration', '00:22 · one-shot', options.timeoutMs);
        await waitForDetail(page, 'Cutscene keys', '5 camera · 0 tracks', options.timeoutMs);
        assert(
            (await page.locator('[data-role="cutscene-seek"]').getAttribute('max')) === '22',
            'Timeline range max does not report the authored 22s duration'
        );
        assert(
            await page.locator('[data-role="cutscene-loop"]').isHidden(),
            'Non-loop Tidebreak transport showed the LOOP tag before play'
        );
        assert(
            await page.locator('[data-role="cutscene-targets"]').isHidden(),
            'Tidebreak transport invented unresolved targets for a trackless clip'
        );
        assert(
            await page.locator('[data-action="cutscene-play"]').isEnabled(),
            'Play stayed disabled for the loaded/selected Tidebreak film'
        );
        const prePlayBadges = await readCutsceneBadges(page);
        assert(
            JSON.stringify(prePlayBadges) === JSON.stringify(['LIVE', 'ORBIT', 'OBSERVE', 'FILM', 'ONE-SHOT']),
            `Pre-play film badges wrong: ${JSON.stringify(prePlayBadges)}`
        );

        await page.locator('[data-action="cutscene-play"]').click();
        await waitForText(page, '[data-role="cutscene-status"]', 'playing', options.timeoutMs);
        await waitForText(page, '[data-role="stage-control"]', 'CUTSCENE', options.timeoutMs);
        await waitForText(page, '[data-role="cutscene-title"]', TIDEBREAK_CUTSCENE_NAME, options.timeoutMs);
        await waitForSnapshotCutscene(page, /Tidebreak Arrival · playing · /, options.timeoutMs);
        // Wait until the same snapshot render has both the precise clock >1s and
        // the floored 00:01 display in the selection transport; reading them
        // atomically avoids a DOM/update race between separate reads.
        try {
            await page.waitForFunction(
                () => {
                    const root = document.querySelector<HTMLElement>('[data-role="cutscene-transport"]');
                    const input = root?.querySelector<HTMLInputElement>('[data-role="cutscene-seek"]');
                    const text = root?.querySelector('[data-role="cutscene-time"]')?.textContent;
                    const seconds = input?.valueAsNumber ?? Number.NaN;
                    return Number.isFinite(seconds) && seconds >= 1 && seconds < 2 && text === '00:01 / 00:22';
                },
                undefined,
                { timeout: options.timeoutMs, polling: 100 }
            );
        } catch {
            const actual = await readCutsceneUiClock(page);
            throw new Error(`Live cutscene clock/display never agreed around 1s: ${JSON.stringify(actual)}`);
        }
        const earlyClock = await readCutsceneUiClock(page);
        const earlyCutsceneSeconds = earlyClock.seconds;
        const playingTimeText = earlyClock.text;
        assert(
            earlyCutsceneSeconds >= 1 && earlyCutsceneSeconds < 2 && playingTimeText === '00:01 / 00:22',
            `Live cutscene clock/display disagreement: ${JSON.stringify(earlyClock)}`
        );
        await page.waitForTimeout(750);
        const laterCutsceneSeconds = await waitForCutsceneSeconds(
            page,
            earlyCutsceneSeconds + 0.25,
            TIDEBREAK_CUTSCENE_DURATION,
            options.timeoutMs
        );
        assert(
            laterCutsceneSeconds <= TIDEBREAK_CUTSCENE_DURATION,
            `Cutscene clock exceeded its authored duration: ${laterCutsceneSeconds}`
        );
        const playingBadges = await readCutsceneBadges(page);
        assert(
            JSON.stringify(playingBadges) === JSON.stringify(['LIVE', 'ORBIT', 'CUTSCENE', 'FILM', 'ONE-SHOT']),
            `Playing film badges wrong: ${JSON.stringify(playingBadges)}`
        );
        console.log(
            `[smoke] cutscene playing ${TIDEBREAK_CUTSCENE_ID}: ${earlyCutsceneSeconds.toFixed(2)}s -> ` +
                `${laterCutsceneSeconds.toFixed(2)}s, stage CUTSCENE`
        );

        // Pause freezes the keyed timeline and releases camera authority. Ambient
        // ocean motion is renderer-world-time driven and intentionally keeps going.
        await page.locator('[data-action="cutscene-pause"]').click();
        await waitForText(page, '[data-role="cutscene-status"]', 'paused', options.timeoutMs);
        await waitForText(page, '[data-role="stage-control"]', 'OBSERVE', options.timeoutMs);
        await waitForSnapshotCutscene(page, /Tidebreak Arrival · paused · /, options.timeoutMs);
        const pausedAt = await readCutsceneSeconds(page);
        assert(
            pausedAt >= 0.5 && pausedAt <= TIDEBREAK_CUTSCENE_DURATION,
            `Paused timeline escaped the authored window: ${pausedAt}`
        );
        await page.waitForTimeout(520);
        const pausedStill = await readCutsceneSeconds(page);
        assert(pausedStill === pausedAt, `Paused cutscene clock moved ${pausedAt} -> ${pausedStill}`);
        assert(
            await page.locator('[data-action="cutscene-resume"]').isEnabled(),
            'Resume stayed disabled while paused without direct control'
        );
        assert(
            await page.locator('[data-action="cutscene-pause"]').count() === 0,
            'Pause action remained in the DOM while the timeline was paused'
        );

        // Pixel-level ambient-water proof while the camera timeline is frozen: the
        // two frames are captured from the real canvas with only the HUD hidden.
        const pauseFrameA = await captureCanvasPng(page);
        await page.waitForTimeout(900);
        const pausedAfterFrames = await readCutsceneSeconds(page);
        assert(
            pausedAfterFrames === pausedAt,
            `Paused clock moved during wave capture ${pausedAt} -> ${pausedAfterFrames}`
        );
        const pauseFrameB = await captureCanvasPng(page);
        const pauseWaveDiff = await comparePng(page, pauseFrameA, pauseFrameB);
        console.log(
            `[smoke] paused-water diff: ${pauseWaveDiff.changedPixels} changed / ` +
                `${pauseWaveDiff.strongPixels} strong of ${pauseWaveDiff.totalPixels} px`
        );
        assert(
            pauseWaveDiff.changedPixels >= 500,
            `Paused ocean produced too few changed pixels (${pauseWaveDiff.changedPixels}); ` +
                'timeline may be frozen together with the water'
        );
        writePng(waveAPath, pauseFrameA);
        writePng(waveBPath, pauseFrameB);

        // Resume: the same paused clock must advance again.
        const resumeFrom = await readCutsceneSeconds(page);
        await page.locator('[data-action="cutscene-resume"]').click();
        await waitForText(page, '[data-role="cutscene-status"]', 'playing', options.timeoutMs);
        await waitForText(page, '[data-role="stage-control"]', 'CUTSCENE', options.timeoutMs);
        const resumeTo = await waitForCutsceneSeconds(
            page,
            resumeFrom + 0.2,
            TIDEBREAK_CUTSCENE_DURATION,
            options.timeoutMs
        );
        assert(resumeTo > resumeFrom, `Resume did not advance the cutscene clock (${resumeFrom} -> ${resumeTo})`);
        console.log(`[smoke] cutscene resumed ${resumeFrom.toFixed(2)}s -> ${resumeTo.toFixed(2)}s`);

        // Slider seek routes through the dashboard handler and the real wasm
        // seek_cutscene; the visible mm:ss and range value must agree around 6s.
        await seekCutscene(page, 6);
        const soughtSeconds = await waitForCutsceneSeconds(page, 5.95, 6.75, options.timeoutMs);
        const soughtTimeText = (await readText(page, '[data-role="cutscene-time"]')) ?? '';
        assert(
            soughtTimeText === '00:06 / 00:22',
            `Seek to 6.0s did not render 00:06 / 00:22 (${soughtSeconds.toFixed(3)}s, ${soughtTimeText})`
        );
        assert(
            await page.locator('[data-role="cutscene-loop"]').isHidden(),
            'Non-loop timeline exposed a LOOP tag after seek'
        );
        console.log(`[smoke] cutscene seek settled at ${soughtSeconds.toFixed(3)}s, display ${soughtTimeText}`);

        // Repeat seek regression: once playback advances past a previous seek, the
        // same numeric second must be seekable again (the old permanent latch blocked
        // scrubbing backward). Wait until the live clock is clearly past 6.2s, then
        // seek back to exactly 6.0 and require the engine to land there.
        const advancedPastSeek = await waitForCutsceneSeconds(
            page,
            6.2,
            TIDEBREAK_CUTSCENE_DURATION,
            options.timeoutMs
        );
        assert(advancedPastSeek > 6.2, `Clock did not advance past the first seek: ${advancedPastSeek}`);
        await seekCutscene(page, 6);
        const repeatedSeekSeconds = await waitForCutsceneSeconds(page, 5.95, 6.15, options.timeoutMs);
        console.log(
            `[smoke] repeat seek 6.0 after advancing to ${advancedPastSeek.toFixed(2)}s -> ` +
                `${repeatedSeekSeconds.toFixed(3)}s`
        );

        // Possession always wins: take-control of the selected beach while its
        // cutscene is playing must pause the timeline and drop camera authority to
        // DIRECT. Release must not auto-resume; Resume explains itself and unlocks.
        await page.locator('[data-action="take-control"]').click();
        await waitForDetail(page, 'Engine controlled', TIDEBREAK_MODEL.entityId, options.timeoutMs);
        await waitForText(page, '[data-role="cutscene-status"]', 'paused', options.timeoutMs);
        await waitForText(page, '[data-role="stage-control"]', 'DIRECT', options.timeoutMs);
        await waitForText(page, '[data-role="stage-mode"]', 'CHASE', options.timeoutMs);
        await waitForSnapshotCutscene(page, /Tidebreak Arrival · paused · /, options.timeoutMs);
        const controlledAt = await readCutsceneSeconds(page);
        await page.waitForTimeout(450);
        assert(
            (await readCutsceneSeconds(page)) === controlledAt,
            'Taking control did not freeze the cutscene timeline'
        );
        const controlledResume = page.locator('[data-action="cutscene-resume"]');
        assert(await controlledResume.isVisible(), 'Resume action disappeared while paused under control');
        assert(await controlledResume.isDisabled(), 'Resume stayed enabled while an entity was controlled');
        assert(
            (await controlledResume.getAttribute('title')) === 'Release control before resuming playback',
            'Controlled Resume does not explain the lock'
        );
        const controlledPlay = page.locator('[data-action="cutscene-play"]');
        assert(await controlledPlay.isDisabled(), 'Play stayed enabled while an entity was controlled');
        assert(
            (await controlledPlay.getAttribute('title')) === 'Release control before playing a cutscene',
            'Controlled Play does not explain the lock'
        );
        const controlledBadges = await readCutsceneBadges(page);
        assert(
            JSON.stringify(controlledBadges) === JSON.stringify(['LIVE', 'CHASE', 'DIRECT', 'FILM', 'ONE-SHOT']),
            `Controlled film badges wrong: ${JSON.stringify(controlledBadges)}`
        );
        console.log(`[smoke] take-control paused cutscene at ${controlledAt.toFixed(2)}s, stage DIRECT`);

        await page.locator('[data-action="release"]').click();
        await waitForText(page, '[data-role="stage-control"]', 'OBSERVE', options.timeoutMs);
        await waitForDetail(page, 'Engine controlled', '—', options.timeoutMs);
        await waitForText(page, '[data-role="cutscene-status"]', 'paused', options.timeoutMs);
        const releasedAt = await readCutsceneSeconds(page);
        assert(releasedAt === controlledAt, `Release changed the frozen cutscene time (${controlledAt} -> ${releasedAt})`);
        assert(
            await page.locator('[data-action="cutscene-resume"]').isEnabled(),
            'Resume did not unlock after releasing control (auto-resume must not happen, but Resume must work)'
        );
        assert(
            (await page.locator('[data-action="cutscene-resume"]').getAttribute('title')) === 'Resume cutscene',
            'Unlocked Resume does not explain the explicit resume action'
        );
        assert(
            (await page.locator('[data-action="cutscene-play"]').isEnabled()),
            'Play stayed locked after releasing control'
        );
        assert(
            (await readText(page, '[data-role="cutscene-hint"]')) === 'Taking control pauses playback',
            'Transport does not explain that taking control pauses playback'
        );
        await page.waitForTimeout(400);
        assert(
            (await readCutsceneSeconds(page)) === releasedAt,
            'Cutscene auto-resumed after release instead of staying paused'
        );
        console.log(`[smoke] release stayed paused at ${releasedAt.toFixed(2)}s, stage OBSERVE, Resume enabled`);

        // Stop-while-controlled regression: possession owns the camera. Re-take the
        // beach, press Stop, and require the timeline to clear while DIRECT/CHASE,
        // the controlled/selected id, and live actor movement all survive. The old
        // behavior restored the pre-play ORBIT camera here despite control.
        await page.locator('[data-action="take-control"]').click();
        await waitForDetail(page, 'Engine controlled', TIDEBREAK_MODEL.entityId, options.timeoutMs);
        await waitForText(page, '[data-role="stage-control"]', 'DIRECT', options.timeoutMs);
        const stopMoveBeforeText = await readDetail(page, 'Entity position');
        const stopMoveBefore = parseVector(stopMoveBeforeText);
        assert(stopMoveBefore !== null, `Entity position is not numeric before stop-while-controlled: ${stopMoveBeforeText}`);
        await page.locator('[data-action="cutscene-stop"]').click();
        await waitForText(page, '[data-role="cutscene-status"]', 'idle', options.timeoutMs);
        await waitForText(page, '[data-role="stage-control"]', 'DIRECT', options.timeoutMs);
        await waitForText(page, '[data-role="stage-mode"]', 'CHASE', options.timeoutMs);
        await waitForDetail(page, 'Engine controlled', TIDEBREAK_MODEL.entityId, options.timeoutMs);
        await waitForDetail(page, 'Engine selected', TIDEBREAK_MODEL.entityId, options.timeoutMs);
        await waitForSnapshotCutscene(page, /^no active clip · idle · 00:00 \/ 00:00$/, options.timeoutMs);
        assert(
            await page.locator('[data-role="cutscene-active"]').isHidden(),
            'Stop-while-controlled left a stale active transport'
        );
        await page.keyboard.down('w');
        await page.waitForTimeout(800);
        await page.keyboard.up('w');
        await page.waitForTimeout(500);
        const stopMoveAfterText = await readDetail(page, 'Entity position');
        const stopMoveAfter = parseVector(stopMoveAfterText);
        assert(stopMoveAfter !== null, `Entity position is not numeric after stop-while-controlled movement: ${stopMoveAfterText}`);
        const stoppedMoved = Math.hypot(
            stopMoveAfter.x - stopMoveBefore.x,
            stopMoveAfter.y - stopMoveBefore.y,
            stopMoveAfter.z - stopMoveBefore.z
        );
        assert(
            stoppedMoved > 0.25,
            `Controlled actor stopped moving after Stop (${stopMoveBeforeText} -> ${stopMoveAfterText})`
        );
        assert(
            (await page.locator('[data-role="stage-control"]').textContent()) === 'DIRECT',
            'Stop-while-controlled stole the DIRECT stage without releasing control'
        );
        assert(
            (await readDetail(page, 'Engine controlled')) === TIDEBREAK_MODEL.entityId,
            'Stop-while-controlled silently released the controlled root'
        );
        console.log(
            `[smoke] stop while controlled kept DIRECT/CHASE and moved ${stopMoveBeforeText} -> ` +
                `${stopMoveAfterText} (delta ${stoppedMoved.toFixed(2)})`
        );

        // Releasing after that Stop must stay idle (no deferred pre-play camera or
        // auto-resume), and Play must be available for the completion phase.
        await page.locator('[data-action="release"]').click();
        await waitForText(page, '[data-role="stage-control"]', 'OBSERVE', options.timeoutMs);
        await waitForDetail(page, 'Engine controlled', '—', options.timeoutMs);
        await waitForText(page, '[data-role="cutscene-status"]', 'idle', options.timeoutMs);
        await page.waitForTimeout(400);
        assert(
            (await readText(page, '[data-role="cutscene-status"]')) === 'idle',
            'Cutscene auto-resumed after Stop+release'
        );
        assert(
            (await page.locator('[data-action="cutscene-resume"]').count()) === 0,
            'A stopped timeline offered Resume after release'
        );
        assert(
            await page.locator('[data-action="cutscene-play"]').isEnabled(),
            'Play did not unlock after Stop-while-controlled + release'
        );
        console.log('[smoke] stop-while-controlled release stayed idle, OBSERVE, Play enabled');

        // The possession camera persisted through Stop/release by design. Return to
        // ORBIT explicitly before replaying so this completion phase also preserves
        // the legacy proof that a normal Stop restores the pre-play ORBIT view.
        await page.locator('[data-action="view-orbit"]').click();
        await waitForText(page, '[data-role="stage-mode"]', 'ORBIT', options.timeoutMs);
        await waitForDetail(page, 'Snapshot camera', 'ORBIT', options.timeoutMs);
        // Replay and pause so the existing near-end completion/resume assertions run
        // from the same paused state as before this regression block.
        await page.locator('[data-action="cutscene-play"]').click();
        await waitForText(page, '[data-role="cutscene-status"]', 'playing', options.timeoutMs);
        await page.locator('[data-action="cutscene-pause"]').click();
        await waitForText(page, '[data-role="cutscene-status"]', 'paused', options.timeoutMs);

        // Seek near the end while explicitly not controlling, then resume: the
        // non-loop timeline must clamp at duration, report Completed, hold time 22
        // and never wrap. Stop then restores the reserved pre-cutscene orbit view.
        await seekCutscene(page, TIDEBREAK_CUTSCENE_DURATION - 0.6);
        const nearEnd = await waitForCutsceneSeconds(
            page,
            TIDEBREAK_CUTSCENE_DURATION - 0.7,
            TIDEBREAK_CUTSCENE_DURATION - 0.5,
            options.timeoutMs
        );
        assert(
            nearEnd === TIDEBREAK_CUTSCENE_DURATION - 0.6,
            `Paused seek near the end clamped to an unexpected time: ${nearEnd}`
        );
        await page.locator('[data-action="cutscene-resume"]').click();
        await waitForText(page, '[data-role="cutscene-status"]', 'completed', 3_000);
        await waitForText(page, '[data-role="stage-control"]', 'OBSERVE', 5_000);
        await waitForSnapshotCutscene(
            page,
            /Tidebreak Arrival · completed · 00:22 \/ 00:22/,
            options.timeoutMs
        );
        await waitForCutsceneSeconds(page, TIDEBREAK_CUTSCENE_DURATION, TIDEBREAK_CUTSCENE_DURATION, 5_000);
        await page.waitForTimeout(600);
        assert(
            (await readCutsceneSeconds(page)) === TIDEBREAK_CUTSCENE_DURATION,
            'Completed non-loop timeline wrapped or advanced past 22s'
        );
        assert(
            await page.locator('[data-role="cutscene-loop"]').isHidden(),
            'Completed non-loop timeline showed LOOP'
        );
        assert(
            (await page.locator('[data-action="cutscene-resume"]').count()) === 0 &&
                (await page.locator('[data-action="cutscene-pause"]').count()) === 0,
            'Pause/Resume actions remained after completion'
        );
        assert(
            await page.locator('[data-action="cutscene-stop"]').isVisible(),
            'Stop disappeared after completion'
        );
        console.log('[smoke] cutscene completed at 22s without loop wrap');

        await page.locator('[data-action="cutscene-stop"]').click();
        await waitForText(page, '[data-role="cutscene-status"]', 'idle', options.timeoutMs);
        await waitForText(page, '[data-role="stage-control"]', 'OBSERVE', options.timeoutMs);
        await waitForSnapshotCutscene(page, /^no active clip · idle · 00:00 \/ 00:00$/, options.timeoutMs);
        await waitForDetail(page, 'Snapshot camera', 'ORBIT', options.timeoutMs);
        assert(
            await page.locator('[data-role="cutscene-active"]').isHidden(),
            'Stop left a stale active transport strip visible'
        );
        assert(
            (await page.locator('[data-action="cutscene-play"]').isEnabled()),
            'Play did not unlock after stop'
        );
        assert(
            await page.locator('[data-role="cutscene-seek"]').isDisabled(),
            'Seek stayed enabled with no active timeline after stop'
        );
        const idleTimeText = (await readText(page, '[data-role="cutscene-time"]')) ?? '';
        assert(
            idleTimeText === '00:00 / 00:22',
            `Stopped selection transport is stuck at a stale time: ${idleTimeText}`
        );
        console.log('[smoke] cutscene stop -> idle, camera restored to ORBIT, no stale transport');

        // Unload the source that owns the playing cutscene. The Rust catalog must
        // remove the clip, release the camera, clear selection, leave ten loaded
        // roots, and never autoplay another source.
        await page.locator('[data-action="cutscene-play"]').click();
        await waitForText(page, '[data-role="cutscene-status"]', 'playing', options.timeoutMs);
        await waitForText(page, '[data-role="stage-control"]', 'CUTSCENE', options.timeoutMs);
        await toggleModel(page, TIDEBREAK_MODEL.modelId, false, options.timeoutMs);
        await waitForText(page, '[data-role="header-models"]', EXPECTED_TEN_MODELS_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="catalog-count"]', EXPECTED_TEN_CATALOG_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="selection-title"]', 'No asset selected', options.timeoutMs);
        await waitForText(page, '[data-role="stage-control"]', 'OBSERVE', options.timeoutMs);
        await waitForSnapshotCutscene(page, /^no active clip · idle · 00:00 \/ 00:00$/, options.timeoutMs);
        await waitForDetail(page, 'Model metrics', '14', options.timeoutMs);
        await waitForDetail(page, 'Entities', '14', options.timeoutMs);
        const afterPlayingUnload = await readCatalogCards(page);
        assert(
            afterPlayingUnload.find((card) => card.modelId === TIDEBREAK_MODEL.modelId)?.state === 'unloaded',
            'Unloaded playing film stayed marked loaded'
        );
        assert(
            afterPlayingUnload.filter((card) => card.state === 'loaded').length === 14,
            `Unload-while-playing disturbed the other fourteen sources: ${JSON.stringify(afterPlayingUnload)}`
        );
        await page.waitForTimeout(700);
        assert(
            (await readDetail(page, 'Snapshot cutscene')) === 'no active clip · idle · 00:00 / 00:00',
            'Another cutscene autoplayed after unloading the active source'
        );
        assert(
            await page.locator('[data-role="cutscene-active"]').isHidden() &&
                (await page.locator('[data-role="cutscene-status"]').count()) === 0,
            'Unload-while-playing left a stale active transport'
        );
        console.log('[smoke] unloaded playing film -> idle/removed, no autoplay, fourteen sources remain');

        // ---------- Final beach-only scene + static-vs-wave pixel proof ----------
        // Remove all six external GLB sources before the static baseline: the
        // Rigged Figure manifest requests autoplay animation, so it is not a safe
        // "unchanged render" reference. The eight remaining procedural models are
        // static (Tidebreak is the only authored procedural motion). Two frames one
        // second apart form the ordinary baseline; the paused beach frames must
        // differ far beyond it.
        for (const entry of EXPECTED_CATALOG) {
            if (!entry.assetUri) continue;
            await toggleModel(page, entry.modelId, false, options.timeoutMs);
        }
        await waitForText(page, '[data-role="header-models"]', EXPECTED_EIGHT_MODELS_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="catalog-count"]', EXPECTED_EIGHT_CATALOG_COUNT, options.timeoutMs);
        const staticFrameA = await captureCanvasPng(page);
        await page.waitForTimeout(900);
        const staticFrameB = await captureCanvasPng(page);
        const staticDiff = await comparePng(page, staticFrameA, staticFrameB);
        console.log(
            `[smoke] static render baseline: ${staticDiff.changedPixels} changed / ` +
                `${staticDiff.strongPixels} strong of ${staticDiff.totalPixels} px`
        );
        assert(
            staticDiff.changedPixels <= Math.ceil(staticDiff.totalPixels * 0.001),
            `Static scene jittered too much for a pixel-diff baseline (${staticDiff.changedPixels} px)`
        );

        // Empty the scene except for the beach film: this is the core user request
        // (one selected JSON beach with its moving ocean), not the original relay.
        // The six external sources were already unloaded for the baseline above
        // (the 8/15 assertion proves it); their checkboxes are now unchecked, so
        // clicking them here would RELOAD them and make the 0/15 state unreachable.
        for (const entry of EXPECTED_CATALOG) {
            if (entry.modelId === TIDEBREAK_MODEL.modelId) continue;
            if (entry.assetUri) continue;
            await toggleModel(page, entry.modelId, false, options.timeoutMs);
        }
        await waitForText(page, '[data-role="header-models"]', EXPECTED_EMPTY_MODELS_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="catalog-count"]', EXPECTED_EMPTY_CATALOG_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="header-triangles"]', '0', options.timeoutMs);
        await toggleModel(page, TIDEBREAK_MODEL.modelId, true, options.timeoutMs);
        await waitForText(page, '[data-role="header-models"]', EXPECTED_MODELS_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="catalog-count"]', EXPECTED_CATALOG_COUNT, options.timeoutMs);
        await waitForText(page, '[data-role="header-triangles"]', '16,884', options.timeoutMs);
        const beachOnlyCards = await readCatalogCards(page);
        assertCardMetrics(
            beachOnlyCards,
            TIDEBREAK_MODEL.modelId,
            TIDEBREAK_MODEL.vertices,
            TIDEBREAK_MODEL.triangles
        );
        assert(
            beachOnlyCards.filter((card) => card.state === 'loaded').map((card) => card.modelId).join(',') ===
                TIDEBREAK_MODEL.modelId,
            `Final scene is not beach-only: ${JSON.stringify(beachOnlyCards)}`
        );
        await selectModel(
            page,
            TIDEBREAK_MODEL.modelId,
            TIDEBREAK_MODEL.title,
            TIDEBREAK_MODEL.entityId,
            options.timeoutMs
        );
        await waitForDetail(page, 'Entity metrics', '16,884 tris · 9,168 verts · 20 parts', options.timeoutMs);

        // Pause at the authored 10.5s scenic camera key, then seek while paused so
        // the camera is deterministic and the keyed clock is provably frozen.
        await page.locator('[data-action="cutscene-play"]').click();
        await waitForText(page, '[data-role="cutscene-status"]', 'playing', options.timeoutMs);
        await waitForText(page, '[data-role="stage-control"]', 'CUTSCENE', options.timeoutMs);
        await page.locator('[data-action="cutscene-pause"]').click();
        await waitForText(page, '[data-role="cutscene-status"]', 'paused', options.timeoutMs);
        await seekCutscene(page, TIDEBREAK_SCENIC_TIME);
        const scenicSeconds = await waitForCutsceneSeconds(
            page,
            TIDEBREAK_SCENIC_TIME,
            TIDEBREAK_SCENIC_TIME,
            options.timeoutMs
        );
        assert(
            scenicSeconds === TIDEBREAK_SCENIC_TIME,
            `Scenic paused seek did not land on ${TIDEBREAK_SCENIC_TIME}: ${scenicSeconds}`
        );
        assert(
            (await readText(page, '[data-role="cutscene-time"]')) === '00:10 / 00:22',
            'Scenic paused time display is not 00:10 / 00:22'
        );

        const beachFrameA = await captureCanvasPng(page);
        await page.waitForTimeout(1_000);
        const scenicStill = await readCutsceneSeconds(page);
        assert(
            scenicStill === TIDEBREAK_SCENIC_TIME,
            `Scenic paused timeline moved during final capture (${TIDEBREAK_SCENIC_TIME} -> ${scenicStill})`
        );
        const beachFrameB = await captureCanvasPng(page);
        const beachWaveDiff = await comparePng(page, beachFrameA, beachFrameB);
        writePng(waveAPath, beachFrameA);
        writePng(waveBPath, beachFrameB);
        console.log(
            `[smoke] final beach paused-water diff: ${beachWaveDiff.changedPixels} changed / ` +
                `${beachWaveDiff.strongPixels} strong of ${beachWaveDiff.totalPixels} px, ` +
                `bounds=${JSON.stringify(beachWaveDiff.bounds)}`
        );
        assert(
            beachWaveDiff.changedPixels > staticDiff.changedPixels + 500 &&
                beachWaveDiff.changedPixels >= 500,
            `Paused beach waves did not change beyond the static baseline ` +
                `(static ${staticDiff.changedPixels}, wave ${beachWaveDiff.changedPixels})`
        );
        assert(
            beachWaveDiff.strongPixels >= 100,
            `Paused beach frame diff is too weak to be real water shading (${beachWaveDiff.strongPixels} strong px)`
        );
        assert(
            beachWaveDiff.bounds !== null,
            'Paused beach frames were identical; JSON wave motion is not animating the ocean'
        );

        // Final evidence: full-page screenshot of the paused cinematic beach shot
        // with exactly one loaded/selected source. HUD is intentionally visible.
        const finalCanvasStats = await measurePng(page, beachFrameB);
        console.log(
            `[smoke] final beach canvas ${finalCanvasStats.width}x${finalCanvasStats.height}, ` +
                `unique=${finalCanvasStats.uniqueColors}, nonDarkRatio=${finalCanvasStats.nonDarkRatio.toFixed(3)}, ` +
                `range=${finalCanvasStats.luminanceRange.toFixed(1)}`
        );
        assert(
            finalCanvasStats.uniqueColors >= 16 && finalCanvasStats.nonDarkRatio >= 0.01,
            `Final beach canvas is blank: ${JSON.stringify(finalCanvasStats)}`
        );
        await page.screenshot({ path: screenshotPath, fullPage: true, animations: 'disabled' });
        screenshotTaken = true;
        const screenshotBytes = statSync(screenshotPath).size;
        console.log(
            `[smoke] screenshot ${screenshotPath} (${screenshotBytes} bytes, beach-only 1 / 15, ` +
                `9,168 verts / 16,884 tris)`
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
            '[smoke] PASS: live wasm, 1/15 default, external GLB rows pending→ready, Tidebreak exact ' +
                'delta, 0/15 clear, 15/15 toggles (35,355 verts / 52,304 tris), real WebGL2 pixels, ' +
                'control/movement/camera, cutscene play/pause/resume/repeat-seek/stop/complete/unload, ' +
                'stop-while-controlled possession, paused JSON wave motion, beach-only screenshot'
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
