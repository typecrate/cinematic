/**
 * Dashboard integration tests for `cinematic.assembly/v1` catalog rows.
 *
 * A fake engine mirrors the wasm seam (library registration is synchronous and
 * catalog-free; `load_assembly_json` returns the runtime id; snapshots carry the
 * additive `assembly` object). These tests pin the registration-only load branch,
 * the inspector component table and the animation command JSON without wasm/WebGL.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { CinematicEngineApi, LoadedEngine } from '../../src/tools/engine';
import { ASSEMBLY_LOADER_REBUILD_MESSAGE } from '../../src/tools/engine';
import { mountCinematicDashboard, type DashboardHandle } from './app';

const proceduralRaw = JSON.stringify({
    schema: 'cinematic.model/v1',
    id: 'architecture.relay-spire',
    name: 'Relay Spire',
    group: 'architecture',
    root: { geometry: { kind: 'cuboid', size: [1, 1, 1] } }
});

const assetRaw = JSON.stringify({
    schema: 'cinematic.asset/v1',
    id: 'library.arm',
    name: 'Arm',
    source: { uri: 'assets/fixtures/BoomBox.glb' },
    bounds: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
    root: {}
});

const assemblyRaw = JSON.stringify({
    schema: 'cinematic.assembly/v1',
    id: 'robot.full',
    name: 'Robot Full',
    animation_groups: { idle: { clip: 1, play: true, repeat: true, speed: 2, time: 0.5 } },
    components: [{ name: 'arm', asset: 'library.arm', animation_group: 'idle' }]
});

const sources: Record<string, string> = {
    '../../models/architecture/relay-spire.json': proceduralRaw
};
const assetSources: Record<string, string> = {
    '../../assets/catalog/arm.json': assetRaw
};
const assemblySources: Record<string, string> = {
    '../../assets/assemblies/robot.json': assemblyRaw
};

// Hidden library channel fixtures: component/nested definitions live under
// `assets/library/**` and must never become catalog rows. The visible root below
// references both hidden ids, so a successful `load_assembly_json` proves the
// dashboard registered them first.
const hiddenAssetRaw = JSON.stringify({
    schema: 'cinematic.asset/v1',
    id: 'library.hidden-arm',
    name: 'Hidden Arm',
    source: { uri: 'assets/fixtures/BoomBox.glb' },
    bounds: { min: [-0.5, 0, -0.5], max: [0.5, 1, 0.5] },
    root: {}
});

const hiddenNestedAssemblyRaw = JSON.stringify({
    schema: 'cinematic.assembly/v1',
    id: 'robot.torso',
    name: 'Robot Torso',
    components: [{ name: 'arm', asset: 'library.hidden-arm' }]
});

const hiddenRootAssemblyRaw = JSON.stringify({
    schema: 'cinematic.assembly/v1',
    id: 'robot.hidden-full',
    name: 'Robot Hidden Full',
    components: [
        { name: 'torso', assembly: 'robot.torso' },
        { name: 'arm', asset: 'library.hidden-arm' }
    ]
});

const libraryAssetSources: Record<string, string> = {
    '../../assets/library/assets/hidden-arm.json': hiddenAssetRaw
};
const libraryAssemblySources: Record<string, string> = {
    '../../assets/library/assemblies/robot-torso.json': hiddenNestedAssemblyRaw
};

interface AssemblySnapshotComponent {
    key: string;
    assetId: string;
    uri: string;
    group: string | null;
    status: string;
    error: string | null;
    warning: string | null;
    animation: {
        clip: number | null;
        play: boolean;
        repeat: boolean;
        speed: number;
        time: number | null;
        generation: number;
    };
    measured?: { vertices: number; triangles: number; images: number; textureBytes: number };
}

interface FakeCall {
    method: string;
    payload: unknown;
}

interface FakeEngine {
    engine: CinematicEngineApi;
    calls: FakeCall[];
    setComponentStatus(status: string): void;
    setComponentWarning(warning: string | null): void;
    setMeasured(): void;
}

const ENTITY_ID = 'robot.full';

function createAssemblyEngine(options: { stale?: boolean } = {}): FakeEngine {
    const calls: FakeCall[] = [];
    let loaded = false;
    // The engine id of the loaded assembly instance. It is the authored definition
    // id the load was called with, so a fixture whose id is the preferred startup
    // id reports that id back through the snapshot like the real engine does.
    let loadedEntityId = ENTITY_ID;
    let componentStatus = 'pending';
    let componentWarning: string | null = null;
    let measured: AssemblySnapshotComponent['measured'];
    // Mirrors the core library registry: definitions are id-only here, and the
    // instance load fails when an authored reference was never registered. This
    // is what makes a hidden-library registration test meaningful without wasm.
    const registeredAssets = new Set<string>();
    const registeredAssemblies = new Set<string>();

    const assemblyRow = () => {
        const components: AssemblySnapshotComponent[] = [
            {
                key: 'arm',
                assetId: 'library.arm',
                uri: 'assets/fixtures/BoomBox.glb',
                group: 'idle',
                status: componentStatus,
                error: componentStatus === 'failed' ? 'arm failed to load' : null,
                warning: componentStatus === 'failed' ? null : componentWarning,
                animation: {
                    clip: 1,
                    play: true,
                    repeat: true,
                    speed: 2,
                    time: 0.5,
                    generation: 0
                },
                ...(measured ? { measured } : {})
            }
        ];
        return {
            definitionId: loadedEntityId,
            generation: 1,
            status: componentStatus,
            componentCount: 1,
            components,
            clips: [1],
            ...(measured ? { measured } : {})
        };
    };

    const snapshot = () => ({
        schema: 'cinematic.snapshot/v1',
        status: 'running',
        ready: true,
        revision: 1,
        catalogRevision: loaded ? 2 : 1,
        entityCount: loaded ? 2 : 1,
        selectedId: null,
        controlledId: null,
        view: 'orbit',
        movement: { forward: 0, strafe: 0, turn: 0 },
        camera: {
            position: [0, 8, 26],
            target: [0, 1.5, 0],
            yawDeg: 35,
            pitchDeg: 22,
            distance: 26
        },
        cutscene: {
            id: null,
            status: 'idle',
            time: 0,
            duration: 0,
            cameraActive: false,
            unresolvedTargets: []
        },
        entities: [
            {
                id: 'architecture.relay-spire',
                name: 'Relay Spire',
                group: 'architecture',
                kind: 'model',
                selected: false,
                controlled: false,
                controllable: true,
                position: [0, 0, 0],
                rotationY: 0,
                bounds: { min: [-0.5, -0.5, -0.5], max: [0.5, 0.5, 0.5], center: [0, 0, 0], radius: 0.866 },
                metrics: { vertices: 8, triangles: 12, parts: 1 },
                parts: []
            },
            ...(loaded
                ? [
                      {
                          id: loadedEntityId,
                          name: 'Robot Full',
                          group: 'robots',
                          kind: 'assembly',
                          selected: false,
                          controlled: false,
                          controllable: true,
                          position: [0, 0, 0],
                          rotationY: 0,
                          bounds: { min: [0, 0, 0], max: [1, 1, 1], center: [0.5, 0.5, 0.5], radius: 0.866 },
                          metrics: { vertices: 0, triangles: 0, parts: 1 },
                          parts: [],
                          assembly: assemblyRow()
                      }
                  ]
                : [])
        ],
        models: [
            {
                id: 'architecture.relay-spire',
                name: 'Relay Spire',
                vertices: 8,
                triangles: 12,
                parts: 1,
                loaded: true
            },
            ...(loaded
                ? [
                      {
                          id: loadedEntityId,
                          name: 'Robot Full',
                          vertices: 0,
                          triangles: 0,
                          parts: 1,
                          loaded: true,
                          assembly: assemblyRow()
                      }
                  ]
                : [])
        ],
        pendingRequests: 0,
        lastError: null
    });

    const engine: CinematicEngineApi = {
        load_model_json(raw) {
            const parsed = JSON.parse(raw) as { id: string; name: string };
            calls.push({ method: 'load_model_json', payload: parsed.id });
            return JSON.stringify({
                id: parsed.id,
                name: parsed.name,
                vertices: 8,
                triangles: 12,
                parts: 1
            });
        },
        load_asset_json() {
            throw new Error('not used');
        },
        unload_model(id) {
            calls.push({ method: 'unload_model', payload: id });
        },
        select() {},
        take_control() {},
        release_control() {},
        set_view() {},
        orbit() {},
        zoom() {},
        reset_camera() {},
        snapshot_json() {
            return JSON.stringify(snapshot());
        },
        ...(options.stale
            ? {}
            : {
                  register_asset_library_json(raw: string) {
                      const parsed = JSON.parse(raw) as { id: string };
                      registeredAssets.add(parsed.id);
                      calls.push({ method: 'register_asset_library_json', payload: parsed.id });
                      return parsed.id;
                  },
                  register_assembly_library_json(raw: string) {
                      const parsed = JSON.parse(raw) as { id: string };
                      registeredAssemblies.add(parsed.id);
                      calls.push({ method: 'register_assembly_library_json', payload: parsed.id });
                      return parsed.id;
                  },
                  load_assembly_json(raw: string) {
                      const parsed = JSON.parse(raw) as {
                          id: string;
                          components?: { asset?: string; assembly?: string }[];
                      };
                      // Core resolves library ids at load time; an unregistered
                      // reference is an error, never a silently empty leaf.
                      for (const component of parsed.components ?? []) {
                          if (component.asset && !registeredAssets.has(component.asset)) {
                              throw new Error(
                                  `cinematic: unknown library asset "${component.asset}"`
                              );
                          }
                          if (component.assembly && !registeredAssemblies.has(component.assembly)) {
                              throw new Error(
                                  `cinematic: unknown library assembly "${component.assembly}"`
                              );
                          }
                      }
                      calls.push({
                          method: 'load_assembly_json',
                          payload: parsed.id
                      });
                      loaded = true;
                      loadedEntityId = parsed.id;
                      return loadedEntityId;
                  },
                  animation_command_json(json: string) {
                      calls.push({ method: 'animation_command_json', payload: JSON.parse(json) });
                  }
              })
    };

    return {
        engine,
        calls,
        setComponentStatus(status: string) {
            componentStatus = status;
        },
        setComponentWarning(warning) {
            componentWarning = warning;
        },
        setMeasured() {
            measured = {
                vertices: 100,
                triangles: 50,
                images: 2,
                textureBytes: 1000
            };
        }
    };
}

function loaded(fake: FakeEngine): LoadedEngine {
    return {
        engine: fake.engine,
        module: {},
        moduleUrl: 'memory://fake',
        metadata: {
            bevy: '0.20.1',
            runtime: 'wasm',
            backend: 'WebGL2',
            canvasSelector: '#cinematic-canvas'
        }
    };
}

const activeHandles: DashboardHandle[] = [];

function mountAssemblyDashboard(
    fake: FakeEngine,
    overrides: Partial<Parameters<typeof mountCinematicDashboard>[1]> = {}
): {
    container: HTMLElement;
    handle: DashboardHandle;
} {
    const container = document.createElement('div');
    document.body.append(container);
    const handle = mountCinematicDashboard(container, {
        sources,
        assetSources,
        assemblySources,
        loadEngine: async () => loaded(fake),
        pollIntervalMs: 0,
        ...overrides
    });
    activeHandles.push(handle);
    return { container, handle };
}

function requireElement<T extends Element>(container: HTMLElement, selector: string): T {
    const element = container.querySelector<T>(selector);
    if (!element) throw new Error(`Missing fixture element ${selector}`);
    return element;
}

function toggleFor(container: HTMLElement, modelId: string): HTMLInputElement {
    return requireElement<HTMLInputElement>(
        container,
        `.catalog-item[data-model-id="${modelId}"] input[data-action="toggle-model"]`
    );
}

function inspect(container: HTMLElement, modelId: string): void {
    requireElement<HTMLButtonElement>(
        container,
        `.catalog-item[data-model-id="${modelId}"] [data-action="inspect-model"]`
    ).click();
}

afterEach(() => {
    for (const handle of activeHandles.splice(0)) handle.dispose();
    document.body.replaceChildren();
});

describe('assembly catalog rows', () => {
    it('registers libraries once, then loads the authored definition', async () => {
        const fake = createAssemblyEngine();
        const { container, handle } = mountAssemblyDashboard(fake);
        await handle.ready;

        const card = requireElement<HTMLElement>(
            container,
            '.catalog-item[data-model-id="assemblies/robot"]'
        );
        expect(card.querySelector('.catalog-type')?.textContent).toBe('assembly');

        const toggle = toggleFor(container, 'assemblies/robot');
        toggle.click();
        // Catalog order: ASSEMBLIES sorts before TECHNICAL FIXTURES, so the
        // assembly definition is registered before its asset dependency. The core
        // resolver runs at load, making registration order irrelevant.
        expect(fake.calls.map((call) => call.method)).toEqual([
            'load_model_json',
            'register_assembly_library_json',
            'register_asset_library_json',
            'load_assembly_json'
        ]);
        expect(fake.calls[1]?.payload).toBe('robot.full');
        expect(fake.calls[2]?.payload).toBe('library.arm');
        expect(fake.calls[3]?.payload).toBe('robot.full');

        // A second assembly-row registration pass stays idempotent: unload/reload
        // never re-registers libraries. Re-query because the catalog re-rendered.
        toggleFor(container, 'assemblies/robot').click();
        expect(fake.calls.map((call) => call.method)).toEqual([
            'load_model_json',
            'register_assembly_library_json',
            'register_asset_library_json',
            'load_assembly_json',
            'unload_model'
        ]);
    });

    it('renders the component table and sends an exact animation command', async () => {
        const fake = createAssemblyEngine();
        const { container, handle } = mountAssemblyDashboard(fake);
        await handle.ready;

        inspect(container, 'assemblies/robot');
        const toggle = toggleFor(container, 'assemblies/robot');
        toggle.click();
        handle.refreshSnapshot();
        inspect(container, 'assemblies/robot');

        const panel = requireElement<HTMLElement>(container, '[data-role="assembly-panel"]');
        expect(panel.hidden).toBe(false);
        const rows = [...panel.querySelectorAll('[data-role="assembly-component-row"]')];
        expect(rows).toHaveLength(1);
        expect(rows[0]?.getAttribute('data-component-key')).toBe('arm');
        expect(
            rows[0]?.querySelector('[data-role="assembly-component-group"]')?.textContent
        ).toBe('idle');
        expect(
            rows[0]?.querySelector('[data-role="assembly-component-status"]')?.textContent
        ).toBe('pending');
        expect(
            rows[0]?.querySelector('[data-role="assembly-component-clip"]')?.textContent
        ).toBe('1');

        const target = requireElement<HTMLSelectElement>(
            panel,
            '[data-role="assembly-animation-target"]'
        );
        expect(target.value).toBe('group:idle');
        const clip = requireElement<HTMLInputElement>(panel, '[data-role="assembly-animation-clip"]');
        const speed = requireElement<HTMLInputElement>(panel, '[data-role="assembly-animation-speed"]');
        const time = requireElement<HTMLInputElement>(panel, '[data-role="assembly-animation-time"]');
        const play = requireElement<HTMLInputElement>(panel, '[data-role="assembly-animation-play"]');
        const apply = requireElement<HTMLButtonElement>(panel, '[data-role="assembly-animation-apply"]');
        expect(clip.value).toBe('1');
        expect(speed.value).toBe('2');
        expect(time.value).toBe('0.5');
        expect(play.checked).toBe(true);

        clip.value = '3';
        time.value = '1.25';
        play.checked = false;
        apply.click();

        const commandCall = fake.calls.find((call) => call.method === 'animation_command_json');
        expect(commandCall?.payload).toEqual({
            action: 'set_animation',
            target: ENTITY_ID,
            play: false,
            repeat: true,
            group: 'idle',
            clip: 3,
            speed: 2,
            time: 1.25
        });
    });

    it('reflects ready/failed leaf status and measured metrics after polling', async () => {
        const fake = createAssemblyEngine();
        const { container, handle } = mountAssemblyDashboard(fake);
        await handle.ready;
        toggleFor(container, 'assemblies/robot').click();
        fake.setComponentStatus('ready');
        fake.setMeasured();
        handle.refreshSnapshot();
        inspect(container, 'assemblies/robot');

        const panel = requireElement<HTMLElement>(container, '[data-role="assembly-panel"]');
        const status = panel.querySelector('[data-role="assembly-component-status"]');
        expect(status?.textContent).toBe('ready');
        const measured = panel.querySelector('[data-role="assembly-component-measured"]');
        expect(measured?.textContent).toBe('100 v · 50 t · 2 img');
        expect(panel.textContent).toContain('100 verts · 50 tris measured');
        expect(
            panel.querySelector('[data-role="assembly-summary"]')?.textContent
        ).toContain('ready · 1 / 1 leaves ready');
    });

    it('surfaces non-terminal leaf warnings without changing readiness', async () => {
        const fake = createAssemblyEngine();
        const { container, handle } = mountAssemblyDashboard(fake);
        await handle.ready;
        toggleFor(container, 'assemblies/robot').click();
        fake.setComponentStatus('ready');
        fake.setComponentWarning('animation clip 3 is missing from assets/fixtures/BoomBox.glb');
        handle.refreshSnapshot();
        inspect(container, 'assemblies/robot');

        const panel = requireElement<HTMLElement>(container, '[data-role="assembly-panel"]');
        const row = requireElement<HTMLElement>(panel, '[data-role="assembly-component-row"]');
        // A warning is non-terminal: the status still reads ready, with the warning
        // appended, and the row carries the raw text for tooling/tests.
        expect(row.getAttribute('data-status')).toBe('ready');
        expect(row.getAttribute('data-warning')).toBe(
            'animation clip 3 is missing from assets/fixtures/BoomBox.glb'
        );
        expect(
            row.querySelector('[data-role="assembly-component-status"]')?.textContent
        ).toBe('ready · animation clip 3 is missing from assets/fixtures/BoomBox.glb');

        // A later applicable command clears the warning; the cell returns to plain
        // status text.
        fake.setComponentWarning(null);
        handle.refreshSnapshot();
        inspect(container, 'assemblies/robot');
        const cleared = requireElement<HTMLElement>(panel, '[data-role="assembly-component-row"]');
        expect(cleared.getAttribute('data-warning')).toBe('');
        expect(
            cleared.querySelector('[data-role="assembly-component-status"]')?.textContent
        ).toBe('ready');
    });

    it('shows the rebuild message on a stale wasm package instead of throwing', async () => {
        const fake = createAssemblyEngine({ stale: true });
        const { container, handle } = mountAssemblyDashboard(fake);
        await handle.ready;
        toggleFor(container, 'assemblies/robot').click();
        const card = requireElement<HTMLElement>(
            container,
            '.catalog-item[data-model-id="assemblies/robot"]'
        );
        expect(card.querySelector('.catalog-error')?.textContent).toBe(
            ASSEMBLY_LOADER_REBUILD_MESSAGE
        );
        expect(fake.calls.map((call) => call.method)).not.toContain('load_assembly_json');
    });

    it('registers hidden library definitions without rows and loads a referencing assembly', async () => {
        const fake = createAssemblyEngine();
        const { container, handle } = mountAssemblyDashboard(fake, {
            assemblySources: {
                '../../assets/assemblies/robot-hidden.json': hiddenRootAssemblyRaw
            },
            libraryAssetSources,
            libraryAssemblySources
        });
        await handle.ready;

        // Hidden library definitions produce no catalog entry at all: the three
        // rows are the procedural default, the visible asset fixture and the one
        // visible assembly root, exactly as without the hidden options.
        expect(
            [...container.querySelectorAll<HTMLElement>('.catalog-item[data-model-id]')].map(
                (item) => item.dataset.modelId
            )
        ).toEqual(['architecture/relay-spire', 'assemblies/robot-hidden', 'catalog/arm']);
        expect(requireElement(container, '[data-role="catalog-count"]').textContent).toBe(
            '3 sources · 1 / 3 loaded'
        );
        expect(
            container.querySelector('.catalog-item[data-model-id="assemblies/robot-torso"]')
        ).toBeNull();
        expect(
            container.querySelector('.catalog-item[data-model-id="library/hidden-arm"]')
        ).toBeNull();

        toggleFor(container, 'assemblies/robot-hidden').click();

        // Visible catalog rows register first (the assembly root itself, then the
        // visible asset row), then the hidden asset + nested assembly definitions,
        // and only then the instance load. The fake rejects unregistered refs, so
        // this exact call order is also proof the root resolvable state exists.
        expect(fake.calls).toEqual([
            { method: 'load_model_json', payload: 'architecture.relay-spire' },
            { method: 'register_assembly_library_json', payload: 'robot.hidden-full' },
            { method: 'register_asset_library_json', payload: 'library.arm' },
            { method: 'register_asset_library_json', payload: 'library.hidden-arm' },
            { method: 'register_assembly_library_json', payload: 'robot.torso' },
            { method: 'load_assembly_json', payload: 'robot.hidden-full' }
        ]);
        expect(
            requireElement<HTMLElement>(
                container,
                '.catalog-item[data-model-id="assemblies/robot-hidden"] .model-state'
            ).dataset.state
        ).toBe('loaded');
        expect(requireElement(container, '[data-role="catalog-count"]').textContent).toBe(
            '3 sources · 2 / 3 loaded'
        );
        // Hidden definitions gain no runtime state, so unloading the visible root
        // cannot touch them and the row returns to the plain unloaded state.
        toggleFor(container, 'assemblies/robot-hidden').click();
        expect(fake.calls.at(-1)).toEqual({
            method: 'unload_model',
            payload: 'robot.hidden-full'
        });
        expect(requireElement(container, '[data-role="catalog-count"]').textContent).toBe(
            '3 sources · 1 / 3 loaded'
        );
    });
});

describe('assembly startup policy', () => {
    // Authored id equals the dashboard's preferred startup id. The manifest sorts
    // after the procedural architecture row, so only the explicit preference can
    // make this the default (a pure first-sorted-row policy would load Relay Spire).
    const preferredStartupAssemblyRaw = JSON.stringify({
        schema: 'cinematic.assembly/v1',
        id: 'cinematic.person.scarlet-knight',
        name: 'Scarlet Knight',
        group: 'cinematic.people',
        components: [{ name: 'arm', asset: 'library.arm' }]
    });

    it('loads the preferred person assembly instead of the first sorted source', async () => {
        const fake = createAssemblyEngine();
        const { container, handle } = mountAssemblyDashboard(fake, {
            assemblySources: {
                '../../assets/assemblies/scarlet-knight.json': preferredStartupAssemblyRaw
            }
        });
        await handle.ready;

        // Startup registration + load only: the procedural row is never loaded even
        // though it is the first sidebar row (ARCHITECTURE sorts before CINEMATIC
        // PEOPLE).
        expect(
            [...container.querySelectorAll<HTMLElement>('.catalog-item[data-model-id]')].map(
                (item) => item.dataset.modelId
            )
        ).toEqual(['architecture/relay-spire', 'assemblies/scarlet-knight', 'catalog/arm']);
        expect(fake.calls).toEqual([
            {
                method: 'register_assembly_library_json',
                payload: 'cinematic.person.scarlet-knight'
            },
            { method: 'register_asset_library_json', payload: 'library.arm' },
            { method: 'load_assembly_json', payload: 'cinematic.person.scarlet-knight' }
        ]);
        expect(requireElement(container, '[data-role="catalog-count"]').textContent).toBe(
            '3 sources · 1 / 3 loaded'
        );
        expect(
            requireElement<HTMLElement>(
                container,
                '.catalog-item[data-model-id="assemblies/scarlet-knight"] .model-state'
            ).dataset.state
        ).toBe('loaded');
        expect(
            requireElement<HTMLElement>(
                container,
                '.catalog-item[data-model-id="architecture/relay-spire"] .model-state'
            ).dataset.state
        ).toBe('unloaded');
        expect(toggleFor(container, 'assemblies/scarlet-knight').checked).toBe(true);
        expect(toggleFor(container, 'architecture/relay-spire').checked).toBe(false);
    });
});
