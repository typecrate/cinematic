/**
 * Engine loader contract tests. A fake wasm-bindgen module is injected, so no
 * generated files or WebAssembly compilation are involved.
 */
import { describe, expect, it, vi } from 'vitest';
import {
    DEFAULT_CANVAS_SELECTOR,
    EngineLoadError,
    assertCinematicEngineApi,
    loadEngine,
    resolveWasmModuleUrl
} from './engine';

function fakeEngine() {
    return {
        load_model_json: () => '{"ok":true}',
        select: () => undefined,
        take_control: () => undefined,
        release_control: () => undefined,
        set_view: () => undefined,
        orbit: () => undefined,
        zoom: () => undefined,
        reset_camera: () => undefined,
        snapshot_json: () => '{}'
    };
}

describe('resolveWasmModuleUrl', () => {
    it('joins Vite BASE_URL-style prefixes with the generated pkg module', () => {
        expect(resolveWasmModuleUrl('/repo/', 'https://example.test/repo/index.html')).toBe(
            'https://example.test/repo/pkg/cinematic_engine.js'
        );
        expect(resolveWasmModuleUrl('./', 'https://example.test/repo/index.html')).toBe(
            'https://example.test/repo/pkg/cinematic_engine.js'
        );
        expect(resolveWasmModuleUrl('https://cdn.test/app/', 'https://example.test/')).toBe(
            'https://cdn.test/app/pkg/cinematic_engine.js'
        );
    });
});

describe('loadEngine', () => {
    it('initializes wasm, constructs the default canvas engine and exposes metadata', async () => {
        const init = vi.fn(async () => undefined);
        const selectors: string[] = [];
        class FakeWasmEngine {
            constructor(selector: string) {
                selectors.push(selector);
            }
            load_model_json = () => '{"ok":true}';
            select = () => undefined;
            take_control = () => undefined;
            release_control = () => undefined;
            set_view = () => undefined;
            orbit = () => undefined;
            zoom = () => undefined;
            reset_camera = () => undefined;
            snapshot_json = () => '{"ready":true}';
        }

        const loaded = await loadEngine({
            moduleUrl: 'memory:cinematic_engine.js',
            loadModule: async () => ({ default: init, CinematicEngine: FakeWasmEngine })
        });

        expect(init).toHaveBeenCalledTimes(1);
        expect(selectors).toEqual([DEFAULT_CANVAS_SELECTOR]);
        expect(loaded.moduleUrl).toBe('memory:cinematic_engine.js');
        expect(loaded.metadata).toEqual({
            bevy: '0.20.1',
            runtime: 'wasm',
            backend: 'WebGL2',
            canvasSelector: '#cinematic-canvas'
        });
        expect(loaded.engine.snapshot_json()).toBe('{"ready":true}');
    });

    it('uses an injected selector for alternate hosts', async () => {
        const selectors: string[] = [];
        class FakeWasmEngine {
            constructor(selector: string) {
                selectors.push(selector);
            }
            load_model_json = () => '';
            select = () => undefined;
            take_control = () => undefined;
            release_control = () => undefined;
            set_view = () => undefined;
            orbit = () => undefined;
            zoom = () => undefined;
            reset_camera = () => undefined;
            snapshot_json = () => '{}';
        }
        await loadEngine({
            selector: '#other-canvas',
            moduleUrl: 'memory:engine.js',
            loadModule: async () => ({ CinematicEngine: FakeWasmEngine })
        });
        expect(selectors).toEqual(['#other-canvas']);
    });

    it('wraps missing-module failures with an actionable stage', async () => {
        await expect(
            loadEngine({
                moduleUrl: 'https://example.test/missing.js',
                loadModule: async () => {
                    throw new Error('404 Not Found');
                }
            })
        ).rejects.toMatchObject({
            name: 'EngineLoadError',
            stage: 'module',
            message: expect.stringContaining('https://example.test/missing.js')
        });
    });

    it('wraps wasm initialization failures', async () => {
        class FakeWasmEngine {}
        await expect(
            loadEngine({
                moduleUrl: 'memory:engine.js',
                loadModule: async () => ({
                    default: async () => {
                        throw new Error('LinkError');
                    },
                    CinematicEngine: FakeWasmEngine
                })
            })
        ).rejects.toMatchObject({
            name: 'EngineLoadError',
            stage: 'init',
            message: 'WebAssembly initialization failed: LinkError'
        });
    });

    it('wraps constructor/WebGL failures distinctly from missing methods', async () => {
        class BrokenWebGlEngine {
            constructor() {
                throw new Error('WebGL2 is not available');
            }
        }
        await expect(
            loadEngine({
                moduleUrl: 'memory:engine.js',
                loadModule: async () => ({ CinematicEngine: BrokenWebGlEngine })
            })
        ).rejects.toMatchObject({
            stage: 'construct',
            message: expect.stringContaining('WebGL2 is not available')
        });

        class EmptyEngine {}
        const failure = loadEngine({
            moduleUrl: 'memory:engine.js',
            loadModule: async () => ({ CinematicEngine: EmptyEngine })
        });
        await expect(failure).rejects.toBeInstanceOf(EngineLoadError);
        await expect(failure).rejects.toMatchObject({
            stage: 'contract',
            message: expect.stringContaining('load_model_json')
        });
    });

    it('rejects a module without the generated class', async () => {
        await expect(
            loadEngine({
                moduleUrl: 'memory:engine.js',
                loadModule: async () => ({})
            })
        ).rejects.toMatchObject({
            stage: 'contract',
            message: 'Generated module does not export CinematicEngine; rebuild the wasm package'
        });
    });
});

describe('assertCinematicEngineApi', () => {
    it('accepts the required surface and ignores optional feeds', () => {
        expect(() => assertCinematicEngineApi(fakeEngine())).not.toThrow();
        expect(() => assertCinematicEngineApi({ ...fakeEngine(), key: () => undefined })).not.toThrow();
    });

    it('reports every missing required method in order', () => {
        expect(() => assertCinematicEngineApi({ select: () => undefined })).toThrowError(
            'CinematicEngine is missing required method(s): load_model_json, take_control, release_control, set_view, orbit, zoom, reset_camera, snapshot_json'
        );
    });
});
