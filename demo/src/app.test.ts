/**
 * Dashboard DOM lifecycle tests with plain document queries.
 *
 * Fake engines are injected through `loadEngine`, so no generated wasm, WebGL
 * context or canvas implementation is required. Tests cover static browsing,
 * failing-runtime fallback, live selection/control/keyboard wiring and disposal
 * of global listeners/timers.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CinematicEngineApi, LoadedEngine } from '../../src/tools/engine';
import { safeJsonStringify } from '../../src/tools/json';
import { mountCinematicDashboard, type DashboardHandle } from './app';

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
const sources: Record<string, string> = {
    '../../models/vehicles/car.json': carRaw,
    '../../models/landscapes/castle.json': castleRaw,
    '../../models/vehicles/unsafe.json': unsafeRaw
};
const schemaRaw = '{"$id":"schema","version":1}';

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

afterEach(() => {
    for (const handle of activeHandles.splice(0)) handle.dispose();
    document.body.replaceChildren();
});

function liveEngine() {
    const calls: string[] = [];
    const state: Record<string, unknown> = {
        ready: true,
        status: 'ready',
        entities: [
            {
                id: 'landscapes/castle',
                name: 'Hill Castle',
                group: 'landscapes',
                vertices: 6,
                triangles: 2,
                parts: 1,
                position: [0, 0, 0]
            },
            {
                id: 'vehicles/car',
                name: 'Coupe',
                group: 'vehicles',
                vertices: 3,
                triangles: 1,
                parts: 1,
                position: [1, 0, 0]
            }
        ],
        models: [
            { id: 'landscapes/castle', name: 'Hill Castle', vertices: 6, triangles: 2, parts: 1 },
            { id: 'vehicles/car', name: 'Coupe', vertices: 3, triangles: 1, parts: 1 }
        ],
        selected_id: null,
        controlled_id: null,
        camera_view: 'orbit',
        position: null
    };
    const engine: CinematicEngineApi = {
        load_model_json(raw) {
            const parsed = JSON.parse(raw) as { name?: string; title?: string };
            calls.push(`load:${parsed.name ?? parsed.title ?? 'unknown'}`);
            return JSON.stringify({ ok: true, metrics: { vertices: 3, triangles: 1, parts: 1 } });
        },
        select(id) {
            calls.push(`select:${id}`);
            state.selected_id = id;
        },
        take_control(id) {
            calls.push(`control:${id}`);
            state.selected_id = id;
            state.controlled_id = id;
            state.camera_view = 'follow';
        },
        release_control() {
            calls.push('release');
            state.controlled_id = null;
            state.camera_view = 'orbit';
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
    return { calls, state, loaded };
}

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

        const fallback = requireElement<HTMLElement>(container, '[data-role="engine-fallback"]');
        expect(fallback.hidden).toBe(false);
        expect(requireElement(container, '[data-role="fallback-message"]').textContent).toBe(
            'Static preview · no wasm loader attached'
        );
        expect(requireElement(container, '[data-action="take-control"]').hasAttribute('disabled')).toBe(
            true
        );

        // Catalog is grouped/sorted and includes every model, including unsafe text.
        expect(
            [...container.querySelectorAll<HTMLElement>('[data-model-id]')].map((button) =>
                button.dataset.modelId
            )
        ).toEqual(['landscapes/castle', 'vehicles/car', 'vehicles/unsafe']);

        // Search updates the visible catalog.
        const search = requireElement<HTMLInputElement>(container, '[data-role="catalog-search"]');
        search.value = 'coupe';
        search.dispatchEvent(new window.Event('input', { bubbles: true }));
        expect(
            [...container.querySelectorAll('[data-model-id]')].map(
                (button) => (button as HTMLElement).dataset.modelId
            )
        ).toEqual(['vehicles/car']);
        search.value = '';
        search.dispatchEvent(new window.Event('input', { bubbles: true }));

        // Selecting an asset is static-safe and shows escaped source.
        requireElement<HTMLButtonElement>(container, '[data-model-id="vehicles/unsafe"]').click();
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

        // Source-only counts are honest estimates in the selection line too.
        requireElement<HTMLButtonElement>(container, '[data-model-id="vehicles/car"]').click();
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
        expect(container.querySelectorAll('[data-model-id]').length).toBe(3);

        // Scene tab exposes static/direct/camera labels without engine claims.
        requireElement<HTMLButtonElement>(container, '[data-tab="scene"]').click();
        expect(
            requireElement<HTMLElement>(container, '[data-role="state-badges"]').textContent
        ).toContain('STATIC');
        expect(
            requireElement<HTMLElement>(container, '[data-role="scene-details"]').textContent
        ).toContain('Engine controlled');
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

        requireElement<HTMLButtonElement>(container, '[data-model-id="vehicles/car"]').click();
        expect(requireElement(container, '[data-role="selection-title"]').textContent).toBe('Coupe');
        expect(requireElement(container, '[data-role="json-source"]').textContent).toBe(
            safeJsonStringify(JSON.parse(carRaw) as unknown)
        );
        expect(requireElement(container, '[data-action="take-control"]').hasAttribute('disabled')).toBe(
            true
        );
    });
});

describe('live fake engine', () => {
    it('loads every model, reconciles counts, selects, controls and feeds keys', async () => {
        const { calls, loaded } = liveEngine();
        const { container, handle } = mount({
            sources,
            pollIntervalMs: 0,
            loadEngine: async () => loaded
        });
        await handle.ready;

        expect(calls).toEqual(['load:Hill Castle', 'load:Coupe', 'load:Zeta <script>alert(1)</script>']);
        expect(
            requireElement<HTMLElement>(container, '[data-role="runtime-status"]').dataset.status
        ).toBe('ready');
        expect(requireElement(container, '[data-role="header-models"]').textContent).toBe('3 / 3');
        expect(requireElement(container, '[data-role="header-triangles"]').textContent).toBe('3');
        expect(requireElement(container, '[data-role="engine-meta"]').textContent).toBe(
            'Bevy 0.20.1 · wasm · WebGL2'
        );
        expect(requireElement<HTMLElement>(container, '[data-role="engine-fallback"]').hidden).toBe(
            true
        );
        expect(requireElement(container, '[data-role="control-hint"]').textContent).toBe(
            'Drag to orbit · Wheel to zoom · WASD after taking control'
        );

        // Catalog entity metrics come from the snapshot, not only source estimates.
        requireElement<HTMLButtonElement>(container, '[data-model-id="landscapes/castle"]').click();
        expect(calls).toEqual([
            'load:Hill Castle',
            'load:Coupe',
            'load:Zeta <script>alert(1)</script>',
            'select:landscapes/castle'
        ]);
        expect(requireElement(container, '[data-role="selection-meta"]').textContent).toBe(
            'LANDSCAPES · architecture · 2 tris · 6 verts · 1 parts'
        );
        expect(requireElement(container, '[data-role="selection-meta"]').textContent).not.toContain(
            'source est.'
        );
        expect(requireElement<HTMLButtonElement>(container, '[data-action="take-control"]').disabled).toBe(
            false
        );

        // View request goes to the engine.
        requireElement<HTMLButtonElement>(container, '[data-view="follow"]').click();
        expect(calls.at(-1)).toBe('view:follow');

        // Take control polls immediately; Esc/key feed only after snapshot control.
        requireElement<HTMLButtonElement>(container, '[data-action="take-control"]').click();
        expect(calls).toContain('control:landscapes/castle');
        expect(requireElement(container, '[data-role="control-hint"]').textContent).toBe(
            'W/S move · A/D turn/strafe · V views · Esc release'
        );
        expect(requireElement(container, '[data-role="stage-control"]').textContent).toBe('DIRECT');

        window.dispatchEvent(
            new window.KeyboardEvent('keydown', { code: 'KeyW', bubbles: true, cancelable: true })
        );
        window.dispatchEvent(
            new window.KeyboardEvent('keyup', { code: 'KeyW', bubbles: true, cancelable: true })
        );
        expect(calls).toContain('key:KeyW:true');
        expect(calls).toContain('key:KeyW:false');

        // V cycles the camera and calls the engine.
        window.dispatchEvent(
            new window.KeyboardEvent('keydown', { code: 'KeyV', bubbles: true, cancelable: true })
        );
        expect(calls).toContain('view:pov');

        // Wheel zoom is prevented from scrolling the page and reaches the engine.
        const wheel = new window.WheelEvent('wheel', {
            deltaY: -120,
            bubbles: true,
            cancelable: true
        });
        requireElement(container, '#cinematic-canvas').dispatchEvent(wheel);
        expect(wheel.defaultPrevented).toBe(true);
        expect(calls).toContain('zoom:1');

        // Esc releases control and the hint drops engine input promises.
        window.dispatchEvent(
            new window.KeyboardEvent('keydown', { code: 'Escape', bubbles: true, cancelable: true })
        );
        expect(calls).toContain('release');
        expect(requireElement(container, '[data-role="control-hint"]').textContent).toBe(
            'Drag to orbit · Wheel to zoom · WASD after taking control'
        );

        // Disposal removes window listeners.
        const before = calls.length;
        handle.dispose();
        window.dispatchEvent(
            new window.KeyboardEvent('keydown', { code: 'KeyV', bubbles: true, cancelable: true })
        );
        requireElement(container, '#cinematic-canvas').dispatchEvent(
            new window.WheelEvent('wheel', { deltaY: -120, bubbles: true, cancelable: true })
        );
        expect(calls.length).toBe(before);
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

        requireElement<HTMLButtonElement>(container, '[data-model-id="landscapes/castle"]').click();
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
        expect(calls).toContain('control:landscapes/castle');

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
