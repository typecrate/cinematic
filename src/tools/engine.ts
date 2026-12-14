/**
 * Browser-side loader for the Rust/wasm-bindgen cinematic engine.
 *
 * Contract with the Rust owner (method names intentionally snake_case because
 * wasm-bindgen preserves them):
 *   new CinematicEngine('#cinematic-canvas')
 *   load_model_json(raw): string
 *   select(id), take_control(id), release_control()
 *   set_view('orbit'|'follow'|'pov')
 *   orbit(dx, dy), zoom(amount), reset_camera()
 *   snapshot_json(): string
 * Optional feed/focus helpers: movement(x,z) compatibility alias,
 * key(code,pressed), set_movement(forward,strafe,turn) (the real wasm export),
 * focus(id).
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
    'select',
    'take_control',
    'release_control',
    'set_view',
    'orbit',
    'zoom',
    'reset_camera',
    'snapshot_json'
];

// Verify the generated class really exposes the agreed contract before the UI
// starts polling. Optional feed/focus helpers are deliberately not required.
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
