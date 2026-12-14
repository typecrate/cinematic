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
 * - Exercises select/take-control on two models, follow/POV/orbit/reset, and W
 *   movement through the dashboard's set_movement feed without focusing the canvas,
 *   asserting UI/snapshot consequences (the native canvas-focus path is also run).
 * - The dashboard's static fallback is intentionally valid UX, but this smoke
 *   treats it as failure: it requires shell[data-engine="live"], status ready,
 *   and 4/4 loaded models before any interaction.
 *
 * Invocation (never raw node/vitest):
 *   yarn vite-node tools/smoke-browser.ts
 *   yarn vite-node tools/smoke-browser.ts --timeout 120000
 *   CINEMATIC_SMOKE_TIMEOUT_MS=90000 yarn vite-node tools/smoke-browser.ts
 *
 * Exit code 0 means every assertion passed and the screenshot is in
 * Temp/cinematic-browser.png. Page/console errors are reported; only an explicit
 * narrow allowlist of known benign headless-GPU fallback messages is tolerated.
 */

import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { preview, type PreviewServer } from 'vite';
import { createServer } from 'node:net';
import { existsSync, mkdirSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const distDir = join(packageRoot, 'dist');
const tempDir = join(packageRoot, 'Temp');
const screenshotPath = join(tempDir, 'cinematic-browser.png');
const defaultTimeoutMs = 120_000;

// Exact thumbprint of the accepted model catalog. The IDs here are the
// dashboard's folder-relative handles (`data-model-id`) while the engine entity
// ids are the authored dotted ids below. Keep both explicit so a renamed/removed
// asset fails loudly.
const EXPECTED_CATALOG = [
    { modelId: 'architecture/relay-spire', title: 'Relay Spire', entityId: 'architecture.relay-spire' },
    { modelId: 'landscapes/crystal-grove', title: 'Crystal Grove', entityId: 'landscape.crystal-grove' },
    { modelId: 'landscapes/tideglass-isle', title: 'Tideglass Isle', entityId: 'landscape.tideglass-isle' },
    { modelId: 'vehicles/sun-skiff', title: 'Sun Skiff', entityId: 'vehicle.sun-skiff' }
] as const;
const EXPECTED_TOTAL_VERTICES = 7357;
const EXPECTED_CATALOG_COUNT = '4 assets · 4 loaded';
const EXPECTED_MODELS_COUNT = '4 / 4';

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
        join(distDir, 'pkg', 'cinematic_engine_bg.wasm')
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
                    normalizedModels === '4 / 4'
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
    return page.$$eval('[data-model-id]', (nodes) =>
        nodes.map((node) => ({
            modelId: (node as HTMLElement).dataset.modelId ?? '',
            title: node.querySelector('.catalog-item-title')?.textContent?.trim() ?? '',
            state: (node.querySelector('.model-state') as HTMLElement | null)?.dataset.state ?? null,
            metrics: node.querySelector('.catalog-metrics')?.textContent?.trim() ?? null
        }))
    );
}

function parseVertexCount(metrics: string | null): number {
    const match = /([\d,]+)\s+verts/.exec(metrics ?? '');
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

async function measureCanvasRenderer(page: Page): Promise<void> {
    const probe = await probeCanvas(page);
    assert(probe.cssWidth > 0 && probe.cssHeight > 0, `Canvas CSS box is ${probe.cssWidth}x${probe.cssHeight}`);
    assert(
        probe.drawingBufferWidth > 0 && probe.drawingBufferHeight > 0,
        `WebGL drawing buffer is ${probe.drawingBufferWidth}x${probe.drawingBufferHeight}`
    );
    assert(!probe.contextLost, 'WebGL context is lost');
    assert(probe.readPixelsError === 0, `WebGL readPixels/getError returned ${probe.readPixelsError}`);

    // Hide only the 2D HUD overlays while measuring the WebGL canvas so UI text
    // cannot masquerade as rendered geometry; the final screenshot is unmodified.
    const styleId = 'cinematic-smoke-hide-overlays';
    const styleHandle = await page.addStyleTag({
        content:
            '.stage-vignette,.stage-corner,.stage-overlay,.engine-fallback{visibility:hidden !important}'
    });
    await styleHandle.evaluate((node, id) => {
        (node as Element).id = id;
    }, styleId);
    let png: Buffer;
    try {
        png = await page.locator('#cinematic-canvas').screenshot({ type: 'png' });
    } finally {
        await page.evaluate((id) => document.getElementById(id)?.remove(), styleId);
    }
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

async function selectModel(page: Page, modelId: string, title: string, entityId: string, timeoutMs: number): Promise<void> {
    await page.locator(`[data-model-id="${modelId}"]`).click();
    await waitForText(page, '[data-role="selection-title"]', title, timeoutMs);
    await waitForDetail(page, 'Engine selected', entityId, timeoutMs);
    assert(
        await page.locator('[data-action="take-control"]').isEnabled(),
        `Take control stayed disabled for ${modelId} despite a live engine`
    );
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
            if (url.includes('/pkg/cinematic_engine')) {
                wasmResponses.push({
                    url,
                    status: response.status(),
                    contentType: response.headers()['content-type'] ?? ''
                });
            }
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

        const cards = await readCatalogCards(page);
        const shape = cards.map(({ modelId, title }) => ({ modelId, title }));
        assert(
            JSON.stringify(shape) === JSON.stringify(EXPECTED_CATALOG.map(({ modelId, title }) => ({ modelId, title }))),
            `Catalog mismatch: ${JSON.stringify(shape)}`
        );
        assert(
            cards.every((card) => card.state === 'loaded'),
            `Not every model reported a live loaded state: ${JSON.stringify(cards)}`
        );
        const totalVertices = cards.reduce((total, card) => total + parseVertexCount(card.metrics), 0);
        assert(
            totalVertices === EXPECTED_TOTAL_VERTICES,
            `Rendered vertex total ${totalVertices} != expected ${EXPECTED_TOTAL_VERTICES} (${JSON.stringify(cards)})`
        );
        const triangleText = (await readText(page, '[data-role="header-triangles"]')) ?? '';
        const triangleCount = Number(triangleText.replaceAll(',', ''));
        assert(Number.isFinite(triangleCount) && triangleCount > 0, `Header triangles is not a positive count: ${triangleText}`);
        console.log(`[smoke] live catalog: ${cards.length} models, ${totalVertices} vertices, ${triangleCount} triangles`);

        await measureCanvasRenderer(page);

        // First model: select + take control, then exercise all camera modes.
        const first = EXPECTED_CATALOG[0];
        const second = EXPECTED_CATALOG[3];
        await exerciseModelControl(page, first.modelId, first.title, first.entityId, options.timeoutMs);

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

        // Second model: release, select, take control. This proves selection and
        // possession are not stuck to the first entity and all four models loaded.
        await page.locator('[data-action="release"]').click();
        await waitForText(page, '[data-role="stage-control"]', 'OBSERVE', options.timeoutMs);
        await waitForDetail(page, 'Engine controlled', '—', options.timeoutMs);
        await exerciseModelControl(page, second.modelId, second.title, second.entityId, options.timeoutMs);
        await page.locator('[data-action="release"]').click();
        await waitForText(page, '[data-role="stage-control"]', 'OBSERVE', options.timeoutMs);

        // Final evidence: full page screenshot with the real rendered scene and the
        // dashboard UI (not the cropped/overlay-hidden measurement image).
        await page.screenshot({ path: screenshotPath, fullPage: true, animations: 'disabled' });
        screenshotTaken = true;
        console.log(`[smoke] screenshot ${screenshotPath}`);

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
        console.log('[smoke] PASS: live wasm, 4/4 models, real WebGL2 pixels, selection/control/movement/camera modes');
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
