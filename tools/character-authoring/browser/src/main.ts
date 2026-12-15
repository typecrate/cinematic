export {};

/**
 * Tracked browser harness for the published Scarlet Knight GLB set. It loads the already-built
 * production cinematic_engine wasm byte-for-byte from a Temp public directory;
 * nothing here patches the renderer. The facade only exposes the shipped API to
 * Playwright and adds deterministic camera framing.
 */

interface Bounds {
    min: [number, number, number];
    max: [number, number, number];
    center: [number, number, number];
    radius: number;
}

interface EntitySummary {
    id: string;
    position: [number, number, number];
    bounds: Bounds;
    metrics: { vertices: number; triangles: number; parts: number };
    asset?: { uri: string; status: 'pending' | 'ready' | 'failed'; error?: string };
}

interface Snapshot {
    schema: string;
    status: string;
    ready: boolean;
    entityCount: number;
    entities: EntitySummary[];
    camera: { position: [number, number, number]; target: [number, number, number]; distance: number };
    lastError: string | null;
}

interface Engine {
    load_asset_json: (json: string) => string;
    unload_model: (id: string) => void;
    select: (id: string) => void;
    set_view: (view: 'orbit' | 'follow' | 'pov') => void;
    orbit: (dx: number, dy: number) => void;
    zoom: (amount: number) => void;
    reset_camera: () => void;
    snapshot_json: () => string;
    is_running: () => boolean;
}

type Module = { default: () => Promise<unknown>; CinematicEngine: new (selector: string) => Engine };

interface Facade {
    initMs: number;
    snapshot: () => Snapshot;
    loadAsset: (json: string) => EntitySummary;
    unload: (id: string) => void;
    select: (id: string) => void;
    setView: (view: string) => void;
    orbit: (dx: number, dy: number) => void;
    zoom: (amount: number) => void;
    resetCamera: () => void;
    isRunning: () => boolean;
}

declare global {
    interface Window {
        __t23?: Facade;
        __t23Error?: string;
    }
}

const statusLine = document.querySelector<HTMLDivElement>('#status');

async function boot(): Promise<void> {
    const moduleUrl = new URL('pkg/cinematic_engine.js', document.baseURI).href;
    const start = performance.now();
    const module = (await import(/* @vite-ignore */ moduleUrl)) as Module;
    await module.default();
    const initMs = performance.now() - start;
    const engine = new module.CinematicEngine('#cinematic-canvas');

    window.__t23 = {
        initMs,
        snapshot: () => JSON.parse(engine.snapshot_json()) as Snapshot,
        loadAsset: (json) => JSON.parse(engine.load_asset_json(json)) as EntitySummary,
        unload: (id) => engine.unload_model(id),
        select: (id) => engine.select(id),
        setView: (view) => engine.set_view(view as 'orbit' | 'follow' | 'pov'),
        orbit: (dx, dy) => engine.orbit(dx, dy),
        zoom: (amount) => engine.zoom(amount),
        resetCamera: () => engine.reset_camera(),
        isRunning: () => engine.is_running()
    };

    const refresh = (): void => {
        const state = window.__t23?.snapshot();
        if (statusLine && state) {
            statusLine.textContent =
                `status=${state.status} ready=${state.ready} entities=${state.entityCount} ` +
                state.entities.map((entity) => `${entity.id.split('.').at(-1)}:${entity.asset?.status ?? 'proc'}`).join(' ');
        }
        requestAnimationFrame(refresh);
    };
    requestAnimationFrame(refresh);
}

boot().catch((error: unknown) => {
    window.__t23Error = String(error);
    if (statusLine) statusLine.textContent = `boot failed: ${String(error)}`;
    console.error('[character-authoring] boot failed', error);
});
