/**
 * Plain-DOM cinematic dashboard composition.
 *
 * Layers:
 * 1. Static catalog built from raw universal JSON (works without wasm).
 * 2. Optional live engine (`loadEngine` injection): loads every model
 *    sequentially, polls `snapshot_json()` at ~5 Hz, and reconciles metrics.
 * 3. Static simulation: selection, source inspection and camera-mode buttons
 *    keep working with no wasm, clearly labelled "Static preview". Engine-owned
 *    actions (select/take control/release/orbit/zoom) stay disabled without a
 *    live engine; the UI never claims control of a nonexistent entity.
 *
 * All listeners are bound through one AbortController and all timers are tracked,
 * so `dispose()` is deterministic for SPA/HMR/tests. The DOM is built with
 * textContent/attributes only (no innerHTML), keeping raw JSON safe to display.
 */

import {
    createModelCatalog,
    filterCatalogModels,
    findCatalogModel,
    matchEntityToModel,
    matchMetricsToModel,
    normalizeModelPath,
    sumSourceMetrics,
    type CatalogModel
} from '../../src/tools/catalog';
import {
    controlHint,
    createEngineInputFeed,
    cycleCameraView,
    isEditableTarget,
    isMovementKey,
    normalizeWheelZoom,
    type EngineInputFeed
} from '../../src/tools/controls';
import type { CinematicEngineApi, EngineMetadata, LoadedEngine } from '../../src/tools/engine';
import { formatJsonSource } from '../../src/tools/json';
import {
    CAMERA_VIEWS,
    createEmptySnapshot,
    parseLoadSummary,
    parseSnapshotJson,
    type CameraView,
    type EngineEntity,
    type EngineModelMetrics,
    type EngineSnapshot,
    type ModelLoadSummary
} from '../../src/tools/snapshot';

export type RuntimeStatus = 'initializing' | 'ready' | 'degraded' | 'error';
export type InspectorTab = 'json' | 'scene';
type ModelLoadState = 'idle' | 'loading' | 'loaded' | 'error';

interface ModelRuntimeState {
    status: ModelLoadState;
    error: string | null;
    summary: ModelLoadSummary | null;
}

export interface DashboardOptions {
    /** Raw glob sources: `{ path: rawJson }`. Schema entries are filtered out. */
    sources: Record<string, string>;
    /** Optional `models/schema.json` raw source, shown as documentation only. */
    schemaSource?: string | null;
    /** Path label for the schema source (defaults to models/schema.json). */
    schemaPath?: string;
    /** Omit for static preview (tests/UI-only builds). Main passes loadEngine(). */
    loadEngine?: () => Promise<LoadedEngine>;
    /** Snapshot polling interval. Default 200 ms; 0 disables the timer. */
    pollIntervalMs?: number;
}

export interface DashboardHandle {
    root: HTMLElement;
    /** Resolves when engine startup + sequential model loading have settled. */
    ready: Promise<void>;
    /** Manual poll for tests or hosts with their own animation loop. */
    refreshSnapshot(): EngineSnapshot | null;
    dispose(): void;
}

interface BuildOptions {
    text?: string;
    className?: string;
    attrs?: Record<string, string | number | boolean | null | undefined>;
    dataset?: Record<string, string>;
    children?: (Node | string | null | undefined)[];
}

type BuildTag = keyof HTMLElementTagNameMap;

// Minimal typed createElement helper. Attributes are set via setAttribute so
// aria-*/data-* stay declarative; text is always textContent.
function el<K extends BuildTag>(doc: Document, tag: K, options: BuildOptions = {}): HTMLElementTagNameMap[K] {
    const node = doc.createElement(tag);
    if (options.className) node.className = options.className;
    if (options.text !== undefined) node.textContent = options.text;
    for (const [key, value] of Object.entries(options.attrs ?? {})) {
        if (value === undefined || value === null || value === false) continue;
        node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const [key, value] of Object.entries(options.dataset ?? {})) {
        node.dataset[key] = value;
    }
    for (const child of options.children ?? []) {
        if (child === null || child === undefined) continue;
        node.append(child);
    }
    return node;
}

const numberFormat = new Intl.NumberFormat('en-US');

function formatCount(value: number): string {
    return numberFormat.format(Math.max(0, Math.round(value)));
}

// Avoid rewriting live-region text nodes with identical values on every 5 Hz
// snapshot; unchanged textContent assignments can still produce DOM mutations
// and repeated screen-reader announcements.
function setText(node: HTMLElement | null, text: string): void {
    if (node && node.textContent !== text) node.textContent = text;
}

function titleCaseView(view: CameraView): string {
    if (view === 'pov') return 'POV';
    return view.charAt(0).toUpperCase() + view.slice(1);
}

// Human states shown in the header. data-status always carries the raw machine
// value required by the product contract.
function runtimeLabel(status: RuntimeStatus): string {
    if (status === 'initializing') return 'Initializing';
    if (status === 'ready') return 'Ready';
    if (status === 'degraded') return 'Degraded';
    return 'Error';
}

function errorMessage(cause: unknown): string {
    return cause instanceof Error ? cause.message : String(cause);
}

// Metrics reported by the live engine. `models` is the authoritative per-model
// catalog; if a Rust build only reports entities, fall back to those totals.
function snapshotMetrics(snapshot: EngineSnapshot): {
    vertices: number;
    triangles: number;
    parts: number;
    models: number;
} {
    const fromModels = snapshot.models.reduce(
        (total, model) => ({
            vertices: total.vertices + model.vertices,
            triangles: total.triangles + model.triangles,
            parts: total.parts + model.parts,
            models: total.models + 1
        }),
        { vertices: 0, triangles: 0, parts: 0, models: 0 }
    );
    if (fromModels.triangles > 0 || fromModels.vertices > 0) return fromModels;
    const fromEntities = snapshot.entities.reduce(
        (total, entity) => ({
            vertices: total.vertices + entity.vertices,
            triangles: total.triangles + entity.triangles,
            parts: total.parts + entity.parts,
            models: total.models
        }),
        { vertices: 0, triangles: 0, parts: 0, models: 0 }
    );
    return fromEntities;
}

function formatVector(position: { x: number; y: number; z: number } | null): string {
    if (!position) return '—';
    return `${position.x.toFixed(2)}, ${position.y.toFixed(2)}, ${position.z.toFixed(2)}`;
}

// Only print metrics the source/engine actually reports. Procedural universal
// models often expose parts but no vertices/triangles until Rust generates them,
// so suppressing zero counts avoids claiming "0 tris".
function metricsSummary(
    metrics: { vertices: number; triangles: number; parts: number },
    suffix: string = ''
): string {
    const parts: string[] = [];
    if (metrics.triangles > 0) parts.push(`${formatCount(metrics.triangles)} tris`);
    if (metrics.vertices > 0) parts.push(`${formatCount(metrics.vertices)} verts`);
    if (metrics.parts > 0) parts.push(`${formatCount(metrics.parts)} parts`);
    return parts.length > 0 ? `${parts.join(' · ')}${suffix}` : '';
}

function viewLabel(view: CameraView): string {
    return view === 'follow' ? 'CHASE' : view.toUpperCase();
}

// Unique DOM ids per mounted dashboard; avoids collisions in tests/HMR.
let appInstance = 0;

/**
 * Mount the dashboard into `container`. The function is synchronous; engine
 * startup proceeds in the background and `ready` resolves when settled. Static
 * catalog/selection controls are available immediately.
 */
export function mountCinematicDashboard(container: HTMLElement, options: DashboardOptions): DashboardHandle {
    const doc = container.ownerDocument;
    const instance = ++appInstance;
    const abort = new AbortController();
    const pollIntervalMs = options.pollIntervalMs ?? 200;
    const catalog = createModelCatalog(options.sources);
    const schemaSource = options.schemaSource ?? null;
    const schemaPath = normalizeModelPath(options.schemaPath ?? 'models/schema.json');
    const loadEngine = options.loadEngine;

    const modelStates = new Map<string, ModelRuntimeState>();
    for (const model of catalog) modelStates.set(model.id, { status: 'idle', error: null, summary: null });

    let disposed = false;
    let engine: CinematicEngineApi | null = null;
    let metadata: EngineMetadata | null = null;
    let inputFeed: EngineInputFeed = createEngineInputFeed({});
    let runtime: RuntimeStatus = loadEngine ? 'initializing' : 'degraded';
    let runtimeDetail = loadEngine
        ? 'Linking WebAssembly runtime'
        : 'Static preview · no wasm loader attached';
    let engineFailure: string | null = null;
    let actionMessage: string | null = null;
    let snapshot = createEmptySnapshot();
    let selectedId: string | null = null;
    let schemaSelected = false;
    let currentView: CameraView = 'orbit';
    let activeTab: InspectorTab = 'json';
    let requestedControlId: string | null = null;
    let wasControlled = false;
    let pollTimer: ReturnType<typeof setInterval> | null = null;
    let warnedRuntime = false;
    let lastCatalogKey = '';
    let lastInspectorSourceKey = '';
    let lastInspectorText = '';
    let readyResolved = false;
    let resolveReady!: () => void;
    let snapshotFailed = false;

    const ready = new Promise<void>((resolve) => {
        resolveReady = () => {
            if (readyResolved) return;
            readyResolved = true;
            resolve();
        };
    });

    const shell = el(doc, 'div', {
        className: 'cinematic-app',
        dataset: { runtime, engine: loadEngine ? 'linking' : 'static' }
    });
    shell.dataset.runtime = runtime;

    // ---- Header -----------------------------------------------------------
    const runtimeStatusEl = el(doc, 'span', {
        className: 'status-pill',
        dataset: { status: runtime },
        attrs: { role: 'status', 'aria-live': 'polite', 'aria-label': 'Live runtime status', 'data-role': 'runtime-status' },
        children: [
            el(doc, 'span', { className: 'status-dot', attrs: { 'aria-hidden': 'true' } }),
            el(doc, 'span', { text: runtimeLabel(runtime), dataset: { role: 'runtime-label' } })
        ]
    });
    const engineMetaEl = el(doc, 'div', {
        className: 'engine-meta',
        attrs: { 'data-role': 'engine-meta' },
        text: 'Runtime pending'
    });
    const headerTriangles = el(doc, 'strong', { attrs: { 'data-role': 'header-triangles' }, text: '0' });
    const headerModels = el(doc, 'strong', { attrs: { 'data-role': 'header-models' }, text: `0 / ${catalog.length}` });
    const headerMetricCaption = el(doc, 'small', { attrs: { 'data-role': 'header-metric-caption' }, text: 'triangles' });

    const header = el(doc, 'header', {
        className: 'topbar',
        children: [
            el(doc, 'div', {
                className: 'brand-block',
                children: [
                    el(doc, 'p', { className: 'eyebrow', text: 'Typecrate / Cinematic' }),
                    el(doc, 'div', {
                        className: 'brand-line',
                        children: [
                            el(doc, 'h1', { text: 'Cinematic Engine' }),
                            el(doc, 'span', { className: 'pipeline-badge', text: 'JSON → Rust → GPU' })
                        ]
                    })
                ]
            }),
            el(doc, 'div', {
                className: 'runtime-block',
                children: [
                    el(doc, 'div', {
                        className: 'runtime-row',
                        children: [runtimeStatusEl, engineMetaEl]
                    }),
                    el(doc, 'div', {
                        className: 'header-metrics',
                        attrs: { 'aria-label': 'Engine metrics' },
                        children: [
                            el(doc, 'span', {
                                className: 'header-metric',
                                children: [headerTriangles, headerMetricCaption]
                            }),
                            el(doc, 'span', {
                                className: 'header-metric',
                                children: [headerModels, el(doc, 'small', { text: 'models loaded' })]
                            })
                        ]
                    })
                ]
            })
        ]
    });

    // ---- Catalog sidebar --------------------------------------------------
    const searchInput = el(doc, 'input', {
        attrs: {
            type: 'search',
            placeholder: 'Search assets',
            'data-role': 'catalog-search',
            'aria-label': 'Search model catalog',
            autocomplete: 'off',
            spellcheck: 'false'
        }
    });
    const catalogCount = el(doc, 'p', { className: 'catalog-count', attrs: { 'data-role': 'catalog-count' } });
    const catalogNote = el(doc, 'p', {
        className: 'catalog-note',
        attrs: { 'data-role': 'catalog-note' },
        text: 'Universal JSON · root models/'
    });
    const catalogList = el(doc, 'nav', {
        className: 'catalog-list',
        attrs: { 'data-role': 'catalog-list', 'aria-label': 'Available models' }
    });
    const schemaButton = el(doc, 'button', {
        className: 'schema-chip',
        attrs: { type: 'button', 'data-action': 'open-schema', 'aria-pressed': 'false' },
        text: 'Schema v1'
    });

    const sidebar = el(doc, 'aside', {
        className: 'sidebar',
        attrs: { 'aria-label': 'Model catalog' },
        children: [
            el(doc, 'div', {
                className: 'sidebar-head',
                children: [
                    el(doc, 'div', {
                        children: [
                            el(doc, 'h2', { text: 'Assets' }),
                            catalogCount
                        ]
                    }),
                    schemaButton
                ]
            }),
            el(doc, 'label', {
                className: 'search-field',
                children: [
                    el(doc, 'span', { className: 'visually-hidden', text: 'Search models' }),
                    searchInput
                ]
            }),
            catalogNote,
            catalogList
        ]
    });

    // ---- Workspace / canvas ----------------------------------------------
    const canvas = el(doc, 'canvas', {
        attrs: {
            id: 'cinematic-canvas',
            tabindex: '0',
            role: 'img',
            'aria-label': 'Cinematic engine three-dimensional viewport'
        }
    });
    const stageState = el(doc, 'span', {
        className: 'stage-state',
        dataset: { status: runtime },
        attrs: { 'data-role': 'engine-state-label' },
        text: loadEngine ? 'Initializing engine' : 'Static preview'
    });
    const stageMessage = el(doc, 'span', {
        className: 'stage-message',
        attrs: { 'data-role': 'stage-message', 'aria-live': 'polite' },
        text: runtimeDetail
    });
    const stageMode = el(doc, 'span', {
        className: 'corner-value',
        attrs: { 'data-role': 'stage-mode' },
        text: 'ORBIT'
    });
    const stageControl = el(doc, 'span', {
        className: 'corner-value',
        attrs: { 'data-role': 'stage-control' },
        text: 'OBSERVE'
    });
    const fallbackMessage = el(doc, 'p', {
        attrs: { 'data-role': 'fallback-message' },
        text: 'Static catalog preview.'
    });
    const fallbackCard = el(doc, 'div', {
        className: 'engine-fallback',
        attrs: { 'data-role': 'engine-fallback', role: 'note' },
        children: [
            el(doc, 'span', { className: 'eyebrow', text: 'Runtime offline' }),
            el(doc, 'h2', { text: 'Static catalog preview' }),
            fallbackMessage,
            el(doc, 'p', {
                className: 'fallback-instruction',
                children: [
                    el(doc, 'span', { text: 'Build the local wasm runtime with ' }),
                    el(doc, 'code', { text: 'yarn build:wasm' }),
                    el(doc, 'span', { text: ' and serve pkg/ under the app base.' })
                ]
            }),
            el(doc, 'p', {
                className: 'fallback-note',
                text: 'Catalog browsing, source inspection and simulated camera modes remain available. Engine controls stay disabled until the runtime links.'
            })
        ]
    });
    const canvasFrame = el(doc, 'div', {
        className: 'canvas-frame',
        attrs: { 'data-role': 'canvas-frame' },
        children: [
            canvas,
            el(doc, 'div', { className: 'stage-vignette', attrs: { 'aria-hidden': 'true' } }),
            el(doc, 'div', {
                className: 'stage-corner stage-corner--top-left',
                children: [
                    el(doc, 'span', { className: 'corner-label', text: 'Scene' }),
                    el(doc, 'span', { className: 'corner-value', text: 'Catalog' })
                ]
            }),
            el(doc, 'div', {
                className: 'stage-corner stage-corner--top-right',
                children: [el(doc, 'span', { className: 'corner-label', text: 'Camera' }), stageMode]
            }),
            el(doc, 'div', {
                className: 'stage-corner stage-corner--bottom-left',
                children: [el(doc, 'span', { className: 'corner-label', text: 'Control' }), stageControl]
            }),
            el(doc, 'div', {
                className: 'stage-overlay',
                children: [stageState, stageMessage]
            }),
            fallbackCard
        ]
    });

    const viewButtons = CAMERA_VIEWS.map((view) =>
        el(doc, 'button', {
            className: 'view-button',
            attrs: {
                type: 'button',
                'data-view': view,
                'data-action': `view-${view}`,
                'aria-pressed': view === currentView ? 'true' : 'false'
            },
            text: titleCaseView(view)
        })
    );
    const resetButton = el(doc, 'button', {
        className: 'secondary-button',
        attrs: { type: 'button', 'data-action': 'reset-view' },
        text: 'Reset view'
    });
    const controlHintEl = el(doc, 'p', {
        className: 'control-hint',
        attrs: { 'data-role': 'control-hint' },
        text: controlHint({ live: Boolean(loadEngine), controlled: false, feed: 'none' })
    });

    const selectionTitle = el(doc, 'h2', {
        attrs: { 'data-role': 'selection-title' },
        text: 'No asset selected'
    });
    const selectionMeta = el(doc, 'p', {
        className: 'selection-meta',
        attrs: { 'data-role': 'selection-meta' },
        text: 'Choose an asset from the catalog to inspect its JSON.'
    });
    const selectButton = el(doc, 'button', {
        attrs: { type: 'button', 'data-action': 'select', disabled: true },
        text: 'Focus / select'
    });
    const takeControlButton = el(doc, 'button', {
        attrs: { type: 'button', 'data-action': 'take-control', disabled: true },
        text: 'Take control'
    });
    const releaseButton = el(doc, 'button', {
        attrs: { type: 'button', 'data-action': 'release', disabled: true },
        text: 'Release'
    });

    const workspace = el(doc, 'main', {
        className: 'workspace',
        children: [
            el(doc, 'section', {
                className: 'stage',
                attrs: { 'aria-label': 'Cinematic viewport' },
                children: [canvasFrame]
            }),
            el(doc, 'div', {
                className: 'stage-toolbar',
                children: [
                    el(doc, 'div', {
                        className: 'segmented',
                        attrs: { role: 'group', 'aria-label': 'Camera view mode' },
                        children: viewButtons
                    }),
                    resetButton
                ]
            }),
            el(doc, 'section', {
                className: 'selection-panel',
                attrs: { 'aria-label': 'Selected asset' },
                children: [
                    el(doc, 'div', {
                        className: 'selection-copy',
                        children: [el(doc, 'span', { className: 'eyebrow', text: 'Selection' }), selectionTitle, selectionMeta]
                    }),
                    el(doc, 'div', {
                        className: 'selection-actions',
                        children: [selectButton, takeControlButton, releaseButton]
                    })
                ]
            }),
            controlHintEl
        ]
    });

    // ---- Inspector --------------------------------------------------------
    const jsonTab = el(doc, 'button', {
        className: 'tab-button',
        attrs: {
            type: 'button',
            role: 'tab',
            id: `cinematic-tab-json-${instance}`,
            'aria-controls': `cinematic-panel-json-${instance}`,
            'aria-selected': 'true',
            tabindex: '0',
            'data-tab': 'json'
        },
        text: 'JSON'
    });
    const sceneTab = el(doc, 'button', {
        className: 'tab-button',
        attrs: {
            type: 'button',
            role: 'tab',
            id: `cinematic-tab-scene-${instance}`,
            'aria-controls': `cinematic-panel-scene-${instance}`,
            'aria-selected': 'false',
            tabindex: '-1',
            'data-tab': 'scene'
        },
        text: 'Scene'
    });
    const tabList = el(doc, 'div', {
        className: 'tabs',
        attrs: { role: 'tablist', 'aria-label': 'Inspector panels' },
        children: [jsonTab, sceneTab]
    });
    const jsonPath = el(doc, 'span', { className: 'json-path', attrs: { 'data-role': 'json-path' } });
    const jsonValidity = el(doc, 'span', {
        className: 'json-validity',
        attrs: { 'data-role': 'json-validity' }
    });
    const copyButton = el(doc, 'button', {
        className: 'text-button',
        attrs: { type: 'button', 'data-action': 'copy-source', disabled: true },
        text: 'Copy source'
    });
    const jsonPre = el(doc, 'pre', {
        className: 'json-source',
        attrs: { 'data-role': 'json-source', tabindex: '0', 'aria-label': 'Selected model JSON source' }
    });
    const jsonPanel = el(doc, 'div', {
        className: 'inspector-panel json-panel',
        attrs: {
            role: 'tabpanel',
            id: `cinematic-panel-json-${instance}`,
            'aria-labelledby': `cinematic-tab-json-${instance}`
        },
        children: [
            el(doc, 'div', {
                className: 'json-bar',
                children: [jsonPath, jsonValidity, copyButton]
            }),
            jsonPre
        ]
    });
    const sceneBadges = el(doc, 'div', {
        className: 'state-badges',
        attrs: { 'data-role': 'state-badges' }
    });
    const sceneDetails = el(doc, 'dl', {
        className: 'detail-list',
        attrs: { 'data-role': 'scene-details' }
    });
    const scenePanel = el(doc, 'div', {
        className: 'inspector-panel scene-panel',
        attrs: {
            role: 'tabpanel',
            id: `cinematic-panel-scene-${instance}`,
            'aria-labelledby': `cinematic-tab-scene-${instance}`,
            hidden: true
        },
        children: [sceneBadges, sceneDetails]
    });

    const inspector = el(doc, 'section', {
        className: 'inspector',
        attrs: { 'aria-label': 'Inspector' },
        children: [
            el(doc, 'div', {
                className: 'inspector-head',
                children: [el(doc, 'h2', { text: 'Inspector' }), tabList]
            }),
            jsonPanel,
            scenePanel
        ]
    });

    shell.append(header, sidebar, workspace, inspector);
    container.append(shell);

    // ---- Helpers ----------------------------------------------------------
    function selectedModel(): CatalogModel | null {
        return selectedId ? findCatalogModel(catalog, selectedId) ?? null : null;
    }

    function modelState(modelId: string): ModelRuntimeState {
        return modelStates.get(modelId) ?? { status: 'idle', error: null, summary: null };
    }

    function currentEntityFor(model: CatalogModel): EngineEntity | null {
        return matchEntityToModel(model, snapshot.entities);
    }

    function currentMetricsFor(model: CatalogModel): EngineModelMetrics | null {
        return matchMetricsToModel(model, snapshot.models);
    }

    function loadedCount(): number {
        return [...modelStates.values()].filter((state) => state.status === 'loaded').length;
    }

    // Recompute high-level runtime state from engine availability, per-model load
    // failures and the latest snapshot error. This avoids status getting stuck.
    function settleRuntimeStatus(): void {
        if (disposed) return;
        if (!engine) {
            runtime = engineFailure ? 'error' : 'degraded';
            return;
        }
        const modelFailed = [...modelStates.values()].some((state) => state.status === 'error');
        if (snapshot.error || snapshotFailed || modelFailed) runtime = 'degraded';
        // Rust reports readiness only after the Bevy adapter has completed at least
        // one rendered frame (`ready` snapshot field). Construction/wasm init alone
        // stays "initializing" even though the engine object already exists.
        else if (!snapshot.ready) runtime = 'initializing';
        else runtime = 'ready';
    }

    function setRuntime(next: RuntimeStatus, detail?: string): void {
        runtime = next;
        if (detail) runtimeDetail = detail;
        renderRuntime();
    }

    function reportRuntimeProblem(cause: unknown, label: string): void {
        const message = `${label}: ${errorMessage(cause)}`;
        actionMessage = message;
        if (!warnedRuntime) {
            warnedRuntime = true;
            // One warning only: polling failures can repeat every 200 ms and must
            // not flood the console. The UI surfaces the full message.
            console.warn(`[cinematic] ${message}`);
        }
        if (engine) runtime = 'degraded';
        renderRuntime();
        renderStage();
        renderScene();
    }

    function renderRuntime(): void {
        shell.dataset.runtime = runtime;
        shell.dataset.engine = engine ? 'live' : loadEngine ? 'linking' : 'static';
        runtimeStatusEl.dataset.status = runtime;
        const labelNode = runtimeStatusEl.querySelector<HTMLElement>('[data-role="runtime-label"]');
        if (labelNode) setText(labelNode, runtimeLabel(runtime));

        const metrics = engine ? snapshotMetrics(snapshot) : sumSourceMetrics(catalog);
        const loaded = loadedCount();
        headerTriangles.textContent = engine
            ? formatCount(metrics.triangles)
            : metrics.triangles > 0
              ? `~${formatCount(metrics.triangles)}`
              : '—';
        headerMetricCaption.textContent = engine ? 'triangles' : 'triangles source est.';
        headerModels.textContent = `${loaded} / ${catalog.length}`;
        if (metadata && engine) {
            engineMetaEl.textContent = `Bevy ${metadata.bevy} · ${metadata.runtime} · ${metadata.backend}`;
        } else if (engine) {
            engineMetaEl.textContent = 'Bevy 0.20.1 · wasm';
        } else if (loadEngine && runtime === 'initializing') {
            engineMetaEl.textContent = 'Linking wasm runtime';
        } else {
            engineMetaEl.textContent = 'Static catalog · no wasm';
        }
    }

    function renderStage(): void {
        const live = Boolean(engine);
        const controlled = snapshot.controlledId !== null;
        setText(
            stageState,
            live
                ? runtime === 'ready'
                    ? snapshot.status || 'Live'
                    : runtime === 'degraded'
                      ? 'Degraded runtime'
                      : runtime === 'initializing'
                        ? 'Initializing engine'
                        : 'Runtime unavailable'
                : runtime === 'initializing'
                  ? 'Initializing engine'
                  : 'Static preview'
        );
        stageState.dataset.status = runtime;
        const detail =
            actionMessage ??
            (live
                ? snapshot.error ?? snapshot.status ?? runtimeDetail
                : runtimeDetail);
        setText(stageMessage, detail);
        setText(stageMode, viewLabel(currentView));
        setText(stageControl, controlled ? 'DIRECT' : 'OBSERVE');
        fallbackCard.hidden = live;
        if (!live) {
            setText(
                fallbackMessage,
                engineFailure
                    ? `WebAssembly/WebGL runtime failed to link: ${engineFailure}`
                    : runtimeDetail
            );
        }
        setText(
            controlHintEl,
            controlHint({
                live,
                controlled,
                feed: inputFeed.mode
            })
        );
    }

    function renderViewControls(): void {
        for (const button of viewButtons) {
            const pressed = button.dataset.view === currentView;
            button.setAttribute('aria-pressed', pressed ? 'true' : 'false');
        }
    }

    function renderSelection(): void {
        const model = selectedModel();
        const live = Boolean(engine);
        if (!model) {
            selectionTitle.textContent = 'No asset selected';
            selectionMeta.textContent = 'Choose an asset from the catalog to inspect its JSON.';
            selectButton.disabled = true;
            takeControlButton.disabled = true;
            releaseButton.disabled = !live || (snapshot.controlledId === null && requestedControlId === null);
            renderViewControls();
            renderStage();
            return;
        }
        const state = modelState(model.id);
        const entity = currentEntityFor(model);
        const engineModel = currentMetricsFor(model);
        // Track whether the displayed numbers are authored source estimates. Live
        // snapshot/load-summary metrics must never be labelled with the estimate
        // suffix, but the selection line needs the same honesty as catalog cards
        // whenever it falls back to model.metrics.
        const sourceEstimate = !engineModel && !entity && !state.summary && model.metrics !== null;
        const metrics = engineModel
            ? {
                  vertices: engineModel.vertices,
                  triangles: engineModel.triangles,
                  parts: engineModel.parts
              }
            : entity
              ? { vertices: entity.vertices, triangles: entity.triangles, parts: entity.parts }
              : state.summary
                ? {
                      vertices: state.summary.vertices,
                      triangles: state.summary.triangles,
                      parts: state.summary.parts
                  }
                : model.metrics;
        selectionTitle.textContent = model.title;
        // Some universal models carry only `group` (no explicit type); avoid
        // repeating the same word twice in the compact selection line.
        const typeKey = model.type.trim().toLowerCase();
        const groupKey = model.group.trim().toLowerCase();
        const metaParts = [model.groupLabel];
        if (typeKey !== groupKey) metaParts.push(model.type);
        const metricsText = metricsSummary(
            metrics ?? { vertices: 0, triangles: 0, parts: 0 },
            sourceEstimate ? ' source est.' : ''
        );
        if (metricsText) metaParts.push(metricsText);
        if (state.status === 'error') metaParts.push('load error');
        if (state.status === 'loading') metaParts.push('loading');
        selectionMeta.textContent = metaParts.join(' · ');
        selectButton.disabled = !live;
        takeControlButton.disabled = !live;
        releaseButton.disabled = !live || (snapshot.controlledId === null && requestedControlId === null);
        selectButton.title = live ? '' : 'Requires the live wasm runtime';
        takeControlButton.title = live ? '' : 'Requires the live wasm runtime';
        releaseButton.title = live ? '' : 'Requires the live wasm runtime';
        if (entity) {
            takeControlButton.title = live ? `Take control of engine entity ${entity.id}` : takeControlButton.title;
        }
        renderViewControls();
        renderStage();
    }

    function catalogMetricsText(model: CatalogModel): string | null {
        const engineModel = currentMetricsFor(model);
        const entity = currentEntityFor(model);
        const state = modelState(model.id);
        if (engineModel) {
            const text = metricsSummary(engineModel);
            if (text) return text;
        }
        if (entity) {
            const text = metricsSummary(entity);
            if (text) return text;
        }
        if (state.summary) {
            const text = metricsSummary(state.summary);
            if (text) return text;
        }
        if (model.metrics) {
            const text = metricsSummary(model.metrics, ' source est.');
            if (text) return text;
        }
        return null;
    }

    function modelStateLabel(state: ModelRuntimeState): string {
        if (state.status === 'loading') return 'loading';
        if (state.status === 'loaded') return 'loaded';
        if (state.status === 'error') return 'error';
        return engine ? 'queued' : 'source';
    }

    function catalogRenderKey(): string {
        return JSON.stringify({
            query: searchInput.value,
            selectedId,
            schemaSelected,
            engine: Boolean(engine),
            states: catalog.map((model) => [model.id, modelState(model.id).status, modelState(model.id).error]),
            snapshot: {
                entities: snapshot.entities.map((entity) => [
                    entity.id,
                    entity.vertices,
                    entity.triangles,
                    entity.parts
                ]),
                models: snapshot.models.map((model) => [
                    model.id,
                    model.vertices,
                    model.triangles,
                    model.parts,
                    model.loaded
                ])
            }
        });
    }

    function renderCatalog(): void {
        const key = catalogRenderKey();
        const loaded = loadedCount();
        catalogCount.textContent = `${catalog.length} asset${catalog.length === 1 ? '' : 's'} · ${loaded} loaded`;
        if (key === lastCatalogKey) return;
        lastCatalogKey = key;
        catalogList.replaceChildren();
        const filtered = filterCatalogModels(catalog, searchInput.value);
        if (catalog.length === 0) {
            catalogList.append(
                el(doc, 'div', {
                    className: 'catalog-empty',
                    children: [
                        el(doc, 'p', { text: 'No model JSON found.' }),
                        el(doc, 'p', {
                            className: 'muted',
                            text: 'Add universal JSON assets under models/ and reload the dashboard.'
                        })
                    ]
                })
            );
            return;
        }
        if (filtered.length === 0) {
            catalogList.append(
                el(doc, 'p', {
                    className: 'catalog-empty muted',
                    text: `No assets match “${searchInput.value.trim()}”.`
                })
            );
            return;
        }
        const groups = new Map<string, CatalogModel[]>();
        for (const model of filtered) {
            const entries = groups.get(model.group) ?? [];
            entries.push(model);
            groups.set(model.group, entries);
        }
        for (const [group, models] of groups) {
            const groupEl = el(doc, 'section', {
                className: 'catalog-group',
                attrs: { 'aria-label': group.toUpperCase() },
                children: [el(doc, 'h3', { text: models[0]?.groupLabel ?? group.toUpperCase() })]
            });
            for (const model of models) {
                const state = modelState(model.id);
                const metrics = catalogMetricsText(model);
                const isSelected = model.id === selectedId && !schemaSelected;
                // A malformed source is an error even before the engine attempts
                // loading; keep that visible in the sidebar's static mode too.
                const effectiveState = model.parseError && state.status === 'idle' ? 'error' : state.status;
                const stateBadge =
                    effectiveState !== 'idle' || !engine
                        ? el(doc, 'span', {
                              className: 'model-state',
                              dataset: { state: effectiveState },
                              attrs: {
                                  'aria-label': `Model state: ${
                                      model.parseError && state.status === 'idle' ? 'error' : modelStateLabel(state)
                                  }`
                              },
                              text: model.parseError && state.status === 'idle' ? 'error' : modelStateLabel(state)
                          })
                        : null;
                const item = el(doc, 'button', {
                    className: 'catalog-item',
                    attrs: {
                        type: 'button',
                        'data-model-id': model.id,
                        'aria-pressed': isSelected ? 'true' : 'false',
                        title: model.parseError ? `Invalid JSON: ${model.parseError}` : model.description || model.title
                    },
                    children: [
                        el(doc, 'span', {
                            className: 'catalog-item-head',
                            children: [
                                el(doc, 'span', { className: 'catalog-item-title', text: model.title }),
                                stateBadge
                            ]
                        }),
                        el(doc, 'span', {
                            className: 'catalog-item-meta',
                            children: [
                                el(doc, 'span', { className: 'catalog-type', text: model.type }),
                                metrics ? el(doc, 'span', { className: 'catalog-metrics', text: metrics }) : null
                            ]
                        }),
                        model.description
                            ? el(doc, 'span', { className: 'catalog-description', text: model.description })
                            : null,
                        state.error
                            ? el(doc, 'span', { className: 'catalog-error', text: state.error })
                            : model.parseError
                              ? el(doc, 'span', { className: 'catalog-error', text: model.parseError })
                              : null
                    ]
                });
                if (state.status === 'error' || model.parseError) item.dataset.status = 'error';
                groupEl.append(item);
            }
            catalogList.append(groupEl);
        }
    }

    function setActiveTab(tab: InspectorTab, focus = false): void {
        activeTab = tab;
        const isJson = tab === 'json';
        jsonTab.setAttribute('aria-selected', isJson ? 'true' : 'false');
        sceneTab.setAttribute('aria-selected', isJson ? 'false' : 'true');
        jsonTab.tabIndex = isJson ? 0 : -1;
        sceneTab.tabIndex = isJson ? -1 : 0;
        jsonPanel.hidden = !isJson;
        scenePanel.hidden = isJson;
        if (focus) (isJson ? jsonTab : sceneTab).focus();
        renderInspector();
    }

    function sourceContext(): { raw: string; path: string } | null {
        if (schemaSelected) {
            return schemaSource === null ? null : { raw: schemaSource, path: schemaPath };
        }
        const model = selectedModel();
        return model ? { raw: model.raw, path: model.relativePath } : null;
    }

    function renderJsonPanel(): void {
        const source = sourceContext();
        const key = `${activeTab}:${schemaSelected ? `schema:${schemaPath}` : selectedId ?? 'none'}`;
        const title = schemaSelected ? 'Schema v1' : selectedModel()?.title ?? 'No asset selected';
        jsonPre.setAttribute('aria-label', schemaSelected ? 'Schema JSON source' : `${title} JSON source`);
        if (!source) {
            copyButton.disabled = true;
            jsonPath.textContent = schemaSelected && schemaSource === null ? 'schema.json not bundled' : 'No source';
            jsonValidity.textContent = '';
            jsonValidity.dataset.state = 'empty';
            if (schemaSelected && schemaSource === null) {
                jsonPre.textContent =
                    'schema.json was not found under models/.\nThe engine still uses Schema v1 validation in Rust; add models/schema.json to display it here.';
            } else if (selectedId) {
                jsonPre.textContent = 'Selected asset no longer exists in the catalog.';
            } else {
                jsonPre.textContent = 'Select an asset from the catalog to inspect its source JSON.';
            }
            lastInspectorSourceKey = key;
            lastInspectorText = jsonPre.textContent;
            return;
        }
        const formatted = formatJsonSource(source.raw);
        if (key !== lastInspectorSourceKey || formatted.text !== lastInspectorText) {
            jsonPre.textContent = formatted.text;
            lastInspectorText = formatted.text;
        }
        lastInspectorSourceKey = key;
        jsonPath.textContent = source.path;
        jsonValidity.textContent = formatted.valid ? 'Valid JSON' : `Invalid JSON · ${formatted.error ?? 'parse error'}`;
        jsonValidity.dataset.state = formatted.valid ? 'valid' : 'invalid';
        copyButton.disabled =
            source.raw.length === 0 ||
            typeof navigator === 'undefined' ||
            !navigator.clipboard ||
            typeof navigator.clipboard.writeText !== 'function';
    }

    function detailRow(label: string, value: string): HTMLElement {
        return el(doc, 'div', {
            className: 'detail-row',
            children: [el(doc, 'dt', { text: label }), el(doc, 'dd', { text: value })]
        });
    }

    function badge(label: string, state?: string): HTMLElement {
        return el(doc, 'span', {
            className: 'state-badge',
            dataset: state ? { state } : {},
            text: label
        });
    }

    function renderScene(): void {
        const model = selectedModel();
        const state = model ? modelState(model.id) : null;
        const entity = model ? currentEntityFor(model) : null;
        const badgeNodes: HTMLElement[] = [
            badge(engine ? 'LIVE' : 'STATIC', engine ? 'live' : 'static'),
            badge(viewLabel(currentView), 'camera'),
            badge(snapshot.controlledId ? 'DIRECT' : 'OBSERVE', snapshot.controlledId ? 'direct' : 'observe')
        ];
        sceneBadges.replaceChildren(...badgeNodes);

        const rows: HTMLElement[] = [];
        if (model) {
            rows.push(detailRow('Asset', model.title));
            rows.push(detailRow('Catalog ID', model.id));
            rows.push(detailRow('Source path', model.relativePath));
            rows.push(detailRow('Type', model.type));
            rows.push(detailRow('Group', model.groupLabel));
            if (model.description) rows.push(detailRow('Description', model.description));
            if (model.parseError) rows.push(detailRow('Source error', model.parseError));
            if (state?.error) rows.push(detailRow('Engine load', `error · ${state.error}`));
            else if (state) rows.push(detailRow('Engine load', modelStateLabel(state)));
            if (model.metrics) {
                const sourceMetrics = metricsSummary(model.metrics);
                rows.push(
                    detailRow(
                        'Source metrics',
                        sourceMetrics ? `${sourceMetrics} (source estimate)` : 'procedural · counts after load'
                    )
                );
            }
            if (state?.summary) {
                const summaryMetrics = metricsSummary(state.summary);
                rows.push(
                    detailRow(
                        'Load summary',
                        [summaryMetrics, state.summary.message].filter(Boolean).join(' · ') || '—'
                    )
                );
            }
            if (entity) {
                rows.push(detailRow('Engine entity', entity.id));
                rows.push(detailRow('Entity metrics', metricsSummary(entity) || '—'));
                rows.push(detailRow('Entity position', formatVector(entity.position)));
            } else if (engine) {
                rows.push(detailRow('Engine entity', 'not present in current snapshot'));
            }
        } else {
            rows.push(detailRow('Asset', schemaSelected ? 'Schema v1' : 'No asset selected'));
        }
        rows.push(detailRow('Snapshot status', snapshot.ready ? 'ready' : 'not ready'));
        rows.push(detailRow('Engine message', snapshot.status || runtimeDetail || '—'));
        rows.push(detailRow('Engine selected', snapshot.selectedId ?? '—'));
        rows.push(detailRow('Engine controlled', snapshot.controlledId ?? requestedControlId ?? '—'));
        rows.push(detailRow('Snapshot camera', viewLabel(snapshot.cameraView)));
        rows.push(detailRow('Controlled position', formatVector(snapshot.position)));
        if (snapshot.state) rows.push(detailRow('Control state', snapshot.state));
        rows.push(detailRow('Entities', formatCount(snapshot.entities.length)));
        rows.push(detailRow('Model metrics', formatCount(snapshot.models.length)));
        if (snapshot.error) rows.push(detailRow('Snapshot error', snapshot.error));
        sceneDetails.replaceChildren(...rows);
    }

    function renderInspector(): void {
        renderJsonPanel();
        renderScene();
    }

    function renderAll(): void {
        renderRuntime();
        renderCatalog();
        renderSelection();
        renderViewControls();
        renderStage();
        renderInspector();
    }

    // ---- Engine lifecycle -------------------------------------------------
    function applySnapshot(next: EngineSnapshot): void {
        const wasControlledPreviously = wasControlled;
        snapshot = next;
        wasControlled = next.controlledId !== null;
        // If control ended (released by Esc, engine, or Rust), release any keys
        // still held so a future control session never starts with stuck input.
        if (wasControlledPreviously && !wasControlled) inputFeed.reset();
        // Engine camera state is authoritative once reported.
        currentView = next.cameraView;
        if (requestedControlId && next.controlledId) requestedControlId = null;
        actionMessage = null;
    }

    function pollSnapshot(): EngineSnapshot | null {
        if (disposed || !engine) return null;
        try {
            const next = parseSnapshotJson(engine.snapshot_json());
            snapshotFailed = false;
            applySnapshot(next);
            // A recovered snapshot should clear a previous transient degraded
            // state, while persistent model/snapshot errors keep it degraded.
            settleRuntimeStatus();
            renderAll();
            return next;
        } catch (cause) {
            snapshotFailed = true;
            reportRuntimeProblem(cause, 'Snapshot poll failed');
            renderAll();
            return null;
        }
    }

    function startPolling(): void {
        if (disposed || !engine || pollIntervalMs <= 0 || pollTimer !== null) return;
        pollTimer = setInterval(() => {
            pollSnapshot();
        }, pollIntervalMs);
    }

    function loadAllModels(): void {
        for (const model of catalog) {
            if (disposed || !engine) return;
            // Malformed source is a UI-visible parse error; do not ask Rust to
            // generate an asset that cannot be parsed, but keep it in the catalog.
            if (model.parseError) {
                modelStates.set(model.id, { status: 'error', error: model.parseError, summary: null });
                continue;
            }
            modelStates.set(model.id, { status: 'loading', error: null, summary: null });
            try {
                const summaryText = engine.load_model_json(model.raw);
                const summary = parseLoadSummary(summaryText);
                modelStates.set(model.id, {
                    status: summary.ok ? 'loaded' : 'error',
                    error: summary.ok ? null : summary.message || 'Engine rejected the model',
                    summary
                });
            } catch (cause) {
                modelStates.set(model.id, {
                    status: 'error',
                    error: errorMessage(cause),
                    summary: null
                });
            }
            renderCatalog();
            renderRuntime();
            renderSelection();
        }
    }

    async function initialize(): Promise<void> {
        if (!loadEngine) {
            settleRuntimeStatus();
            renderAll();
            resolveReady();
            return;
        }
        try {
            const loaded = await loadEngine();
            if (disposed) {
                resolveReady();
                return;
            }
            engine = loaded.engine;
            metadata = loaded.metadata;
            inputFeed = createEngineInputFeed(engine);
            runtimeDetail = 'Engine linked · loading model catalog';
            renderRuntime();
            // Initial snapshot before loading: gives Rust a chance to report ready
            // status and any startup/WebGL error. Snapshot poll is manual here.
            pollSnapshot();
            loadAllModels();
            startPolling();
            // One final poll so counts appear immediately after sequential loads.
            pollSnapshot();
            runtimeDetail = `Engine linked · ${loadedCount()} / ${catalog.length} models loaded`;
            settleRuntimeStatus();
            renderAll();
        } catch (cause) {
            if (!disposed) {
                engineFailure = errorMessage(cause);
                engine = null;
                metadata = null;
                actionMessage = null;
                setRuntime('error', engineFailure);
                renderAll();
            }
        } finally {
            resolveReady();
        }
    }

    // ---- Interactions -----------------------------------------------------
    function selectModel(modelId: string): void {
        const model = findCatalogModel(catalog, modelId);
        if (!model) return;
        selectedId = model.id;
        schemaSelected = false;
        schemaButton.setAttribute('aria-pressed', 'false');
        activeTab = 'json';
        setActiveTab('json');
        if (engine) {
            const entity = currentEntityFor(model);
            try {
                engine.select(entity?.id ?? model.id);
                actionMessage = null;
            } catch (cause) {
                actionMessage = `Selection failed: ${errorMessage(cause)}`;
            }
        }
        renderAll();
    }

    function takeControl(): void {
        const model = selectedModel();
        if (!engine || !model) return;
        const entity = currentEntityFor(model);
        const target = entity?.id ?? model.id;
        try {
            engine.take_control(target);
            requestedControlId = target;
            actionMessage = `Control requested for ${model.title}`;
            // Immediate poll resolves the requested/actual state without waiting a
            // full interval. Do not assume success before the snapshot says so.
            pollSnapshot();
        } catch (cause) {
            requestedControlId = null;
            actionMessage = `Take control failed: ${errorMessage(cause)}`;
        }
        renderAll();
    }

    function releaseControl(): void {
        if (!engine) return;
        try {
            engine.release_control();
            inputFeed.reset();
            requestedControlId = null;
            wasControlled = false;
            actionMessage = 'Control released';
            pollSnapshot();
        } catch (cause) {
            actionMessage = `Release failed: ${errorMessage(cause)}`;
        }
        renderAll();
    }

    function setView(view: CameraView): void {
        if (engine) {
            try {
                // Commit the UI only after Rust accepts the mode. Setting currentView
                // optimistically left the toolbar/inspector claiming a rejected view
                // until the next snapshot poll.
                engine.set_view(view);
                currentView = view;
                actionMessage = null;
            } catch (cause) {
                // The last snapshot is the authoritative pre-request camera; roll
                // back to it rather than inventing a previous mode.
                currentView = snapshot.cameraView;
                actionMessage = `View change failed: ${errorMessage(cause)}`;
            }
        } else {
            // Static preview deliberately simulates camera modes without an engine.
            currentView = view;
        }
        renderViewControls();
        renderStage();
        renderScene();
    }

    function resetView(): void {
        if (engine) {
            try {
                engine.reset_camera();
                engine.set_view('orbit');
                currentView = 'orbit';
                actionMessage = null;
            } catch (cause) {
                currentView = snapshot.cameraView;
                actionMessage = `Reset failed: ${errorMessage(cause)}`;
            }
        } else {
            currentView = 'orbit';
        }
        renderViewControls();
        renderStage();
        renderScene();
    }

    async function copySource(): Promise<void> {
        const source = sourceContext();
        if (!source || typeof navigator === 'undefined' || !navigator.clipboard) return;
        try {
            await navigator.clipboard.writeText(source.raw);
            actionMessage = 'Source copied to clipboard';
        } catch (cause) {
            actionMessage = `Copy failed: ${errorMessage(cause)}`;
        }
        renderStage();
    }

    // Pointer orbit: use pointer capture when available, but window-level
    // move/up listeners ensure release still works without capture support
    // (jsdom, older browsers). Only drags while the live engine exists.
    let activePointerId: number | null = null;
    let lastPointer = { x: 0, y: 0 };
    const signal = abort.signal;

    canvas.addEventListener(
        'pointerdown',
        (event) => {
            if (!engine || event.button !== 0) return;
            activePointerId = event.pointerId;
            lastPointer = { x: event.clientX, y: event.clientY };
            canvasFrame.dataset.dragging = 'true';
            canvas.focus({ preventScroll: true });
            try {
                canvas.setPointerCapture(event.pointerId);
            } catch {
                // Not supported in every host; window listeners below still track.
            }
            event.preventDefault();
        },
        { signal }
    );

    window.addEventListener(
        'pointermove',
        (event) => {
            if (!engine || activePointerId === null || event.pointerId !== activePointerId) return;
            const dx = event.clientX - lastPointer.x;
            const dy = event.clientY - lastPointer.y;
            lastPointer = { x: event.clientX, y: event.clientY };
            if (dx === 0 && dy === 0) return;
            try {
                engine.orbit(dx, dy);
            } catch (cause) {
                reportRuntimeProblem(cause, 'Orbit failed');
                activePointerId = null;
                delete canvasFrame.dataset.dragging;
            }
        },
        { signal }
    );

    function endPointer(event: PointerEvent): void {
        if (activePointerId === null || event.pointerId !== activePointerId) return;
        try {
            canvas.releasePointerCapture(event.pointerId);
        } catch {
            // Capture may never have been established; ignore.
        }
        activePointerId = null;
        delete canvasFrame.dataset.dragging;
    }
    window.addEventListener('pointerup', endPointer, { signal });
    window.addEventListener('pointercancel', endPointer, { signal });

    canvas.addEventListener(
        'wheel',
        (event) => {
            if (!engine) return;
            // Prevent page scroll only while the viewport actually owns zoom.
            event.preventDefault();
            const amount = normalizeWheelZoom(event.deltaY);
            if (amount === 0) return;
            try {
                engine.zoom(amount);
            } catch (cause) {
                reportRuntimeProblem(cause, 'Zoom failed');
            }
        },
        { signal, passive: false }
    );

    function onKeyDown(event: KeyboardEvent): void {
        if (isEditableTarget(event.target) || event.ctrlKey || event.metaKey || event.altKey) return;
        if (event.code === 'KeyV' && !event.repeat) {
            const next = cycleCameraView(currentView);
            event.preventDefault();
            setView(next);
            return;
        }
        if (event.code === 'Escape' && !event.repeat) {
            // Esc is a dashboard shortcut: release works even if no keyboard feed
            // exists, but never when the engine is absent.
            if (engine && (snapshot.controlledId !== null || requestedControlId !== null)) {
                event.preventDefault();
                releaseControl();
            }
            return;
        }
        if (!isMovementKey(event.code) || event.repeat) return;
        if (!engine || snapshot.controlledId === null) return;
        if (inputFeed.mode === 'none') return;
        event.preventDefault();
        try {
            inputFeed.handleKey(event.code, true);
        } catch (cause) {
            reportRuntimeProblem(cause, 'Movement input failed');
        }
    }

    function onKeyUp(event: KeyboardEvent): void {
        if (!isMovementKey(event.code)) return;
        // Always forward releases for movement keys so keys cannot stick, even if
        // focus moved into a text field between keydown and keyup.
        if (!engine || inputFeed.mode === 'none') return;
        if (snapshot.controlledId !== null) event.preventDefault();
        try {
            inputFeed.handleKey(event.code, false);
        } catch (cause) {
            reportRuntimeProblem(cause, 'Movement release failed');
        }
    }

    function onBlur(): void {
        if (engine) inputFeed.reset();
        if (activePointerId !== null) {
            activePointerId = null;
            delete canvasFrame.dataset.dragging;
        }
    }

    window.addEventListener('keydown', onKeyDown, { signal });
    window.addEventListener('keyup', onKeyUp, { signal });
    window.addEventListener('blur', onBlur, { signal });

    searchInput.addEventListener(
        'input',
        () => {
            renderCatalog();
        },
        { signal }
    );

    catalogList.addEventListener(
        'click',
        (event) => {
            const target = event.target;
            if (!(target instanceof Element)) return;
            const button = target.closest<HTMLButtonElement>('[data-model-id]');
            if (!button?.dataset.modelId) return;
            selectModel(button.dataset.modelId);
        },
        { signal }
    );

    schemaButton.addEventListener(
        'click',
        () => {
            schemaSelected = true;
            selectedId = null;
            activeTab = 'json';
            schemaButton.setAttribute('aria-pressed', 'true');
            setActiveTab('json');
            renderAll();
        },
        { signal }
    );

    viewButtons.forEach((button) => {
        button.addEventListener(
            'click',
            () => {
                const view = button.dataset.view;
                if (view === 'orbit' || view === 'follow' || view === 'pov') setView(view);
            },
            { signal }
        );
    });
    resetButton.addEventListener('click', resetView, { signal });

    selectButton.addEventListener(
        'click',
        () => {
            const model = selectedModel();
            if (!engine || !model) return;
            const entity = currentEntityFor(model);
            try {
                if (entity && typeof engine.focus === 'function') engine.focus(entity.id);
                else engine.select(entity?.id ?? model.id);
                actionMessage = `Selection requested for ${model.title}`;
            } catch (cause) {
                actionMessage = `Selection failed: ${errorMessage(cause)}`;
            }
            renderAll();
        },
        { signal }
    );
    takeControlButton.addEventListener('click', takeControl, { signal });
    releaseButton.addEventListener('click', releaseControl, { signal });
    copyButton.addEventListener('click', copySource, { signal });

    // Accessible tabs: ArrowLeft/Right/Home/End move and activate.
    tabList.addEventListener(
        'keydown',
        (event) => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
            event.preventDefault();
            const next: InspectorTab =
                event.key === 'ArrowLeft' || event.key === 'Home'
                    ? 'json'
                    : 'scene';
            setActiveTab(next, true);
        },
        { signal }
    );
    jsonTab.addEventListener('click', () => setActiveTab('json'), { signal });
    sceneTab.addEventListener('click', () => setActiveTab('scene'), { signal });

    // ---- Kickoff ----------------------------------------------------------
    settleRuntimeStatus();
    renderAll();
    void initialize();

    const handle: DashboardHandle = {
        root: shell,
        ready,
        refreshSnapshot: pollSnapshot,
        dispose() {
            if (disposed) return;
            disposed = true;
            abort.abort();
            if (pollTimer !== null) {
                clearInterval(pollTimer);
                pollTimer = null;
            }
            try {
                inputFeed.reset();
            } catch {
                // Disposal must not throw; a dying engine can reject input.
            }
            activePointerId = null;
            delete canvasFrame.dataset.dragging;
            resolveReady();
        }
    };
    return handle;
}
