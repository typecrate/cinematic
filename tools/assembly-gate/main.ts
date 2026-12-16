/**
 * Real-browser acceptance page for `cinematic.assembly/v1`.
 *
 * Served by Vite (root = this directory, publicDir = package public/) and driven
 * by tools/assembly-browser-gate.ts through Playwright. The assembly is a HIDDEN
 * test fixture: it is never added to the dashboard catalog and uses only the
 * existing shipped GLBs (BoomBox x4 + RiggedFigure x1). This page proves the real
 * wasm seam (library registration, one instance, per-leaf status, animation
 * commands, unload/reload) without changing startup behavior.
 *
 * Resource manifests are authored inline so the gate has no dependency on
 * content-authoring tools. Bounds are the declared local AABBs from
 * assets/catalog/boombox.json / rigged-figure.json (the adapter does not parse
 * them for rendering; they derive assembly bounds only).
 *
 * T41 additions (all hidden fixtures, still no changes to shipped assets):
 *   * failure fixtures: missing URI, bad scene index, bad authored clip, and
 *   * retry fixtures backed by `/gate/*.glb` Vite middleware that fails once then
 *     serves a real GLB (proves failed sources/entries are re-armed on retry),
 *   * a slow GLB (`/gate/slow.glb`, delayed response) for unload-during-pending
 *     and staggered-readiness phase-sync scenarios,
 *   * two independent-group RiggedFigure leaves (+-1.3 x) for independent
 *     pause/speed/seek, and two coincident leaves sharing one group (fast +
 *     slow source) compared against a single-figure reference at the same pose.
 */

const BOOMBOX_ASSET = {
    schema: 'cinematic.asset/v1',
    id: 'gate.boombox',
    name: 'BoomBox (gate fixture)',
    source: { uri: 'assets/fixtures/BoomBox.glb', scene: 0 },
    bounds: {
        min: [-0.009921154, -0.00977163, -0.0100762453],
        max: [0.009921154, 0.00977163, 0.0100762453]
    },
    root: {
        // 24x makes the tiny sample prop readable; y lifts it onto the ground.
        transform: { translation: [0.0, 0.238, 0.0], scale: [24.0, 24.0, 24.0] },
        controllable: false
    }
};

const FIGURE_ASSET = {
    schema: 'cinematic.asset/v1',
    id: 'gate.figure',
    name: 'Rigged Figure (gate fixture)',
    source: {
        uri: 'assets/fixtures/RiggedFigure.glb',
        scene: 0
        // No manifest default animation here: the gate drives the clip explicitly
        // through the assembly animation command so pause/play/seek are provable.
    },
    bounds: {
        min: [-0.589461, 0.0, -0.13092],
        max: [0.589464, 1.476, 0.239956]
    },
    root: { transform: {}, controllable: false }
};

const ASSEMBLY = {
    schema: 'cinematic.assembly/v1',
    id: 'gate.assembly',
    name: 'Gate Assembly (4 BoomBox + 1 RiggedFigure)',
    group: 'gate',
    root: { transform: {}, controllable: true },
    animation_groups: {
        figure: { clip: 0, play: false, repeat: true, speed: 1.0, time: 0.0 }
    },
    components: [
        {
            name: 'boombox-a',
            asset: 'gate.boombox',
            transform: { translation: [-1.2, 0.0, -1.2] }
        },
        {
            name: 'boombox-b',
            asset: 'gate.boombox',
            transform: { translation: [-0.4, 0.0, -1.2] }
        },
        {
            name: 'boombox-c',
            asset: 'gate.boombox',
            transform: { translation: [0.4, 0.0, -1.2] }
        },
        {
            name: 'boombox-d',
            asset: 'gate.boombox',
            transform: { translation: [1.2, 0.0, -1.2] }
        },
        {
            name: 'figure',
            asset: 'gate.figure',
            animation_group: 'figure',
            transform: { translation: [0.0, 0.0, 0.4] }
        }
    ]
};

// Failure/recovery fixtures. `gate/retry-*.glb` and `gate/slow.glb` are served by
// middleware in tools/assembly-browser-gate.ts (first attempt 404 / delayed GLB);
// every other URI is a shipped fixture under public/.
const MISSING_ASSET = {
    schema: 'cinematic.asset/v1',
    id: 'gate.missing',
    name: 'Missing source fixture',
    source: { uri: 'assets/fixtures/does-not-exist.glb', scene: 0 },
    bounds: { min: [-0.5, 0.0, -0.5], max: [0.5, 1.0, 0.5] },
    root: { transform: {}, controllable: false }
};

const RETRY_FIGURE_ASSET = {
    schema: 'cinematic.asset/v1',
    id: 'gate.retry-figure',
    name: 'Retry assembly source fixture',
    source: { uri: 'gate/retry-assembly.glb', scene: 0 },
    bounds: FIGURE_ASSET.bounds,
    root: { transform: {}, controllable: false }
};

const RETRY_LEGACY_ASSET = {
    schema: 'cinematic.asset/v1',
    id: 'gate.retry-legacy',
    name: 'Retry legacy row fixture',
    source: { uri: 'gate/retry-legacy.glb', scene: 0 },
    bounds: FIGURE_ASSET.bounds,
    root: { transform: {}, controllable: false }
};

const BAD_SCENE_ASSET = {
    schema: 'cinematic.asset/v1',
    id: 'gate.bad-scene',
    name: 'Bad scene fixture',
    source: { uri: 'assets/fixtures/RiggedFigure.glb', scene: 9 },
    bounds: FIGURE_ASSET.bounds,
    root: { transform: {}, controllable: false }
};

const SLOW_FIGURE_ASSET = {
    schema: 'cinematic.asset/v1',
    id: 'gate.slow-figure',
    name: 'Delayed RiggedFigure fixture (shared group)',
    source: { uri: 'gate/slow.glb', scene: 0 },
    bounds: FIGURE_ASSET.bounds,
    root: { transform: {}, controllable: false }
};

// A third delayed URI for the T48 pre-ready-command scenario. Loading and
// commanding in the same JS tick is the exact probe T46 reported: the command is
// runtime state, not authored state, so it must not fail the leaf at spawn.
const PRE_READY_FIGURE_ASSET = {
    schema: 'cinematic.asset/v1',
    id: 'gate.pre-ready-figure',
    name: 'Delayed RiggedFigure fixture (pre-ready command)',
    source: { uri: 'gate/slow-warning.glb', scene: 0 },
    bounds: FIGURE_ASSET.bounds,
    root: { transform: {}, controllable: false }
};

// A second delayed URI so the unload-during-pending scenario never warms the
// shared-group source (the shared-group fixture needs genuinely staggered
// readiness, i.e. an uncached delayed fetch).
const SLOW_UNLOAD_ASSET = {
    schema: 'cinematic.asset/v1',
    id: 'gate.slow-unload-figure',
    name: 'Delayed RiggedFigure fixture (unload during pending)',
    source: { uri: 'gate/slow-unload.glb', scene: 0 },
    bounds: FIGURE_ASSET.bounds,
    root: { transform: {}, controllable: false }
};

const failingAssembly = (id: string, asset: string) => ({
    schema: 'cinematic.assembly/v1',
    id,
    name: `${id} (gate fixture)`,
    components: [{ name: 'leaf', asset }]
});

const MISSING_ASSEMBLY = failingAssembly('gate.missing-assembly', 'gate.missing');
const RETRY_ASSEMBLY = failingAssembly('gate.retry-assembly', 'gate.retry-figure');
const BAD_SCENE_ASSEMBLY = failingAssembly('gate.bad-scene-assembly', 'gate.bad-scene');
const SLOW_ASSEMBLY = failingAssembly('gate.slow-unload-assembly', 'gate.slow-unload-figure');

// A clip index the RiggedFigure source cannot resolve: readiness must fail at
// spawn (validation before the scene is requested).
const BAD_CLIP_ASSEMBLY = {
    schema: 'cinematic.assembly/v1',
    id: 'gate.bad-clip-assembly',
    name: 'Bad clip fixture',
    animation_groups: { bad: { clip: 9, play: true, repeat: true, speed: 1.0, time: 0.0 } },
    components: [{ name: 'leaf', asset: 'gate.figure', animation_group: 'bad' }]
};

// T48 pre-ready-command fixtures. Authored clip 0 is valid; the gate commands clip
// 9 in the same tick as the load, before the delayed source can be ready.
const PRE_READY_CLIP_ASSEMBLY = {
    schema: 'cinematic.assembly/v1',
    id: 'gate.pre-ready-clip',
    name: 'Pre-ready invalid clip fixture',
    animation_groups: { pre: { clip: 0, play: false, repeat: true, speed: 1.0, time: 0.0 } },
    components: [{ name: 'leaf', asset: 'gate.pre-ready-figure', animation_group: 'pre' }]
};

// BoomBox has no animations and no AnimationPlayer: a pre-ready clip command is a
// command-time no-player case, not an authored animation request.
const PRE_READY_NO_PLAYER_ASSEMBLY = {
    schema: 'cinematic.assembly/v1',
    id: 'gate.pre-ready-no-player',
    name: 'Pre-ready no-player fixture',
    components: [{ name: 'leaf', asset: 'gate.boombox' }]
};

// Two RiggedFigure leaves in INDEPENDENT groups, separated left/right so the gate
// can diff canvas halves and prove pause/speed/seek are per group.
const INDEPENDENT_ASSEMBLY = {
    schema: 'cinematic.assembly/v1',
    id: 'gate.independent',
    name: 'Independent group fixture',
    animation_groups: {
        'left-state': { clip: 0, play: false, repeat: true, speed: 1.0, time: 0.0 },
        'right-state': { clip: 0, play: false, repeat: true, speed: 1.0, time: 0.0 }
    },
    components: [
        {
            name: 'left',
            asset: 'gate.figure',
            animation_group: 'left-state',
            transform: { translation: [-1.3, 0.0, 0.0] }
        },
        {
            name: 'right',
            asset: 'gate.figure',
            animation_group: 'right-state',
            transform: { translation: [1.3, 0.0, 0.0] }
        }
    ]
};

// Two coincident leaves sharing one group. `slow` resolves ~900 ms after `fast`,
// which is the staggered-readiness case T39 reported as drifting.
const SHARED_GROUP_ASSEMBLY = {
    schema: 'cinematic.assembly/v1',
    id: 'gate.shared',
    name: 'Shared group fixture',
    animation_groups: { pair: { clip: 0, play: true, repeat: true, speed: 1.0, time: 0.0 } },
    components: [
        { name: 'fast', asset: 'gate.figure', animation_group: 'pair', transform: { translation: [0, 0, 0] } },
        { name: 'slow', asset: 'gate.slow-figure', animation_group: 'pair', transform: { translation: [0, 0, 0] } }
    ]
};

// Single coincident figure at the exact same pose/position as `gate.shared`; the
// gate compares paused rasters to prove both shared leaves render one coherent
// pose (a desynced leaf would ghost).
const SOLO_ASSEMBLY = {
    schema: 'cinematic.assembly/v1',
    id: 'gate.solo',
    name: 'Solo reference fixture',
    animation_groups: { solo: { clip: 0, play: false, repeat: true, speed: 1.0, time: 0.6 } },
    components: [
        { name: 'solo', asset: 'gate.figure', animation_group: 'solo', transform: { translation: [0, 0, 0] } }
    ]
};

interface GateEngine {
    load_asset_json(json: string): string;
    register_asset_library_json(json: string): string;
    register_assembly_library_json(json: string): string;
    load_assembly_json(jsonOrId: string): string;
    animation_command_json(json: string): void;
    unload_model(id: string): void;
    snapshot_json(): string;
}

interface GateResult {
    ok: boolean;
    id?: string;
    message?: string;
}

interface GateApi {
    engine: GateEngine;
    register(): void;
    load(): string;
    unload(): void;
    /** Load the BoomBox fixture as an unrelated legacy asset catalog row. */
    loadLegacyAsset(): string;
    unloadLegacyAsset(): void;
    animate(command: Record<string, unknown>): void;
    snapshot(): string;

    /** Register every failure/recovery/animation fixture (idempotent in core). */
    registerFixtures(): void;
    /** Load a library assembly id; returns the core error text instead of throwing. */
    tryLoad(id: string): GateResult;
    /** Load a legacy asset document (registered library definition); non-throwing. */
    loadAsset(json: string): GateResult;
    /** Unload one id (idempotent: unknown ids are ignored by core). */
    unloadAny(id: string): void;
    /** Unload + reload an assembly in ONE JS tick (same-frame retry path). */
    retryAssembly(id: string): GateResult;
    /** Unload + reload a legacy asset row in ONE JS tick (same-frame retry path). */
    retryLegacy(id: string, json: string): GateResult;
    /** Load the retry legacy fixture (first request 404s). */
    loadLegacyRetry(): GateResult;
    /** Unload + reload the retry legacy fixture in ONE JS tick. */
    retryLegacyRetry(): GateResult;
    /** Send an animation command for an arbitrary target instance. */
    command(target: string, command: Record<string, unknown>): void;
    /** Load an assembly and issue one command in the SAME JS tick (pre-ready path). */
    loadAnimated(id: string, command: Record<string, unknown>): GateResult;
}

declare global {
    interface Window {
        assemblyGate?: GateApi;
    }
}

const canvas = document.querySelector<HTMLCanvasElement>('#cinematic-canvas');
if (!canvas) throw new Error('gate canvas missing');

const module = (await import(/* @vite-ignore */ `${import.meta.env.BASE_URL}pkg/cinematic_engine.js`)) as {
    default?: () => Promise<unknown> | unknown;
    CinematicEngine?: new (selector: string) => GateEngine;
};
if (typeof module.default === 'function') await module.default();
if (typeof module.CinematicEngine !== 'function') {
    throw new Error('generated wasm package is missing CinematicEngine');
}

const engine = new module.CinematicEngine('#cinematic-canvas');

window.assemblyGate = {
    engine,
    register() {
        engine.register_asset_library_json(JSON.stringify(BOOMBOX_ASSET));
        engine.register_asset_library_json(JSON.stringify(FIGURE_ASSET));
        engine.register_assembly_library_json(JSON.stringify(ASSEMBLY));
    },
    load() {
        // Register every pass: identical documents are idempotent in core, which
        // also proves the documented re-registration contract on reload.
        const api = window.assemblyGate;
        api?.register();
        return engine.load_assembly_json(JSON.stringify(ASSEMBLY));
    },
    unload() {
        engine.unload_model(ASSEMBLY.id);
    },
    loadLegacyAsset() {
        return engine.load_asset_json(JSON.stringify(BOOMBOX_ASSET));
    },
    unloadLegacyAsset() {
        engine.unload_model(BOOMBOX_ASSET.id);
    },
    animate(command) {
        engine.animation_command_json(
            JSON.stringify({ action: 'set_animation', target: ASSEMBLY.id, ...command })
        );
    },
    snapshot() {
        return engine.snapshot_json();
    },
    registerFixtures() {
        for (const asset of [
            BOOMBOX_ASSET,
            FIGURE_ASSET,
            MISSING_ASSET,
            RETRY_FIGURE_ASSET,
            RETRY_LEGACY_ASSET,
            BAD_SCENE_ASSET,
            SLOW_FIGURE_ASSET,
            SLOW_UNLOAD_ASSET,
            PRE_READY_FIGURE_ASSET
        ]) {
            engine.register_asset_library_json(JSON.stringify(asset));
        }
        for (const assembly of [
            MISSING_ASSEMBLY,
            RETRY_ASSEMBLY,
            BAD_SCENE_ASSEMBLY,
            SLOW_ASSEMBLY,
            BAD_CLIP_ASSEMBLY,
            PRE_READY_CLIP_ASSEMBLY,
            PRE_READY_NO_PLAYER_ASSEMBLY,
            INDEPENDENT_ASSEMBLY,
            SHARED_GROUP_ASSEMBLY,
            SOLO_ASSEMBLY
        ]) {
            engine.register_assembly_library_json(JSON.stringify(assembly));
        }
    },
    tryLoad(id) {
        try {
            // The wasm facade returns the entity summary JSON, not the raw id.
            const summary = JSON.parse(engine.load_assembly_json(id)) as { id?: string };
            return { ok: true, id: summary.id };
        } catch (error) {
            return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
    },
    loadAsset(json) {
        try {
            const summary = JSON.parse(engine.load_asset_json(json)) as { id?: string };
            return { ok: true, id: summary.id };
        } catch (error) {
            return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
    },
    unloadAny(id) {
        try {
            engine.unload_model(id);
        } catch {
            // Unknown ids are a no-op for the gate (core rejects them).
        }
    },
    retryAssembly(id) {
        const api = window.assemblyGate;
        api?.unloadAny(id);
        return api?.tryLoad(id) ?? { ok: false, message: 'gate api missing' };
    },
    retryLegacy(id, json) {
        const api = window.assemblyGate;
        api?.unloadAny(id);
        return api?.loadAsset(json) ?? { ok: false, message: 'gate api missing' };
    },
    loadLegacyRetry() {
        const api = window.assemblyGate;
        return api?.loadAsset(JSON.stringify(RETRY_LEGACY_ASSET)) ?? {
            ok: false,
            message: 'gate api missing'
        };
    },
    retryLegacyRetry() {
        const api = window.assemblyGate;
        return (
            api?.retryLegacy(RETRY_LEGACY_ASSET.id, JSON.stringify(RETRY_LEGACY_ASSET)) ?? {
                ok: false,
                message: 'gate api missing'
            }
        );
    },
    command(target, command) {
        engine.animation_command_json(
            JSON.stringify({ action: 'set_animation', target, ...command })
        );
    },
    loadAnimated(id, command) {
        const api = window.assemblyGate;
        const result = api?.tryLoad(id) ?? { ok: false, message: 'gate api missing' };
        if (result.ok) api?.command(id, command);
        return result;
    }
};
