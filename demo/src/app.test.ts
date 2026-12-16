/**
 * Dashboard DOM lifecycle tests with plain document queries.
 *
 * Fake engines are injected through `loadEngine`, so no generated wasm, WebGL
 * context or canvas implementation is required. Tests cover static browsing,
 * the one-default-source startup policy, sidebar load/unload toggles, failing
 * runtime fallback, live selection/control/keyboard wiring and disposal of
 * global listeners/timers.
 *
 * The fake engine mirrors the Rust contract that matters here: every successful
 * load returns a summary with an exact authored `.id` (dotted, not the catalog
 * folder path), the snapshot catalog contains only currently loaded roots, and
 * unload_model removes the root synchronously.
 */
/// <reference types="vite/client" />
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDashboardCatalog, createModelCatalog } from '../../src/tools/catalog';
import type { CinematicEngineApi, LoadedEngine } from '../../src/tools/engine';
import { ASSET_LOADER_REBUILD_MESSAGE } from '../../src/tools/engine';
import { safeJsonStringify } from '../../src/tools/json';
import {
    DEFAULT_INITIAL_MODEL_COUNT,
    PREFERRED_INITIAL_MODEL_ID,
    mountCinematicDashboard,
    selectInitialModels,
    type DashboardHandle
} from './app';

const carRaw = JSON.stringify({
    name: 'Coupe',
    type: 'vehicle',
    description: 'Track-ready',
    objects: [{ vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], indices: [0, 1, 2] }]
});
const castleRaw = JSON.stringify({
    title: 'Hill Castle',
    kind: 'architecture',
    summary: 'Stone keep',
    vertex_count: 6,
    triangle_count: 2,
    parts: [{}]
});
const unsafeRaw = JSON.stringify({
    name: 'Zeta <script>alert(1)</script>',
    type: 'probe',
    description: '<img src=x onerror=alert(1)>'
});
// Film sources exercise authored cutscene detection. File paths deliberately do
// not match the authored clip ids, so Play must use `tidebreak-arrival` /
// `storm-arrival`, never the folder-relative catalog handle.
const filmRaw = JSON.stringify({
    schema: 'cinematic.model/v1',
    id: 'landscape.tidebreak-beach',
    name: 'Tidebreak Beach',
    group: 'landscapes',
    root: {
        parts: [{ name: 'sand', geometry: { kind: 'heightfield', size: [30, 24] } }]
    },
    cutscene: {
        id: 'tidebreak-arrival',
        name: 'Tidebreak Arrival',
        duration: 24.5,
        loop: true,
        camera: [
            { time: 0, position: [0, 4, 10], target: [0, 2, 0] },
            { time: 12, position: [6, 3, 4], target: [0, 1, 0] }
        ]
    }
});
const stormRaw = JSON.stringify({
    schema: 'cinematic.model/v1',
    id: 'landscape.storm-shelf',
    name: 'Storm Shelf',
    group: 'landscapes',
    root: {
        parts: [{ name: 'rock', geometry: { kind: 'cuboid', size: [2, 2, 2] } }]
    },
    cutscene: {
        id: 'storm-arrival',
        name: 'Storm Arrival',
        duration: 12,
        loop: false,
        camera: [{ time: 0, position: [0, 4, 10], target: [0, 2, 0] }]
    }
});
const sources: Record<string, string> = {
    '../../models/vehicles/car.json': carRaw,
    '../../models/landscapes/castle.json': castleRaw,
    '../../models/vehicles/unsafe.json': unsafeRaw
};
const filmSources: Record<string, string> = {
    '../../models/landscapes/castle.json': castleRaw,
    '../../models/landscapes/storm-shelf.json': stormRaw,
    '../../models/landscapes/tidebreak-beach.json': filmRaw,
    '../../models/vehicles/car.json': carRaw
};
const schemaRaw = '{"$id":"schema","version":1}';

// Shipped assembly manifests, discovered with the same eager raw glob shape the
// dashboard uses. The startup-policy test below pins the real promoted library,
// not an inline lookalike.
const shippedAssemblySources = import.meta.glob('../../assets/assemblies/*.json', {
    eager: true,
    query: '?raw',
    import: 'default'
}) as Record<string, string>;

// Startup-preference fixtures: an animal assembly sorts first (CINEMATIC ANIMALS),
// so only the explicit preferred id can make the person assembly the default.
const animalAssemblyRaw = JSON.stringify({
    schema: 'cinematic.assembly/v1',
    id: 'cinematic.animal.bay-horse.rig',
    name: 'Bay Horse',
    group: 'cinematic.animals',
    components: [{ name: 'body', asset: 'cinematic.animal.bay-horse' }]
});
const preferredAssemblyRaw = JSON.stringify({
    schema: 'cinematic.assembly/v1',
    id: 'cinematic.person.scarlet-knight',
    name: 'Scarlet Knight',
    group: 'cinematic.people',
    components: [{ name: 'body', asset: 'cinematic.person.scarlet-knight-body' }]
});

// Hidden library channel fixtures (`assets/library/**`): distinctive ids/names
// make any accidental catalog leak visible in row ids, counts or search.
const hiddenLibraryAssetRaw = JSON.stringify({
    schema: 'cinematic.asset/v1',
    id: 'library.hiddendef',
    name: 'Hidden Definition Asset',
    source: { uri: 'assets/fixtures/BoomBox.glb' },
    bounds: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
    root: {}
});
const hiddenLibraryAssemblyRaw = JSON.stringify({
    schema: 'cinematic.assembly/v1',
    id: 'robot.hiddendef',
    name: 'Hidden Definition Assembly',
    components: [{ name: 'arm', asset: 'library.hiddendef' }]
});
const libraryOptions = {
    libraryAssetSources: {
        '../../assets/library/assets/hiddendef.json': hiddenLibraryAssetRaw
    },
    libraryAssemblySources: {
        '../../assets/library/assemblies/hiddendef.json': hiddenLibraryAssemblyRaw
    }
};

const activeHandles: DashboardHandle[] = [];

function mount(options: Parameters<typeof mountCinematicDashboard>[1]): {
    container: HTMLElement;
    handle: DashboardHandle;
} {
    const container = document.createElement('div');
    document.body.append(container);
    const handle = mountCinematicDashboard(container, options);
    activeHandles.push(handle);
    return { container, handle };
}

function requireElement<T extends Element>(container: HTMLElement, selector: string): T {
    const element = container.querySelector<T>(selector);
    if (!element) throw new Error(`Missing fixture element ${selector}`);
    return element;
}

function catalogCard(container: HTMLElement, modelId: string): HTMLElement {
    return requireElement<HTMLElement>(container, `.catalog-item[data-model-id="${modelId}"]`);
}

function toggleFor(container: HTMLElement, modelId: string): HTMLInputElement {
    return requireElement<HTMLInputElement>(
        container,
        `[data-action="toggle-model"][data-model-id="${modelId}"]`
    );
}

function inspectFor(container: HTMLElement, modelId: string): HTMLButtonElement {
    return requireElement<HTMLButtonElement>(
        container,
        `[data-action="inspect-model"][data-model-id="${modelId}"]`
    );
}

function cutsceneRoot(container: HTMLElement, kind: 'selection' | 'active'): HTMLElement {
    return requireElement<HTMLElement>(
        container,
        kind === 'selection' ? '[data-role="cutscene-transport"]' : '[data-role="cutscene-active"]'
    );
}

function cutsceneAction(
    container: HTMLElement,
    kind: 'selection' | 'active',
    action: 'play' | 'pause' | 'resume' | 'stop'
): HTMLButtonElement {
    return requireElement<HTMLButtonElement>(
        cutsceneRoot(container, kind),
        `[data-action="cutscene-${action}"]`
    );
}

// Hidden/not-applicable actions are detached from the DOM (unique selectors),
// so "absent" is the honest check for a control that is not offered.
function hasCutsceneAction(
    container: HTMLElement,
    kind: 'selection' | 'active',
    action: 'play' | 'pause' | 'resume' | 'stop'
): boolean {
    return (
        cutsceneRoot(container, kind).querySelector(`[data-action="cutscene-${action}"]`) !== null
    );
}

function cutsceneSeek(container: HTMLElement, kind: 'selection' | 'active'): HTMLInputElement {
    return requireElement<HTMLInputElement>(
        cutsceneRoot(container, kind),
        '[data-role="cutscene-seek"]'
    );
}

function cutsceneField(
    container: HTMLElement,
    kind: 'selection' | 'active',
    role: 'cutscene-title' | 'cutscene-status' | 'cutscene-time' | 'cutscene-loop' | 'cutscene-targets' | 'cutscene-note'
): HTMLElement {
    return requireElement<HTMLElement>(cutsceneRoot(container, kind), `[data-role="${role}"]`);
}

function cardState(container: HTMLElement, modelId: string): string | null {
    return requireElement<HTMLElement>(catalogCard(container, modelId), '.model-state').dataset.state ?? null;
}

function cardMetricText(container: HTMLElement, modelId: string): string | null {
    return catalogCard(container, modelId).querySelector('.catalog-metrics')?.textContent ?? null;
}

function catalogIds(container: HTMLElement): (string | undefined)[] {
    return [...container.querySelectorAll<HTMLElement>('.catalog-item[data-model-id]')].map(
        (item) => item.dataset.modelId
    );
}

function detailText(container: HTMLElement, label: string): string | null {
    const rows = [...container.querySelectorAll<HTMLElement>('[data-role="scene-details"] .detail-row')];
    const row = rows.find((entry) => entry.querySelector('dt')?.textContent === label);
    return row?.querySelector('dd')?.textContent ?? null;
}

afterEach(() => {
    for (const handle of activeHandles.splice(0)) handle.dispose();
    document.body.replaceChildren();
});

// The authored ids are deliberately different from catalog paths so tests fail
// if the UI ever passes `vehicles/car` (a source path) to the engine again.
interface FakeCutscene {
    id: string;
    duration: number;
    loop: boolean;
    cameraKeys: number;
    unresolvedTargets: string[];
}

interface FakeModel {
    name: string;
    entityId: string;
    group: string;
    vertices: number;
    triangles: number;
    parts: number;
    /** Authored root flag; omitted fixtures stay legitimately controllable. */
    controllable?: boolean;
    cutscene?: FakeCutscene;
    /** External GLB descriptor; present only on cinematic.asset/v1 fixtures. */
    asset?: { uri: string; scene: number; animation?: FakeAssetAnimation };
}

interface FakeAssetAnimation {
    clip: number;
    autoplay: boolean;
    repeat: boolean;
}

type FakeCutsceneStatus = 'idle' | 'playing' | 'paused' | 'completed';
interface FakeCutsceneState {
    id: string | null;
    status: FakeCutsceneStatus;
    time: number;
    duration: number;
    cameraActive: boolean;
    unresolvedTargets: string[];
}

const FAKE_MODELS: Record<string, FakeModel> = {
    'Hill Castle': {
        name: 'Hill Castle',
        entityId: 'landscape.hill-castle',
        group: 'landscapes',
        vertices: 6,
        triangles: 2,
        parts: 1
    },
    Coupe: {
        name: 'Coupe',
        entityId: 'vehicle.coupe',
        group: 'vehicles',
        vertices: 3,
        triangles: 1,
        parts: 1
    },
    'Zeta <script>alert(1)</script>': {
        name: 'Zeta <script>alert(1)</script>',
        entityId: 'probe.zeta',
        group: 'vehicles',
        vertices: 0,
        triangles: 0,
        parts: 0,
        // Inspect-only probe root, mirroring the modular character components.
        controllable: false
    },
    'Tidebreak Beach': {
        name: 'Tidebreak Beach',
        entityId: 'landscape.tidebreak-beach',
        group: 'landscapes',
        vertices: 0,
        triangles: 0,
        parts: 1,
        cutscene: {
            id: 'tidebreak-arrival',
            duration: 24.5,
            loop: true,
            cameraKeys: 2,
            unresolvedTargets: ['beach/boat']
        }
    },
    'Storm Shelf': {
        name: 'Storm Shelf',
        entityId: 'landscape.storm-shelf',
        group: 'landscapes',
        vertices: 0,
        triangles: 0,
        parts: 1,
        cutscene: {
            id: 'storm-arrival',
            duration: 12,
            loop: false,
            cameraKeys: 1,
            unresolvedTargets: []
        }
    }
};

// External GLB fixture models for the fake engine. Kept separate from
// FAKE_MODELS because `load_asset_json` selects by authored manifest id (not by
// display name) and every success is registered with zero measured metrics.
const FAKE_ASSET_MODELS: Record<string, FakeModel> = {
    'fixture.boombox': {
        name: 'PBR BoomBox (technical rendering fixture)',
        entityId: 'fixture.boombox',
        group: 'technical-fixtures',
        vertices: 0,
        triangles: 0,
        parts: 0,
        controllable: false,
        asset: { uri: 'assets/fixtures/BoomBox.glb', scene: 0 }
    },
    'fixture.rigged-figure': {
        name: 'Rigged Figure (technical rendering fixture)',
        entityId: 'fixture.rigged-figure',
        group: 'technical-fixtures',
        vertices: 0,
        triangles: 0,
        parts: 0,
        controllable: false,
        asset: {
            uri: 'assets/fixtures/RiggedFigure.glb',
            scene: 0,
            animation: { clip: 0, autoplay: true, repeat: true }
        }
    }
};

// Raw manifests mirror the production assets/catalog documents closely enough
// to pin the display projection: group label, bounds, placement, provenance and
// animation parsing all come from these strings, never from hard-coded UI text.
const boomboxManifestRaw = JSON.stringify({
    schema: 'cinematic.asset/v1',
    id: 'fixture.boombox',
    name: 'PBR BoomBox (technical rendering fixture)',
    group: 'technical-fixtures',
    description: 'Technical GLB loader/material fixture.',
    source: { uri: 'assets/fixtures/BoomBox.glb', scene: 0 },
    bounds: {
        min: [-0.009921154, -0.00977163, -0.0100762453],
        max: [0.009921154, 0.00977163, 0.0100762453]
    },
    root: {
        transform: {
            translation: [24.0, 0.23451912, -3.0],
            rotation_deg: [0.0, 0.0, 0.0],
            scale: [24.0, 24.0, 24.0]
        },
        controllable: false
    },
    provenance: {
        license: 'CC0-1.0',
        author: 'Microsoft',
        url: 'https://github.com/KhronosGroup/glTF-Sample-Assets/tree/e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea/Models/BoomBox',
        attribution: 'BoomBox by Microsoft'
    }
});
const riggedFigureManifestRaw = JSON.stringify({
    schema: 'cinematic.asset/v1',
    id: 'fixture.rigged-figure',
    name: 'Rigged Figure (technical rendering fixture)',
    group: 'technical-fixtures',
    description: 'Technical skinned-mesh fixture.',
    source: {
        uri: 'assets/fixtures/RiggedFigure.glb',
        scene: 0,
        animation: { clip: 0, autoplay: true, repeat: true }
    },
    bounds: { min: [-0.589461, 0, -0.13092], max: [0.589464, 1.476142, 0.239956] },
    root: { transform: { translation: [24, 0, 3] }, controllable: false },
    provenance: {
        license: 'CC-BY-4.0',
        author: 'Cesium',
        url: 'https://github.com/KhronosGroup/glTF-Sample-Assets/tree/e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea/Models/RiggedFigure',
        attribution: 'Rigged Figure by Cesium'
    }
});
const assetSources: Record<string, string> = {
    '../../assets/catalog/boombox.json': boomboxManifestRaw,
    '../../assets/catalog/rigged-figure.json': riggedFigureManifestRaw
};

function liveEngine() {
    const calls: string[] = [];
    const loadedModels = new Map<string, FakeModel>();
    let loadFailure: string | null = null;
    let unloadFailure: string | null = null;
    const state: Record<string, unknown> = {
        ready: true,
        status: 'ready',
        entities: [],
        models: [],
        selected_id: null,
        controlled_id: null,
        camera_view: 'orbit',
        position: null
    };
    // Cutscene state starts absent so existing snapshots keep exercising the
    // legacy "no cutscene object" normalization; the first command installs the
    // additive snapshot object exactly like the frozen Rust API.
    let cutscene: FakeCutsceneState = {
        id: null,
        status: 'idle',
        time: 0,
        duration: 0,
        cameraActive: false,
        unresolvedTargets: []
    };
    let activeCutsceneEntityId: string | null = null;
    // External readiness is snapshot state, mutable independently of registration
    // (like Rust mark_asset_ready/failed). Procedural models never get a row.
    const assetStatuses = new Map<
        string,
        { status: 'pending' | 'ready' | 'failed'; error: string | null }
    >();
    const assetRowFor = (model: FakeModel) => {
        if (!model.asset) return undefined;
        const runtime = assetStatuses.get(model.entityId) ?? { status: 'pending', error: null };
        return {
            uri: model.asset.uri,
            scene: model.asset.scene,
            ...(model.asset.animation ? { animation: model.asset.animation } : {}),
            status: runtime.status,
            ...(runtime.error ? { error: runtime.error } : {})
        };
    };
    const syncCutscene = () => {
        state.cutscene = { ...cutscene, unresolvedTargets: [...cutscene.unresolvedTargets] };
    };
    const cutsceneModel = (clipId: string): FakeModel | null =>
        [...loadedModels.values()].find((model) => model.cutscene?.id === clipId) ?? null;
    // Snapshot catalog stays active-only, like Rust's EngineState: loaded roots
    // are exactly the ones in entities/models. Removing one clears selection and
    // control if they pointed at it.
    const sync = () => {
        const models = [...loadedModels.values()];
        state.entities = models.map((model) => ({
            id: model.entityId,
            name: model.name,
            group: model.group,
            vertices: model.vertices,
            triangles: model.triangles,
            parts: model.parts,
            position: [0, 0, 0],
            controllable: model.controllable ?? true,
            ...(model.asset ? { asset: assetRowFor(model) } : {})
        }));
        state.models = models.map((model) => ({
            id: model.entityId,
            name: model.name,
            vertices: model.vertices,
            triangles: model.triangles,
            parts: model.parts,
            loaded: true,
            ...(model.asset ? { asset: assetRowFor(model) } : {})
        }));
        if (typeof state.selected_id === 'string' && !loadedModels.has(state.selected_id)) {
            state.selected_id = null;
        }
        if (typeof state.controlled_id === 'string' && !loadedModels.has(state.controlled_id)) {
            state.controlled_id = null;
            state.camera_view = 'orbit';
        }
    };
    const engine: CinematicEngineApi = {
        load_model_json(raw) {
            const parsed = JSON.parse(raw) as { name?: string; title?: string };
            const key = parsed.name ?? parsed.title ?? 'unknown';
            const model = FAKE_MODELS[key];
            if (!model) throw new Error(`unknown fixture model ${key}`);
            if (loadedModels.has(model.entityId)) {
                throw new Error(`duplicate model "${model.entityId}"`);
            }
            calls.push(`load:${key}`);
            if (loadFailure) throw new Error(loadFailure);
            loadedModels.set(model.entityId, model);
            sync();
            // Exact authored root id at the summary root, like EntitySummary.
            return JSON.stringify({
                id: model.entityId,
                name: model.name,
                group: model.group,
                vertices: model.vertices,
                triangles: model.triangles,
                parts: model.parts
            });
        },
        load_asset_json(raw) {
            const parsed = JSON.parse(raw) as { id?: string };
            const id = parsed.id ?? '';
            const model = FAKE_ASSET_MODELS[id];
            if (!model) throw new Error(`unknown fixture asset ${id}`);
            if (loadedModels.has(model.entityId)) {
                throw new Error(`duplicate model "${model.entityId}"`);
            }
            calls.push(`asset:${id}`);
            if (loadFailure) throw new Error(loadFailure);
            loadedModels.set(model.entityId, model);
            assetStatuses.set(model.entityId, { status: 'pending', error: null });
            sync();
            // The real wasm seam returns the bare runtime id synchronously.
            return model.entityId;
        },
        unload_model(id) {
            calls.push(`unload:${id}`);
            if (unloadFailure) throw new Error(unloadFailure);
            if (!loadedModels.has(id)) throw new Error(`cinematic: unknown entity "${id}"`);
            loadedModels.delete(id);
            assetStatuses.delete(id);
            // Rust stops a cutscene owned by the removed root; the snapshot
            // returns to idle and the active transport must disappear.
            if (activeCutsceneEntityId === id) {
                cutscene = {
                    id: null,
                    status: 'idle',
                    time: 0,
                    duration: 0,
                    cameraActive: false,
                    unresolvedTargets: []
                };
                activeCutsceneEntityId = null;
                syncCutscene();
            }
            sync();
        },
        select(id) {
            calls.push(`select:${id}`);
            if (!loadedModels.has(id)) throw new Error(`cinematic: unknown entity "${id}"`);
            state.selected_id = id;
        },
        take_control(id) {
            calls.push(`control:${id}`);
            const model = loadedModels.get(id);
            if (!model) throw new Error(`cinematic: unknown entity "${id}"`);
            if (model.controllable === false) {
                throw new Error(`cinematic: entity "${id}" is authored controllable=false`);
            }
            state.selected_id = id;
            state.controlled_id = id;
            state.camera_view = 'follow';
            // Frozen Rust behavior: taking control pauses active playback and
            // releases camera authority without stopping/clearing the clip. The
            // dashboard must not auto-resume it on release.
            if (cutscene.status === 'playing') {
                cutscene.status = 'paused';
                cutscene.cameraActive = false;
                syncCutscene();
            }
        },
        release_control() {
            calls.push('release');
            state.controlled_id = null;
            state.camera_view = 'orbit';
            // No automatic resume: the snapshot stays paused.
        },
        set_view(view) {
            calls.push(`view:${view}`);
            state.camera_view = view;
        },
        orbit(dx, dy) {
            calls.push(`orbit:${dx},${dy}`);
        },
        zoom(amount) {
            calls.push(`zoom:${amount}`);
        },
        reset_camera() {
            calls.push('reset');
        },
        play_cutscene(id) {
            calls.push(`cutscene-play:${id}`);
            if (state.controlled_id !== null) {
                throw new Error('cinematic: controlled playback is not allowed');
            }
            const model = cutsceneModel(id);
            if (!model?.cutscene) throw new Error(`cinematic: unknown cutscene "${id}"`);
            activeCutsceneEntityId = model.entityId;
            cutscene = {
                id,
                status: 'playing',
                time: 0,
                duration: model.cutscene.duration,
                cameraActive: true,
                unresolvedTargets: [...model.cutscene.unresolvedTargets]
            };
            syncCutscene();
        },
        pause_cutscene() {
            calls.push('cutscene-pause');
            if (!cutscene.id) throw new Error('cinematic: no active cutscene');
            cutscene.status = 'paused';
            cutscene.cameraActive = false;
            syncCutscene();
        },
        resume_cutscene() {
            calls.push('cutscene-resume');
            if (state.controlled_id !== null) {
                throw new Error('cinematic: controlled resume is not allowed');
            }
            if (!cutscene.id || cutscene.status !== 'paused') {
                throw new Error('cinematic: no paused cutscene');
            }
            cutscene.status = 'playing';
            cutscene.cameraActive = true;
            syncCutscene();
        },
        seek_cutscene(seconds) {
            calls.push(`cutscene-seek:${seconds}`);
            if (!Number.isFinite(seconds)) throw new Error('cinematic: seek requires a finite time');
            if (!cutscene.id) throw new Error('cinematic: no active cutscene');
            if (seconds < 0 || seconds > cutscene.duration) {
                throw new Error(`cinematic: seek ${seconds} outside 0..${cutscene.duration}`);
            }
            cutscene.time = seconds;
            syncCutscene();
        },
        stop_cutscene() {
            calls.push('cutscene-stop');
            if (!cutscene.id) throw new Error('cinematic: no active cutscene');
            cutscene = {
                id: null,
                status: 'idle',
                time: 0,
                duration: 0,
                cameraActive: false,
                unresolvedTargets: []
            };
            activeCutsceneEntityId = null;
            state.camera_view = 'orbit';
            syncCutscene();
        },
        snapshot_json() {
            return JSON.stringify(state);
        },
        key(code, pressed) {
            calls.push(`key:${code}:${pressed}`);
        }
    };
    const loaded: LoadedEngine = {
        engine,
        module: {},
        moduleUrl: 'memory:fake-engine.js',
        metadata: {
            bevy: '0.20.1',
            runtime: 'wasm',
            backend: 'WebGL2',
            canvasSelector: '#cinematic-canvas'
        }
    };
    return {
        calls,
        state,
        loaded,
        loadedModels,
        assetStatuses,
        setLoadFailure(message: string | null) {
            loadFailure = message;
        },
        setUnloadFailure(message: string | null) {
            unloadFailure = message;
        },
        // Mirrors Rust mark_asset_ready/failed: mutates the readiness row and
        // republishes the snapshot without touching registration/counts.
        setAssetStatus(
            entityId: string,
            status: 'pending' | 'ready' | 'failed',
            error: string | null = null
        ) {
            if (!loadedModels.has(entityId)) {
                throw new Error(`cinematic: unknown asset entity "${entityId}"`);
            }
            assetStatuses.set(entityId, { status, error });
            sync();
        }
    };
}

describe('startup policy', () => {
    it('falls back to the first parseable sorted source without the preferred id', () => {
        // "A-BROKEN" sorts before LANDSCAPES and VEHICLES; invalid JSON is skipped
        // so startup never feeds an unparseable source to Rust.
        const catalog = createModelCatalog({
            '../../models/a-broken/broken.json': '{',
            ...sources
        });
        expect(DEFAULT_INITIAL_MODEL_COUNT).toBe(1);
        expect(selectInitialModels(catalog).map((model) => model.id)).toEqual([
            'landscapes/castle'
        ]);
        expect(selectInitialModels(catalog, 2).map((model) => model.id)).toEqual([
            'landscapes/castle',
            'vehicles/car'
        ]);
        // No catalog / no parseable source is an empty scene, not a fatal error.
        expect(selectInitialModels([])).toEqual([]);
        expect(selectInitialModels(catalog, 0)).toEqual([]);
    });

    it('prefers the authored person assembly over the alphabetically first row', () => {
        expect(PREFERRED_INITIAL_MODEL_ID).toBe('cinematic.person.scarlet-knight');
        const catalog = createDashboardCatalog(sources, {}, {
            '../../assets/assemblies/bay-horse.json': animalAssemblyRaw,
            '../../assets/assemblies/scarlet-knight.json': preferredAssemblyRaw
        });
        // Sort order alone would pick the animal row (CINEMATIC ANIMALS sorts
        // before CINEMATIC PEOPLE, which sorts before LANDSCAPES/VEHICLES).
        expect(catalog[0]?.id).toBe('assemblies/bay-horse');
        expect(selectInitialModels(catalog).map((model) => model.id)).toEqual([
            'assemblies/scarlet-knight'
        ]);
        // The preference owns the first slot only; additional slots keep catalog
        // order and never repeat the preferred row.
        expect(selectInitialModels(catalog, 2).map((model) => model.id)).toEqual([
            'assemblies/scarlet-knight',
            'assemblies/bay-horse'
        ]);
        // Count is still a hard cap and a non-positive count stays empty.
        expect(selectInitialModels(catalog, 0)).toEqual([]);
    });

    it('ignores an unparseable preferred row and falls back to the first parseable source', () => {
        const catalog = createDashboardCatalog(sources, {}, {
            '../../assets/assemblies/scarlet-knight.json': '{'
        });
        expect(catalog.find((model) => model.id === 'assemblies/scarlet-knight')?.parseError).not.toBeNull();
        expect(selectInitialModels(catalog).map((model) => model.id)).toEqual([
            'landscapes/castle'
        ]);
    });

    it('picks the shipped preferred person assembly from the real assembly glob', () => {
        const catalog = createDashboardCatalog({}, {}, shippedAssemblySources);
        expect(catalog).toHaveLength(13);
        // The deterministic catalog order starts with an animal; startup must not.
        expect(catalog[0]?.id).toBe('assemblies/bay-horse');
        const startup = selectInitialModels(catalog);
        expect(startup.map((model) => model.id)).toEqual(['assemblies/scarlet-knight']);
        expect(startup[0]?.sourceId).toBe(PREFERRED_INITIAL_MODEL_ID);
    });
});

describe('static dashboard', () => {
    it('browses catalog/source and simulates views without pretending engine control', async () => {
        const { container, handle } = mount({
            sources,
            schemaSource: schemaRaw,
            schemaPath: 'models/schema.json',
            pollIntervalMs: 0
        });
        await handle.ready;

        const status = requireElement<HTMLElement>(container, '[data-role="runtime-status"]');
        expect(status.dataset.status).toBe('degraded');
        expect(requireElement(container, '[data-role="runtime-label"]').textContent).toBe('Degraded');
        expect(requireElement(container, '[data-role="engine-meta"]').textContent).toBe(
            'Static catalog · no wasm'
        );
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('0 / 3');
        expect(requireElement(container, '[data-role="header-triangles"]').textContent).toBe('~3');
        expect(requireElement(container, '[data-role="catalog-count"]').textContent).toBe(
            '3 sources · 0 / 3 loaded'
        );

        const fallback = requireElement<HTMLElement>(container, '[data-role="engine-fallback"]');
        expect(fallback.hidden).toBe(false);
        expect(requireElement(container, '[data-role="fallback-message"]').textContent).toBe(
            'Static preview · no wasm loader attached'
        );
        expect(requireElement(container, '[data-action="take-control"]').hasAttribute('disabled')).toBe(
            true
        );

        // Catalog is grouped/sorted and includes every model, including unsafe text.
        // No engine means no live loads: all toggles are disabled "source" rows.
        expect(catalogIds(container)).toEqual([
            'landscapes/castle',
            'vehicles/car',
            'vehicles/unsafe'
        ]);
        for (const modelId of ['landscapes/castle', 'vehicles/car', 'vehicles/unsafe']) {
            const toggle = toggleFor(container, modelId);
            expect(toggle.checked).toBe(false);
            expect(toggle.getAttribute('aria-checked')).toBe('false');
            expect(toggle.hasAttribute('disabled')).toBe(true);
            expect(cardState(container, modelId)).toBe('source');
        }

        // Search updates the visible catalog but still lists unloaded sources.
        const search = requireElement<HTMLInputElement>(container, '[data-role="catalog-search"]');
        search.value = 'coupe';
        search.dispatchEvent(new window.Event('input', { bubbles: true }));
        expect(catalogIds(container)).toEqual(['vehicles/car']);
        search.value = '';
        search.dispatchEvent(new window.Event('input', { bubbles: true }));

        // Inspecting an asset is static-safe and shows escaped source.
        inspectFor(container, 'vehicles/unsafe').click();
        expect(requireElement(container, '[data-role="selection-title"]').textContent).toBe(
            'Zeta <script>alert(1)</script>'
        );
        expect(requireElement(container, '[data-role="json-path"]').textContent).toBe(
            'vehicles/unsafe.json'
        );
        expect(requireElement(container, '[data-role="json-source"]').textContent).toBe(
            safeJsonStringify(JSON.parse(unsafeRaw) as unknown)
        );
        expect(container.querySelector('script')).toBeNull();
        expect(requireElement(container, '[data-role="json-validity"]').textContent).toBe('Valid JSON');
        expect(catalogCard(container, 'vehicles/unsafe').dataset.selected).toBe('true');
        expect(inspectFor(container, 'vehicles/unsafe').getAttribute('aria-pressed')).toBe('true');
        expect(inspectFor(container, 'vehicles/car').getAttribute('aria-pressed')).toBe('false');

        // Source-only counts are honest estimates in the selection line too.
        inspectFor(container, 'vehicles/car').click();
        expect(requireElement(container, '[data-role="selection-meta"]').textContent).toBe(
            'VEHICLES · vehicle · 1 tris · 3 verts · 1 parts source est.'
        );

        // View buttons remain useful as a clearly static simulation.
        const follow = requireElement<HTMLButtonElement>(container, '[data-view="follow"]');
        follow.click();
        expect(follow.getAttribute('aria-pressed')).toBe('true');
        expect(requireElement(container, '[data-role="stage-mode"]').textContent).toBe('CHASE');
        expect(requireElement(container, '[data-action="select"]').hasAttribute('disabled')).toBe(true);
        expect(requireElement(container, '[data-action="release"]').hasAttribute('disabled')).toBe(true);

        // Schema source is documentation-only, not part of the catalog/load flow.
        requireElement<HTMLButtonElement>(container, '[data-action="open-schema"]').click();
        expect(requireElement(container, '[data-role="json-path"]').textContent).toBe('schema.json');
        expect(requireElement(container, '[data-role="json-source"]').textContent).toBe(
            '{\n  "$id": "schema",\n  "version": 1\n}'
        );
        expect(
            requireElement(container, '[data-action="open-schema"]').getAttribute('aria-pressed')
        ).toBe('true');
        expect(container.querySelectorAll('.catalog-item[data-model-id]').length).toBe(3);

        // Scene tab exposes static/direct/camera labels without engine claims.
        requireElement<HTMLButtonElement>(container, '[data-tab="scene"]').click();
        expect(
            requireElement<HTMLElement>(container, '[data-role="state-badges"]').textContent
        ).toContain('STATIC');
        expect(
            requireElement<HTMLElement>(container, '[data-role="scene-details"]').textContent
        ).toContain('Engine controlled');
    });

    it('keeps catalog counts/search/header unchanged by hidden library definitions', async () => {
        const { container, handle } = mount({ sources, pollIntervalMs: 0, ...libraryOptions });
        await handle.ready;

        // Hidden definitions must not add rows, weight, counts or header totals.
        expect(requireElement(container, '[data-role="catalog-count"]').textContent).toBe(
            '3 sources · 0 / 3 loaded'
        );
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('0 / 3');
        expect(requireElement(container, '[data-role="header-triangles"]').textContent).toBe('~3');
        expect(catalogIds(container)).toEqual([
            'landscapes/castle',
            'vehicles/car',
            'vehicles/unsafe'
        ]);

        // Search never reaches hidden ids/names/description/title, and visible
        // search behavior stays exactly the same.
        const search = requireElement<HTMLInputElement>(container, '[data-role="catalog-search"]');
        search.value = 'hiddendef';
        search.dispatchEvent(new window.Event('input', { bubbles: true }));
        expect(catalogIds(container)).toEqual([]);
        expect(requireElement(container, '[data-role="catalog-list"]').textContent).toBe(
            'No assets match “hiddendef”.'
        );
        search.value = 'hidden definition';
        search.dispatchEvent(new window.Event('input', { bubbles: true }));
        expect(catalogIds(container)).toEqual([]);
        search.value = 'coupe';
        search.dispatchEvent(new window.Event('input', { bubbles: true }));
        expect(catalogIds(container)).toEqual(['vehicles/car']);
    });

    it('disposes global listeners and simulated shortcuts', async () => {
        const { container, handle } = mount({ sources, pollIntervalMs: 0 });
        await handle.ready;
        requireElement<HTMLButtonElement>(container, '[data-view="follow"]').click();
        expect(requireElement(container, '[data-role="stage-mode"]').textContent).toBe('CHASE');
        handle.dispose();
        window.dispatchEvent(new window.KeyboardEvent('keydown', { code: 'KeyV', bubbles: true }));
        expect(requireElement(container, '[data-role="stage-mode"]').textContent).toBe('CHASE');
    });
});

describe('runtime failure fallback', () => {
    it('marks an error, keeps catalog/source usable and shows build instructions', async () => {
        const { container, handle } = mount({
            sources,
            pollIntervalMs: 0,
            loadEngine: async () => {
                throw new Error('wasm unavailable');
            }
        });
        await handle.ready;

        const status = requireElement<HTMLElement>(container, '[data-role="runtime-status"]');
        expect(status.dataset.status).toBe('error');
        expect(requireElement(container, '[data-role="runtime-label"]').textContent).toBe('Error');
        expect(requireElement(container, '[data-role="fallback-message"]').textContent).toBe(
            'WebAssembly/WebGL runtime failed to link: wasm unavailable'
        );
        expect(requireElement(container, '[data-role="engine-fallback"]').textContent).toContain(
            'yarn build:wasm'
        );
        expect(requireElement(container, '[data-role="engine-meta"]').textContent).toBe(
            'Static catalog · no wasm'
        );

        inspectFor(container, 'vehicles/car').click();
        expect(requireElement(container, '[data-role="selection-title"]').textContent).toBe('Coupe');
        expect(requireElement(container, '[data-role="json-source"]').textContent).toBe(
            safeJsonStringify(JSON.parse(carRaw) as unknown)
        );
        expect(requireElement(container, '[data-action="take-control"]').hasAttribute('disabled')).toBe(
            true
        );
        expect(toggleFor(container, 'vehicles/car').hasAttribute('disabled')).toBe(true);
    });
});

describe('cutscene transport', () => {
    it('detects film sources, badges/searches them and keeps Play disabled while unloaded', async () => {
        const { loaded } = liveEngine();
        const { container, handle } = mount({
            sources: filmSources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        // Startup policy is untouched: Hill Castle is still the one loaded source.
        expect(requireElement(container, '[data-role="catalog-count"]').textContent).toBe(
            '4 sources · 1 / 4 loaded'
        );
        expect(
            catalogCard(container, 'landscapes/tidebreak-beach').querySelector(
                '[data-role="catalog-film-badge"]'
            )?.textContent
        ).toBe('FILM');
        expect(
            catalogCard(container, 'landscapes/storm-shelf').querySelector(
                '[data-role="catalog-film-badge"]'
            )?.textContent
        ).toBe('FILM');
        expect(
            catalogCard(container, 'landscapes/castle').querySelector(
                '[data-role="catalog-film-badge"]'
            )
        ).toBeNull();

        // Film/cutscene metadata is searchable without changing non-film rows.
        const search = requireElement<HTMLInputElement>(container, '[data-role="catalog-search"]');
        search.value = 'film';
        search.dispatchEvent(new window.Event('input', { bubbles: true }));
        expect(catalogIds(container)).toEqual([
            'landscapes/storm-shelf',
            'landscapes/tidebreak-beach'
        ]);
        search.value = 'tidebreak arrival';
        search.dispatchEvent(new window.Event('input', { bubbles: true }));
        expect(catalogIds(container)).toEqual(['landscapes/tidebreak-beach']);
        search.value = '';
        search.dispatchEvent(new window.Event('input', { bubbles: true }));

        // Inspecting an unloaded film shows the source metadata and a disabled
        // Play; no engine call is made and no folder path is used as a clip id.
        inspectFor(container, 'landscapes/tidebreak-beach').click();
        expect(requireElement(container, '[data-role="selection-title"]').textContent).toBe(
            'Tidebreak Beach'
        );
        const transport = cutsceneRoot(container, 'selection');
        expect(transport.hidden).toBe(false);
        expect(cutsceneAction(container, 'selection', 'play').disabled).toBe(true);
        expect(cutsceneAction(container, 'selection', 'play').title).toBe(
            'Load this asset to play its cutscene'
        );
        expect(hasCutsceneAction(container, 'selection', 'pause')).toBe(false);
        expect(hasCutsceneAction(container, 'selection', 'stop')).toBe(false);
        expect(cutsceneSeek(container, 'selection').disabled).toBe(true);
        expect(cutsceneField(container, 'selection', 'cutscene-title').textContent).toBe(
            'Tidebreak Arrival'
        );
        expect(detailText(container, 'Cutscene')).toBe('Tidebreak Arrival');
        expect(detailText(container, 'Cutscene ID')).toBe('tidebreak-arrival');
        expect(detailText(container, 'Cutscene duration')).toBe('00:24 · loop');
        expect(detailText(container, 'Cutscene keys')).toBe('2 camera · 0 tracks');
        expect(
            requireElement<HTMLElement>(container, '[data-role="state-badges"]').textContent
        ).toContain('FILM');
        expect(
            requireElement<HTMLElement>(container, '[data-role="state-badges"]').textContent
        ).toContain('LOOP');
        expect(
            requireElement(container, '[data-role="scene-details"]').textContent
        ).toContain('Snapshot cutscene');

        // A non-film selected source hides only the selection transport.
        inspectFor(container, 'landscapes/castle').click();
        expect(transport.hidden).toBe(true);
    });

    it('plays the declared clip id and drives pause/resume/seek/stop from snapshots', async () => {
        const { calls, loaded } = liveEngine();
        const { container, handle } = mount({
            sources: filmSources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        inspectFor(container, 'landscapes/tidebreak-beach').click();
        toggleFor(container, 'landscapes/tidebreak-beach').click();
        expect(calls).toEqual(['load:Hill Castle', 'load:Tidebreak Beach']);
        expect(cutsceneAction(container, 'selection', 'play').disabled).toBe(false);

        cutsceneAction(container, 'selection', 'play').click();
        // Exact authored clip id, not the source folder. No local stop/pause.
        expect(calls).toEqual([
            'load:Hill Castle',
            'load:Tidebreak Beach',
            'cutscene-play:tidebreak-arrival'
        ]);
        expect(requireElement(container, '[data-role="stage-control"]').textContent).toBe(
            'CUTSCENE'
        );
        expect(cutsceneField(container, 'selection', 'cutscene-status').textContent).toBe(
            'playing'
        );
        expect(hasCutsceneAction(container, 'selection', 'pause')).toBe(true);
        expect(hasCutsceneAction(container, 'selection', 'resume')).toBe(false);
        expect(hasCutsceneAction(container, 'selection', 'stop')).toBe(true);
        expect(cutsceneSeek(container, 'selection').disabled).toBe(false);
        expect(cutsceneSeek(container, 'selection').max).toBe('24.5');
        expect(cutsceneField(container, 'selection', 'cutscene-time').textContent).toBe(
            '00:00 / 00:24'
        );
        expect(cutsceneField(container, 'selection', 'cutscene-loop').hidden).toBe(
            false
        );
        expect(
            cutsceneField(container, 'selection', 'cutscene-targets').textContent
        ).toBe('Unresolved targets: beach/boat');
        expect(detailText(container, 'Unresolved targets')).toBe('beach/boat');
        expect(detailText(container, 'Snapshot cutscene')).toBe(
            'Tidebreak Arrival · playing · 00:00 / 00:24'
        );

        cutsceneAction(container, 'selection', 'pause').click();
        expect(calls.at(-1)).toBe('cutscene-pause');
        expect(cutsceneField(container, 'selection', 'cutscene-status').textContent).toBe(
            'paused'
        );
        expect(hasCutsceneAction(container, 'selection', 'pause')).toBe(false);
        expect(hasCutsceneAction(container, 'selection', 'resume')).toBe(true);
        expect(requireElement(container, '[data-role="stage-control"]').textContent).toBe(
            'OBSERVE'
        );

        cutsceneAction(container, 'selection', 'resume').click();
        expect(calls.at(-1)).toBe('cutscene-resume');
        expect(cutsceneField(container, 'selection', 'cutscene-status').textContent).toBe(
            'playing'
        );

        const seek = cutsceneSeek(container, 'selection');
        seek.value = '3.2';
        seek.dispatchEvent(new window.Event('input', { bubbles: true }));
        expect(calls.at(-1)).toBe('cutscene-seek:3.2');
        expect(cutsceneField(container, 'selection', 'cutscene-time').textContent).toBe(
            '00:03 / 00:24'
        );
        expect(seek.value).toBe('3.2');

        // Snapshot polling re-renders the same value without dispatching a seek.
        const afterSeek = calls.length;
        handle.refreshSnapshot();
        expect(calls.length).toBe(afterSeek);
        expect(seek.value).toBe('3.2');

        cutsceneAction(container, 'selection', 'stop').click();
        expect(calls.at(-1)).toBe('cutscene-stop');
        expect(cutsceneField(container, 'selection', 'cutscene-status').textContent).toBe('idle');
        expect(requireElement(container, '[data-role="stage-control"]').textContent).toBe(
            'OBSERVE'
        );
        expect(hasCutsceneAction(container, 'selection', 'pause')).toBe(false);
        expect(hasCutsceneAction(container, 'selection', 'resume')).toBe(false);
        expect(hasCutsceneAction(container, 'selection', 'stop')).toBe(false);
        expect(cutsceneAction(container, 'selection', 'play').disabled).toBe(false);
        expect(detailText(container, 'Snapshot cutscene')).toBe(
            'no active clip · idle · 00:00 / 00:00'
        );
    });

    it('allows repeat seek after advance or stop/replay and only latches successful calls', async () => {
        const { calls, state, loaded } = liveEngine();
        const { container, handle } = mount({
            sources: filmSources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        inspectFor(container, 'landscapes/tidebreak-beach').click();
        toggleFor(container, 'landscapes/tidebreak-beach').click();
        cutsceneAction(container, 'selection', 'play').click();
        const seek = cutsceneSeek(container, 'selection');
        const seekTo = (seconds: number): void => {
            seek.value = String(seconds);
            seek.dispatchEvent(new window.Event('input', { bubbles: true }));
            seek.dispatchEvent(new window.Event('change', { bubbles: true }));
        };
        const seekCalls = (seconds: number): number =>
            calls.filter((call) => call === `cutscene-seek:${seconds}`).length;

        // One gesture (input + change) calls Rust exactly once.
        seekTo(5);
        expect(seekCalls(5)).toBe(1);
        seek.dispatchEvent(new window.Event('change', { bubbles: true }));
        expect(seekCalls(5)).toBe(1);

        // Playback advances between polls: the latch must clear so the user can
        // deliberately scrub back to the same numeric second.
        const timeline = state.cutscene as { time: number };
        timeline.time = 6.25;
        handle.refreshSnapshot();
        expect(seek.value).toBe('6.25');
        seekTo(5);
        expect(seekCalls(5)).toBe(2);

        // Stop then replay is a new timeline; seeking to the same value must call
        // the engine again instead of being blocked by a forever-cached 5.
        cutsceneAction(container, 'selection', 'stop').click();
        expect(cutsceneField(container, 'selection', 'cutscene-status').textContent).toBe('idle');
        cutsceneAction(container, 'selection', 'play').click();
        seekTo(5);
        expect(seekCalls(5)).toBe(3);

        // A failed seek is not recorded: the same value can be retried and reaches
        // the engine. Dispatch only input for the failure so the follow-up change is
        // the deliberate retry, exactly like a keyboard/pointer gesture.
        const originalSeek = loaded.engine.seek_cutscene;
        loaded.engine.seek_cutscene = () => {
            throw new Error('cinematic: transient seek failure');
        };
        seek.value = '7';
        seek.dispatchEvent(new window.Event('input', { bubbles: true }));
        expect(seekCalls(7)).toBe(0);
        expect(detailText(container, 'Last action')).toBe(
            'Seek failed: cinematic: transient seek failure'
        );
        loaded.engine.seek_cutscene = originalSeek;
        // The failed gesture is over; repeating it is a fresh deliberate seek (the
        // handler re-reads the range value, which the failed render did not latch).
        seekTo(7);
        expect(seekCalls(7)).toBe(1);

        // Poll/render of the authoritative time never synthesizes another seek.
        const afterRetry = calls.length;
        handle.refreshSnapshot();
        expect(calls.length).toBe(afterRetry);
        expect(seek.value).toBe('7');
    });

    it('locks Play during control, shows the pause warning, and never auto-resumes', async () => {
        const { calls, loaded } = liveEngine();
        const { container, handle } = mount({
            sources: filmSources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        inspectFor(container, 'landscapes/tidebreak-beach').click();
        toggleFor(container, 'landscapes/tidebreak-beach').click();
        expect(requireElement(container, '[data-action="take-control"]').getAttribute('title')).toBe(
            'Take control of engine entity landscape.tidebreak-beach · taking control pauses any cutscene'
        );
        cutsceneAction(container, 'selection', 'play').click();
        cutsceneAction(container, 'selection', 'pause').click();
        expect(calls).not.toContain('cutscene-resume');

        requireElement<HTMLButtonElement>(container, '[data-action="take-control"]').click();
        // Taking control pauses playback in Rust; the dashboard sends no stop or
        // pause command of its own and camera authority drops to DIRECT.
        expect(calls).not.toContain('cutscene-stop');
        expect(calls.filter((call) => call === 'cutscene-pause')).toHaveLength(1);
        expect(cutsceneField(container, 'selection', 'cutscene-status').textContent).toBe(
            'paused'
        );
        expect(requireElement(container, '[data-role="stage-control"]').textContent).toBe(
            'DIRECT'
        );
        const play = cutsceneAction(container, 'selection', 'play');
        expect(play.disabled).toBe(true);
        expect(play.title).toBe('Release control before playing a cutscene');
        const resume = cutsceneAction(container, 'selection', 'resume');
        expect(resume.hidden).toBe(false);
        expect(resume.disabled).toBe(true);
        expect(resume.title).toBe('Release control before resuming playback');

        const beforePlay = calls.length;
        play.click();
        expect(calls.length).toBe(beforePlay);

        // Release keeps the snapshot paused; Resume is now enabled but playback
        // does not restart until the operator explicitly clicks Resume.
        requireElement<HTMLButtonElement>(container, '[data-action="release"]').click();
        expect(calls.at(-1)).toBe('release');
        expect(calls).not.toContain('cutscene-resume');
        expect(cutsceneAction(container, 'selection', 'resume').disabled).toBe(false);
        expect(requireElement(container, '[data-role="stage-control"]').textContent).toBe(
            'OBSERVE'
        );
        expect(detailText(container, 'Snapshot cutscene')).toBe(
            'Tidebreak Arrival · paused · 00:00 / 00:24'
        );
    });

    it('keeps an active foreign timeline available when inspecting a non-film source', async () => {
        const { calls, loaded } = liveEngine();
        const { container, handle } = mount({
            sources: filmSources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        inspectFor(container, 'landscapes/tidebreak-beach').click();
        toggleFor(container, 'landscapes/tidebreak-beach').click();
        cutsceneAction(container, 'selection', 'play').click();
        // The selected film owns the transport for its own clip.
        expect(cutsceneRoot(container, 'active').hidden).toBe(true);

        inspectFor(container, 'vehicles/car').click();
        expect(cutsceneRoot(container, 'selection').hidden).toBe(true);
        const active = cutsceneRoot(container, 'active');
        expect(active.hidden).toBe(false);
        expect(cutsceneField(container, 'active', 'cutscene-title').textContent).toBe(
            'Tidebreak Arrival'
        );
        expect(hasCutsceneAction(container, 'active', 'play')).toBe(false);
        expect(cutsceneField(container, 'active', 'cutscene-status').textContent).toBe(
            'playing'
        );

        cutsceneAction(container, 'active', 'pause').click();
        expect(calls.at(-1)).toBe('cutscene-pause');
        expect(cutsceneField(container, 'active', 'cutscene-status').textContent).toBe(
            'paused'
        );
        cutsceneAction(container, 'active', 'resume').click();
        expect(calls.at(-1)).toBe('cutscene-resume');
        cutsceneAction(container, 'active', 'stop').click();
        expect(calls.at(-1)).toBe('cutscene-stop');
        expect(active.hidden).toBe(true);
        expect(requireElement(container, '[data-role="stage-control"]').textContent).toBe(
            'OBSERVE'
        );
    });

    it('starts a different clip through play_cutscene without local stop/pause', async () => {
        const { calls, loaded } = liveEngine();
        const { container, handle } = mount({
            sources: filmSources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        inspectFor(container, 'landscapes/tidebreak-beach').click();
        toggleFor(container, 'landscapes/tidebreak-beach').click();
        cutsceneAction(container, 'selection', 'play').click();

        inspectFor(container, 'landscapes/storm-shelf').click();
        toggleFor(container, 'landscapes/storm-shelf').click();
        expect(cutsceneRoot(container, 'active').hidden).toBe(false);
        expect(cutsceneAction(container, 'selection', 'play').disabled).toBe(false);
        // Simultaneous strips expose only applicable action buttons, keeping the
        // generic browser selectors unique (Play vs Pause/Resume/Stop).
        expect(container.querySelectorAll('[data-action="cutscene-play"]')).toHaveLength(1);
        expect(container.querySelectorAll('[data-action="cutscene-pause"]')).toHaveLength(1);
        expect(container.querySelectorAll('[data-action="cutscene-stop"]')).toHaveLength(1);
        const callCount = calls.length;
        cutsceneAction(container, 'selection', 'play').click();
        expect(calls.slice(callCount)).toEqual(['cutscene-play:storm-arrival']);
        expect(cutsceneField(container, 'selection', 'cutscene-title').textContent).toBe(
            'Storm Arrival'
        );
        expect(cutsceneRoot(container, 'active').hidden).toBe(true);
        expect(cutsceneField(container, 'selection', 'cutscene-status').textContent).toBe(
            'playing'
        );
        expect(requireElement(container, '[data-role="stage-control"]').textContent).toBe(
            'CUTSCENE'
        );
    });

    it('unloads a playing film and clears the active transport from the snapshot', async () => {
        const { calls, loaded } = liveEngine();
        const { container, handle } = mount({
            sources: filmSources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        inspectFor(container, 'landscapes/tidebreak-beach').click();
        toggleFor(container, 'landscapes/tidebreak-beach').click();
        cutsceneAction(container, 'selection', 'play').click();
        expect(calls.slice(0, 3)).toEqual([
            'load:Hill Castle',
            'load:Tidebreak Beach',
            'cutscene-play:tidebreak-arrival'
        ]);

        toggleFor(container, 'landscapes/tidebreak-beach').click();
        expect(calls.at(-1)).toBe('unload:landscape.tidebreak-beach');
        expect(calls).not.toContain('cutscene-stop');
        expect(requireElement(container, '[data-role="selection-title"]').textContent).toBe(
            'No asset selected'
        );
        expect(cutsceneRoot(container, 'selection').hidden).toBe(true);
        expect(cutsceneRoot(container, 'active').hidden).toBe(true);
        expect(requireElement(container, '[data-role="stage-control"]').textContent).toBe(
            'OBSERVE'
        );
        expect(requireElement(container, '[data-role="catalog-count"]').textContent).toBe(
            '4 sources · 1 / 4 loaded'
        );
    });

    it('shows the explicit rebuild message when a stale wasm lacks transport methods', async () => {
        const { loaded } = liveEngine();
        delete loaded.engine.play_cutscene;
        delete loaded.engine.pause_cutscene;
        delete loaded.engine.resume_cutscene;
        delete loaded.engine.seek_cutscene;
        delete loaded.engine.stop_cutscene;
        const { container, handle } = mount({
            sources: filmSources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        inspectFor(container, 'landscapes/tidebreak-beach').click();
        toggleFor(container, 'landscapes/tidebreak-beach').click();
        const transport = cutsceneRoot(container, 'selection');
        expect(transport.hidden).toBe(false);
        expect(cutsceneField(container, 'selection', 'cutscene-note').textContent).toBe(
            'Rebuild the engine for cutscene controls'
        );
        expect(cutsceneField(container, 'selection', 'cutscene-note').hidden).toBe(
            false
        );
        expect(cutsceneAction(container, 'selection', 'play').disabled).toBe(true);
        expect(cutsceneSeek(container, 'selection').disabled).toBe(true);

        // The non-film selection still hides its own transport; nothing throws.
        inspectFor(container, 'landscapes/castle').click();
        expect(transport.hidden).toBe(true);
    });
});

describe('live fake engine', () => {
    it('loads exactly the first sorted source and keeps the rest as unloaded sources', async () => {
        const { calls, loaded } = liveEngine();
        const { container, handle } = mount({
            sources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        // Only the deterministic default ran through Rust at startup.
        expect(calls).toEqual(['load:Hill Castle']);
        expect(
            requireElement<HTMLElement>(container, '[data-role="runtime-status"]').dataset.status
        ).toBe('ready');
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('1 / 3');
        expect(requireElement(container, '[data-role="header-triangles"]').textContent).toBe('2');
        expect(requireElement(container, '[data-role="catalog-count"]').textContent).toBe(
            '3 sources · 1 / 3 loaded'
        );
        expect(requireElement(container, '[data-role="engine-meta"]').textContent).toBe(
            'Bevy 0.20.1 · wasm · WebGL2'
        );
        expect(requireElement<HTMLElement>(container, '[data-role="engine-fallback"]').hidden).toBe(
            true
        );
        expect(requireElement(container, '[data-role="control-hint"]').textContent).toBe(
            'Drag to orbit · Wheel to zoom · WASD after taking control'
        );
        expect(requireElement(container, '[data-role="selection-title"]').textContent).toBe(
            'No asset selected'
        );

        // Full source list remains visible; only the first row is checked/loaded.
        expect(catalogIds(container)).toEqual([
            'landscapes/castle',
            'vehicles/car',
            'vehicles/unsafe'
        ]);
        expect(cardState(container, 'landscapes/castle')).toBe('loaded');
        expect(cardState(container, 'vehicles/car')).toBe('unloaded');
        expect(cardState(container, 'vehicles/unsafe')).toBe('unloaded');
        const castleToggle = toggleFor(container, 'landscapes/castle');
        expect(castleToggle.checked).toBe(true);
        expect(castleToggle.getAttribute('aria-checked')).toBe('true');
        expect(castleToggle.getAttribute('aria-label')).toBe('Unload Hill Castle');
        const carToggle = toggleFor(container, 'vehicles/car');
        expect(carToggle.checked).toBe(false);
        expect(carToggle.getAttribute('aria-checked')).toBe('false');
        expect(carToggle.getAttribute('aria-label')).toBe('Load Coupe');
        expect(carToggle.hasAttribute('disabled')).toBe(false);

        // Loaded metrics come from the live snapshot; unloaded rows stay source
        // estimates (never the removed root's cached/live summary).
        expect(cardMetricText(container, 'landscapes/castle')).toBe('2 tris · 6 verts · 1 parts');
        expect(cardMetricText(container, 'vehicles/car')).toBe(
            '1 tris · 3 verts · 1 parts source est.'
        );
        expect(cardMetricText(container, 'vehicles/unsafe')).toBeNull();

        // Search still reaches every source, loaded or not.
        const search = requireElement<HTMLInputElement>(container, '[data-role="catalog-search"]');
        search.value = 'coupe';
        search.dispatchEvent(new window.Event('input', { bubbles: true }));
        expect(catalogIds(container)).toEqual(['vehicles/car']);
        search.value = '';
        search.dispatchEvent(new window.Event('input', { bubbles: true }));
    });

    it('toggles any source with exact runtime ids, keeps rows, and reloads without duplicates', async () => {
        const { calls, loaded } = liveEngine();
        const { container, handle } = mount({
            sources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        // Loading is not inspection: toggling Coupe must not select it.
        toggleFor(container, 'vehicles/car').click();
        expect(calls).toEqual(['load:Hill Castle', 'load:Coupe']);
        expect(requireElement(container, '[data-role="selection-title"]').textContent).toBe(
            'No asset selected'
        );
        expect(toggleFor(container, 'vehicles/car').checked).toBe(true);
        expect(toggleFor(container, 'vehicles/car').getAttribute('aria-label')).toBe('Unload Coupe');
        expect(cardState(container, 'vehicles/car')).toBe('loaded');
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('2 / 3');
        expect(requireElement(container, '[data-role="header-triangles"]').textContent).toBe('3');
        expect(cardMetricText(container, 'vehicles/car')).toBe('1 tris · 3 verts · 1 parts');

        // Unload by the authored dotted id, not the catalog folder path. The row
        // stays in the list with its unloaded chip and source estimate.
        toggleFor(container, 'vehicles/car').click();
        expect(calls).toEqual(['load:Hill Castle', 'load:Coupe', 'unload:vehicle.coupe']);
        expect(toggleFor(container, 'vehicles/car').checked).toBe(false);
        expect(toggleFor(container, 'vehicles/car').getAttribute('aria-label')).toBe('Load Coupe');
        expect(cardState(container, 'vehicles/car')).toBe('unloaded');
        expect(cardMetricText(container, 'vehicles/car')).toBe(
            '1 tris · 3 verts · 1 parts source est.'
        );
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('1 / 3');
        expect(requireElement(container, '[data-role="header-triangles"]').textContent).toBe('2');
        expect(catalogIds(container)).toEqual([
            'landscapes/castle',
            'vehicles/car',
            'vehicles/unsafe'
        ]);

        // Clear the only loaded root: live canvas/engine stays usable, metrics are
        // honestly zero, and every source remains reloadable.
        toggleFor(container, 'landscapes/castle').click();
        expect(calls).toEqual([
            'load:Hill Castle',
            'load:Coupe',
            'unload:vehicle.coupe',
            'unload:landscape.hill-castle'
        ]);
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('0 / 3');
        expect(requireElement(container, '[data-role="header-triangles"]').textContent).toBe('0');
        expect(requireElement(container, '[data-role="catalog-count"]').textContent).toBe(
            '3 sources · 0 / 3 loaded'
        );
        expect(requireElement<HTMLElement>(container, '[data-role="runtime-status"]').dataset.status).toBe(
            'ready'
        );
        expect(requireElement<HTMLElement>(container, '.cinematic-app').dataset.engine).toBe('live');
        expect(requireElement<HTMLElement>(container, '[data-role="engine-fallback"]').hidden).toBe(
            true
        );
        expect(container.querySelector('#cinematic-canvas')).not.toBeNull();
        for (const modelId of ['landscapes/castle', 'vehicles/car', 'vehicles/unsafe']) {
            expect(toggleFor(container, modelId).checked).toBe(false);
            expect(cardState(container, modelId)).toBe('unloaded');
        }

        // Reloading after an unload succeeds exactly once; the fake would throw on a
        // duplicate root, which would surface as a load error/console error.
        toggleFor(container, 'landscapes/castle').click();
        expect(calls).toEqual([
            'load:Hill Castle',
            'load:Coupe',
            'unload:vehicle.coupe',
            'unload:landscape.hill-castle',
            'load:Hill Castle'
        ]);
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('1 / 3');
        expect(toggleFor(container, 'landscapes/castle').checked).toBe(true);
        expect(cardState(container, 'landscapes/castle')).toBe('loaded');
    });

    it('disables Take control for an authored inspect-only root but keeps inspection and selection', async () => {
        const { calls, loaded } = liveEngine();
        const { container, handle } = mount({
            sources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        // The default root is controllable and keeps the enabled action.
        inspectFor(container, 'landscapes/castle').click();
        const takeControl = requireElement<HTMLButtonElement>(
            container,
            '[data-action="take-control"]'
        );
        expect(takeControl.disabled).toBe(false);

        // The inspect-only fixture is selectable/viewable, but possession is
        // disabled with the authored flag surfaced in the title.
        toggleFor(container, 'vehicles/unsafe').click();
        inspectFor(container, 'vehicles/unsafe').click();
        expect(requireElement(container, '[data-role="selection-title"]').textContent).toBe(
            'Zeta <script>alert(1)</script>'
        );
        expect(
            requireElement<HTMLButtonElement>(container, '[data-action="select"]').disabled
        ).toBe(false);
        expect(takeControl.disabled).toBe(true);
        expect(takeControl.title).toBe(
            'Inspect-only · this entity is authored controllable:false'
        );
        expect(calls).not.toContain('control:probe.zeta');

        // The flag is per-root: loading/selecting a controllable source restores
        // the enabled action instead of latching the UI into inspect-only mode.
        toggleFor(container, 'vehicles/car').click();
        inspectFor(container, 'vehicles/car').click();
        expect(takeControl.disabled).toBe(false);
        expect(takeControl.title).toBe(
            'Take control of engine entity vehicle.coupe · taking control pauses any cutscene'
        );
    });

    it('keeps a failed load as an error row and allows retrying another/itself', async () => {
        const { calls, loaded, setLoadFailure } = liveEngine();
        const { container, handle } = mount({
            sources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        setLoadFailure('cinematic: model generation rejected');
        toggleFor(container, 'vehicles/car').click();
        expect(calls).toEqual(['load:Hill Castle', 'load:Coupe']);
        // Failed source stays a visible error row, not loaded and never fatal for
        // the rest of the dashboard.
        expect(cardState(container, 'vehicles/car')).toBe('error');
        expect(toggleFor(container, 'vehicles/car').checked).toBe(false);
        expect(catalogCard(container, 'vehicles/car').dataset.status).toBe('error');
        expect(catalogCard(container, 'vehicles/car').textContent).toContain(
            'cinematic: model generation rejected'
        );
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('1 / 3');
        expect(requireElement<HTMLElement>(container, '[data-role="runtime-status"]').dataset.status).toBe(
            'degraded'
        );

        // The default source still loaded; another source can be retried once Rust
        // accepts it without clearing the whole catalog.
        setLoadFailure(null);
        toggleFor(container, 'vehicles/car').click();
        expect(calls).toEqual(['load:Hill Castle', 'load:Coupe', 'load:Coupe']);
        expect(cardState(container, 'vehicles/car')).toBe('loaded');
        expect(toggleFor(container, 'vehicles/car').checked).toBe(true);
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('2 / 3');
        expect(requireElement<HTMLElement>(container, '[data-role="runtime-status"]').dataset.status).toBe(
            'ready'
        );
    });

    it('inspects an unloaded source locally and only engine-selects loaded targets', async () => {
        const { calls, loaded } = liveEngine();
        const { container, handle } = mount({
            sources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        // Unknown/unloaded source: source JSON is inspectable but no engine call is
        // made (no folder-path guess, no throw, no pretend-loaded card).
        inspectFor(container, 'vehicles/car').click();
        expect(calls).toEqual(['load:Hill Castle']);
        expect(requireElement(container, '[data-role="selection-title"]').textContent).toBe('Coupe');
        expect(requireElement(container, '[data-role="selection-meta"]').textContent).toBe(
            'VEHICLES · vehicle · 1 tris · 3 verts · 1 parts source est. · unloaded'
        );
        expect(requireElement(container, '[data-role="json-path"]').textContent).toBe(
            'vehicles/car.json'
        );
        expect(requireElement<HTMLButtonElement>(container, '[data-action="select"]').disabled).toBe(
            true
        );
        expect(
            requireElement<HTMLButtonElement>(container, '[data-action="take-control"]').disabled
        ).toBe(true);
        expect(requireElement(container, '[data-action="select"]').getAttribute('title')).toBe(
            'Load this asset before focusing/selecting it'
        );
        expect(requireElement(container, '[data-action="take-control"]').getAttribute('title')).toBe(
            'Load this asset before taking control'
        );
        // Clicking a disabled action is a no-op and never throws/selects.
        requireElement<HTMLButtonElement>(container, '[data-action="select"]').click();
        expect(calls).toEqual(['load:Hill Castle']);

        // Loading the inspected source enables engine actions; select/take_control
        // use the exact runtime entity id stored from the load summary.
        toggleFor(container, 'vehicles/car').click();
        expect(calls).toEqual(['load:Hill Castle', 'load:Coupe']);
        expect(requireElement(container, '[data-role="selection-meta"]').textContent).toBe(
            'VEHICLES · vehicle · 1 tris · 3 verts · 1 parts'
        );
        expect(requireElement<HTMLButtonElement>(container, '[data-action="select"]').disabled).toBe(
            false
        );
        expect(
            requireElement<HTMLButtonElement>(container, '[data-action="take-control"]').disabled
        ).toBe(false);
        requireElement<HTMLButtonElement>(container, '[data-action="select"]').click();
        expect(calls).toEqual(['load:Hill Castle', 'load:Coupe', 'select:vehicle.coupe']);
        expect(detailText(container, 'Engine selected')).toBe('vehicle.coupe');
        expect(detailText(container, 'Engine load')).toBe('loaded');

        // Removing the selected root clears inspector selection instead of leaving a
        // removed source highlighted; the other loaded source is still available.
        toggleFor(container, 'vehicles/car').click();
        expect(calls).toEqual([
            'load:Hill Castle',
            'load:Coupe',
            'select:vehicle.coupe',
            'unload:vehicle.coupe'
        ]);
        expect(requireElement(container, '[data-role="selection-title"]').textContent).toBe(
            'No asset selected'
        );
        expect(detailText(container, 'Engine selected')).toBe('—');
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('1 / 3');
    });

    it('unloads a controlled source by authored id, resets movement and follows the snapshot', async () => {
        const { calls, loaded } = liveEngine();
        const { container, handle } = mount({
            sources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        inspectFor(container, 'landscapes/castle').click();
        expect(calls).toEqual(['load:Hill Castle', 'select:landscape.hill-castle']);
        requireElement<HTMLButtonElement>(container, '[data-action="take-control"]').click();
        expect(calls).toContain('control:landscape.hill-castle');
        expect(requireElement(container, '[data-role="stage-control"]').textContent).toBe('DIRECT');
        expect(requireElement(container, '[data-role="control-hint"]').textContent).toBe(
            'W/S move · A/D turn/strafe · V views · Esc release'
        );

        // Hold W, then unload the controlled root from its sidebar checkbox.
        window.dispatchEvent(
            new window.KeyboardEvent('keydown', { code: 'KeyW', bubbles: true, cancelable: true })
        );
        expect(calls.at(-1)).toBe('key:KeyW:true');
        toggleFor(container, 'landscapes/castle').click();

        // Removal used the authored id and the held input was explicitly released
        // before the root disappeared; no keyup from the browser is required.
        expect(calls).toContain('unload:landscape.hill-castle');
        // The held key is released immediately before the removal request; the
        // fake records that exact order.
        expect(calls.slice(-2)).toEqual(['key:KeyW:false', 'unload:landscape.hill-castle']);
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('0 / 3');
        expect(requireElement(container, '[data-role="stage-control"]').textContent).toBe('OBSERVE');
        expect(requireElement(container, '[data-role="stage-mode"]').textContent).toBe('ORBIT');
        expect(requireElement(container, '[data-role="control-hint"]').textContent).toBe(
            'Drag to orbit · Wheel to zoom · WASD after taking control'
        );
        expect(requireElement(container, '[data-role="selection-title"]').textContent).toBe(
            'No asset selected'
        );
        expect(requireElement<HTMLButtonElement>(container, '[data-action="select"]').disabled).toBe(
            true
        );
        expect(
            requireElement<HTMLButtonElement>(container, '[data-action="take-control"]').disabled
        ).toBe(true);
        expect(detailText(container, 'Engine controlled')).toBe('—');
        expect(detailText(container, 'Engine selected')).toBe('—');
        expect(detailText(container, 'Entities')).toBe('0');
        expect(detailText(container, 'Model metrics')).toBe('0');
        expect(
            requireElement<HTMLElement>(container, '[data-role="runtime-status"]').dataset.status
        ).toBe('ready');
        expect(requireElement<HTMLElement>(container, '.cinematic-app').dataset.engine).toBe('live');

        // A later W press cannot move a removed root (snapshot has no control).
        const afterUnload = calls.length;
        window.dispatchEvent(
            new window.KeyboardEvent('keydown', { code: 'KeyW', bubbles: true, cancelable: true })
        );
        expect(calls.length).toBe(afterUnload);
    });

    it('keeps a failed unload checked and surfaces the error in stage and inspector', async () => {
        const { calls, loaded, setUnloadFailure } = liveEngine();
        const { container, handle } = mount({
            sources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        setUnloadFailure('cinematic: unknown entity "landscape.hill-castle"');
        toggleFor(container, 'landscapes/castle').click();

        expect(calls).toEqual(['load:Hill Castle', 'unload:landscape.hill-castle']);
        // Rust still has the root, so the local state and native checkbox must stay
        // loaded/checked (the native click flipped it; the re-render restores truth).
        expect(toggleFor(container, 'landscapes/castle').checked).toBe(true);
        expect(toggleFor(container, 'landscapes/castle').getAttribute('aria-checked')).toBe('true');
        expect(cardState(container, 'landscapes/castle')).toBe('loaded');
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('1 / 3');
        expect(requireElement(container, '[data-role="stage-message"]').textContent).toBe(
            'Unload failed: cinematic: unknown entity "landscape.hill-castle"'
        );
        expect(detailText(container, 'Last action')).toBe(
            'Unload failed: cinematic: unknown entity "landscape.hill-castle"'
        );

        // Authoritative polling must not erase the failed command before the user
        // can read it; a later successful action clears it.
        handle.refreshSnapshot();
        expect(requireElement(container, '[data-role="stage-message"]').textContent).toBe(
            'Unload failed: cinematic: unknown entity "landscape.hill-castle"'
        );
        expect(detailText(container, 'Last action')).toBe(
            'Unload failed: cinematic: unknown entity "landscape.hill-castle"'
        );

        // Recoverable: the same toggle unloads once Rust accepts it.
        setUnloadFailure(null);
        toggleFor(container, 'landscapes/castle').click();
        expect(calls).toEqual([
            'load:Hill Castle',
            'unload:landscape.hill-castle',
            'unload:landscape.hill-castle'
        ]);
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('0 / 3');
        expect(cardState(container, 'landscapes/castle')).toBe('unloaded');
        // The persistent error clears on the successful retry.
        expect(requireElement(container, '[data-role="stage-message"]').textContent).toBe('ready');
        expect(detailText(container, 'Last action')).toBeNull();
    });

    it('feeds the real wasm set_movement API when key/movement are absent', async () => {
        const { calls, loaded } = liveEngine();
        const movementCalls: [number, number, number][] = [];
        loaded.engine.set_movement = (forward, strafe, turn) =>
            movementCalls.push([forward, strafe, turn]);
        delete loaded.engine.key;
        const { container, handle } = mount({
            sources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        inspectFor(container, 'landscapes/castle').click();
        requireElement<HTMLButtonElement>(container, '[data-action="take-control"]').click();
        expect(requireElement(container, '[data-role="control-hint"]').textContent).toBe(
            'W/S move · A/D strafe · V views · Esc release'
        );
        expect(
            requireElement(container, '[data-role="control-hint"]').textContent
        ).not.toContain('keyboard feed unavailable');

        window.dispatchEvent(
            new window.KeyboardEvent('keydown', { code: 'KeyW', bubbles: true, cancelable: true })
        );
        window.dispatchEvent(
            new window.KeyboardEvent('keydown', { code: 'KeyD', bubbles: true, cancelable: true })
        );
        window.dispatchEvent(
            new window.KeyboardEvent('keyup', { code: 'KeyW', bubbles: true, cancelable: true })
        );
        window.dispatchEvent(
            new window.KeyboardEvent('keyup', { code: 'KeyD', bubbles: true, cancelable: true })
        );
        expect(movementCalls).toEqual([
            [1, 0, 0],
            [1, 1, 0],
            [0, 1, 0],
            [0, 0, 0]
        ]);
        expect(calls).toContain('control:landscape.hill-castle');

        // Control loss (Esc/release) resets the persistent analog feed to zero.
        movementCalls.length = 0;
        window.dispatchEvent(
            new window.KeyboardEvent('keydown', { code: 'KeyW', bubbles: true, cancelable: true })
        );
        window.dispatchEvent(
            new window.KeyboardEvent('keydown', { code: 'Escape', bubbles: true, cancelable: true })
        );
        expect(movementCalls).toEqual([[1, 0, 0], [0, 0, 0]]);
    });

    it('keeps the prior snapshot view when the engine rejects a camera change', async () => {
        const { loaded } = liveEngine();
        loaded.engine.set_view = () => {
            throw new Error('view rejected');
        };
        const { container, handle } = mount({
            sources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        const follow = requireElement<HTMLButtonElement>(container, '[data-view="follow"]');
        const orbit = requireElement<HTMLButtonElement>(container, '[data-view="orbit"]');
        follow.click();

        // The optimistic view must not stick: toolbar/stage/inspector report the
        // last authoritative snapshot (orbit) and surface the failure.
        expect(follow.getAttribute('aria-pressed')).toBe('false');
        expect(orbit.getAttribute('aria-pressed')).toBe('true');
        expect(requireElement(container, '[data-role="stage-mode"]').textContent).toBe('ORBIT');
        expect(requireElement(container, '[data-role="stage-message"]').textContent).toBe(
            'View change failed: view rejected'
        );
    });

    it('does not report ready until the snapshot confirms a rendered first frame', async () => {
        const { loaded, state } = liveEngine();
        // wasm constructor succeeded (engine object exists) but the Bevy adapter
        // has not ticked yet; snapshot.status can even say "ready" — the explicit
        // `ready` flag is authoritative.
        state.ready = false;
        state.status = 'ready';
        const { container, handle } = mount({
            sources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        expect(
            requireElement<HTMLElement>(container, '[data-role="runtime-status"]').dataset.status
        ).toBe('initializing');
        expect(requireElement(container, '[data-role="engine-state-label"]').textContent).toBe(
            'Initializing engine'
        );
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('1 / 3');

        // First Bevy tick flips the flag; the next poll promotes the dashboard.
        state.ready = true;
        handle.refreshSnapshot();
        expect(
            requireElement<HTMLElement>(container, '[data-role="runtime-status"]').dataset.status
        ).toBe('ready');
        expect(requireElement(container, '[data-role="runtime-label"]').textContent).toBe('Ready');
    });

    it('polls snapshots on its timer and clears it on dispose', async () => {
        vi.useFakeTimers();
        try {
            const { loaded, calls } = liveEngine();
            const original = loaded.engine.snapshot_json;
            let snapshots = 0;
            loaded.engine.snapshot_json = () => {
                snapshots += 1;
                return original.call(loaded.engine);
            };
            const { handle } = mount({
                sources,
                pollIntervalMs: 200,
                loadEngine: async () => loaded
            });
            await handle.ready;
            const initial = snapshots;
            vi.advanceTimersByTime(200);
            expect(snapshots).toBe(initial + 1);
            handle.dispose();
            vi.advanceTimersByTime(400);
            expect(snapshots).toBe(initial + 1);
            expect(calls).not.toContain('orbit:0,0');
        } finally {
            vi.useRealTimers();
        }
    });
});

describe('external GLB fixtures', () => {
    it('groups/sorts manifests separately and loads them through load_asset_json', async () => {
        const fake = liveEngine();
        const { container, handle } = mount({
            sources,
            assetSources,
            pollIntervalMs: 0,
            loadEngine: async () => fake.loaded
        });
        await handle.ready;

        // Startup policy is untouched: Hill Castle is still the one loaded source,
        // and both external rows remain visible as unloaded technical fixtures.
        expect(requireElement(container, '[data-role="catalog-count"]').textContent).toBe(
            '5 sources · 1 / 5 loaded'
        );
        expect(catalogIds(container)).toEqual([
            'landscapes/castle',
            'catalog/boombox',
            'catalog/rigged-figure',
            'vehicles/car',
            'vehicles/unsafe'
        ]);
        for (const modelId of ['catalog/boombox', 'catalog/rigged-figure']) {
            const card = catalogCard(container, modelId);
            expect(card.querySelector('.catalog-type')?.textContent).toBe('glb asset');
            expect(card.querySelector('.catalog-metrics')).toBeNull();
            expect(card.querySelector('[data-role="catalog-asset-status"]')).toBeNull();
            expect(toggleFor(container, modelId).checked).toBe(false);
        }
        expect(fake.calls).toEqual(['load:Hill Castle']);

        // Loading the asset calls exactly the new seam once and never falls back to
        // the procedural loader. The synchronous id is the authored runtime id.
        toggleFor(container, 'catalog/boombox').click();
        expect(fake.calls).toEqual(['load:Hill Castle', 'asset:fixture.boombox']);
        const assetBadge = requireElement<HTMLElement>(
            catalogCard(container, 'catalog/boombox'),
            '[data-role="catalog-asset-status"]'
        );
        expect(assetBadge.dataset.status).toBe('pending');
        expect(assetBadge.textContent).toBe('GLB pending');
        expect(cardState(container, 'catalog/boombox')).toBe('loaded');
        expect(fake.loadedModels.get('fixture.boombox')?.vertices).toBe(0);

        // Inspect exposes the manifest projection, provenance and the live readiness
        // row. Zero metrics are deliberately not printed as measured counts.
        inspectFor(container, 'catalog/boombox').click();
        expect(requireElement(container, '[data-role="selection-title"]').textContent).toBe(
            'PBR BoomBox (technical rendering fixture)'
        );
        expect(requireElement(container, '[data-role="json-path"]').textContent).toBe(
            'assets/catalog/boombox.json'
        );
        expect(requireElement(container, '[data-role="selection-meta"]').textContent).toBe(
            'TECHNICAL FIXTURES · glb asset · GLB pending'
        );
        expect(detailText(container, 'Source path')).toBe('assets/catalog/boombox.json');
        expect(detailText(container, 'Format')).toBe('cinematic.asset/v1 · external GLB');
        expect(detailText(container, 'Asset source')).toBe('assets/fixtures/BoomBox.glb');
        expect(detailText(container, 'Asset scene')).toBe('0');
        expect(detailText(container, 'Local bounds')).toBe(
            'min -0.0099, -0.0098, -0.0101 · max 0.0099, 0.0098, 0.0101'
        );
        expect(detailText(container, 'Root placement')).toBe(
            't 24, 0.2345, -3 · r 0, 0, 0° · s 24, 24, 24 · inspect-only'
        );
        expect(detailText(container, 'License')).toBe('CC0-1.0');
        expect(detailText(container, 'Author')).toBe('Microsoft');
        expect(detailText(container, 'Source URL')).toBe(
            'https://github.com/KhronosGroup/glTF-Sample-Assets/tree/e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea/Models/BoomBox'
        );
        expect(detailText(container, 'Attribution')).toBe('BoomBox by Microsoft');
        expect(detailText(container, 'Asset status')).toBe('pending');
        expect(detailText(container, 'Entity metrics')).toBe('—');
        expect(detailText(container, 'Source metrics')).toBeNull();
        expect(requireElement<HTMLButtonElement>(container, '[data-action="take-control"]').disabled).toBe(
            true
        );
        expect(requireElement<HTMLButtonElement>(container, '[data-action="take-control"]').title).toBe(
            'Inspect-only · this entity is authored controllable:false'
        );

        // Ready -> failed transitions come from the snapshot only, and a failed GLB
        // is terminal (retry = unload + reload), never an indefinite spinner.
        fake.setAssetStatus('fixture.boombox', 'ready');
        handle.refreshSnapshot();
        expect(
            requireElement<HTMLElement>(
                catalogCard(container, 'catalog/boombox'),
                '[data-role="catalog-asset-status"]'
            ).dataset.status
        ).toBe('ready');
        expect(requireElement(container, '[data-role="selection-meta"]').textContent).toContain(
            'GLB ready'
        );
        expect(detailText(container, 'Asset status')).toBe('ready');

        fake.setAssetStatus('fixture.boombox', 'failed', 'HTTP 404 for assets/fixtures/BoomBox.glb');
        handle.refreshSnapshot();
        const failedBadge = requireElement<HTMLElement>(
            catalogCard(container, 'catalog/boombox'),
            '[data-role="catalog-asset-status"]'
        );
        expect(failedBadge.dataset.status).toBe('failed');
        expect(failedBadge.textContent).toBe('GLB failed');
        expect(
            catalogCard(container, 'catalog/boombox').querySelector('.catalog-error')?.textContent
        ).toBe('HTTP 404 for assets/fixtures/BoomBox.glb');
        expect(detailText(container, 'Asset status')).toBe(
            'failed · HTTP 404 for assets/fixtures/BoomBox.glb'
        );
        expect(
            requireElement<HTMLElement>(container, '[data-role="runtime-status"]').dataset.status
        ).toBe('degraded');
        const retry = requireElement<HTMLButtonElement>(
            container,
            '[data-action="retry-model"][data-model-id="catalog/boombox"]'
        );
        expect(retry.textContent).toBe('Retry');
        expect(fake.calls).toEqual([
            'load:Hill Castle',
            'asset:fixture.boombox',
            'select:fixture.boombox'
        ]);
        retry.click();
        expect(fake.calls).toEqual([
            'load:Hill Castle',
            'asset:fixture.boombox',
            'select:fixture.boombox',
            'unload:fixture.boombox',
            'asset:fixture.boombox'
        ]);
        const retriedBadge = requireElement<HTMLElement>(
            catalogCard(container, 'catalog/boombox'),
            '[data-role="catalog-asset-status"]'
        );
        expect(retriedBadge.dataset.status).toBe('pending');

        // Unload uses the common model id and leaves the source row visible.
        toggleFor(container, 'catalog/boombox').click();
        expect(fake.calls.at(-1)).toBe('unload:fixture.boombox');
        expect(cardState(container, 'catalog/boombox')).toBe('unloaded');
        expect(catalogCard(container, 'catalog/boombox').querySelector('[data-role="catalog-asset-status"]')).toBeNull();
        expect(fake.loadedModels.has('fixture.boombox')).toBe(false);
    });

    it('reports a stale wasm package instead of crashing on an external load', async () => {
        const base = liveEngine();
        const { load_asset_json: _omit, ...engineWithoutAssetLoader } = base.loaded.engine;
        const { container, handle } = mount({
            sources,
            assetSources,
            pollIntervalMs: 0,
            loadEngine: async () => ({
                ...base.loaded,
                engine: engineWithoutAssetLoader as CinematicEngineApi
            })
        });
        await handle.ready;

        toggleFor(container, 'catalog/boombox').click();
        expect(base.calls).toEqual(['load:Hill Castle']);
        expect(cardState(container, 'catalog/boombox')).toBe('error');
        expect(
            catalogCard(container, 'catalog/boombox').querySelector('.catalog-error')?.textContent
        ).toBe(ASSET_LOADER_REBUILD_MESSAGE);
        expect(toggleFor(container, 'catalog/boombox').checked).toBe(false);
    });

    it('keeps procedural-only catalogs free of asset badges and rows', async () => {
        const fake = liveEngine();
        const { container, handle } = mount({
            sources,
            pollIntervalMs: 0,
            loadEngine: async () => fake.loaded
        });
        await handle.ready;
        inspectFor(container, 'vehicles/car').click();
        expect(detailText(container, 'Asset status')).toBeNull();
        expect(
            catalogCard(container, 'vehicles/car').querySelector('[data-role="catalog-asset-status"]')
        ).toBeNull();
        expect(container.querySelectorAll('[data-role="catalog-asset-status"]').length).toBe(0);
    });

    it('keeps a malformed manifest visible but never loadable', async () => {
        const { container, handle } = mount({
            sources,
            assetSources: { '../../assets/catalog/broken.json': '{' },
            pollIntervalMs: 0
        });
        await handle.ready;
        const broken = catalogCard(container, 'catalog/broken');
        expect(broken.dataset.status).toBe('error');
        expect(broken.querySelector('.catalog-type')?.textContent).toBe('invalid json');
        expect(broken.querySelector('.catalog-error')?.textContent).toMatch(/JSON/);
        expect(toggleFor(container, 'catalog/broken').disabled).toBe(true);
    });
});
