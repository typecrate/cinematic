/**
 * Browser-side loader for the Rust/wasm-bindgen cinematic engine.
 *
 * Contract with the Rust owner (method names intentionally snake_case because
 * wasm-bindgen preserves them):
 *   new CinematicEngine('#cinematic-canvas')
 *   load_model_json(raw): string
 *   unload_model(id) // synchronous removal; unknown id throws
 *   select(id), take_control(id), release_control()
 *   set_view('orbit'|'follow'|'pov')
 *   orbit(dx, dy), zoom(amount), reset_camera()
 *   snapshot_json(): string
 * Optional feed/focus helpers: movement(x,z) compatibility alias,
 * key(code,pressed), set_movement(forward,strafe,turn) (the real wasm export),
 * focus(id).
 *
 * Cutscene transport seam (frozen with the Rust owner; all synchronous):
 *   play_cutscene(id), pause_cutscene(), resume_cutscene(),
 *   seek_cutscene(seconds), stop_cutscene()
 * `play_cutscene` takes the authored `root.cutscene.id` from the source JSON.
 * These methods are OPTIONAL in this interface so a stale generated wasm build
 * still loads and the dashboard can show an explicit rebuild message instead of
 * silently offering dead controls.
 *
 * The generated package is NOT imported statically: `pkg/cinematic_engine.js`
 * and `pkg/cinematic_engine_bg.wasm` are build artifacts produced separately
 * (`yarn build:wasm`) and served under Vite's BASE_URL. `loadEngine` accepts an
 * injected `loadModule` so unit tests never import real wasm or Bevy types.
 * Importing this module has no side effects (no wasm init, no browser access
 * beyond resolving the URL inside functions).
 */

import type { CameraView } from './snapshot';

// Methods the dashboard requires. Keep this interface authoritative; the UI
// imports these types and never the generated *.d.ts.
export interface CinematicEngineApi {
    /** Parse a universal model JSON string, generate it in Rust, return a summary JSON string. */
    load_model_json(rawJsonText: string): string;
    /**
     * Parse a `cinematic.asset/v1` manifest, register it as `pending` and return
     * its stable runtime id (or an entity-summary JSON that carries it — the
     * dashboard normalizes either). Fetching/decoding the GLB is the renderer
     * adapter's asynchronous job; readiness is reported through the snapshot's
     * optional `asset` object. Validation/duplicate failures throw with the same
     * synchronous semantics as `load_model_json`.
     *
     * Declared on the interface but deliberately NOT part of REQUIRED_METHODS: a
     * stale generated wasm package must still link procedural models, while an
     * asset load on it fails with ASSET_LOADER_REBUILD_MESSAGE.
     */
    load_asset_json(rawJsonText: string): string;
    /**
     * Register a `cinematic.asset/v1` manifest as an assembly library definition
     * (stable id, no catalog row, no I/O). Idempotent for an identical document.
     * Optional like every assembly method: a stale wasm package must still link.
     */
    register_asset_library_json?(rawJsonText: string): string;
    /** Register a `cinematic.assembly/v1` manifest as a library definition. */
    register_assembly_library_json?(rawJsonText: string): string;
    /**
     * Load one assembly instance by library id or authored document (raw JSON
     * whose trimmed value starts with '{'). Returns the runtime id / entity
     * summary, exactly like `load_asset_json`. The additive snapshot `assembly`
     * object reports per-leaf readiness and desired animation state.
     */
    load_assembly_json?(rawJsonOrId: string): string;
    /**
     * Apply one animation command:
     * `{"action":"set_animation","target":"<instance id>","group"|"component":
     * "...", "clip"?, "play"?, "repeat"?, "speed"?, "time"?}`.
     */
    animation_command_json?(commandJson: string): void;
    /**
     * Remove a previously loaded model root by its exact runtime entity id — the
     * `id` returned by that model's `load_model_json` summary (e.g.
     * "architecture.relay-spire"), never the catalog folder path. Synchronous:
     * after the call the root is absent from snapshot entities/models. Unknown ids
     * throw a descriptive error.
     */
    unload_model(id: string): void;
    /** Select an entity by stable ID. Idempotent; unknown IDs should be a no-op/throw. */
    select(id: string): void;
    /** Take control of a selected root entity and switch to the chase camera. */
    take_control(id: string): void;
    /** Release any controlled entity. Safe when nothing is controlled. */
    release_control(): void;
    /** Change camera mode; POV uses the controlled entity (or selected when none). */
    set_view(view: CameraView): void;
    /** Orbit camera delta in CSS pixels (pointer drag). */
    orbit(dx: number, dy: number): void;
    /** Signed zoom amount; the dashboard sends -1 for wheel-down, +1 for wheel-up. */
    zoom(amount: number): void;
    reset_camera(): void;
    /** JSON snapshot: ready/error/status, entities/catalog, selection/control/camera. */
    snapshot_json(): string;
    /** Aggregate command entry point accepted by the Rust facade. */
    command_json?(json: string): void;
    /** Optional convenient continuous movement feed (x = strafe, z = forward). */
    movement?(x: number, z: number): void;
    /** Optional persistent analog feed (forward/strafe/turn in [-1,1]). */
    set_movement?(forward: number, strafe: number, turn: number): void;
    /** Status accessor; the dashboard keeps using snapshot_json as authority. */
    is_running?(): boolean;
    /** Idempotent explicit start hook (the constructor already starts the app). */
    start?(): void;
    /** Optional raw keyboard feed (KeyboardEvent.code, pressed). */
    key?(code: string, pressed: boolean): void;
    /** Optional extra focus helper; dashboard falls back to select(). */
    focus?(id: string): void;
    /**
     * Start the authored cutscene `id` (`root.cutscene.id`). Throws a descriptive
     * JS error for unknown ids or while an entity is controlled. Synchronous:
     * snapshot_json() on the next poll reflects the new timeline.
     */
    play_cutscene?(id: string): void;
    /** Pause the active timeline; safe only when Rust reports a cutscene. */
    pause_cutscene?(): void;
    /** Resume a paused timeline; controlled playback is rejected by Rust. */
    resume_cutscene?(): void;
    /** Seek the active timeline to `seconds` in [0, duration]; nonfinite throws. */
    seek_cutscene?(seconds: number): void;
    /** Stop the active timeline and restore the pre-cutscene camera in Rust. */
    stop_cutscene?(): void;
}

// Shape of the generated wasm-bindgen module after `--target web`. Only the
// pieces consumed here are typed; everything else stays generated/unknown.
export type WasmInit = () => Promise<unknown> | unknown;

export interface CinematicWasmModule {
    default?: WasmInit;
    CinematicEngine?: new (canvasSelector: string) => unknown;
}

export const ENGINE_BEVY_VERSION = '0.20.1';
export const ENGINE_DEFAULT_BACKEND = 'WebGL2';
export const DEFAULT_CANVAS_SELECTOR = '#cinematic-canvas';
export const WASM_MODULE_PATH = 'pkg/cinematic_engine.js';

export interface EngineMetadata {
    bevy: typeof ENGINE_BEVY_VERSION;
    runtime: 'wasm';
    /** Rust's initial renderer default; the header never claims WebGPU. */
    backend: typeof ENGINE_DEFAULT_BACKEND;
    canvasSelector: string;
}

// Injection seam for tests and alternate hosts. `loadModule` takes precedence;
// `moduleUrl` is useful for custom deployment layouts.
export interface EngineRuntime {
    loadModule?: () => Promise<CinematicWasmModule | Record<string, unknown>>;
    moduleUrl?: string;
    selector?: string;
}

export interface LoadedEngine {
    engine: CinematicEngineApi;
    module: CinematicWasmModule;
    moduleUrl: string;
    metadata: EngineMetadata;
}

export type EngineLoadStage = 'module' | 'init' | 'construct' | 'contract';

// Typed failure so the dashboard can distinguish "wasm glue missing" from
// "engine constructed but API mismatch" and show actionable fallback copy.
export class EngineLoadError extends Error {
    readonly stage: EngineLoadStage;
    readonly cause: unknown;

    constructor(stage: EngineLoadStage, message: string, cause?: unknown) {
        super(message);
        this.name = 'EngineLoadError';
        this.stage = stage;
        this.cause = cause;
    }
}

// Vite exposes BASE_URL at runtime. Casting keeps this file consumable outside a
// Vite-transformed test if the env is absent (falls back to "/").
function viteBaseUrl(): string {
    const env = (import.meta as ImportMeta & { env?: { BASE_URL?: string } }).env;
    return typeof env?.BASE_URL === 'string' && env.BASE_URL.length > 0 ? env.BASE_URL : '/';
}

/**
 * Resolve the generated wasm-bindgen ES module under the deployment base.
 * Relative bases ("/repo/", "./") are resolved against the document base so an
 * app bundled at `/repo/assets/index.js` still fetches `/repo/pkg/...` rather
 * than `/repo/assets/pkg/...`.
 */
export function resolveWasmModuleUrl(
    baseUrl: string = viteBaseUrl(),
    documentBase: string = typeof document !== 'undefined' ? document.baseURI : 'http://localhost/'
): string {
    return new URL(WASM_MODULE_PATH, new URL(baseUrl, documentBase)).href;
}

export function defaultWasmModuleUrl(): string {
    return resolveWasmModuleUrl();
}

const REQUIRED_METHODS: readonly (keyof CinematicEngineApi)[] = [
    'load_model_json',
    'unload_model',
    'select',
    'take_control',
    'release_control',
    'set_view',
    'orbit',
    'zoom',
    'reset_camera',
    'snapshot_json'
];

// Frozen cutscene transport methods. They are deliberately NOT part of
// REQUIRED_METHODS: an older generated wasm package must still load so the
// dashboard can show its explicit rebuild message instead of failing at link.
export const CUTSCENE_CONTROL_METHODS = [
    'play_cutscene',
    'pause_cutscene',
    'resume_cutscene',
    'seek_cutscene',
    'stop_cutscene'
] as const;
export type CutsceneControlMethod = (typeof CUTSCENE_CONTROL_METHODS)[number];

// Exact copy surfaced once in the stage overlay / inspector when a stale wasm
// package lacks one or more transport methods. Keep this a stable string: the
// browser acceptance script and operators rely on it to know a rebuild is due.
export const CUTSCENE_REBUILD_MESSAGE = 'Rebuild the engine for cutscene controls';

// External-asset loading arrived after the frozen procedural seam. A stale wasm
// package must keep working for the nine procedural sources, so this is a
// call-time capability check (not a REQUIRED_METHODS link failure). The dashboard
// shows this exact rebuild message on an external row instead of a TypeError.
export const ASSET_LOADER_REBUILD_MESSAGE = 'Rebuild the engine for external asset loading';

// Assembly loading arrived after the frozen asset seam. A stale package keeps
// working for procedural and single-asset rows; assembly rows get this exact
// rebuild message instead of a TypeError.
export const ASSEMBLY_LOADER_REBUILD_MESSAGE = 'Rebuild the engine for assembly loading';

/** True when the generated wasm package exposes the synchronous asset loader. */
export function hasAssetLoader(engine: unknown): boolean {
    const record =
        engine && (typeof engine === 'object' || typeof engine === 'function')
            ? (engine as Record<string, unknown>)
            : null;
    return typeof record?.load_asset_json === 'function';
}

/**
 * True only when the generated wasm package exposes the full assembly seam:
 * both library registrars, the instance loader and the animation command. A
 * partial implementation is treated as stale so a half-functional control never
 * silently misbehaves.
 */
export function hasAssemblyLoader(engine: unknown): boolean {
    const record =
        engine && (typeof engine === 'object' || typeof engine === 'function')
            ? (engine as Record<string, unknown>)
            : null;
    return (
        typeof record?.register_asset_library_json === 'function' &&
        typeof record?.register_assembly_library_json === 'function' &&
        typeof record?.load_assembly_json === 'function' &&
        typeof record?.animation_command_json === 'function'
    );
}

// Missing cutscene methods on an engine-like object, in declaration order.
// Pure/never throws so the UI can render on every snapshot poll.
export function missingCutsceneMethods(engine: unknown): CutsceneControlMethod[] {
    const record =
        engine && (typeof engine === 'object' || typeof engine === 'function')
            ? (engine as Record<string, unknown>)
            : null;
    return CUTSCENE_CONTROL_METHODS.filter((method) => typeof record?.[method] !== 'function');
}

// True only when the full frozen transport exists. Partial implementations are
// treated as stale so no half-functional control silently misbehaves.
export function hasCutsceneTransport(engine: unknown): boolean {
    return missingCutsceneMethods(engine).length === 0;
}


// Verify the generated class really exposes the agreed contract before the UI
// starts polling. Optional feed/focus helpers and cutscene transport methods are
// deliberately not required (stale wasm builds must remain loadable).
export function assertCinematicEngineApi(value: unknown): asserts value is CinematicEngineApi {
    const engine = value as Record<string, unknown> | null;
    if (!engine || (typeof engine !== 'object' && typeof engine !== 'function')) {
        throw new EngineLoadError('contract', 'CinematicEngine constructor returned an invalid instance');
    }
    const missing = REQUIRED_METHODS.filter((method) => typeof engine[method] !== 'function');
    if (missing.length > 0) {
        throw new EngineLoadError(
            'contract',
            `CinematicEngine is missing required method(s): ${missing.join(', ')}`
        );
    }
}

// Load the generated module, initialize wasm-bindgen, construct the engine and
// validate its API. Errors are wrapped with a stage so fallback messaging is
// precise; the original error is preserved as `cause`.
export async function loadEngine(runtime: EngineRuntime = {}): Promise<LoadedEngine> {
    const moduleUrl = runtime.moduleUrl ?? defaultWasmModuleUrl();
    const selector = runtime.selector ?? DEFAULT_CANVAS_SELECTOR;

    let imported: CinematicWasmModule | Record<string, unknown>;
    try {
        imported = runtime.loadModule
            ? await runtime.loadModule()
            : ((await import(/* @vite-ignore */ moduleUrl)) as CinematicWasmModule);
    } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new EngineLoadError(
            'module',
            `Unable to load ${moduleUrl}. Build the wasm runtime (yarn build:wasm) and serve pkg/ under the app base. ${detail}`,
            cause
        );
    }

    const module = imported as CinematicWasmModule;
    // wasm-bindgen --target web emits a default async initializer. It must run
    // before constructing any exported class. The brief fixes the no-argument
    // form (`await wasm.default()`).
    if (typeof module.default === 'function') {
        try {
            await module.default();
        } catch (cause) {
            const detail = cause instanceof Error ? cause.message : String(cause);
            throw new EngineLoadError('init', `WebAssembly initialization failed: ${detail}`, cause);
        }
    }

    const Constructor = module.CinematicEngine;
    if (typeof Constructor !== 'function') {
        throw new EngineLoadError(
            'contract',
            'Generated module does not export CinematicEngine; rebuild the wasm package'
        );
    }

    let instance: unknown;
    try {
        instance = new Constructor(selector);
    } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new EngineLoadError(
            'construct',
            `CinematicEngine could not initialize the canvas/WebGL context: ${detail}`,
            cause
        );
    }

    assertCinematicEngineApi(instance);

    return {
        engine: instance,
        module,
        moduleUrl,
        metadata: {
            bevy: ENGINE_BEVY_VERSION,
            runtime: 'wasm',
            backend: ENGINE_DEFAULT_BACKEND,
            canvasSelector: selector
        }
    };
}
