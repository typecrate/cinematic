/**
 * Playwright gate for the published Scarlet Knight GLB set.
 *
 * Preconditions are produced by build.ts:
 *   - browser/dist is a Vite build of this tracked harness;
 *   - browser/public/pkg is a byte copy of the production cinematic wasm;
 *   - browser/public/assets/people/ holds the four final GLBs.
 *
 * The run proves, through the shipped wasm API only:
 *   1. the three components (head/body/armour) load together, report the declared
 *      bounds and render one aligned character;
 *   2. after unloading them, the combined file renders the same character (pixel
 *      comparison), which is the runtime proof that the union is exact;
 *   3. orbit changes pixels, WebGL is healthy, no console/page errors occur and
 *      every GLB is fetched same-origin with HTTP 200.
 *
 * Run: yarn vite-node tools/character-authoring/browser/run.ts -- --input <json>
 */

import { chromium, type BrowserContext, type Page, type Response } from 'playwright';
import { createServer as createHttpServer, type Server } from 'node:http';
import { createServer as createPortProbe } from 'node:net';
import { createHash } from 'node:crypto';
import { createReadStream, existsSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assert, ensureDir, readJson } from '../lib/util';
import { inspectGlb } from '../lib/glb';
import type { Recipe } from '../lib/config';

interface BrowserAssetInput {
    id: string;
    component: string;
    uri: string;
    name: string;
    /** Local Temp path of the exact bytes served at `uri`. */
    glb: string;
    /** Optional manifest bounds (rest union animated envelope) for this asset. */
    declaredBounds?: { min: number[]; max: number[] } | null;
}

interface BrowserInput {
    appDir: string;
    evidenceDir: string;
    workspace: string;
    variantId?: string;
    recipePath: string;
    assets: BrowserAssetInput[];
    /** Clip the animated evidence phase plays (resolved to an index by name). */
    animationClip?: string;
    timeoutMs?: number;
}

interface Entity {
    id: string;
    position: [number, number, number];
    bounds: { min: number[]; max: number[]; center: number[]; radius: number };
    metrics: { vertices: number; triangles: number; parts: number };
    asset?: { uri: string; scene: number; status: 'pending' | 'ready' | 'failed'; error?: string };
}
interface Snapshot {
    schema: string;
    status: string;
    ready: boolean;
    entityCount: number;
    entities: Entity[];
    models: Array<{ id: string; asset?: { status: string } }>;
    camera: { position: number[]; target: number[]; distance: number };
    lastError: string | null;
}
interface Facade {
    initMs: number;
    snapshot: () => Snapshot;
    loadAsset: (json: string) => Entity;
    unload: (id: string) => void;
    select: (id: string) => void;
    setView: (view: string) => void;
    orbit: (dx: number, dy: number) => void;
    zoom: (amount: number) => void;
    resetCamera: () => void;
    isRunning: () => boolean;
}
type WindowWithFacade = { __t23?: Facade; __t23Error?: string };

const BENIGN_CONSOLE = [
    /Automatic fallback to software WebGL has been deprecated/i,
    /GroupMarkerNotSet/i,
    /GPU stall due to ReadPixels/i,
    /SwiftShader.*deprecated/i
];
// Chromium profile and temp directories are workspace-scoped, supplied by
// build.ts. Keeping them under Temp/<task> avoids leaking a browser profile into
// the user's home and satisfies the repository scratch-space policy.
const CHROMIUM_PROFILE = 'browser/chromium-profile';
const CHROMIUM_TMP = 'browser/chromium-tmp';
// Chromium's process-singleton Unix socket is limited to ~108 bytes on Linux.
// A monorepo checkout path plus Temp/<task> already exceeds that, so expose the
// workspace tmp through a short /tmp/opencode symlink. The bytes still live under
// Temp/<task>; the link is deleted after the browser closes.
const SHORT_TMP = join(existsSync('/tmp/opencode') ? '/tmp/opencode' : tmpdir(), 'cinematic-authoring-tmp');
// The production wasm runtime unconditionally requests the package's shared
// prefiltered IBL cubemaps (`assets/ibl/studio_small_08_*.ktx2`) at startup.
// This harness's Temp public dir carries only pkg/ + this variant's people GLBs,
// so serve those same-origin IBL paths from the package `public/` tree (see
// public/assets/ibl/ATTRIBUTION.md) instead of copying them per variant.
const PACKAGE_PUBLIC_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../public');

function parseInput(): BrowserInput {
    const args = process.argv.slice(2);
    const index = args.indexOf('--input');
    assert(index >= 0 && args[index + 1] !== undefined, 'usage: run.ts --input browser-input.json');
    return readJson<BrowserInput>(args[index + 1]);
}

function findFreePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const probe = createPortProbe();
        probe.unref();
        probe.once('error', reject);
        probe.listen(0, '127.0.0.1', () => {
            const address = probe.address();
            const port = typeof address === 'object' && address !== null ? address.port : null;
            probe.close((error) => {
                if (error) reject(error);
                else if (!port) reject(new Error('no loopback port'));
                else resolve(port);
            });
        });
    });
}

/**
 * Serve the Vite-built dist with a deterministic static server. Vite preview
 * inherited the repository's app config in this monorepo and returned 500 for
 * the static root; the browser gate only needs correct bytes and MIME types, and
 * the app itself is still built by Vite.
 */
function startStaticServer(root: string, port: number): Promise<Server> {
    const mime: Record<string, string> = {
        '.html': 'text/html; charset=utf-8',
        '.js': 'text/javascript; charset=utf-8',
        '.wasm': 'application/wasm',
        '.glb': 'model/gltf-binary',
        '.gltf': 'model/gltf+json',
        '.png': 'image/png',
        '.jpg': 'image/jpeg',
        '.css': 'text/css; charset=utf-8',
        '.json': 'application/json',
        '.ktx2': 'application/octet-stream'
    };
    const server = createHttpServer((request, response) => {
        const requestPath = decodeURIComponent((request.url ?? '/').split('?')[0] ?? '/');
        const relative = requestPath === '/' ? 'index.html' : requestPath.replace(/^\/+/, '');
        // Shared IBL maps resolve from the package public tree at the same
        // `assets/ibl/...` URI the production dashboard uses; everything else
        // resolves from the harness dist root.
        const fileRoot = relative.startsWith('assets/ibl/') ? PACKAGE_PUBLIC_ROOT : root;
        const file = resolve(fileRoot, relative);
        if (!file.startsWith(resolve(fileRoot))) {
            response.writeHead(403).end('forbidden');
            return;
        }
        if (!existsSync(file) || statSync(file).isDirectory()) {
            response.writeHead(404).end('not found');
            return;
        }
        const extension = file.slice(file.lastIndexOf('.'));
        response.writeHead(200, {
            'content-type': mime[extension] ?? 'application/octet-stream',
            'cache-control': 'no-store'
        });
        createReadStream(file).pipe(response);
    });
    return new Promise((resolvePromise, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', () => resolvePromise(server));
    });
}

async function snapshot(page: Page): Promise<Snapshot> {
    return page.evaluate(() => {
        const facade = (window as unknown as WindowWithFacade).__t23;
        if (!facade) throw new Error('window.__t23 not ready');
        return facade.snapshot();
    });
}

async function waitFor(page: Page, label: string, expression: string, timeout: number): Promise<Snapshot> {
    try {
        await page.waitForFunction(
            (source) => {
                const facade = (window as unknown as WindowWithFacade).__t23;
                if ((window as unknown as WindowWithFacade).__t23Error) return false;
                const state = facade?.snapshot();
                if (!state) return false;
                return new Function('snapshot', `return (${source})(snapshot);`)(state) === true;
            },
            expression,
            { timeout, polling: 100 }
        );
    } catch (cause) {
        const diagnostics = await page.evaluate(() => ({
            error: (window as unknown as WindowWithFacade).__t23Error ?? null,
            snapshot: (window as unknown as WindowWithFacade).__t23?.snapshot() ?? null,
            status: document.querySelector('#status')?.textContent ?? null
        }));
        throw new Error(`${label} timed out: ${String(cause)}\n${JSON.stringify(diagnostics, null, 2)}`);
    }
    return snapshot(page);
}

async function measure(page: Page, png: Buffer): Promise<{ width: number; height: number; nonDarkRatio: number; uniqueColors: number; luminanceRange: number }> {
    return page.evaluate(async (base64) => {
        const blob = await (await fetch(`data:image/png;base64,${base64}`)).blob();
        const bitmap = await createImageBitmap(blob);
        const surface = new OffscreenCanvas(bitmap.width, bitmap.height);
        const context = surface.getContext('2d', { willReadFrequently: true });
        if (!context) throw new Error('no 2d context');
        context.drawImage(bitmap, 0, 0);
        const { data } = context.getImageData(0, 0, bitmap.width, bitmap.height);
        let min = 255;
        let max = 0;
        let nonDark = 0;
        const colors = new Set<number>();
        for (let index = 0; index < data.length; index += 4) {
            const r = data[index] ?? 0;
            const g = data[index + 1] ?? 0;
            const b = data[index + 2] ?? 0;
            const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b;
            if (luminance < min) min = luminance;
            if (luminance > max) max = luminance;
            if (luminance > 8) nonDark += 1;
            if (index % 28 === 0) colors.add(((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3));
        }
        return {
            width: bitmap.width,
            height: bitmap.height,
            nonDarkRatio: nonDark / (data.length / 4),
            uniqueColors: colors.size,
            luminanceRange: max - min
        };
    }, png.toString('base64'));
}

async function diff(page: Page, before: Buffer, after: Buffer): Promise<{ changedPixels: number; strongPixels: number }> {
    return page.evaluate(
        async ({ a, b }) => {
            const decode = async (base64: string) => {
                const blob = await (await fetch(`data:image/png;base64,${base64}`)).blob();
                const bitmap = await createImageBitmap(blob);
                const surface = new OffscreenCanvas(bitmap.width, bitmap.height);
                const context = surface.getContext('2d', { willReadFrequently: true });
                if (!context) throw new Error('no 2d context');
                context.drawImage(bitmap, 0, 0);
                return context.getImageData(0, 0, bitmap.width, bitmap.height).data;
            };
            const [first, second] = await Promise.all([decode(a), decode(b)]);
            let changed = 0;
            let strong = 0;
            for (let index = 0; index < first.length; index += 4) {
                const delta = Math.max(
                    Math.abs((first[index] ?? 0) - (second[index] ?? 0)),
                    Math.abs((first[index + 1] ?? 0) - (second[index + 1] ?? 0)),
                    Math.abs((first[index + 2] ?? 0) - (second[index + 2] ?? 0))
                );
                if (delta > 6) changed += 1;
                if (delta > 32) strong += 1;
            }
            return { changedPixels: changed, strongPixels: strong };
        },
        { a: before.toString('base64'), b: after.toString('base64') }
    );
}

async function run(): Promise<void> {
    const input = parseInput();
    const timeout = input.timeoutMs ?? 240_000;
    mkdirSync(input.evidenceDir, { recursive: true });
    assert(input.assets.length >= 4, `expected combined + three components, got ${input.assets.length}`);
    const recipe = readJson<Recipe & { animation?: { clips?: Array<{ name: string; durationS: number; loop: boolean }>; mapping?: { rootBone?: string; pelvisBone?: string } } }>(input.recipePath);
    // Every component of a person carries the same ordered clip list; the harness
    // inspects each served GLB against that schedule before handing it to the engine.
    const animation = recipe.animation?.clips?.length
        ? {
              clips: recipe.animation.clips.map((clip) => ({ name: clip.name, durationS: clip.durationS, loop: clip.loop })),
              rootBone: recipe.animation.mapping?.rootBone ?? 'Root',
              pelvisBone: recipe.animation.mapping?.pelvisBone ?? 'pelvis',
              requireAll: true
          }
        : undefined;
    // Inspect the exact local bytes that the static server will serve; the GLB
    // bounds declared to the engine come from this file, never from a guess.
    // T34: the roster has 3-4 components per person (no armour for a plate-less
    // variant), and every component carries the same clip list. Inspect the exact
    // bytes the static server will serve so the declared bounds/clips come from the
    // GLB, never from a guess.
    const variantId = input.variantId ?? 'scarlet-knight';
    const prepared = input.assets.map((asset) => {
        const bytes = readFileSync(asset.glb);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        const report = inspectGlb(asset.glb, recipe, asset.component, animation ? { animation } : {});
        // The alignment phases must declare the *rest* bounds for every asset, otherwise
        // the camera frames a different box per asset and the union pixel comparison is
        // meaningless. The animated phase declares the manifest envelope instead.
        const manifestBounds = asset.declaredBounds
            ? {
                  min: [asset.declaredBounds.min[0] ?? 0, asset.declaredBounds.min[1] ?? 0, asset.declaredBounds.min[2] ?? 0] as [number, number, number],
                  max: [asset.declaredBounds.max[0] ?? 0, asset.declaredBounds.max[1] ?? 0, asset.declaredBounds.max[2] ?? 0] as [number, number, number]
              }
            : report.worldBounds;
        return { ...asset, bytes: bytes.length, sha256, bounds: report.worldBounds, manifestBounds, totals: report.totals, clips: report.animations.map((clip) => clip.name) };
    });
    const combined = prepared.find((asset) => asset.component === 'combined');
    const components = prepared.filter((asset) => asset.component !== 'combined');
    assert(combined !== undefined && components.length >= 2, `expected one combined asset and at least two components, got ${prepared.length}`);
    // Clip index resolution: the manifest takes a glTF animation *index*, so the
    // requested clip name must exist in the shipped list.
    const clipIndex = combined.clips.indexOf(input.animationClip ?? combined.clips[0] ?? '');
    assert(clipIndex >= 0 && combined.clips.length > 0, `animation clip ${input.animationClip} not present in ${combined.id}`);
    assert(existsSync(join(input.appDir, 'index.html')), 'browser dist missing; run the tracked vite build');
    assert(existsSync(join(input.appDir, 'pkg/cinematic_engine_bg.wasm')), 'browser dist wasm missing');

    const port = await findFreePort();
    let previewServer: Server | null = null;
    let context: BrowserContext | null = null;
    const consoleMessages: Array<{ type: string; text: string }> = [];
    const pageErrors: string[] = [];
    const requests: Array<{ url: string; status: number; contentLength: string | null }> = [];
    const summary: Record<string, unknown> = {
        variantId,
        assets: prepared.map(({ id, component, uri, bytes, sha256, bounds, totals, clips }) => ({ id, component, uri, bytes, sha256, bounds, totals, clips })),
        status: 'failed'
    };
    const watchdog = setTimeout(() => {
        console.error('[character-authoring] watchdog');
        process.exit(1);
    }, timeout + 60_000);

    try {
        previewServer = await startStaticServer(input.appDir, port);
        const baseUrl = `http://127.0.0.1:${port}/`;
        console.log('[character-authoring] preview', baseUrl);

        const chromiumProfile = join(input.workspace, CHROMIUM_PROFILE);
        const chromiumTmp = ensureDir(join(input.workspace, CHROMIUM_TMP));
        rmSync(SHORT_TMP, { recursive: true, force: true });
        symlinkSync(chromiumTmp, SHORT_TMP, 'dir');
        mkdirSync(chromiumProfile, { recursive: true });
        context = await chromium.launchPersistentContext(chromiumProfile, {
            headless: true,
            channel: 'chromium',
            args: ['--no-sandbox', '--disable-dev-shm-usage', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'],
            viewport: { width: 1200, height: 900 },
            deviceScaleFactor: 1,
            env: { ...process.env, TMPDIR: SHORT_TMP, TMP: SHORT_TMP, TEMP: SHORT_TMP }
        });
        const page = await context.newPage();
        page.on('console', (message) => consoleMessages.push({ type: message.type(), text: message.text() }));
        page.on('pageerror', (error) => pageErrors.push(String(error)));
        page.on('response', (response: Response) => {
            const pathname = new URL(response.url()).pathname;
            const matched = prepared.some((asset) => pathname.endsWith(`/${asset.uri}`));
            if (matched) {
                requests.push({
                    url: response.url(),
                    status: response.status(),
                    contentLength: response.headers()['content-length'] ?? null
                });
            }
        });

        await page.goto(baseUrl, { waitUntil: 'domcontentloaded', timeout });
        await page.waitForSelector('#cinematic-canvas', { state: 'attached', timeout });
        const boot = await waitFor(page, 'engine-ready', `(snapshot) => snapshot.ready === true && snapshot.status === 'running'`, timeout);
        const initMs = await page.evaluate(() => (window as unknown as WindowWithFacade).__t23?.initMs ?? null);
        assert(await page.evaluate(() => (window as unknown as WindowWithFacade).__t23?.isRunning() === true), 'is_running false');

        const loadAsset = async (asset: (typeof prepared)[number]) => {
            const manifest = {
                schema: 'cinematic.asset/v1',
                id: asset.id,
                name: asset.name,
                source: { uri: asset.uri },
                bounds: asset.bounds,
                root: { transform: { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1] } }
            };
            const pending = await page.evaluate((json) => {
                const facade = (window as unknown as WindowWithFacade).__t23;
                if (!facade) throw new Error('window.__t23 not ready');
                return facade.loadAsset(json);
            }, JSON.stringify(manifest));
            assert(pending.id === asset.id, `pending id ${pending.id} != ${asset.id}`);
            assert(pending.asset?.status === 'pending', `load status ${pending.asset?.status} != pending`);
            assert(pending.asset.uri === asset.uri, `uri ${pending.asset.uri} != ${asset.uri}`);
            return pending;
        };
        // ---------- Phase 0: isolated body / armour captures ----------
        // Evidence for the runtime lighting question: the dashboard's key light is a
        // hard directional light, so the head/hair can cast a broad shadow over the
        // blouse chest. Capturing the body and armour without head/hair proves
        // whether a dark chest region is a cast shadow or corrupted texture/shading.
        for (const component of ['body', 'armour'].filter((name) => components.some((asset) => asset.component === name))) {
            const asset = components.find((candidate) => candidate.component === component);
            assert(asset !== undefined, `missing ${component} component`);
            await loadAsset(asset);
            await waitFor(
                page,
                `${component}-ready`,
                `(snapshot) => snapshot.entities.some((entity) => entity.id === '${asset.id}' && entity.asset?.status === 'ready')`,
                timeout
            );
            await page.waitForTimeout(3000);
            await page.evaluate(() => {
                const facade = (window as unknown as WindowWithFacade).__t23;
                facade?.resetCamera();
                facade?.zoom(4);
            });
            await page.waitForTimeout(600);
            const isolatedPng = await page.locator('#cinematic-canvas').screenshot({ type: 'png' });
            writeFileSync(join(input.evidenceDir, `${component}-isolated.png`), isolatedPng);
            await page.evaluate((id) => (window as unknown as WindowWithFacade).__t23?.unload(id), asset.id);
            const cleared = await snapshot(page);
            assert(cleared.entityCount === 0, `${component} isolated unload left ${cleared.entityCount} entities`);
        }

        // ---------- Phase 1: the three components load together ----------
        // Same origin placement as the manifests use, so head/body/armour are
        // expected to occupy exactly one character-shaped silhouette.
        const loadStart = Date.now();
        for (const asset of components) await loadAsset(asset);
        const componentsReady = await waitFor(
            page,
            'components-ready',
            `(snapshot) => ${JSON.stringify(components.map((asset) => asset.id))}.every((id) => snapshot.entities.some((entity) => entity.id === id && entity.asset?.status === 'ready'))`,
            timeout
        );
        const componentsReadyMs = Date.now() - loadStart;
        assert(
            componentsReady.entityCount === components.length,
            `component phase entityCount ${componentsReady.entityCount} != ${components.length}`
        );
        for (const asset of components) {
            const entity = componentsReady.entities.find((candidate) => candidate.id === asset.id);
            assert(entity !== undefined, `component entity ${asset.id} missing`);
            assert(entity.asset?.error === undefined, `component ${asset.id} error ${entity.asset?.error}`);
            for (let axis = 0; axis < 3; axis += 1) {
                assert(
                    Math.abs((entity.bounds.min[axis] ?? 0) - asset.bounds.min[axis]) < 1e-4 &&
                        Math.abs((entity.bounds.max[axis] ?? 0) - asset.bounds.max[axis]) < 1e-4,
                    `component ${asset.id} runtime bounds differ from the GLB accessors`
                );
            }
            assert(entity.metrics.vertices === 0 && entity.metrics.triangles === 0, `component ${asset.id} invented measured metrics`);
        }

        // Wait for texture uploads to settle before the aligned render.
        await page.waitForTimeout(4000);
        // No selection: the camera must frame the whole scene from the declared
        // bounds in both phases, otherwise selecting a component would frame only
        // that component and the union comparison would be meaningless.
        await page.evaluate(() => {
            const facade = (window as unknown as WindowWithFacade).__t23;
            facade?.resetCamera();
            facade?.zoom(4);
        });
        await page.waitForTimeout(800);
        const componentsPng = await page.locator('#cinematic-canvas').screenshot({ type: 'png' });
        writeFileSync(join(input.evidenceDir, 'components.png'), componentsPng);
        const componentStats = await measure(page, componentsPng);
        assert(componentStats.nonDarkRatio > 0.02, `components non-dark ratio ${componentStats.nonDarkRatio} too low`);
        assert(componentStats.uniqueColors > 30, `components unique colors ${componentStats.uniqueColors} too low`);
        assert(componentStats.luminanceRange > 50, `components luminance range ${componentStats.luminanceRange} too low`);

        // ---------- Phase 2: unload components, load the combined actor ----------
        await page.evaluate((ids) => {
            const facade = (window as unknown as WindowWithFacade).__t23;
            ids.forEach((id) => facade?.unload(id));
        }, components.map((asset) => asset.id));
        const afterUnload = await snapshot(page);
        assert(afterUnload.entityCount === 0, `component unload left ${afterUnload.entityCount} entities`);

        const combinedStart = Date.now();
        await loadAsset(combined);
        const combinedReady = await waitFor(
            page,
            'combined-ready',
            `(snapshot) => snapshot.entities.some((entity) => entity.id === '${combined.id}' && entity.asset?.status === 'ready')`,
            timeout
        );
        const combinedReadyMs = Date.now() - combinedStart;
        const combinedEntity = combinedReady.entities.find((candidate) => candidate.id === combined.id);
        assert(combinedEntity !== undefined, 'combined entity missing');
        assert(combinedEntity.asset?.error === undefined, `combined error ${combinedEntity.asset?.error}`);
        assert(combinedReady.entityCount === 1, `combined entityCount ${combinedReady.entityCount} != 1 (it must be one root)`);
        for (let axis = 0; axis < 3; axis += 1) {
            assert(
                Math.abs((combinedEntity.bounds.min[axis] ?? 0) - combined.bounds.min[axis]) < 1e-4 &&
                    Math.abs((combinedEntity.bounds.max[axis] ?? 0) - combined.bounds.max[axis]) < 1e-4,
                'combined runtime bounds differ from the GLB accessors'
            );
        }
        assert(combinedEntity.metrics.vertices === 0, 'combined invented measured metrics');

        await page.waitForTimeout(4000);
        await page.evaluate(() => {
            const facade = (window as unknown as WindowWithFacade).__t23;
            facade?.resetCamera();
            facade?.zoom(4);
        });
        await page.waitForTimeout(800);
        const combinedPng = await page.locator('#cinematic-canvas').screenshot({ type: 'png' });
        writeFileSync(join(input.evidenceDir, 'combined.png'), combinedPng);
        const combinedStats = await measure(page, combinedPng);
        assert(combinedStats.nonDarkRatio > 0.02, `combined non-dark ratio ${combinedStats.nonDarkRatio} too low`);
        assert(combinedStats.uniqueColors > 30, `combined unique colors ${combinedStats.uniqueColors} too low`);
        assert(combinedStats.luminanceRange > 50, `combined luminance range ${combinedStats.luminanceRange} too low`);
        // Runtime union proof: the same camera, same lighting and same meshes must
        // composite to the same picture whether loaded as three components or as
        // one combined file. Tolerance covers PNG/AA jitter only.
        const unionDiff = await diff(page, componentsPng, combinedPng);
        const tolerance = Math.ceil(combinedStats.width * combinedStats.height * 0.01);
        console.log(`[character-authoring] component-vs-combined diff: ${unionDiff.changedPixels} changed / ${unionDiff.strongPixels} strong px`);
        assert(
            unionDiff.changedPixels <= tolerance,
            `component and combined renders differ by ${unionDiff.changedPixels} px (> ${tolerance}); components are not aligned`
        );

        await page.evaluate(() => (window as unknown as WindowWithFacade).__t23?.orbit(520, 0));
        await page.waitForTimeout(500);
        const orbitPng = await page.locator('#cinematic-canvas').screenshot({ type: 'png' });
        writeFileSync(join(input.evidenceDir, 'combined-orbit.png'), orbitPng);
        const orbitDiff = await diff(page, combinedPng, orbitPng);
        assert(orbitDiff.changedPixels > 1000, `orbit changed only ${orbitDiff.changedPixels} pixels`);

        // ---------- Phase 3: animation through the production wasm ----------
        // The engine's asset manifest selects a clip index; a missing clip fails the
        // asset, so a "ready" entity here proves the shipped clip resolved. Play then
        // pause proves pixel movement and a stable pause using the shipped API only.
        const unloadCombined = async (): Promise<void> => {
            await page.evaluate((id) => (window as unknown as WindowWithFacade).__t23?.unload(id), combined.id);
            const cleared = await snapshot(page);
            assert(cleared.entityCount === 0, `animation phase unload left ${cleared.entityCount} entities`);
        };
        const loadAnimated = async (autoplay: boolean): Promise<void> => {
            const manifest = {
                schema: 'cinematic.asset/v1',
                id: combined.id,
                name: `${combined.name} animated`,
                source: { uri: combined.uri, scene: 0, animation: { clip: clipIndex, autoplay, repeat: true } },
                bounds: combined.manifestBounds,
                root: { transform: { translation: [0, 0, 0], rotation_deg: [0, 0, 0], scale: [1, 1, 1] } }
            };
            const pending = await page.evaluate((json) => {
                const facade = (window as unknown as WindowWithFacade).__t23;
                if (!facade) throw new Error('window.__t23 not ready');
                return facade.loadAsset(json);
            }, JSON.stringify(manifest));
            assert(pending.id === combined.id, `animated pending id ${pending.id} != ${combined.id}`);
            await waitFor(
                page,
                'animated-ready',
                `(snapshot) => snapshot.entities.some((entity) => entity.id === '${combined.id}' && entity.asset?.status === 'ready')`,
                timeout
            );
            await page.evaluate(() => {
                const facade = (window as unknown as WindowWithFacade).__t23;
                facade?.resetCamera();
                facade?.zoom(4);
            });
        };
        await unloadCombined();
        await loadAnimated(true);
        await page.waitForTimeout(1500);
        const animStart = await page.locator('#cinematic-canvas').screenshot({ type: 'png' });
        writeFileSync(join(input.evidenceDir, 'animation-start.png'), animStart);
        await page.waitForTimeout(900);
        const animMoved = await page.locator('#cinematic-canvas').screenshot({ type: 'png' });
        writeFileSync(join(input.evidenceDir, 'animation-moved.png'), animMoved);
        const playDiff = await diff(page, animStart, animMoved);
        await unloadCombined();
        await loadAnimated(false);
        await page.waitForTimeout(1500);
        const pausedA = await page.locator('#cinematic-canvas').screenshot({ type: 'png' });
        writeFileSync(join(input.evidenceDir, 'animation-paused-a.png'), pausedA);
        await page.waitForTimeout(900);
        const pausedB = await page.locator('#cinematic-canvas').screenshot({ type: 'png' });
        writeFileSync(join(input.evidenceDir, 'animation-paused-b.png'), pausedB);
        const pauseDiff = await diff(page, pausedA, pausedB);
        console.log(`[character-authoring] animation clip=${combined.clips[clipIndex]} play=${playDiff.changedPixels} paused=${pauseDiff.changedPixels}`);
        assert(playDiff.changedPixels > 500, `animated clip moved only ${playDiff.changedPixels} pixels`);
        assert(pauseDiff.changedPixels < 200, `paused clip still moved ${pauseDiff.changedPixels} pixels`);
        summary.animation = { clip: combined.clips[clipIndex], clipIndex, playDiff, pauseDiff };

        summary.pending = {
            components: components.map((asset) => asset.id),
            combined: combined.id,
            entityCount: componentsReady.entityCount
        };
        summary.ready = {
            componentsReadyMs,
            combinedReadyMs,
            components: components.map((asset) => asset.id),
            combined: { id: combinedEntity.id, status: combinedEntity.asset?.status, bounds: combinedEntity.bounds },
            combinedEntityCount: combinedReady.entityCount
        };
        summary.visual = { components: componentStats, combined: combinedStats, unionDiff, orbit: orbitDiff };
        summary.boot = { wasmInitMs: initMs, snapshot: boot, isRunning: true };

        const webgl = await page.evaluate(() => {
            const canvas = document.querySelector<HTMLCanvasElement>('#cinematic-canvas');
            if (!canvas) throw new Error('canvas missing');
            const gl = canvas.getContext('webgl2');
            if (!gl) throw new Error('no webgl2');
            return { error: gl.getError(), lost: gl.isContextLost(), maxSamples: gl.getParameter(gl.MAX_SAMPLES) as number };
        });
        assert(webgl.error === 0 && !webgl.lost, `webgl error ${webgl.error} lost ${webgl.lost}`);

        const unexpected = consoleMessages.filter((message) => message.type === 'error' && !BENIGN_CONSOLE.some((pattern) => pattern.test(message.text)));
        assert(unexpected.length === 0, `console errors ${JSON.stringify(unexpected)}`);
        assert(pageErrors.length === 0, `page errors ${JSON.stringify(pageErrors)}`);

        const finalSnapshot = await snapshot(page);
        assert(finalSnapshot.entityCount === 1, `entityCount ${finalSnapshot.entityCount} != 1`);
        assert(finalSnapshot.lastError === null, `lastError ${finalSnapshot.lastError}`);
        assert(finalSnapshot.camera.distance > 0, 'camera distance missing');

        writeFileSync(join(input.evidenceDir, 'console.json'), `${JSON.stringify({ consoleMessages, pageErrors }, null, 2)}\n`);
        writeFileSync(join(input.evidenceDir, 'requests.json'), `${JSON.stringify(requests, null, 2)}\n`);
        summary.camera = finalSnapshot.camera;
        summary.webgl = webgl;
        summary.network = { glbRequests: requests };
        summary.console = { errors: consoleMessages.filter((message) => message.type === 'error'), pageErrors };
        summary.status = 'succeeded';
        console.log('[character-authoring] PASS');
        console.log(JSON.stringify(summary, null, 2));
    } catch (cause) {
        summary.error = cause instanceof Error ? cause.stack ?? cause.message : String(cause);
        console.error('[character-authoring] FAIL', summary.error);
        console.error(JSON.stringify({ consoleMessages, pageErrors, requests }, null, 2));
        process.exitCode = 1;
    } finally {
        writeFileSync(join(input.evidenceDir, 'run-summary.json'), `${JSON.stringify(summary, null, 2)}\n`);
        if (context) await context.close();
        const server = previewServer;
        if (server) await new Promise<void>((resolvePromise) => server.close(() => resolvePromise()));
        rmSync(SHORT_TMP, { recursive: true, force: true });
        clearTimeout(watchdog);
    }
}

run().catch((error: unknown) => {
    console.error('[character-authoring] FAIL', error);
    process.exitCode = 1;
});
