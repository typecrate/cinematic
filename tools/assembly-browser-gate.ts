/**
 * Real-browser acceptance gate for `cinematic.assembly/v1` (T35).
 *
 * Invocation (repo runner policy — never raw node/tsx/ts-node):
 *   yarn vite-node tools/assembly-browser-gate.ts
 *   CINEMATIC_GATE_TIMEOUT_MS=180000 yarn vite-node tools/assembly-browser-gate.ts
 *
 * What it proves against the REAL wasm runtime + Bevy + WebGL2/SwiftShader:
 *   1. ONE request per GLB URI while a 5-leaf assembly (four BoomBox instances +
 *      one RiggedFigure) is loaded, and still one request after unload/reload
 *      (registered library definitions retain the source handles).
 *   2. Four same-source instances and one assembly root: snapshot has exactly one
 *      entity/model, five resolved leaf components, and measured instance metrics
 *      exactly equal to four BoomBox leaves plus one figure leaf.
 *   3. Independent animation: a paused figure is pixel-identical across elapsed
 *      frames; playing it changes pixels; a paused seek changes the pose; and
 *      animation commands do NOT bump catalogRevision (no scene respawn).
 *   4. Unload removes the single root; reload restores it with fresh pending ->
 *      ready leaf statuses, without another GLB request.
 *
 * The fixture page is tools/assembly-gate/ (hidden: nothing is added to the
 * dashboard catalog). Start Vite from source so the page and public/pkg build
 * artifacts are served exactly as in development. No test stubs touch rendering.
 *
 * T41 extensions add: command-time warnings, failure paths (missing URI, unknown
 * id, bad scene, bad authored clip), same-tick unload+reload retry for an assembly
 * source and a legacy asset row (deliberate first-request 404s), unload during a
 * pending delayed fetch, two independent-group figures proven per canvas half, and
 * a staggered-readiness shared group compared against a single-figure reference.
 * T48 adds the pre-ready command paths: load + invalid-clip / no-player command in
 * the same JS tick must end ready with a warning, while an authored bad clip still
 * fails at spawn.
 *
 * Evidence (screenshots + JSON report) is written under Temp/t48/gate/.
 */
import { chromium, type Browser, type Page } from 'playwright';
import { createServer, type ViteDevServer } from 'vite';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { inflateSync } from 'node:zlib';

const packageRoot = dirname(dirname(fileURLToPath(import.meta.url)));
const gateDir = join(packageRoot, 'tools', 'assembly-gate');
const publicDir = join(packageRoot, 'public');
const evidenceDir = join(packageRoot, 'Temp', 't48', 'gate');
const timeoutMs = Number(process.env.CINEMATIC_GATE_TIMEOUT_MS ?? 180_000);

const BOOMBOX_URI = 'assets/fixtures/BoomBox.glb';
const FIGURE_URI = 'assets/fixtures/RiggedFigure.glb';
const ASSEMBLY_ID = 'gate.assembly';
const LEAF_KEYS = [
    'boombox-a',
    'boombox-b',
    'boombox-c',
    'boombox-d',
    'figure'
];

// T41 failure/recovery fixture URIs. `gate/retry-*.glb` fail the FIRST request and
// succeed afterwards; `gate/slow.glb` serves the same RiggedFigure bytes after a
// 900 ms delay so one shared-group leaf becomes ready later than the other.
const RETRY_ASSEMBLY_ID = 'gate.retry-assembly';
const RETRY_ASSEMBLY_URI = 'gate/retry-assembly.glb';
const RETRY_LEGACY_ID = 'gate.retry-legacy';
const RETRY_LEGACY_URI = 'gate/retry-legacy.glb';
const SLOW_ASSEMBLY_ID = 'gate.slow-unload-assembly';
const SLOW_URI = 'gate/slow-unload.glb';
const PRE_READY_CLIP_ID = 'gate.pre-ready-clip';
const PRE_READY_CLIP_URI = 'gate/slow-warning.glb';
const PRE_READY_NO_PLAYER_ID = 'gate.pre-ready-no-player';
const MISSING_ASSEMBLY_ID = 'gate.missing-assembly';
const MISSING_URI = 'assets/fixtures/does-not-exist.glb';
const MISSING_PLAYER_WARNING =
    'animation requested but the imported scene has no AnimationPlayer';

const CHROMIUM_ARGS = [
    '--no-sandbox',
    '--disable-dev-shm-usage',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader'
];

function assert(condition: unknown, message: string): asserts condition {
    if (!condition) throw new Error(message);
}

// Vite middleware for the gate-only fixture URLs. Shipped public assets are never
// modified: the retry/slow URLs stream the existing RiggedFigure bytes.
function gateAssetsPlugin() {
    const figurePath = join(publicDir, 'assets', 'fixtures', 'RiggedFigure.glb');
    const attempts = new Map<string, number>();
    return {
        name: 'assembly-gate-assets',
        configureServer(server: ViteDevServer) {
            server.middlewares.use((request, response, next) => {
                const url = (request.url ?? '').split('?')[0] ?? '';
                if (!url.startsWith('/gate/')) {
                    next();
                    return;
                }
                const count = (attempts.get(url) ?? 0) + 1;
                attempts.set(url, count);
                const body = readFileSync(figurePath);
                const respond = () => {
                    response.statusCode = 200;
                    response.setHeader('Content-Type', 'model/gltf-binary');
                    response.setHeader('Content-Length', String(body.byteLength));
                    response.end(body);
                };
                // The first fetch of each retry URI is a deliberate 404; the second
                // must be issued by the runtime after a FRESH registration (T41).
                if (
                    (url === `/${RETRY_ASSEMBLY_URI}` || url === `/${RETRY_LEGACY_URI}`) &&
                    count === 1
                ) {
                    response.statusCode = 404;
                    response.end('assembly gate: first request is a deliberate 404');
                    return;
                }
                if (
                    url === `/${SLOW_URI}` ||
                    url === `/${PRE_READY_CLIP_URI}` ||
                    url === '/gate/slow.glb'
                ) {
                    setTimeout(respond, 900);
                    return;
                }
                respond();
            });
        }
    };
}

// ---------------------------------------------------------------- PNG pixels
// Minimal deterministic PNG decoder (8-bit RGB/RGBA, non-interlaced) so paused
// frame equality is asserted on exact pixels without an undeclared dependency.
interface Raster {
    width: number;
    height: number;
    /** RGBA, 4 bytes per pixel. */
    pixels: Uint8Array;
}

function byteAt(buffer: Buffer, index: number): number {
    const value = buffer[index];
    if (value === undefined) throw new Error(`PNG byte ${index} is out of range`);
    return value;
}

function paeth(a: number, b: number, c: number): number {
    const p = a + b - c;
    const pa = Math.abs(p - a);
    const pb = Math.abs(p - b);
    const pc = Math.abs(p - c);
    return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

function decodePng(buffer: Buffer): Raster {
    assert(buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), 'not a PNG');
    let offset = 8;
    let width = 0;
    let height = 0;
    let bitDepth = 0;
    let colorType = 0;
    const idat: Buffer[] = [];
    while (offset < buffer.length) {
        const length = buffer.readUInt32BE(offset);
        const type = buffer.subarray(offset + 4, offset + 8).toString('ascii');
        const data = buffer.subarray(offset + 8, offset + 8 + length);
        offset += 12 + length;
        if (type === 'IHDR') {
            width = data.readUInt32BE(0);
            height = data.readUInt32BE(4);
            bitDepth = byteAt(data, 8);
            colorType = byteAt(data, 9);
            assert(bitDepth === 8, `unexpected PNG bit depth ${bitDepth}`);
            assert(colorType === 2 || colorType === 6, `unexpected PNG color type ${colorType}`);
            assert(data[12] === 0, 'interlaced PNGs are not supported by this gate');
        } else if (type === 'IDAT') {
            idat.push(Buffer.from(data));
        } else if (type === 'IEND') {
            break;
        }
    }
    const channels = colorType === 6 ? 4 : 3;
    const stride = width * channels;
    const raw = inflateSync(Buffer.concat(idat));
    const out = Buffer.alloc(stride * height);
    let rawOffset = 0;
    for (let y = 0; y < height; y += 1) {
        const filter = byteAt(raw, rawOffset);
        rawOffset += 1;
        const rowStart = y * stride;
        for (let x = 0; x < stride; x += 1) {
            const source = byteAt(raw, rawOffset + x);
            const left = x >= channels ? byteAt(out, rowStart + x - channels) : 0;
            const up = y > 0 ? byteAt(out, rowStart - stride + x) : 0;
            const upLeft =
                y > 0 && x >= channels ? byteAt(out, rowStart - stride + x - channels) : 0;
            let value: number;
            switch (filter) {
                case 0:
                    value = source;
                    break;
                case 1:
                    value = source + left;
                    break;
                case 2:
                    value = source + up;
                    break;
                case 3:
                    value = source + ((left + up) >> 1);
                    break;
                case 4:
                    value = source + paeth(left, up, upLeft);
                    break;
                default:
                    throw new Error(`unsupported PNG filter ${filter}`);
            }
            out[rowStart + x] = value & 0xff;
        }
        rawOffset += stride;
    }
    const pixels = new Uint8Array(width * height * 4);
    for (let index = 0; index < width * height; index += 1) {
        const source = index * channels;
        const target = index * 4;
        pixels[target] = byteAt(out, source);
        pixels[target + 1] = byteAt(out, source + 1);
        pixels[target + 2] = byteAt(out, source + 2);
        pixels[target + 3] = channels === 4 ? byteAt(out, source + 3) : 255;
    }
    return { width, height, pixels };
}

function diffRasters(a: Raster, b: Raster): { changed: number; total: number; ratio: number } {
    assert(a.width === b.width && a.height === b.height, 'screenshot sizes differ');
    let changed = 0;
    const total = a.width * a.height;
    for (let index = 0; index < total; index += 1) {
        const offset = index * 4;
        if (
            a.pixels[offset] !== b.pixels[offset] ||
            a.pixels[offset + 1] !== b.pixels[offset + 1] ||
            a.pixels[offset + 2] !== b.pixels[offset + 2]
        ) {
            changed += 1;
        }
    }
    return { changed, total, ratio: changed / total };
}

// ---------------------------------------------------------------- snapshot
interface SnapshotComponent {
    key: string;
    assetId: string;
    uri: string;
    group: string | null;
    status: string;
    error: string | null;
    warning?: string | null;
    animation: {
        clip: number | null;
        play: boolean;
        repeat: boolean;
        speed: number;
        time: number | null;
        generation: number;
    };
    measured?: {
        vertices: number;
        triangles: number;
        images: number;
        textureBytes: number;
    };
}

interface SnapshotEntity {
    id: string;
    kind: string;
    controllable: boolean;
    asset?: { uri: string; status: string; error?: string | null };
    metrics: { vertices: number; triangles: number; parts: number };
    parts: unknown[];
    assembly?: {
        definitionId: string;
        generation: number;
        status: string;
        componentCount: number;
        components: SnapshotComponent[];
        clips: number[];
        measured?: {
            vertices: number;
            triangles: number;
            images: number;
            textureBytes: number;
        };
    };
}

interface Snapshot {
    schema: string;
    ready: boolean;
    revision: number;
    catalogRevision: number;
    entityCount: number;
    entities: SnapshotEntity[];
    models: { id: string; vertices: number; triangles: number; parts: number }[];
}

function snapshotEntity(snapshot: Snapshot, id: string): SnapshotEntity | undefined {
    return snapshot.entities.find((entity) => entity.id === id);
}

function componentOf(snapshot: Snapshot, id: string, key: string): SnapshotComponent | undefined {
    return snapshotEntity(snapshot, id)?.assembly?.components.find(
        (component) => component.key === key
    );
}

// Pixel delta restricted to a horizontal band; used to prove per-half figure
// independence (a paused figure's half must not change while its neighbor plays).
function diffRasterRegion(
    a: Raster,
    b: Raster,
    fromX: number,
    toX: number
): { changed: number; total: number; ratio: number } {
    assert(a.width === b.width && a.height === b.height, 'screenshot sizes differ');
    let changed = 0;
    let total = 0;
    for (let y = 0; y < a.height; y += 1) {
        for (let x = fromX; x < toX; x += 1) {
            total += 1;
            const offset = (y * a.width + x) * 4;
            if (
                a.pixels[offset] !== b.pixels[offset] ||
                a.pixels[offset + 1] !== b.pixels[offset + 1] ||
                a.pixels[offset + 2] !== b.pixels[offset + 2]
            ) {
                changed += 1;
            }
        }
    }
    return { changed, total, ratio: changed / total };
}

async function readSnapshot(page: Page): Promise<Snapshot> {
    const json = await page.evaluate(() => window.assemblyGate?.snapshot() ?? '{}');
    return JSON.parse(json) as Snapshot;
}

async function waitFor(
    page: Page,
    label: string,
    predicate: (snapshot: Snapshot) => boolean
): Promise<Snapshot> {
    const started = Date.now();
    let last: Snapshot | null = null;
    while (Date.now() - started < timeoutMs) {
        last = await readSnapshot(page);
        if (predicate(last)) return last;
        await page.waitForTimeout(150);
    }
    throw new Error(`timed out waiting for ${label}; last snapshot: ${JSON.stringify(last)}`);
}

async function shot(page: Page, name: string): Promise<Raster> {
    const png = await page.locator('#cinematic-canvas').screenshot({ path: join(evidenceDir, `${name}.png`) });
    return decodePng(png);
}

// ---------------------------------------------------------------- main
async function main(): Promise<void> {
    mkdirSync(evidenceDir, { recursive: true });
    const report: Record<string, unknown> = {};
    let server: ViteDevServer | null = null;
    let browser: Browser | null = null;
    try {
        server = await createServer({
            configFile: false,
            root: gateDir,
            publicDir,
            base: '/',
            logLevel: 'warn',
            plugins: [gateAssetsPlugin()],
            server: { host: '127.0.0.1', port: 0, strictPort: false }
        });
        await server.listen();
        const address = server.httpServer?.address();
        assert(address && typeof address === 'object', 'Vite server did not expose a port');
        const url = `http://127.0.0.1:${address.port}/`;

        browser = await chromium.launch({ args: CHROMIUM_ARGS, headless: true });
        const page = await browser.newPage({ viewport: { width: 960, height: 720 } });
        const requests: string[] = [];
        const pageErrors: string[] = [];
        const expectedFailures: string[] = [];
        page.on('request', (request) => requests.push(request.url()));
        page.on('pageerror', (error) => pageErrors.push(String(error)));
        page.on('console', (message) => {
            if (message.type() !== 'error') return;
            // The gate deliberately serves four 404s (two retry first-attempts and
            // two missing-URI loads). Chromium logs each fetch failure as a console
            // error; every OTHER console error still fails the gate.
            const url = message.location().url ?? '';
            const deliberate =
                message.text().includes('status of 404') &&
                [RETRY_ASSEMBLY_URI, RETRY_LEGACY_URI, MISSING_URI].some((uri) =>
                    url.endsWith(`/${uri}`)
                );
            if (deliberate) {
                expectedFailures.push(url);
                return;
            }
            pageErrors.push(message.text());
        });

        await page.goto(url, { waitUntil: 'domcontentloaded', timeout: timeoutMs });
        await page.waitForFunction(() => typeof window.assemblyGate !== 'undefined', undefined, {
            timeout: timeoutMs
        });
        console.log(`[gate] page ready at ${url}`);

        // First Bevy frame: snapshot.ready only flips after a completed frame.
        await waitFor(page, 'engine first frame', (snapshot) => snapshot.ready === true);

        const summary = await page.evaluate(() => window.assemblyGate?.load() ?? '');
        // The wasm facade returns the entity summary (same shape as snapshots);
        // its root `id` is the runtime handle.
        const summaryId = (JSON.parse(summary) as { id?: string }).id;
        assert(summaryId === ASSEMBLY_ID, `load_assembly_json returned ${summary}`);

        const ready = await waitFor(
            page,
            'assembly ready',
            (snapshot) => snapshot.entities[0]?.assembly?.status === 'ready'
        );
        const entity = ready.entities[0];
        assert(entity !== undefined, 'assembly entity missing');
        assert(ready.entities.length === 1, `expected one assembly root, got ${ready.entities.length}`);
        assert(ready.models.length === 1, `expected one model row, got ${ready.models.length}`);
        assert(entity.id === ASSEMBLY_ID, `entity id ${entity.id}`);
        assert(entity.kind === 'assembly', `entity kind ${entity.kind}`);
        assert(entity.parts.length === 0, 'assembly root must not have generated parts');
        const assembly = entity.assembly;
        assert(assembly !== undefined, 'assembly row missing');
        assert(assembly.definitionId === ASSEMBLY_ID, `definition ${assembly.definitionId}`);
        assert(assembly.componentCount === 5, `component count ${assembly.componentCount}`);
        assert(assembly.components.length === 5, `component rows ${assembly.components.length}`);
        assert(
            assembly.components.every((component) => component.status === 'ready'),
            `leaf statuses ${JSON.stringify(assembly.components.map((component) => component.status))}`
        );
        assert(
            JSON.stringify(assembly.components.map((component) => component.key)) ===
                JSON.stringify(LEAF_KEYS),
            `leaf keys ${JSON.stringify(assembly.components.map((component) => component.key))}`
        );
        const boomboxes = assembly.components.filter((component) => component.uri === BOOMBOX_URI);
        assert(boomboxes.length === 4, `expected four BoomBox leaves, got ${boomboxes.length}`);
        const measured = assembly.measured;
        assert(measured !== undefined, 'assembly measured metrics missing');
        const figureMeasured = assembly.components.find((component) => component.key === 'figure')?.measured;
        const boomboxMeasured = boomboxes[0]?.measured;
        assert(figureMeasured !== undefined && boomboxMeasured !== undefined, 'per-leaf measured missing');
        report.measured = {
            boombox: boomboxMeasured,
            figure: figureMeasured,
            instance: measured
        };
        console.log(`[gate] measured metrics ${JSON.stringify(report.measured)}`);
        // Exact measured source facts of the shipped fixtures (captured from a
        // real SwiftShader run, then pinned): the check fails loudly if the GLB
        // files or the measurement pass change.
        assert(
            boomboxMeasured.vertices === 3575 &&
                boomboxMeasured.triangles === 6036 &&
                boomboxMeasured.images === 4 &&
                boomboxMeasured.textureBytes === 67_108_864,
            `BoomBox measured ${JSON.stringify(boomboxMeasured)}`
        );
        assert(
            figureMeasured.vertices === 370 &&
                figureMeasured.triangles === 256 &&
                figureMeasured.images === 0 &&
                figureMeasured.textureBytes === 0,
            `RiggedFigure measured ${JSON.stringify(figureMeasured)}`
        );
        assert(
            measured.vertices === 14_670 &&
                measured.triangles === 24_400 &&
                measured.images === 16 &&
                measured.textureBytes === 268_435_456,
            `assembly measured ${JSON.stringify(measured)}`
        );

        // Four real instances + one figure, counted by measured aggregation.
        assert(
            measured.vertices ===
                boomboxMeasured.vertices * 4 + figureMeasured.vertices,
            `instance vertices ${measured.vertices} != 4*${boomboxMeasured.vertices}+${figureMeasured.vertices}`
        );
        assert(
            measured.triangles ===
                boomboxMeasured.triangles * 4 + figureMeasured.triangles,
            `instance triangles ${measured.triangles}`
        );
        assert(
            measured.images === boomboxMeasured.images * 4 + figureMeasured.images,
            `instance images ${measured.images}`
        );
        assert(
            measured.textureBytes ===
                boomboxMeasured.textureBytes * 4 + figureMeasured.textureBytes,
            `instance texture bytes ${measured.textureBytes}`
        );
        // The animated figure is the only leaf with a clip; the four BoomBox
        // instances have no clip/player, so a moving frame is the figure alone.
        const figure = assembly.components.find((component) => component.key === 'figure');
        assert(figure?.group === 'figure', `figure group ${figure?.group}`);
        assert(figure.animation.clip === 0, `figure clip ${figure.animation.clip}`);
        assert(figure.animation.play === false, 'figure must start paused');
        // `clip` is omitted from snapshot JSON when None (the additive field uses
        // skip_serializing_if); accept null/undefined as "no clip selected".
        assert(
            boomboxes.every(
                (component) =>
                    component.animation.clip === null || component.animation.clip === undefined
            ),
            'BoomBox leaves must have no animation clip'
        );

        // Exactly one request per URI while the assembly is live.
        const count = (uri: string) => requests.filter((request) => request.endsWith(`/${uri}`)).length;
        assert(count(BOOMBOX_URI) === 1, `BoomBox requests ${count(BOOMBOX_URI)} != 1`);
        assert(count(FIGURE_URI) === 1, `RiggedFigure requests ${count(FIGURE_URI)} != 1`);

        // --- unrelated catalog change: incremental, source-cached ---------------
        // Load the BoomBox fixture as an unrelated legacy asset row. The assembly
        // root/generation/status and its desired animation must survive untouched,
        // and the already-loaded BoomBox source must be reused (no second request).
        const assemblyGeneration = assembly.generation;
        const legacyId = await page.evaluate(() => window.assemblyGate?.loadLegacyAsset() ?? '');
        const legacyParsed = JSON.parse(legacyId) as { id?: string };
        assert(legacyParsed.id === 'gate.boombox', `legacy asset id ${legacyId}`);
        const withLegacy = await waitFor(
            page,
            'legacy asset ready',
            (snapshot) =>
                snapshot.entities.length === 2 &&
                snapshot.entities.some(
                    (entry) => entry.id === 'gate.boombox' && entry.asset?.status === 'ready'
                )
        );
        assert(
            withLegacy.catalogRevision > ready.catalogRevision,
            'legacy asset registration did not bump catalogRevision'
        );
        const assemblyWithLegacy = withLegacy.entities.find((entry) => entry.id === ASSEMBLY_ID)?.assembly;
        assert(assemblyWithLegacy !== undefined, 'assembly row vanished on unrelated catalog change');
        assert(
            assemblyWithLegacy.generation === assemblyGeneration,
            `assembly generation changed on unrelated catalog change: ${assemblyGeneration} -> ${assemblyWithLegacy.generation}`
        );
        assert(
            assemblyWithLegacy.status === 'ready' &&
                assemblyWithLegacy.components.every((component) => component.status === 'ready'),
            'assembly status changed on unrelated catalog change'
        );
        const figureBefore = assemblyWithLegacy.components.find((component) => component.key === 'figure');
        assert(
            figureBefore?.animation.play === false && figureBefore.animation.clip === 0,
            'assembly desired animation changed on unrelated catalog change'
        );
        assert(
            count(BOOMBOX_URI) === 1,
            `BoomBox requests after unrelated asset load ${count(BOOMBOX_URI)} != 1`
        );
        await page.evaluate(() => window.assemblyGate?.unloadLegacyAsset());
        await waitFor(
            page,
            'legacy asset unload',
            (snapshot) =>
                snapshot.entities.length === 1 &&
                snapshot.entities[0]?.assembly?.status === 'ready'
        );
        assert(
            count(BOOMBOX_URI) === 1,
            `BoomBox requests after legacy unload ${count(BOOMBOX_URI)} != 1`
        );

        // --- pixel proof: paused figure is frozen, playing/seek changes it -----
        // Baseline AFTER the unrelated catalog change: commands must not move it.
        const catalogRevision = (await readSnapshot(page)).catalogRevision;
        await page.evaluate(() =>
            window.assemblyGate?.animate({ group: 'figure', play: false, time: 0 })
        );
        await page.waitForTimeout(250);
        const pausedA = await shot(page, '01-paused-a');
        await page.waitForTimeout(700);
        const pausedB = await shot(page, '02-paused-b');
        const pausedDiff = diffRasters(pausedA, pausedB);
        assert(
            pausedDiff.changed === 0,
            `paused frames changed ${pausedDiff.changed}/${pausedDiff.total} pixels (expected 0)`
        );

        await page.evaluate(() =>
            window.assemblyGate?.animate({ group: 'figure', play: true, time: 0, speed: 1 })
        );
        await page.waitForTimeout(220);
        const movingA = await shot(page, '03-moving-a');
        await page.waitForTimeout(600);
        await shot(page, '04-moving-b');
        // Compare against the paused start pose, not against a second moving
        // frame: the RiggedFigure clip's stride period is ~0.6 s, so two moving
        // captures 0.6 s apart can land on nearly the same phase. The paused start
        // pose is fixed and must differ once the clip is playing.
        const movingDiff = diffRasters(pausedA, movingA);
        assert(
            movingDiff.ratio > 0.001,
            `playing pose changed only ${movingDiff.changed}/${movingDiff.total} pixels from pause`
        );

        await page.evaluate(() =>
            window.assemblyGate?.animate({ group: 'figure', play: false, time: 0 })
        );
        await page.waitForTimeout(250);
        const seekZero = await shot(page, '05-seek-0');
        await page.evaluate(() =>
            window.assemblyGate?.animate({ group: 'figure', play: false, time: 1 })
        );
        await page.waitForTimeout(250);
        const seekOne = await shot(page, '06-seek-1');
        const seekDiff = diffRasters(seekZero, seekOne);
        assert(
            seekDiff.ratio > 0.001,
            `paused seek changed only ${seekDiff.changed}/${seekDiff.total} pixels`
        );

        const afterCommands = await readSnapshot(page);
        assert(
            afterCommands.catalogRevision === catalogRevision,
            `animation commands changed catalogRevision ${catalogRevision} -> ${afterCommands.catalogRevision}`
        );
        const figureAfterSeek = afterCommands.entities[0]?.assembly?.components.find(
            (component) => component.key === 'figure'
        );
        assert(figureAfterSeek?.animation.time === 1, `desired figure time ${figureAfterSeek?.animation.time}`);
        assert(figureAfterSeek.animation.play === false, 'figure must be paused after seek');
        // Each time-carrying command bumps the seek generation: 4 commands above.
        assert(
            figureAfterSeek.animation.generation === 4,
            `seek generation ${figureAfterSeek.animation.generation}`
        );

        // --- unload / reload: fresh statuses, no extra GLB request --------------
        await page.evaluate(() => window.assemblyGate?.unload());
        const unloaded = await waitFor(page, 'assembly unload', (snapshot) => snapshot.entities.length === 0);
        assert(unloaded.models.length === 0, 'model row survived unload');
        assert(unloaded.catalogRevision > catalogRevision, 'unload must bump catalogRevision');

        const reloadedSummary = await page.evaluate(() => window.assemblyGate?.load() ?? '');
        const reloadedId = (JSON.parse(reloadedSummary) as { id?: string }).id;
        assert(reloadedId === ASSEMBLY_ID, `reload returned ${reloadedSummary}`);
        const reloaded = await waitFor(
            page,
            'assembly reload ready',
            (snapshot) =>
                snapshot.entities.length === 1 && snapshot.entities[0]?.assembly?.status === 'ready'
        );
        const reloadedAssembly = reloaded.entities[0]?.assembly;
        assert(reloadedAssembly !== undefined, 'reloaded assembly row missing');
        assert(
            reloadedAssembly.generation > (assembly?.generation ?? 0),
            `reload generation ${reloadedAssembly.generation} did not advance`
        );
        assert(
            reloadedAssembly.components.every((component) => component.status === 'ready'),
            'reloaded leaves not ready'
        );
        assert(
            reloadedAssembly.components.find((component) => component.key === 'figure')?.animation.play === false,
            'reloaded figure must start from the authored paused group state'
        );
        assert(count(BOOMBOX_URI) === 1, `BoomBox requests after reload ${count(BOOMBOX_URI)} != 1`);
        assert(count(FIGURE_URI) === 1, `RiggedFigure requests after reload ${count(FIGURE_URI)} != 1`);
        assert(
            reloaded.entities.length === 1,
            `reload produced ${reloaded.entities.length} roots`
        );

        // ============ T41: warnings, failure paths, retry recovery, groups ========
        // The original single-animated-leaf flow above is complete and `gate.assembly`
        // is loaded/ready. First pin command-time warnings on its live leaves.

        // BoomBox leaves have no AnimationPlayer. A clip command there must surface a
        // warning while readiness stays ready (T39 finding 5).
        await page.evaluate(
            (id) => window.assemblyGate?.command(id, { component: 'boombox-a', clip: 0 }),
            ASSEMBLY_ID
        );
        const noPlayer = await waitFor(
            page,
            'no-player command warning',
            (snapshot) =>
                componentOf(snapshot, ASSEMBLY_ID, 'boombox-a')?.warning ===
                MISSING_PLAYER_WARNING
        );
        const noPlayerLeaf = componentOf(noPlayer, ASSEMBLY_ID, 'boombox-a');
        assert(noPlayerLeaf?.status === 'ready', `no-player leaf status ${noPlayerLeaf?.status}`);
        assert(
            noPlayerLeaf.error === undefined || noPlayerLeaf.error === null,
            'a warning must not be recorded as an error'
        );

        // A command-time clip outside the source's table cannot apply; it must be a
        // warning, and a later applicable clip command clears it (not sticky).
        await page.evaluate(
            (id) => window.assemblyGate?.command(id, { group: 'figure', clip: 9 }),
            ASSEMBLY_ID
        );
        const clipWarning = await waitFor(
            page,
            'command-time clip warning',
            (snapshot) =>
                componentOf(snapshot, ASSEMBLY_ID, 'figure')?.warning ===
                `animation clip 9 is missing from ${FIGURE_URI}`
        );
        assert(
            componentOf(clipWarning, ASSEMBLY_ID, 'figure')?.status === 'ready',
            'a command-time clip warning must not change readiness'
        );
        await page.evaluate(
            (id) => window.assemblyGate?.command(id, { group: 'figure', clip: 0 }),
            ASSEMBLY_ID
        );
        await waitFor(page, 'warning cleared by applicable clip', (snapshot) => {
            const figureLeaf = componentOf(snapshot, ASSEMBLY_ID, 'figure');
            return figureLeaf?.warning === undefined && figureLeaf?.animation.clip === 0;
        });

        await page.evaluate((id) => window.assemblyGate?.unloadAny(id), ASSEMBLY_ID);
        await waitFor(
            page,
            'gate assembly unload before failure fixtures',
            (snapshot) => snapshot.entities.length === 0
        );
        await page.evaluate(() => window.assemblyGate?.registerFixtures());

        // --- failure paths: missing URI, missing id, bad scene, bad authored clip --
        const missingLoad = await page.evaluate(
            (id) => window.assemblyGate?.tryLoad(id),
            MISSING_ASSEMBLY_ID
        );
        assert(
            missingLoad?.ok === true && missingLoad.id === MISSING_ASSEMBLY_ID,
            `missing fixture load ${JSON.stringify(missingLoad)}`
        );
        const missingFailed = await waitFor(
            page,
            'missing URI terminal failure',
            (snapshot) => snapshotEntity(snapshot, MISSING_ASSEMBLY_ID)?.assembly?.status === 'failed'
        );
        const missingLeaf = componentOf(missingFailed, MISSING_ASSEMBLY_ID, 'leaf');
        assert(missingLeaf?.status === 'failed', `missing leaf status ${missingLeaf?.status}`);
        assert(
            missingLeaf.error === `failed to load ${MISSING_URI}`,
            `missing URI error ${missingLeaf?.error}`
        );
        assert(count(MISSING_URI) === 1, `missing URI requests ${count(MISSING_URI)} != 1`);

        // Unload + reload in ONE JS tick. A fresh registration must re-arm the failed
        // entry and re-request the failed source, then reach the SAME terminal state
        // (pre-fix it stayed pending forever; T39 finding 1/2).
        const missingRetry = await page.evaluate(
            (id) => window.assemblyGate?.retryAssembly(id),
            MISSING_ASSEMBLY_ID
        );
        assert(
            missingRetry?.ok === true && missingRetry.id === MISSING_ASSEMBLY_ID,
            `missing fixture same-tick reload ${JSON.stringify(missingRetry)}`
        );
        await waitFor(
            page,
            'missing URI failed again after same-tick reload',
            (snapshot) => snapshotEntity(snapshot, MISSING_ASSEMBLY_ID)?.assembly?.status === 'failed'
        );
        assert(
            count(MISSING_URI) === 2,
            `failed source was not re-requested on reload: ${count(MISSING_URI)}`
        );
        await page.evaluate((id) => window.assemblyGate?.unloadAny(id), MISSING_ASSEMBLY_ID);

        const absent = await page.evaluate(() => window.assemblyGate?.tryLoad('gate.absent-id'));
        assert(
            absent?.ok === false,
            `unknown assembly id unexpectedly loaded: ${JSON.stringify(absent)}`
        );
        // The wasm facade prefixes thrown core errors with "cinematic: ".
        assert(
            absent.message ===
                'cinematic: entity "gate.absent-id" is not a loaded assembly instance',
            `unknown assembly id message ${absent.message}`
        );

        const badSceneLoad = await page.evaluate(() =>
            window.assemblyGate?.tryLoad('gate.bad-scene-assembly')
        );
        assert(badSceneLoad?.ok === true, `bad scene load ${JSON.stringify(badSceneLoad)}`);
        const badScene = await waitFor(
            page,
            'bad scene terminal failure',
            (snapshot) =>
                snapshotEntity(snapshot, 'gate.bad-scene-assembly')?.assembly?.status === 'failed'
        );
        assert(
            componentOf(badScene, 'gate.bad-scene-assembly', 'leaf')?.error ===
                `scene 9 is missing from ${FIGURE_URI}`,
            `bad scene error ${componentOf(badScene, 'gate.bad-scene-assembly', 'leaf')?.error}`
        );
        assert(
            count(FIGURE_URI) === 1,
            `bad-scene fixture refetched the RiggedFigure GLB: ${count(FIGURE_URI)}`
        );
        await page.evaluate(() => window.assemblyGate?.unloadAny('gate.bad-scene-assembly'));

        const badClipLoad = await page.evaluate(() =>
            window.assemblyGate?.tryLoad('gate.bad-clip-assembly')
        );
        assert(badClipLoad?.ok === true, `bad clip load ${JSON.stringify(badClipLoad)}`);
        const badClip = await waitFor(
            page,
            'bad authored clip terminal failure',
            (snapshot) =>
                snapshotEntity(snapshot, 'gate.bad-clip-assembly')?.assembly?.status === 'failed'
        );
        assert(
            componentOf(badClip, 'gate.bad-clip-assembly', 'leaf')?.error ===
                `animation clip 9 is missing from ${FIGURE_URI}`,
            `bad clip error ${componentOf(badClip, 'gate.bad-clip-assembly', 'leaf')?.error}`
        );
        await page.evaluate(() => window.assemblyGate?.unloadAny('gate.bad-clip-assembly'));

        // --- commands issued BEFORE readiness: warnings, not terminal failures -----
        // T46 probe: load and command in the same JS tick against a delayed source.
        // The authored clip (0) is valid, so the leaf must spawn; the command-time
        // clip 9 must become the SAME non-terminal warning as a post-ready command.
        const preClip = await page.evaluate(
            (id) => window.assemblyGate?.loadAnimated(id, { group: 'pre', clip: 9 }),
            PRE_READY_CLIP_ID
        );
        assert(
            preClip?.ok === true && preClip.id === PRE_READY_CLIP_ID,
            `pre-ready clip load ${JSON.stringify(preClip)}`
        );
        const preClipPending = await waitFor(
            page,
            'pre-ready command preserved while pending',
            (snapshot) => {
                const leaf = componentOf(snapshot, PRE_READY_CLIP_ID, 'leaf');
                return leaf?.status === 'pending' && leaf.animation.clip === 9;
            }
        );
        const preClipReady = await waitFor(
            page,
            'pre-ready invalid clip warning after readiness',
            (snapshot) => {
                const row = snapshotEntity(snapshot, PRE_READY_CLIP_ID)?.assembly;
                const leaf = componentOf(snapshot, PRE_READY_CLIP_ID, 'leaf');
                return (
                    row?.status === 'ready' &&
                    leaf?.warning === `animation clip 9 is missing from ${PRE_READY_CLIP_URI}`
                );
            }
        );
        const preClipLeaf = componentOf(preClipReady, PRE_READY_CLIP_ID, 'leaf');
        assert(
            preClipLeaf?.status === 'ready',
            `pre-ready invalid clip failed the leaf: ${preClipLeaf?.error}`
        );
        assert(
            preClipLeaf.animation.clip === 9 && preClipLeaf.animation.play === false,
            `pre-ready command not preserved: ${JSON.stringify(preClipLeaf.animation)}`
        );
        await page.evaluate((id) => window.assemblyGate?.unloadAny(id), PRE_READY_CLIP_ID);

        // No-player variant: BoomBox has no authored clip and no AnimationPlayer.
        const preNoPlayer = await page.evaluate(
            (id) => window.assemblyGate?.loadAnimated(id, { component: 'leaf', clip: 0 }),
            PRE_READY_NO_PLAYER_ID
        );
        assert(
            preNoPlayer?.ok === true && preNoPlayer.id === PRE_READY_NO_PLAYER_ID,
            `pre-ready no-player load ${JSON.stringify(preNoPlayer)}`
        );
        const preNoPlayerReady = await waitFor(
            page,
            'pre-ready no-player warning after readiness',
            (snapshot) => {
                const row = snapshotEntity(snapshot, PRE_READY_NO_PLAYER_ID)?.assembly;
                const leaf = componentOf(snapshot, PRE_READY_NO_PLAYER_ID, 'leaf');
                return row?.status === 'ready' && leaf?.warning === MISSING_PLAYER_WARNING;
            }
        );
        assert(
            componentOf(preNoPlayerReady, PRE_READY_NO_PLAYER_ID, 'leaf')?.status === 'ready',
            'pre-ready no-player command failed the leaf'
        );
        await page.evaluate((id) => window.assemblyGate?.unloadAny(id), PRE_READY_NO_PLAYER_ID);

        // --- recovery: failed source retried by a fresh registration ---------------
        const retryLoad = await page.evaluate(
            (id) => window.assemblyGate?.tryLoad(id),
            RETRY_ASSEMBLY_ID
        );
        assert(
            retryLoad?.ok === true && retryLoad.id === RETRY_ASSEMBLY_ID,
            `retry fixture load ${JSON.stringify(retryLoad)}`
        );
        const retryFailed = await waitFor(
            page,
            'retry fixture first (404) failure',
            (snapshot) => snapshotEntity(snapshot, RETRY_ASSEMBLY_ID)?.assembly?.status === 'failed'
        );
        assert(
            componentOf(retryFailed, RETRY_ASSEMBLY_ID, 'leaf')?.error ===
                `failed to load ${RETRY_ASSEMBLY_URI}`,
            `retry first error ${componentOf(retryFailed, RETRY_ASSEMBLY_ID, 'leaf')?.error}`
        );
        assert(
            count(RETRY_ASSEMBLY_URI) === 1,
            `retry source first requests ${count(RETRY_ASSEMBLY_URI)} != 1`
        );
        const retryAgain = await page.evaluate(
            (id) => window.assemblyGate?.retryAssembly(id),
            RETRY_ASSEMBLY_ID
        );
        assert(
            retryAgain?.ok === true && retryAgain.id === RETRY_ASSEMBLY_ID,
            `retry fixture same-tick reload ${JSON.stringify(retryAgain)}`
        );
        const retryReady = await waitFor(page, 'retry assembly ready after second fetch', (snapshot) => {
            const assemblyRow = snapshotEntity(snapshot, RETRY_ASSEMBLY_ID)?.assembly;
            return (
                assemblyRow?.status === 'ready' &&
                assemblyRow.components.every((component) => component.status === 'ready')
            );
        });
        assert(
            count(RETRY_ASSEMBLY_URI) === 2,
            `failed assembly source was not re-requested: ${count(RETRY_ASSEMBLY_URI)}`
        );
        // Measured metrics prove the second response was a real GLB (not a cached
        // placeholder): the RiggedFigure source is 370 vertices / 256 triangles.
        assert(
            componentOf(retryReady, RETRY_ASSEMBLY_ID, 'leaf')?.measured?.vertices === 370,
            `retry leaf measured ${JSON.stringify(componentOf(retryReady, RETRY_ASSEMBLY_ID, 'leaf')?.measured)}`
        );
        await page.evaluate((id) => window.assemblyGate?.unloadAny(id), RETRY_ASSEMBLY_ID);

        // Legacy asset row: the SAME same-tick unload+reload path (T39 finding 1).
        const legacyFail = await page.evaluate(() => window.assemblyGate?.loadLegacyRetry());
        assert(
            legacyFail?.ok === true && legacyFail.id === RETRY_LEGACY_ID,
            `legacy retry load ${JSON.stringify(legacyFail)}`
        );
        const legacyFailed = await waitFor(
            page,
            'legacy retry row failed',
            (snapshot) => snapshotEntity(snapshot, RETRY_LEGACY_ID)?.asset?.status === 'failed'
        );
        assert(
            snapshotEntity(legacyFailed, RETRY_LEGACY_ID)?.asset?.error ===
                `failed to load ${RETRY_LEGACY_URI}`,
            `legacy retry error ${snapshotEntity(legacyFailed, RETRY_LEGACY_ID)?.asset?.error}`
        );
        assert(count(RETRY_LEGACY_URI) === 1, `legacy retry requests ${count(RETRY_LEGACY_URI)} != 1`);
        const legacyAgain = await page.evaluate(() =>
            window.assemblyGate?.retryLegacyRetry()
        );
        assert(
            legacyAgain?.ok === true && legacyAgain.id === RETRY_LEGACY_ID,
            `legacy retry same-tick reload ${JSON.stringify(legacyAgain)}`
        );
        await waitFor(
            page,
            'legacy retry row ready after second fetch',
            (snapshot) => snapshotEntity(snapshot, RETRY_LEGACY_ID)?.asset?.status === 'ready'
        );
        assert(
            count(RETRY_LEGACY_URI) === 2,
            `legacy failed source was not re-requested: ${count(RETRY_LEGACY_URI)}`
        );
        await page.evaluate((id) => window.assemblyGate?.unloadAny(id), RETRY_LEGACY_ID);

        // --- unload during a pending source load, then reload reaches ready --------
        const slowLoad = await page.evaluate(
            (id) => window.assemblyGate?.tryLoad(id),
            SLOW_ASSEMBLY_ID
        );
        assert(
            slowLoad?.ok === true && slowLoad.id === SLOW_ASSEMBLY_ID,
            `slow fixture load ${JSON.stringify(slowLoad)}`
        );
        await waitFor(
            page,
            'slow assembly pending',
            (snapshot) => snapshotEntity(snapshot, SLOW_ASSEMBLY_ID)?.assembly?.status === 'pending'
        );
        // Wait until the delayed GLB fetch is actually in flight, then unload before
        // it resolves: this is the "unload during pending" case, not a no-op load
        // that the adapter never saw.
        const slowRequestStart = Date.now();
        while (count(SLOW_URI) < 1 && Date.now() - slowRequestStart < timeoutMs) {
            await page.waitForTimeout(50);
        }
        assert(count(SLOW_URI) === 1, `slow source was never requested: ${count(SLOW_URI)}`);
        await page.evaluate((id) => window.assemblyGate?.unloadAny(id), SLOW_ASSEMBLY_ID);
        // Let the delayed 200 response land after the unload.
        await page.waitForTimeout(1_400);
        const afterSlowUnload = await readSnapshot(page);
        assert(
            snapshotEntity(afterSlowUnload, SLOW_ASSEMBLY_ID) === undefined,
            'unloaded slow assembly resurrected after its source resolved'
        );
        assert(
            afterSlowUnload.entities.length === 0,
            `unload during pending left ${afterSlowUnload.entities.length} roots`
        );
        assert(count(SLOW_URI) === 1, `slow source requests ${count(SLOW_URI)} != 1`);
        const slowReload = await page.evaluate(
            (id) => window.assemblyGate?.tryLoad(id),
            SLOW_ASSEMBLY_ID
        );
        assert(
            slowReload?.ok === true && slowReload.id === SLOW_ASSEMBLY_ID,
            `slow fixture reload ${JSON.stringify(slowReload)}`
        );
        await waitFor(
            page,
            'slow assembly reload ready',
            (snapshot) => snapshotEntity(snapshot, SLOW_ASSEMBLY_ID)?.assembly?.status === 'ready'
        );
        assert(
            count(SLOW_URI) === 1,
            `library-retained slow source was refetched: ${count(SLOW_URI)}`
        );
        await page.evaluate((id) => window.assemblyGate?.unloadAny(id), SLOW_ASSEMBLY_ID);

        // --- two animated instances: INDEPENDENT groups/states --------------------
        // Left and right RiggedFigure leaves live in separate groups; pausing/seeking
        // one must not move the other (T39 finding 3 regression guard for per-group
        // state, proven per canvas half).
        const independentLoad = await page.evaluate(() =>
            window.assemblyGate?.tryLoad('gate.independent')
        );
        assert(
            independentLoad?.ok === true && independentLoad.id === 'gate.independent',
            `independent fixture load ${JSON.stringify(independentLoad)}`
        );
        await waitFor(page, 'independent groups ready', (snapshot) => {
            const assemblyRow = snapshotEntity(snapshot, 'gate.independent')?.assembly;
            return (
                assemblyRow?.status === 'ready' &&
                assemblyRow.components.every((component) => component.status === 'ready')
            );
        });
        await page.evaluate(() => {
            const api = window.assemblyGate;
            api?.command('gate.independent', {
                group: 'left-state',
                play: false,
                time: 0,
                speed: 1
            });
            api?.command('gate.independent', {
                group: 'right-state',
                play: true,
                time: 0,
                speed: 2
            });
        });
        await page.waitForTimeout(250);
        const independentA = await shot(page, '10-independent-a');
        await page.waitForTimeout(500);
        const independentB = await shot(page, '11-independent-b');
        const midpoint = independentA.width / 2;
        const leftPausedDiff = diffRasterRegion(independentA, independentB, 0, midpoint);
        const rightPlayingDiff = diffRasterRegion(
            independentA,
            independentB,
            midpoint,
            independentA.width
        );
        assert(
            leftPausedDiff.changed === 0,
            `paused left figure changed ${leftPausedDiff.changed}/${leftPausedDiff.total} pixels while right played`
        );
        assert(
            rightPlayingDiff.ratio > 0.001,
            `playing right figure changed only ${rightPlayingDiff.changed}/${rightPlayingDiff.total} pixels`
        );

        // Swap: left plays at 2x, right is paused. The halves must swap behavior,
        // proving the two states are independent rather than a single global clock.
        await page.evaluate(() => {
            const api = window.assemblyGate;
            api?.command('gate.independent', {
                group: 'left-state',
                play: true,
                time: 0,
                speed: 2
            });
            api?.command('gate.independent', {
                group: 'right-state',
                play: false,
                time: 0,
                speed: 1
            });
        });
        await page.waitForTimeout(250);
        const swappedA = await shot(page, '12-independent-swapped-a');
        await page.waitForTimeout(500);
        const swappedB = await shot(page, '13-independent-swapped-b');
        const leftPlayingDiff = diffRasterRegion(swappedA, swappedB, 0, midpoint);
        const rightPausedDiff = diffRasterRegion(
            swappedA,
            swappedB,
            midpoint,
            swappedA.width
        );
        assert(
            leftPlayingDiff.ratio > 0.001,
            `playing left figure changed only ${leftPlayingDiff.changed}/${leftPlayingDiff.total} pixels`
        );
        assert(
            rightPausedDiff.changed === 0,
            `paused right figure changed ${rightPausedDiff.changed}/${rightPausedDiff.total} pixels while left played`
        );
        const independentState = await readSnapshot(page);
        const leftLeaf = componentOf(independentState, 'gate.independent', 'left');
        const rightLeaf = componentOf(independentState, 'gate.independent', 'right');
        assert(
            leftLeaf?.group === 'left-state' && rightLeaf?.group === 'right-state',
            `independent groups ${leftLeaf?.group} / ${rightLeaf?.group}`
        );
        assert(
            leftLeaf?.animation.play === true &&
                leftLeaf.animation.speed === 2 &&
                leftLeaf.animation.clip === 0,
            `left desired state ${JSON.stringify(leftLeaf?.animation)}`
        );
        assert(
            rightLeaf?.animation.play === false &&
                rightLeaf.animation.speed === 1 &&
                rightLeaf.animation.clip === 0,
            `right desired state ${JSON.stringify(rightLeaf?.animation)}`
        );
        assert(
            leftLeaf.warning === undefined && rightLeaf.warning === undefined,
            'independent leaves reported warnings'
        );

        // Seek independence with both figures paused: seeking one group to 0.7 s
        // changes only that canvas half; the other stays pixel-identical.
        await page.evaluate(() => {
            const api = window.assemblyGate;
            api?.command('gate.independent', {
                group: 'left-state',
                play: false,
                time: 0,
                speed: 1
            });
            api?.command('gate.independent', {
                group: 'right-state',
                play: false,
                time: 0,
                speed: 1
            });
        });
        await page.waitForTimeout(300);
        const seekBase = await shot(page, '14-independent-seek-base');
        await page.evaluate(() =>
            window.assemblyGate?.command('gate.independent', {
                group: 'left-state',
                play: false,
                time: 0.7
            })
        );
        await page.waitForTimeout(300);
        const seekLeft = await shot(page, '15-independent-seek-left');
        const leftSeekDiff = diffRasterRegion(seekBase, seekLeft, 0, midpoint);
        const rightAfterLeftSeekDiff = diffRasterRegion(
            seekBase,
            seekLeft,
            midpoint,
            seekBase.width
        );
        assert(
            leftSeekDiff.ratio > 0.001,
            `left seek changed only ${leftSeekDiff.changed}/${leftSeekDiff.total} pixels`
        );
        assert(
            rightAfterLeftSeekDiff.changed === 0,
            `right figure moved on a left-only seek: ${rightAfterLeftSeekDiff.changed} pixels`
        );
        await page.evaluate(() =>
            window.assemblyGate?.command('gate.independent', {
                group: 'right-state',
                play: false,
                time: 0.7
            })
        );
        await page.waitForTimeout(300);
        const seekRight = await shot(page, '16-independent-seek-right');
        const leftAfterRightSeekDiff = diffRasterRegion(seekLeft, seekRight, 0, midpoint);
        const rightSeekDiff = diffRasterRegion(seekLeft, seekRight, midpoint, seekRight.width);
        assert(
            leftAfterRightSeekDiff.changed === 0,
            `left figure moved on a right-only seek: ${leftAfterRightSeekDiff.changed} pixels`
        );
        assert(
            rightSeekDiff.ratio > 0.001,
            `right seek changed only ${rightSeekDiff.changed}/${rightSeekDiff.total} pixels`
        );
        const seekState = await readSnapshot(page);
        assert(
            componentOf(seekState, 'gate.independent', 'left')?.animation.time === 0.7 &&
                componentOf(seekState, 'gate.independent', 'right')?.animation.time === 0.7,
            'independent seek times not recorded per group'
        );
        await page.evaluate(() => window.assemblyGate?.unloadAny('gate.independent'));
        await waitFor(
            page,
            'independent unload',
            (snapshot) => snapshot.entities.length === 0
        );

        // --- shared group: staggered readiness reaches one coherent pose ----------
        // `fast` uses the shipped RiggedFigure URI; `slow` uses a 900 ms-delayed copy.
        // Both are coincident and share group `pair`, so a phase desync would render
        // two ghosted poses. After both are ready the gate pauses the whole group at
        // the same authored time and compares the render against a SINGLE coincident
        // figure at the identical pose/position. (Continuous measured-phase
        // correction is unit-tested against a real AnimationPlayer in
        // crates/bevy/src/asset_runtime.rs.)
        const sharedLoad = await page.evaluate(() => window.assemblyGate?.tryLoad('gate.shared'));
        assert(
            sharedLoad?.ok === true && sharedLoad.id === 'gate.shared',
            `shared fixture load ${JSON.stringify(sharedLoad)}`
        );
        const staggered = await waitFor(page, 'shared group staggered readiness', (snapshot) => {
            const components = snapshotEntity(snapshot, 'gate.shared')?.assembly?.components;
            if (!components) return false;
            return (
                components.some((component) => component.status === 'ready') &&
                components.some((component) => component.status === 'pending')
            );
        });
        report.staggeredReadiness = staggered.entities
            .find((entity) => entity.id === 'gate.shared')
            ?.assembly?.components.map((component) => [component.key, component.status]);
        await waitFor(page, 'shared group ready', (snapshot) => {
            const assemblyRow = snapshotEntity(snapshot, 'gate.shared')?.assembly;
            return (
                assemblyRow?.status === 'ready' &&
                assemblyRow.components.every((component) => component.status === 'ready')
            );
        });
        await page.evaluate(() =>
            window.assemblyGate?.command('gate.shared', { group: 'pair', play: false, time: 0.6 })
        );
        await page.waitForTimeout(450);
        const pairShot = await shot(page, '17-shared-pair-paused');
        const pairState = await readSnapshot(page);
        for (const key of ['fast', 'slow']) {
            const leaf = componentOf(pairState, 'gate.shared', key);
            assert(leaf?.status === 'ready', `shared leaf ${key} status ${leaf?.status}`);
            assert(
                leaf.animation.clip === 0 &&
                    leaf.animation.play === false &&
                    leaf.animation.time === 0.6,
                `shared leaf ${key} desired state ${JSON.stringify(leaf.animation)}`
            );
            assert(leaf.warning === undefined, `shared leaf ${key} warning ${leaf.warning}`);
        }
        await page.evaluate(() => window.assemblyGate?.unloadAny('gate.shared'));
        await waitFor(page, 'shared unload', (snapshot) => snapshot.entities.length === 0);
        const soloLoad = await page.evaluate(() => window.assemblyGate?.tryLoad('gate.solo'));
        assert(
            soloLoad?.ok === true && soloLoad.id === 'gate.solo',
            `solo reference load ${JSON.stringify(soloLoad)}`
        );
        await waitFor(
            page,
            'solo reference ready',
            (snapshot) => snapshotEntity(snapshot, 'gate.solo')?.assembly?.status === 'ready'
        );
        await page.evaluate(() =>
            window.assemblyGate?.command('gate.solo', { group: 'solo', play: false, time: 0.6 })
        );
        await page.waitForTimeout(450);
        const soloShot = await shot(page, '18-solo-reference-paused');
        const pairSoloDiff = diffRasters(pairShot, soloShot);
        assert(
            pairSoloDiff.changed === 0,
            `shared pair diverged from the single reference at t=0.6: ${pairSoloDiff.changed}/${pairSoloDiff.total} pixels`
        );
        await page.evaluate(() => window.assemblyGate?.unloadAny('gate.solo'));

        report.failure = {
            missingUriError: missingLeaf.error,
            missingUriRequests: count(MISSING_URI),
            absentIdMessage: absent.message,
            badSceneError: componentOf(badScene, 'gate.bad-scene-assembly', 'leaf')?.error,
            badClipError: componentOf(badClip, 'gate.bad-clip-assembly', 'leaf')?.error,
            retryAssemblyRequests: count(RETRY_ASSEMBLY_URI),
            retryLegacyRequests: count(RETRY_LEGACY_URI),
            slowSourceRequests: count(SLOW_URI)
        };
        report.warnings = {
            noPlayer: noPlayerLeaf.warning,
            commandClip: `animation clip 9 is missing from ${FIGURE_URI}`,
            clearedAfterApplicableCommand: true
        };
        report.preReadyCommands = {
            clipStatusWhilePending: componentOf(
                preClipPending,
                PRE_READY_CLIP_ID,
                'leaf'
            )?.status,
            clipWarning: preClipLeaf.warning,
            clipLeafReady: preClipLeaf.status,
            noPlayerWarning: componentOf(
                preNoPlayerReady,
                PRE_READY_NO_PLAYER_ID,
                'leaf'
            )?.warning,
            authoredInvalidClipStillFailed:
                componentOf(badClip, 'gate.bad-clip-assembly', 'leaf')?.status === 'failed'
        };
        report.groups = {
            independent: {
                leftPausedDiff,
                rightPlayingDiff,
                leftPlayingDiff,
                rightPausedDiff,
                leftSeekDiff,
                rightAfterLeftSeekDiff,
                leftAfterRightSeekDiff,
                rightSeekDiff
            },
            sharedPairVsSolo: pairSoloDiff
        };

        report.requests = {
            boombox: count(BOOMBOX_URI),
            riggedFigure: count(FIGURE_URI),
            retryAssembly: count(RETRY_ASSEMBLY_URI),
            retryLegacy: count(RETRY_LEGACY_URI),
            slow: count(SLOW_URI),
            preReadyClip: count(PRE_READY_CLIP_URI),
            total: requests.length
        };
        report.diffs = {
            paused: pausedDiff,
            moving: movingDiff,
            seek: seekDiff
        };
        report.snapshots = {
            catalogRevision,
            unrelatedAssetCatalogRevision: withLegacy.catalogRevision,
            revisionAfterCommands: afterCommands.revision,
            unloadedCatalogRevision: unloaded.catalogRevision,
            reloadedGeneration: reloadedAssembly.generation
        };
        writeFileSync(join(evidenceDir, 'gate-report.json'), JSON.stringify(report, null, 2));

        assert(
            expectedFailures.length === 2,
            `expected the two retry first-attempt 404s, observed ${expectedFailures.length}: ${expectedFailures.join(', ')}`
        );
        assert(
            pageErrors.length === 0,
            `page errors (${expectedFailures.length} deliberate retry 404s filtered): ${pageErrors.join(' | ')}`
        );
        console.log('[gate] PASS');
        console.log(
            `[gate] evidence: ${evidenceDir}/gate-report.json + 15 canvas screenshots`
        );
    } finally {
        if (browser) await browser.close();
        if (server) await server.close();
    }
}

main().catch((error) => {
    console.error('[gate] FAIL:', error instanceof Error ? error.message : error);
    process.exitCode = 1;
});
