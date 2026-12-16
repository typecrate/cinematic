/**
 * Plain-DOM cinematic dashboard composition.
 *
 * Layers:
 * 1. Static catalog built from raw universal JSON (works without wasm). Every
 *    source stays visible for browsing/searching; nothing is loaded eagerly.
 * 2. Optional live engine (`loadEngine` injection): startup loads exactly one
 *    deterministic default source (see `selectInitialModels`), then only the
 *    sidebar load toggles call `load_model_json`/`unload_model`. It polls
 *    `snapshot_json()` at ~5 Hz and reconciles active-model metrics.
 * 3. Static simulation: selection, source inspection and camera-mode buttons
 *    keep working with no wasm, clearly labelled "Static preview". Engine-owned
 *    actions (select/take control/release/orbit/zoom) stay disabled without a
 *    live engine; the UI never claims control of a nonexistent entity.
 *
 * Loading policy: the dashboard does NOT render every model at startup. The raw
 * sources still exist in the catalog, but only the checked/loaded rows are in the
 * Rust core catalog (snapshots only report active models). Header/canvas metrics
 * therefore describe the loaded subset, never the full source list.
 *
 * External catalog rows (`assets/catalog/**`, `cinematic.asset/v1`) share the same
 * sorting/selection/unload bookkeeping but call `load_asset_json`; their readiness
 * is the snapshot's additive `asset.status` (pending/ready/failed), shown beside
 * the registered/unloaded row state. External rows have no measured metrics, so a
 * zero total is never rendered as an empty scene; failed rows expose the adapter
 * error and a Retry action that performs the documented unload + reload.
 *
 * Hidden library channel (`assets/library/**`): raw `cinematic.asset/v1` and
 * `cinematic.assembly/v1` definitions supplied as `libraryAssetSources` /
 * `libraryAssemblySources`. They are registered into the core library registry
 * before the first assembly load (after visible catalog rows) but never enter the
 * catalog, model states, counts, search or rendering, so reusable component
 * manifests cannot flood the sidebar.
 *
 * All listeners are bound through one AbortController and all timers are tracked,
 * so `dispose()` is deterministic for SPA/HMR/tests. The DOM is built with
 * textContent/attributes only (no innerHTML), keeping raw JSON safe to display.
 */

import {
    createDashboardCatalog,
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
import {
    ASSEMBLY_LOADER_REBUILD_MESSAGE,
    ASSET_LOADER_REBUILD_MESSAGE,
    CUTSCENE_REBUILD_MESSAGE,
    hasAssemblyLoader,
    hasAssetLoader,
    hasCutsceneTransport
} from '../../src/tools/engine';
import { formatJsonSource } from '../../src/tools/json';
import {
    CAMERA_VIEWS,
    createEmptySnapshot,
    parseAssetLoadSummary,
    parseLoadSummary,
    parseSnapshotJson,
    type AssetStatus,
    type CameraView,
    type CutsceneStatus,
    type EngineAssembly,
    type EngineAssemblyAnimation,
    type EngineAssemblyComponent,
    type EngineAsset,
    type EngineEntity,
    type EngineModelMetrics,
    type EngineSnapshot,
    type ModelLoadSummary
} from '../../src/tools/snapshot';

export type RuntimeStatus = 'initializing' | 'ready' | 'degraded' | 'error';
export type InspectorTab = 'json' | 'scene';
type ModelLoadState = 'unloaded' | 'loading' | 'loaded' | 'error';

interface ModelRuntimeState {
    status: ModelLoadState;
    error: string | null;
    summary: ModelLoadSummary | null;
    /**
     * Exact runtime root entity id returned by `load_model_json`'s summary
     * (`architecture.relay-spire`, not the catalog folder path). This is the only
     * id passed to `select`/`take_control`/`unload_model` once a model is live.
     * Cleared on unload so stale ids can never target a removed root.
     */
    entityId: string | null;
}

/**
 * Startup policy: exactly one deterministic source is loaded live. This keeps
 * startup cheap and the scene intentional; every other source stays available in
 * the sidebar and is loaded only by an explicit toggle. Keep this a named policy
 * (not an implicit `catalog[0]` buried in initialize) so tests can pin it.
 */
export const DEFAULT_INITIAL_MODEL_COUNT = 1;

/**
 * Preferred startup source: the Scarlet Knight modular person assembly.
 *
 * The catalog sorts by group label first, so once the shipped library contains
 * CINEMATIC ANIMALS the alphabetical first row is an animal — a valid but
 * unintentional startup scene. This authored id (the assembly manifest's
 * `id`, not the catalog handle `assemblies/scarlet-knight`) makes the startup
 * actor explicit and reviewable. Keep it a named constant so tests pin the
 * policy instead of the current sort order.
 */
export const PREFERRED_INITIAL_MODEL_ID = 'cinematic.person.scarlet-knight';

// Identity match for the preferred startup row. Deliberately exact (catalog id
// or authored source id): the basename fallback used by `findCatalogModel` could
// pick an unrelated `scarlet-knight` fixture if the catalog ever contains one,
// which would silently load the wrong source.
function isPreferredInitialModel(model: CatalogModel): boolean {
    return model.id === PREFERRED_INITIAL_MODEL_ID || model.sourceId === PREFERRED_INITIAL_MODEL_ID;
}

/**
 * Deterministic startup selection: at most N parseable entries. The preferred id
 * (`PREFERRED_INITIAL_MODEL_ID`) takes the first slot when it is present and
 * parseable; the remaining slots fall back to the already sorted catalog
 * (catalog.ts sorts by groupLabel, title, id). Malformed sources remain visible
 * in the sidebar but are never auto-fed to Rust. No catalog or no parseable
 * source returns an empty list — an empty scene is valid, not fatal.
 */
export function selectInitialModels(
    catalog: readonly CatalogModel[],
    count: number = DEFAULT_INITIAL_MODEL_COUNT
): CatalogModel[] {
    if (count <= 0) return [];
    const selected: CatalogModel[] = [];
    const preferred = catalog.find((model) => !model.parseError && isPreferredInitialModel(model));
    if (preferred) selected.push(preferred);
    for (const model of catalog) {
        if (selected.length >= count) break;
        if (model.parseError || model === preferred) continue;
        selected.push(model);
    }
    return selected;
}

export interface DashboardOptions {
    /** Raw procedural glob sources: `{ path: rawJson }`. Schema entries are filtered out. */
    sources: Record<string, string>;
    /**
     * Raw external-asset manifest glob (`assets/catalog/**`). Optional so existing
     * hosts/tests keep the exact nine-source procedural behavior; rows from this
     * glob load through `load_asset_json` instead of `load_model_json`.
     */
    assetSources?: Record<string, string>;
    /**
     * Raw assembly-manifest glob (`assets/assemblies/**`). Optional; the shipped
     * dashboard supplies the 13 promoted `cinematic.assembly/v1` roots. Rows are
     * registration-only library sources; loading one registers the catalog's
     * libraries and calls `load_assembly_json`.
     */
    assemblySources?: Record<string, string>;
    /**
     * Raw hidden library-asset glob (`assets/library/assets/**`,
     * `cinematic.asset/v1`). Optional. These documents feed only the core library
     * registry (see `registerCatalogLibraries`): they never enter `catalog`,
     * `modelStates`, counts, search or rendering, so component manifests cannot
     * flood the sidebar. A missing directory behaves like the empty assembly glob.
     */
    libraryAssetSources?: Record<string, string>;
    /**
     * Raw hidden library-assembly glob (`assets/library/assemblies/**`,
     * `cinematic.assembly/v1`). Optional. Registered exactly like
     * `libraryAssetSources`; nested definitions are resolvable by a user-facing
     * assembly without becoming catalog rows themselves.
     */
    libraryAssemblySources?: Record<string, string>;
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

// Compact deterministic number for manifest inspection (bounds/placement). Four
// decimals preserves the parsed GLB accessor precision without printing float
// noise; `String` also removes trailing zeros from integral values.
function formatAssetNumber(value: number): string {
    return String(Math.round(value * 1e4) / 1e4);
}

function formatAssetVector(values: readonly number[]): string {
    return values.map((value) => formatAssetNumber(value)).join(', ');
}

// Human-readable timeline position ("00:03 / 00:24"). Floors whole seconds so a
// snapshot time of 3.9s reads 00:03, matching the playhead's elapsed seconds and
// never rounding a duration up past the authored length.
export function formatTimelineSeconds(value: number): string {
    const total = Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
    const minutes = Math.floor(total / 60);
    const seconds = total % 60;
    return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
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

// ---------------------------------------------------------- cutscene transport
// Two transport instances share this DOM/state helper:
// - "selection": the selected loaded/loadable film source. Owns Play and, while
//   its own clip is the active snapshot timeline, Pause/Resume/Stop/seek.
// - "active": the snapshot's active timeline when it belongs to another source
//   (or the selection is not a film). Owns Pause/Resume/Stop/seek only.
// All values rendered here come from the Rust snapshot or authored JSON; the UI
// never advances time, invents a duration or queues a local playback state.
type CutsceneTransportKind = 'selection' | 'active';

// Timeline seconds within this distance are treated as the same rendered instant.
// Keeps a range input's input+change pair deduped without blocking a later seek
// back to the same value once playback moves the clock (or the clip stops/restarts).
const CUTSCENE_SEEK_EPSILON = 0.001;

interface CutsceneTransportUi {
    kind: CutsceneTransportKind;
    root: HTMLElement;
    title: HTMLElement;
    status: HTMLElement;
    time: HTMLElement;
    loop: HTMLElement;
    targets: HTMLElement;
    note: HTMLElement;
    hint: HTMLElement;
    actions: HTMLElement;
    /** Persistent transport children; appended only while the strip is visible. */
    content: HTMLElement[];
    play: HTMLButtonElement;
    pause: HTMLButtonElement;
    resume: HTMLButtonElement;
    stop: HTMLButtonElement;
    seek: HTMLInputElement;
    /** True while the user drags/keys the range; poll updates must not fight it. */
    seeking: boolean;
    /** Clip id the transport currently renders; resets seek dedupe across clips. */
    clipId: string | null;
    /**
     * Seconds value successfully sent, so the input + change pair of one gesture
     * does not double-call Rust. Cleared by the next snapshot once the timeline has
     * advanced (or stopped/restarted) away from it; a failed seek never sets it.
     */
    lastSeekValue: number | null;
    /** Visible action order; avoids DOM churn while preserving unique selectors. */
    actionKey: string;
}

interface CutsceneTransportView {
    visible: boolean;
    title: string;
    status: CutsceneStatus;
    /** Actual snapshot time (0 when this clip is not the active timeline). */
    time: number;
    /** Snapshot duration when active, otherwise authored JSON duration. */
    duration: number;
    loop: boolean;
    /** Snapshot unresolved targets for the active clip only. */
    targets: string[];
    active: boolean;
    controlled: boolean;
    loaded: boolean;
    clipId: string | null;
    transportReady: boolean;
    /** Selection transport shows Play; active transport never restarts a clip. */
    showPlay: boolean;
}

function createCutsceneTransport(doc: Document, kind: CutsceneTransportKind): CutsceneTransportUi {
    const title = el(doc, 'span', {
        className: 'cutscene-title',
        attrs: { 'data-role': 'cutscene-title' },
        text: 'Cutscene'
    });
    const status = el(doc, 'span', {
        className: 'cutscene-status',
        dataset: { status: 'idle' },
        attrs: { 'data-role': 'cutscene-status' },
        text: 'idle'
    });
    const play = el(doc, 'button', {
        className: 'cutscene-button',
        attrs: { type: 'button', 'data-action': 'cutscene-play' },
        text: 'Play'
    });
    const pause = el(doc, 'button', {
        className: 'cutscene-button',
        attrs: { type: 'button', 'data-action': 'cutscene-pause' },
        text: 'Pause'
    });
    const resume = el(doc, 'button', {
        className: 'cutscene-button',
        attrs: { type: 'button', 'data-action': 'cutscene-resume' },
        text: 'Resume'
    });
    const stop = el(doc, 'button', {
        className: 'cutscene-button',
        attrs: { type: 'button', 'data-action': 'cutscene-stop' },
        text: 'Stop'
    });
    const seek = el(doc, 'input', {
        className: 'cutscene-seek',
        attrs: {
            type: 'range',
            min: 0,
            max: 0,
            step: '0.01',
            value: '0',
            'data-role': 'cutscene-seek',
            'aria-label': 'Seek cutscene timeline'
        }
    });
    const time = el(doc, 'span', {
        className: 'cutscene-time',
        attrs: { 'data-role': 'cutscene-time' },
        text: '00:00 / 00:00'
    });
    const loop = el(doc, 'span', {
        className: 'cutscene-loop',
        attrs: { 'data-role': 'cutscene-loop' },
        text: 'LOOP'
    });
    const targets = el(doc, 'span', {
        className: 'cutscene-targets',
        attrs: { 'data-role': 'cutscene-targets', role: 'status', 'aria-live': 'polite' }
    });
    const note = el(doc, 'span', {
        className: 'cutscene-note',
        attrs: { 'data-role': 'cutscene-note', role: 'note' }
    });
    const hint = el(doc, 'span', {
        className: 'cutscene-hint',
        attrs: { 'data-role': 'cutscene-hint' }
    });
    const actions = el(doc, 'div', {
        className: 'cutscene-actions',
        attrs: { role: 'group', 'aria-label': 'Cutscene transport controls' },
        children: [play, pause, resume, stop]
    });
    const root = el(doc, 'section', {
        className: 'cutscene-transport',
        attrs: {
            'data-role': kind === 'selection' ? 'cutscene-transport' : 'cutscene-active',
            'data-transport': kind,
            'aria-label':
                kind === 'selection'
                    ? 'Cutscene transport for selected source'
                    : 'Active cutscene transport'
        },
        dataset: { transport: kind },
        // Children are appended only while the strip is visible; hidden strips
        // keep no action/seek nodes in the DOM, so browser automation can use
        // unscoped `[data-action="cutscene-*"]` / seek selectors without strict
        // duplicate matches from the other transport.
        children: []
    });
    root.hidden = true;
    return {
        kind,
        root,
        title,
        status,
        time,
        loop,
        targets,
        note,
        hint,
        actions,
        content: [title, status, actions, seek, time, loop, targets, note, hint],
        play,
        pause,
        resume,
        stop,
        seek,
        seeking: false,
        clipId: null,
        lastSeekValue: null,
        actionKey: ''
    };
}

// Render one transport from a snapshot/authored-JSON view. Every disabled state
// carries an explanatory title; a stale wasm package shows the rebuild message
// instead of silently ignoring clicks.
function renderCutsceneTransport(ui: CutsceneTransportUi, view: CutsceneTransportView): void {
    ui.root.hidden = !view.visible;
    if (!view.visible) {
        // Detach the whole strip content so hidden transports contribute no
        // duplicate role/action/seek selectors to the document.
        if (ui.root.hasChildNodes()) ui.root.replaceChildren();
        ui.actions.replaceChildren();
        ui.actionKey = '';
        return;
    }
    if (!ui.root.hasChildNodes()) ui.root.append(...ui.content);
    if (ui.clipId !== view.clipId) {
        // A different clip has a different timeline; allow seeking to the same
        // numeric second again on the new clip.
        ui.clipId = view.clipId;
        ui.lastSeekValue = null;
    }
    // Release the one-gesture dedupe as soon as the authoritative snapshot shows a
    // different instant (timeline advanced) or the clip is no longer active
    // (stopped/finished). Assigning seek.value below never dispatches input, so this
    // cannot create a seek feedback loop; the next user drag/change is a new seek.
    if (
        ui.lastSeekValue !== null &&
        (!view.active || Math.abs(view.time - ui.lastSeekValue) > CUTSCENE_SEEK_EPSILON)
    ) {
        ui.lastSeekValue = null;
    }
    ui.title.textContent = view.title;
    ui.title.title = view.title;
    ui.status.dataset.status = view.status;
    ui.status.textContent = view.status;
    ui.time.textContent = `${formatTimelineSeconds(view.time)} / ${formatTimelineSeconds(view.duration)}`;
    ui.loop.hidden = !view.loop;
    // Unresolved targets are a property of the active Rust timeline only; never
    // attach another clip's warning to the selected source transport.
    ui.targets.hidden = view.targets.length === 0;
    ui.targets.textContent =
        view.targets.length > 0 ? `Unresolved targets: ${view.targets.join(', ')}` : '';
    ui.note.hidden = view.transportReady;
    ui.note.textContent = view.transportReady ? '' : CUTSCENE_REBUILD_MESSAGE;
    // Visible control stays honest without hover: taking control pauses playback
    // in Rust, and release never auto-resumes.
    ui.hint.hidden = view.controlled;
    ui.hint.textContent = view.controlled ? '' : 'Taking control pauses playback';

    const canPlay =
        view.showPlay &&
        view.transportReady &&
        view.loaded &&
        view.clipId !== null &&
        !view.controlled;
    ui.play.hidden = !view.showPlay;
    ui.play.disabled = !canPlay;
    ui.play.setAttribute('aria-label', `Play cutscene ${view.title}`);
    ui.play.title = canPlay
        ? `Play cutscene ${view.title}`
        : !view.transportReady
          ? CUTSCENE_REBUILD_MESSAGE
          : !view.clipId
            ? 'Cutscene source has no id'
            : !view.loaded
              ? 'Load this asset to play its cutscene'
              : view.controlled
                ? 'Release control before playing a cutscene'
                : 'Cutscene cannot start';

    // Pause/Resume are status-driven; Resume intentionally remains visible while
    // paused under control so the locked state explains itself.
    ui.pause.hidden = !view.active || view.status !== 'playing';
    ui.pause.disabled = !view.transportReady;
    ui.pause.title = view.transportReady ? 'Pause cutscene' : CUTSCENE_REBUILD_MESSAGE;
    ui.resume.hidden = !view.active || view.status !== 'paused';
    ui.resume.disabled = !view.transportReady || view.controlled;
    ui.resume.title = !view.transportReady
        ? CUTSCENE_REBUILD_MESSAGE
        : view.controlled
          ? 'Release control before resuming playback'
          : 'Resume cutscene';
    ui.stop.hidden = !view.active || view.status === 'idle';
    ui.stop.disabled = !view.transportReady;
    ui.stop.title = view.transportReady
        ? 'Stop cutscene and restore the previous camera'
        : CUTSCENE_REBUILD_MESSAGE;

    const seekable = view.active && view.transportReady && view.duration > 0;
    ui.seek.max = String(view.duration);
    ui.seek.disabled = !seekable;
    ui.seek.title = !view.transportReady
        ? CUTSCENE_REBUILD_MESSAGE
        : !view.active
          ? 'Play a cutscene to seek'
          : 'Seek the active cutscene timeline';
    // Poll updates must never stomp an in-progress drag, and assigning value does
    // not dispatch input, so this cannot cause a seek feedback loop.
    if (!ui.seeking) {
        const next = view.active ? view.time : 0;
        const current = Number(ui.seek.value);
        if (!Number.isFinite(current) || Math.abs(current - next) > 0.001) {
            ui.seek.value = String(next);
        }
    }
    // Only currently applicable actions stay in the DOM. This keeps generic
    // browser selectors unambiguous when the selection strip (Play) and the
    // active foreign strip (Pause/Resume/Stop) are visible at the same time.
    const actionButtons = [ui.play, ui.pause, ui.resume, ui.stop].filter(
        (button) => !button.hidden
    );
    const actionKey = actionButtons.map((button) => button.dataset.action ?? '').join(',');
    if (actionKey !== ui.actionKey) {
        ui.actionKey = actionKey;
        ui.actions.replaceChildren(...actionButtons);
    }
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
    const catalog = createDashboardCatalog(
        options.sources,
        options.assetSources ?? {},
        options.assemblySources ?? {}
    );
    // Hidden library channel: raw definitions kept OUT of the catalog on purpose.
    // They are registered into the core library registry lazily before the first
    // assembly load, so no runtime state/summary/sidebar bookkeeping exists for
    // them. Visible content is unchanged by their presence.
    const libraryAssetSources = options.libraryAssetSources ?? {};
    const libraryAssemblySources = options.libraryAssemblySources ?? {};
    const schemaSource = options.schemaSource ?? null;
    const schemaPath = normalizeModelPath(options.schemaPath ?? 'models/schema.json');
    const loadEngine = options.loadEngine;

    const modelStates = new Map<string, ModelRuntimeState>();
    for (const model of catalog) {
        modelStates.set(model.id, { status: 'unloaded', error: null, summary: null, entityId: null });
    }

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
    // Persistent command failure (e.g. unload/model rejection) that snapshot
    // polling must NOT erase; a later successful command clears it. Transient
    // progress messages stay in `actionMessage`.
    let actionError: string | null = null;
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
    let lastAssemblyKey = '';
    // Library registration is an engine-lifetime capability (core keeps library
    // definitions across instance unload), so the dashboard registers every
    // catalog library source once per engine instance, lazily before the first
    // assembly load. Errors on unrelated rows are ignored; the assembly load
    // reports the specific missing reference.
    let librariesRegistered = false;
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
        text: 'Universal JSON + GLB fixtures · models/ + assets/catalog/'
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
    // Two independent timelines can be relevant at once: the selected film's
    // Play affordance and an active clip owned by another source. They share CSS
    // and action names but keep distinct roots for unambiguous selectors/tests.
    const selectionTransport = createCutsceneTransport(doc, 'selection');
    const activeTransport = createCutsceneTransport(doc, 'active');
    const cutsceneBar = el(doc, 'div', {
        className: 'cutscene-bar',
        attrs: { 'data-role': 'cutscene-bar' },
        children: [selectionTransport.root, activeTransport.root]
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
            cutsceneBar,
            el(doc, 'section', {
                className: 'selection-panel',
                attrs: { 'aria-label': 'Selected asset' },
                children: [
                    el(doc, 'div', {
                        className: 'selection-copy',
                        children: [el(doc, 'span', { className: 'eyebrow', text: 'Selected source' }), selectionTitle, selectionMeta]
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

    // ---- Assembly inspector panel ----------------------------------------
    // A persistent section (outside `sceneDetails`, which is rebuilt every poll)
    // so animation form focus/values are not lost by snapshot repaints. Rendered
    // only for `sourceKind === 'assembly'` rows. Data comes from the additive
    // snapshot `assembly` object; the authored manifest supplies the fallback
    // component table before the first poll.
    const assemblySummaryEl = el(doc, 'p', {
        className: 'assembly-summary',
        attrs: { 'data-role': 'assembly-summary' }
    });
    const assemblyTableBody = el(doc, 'tbody', {
        attrs: { 'data-role': 'assembly-components-body' }
    });
    const assemblyTable = el(doc, 'table', {
        className: 'assembly-table',
        attrs: { 'data-role': 'assembly-components' },
        children: [
            el(doc, 'thead', {
                children: [
                    el(doc, 'tr', {
                        children: [
                            'Component',
                            'Asset',
                            'Group',
                            'Status',
                            'Clip',
                            'Play',
                            'Speed',
                            'Time',
                            'Measured'
                        ].map((label) => el(doc, 'th', { text: label }))
                    })
                ]
            }),
            assemblyTableBody
        ]
    });
    const assemblyTargetSelect = el(doc, 'select', {
        className: 'assembly-control',
        attrs: { 'data-role': 'assembly-animation-target', 'aria-label': 'Animation target' }
    });
    const assemblyClipInput = el(doc, 'input', {
        className: 'assembly-control',
        attrs: {
            type: 'number',
            min: 0,
            step: 1,
            placeholder: 'clip',
            'data-role': 'assembly-animation-clip',
            'aria-label': 'Animation clip index'
        }
    });
    const assemblyPlayInput = el(doc, 'input', {
        attrs: { type: 'checkbox', checked: true, 'data-role': 'assembly-animation-play' }
    });
    const assemblyRepeatInput = el(doc, 'input', {
        attrs: { type: 'checkbox', checked: true, 'data-role': 'assembly-animation-repeat' }
    });
    const assemblySpeedInput = el(doc, 'input', {
        className: 'assembly-control',
        attrs: {
            type: 'number',
            min: 0,
            step: 0.1,
            placeholder: 'speed',
            'data-role': 'assembly-animation-speed',
            'aria-label': 'Animation speed'
        }
    });
    const assemblyTimeInput = el(doc, 'input', {
        className: 'assembly-control',
        attrs: {
            type: 'number',
            min: 0,
            step: 0.01,
            placeholder: 'time',
            'data-role': 'assembly-animation-time',
            'aria-label': 'Animation seek time in seconds'
        }
    });
    const assemblyApplyButton = el(doc, 'button', {
        className: 'assembly-apply',
        attrs: {
            type: 'button',
            'data-role': 'assembly-animation-apply',
            title: 'Send the desired playback state to the engine'
        },
        text: 'Apply animation'
    });
    const assemblyFormMessage = el(doc, 'span', {
        className: 'assembly-form-message',
        attrs: { 'data-role': 'assembly-animation-message' }
    });
    const assemblyControls = el(doc, 'div', {
        className: 'assembly-controls',
        attrs: { 'data-role': 'assembly-animation-controls' },
        children: [
            el(doc, 'label', {
                className: 'assembly-control-row',
                children: [el(doc, 'span', { text: 'Target' }), assemblyTargetSelect]
            }),
            el(doc, 'label', {
                className: 'assembly-control-row',
                children: [el(doc, 'span', { text: 'Clip' }), assemblyClipInput]
            }),
            el(doc, 'label', {
                className: 'assembly-control-row',
                children: [assemblyPlayInput, el(doc, 'span', { text: 'Play' })]
            }),
            el(doc, 'label', {
                className: 'assembly-control-row',
                children: [assemblyRepeatInput, el(doc, 'span', { text: 'Repeat' })]
            }),
            el(doc, 'label', {
                className: 'assembly-control-row',
                children: [el(doc, 'span', { text: 'Speed' }), assemblySpeedInput]
            }),
            el(doc, 'label', {
                className: 'assembly-control-row',
                children: [el(doc, 'span', { text: 'Time' }), assemblyTimeInput]
            }),
            assemblyApplyButton,
            assemblyFormMessage
        ]
    });
    const assemblyPanel = el(doc, 'section', {
        className: 'assembly-panel',
        attrs: { 'data-role': 'assembly-panel', 'aria-label': 'Assembly components' },
        children: [
            el(doc, 'h3', { text: 'Assembly' }),
            assemblySummaryEl,
            assemblyTable,
            assemblyControls
        ]
    });
    assemblyPanel.hidden = true;

    // Option value -> current desired state, so selecting a target seeds the form
    // with what the engine already wants instead of a blank command.
    const assemblyOptionStates = new Map<string, EngineAssemblyAnimation>();

    const scenePanel = el(doc, 'div', {
        className: 'inspector-panel scene-panel',
        attrs: {
            role: 'tabpanel',
            id: `cinematic-panel-scene-${instance}`,
            'aria-labelledby': `cinematic-tab-scene-${instance}`,
            hidden: true
        },
        children: [sceneBadges, sceneDetails, assemblyPanel]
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
        return (
            modelStates.get(modelId) ?? {
                status: 'unloaded',
                error: null,
                summary: null,
                entityId: null
            }
        );
    }

    // Engine reconciliation only applies to models this dashboard has actually
    // loaded. The Rust catalog is active-model-only, so an unloaded source must
    // never inherit live metrics/entities from another row or a previous summary.
    function currentEntityFor(model: CatalogModel): EngineEntity | null {
        const state = modelState(model.id);
        if (state.status !== 'loaded') return null;
        // Prefer the exact authored root id from the load summary; the existing
        // token matcher remains the alias fallback for snapshots that omit it.
        if (state.entityId) {
            const exact = snapshot.entities.find((entity) => entity.id === state.entityId);
            if (exact) return exact;
        }
        return matchEntityToModel(model, snapshot.entities);
    }

    function currentMetricsFor(model: CatalogModel): EngineModelMetrics | null {
        const state = modelState(model.id);
        if (state.status !== 'loaded') return null;
        if (state.entityId) {
            const exact = snapshot.models.find(
                (entry) => entry.id === state.entityId || entry.name === state.entityId
            );
            if (exact) return exact;
        }
        return matchMetricsToModel(model, snapshot.models);
    }

    // External readiness is snapshot-authoritative. Both entity and model rows
    // carry the same additive `asset` object; reading either keeps the UI correct
    // for engines that report only one catalog shape. Procedural rows return null.
    function reportedAssetFor(model: CatalogModel): EngineAsset | null {
        const entity = currentEntityFor(model);
        if (entity?.asset) return entity.asset;
        return currentMetricsFor(model)?.asset ?? null;
    }

    /**
     * Display state for an external row while it is registered in the engine.
     * - `null` for procedural rows and for unloaded/error external sources;
     * - the snapshot's reported asset when present;
     * - `pending` while a loaded external root has no additive asset row yet. That
     *   fallback keeps a just-registered GLB honest (no spinner, no claim of an
     *   empty scene) and is replaced by ready/failed on the next snapshot.
     */
    function assetStateFor(model: CatalogModel): EngineAsset | null {
        if (model.sourceKind !== 'asset') return null;
        if (modelState(model.id).status !== 'loaded') return null;
        const reported = reportedAssetFor(model);
        if (reported) return reported;
        return {
            uri: model.asset?.uri ?? '',
            scene: model.asset?.scene ?? 0,
            animation: model.asset?.animation ?? null,
            status: 'pending',
            error: null
        };
    }

    // Short stable labels used by the card badge and selection line. The status is
    // separate from the row's registered/unloaded state: a failed GLB is still a
    // registered catalog root until the user unloads it.
    function assetStatusLabel(status: AssetStatus): string {
        return `GLB ${status}`;
    }

    /**
     * Display state for an assembly row while it is registered in the engine.
     * Reads the additive snapshot `assembly` object from the entity (preferred) or
     * the model row; falls back to a pending shell while the first poll is in
     * flight so a just-registered instance never looks empty or ready.
     */
    function assemblyStateFor(model: CatalogModel): EngineAssembly | null {
        if (model.sourceKind !== 'assembly') return null;
        if (modelState(model.id).status !== 'loaded') return null;
        const entity = currentEntityFor(model);
        if (entity?.assembly) return entity.assembly;
        const metrics = currentMetricsFor(model);
        if (metrics?.assembly) return metrics.assembly;
        return {
            definitionId: model.sourceId ?? '',
            generation: 0,
            status: 'pending',
            componentCount: model.assembly?.components.length ?? 0,
            components: [],
            clips: [],
            measured: null
        };
    }

    // Assembly badge text includes per-leaf readiness so a multi-part robot can
    // show "2 / 5 ready" instead of only a coarse instance status.
    function assemblyStatusLabel(assembly: EngineAssembly): string {
        const ready = assembly.components.filter((component) => component.status === 'ready').length;
        const total = assembly.componentCount || assembly.components.length;
        return total > 0
            ? `Assembly ${assembly.status} · ${ready} / ${total}`
            : `Assembly ${assembly.status}`;
    }

    // Path shown in the inspector. Procedural rows are models-root-relative;
    // external manifests and assemblies are prefixed with their authoring root so
    // the two source trees stay visually distinct.
    function sourcePathLabel(model: CatalogModel): string {
        return model.sourceKind === 'model' ? model.relativePath : `assets/${model.relativePath}`;
    }

    // Register every catalog library source into the core library registry before
    // the first assembly load. Registration is synchronous, has no catalog row and
    // no I/O, and is idempotent for identical documents. A failure on an unrelated
    // row is ignored on purpose: the assembly load reports the precise missing
    // reference, while one malformed sibling must not block every assembly.
    //
    // Hidden `assets/library/**` definitions are registered AFTER visible rows so
    // current catalog behavior (and its registration order) is preserved; they
    // never create rows, states or loads. Asset definitions go before nested
    // assembly definitions to match the dependency direction.
    function registerCatalogLibraries(): void {
        if (!engine || librariesRegistered || !hasAssemblyLoader(engine)) return;
        librariesRegistered = true;
        for (const source of catalog) {
            if (source.parseError) continue;
            try {
                if (source.sourceKind === 'asset') {
                    engine.register_asset_library_json?.(source.raw);
                } else if (source.sourceKind === 'assembly') {
                    engine.register_assembly_library_json?.(source.raw);
                }
            } catch {
                // The targeted load_assembly_json call surfaces any missing ref.
            }
        }
        // Hidden library assets: component GLB manifests used only by assemblies.
        for (const raw of Object.values(libraryAssetSources)) {
            if (typeof raw !== 'string') continue;
            try {
                engine.register_asset_library_json?.(raw);
            } catch {
                // Same policy as visible rows: one malformed hidden definition must
                // not block the rest; the assembly load reports its missing ref.
            }
        }
        // Hidden nested assembly definitions: reusable sub-assemblies referenced by
        // user-facing assembly roots.
        for (const raw of Object.values(libraryAssemblySources)) {
            if (typeof raw !== 'string') continue;
            try {
                engine.register_assembly_library_json?.(raw);
            } catch {
                // Same per-entry policy as above.
            }
        }
    }

    // Assembly rows are registration-only library sources: register dependencies,
    // then load one instance from the authored document. A stale wasm package
    // keeps working for procedural/asset rows; this is a call-time capability
    // check that turns its missing methods into the documented rebuild message.
    function loadAssemblySource(model: CatalogModel): string {
        if (!engine) throw new Error(ASSEMBLY_LOADER_REBUILD_MESSAGE);
        if (!hasAssemblyLoader(engine)) throw new Error(ASSEMBLY_LOADER_REBUILD_MESSAGE);
        registerCatalogLibraries();
        return engine.load_assembly_json?.(model.raw) ?? '';
    }

    // Exact engine target for a live model: the stored runtime entity id first
    // (available immediately after a synchronous load, before the next snapshot),
    // then an entity matched from the current snapshot. An unloaded source returns
    // null so no UI action can call select/take_control with a folder path.
    function engineTargetFor(model: CatalogModel): string | null {
        const state = modelState(model.id);
        if (state.status !== 'loaded') return null;
        const entity = currentEntityFor(model);
        return entity?.id ?? state.entityId;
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
        // A registered external GLB whose adapter reported `failed` is a model-level
        // load failure even though core stays healthy; surface it in the runtime
        // header as degraded until the user unloads/retries it.
        const assetFailed =
            snapshot.entities.some((entity) => entity.asset?.status === 'failed') ||
            snapshot.models.some((model) => model.asset?.status === 'failed');
        const assemblyFailed =
            snapshot.entities.some((entity) => entity.assembly?.status === 'failed') ||
            snapshot.models.some((model) => model.assembly?.status === 'failed');
        if (snapshot.error || snapshotFailed || modelFailed || assetFailed || assemblyFailed) {
            runtime = 'degraded';
        }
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
        // Newest runtime problem wins over an older persisted command error.
        actionError = null;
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
        // External GLB rows report 0 measured metrics in this iteration. Say so in
        // the header caption while any such root is loaded instead of letting a
        // zero total imply an empty scene or a measured-empty GLB.
        const unmeasuredExternal = catalog.some(
            (model) => model.sourceKind === 'asset' && modelState(model.id).status === 'loaded'
        );
        // Assemblies report measured metrics only once every leaf source is
        // measured; if the adapter has not reported yet, the header says so instead
        // of implying a zero-geometry instance.
        const unmeasuredAssembly = catalog.some((model) => {
            if (model.sourceKind !== 'assembly' || modelState(model.id).status !== 'loaded') {
                return false;
            }
            const assembly = assemblyStateFor(model);
            return assembly !== null && !assembly.measured;
        });
        headerTriangles.textContent = engine
            ? formatCount(metrics.triangles)
            : metrics.triangles > 0
              ? `~${formatCount(metrics.triangles)}`
              : '—';
        headerMetricCaption.textContent = engine
            ? unmeasuredAssembly
                ? 'triangles · assembly metrics pending'
                : unmeasuredExternal
                  ? 'triangles · GLB metrics n/a'
                  : 'triangles'
            : 'triangles source est.';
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
            actionError ??
            actionMessage ??
            (live
                ? snapshot.error ?? snapshot.status ?? runtimeDetail
                : runtimeDetail);
        setText(stageMessage, detail);
        setText(stageMode, viewLabel(currentView));
        // Cutscene camera authority wins over DIRECT/OBSERVE while Rust reports
        // cameraActive; the transport/status still come from the same snapshot.
        setText(
            stageControl,
            snapshot.cutscene.cameraActive ? 'CUTSCENE' : controlled ? 'DIRECT' : 'OBSERVE'
        );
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
            // Clear titles left over from a previous selection so a disabled action
            // never claims "load this asset" while nothing is selected.
            selectButton.title = live ? 'Select a loaded asset first' : 'Requires the live wasm runtime';
            takeControlButton.title = live
                ? 'Select a loaded asset first'
                : 'Requires the live wasm runtime';
            releaseButton.title = live ? '' : 'Requires the live wasm runtime';
            renderViewControls();
            renderStage();
            return;
        }
        const state = modelState(model.id);
        const entity = currentEntityFor(model);
        const engineModel = currentMetricsFor(model);
        const target = engineTargetFor(model);
        const hasCachedSummary = state.status === 'loaded' && state.summary !== null;
        // Track whether the displayed numbers are authored source estimates. Live
        // snapshot/load-summary metrics must never be labelled with the estimate
        // suffix, but the selection line needs the same honesty as catalog cards
        // whenever it falls back to model.metrics (including unloaded sources).
        const sourceEstimate = !engineModel && !entity && !hasCachedSummary && model.metrics !== null;
        const metrics = engineModel
            ? {
                  vertices: engineModel.vertices,
                  triangles: engineModel.triangles,
                  parts: engineModel.parts
              }
            : entity
              ? { vertices: entity.vertices, triangles: entity.triangles, parts: entity.parts }
              : hasCachedSummary && state.summary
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
        // External readiness is a first-class selection detail: 0 metrics is
        // "not measured yet", not "empty scene". The status is emitted for every
        // registered external root (pending fallback included).
        const asset = assetStateFor(model);
        if (asset) metaParts.push(assetStatusLabel(asset.status));
        const assembly = assemblyStateFor(model);
        if (assembly) metaParts.push(assemblyStatusLabel(assembly));
        if (state.status === 'error') metaParts.push('load error');
        if (state.status === 'loading') metaParts.push('loading');
        // Unloaded inspection is local/informational only; say so instead of
        // pretending the source exists in the active Rust catalog.
        if (live && state.status === 'unloaded') metaParts.push('unloaded');
        selectionMeta.textContent = metaParts.join(' · ');
        // Engine actions need a live root. An unloaded source may still be
        // inspected (raw JSON, source metrics), but focus/select/take control stay
        // disabled and no folder path is ever sent to the engine. The authored
        // root flag `controllable:false` is surfaced by the snapshot; it disables
        // only possession (selection/inspection remain valid).
        const controllable = entity?.controllable !== false;
        selectButton.disabled = !live || target === null;
        takeControlButton.disabled = !live || target === null || !controllable;
        releaseButton.disabled = !live || (snapshot.controlledId === null && requestedControlId === null);
        selectButton.title = !live
            ? 'Requires the live wasm runtime'
            : target === null
              ? 'Load this asset before focusing/selecting it'
              : '';
        takeControlButton.title = !live
            ? 'Requires the live wasm runtime'
            : target === null
              ? 'Load this asset before taking control'
              : !controllable
                ? 'Inspect-only · this entity is authored controllable:false'
                : '';
        releaseButton.title = live ? '' : 'Requires the live wasm runtime';
        if (target && controllable) {
            // Taking control pauses an active cutscene in Rust; surface that before
            // the click instead of letting playback disappear unexplained.
            takeControlButton.title = live
                ? `Take control of engine entity ${target} · taking control pauses any cutscene`
                : takeControlButton.title;
        }
        renderViewControls();
        renderStage();
    }

    // Derive both transport views exclusively from the last snapshot/authored
    // catalog. There is no client-side cutscene clock or optimistic status.
    function renderCutscene(): void {
        const live = Boolean(engine);
        const active = snapshot.cutscene;
        const model = selectedModel();
        const cutscene = model?.cutscene ?? null;
        const selectedLoaded = model ? modelState(model.id).status === 'loaded' : false;
        const transportReady = live && engine !== null && hasCutsceneTransport(engine);
        // Pending take-control also counts as controlled for transport affordances;
        // the stage label still follows the snapshot's actual camera authority.
        const controlled = snapshot.controlledId !== null || requestedControlId !== null;
        const activeId = active.id;
        // A selection owns the transport for its own active clip (avoid duplicate
        // controls); any other active clip gets the independent strip. An idle id
        // with a stale value is not treated as playback.
        const selectionActive =
            activeId !== null &&
            active.status !== 'idle' &&
            cutscene !== null &&
            cutscene.id !== null &&
            cutscene.id === activeId;
        const selectionView: CutsceneTransportView = {
            // Live only: static preview has no cutscene commands. An inspected but
            // unloaded film still shows the transport with Play disabled.
            visible: live && cutscene !== null,
            title: cutscene?.label ?? 'Cutscene',
            status: selectionActive ? active.status : 'idle',
            time: selectionActive ? active.time : 0,
            duration: selectionActive ? active.duration : cutscene?.duration ?? 0,
            loop: cutscene?.loop ?? false,
            targets: selectionActive ? active.unresolvedTargets : [],
            active: selectionActive,
            controlled,
            loaded: selectedLoaded,
            clipId: cutscene?.id ?? null,
            transportReady,
            showPlay: true
        };
        renderCutsceneTransport(selectionTransport, selectionView);

        const activeModel = activeId
            ? catalog.find((entry) => entry.cutscene?.id === activeId) ?? null
            : null;
        const activeCutscene = activeModel?.cutscene ?? null;
        const activeVisible =
            live &&
            activeId !== null &&
            active.status !== 'idle' &&
            !(selectionView.visible && selectionActive);
        renderCutsceneTransport(activeTransport, {
            visible: activeVisible,
            title: activeCutscene?.label ?? activeId ?? 'Cutscene',
            status: active.status,
            time: active.time,
            duration: active.duration,
            loop: activeCutscene?.loop ?? false,
            targets: active.unresolvedTargets,
            active: true,
            controlled,
            loaded: true,
            clipId: activeId,
            transportReady,
            showPlay: false
        });
    }

    // Locate the catalog source that authored the active clip; used only for a
    // friendlier label/loop badge, never to infer timing.
    function activeCutsceneLabel(): string | null {
        const id = snapshot.cutscene.id;
        if (!id) return null;
        return catalog.find((entry) => entry.cutscene?.id === id)?.cutscene?.label ?? id;
    }

    function catalogMetricsText(model: CatalogModel): string | null {
        const state = modelState(model.id);
        // Live metrics/cached summaries are only valid while the dashboard believes
        // the model is loaded. After an unload the summary is cleared, so a removed
        // root can never leave stale numbers in the list.
        if (state.status === 'loaded') {
            const engineModel = currentMetricsFor(model);
            if (engineModel) {
                const text = metricsSummary(engineModel);
                if (text) return text;
            }
            const entity = currentEntityFor(model);
            if (entity) {
                const text = metricsSummary(entity);
                if (text) return text;
            }
            if (state.summary) {
                const text = metricsSummary(state.summary);
                if (text) return text;
            }
        }
        if (model.metrics) {
            // Source estimates are display-only: they are never fed to the engine
            // and are explicitly suffixed so loaded subset totals stay honest.
            const text = metricsSummary(model.metrics, ' source est.');
            if (text) return text;
        }
        return null;
    }

    function modelStateLabel(state: ModelRuntimeState): string {
        if (state.status === 'loading') return 'loading';
        if (state.status === 'loaded') return 'loaded';
        if (state.status === 'error') return 'error';
        return engine ? 'unloaded' : 'source';
    }

    function catalogRenderKey(): string {
        return JSON.stringify({
            query: searchInput.value,
            selectedId,
            schemaSelected,
            engine: Boolean(engine),
            states: catalog.map((model) => {
                const state = modelState(model.id);
                return [
                    model.id,
                    state.status,
                    state.error,
                    state.entityId,
                    state.summary?.vertices ?? null,
                    state.summary?.triangles ?? null,
                    state.summary?.parts ?? null,
                    // External/assembly readiness changes must repaint the row
                    // badge/error even when metrics/registration stay identical.
                    assetStateFor(model)?.status ?? null,
                    assetStateFor(model)?.error ?? null,
                    assemblyStateFor(model)?.status ?? null,
                    assemblyStateFor(model)?.components.length ?? null
                ];
            }),
            snapshot: {
                entities: snapshot.entities.map((entity) => [
                    entity.id,
                    entity.vertices,
                    entity.triangles,
                    entity.parts,
                    entity.asset?.status ?? null,
                    entity.asset?.error ?? null,
                    entity.assembly?.status ?? null,
                    entity.assembly?.components.length ?? null
                ]),
                models: snapshot.models.map((model) => [
                    model.id,
                    model.vertices,
                    model.triangles,
                    model.parts,
                    model.loaded,
                    model.asset?.status ?? null,
                    model.assembly?.status ?? null
                ])
            }
        });
    }

    function renderCatalog(): void {
        const key = catalogRenderKey();
        const loaded = loadedCount();
        // Available sources vs actually loaded roots: "4 sources · 1 / 4 loaded".
        // Source estimates remain visible per row, but the loaded numerator only
        // counts roots this dashboard has loaded (Rust snapshots are active-only).
        catalogCount.textContent = `${catalog.length} source${catalog.length === 1 ? '' : 's'} · ${loaded} / ${catalog.length} loaded`;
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
                const asset = assetStateFor(model);
                const assembly = assemblyStateFor(model);
                const isSelected = model.id === selectedId && !schemaSelected;
                const loaded = state.status === 'loaded';
                // A malformed source is an error even before the engine attempts
                // loading; keep that visible in the sidebar's static mode too.
                const effectiveState =
                    model.parseError && state.status === 'unloaded'
                        ? 'error'
                        : state.status === 'unloaded' && !engine
                          ? 'source'
                          : state.status;
                const stateLabel =
                    model.parseError && state.status === 'unloaded' ? 'error' : modelStateLabel(state);
                // Full list always shows a state chip: "unloaded" is a first-class
                // state now that startup deliberately loads only one source.
                const stateBadge = el(doc, 'span', {
                    className: 'model-state',
                    dataset: { state: effectiveState },
                    attrs: { 'aria-label': `Model state: ${stateLabel}` },
                    text: stateLabel
                });
                // The unload target must be the exact runtime root id from the
                // load summary; when absent, fall back to the snapshot match (still
                // an engine id, never the catalog folder path).
                const removalTarget = loaded
                    ? state.entityId ?? currentEntityFor(model)?.id ?? null
                    : null;
                // Lock the checkbox while a load is pending: prevents duplicate
                // load calls and stale toggle direction during synchronous wasm
                // generation. Unloaded rows stay clickable when the engine exists.
                const canToggle =
                    Boolean(engine) &&
                    !model.parseError &&
                    state.status !== 'loading' &&
                    (!loaded || removalTarget !== null);
                const toggleTitle = !engine
                    ? 'Requires the live wasm runtime'
                    : model.parseError
                      ? 'Invalid JSON cannot be loaded'
                      : state.status === 'loading'
                        ? 'Model load in progress'
                        : loaded && removalTarget === null
                          ? 'Engine did not report an entity id for this root'
                          : loaded
                            ? `Unload ${model.title}`
                            : `Load ${model.title}`;
                const toggleLabel = loaded ? `Unload ${model.title}` : `Load ${model.title}`;
                const checkbox = el(doc, 'input', {
                    className: 'catalog-checkbox',
                    attrs: {
                        type: 'checkbox',
                        'data-action': 'toggle-model',
                        'data-model-id': model.id,
                        'aria-label': toggleLabel,
                        'aria-checked': loaded ? 'true' : 'false',
                        disabled: !canToggle
                    }
                });
                // Native checkbox state mirrors the runtime state; aria-checked is
                // kept explicitly for stable UI selectors/tests.
                checkbox.checked = loaded;
                const loadControl = el(doc, 'label', {
                    className: 'catalog-toggle',
                    attrs: { title: toggleTitle },
                    children: [
                        checkbox,
                        el(doc, 'span', {
                            className: 'catalog-toggle-text',
                            text: loaded ? 'Loaded' : 'Load'
                        })
                    ]
                });
                // Inspection is a separate action from loading. It highlights the
                // row (warm) without implying the source is live in Rust; engine
                // selection is only sent for loaded targets.
                const inspectButton = el(doc, 'button', {
                    className: 'catalog-inspect',
                    attrs: {
                        type: 'button',
                        'data-action': 'inspect-model',
                        'data-model-id': model.id,
                        'aria-pressed': isSelected ? 'true' : 'false',
                        'aria-current': isSelected ? 'true' : 'false',
                        title: `Inspect ${model.title}`
                    },
                    text: 'Inspect'
                });
                // External readiness badge: pending/ready/failed comes only from the
                // additive snapshot row (or the just-registered pending fallback).
                // It never replaces the registered/unloaded model-state chip.
                const assetBadge = asset
                    ? el(doc, 'span', {
                          className: 'catalog-asset-status',
                          dataset: { status: asset.status, role: 'catalog-asset-status' },
                          attrs: {
                              'aria-label': `External GLB status: ${asset.status}`,
                              title:
                                  asset.status === 'failed'
                                      ? `GLB failed: ${asset.error ?? 'no error reported'}`
                                      : asset.status === 'pending'
                                        ? 'GLB registered · renderer is still loading (metrics not measured yet)'
                                        : 'GLB loaded by the renderer (measured metrics not reported yet)'
                          },
                          text: assetStatusLabel(asset.status)
                      })
                    : null;
                // Assembly readiness badge: same additive snapshot authority as the
                // asset badge, with per-leaf ready/total so a partially spawned
                // modular instance is visible instead of a coarse spinner.
                const assemblyBadge = assembly
                    ? el(doc, 'span', {
                          className: 'catalog-assembly-status',
                          dataset: { status: assembly.status, role: 'catalog-assembly-status' },
                          attrs: {
                              'aria-label': `Assembly status: ${assembly.status}`,
                              title:
                                  assembly.status === 'failed'
                                      ? 'Assembly failed · unload then load to retry'
                                      : assembly.status === 'pending'
                                        ? 'Assembly registered · renderer is still spawning leaves'
                                        : `Assembly leaves spawned · ${assemblyStatusLabel(assembly)}`
                          },
                          text: assemblyStatusLabel(assembly)
                      })
                    : null;
                // A failed external asset/assembly is terminal until unload +
                // reload. Offer exactly that retry path instead of silently
                // spinning; the row's checkbox remains the unload control.
                const retryButton =
                    asset?.status === 'failed' || assembly?.status === 'failed'
                        ? el(doc, 'button', {
                              className: 'catalog-retry',
                              attrs: {
                                  type: 'button',
                                  'data-action': 'retry-model',
                                  'data-model-id': model.id,
                                  title: `Retry ${model.title} · unload then load the asset again`,
                                  'aria-label': `Retry ${model.title}`
                              },
                              text: 'Retry'
                          })
                        : null;
                const item = el(doc, 'article', {
                    className: 'catalog-item',
                    attrs: {
                        'data-model-id': model.id,
                        'data-selected': isSelected ? 'true' : 'false',
                        title: model.parseError
                            ? `Invalid JSON: ${model.parseError}`
                            : model.description || model.title
                    },
                    dataset: {
                        status: effectiveState,
                        loaded: loaded ? 'true' : 'false',
                        assetStatus: asset?.status ?? '',
                        assemblyStatus: assembly?.status ?? ''
                    },
                    children: [
                        el(doc, 'div', {
                            className: 'catalog-item-head',
                            children: [
                                el(doc, 'span', { className: 'catalog-item-title', text: model.title }),
                                stateBadge
                            ]
                        }),
                        el(doc, 'div', {
                            className: 'catalog-item-meta',
                            children: [
                                model.cutscene
                                    ? el(doc, 'span', {
                                          className: 'catalog-film-badge',
                                          attrs: {
                                              'data-role': 'catalog-film-badge',
                                              title: `Cutscene · ${model.cutscene.label}${
                                                  model.cutscene.id ? ` (${model.cutscene.id})` : ''
                                              }`
                                          },
                                          text: 'FILM'
                                      })
                                    : null,
                                el(doc, 'span', { className: 'catalog-type', text: model.type }),
                                metrics ? el(doc, 'span', { className: 'catalog-metrics', text: metrics }) : null,
                                assetBadge,
                                assemblyBadge
                            ]
                        }),
                        model.description
                            ? el(doc, 'span', { className: 'catalog-description', text: model.description })
                            : null,
                        state.error
                            ? el(doc, 'span', { className: 'catalog-error', text: state.error })
                            : asset?.status === 'failed'
                              ? el(doc, 'span', {
                                    className: 'catalog-error',
                                    text: asset.error ?? 'External GLB failed to load'
                                })
                              : assembly?.status === 'failed'
                                ? el(doc, 'span', {
                                      className: 'catalog-error',
                                      text:
                                          assembly.components.find((component) => component.error)
                                              ?.error ?? 'Assembly failed to spawn'
                                  })
                              : model.parseError
                                ? el(doc, 'span', { className: 'catalog-error', text: model.parseError })
                                : null,
                        el(doc, 'div', {
                            className: 'catalog-item-actions',
                            children: retryButton
                                ? [loadControl, inspectButton, retryButton]
                                : [loadControl, inspectButton]
                        })
                    ]
                });
                // A failed GLB keeps its registered/loaded row but is highlighted as
                // an error so the catalog never reads as "ready with zero geometry".
                if (
                    state.status === 'error' ||
                    model.parseError ||
                    asset?.status === 'failed' ||
                    assembly?.status === 'failed'
                ) {
                    item.dataset.status = 'error';
                }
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
        return model ? { raw: model.raw, path: sourcePathLabel(model) } : null;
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
            badge(
                snapshot.cutscene.cameraActive
                    ? 'CUTSCENE'
                    : snapshot.controlledId
                      ? 'DIRECT'
                      : 'OBSERVE',
                snapshot.cutscene.cameraActive
                    ? 'cutscene'
                    : snapshot.controlledId
                      ? 'direct'
                      : 'observe'
            )
        ];
        // Film/loop badges come from authored JSON, independent of engine state;
        // the camera badge above is the only snapshot-derived cutscene claim.
        if (model?.cutscene) {
            badgeNodes.push(badge('FILM', 'film'));
            badgeNodes.push(badge(model.cutscene.loop ? 'LOOP' : 'ONE-SHOT', 'loop'));
        }
        sceneBadges.replaceChildren(...badgeNodes);

        const rows: HTMLElement[] = [];
        if (model) {
            rows.push(detailRow('Asset', model.title));
            rows.push(detailRow('Catalog ID', model.id));
            rows.push(detailRow('Source path', sourcePathLabel(model)));
            rows.push(detailRow('Type', model.type));
            rows.push(detailRow('Group', model.groupLabel));
            if (model.description) rows.push(detailRow('Description', model.description));
            if (model.parseError) rows.push(detailRow('Source error', model.parseError));
            // External manifest/provenance details come from the authored JSON, so
            // they stay available before/without a load. The live readiness row
            // below is snapshot-owned and is the only source of pending/ready/failed.
            if (model.sourceKind === 'asset') {
                const manifest = model.asset;
                rows.push(detailRow('Format', 'cinematic.asset/v1 · external GLB'));
                rows.push(detailRow('Asset source', manifest?.uri ?? '—'));
                rows.push(detailRow('Asset scene', String(manifest?.scene ?? 0)));
                if (manifest?.animation) {
                    rows.push(
                        detailRow(
                            'Animation',
                            `clip ${manifest.animation.clip} · ${
                                manifest.animation.autoplay ? 'autoplay' : 'manual'
                            } · ${manifest.animation.repeat ? 'loop' : 'one-shot'}`
                        )
                    );
                }
                if (manifest?.bounds) {
                    rows.push(
                        detailRow(
                            'Local bounds',
                            `min ${formatAssetVector(manifest.bounds.min)} · max ${formatAssetVector(
                                manifest.bounds.max
                            )}`
                        )
                    );
                }
                if (manifest?.transform) {
                    rows.push(
                        detailRow(
                            'Root placement',
                            `t ${formatAssetVector(manifest.transform.translation)} · r ${formatAssetVector(
                                manifest.transform.rotationDeg
                            )}° · s ${formatAssetVector(manifest.transform.scale)} · ${
                                manifest.transform.controllable === false ? 'inspect-only' : 'controllable'
                            }`
                        )
                    );
                }
                if (manifest?.provenance) {
                    if (manifest.provenance.license) {
                        rows.push(detailRow('License', manifest.provenance.license));
                    }
                    if (manifest.provenance.author) {
                        rows.push(detailRow('Author', manifest.provenance.author));
                    }
                    if (manifest.provenance.url) {
                        rows.push(detailRow('Source URL', manifest.provenance.url));
                    }
                    if (manifest.provenance.attribution) {
                        rows.push(detailRow('Attribution', manifest.provenance.attribution));
                    }
                }
                const asset = assetStateFor(model);
                rows.push(
                    detailRow(
                        'Asset status',
                        asset
                            ? [asset.status, asset.error].filter(Boolean).join(' · ')
                            : state?.status === 'loaded'
                              ? 'pending · awaiting renderer status'
                              : 'unloaded · manifest not registered in the engine catalog'
                    )
                );
            }
            if (model.sourceKind === 'assembly') {
                const manifest = model.assembly;
                const assembly = assemblyStateFor(model);
                rows.push(detailRow('Format', 'cinematic.assembly/v1 · modular assembly'));
                rows.push(detailRow('Definition ID', model.sourceId ?? '—'));
                rows.push(
                    detailRow(
                        'Authored components',
                        manifest
                            ? manifest.components
                                  .map((component) =>
                                      component.asset
                                          ? `${component.name} → ${component.asset}`
                                          : `${component.name} → ${component.assembly ?? '—'}`
                                  )
                                  .join(' · ') || '—'
                            : '—'
                    )
                );
                if (manifest && manifest.animationGroups.length > 0) {
                    rows.push(
                        detailRow(
                            'Animation groups',
                            manifest.animationGroups
                                .map((group) => `${group.name} (clip ${group.animation.clip ?? '—'})`)
                                .join(' · ')
                        )
                    );
                }
                if (manifest?.root) {
                    rows.push(
                        detailRow(
                            'Root placement',
                            `t ${formatAssetVector(manifest.root.translation)} · r ${formatAssetVector(
                                manifest.root.rotationDeg
                            )}° · s ${formatAssetVector(manifest.root.scale)}`
                        )
                    );
                }
                rows.push(
                    detailRow(
                        'Assembly status',
                        assembly
                            ? [assemblyStatusLabel(assembly), assembly.measured
                                  ? `${formatCount(assembly.measured.vertices)} verts · ${formatCount(
                                        assembly.measured.triangles
                                    )} tris`
                                  : 'metrics pending'
                              ].join(' · ')
                            : state?.status === 'loaded'
                              ? 'pending · awaiting renderer status'
                              : 'unloaded · definition not registered in the engine catalog'
                    )
                );
                if (assembly) {
                    rows.push(
                        detailRow(
                            'Assembly clips',
                            assembly.clips.length > 0 ? assembly.clips.join(', ') : '—'
                        )
                    );
                }
            }
            if (model.cutscene) {
                // Authored cutscene metadata: name/id/duration/loop are source data,
                // while live status/time remain snapshot-owned rows below.
                rows.push(detailRow('Cutscene', model.cutscene.name ?? model.cutscene.label));
                rows.push(detailRow('Cutscene ID', model.cutscene.id ?? '—'));
                rows.push(
                    detailRow(
                        'Cutscene duration',
                        `${formatTimelineSeconds(model.cutscene.duration)} · ${
                            model.cutscene.loop ? 'loop' : 'one-shot'
                        }`
                    )
                );
                rows.push(
                    detailRow(
                        'Cutscene keys',
                        `${formatCount(model.cutscene.cameraKeys)} camera · ${formatCount(
                            model.cutscene.tracks
                        )} tracks`
                    )
                );
            }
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
            if (state?.summary && state.status === 'loaded') {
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
                if (entity.asset) {
                    rows.push(
                        detailRow(
                            'Entity asset status',
                            [entity.asset.status, entity.asset.error].filter(Boolean).join(' · ')
                        )
                    );
                }
                if (entity.assembly) {
                    rows.push(detailRow('Entity assembly', assemblyStatusLabel(entity.assembly)));
                }
            } else if (engine) {
                rows.push(
                    detailRow(
                        'Engine entity',
                        state?.status === 'loaded'
                            ? 'not present in current snapshot'
                            : 'unloaded · not in the active engine catalog'
                    )
                );
            }
        } else {
            rows.push(detailRow('Asset', schemaSelected ? 'Schema v1' : 'No asset selected'));
        }
        // Surface the latest failed/successful UI command inside the inspector too;
        // a failed unload must not only live in the transient stage overlay. Errors
        // persist across polling until a later command succeeds.
        if (actionError) rows.push(detailRow('Last action', actionError));
        else if (actionMessage) rows.push(detailRow('Last action', actionMessage));
        rows.push(detailRow('Snapshot status', snapshot.ready ? 'ready' : 'not ready'));
        rows.push(detailRow('Engine message', snapshot.status || runtimeDetail || '—'));
        rows.push(detailRow('Engine selected', snapshot.selectedId ?? '—'));
        rows.push(detailRow('Engine controlled', snapshot.controlledId ?? requestedControlId ?? '—'));
        rows.push(detailRow('Snapshot camera', viewLabel(snapshot.cameraView)));
        rows.push(detailRow('Controlled position', formatVector(snapshot.position)));
        // Live transport state is snapshot-authoritative; the label is enriched by
        // the matching authored source when one is in the catalog.
        const activeLabel = activeCutsceneLabel();
        rows.push(
            detailRow(
                'Snapshot cutscene',
                [
                    activeLabel ?? 'no active clip',
                    snapshot.cutscene.status,
                    `${formatTimelineSeconds(snapshot.cutscene.time)} / ${formatTimelineSeconds(
                        snapshot.cutscene.duration
                    )}`
                ].join(' · ')
            )
        );
        // Unresolved target references are a Rust warning only: the dashboard
        // never auto-loads the missing entity files.
        if (snapshot.cutscene.unresolvedTargets.length > 0) {
            rows.push(
                detailRow('Unresolved targets', snapshot.cutscene.unresolvedTargets.join(', '))
            );
        }
        if (snapshot.state) rows.push(detailRow('Control state', snapshot.state));
        rows.push(detailRow('Entities', formatCount(snapshot.entities.length)));
        rows.push(detailRow('Model metrics', formatCount(snapshot.models.length)));
        if (snapshot.error) rows.push(detailRow('Snapshot error', snapshot.error));
        sceneDetails.replaceChildren(...rows);
    }

    // ---- Assembly inspector -------------------------------------------------
    function assemblyRowView(
        key: string,
        asset: string,
        group: string | null,
        status: string,
        error: string | null,
        warning: string | null,
        animation: {
            clip: number | null;
            play: boolean;
            repeat: boolean;
            speed: number;
            time: number | null;
        } | null,
        measured: { vertices: number; triangles: number; images: number } | null
    ): HTMLElement {
        const cell = (text: string, role: string) =>
            el(doc, 'td', { attrs: { 'data-role': role }, text });
        const measuredText = measured
            ? `${formatCount(measured.vertices)} v · ${formatCount(measured.triangles)} t · ${formatCount(measured.images)} img`
            : '—';
        return el(doc, 'tr', {
            attrs: {
                'data-role': 'assembly-component-row',
                'data-component-key': key,
                'data-status': status,
                'data-warning': warning ?? ''
            },
            children: [
                cell(key, 'assembly-component-key'),
                cell(asset, 'assembly-component-asset'),
                cell(group ?? '—', 'assembly-component-group'),
                // Failures win over warnings: a failed leaf is terminal, a warning is
                // a non-terminal "your command could not be applied" notice.
                cell(
                    error ? `${status} · ${error}` : warning ? `${status} · ${warning}` : status,
                    'assembly-component-status'
                ),
                cell(animation?.clip !== null && animation?.clip !== undefined ? String(animation.clip) : '—', 'assembly-component-clip'),
                cell(animation ? (animation.play ? 'playing' : 'paused') : '—', 'assembly-component-play'),
                cell(animation ? String(animation.speed) : '—', 'assembly-component-speed'),
                cell(animation?.time !== null && animation?.time !== undefined ? String(animation.time) : '—', 'assembly-component-time'),
                cell(measuredText, 'assembly-component-measured')
            ]
        });
    }

    function renderAssemblyPanel(): void {
        const model = selectedModel();
        if (!model || model.sourceKind !== 'assembly') {
            assemblyPanel.hidden = true;
            lastAssemblyKey = '';
            return;
        }
        const state = modelState(model.id);
        const assembly = assemblyStateFor(model);
        const target = engineTargetFor(model);
        const transportReady = engine !== null && hasAssemblyLoader(engine);
        const sourceComponents = model.assembly?.components ?? [];
        const liveComponents = assembly?.components ?? [];
        const key = JSON.stringify({
            model: model.id,
            state: state.status,
            target,
            transportReady,
            assembly,
            source: sourceComponents.map((component) => [
                component.name,
                component.asset,
                component.assembly,
                component.animationGroup
            ])
        });
        assemblyPanel.hidden = false;
        if (key === lastAssemblyKey) return;
        lastAssemblyKey = key;

        const readyCount = liveComponents.filter((component) => component.status === 'ready').length;
        assemblySummaryEl.textContent = [
            assembly
                ? `${assembly.status} · ${readyCount} / ${assembly.componentCount} leaves ready`
                : state.status === 'loaded'
                  ? 'pending · awaiting renderer status'
                  : 'unloaded · definition not registered in the engine',
            `definition ${assembly?.definitionId || model.sourceId || '—'}`,
            assembly?.measured
                ? `${formatCount(assembly.measured.vertices)} verts · ${formatCount(
                      assembly.measured.triangles
                  )} tris measured`
                : 'assembly metrics pending'
        ].join(' · ');

        // Live rows are the resolved leaves (what actually spawned). Before a load
        // the authored component table is shown with pending status so the inspector
        // never claims a leaf exists in the engine.
        const rows: HTMLElement[] = liveComponents.length
            ? liveComponents.map((component) =>
                  assemblyRowView(
                      component.key,
                      component.assetId,
                      component.group,
                      component.status,
                      component.error,
                      component.warning,
                      component.animation,
                      component.measured ?? null
                  )
              )
            : sourceComponents.map((component) =>
                  assemblyRowView(
                      component.name,
                      component.asset ?? component.assembly ?? '—',
                      component.animationGroup,
                      'unregistered',
                      null,
                      null,
                      component.animation,
                      null
                  )
              );
        assemblyTableBody.replaceChildren(
            ...(rows.length
                ? rows
                : [
                      el(doc, 'tr', {
                          children: [
                              el(doc, 'td', {
                                  attrs: { colspan: 9 },
                                  text: 'No authored components'
                              })
                          ]
                      })
                  ])
        );

        // Animation targets: one option per shared group and one per ungrouped
        // resolved component. Selecting a target seeds the form with its current
        // desired state so a partial update starts from what the engine wants.
        assemblyOptionStates.clear();
        const options: HTMLElement[] = [];
        const addOption = (
            value: string,
            label: string,
            animation: {
                clip: number | null;
                play: boolean;
                repeat: boolean;
                speed: number;
                time: number | null;
            } | null
        ) => {
            options.push(el(doc, 'option', { attrs: { value }, text: label }));
            if (animation) {
                assemblyOptionStates.set(value, { generation: 0, ...animation });
            }
        };
        if (liveComponents.length) {
            const groups = new Map<string, EngineAssemblyComponent>();
            for (const component of liveComponents) {
                if (component.group) {
                    if (!groups.has(component.group)) groups.set(component.group, component);
                } else {
                    addOption(`component:${component.key}`, `component ${component.key}`, component.animation);
                }
            }
            for (const [group, component] of groups) {
                addOption(`group:${group}`, `group ${group}`, component.animation);
            }
        } else {
            const groups = new Set<string>();
            for (const component of sourceComponents) {
                if (component.animationGroup) groups.add(component.animationGroup);
                else addOption(`component:${component.name}`, `component ${component.name}`, component.animation);
            }
            for (const group of groups) {
                const declared = model.assembly?.animationGroups.find((entry) => entry.name === group);
                addOption(`group:${group}`, `group ${group}`, declared?.animation ?? null);
            }
        }
        if (options.length === 0) {
            options.push(el(doc, 'option', { attrs: { value: '' }, text: 'no animation targets' }));
        }
        assemblyTargetSelect.replaceChildren(...options);

        const disabled = !engine || state.status !== 'loaded' || target === null || !transportReady;
        assemblyTargetSelect.disabled = disabled;
        assemblyClipInput.disabled = disabled;
        assemblyPlayInput.disabled = disabled;
        assemblyRepeatInput.disabled = disabled;
        assemblySpeedInput.disabled = disabled;
        assemblyTimeInput.disabled = disabled;
        assemblyApplyButton.disabled = disabled;
        const seed = assemblyOptionStates.get(assemblyTargetSelect.value);
        if (seed) {
            assemblyClipInput.value = seed.clip === null ? '' : String(seed.clip);
            assemblyPlayInput.checked = seed.play;
            assemblyRepeatInput.checked = seed.repeat;
            assemblySpeedInput.value = String(seed.speed);
            assemblyTimeInput.value = seed.time === null ? '' : String(seed.time);
        }
        assemblyApplyButton.title = !engine
            ? 'Requires the live wasm runtime'
            : !transportReady
              ? ASSEMBLY_LOADER_REBUILD_MESSAGE
              : state.status !== 'loaded' || target === null
                ? 'Load this assembly before sending animation commands'
                : 'Send the desired playback state to the engine';
        assemblyFormMessage.textContent = !engine
            ? 'No live engine'
            : !transportReady
              ? ASSEMBLY_LOADER_REBUILD_MESSAGE
              : '';
    }

    assemblyTargetSelect.addEventListener(
        'change',
        () => {
            const state = assemblyOptionStates.get(assemblyTargetSelect.value);
            if (!state) return;
            assemblyClipInput.value = state.clip === null ? '' : String(state.clip);
            assemblyPlayInput.checked = state.play;
            assemblyRepeatInput.checked = state.repeat;
            assemblySpeedInput.value = String(state.speed);
            assemblyTimeInput.value = state.time === null ? '' : String(state.time);
        },
        { signal: abort.signal }
    );

    assemblyApplyButton.addEventListener(
        'click',
        () => {
            const model = selectedModel();
            if (!engine || !model || model.sourceKind !== 'assembly') return;
            if (!hasAssemblyLoader(engine)) {
                assemblyFormMessage.textContent = ASSEMBLY_LOADER_REBUILD_MESSAGE;
                return;
            }
            const target = engineTargetFor(model);
            if (!target) {
                assemblyFormMessage.textContent = 'Load this assembly first';
                return;
            }
            const [kind, ...rest] = assemblyTargetSelect.value.split(':');
            const name = rest.join(':');
            if (!name) {
                assemblyFormMessage.textContent = 'No animation target selected';
                return;
            }
            // Exactly one of group/component: grouped leaves share their group's
            // state, so the command addresses the group, not the leaf.
            const command: Record<string, unknown> = {
                action: 'set_animation',
                target,
                play: assemblyPlayInput.checked,
                repeat: assemblyRepeatInput.checked
            };
            if (kind === 'group') command.group = name;
            else command.component = name;
            const clip = assemblyClipInput.value.trim();
            const speed = assemblySpeedInput.value.trim();
            const time = assemblyTimeInput.value.trim();
            if (clip !== '') command.clip = Number(clip);
            if (speed !== '') command.speed = Number(speed);
            if (time !== '') command.time = Number(time);
            try {
                engine.animation_command_json?.(JSON.stringify(command));
                pollSnapshot();
                renderAll();
                assemblyFormMessage.textContent = 'Animation command applied';
            } catch (cause) {
                const message = `Animation command failed: ${errorMessage(cause)}`;
                actionMessage = message;
                actionError = message;
                assemblyFormMessage.textContent = message;
                renderAll();
            }
        },
        { signal: abort.signal }
    );

    function renderInspector(): void {
        renderJsonPanel();
        renderScene();
        renderAssemblyPanel();
    }

    function renderAll(): void {
        renderRuntime();
        renderCatalog();
        renderSelection();
        renderCutscene();
        renderAssemblyPanel();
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
        // Polling clears transient progress; persistent command errors survive until
        // a later successful action so the inspector can still explain the failure.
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

    // External loads require the new wasm method. A stale package keeps working
    // for procedural rows; this call-time check turns its missing method into the
    // documented rebuild message instead of a raw TypeError.
    function loadAssetSource(model: CatalogModel): string {
        if (!engine) throw new Error(ASSET_LOADER_REBUILD_MESSAGE);
        if (!hasAssetLoader(engine)) throw new Error(ASSET_LOADER_REBUILD_MESSAGE);
        return engine.load_asset_json(model.raw);
    }

    // Load one catalog source through the engine. Startup uses this too; sidebar
    // toggles call it for any other source. The checkbox is locked while loading
    // so a double click cannot request the same root twice.
    function loadModelSource(model: CatalogModel): void {
        if (disposed || !engine) return;
        const state = modelState(model.id);
        // Already loaded/loading is a no-op: no duplicate generation or duplicate
        // Rust catalog entry. Only an explicit unload clears the loaded flag.
        if (state.status === 'loading' || state.status === 'loaded') return;
        if (model.parseError) {
            modelStates.set(model.id, {
                status: 'error',
                error: model.parseError,
                summary: null,
                entityId: null
            });
            renderAll();
            return;
        }
        modelStates.set(model.id, { status: 'loading', error: null, summary: null, entityId: null });
        // Show the lock/pending state before the synchronous wasm call; hosts with
        // a slower (async) binding still get a coherent in-flight card.
        renderAll();
        try {
            // Synchronous by contract. Procedural rows feed `load_model_json`;
            // external manifests feed `load_asset_json`, whose return value is the
            // runtime id (current wasm: an entity-summary JSON carrying that id).
            // The id is the exact authored root id used for later
            // select/take_control/unload.
            const rawSummary =
                model.sourceKind === 'assembly'
                    ? loadAssemblySource(model)
                    : model.sourceKind === 'asset'
                      ? loadAssetSource(model)
                      : engine.load_model_json(model.raw);
            const summary =
                model.sourceKind === 'model'
                    ? parseLoadSummary(rawSummary)
                    // Asset and assembly loads both return the runtime id (the
                    // current wasm facade returns an entity summary carrying it).
                    : parseAssetLoadSummary(rawSummary);
            if (summary.ok) {
                modelStates.set(model.id, {
                    status: 'loaded',
                    error: null,
                    summary,
                    // Contract guarantees `.id`; if a build omits it we keep the
                    // loaded state but the unload control stays disabled (never guess
                    // a folder path or reload into a duplicate root).
                    entityId: summary.id
                });
                // A successful load supersedes an older command failure or success
                // message; the inspector must not keep showing the stale text.
                actionMessage = null;
                actionError = null;
            } else {
                modelStates.set(model.id, {
                    status: 'error',
                    error: summary.message || 'Engine rejected the model',
                    summary: null,
                    entityId: null
                });
            }
        } catch (cause) {
            // A failed source stays visible and unloaded/error; another source can
            // still be tried. Never roll the whole dashboard into a fatal state.
            modelStates.set(model.id, {
                status: 'error',
                error: errorMessage(cause),
                summary: null,
                entityId: null
            });
        }
        // Reconcile active entity/metric counts immediately (the first Bevy tick is
        // asynchronous); pollSnapshot renders the full dashboard.
        pollSnapshot();
        renderAll();
    }

    // Remove one loaded source from the live scene by its exact runtime entity id.
    // Never filters the catalog: the row stays visible as an unloaded source.
    function unloadModelSource(model: CatalogModel): void {
        if (disposed || !engine) return;
        const state = modelState(model.id);
        if (state.status !== 'loaded') return;
        // Exact store id first; the snapshot match remains an engine id fallback,
        // never the folder-relative catalog id.
        const target = state.entityId ?? currentEntityFor(model)?.id ?? null;
        if (!target) {
            actionMessage = `Unload failed: the engine did not report an entity id for ${model.title}`;
            actionError = actionMessage;
            renderAll();
            return;
        }
        const releasingControl =
            snapshot.controlledId === target || requestedControlId === target;
        // Stop held movement before the removal request; even a failed unload must
        // not leave the analog feed driving the entity from a stale keydown.
        if (releasingControl) inputFeed.reset();
        try {
            engine.unload_model(target);
        } catch (cause) {
            // Rust is authoritative: a failed removal means the root is still live,
            // so keep the card loaded/checked and surface the error in stage+inspector.
            actionMessage = `Unload failed: ${errorMessage(cause)}`;
            actionError = actionMessage;
            renderAll();
            return;
        }
        // Synchronous removal succeeded: clear the local summary/id so the next load
        // starts from scratch and stale metrics can never leak into the sidebar.
        modelStates.set(model.id, {
            status: 'unloaded',
            error: null,
            summary: null,
            entityId: null
        });
        if (releasingControl) {
            requestedControlId = null;
            wasControlled = false;
        }
        // Local scrub of the removed root only; the next snapshot remains the
        // authority for selection/control/camera. This keeps a failed poll from
        // painting a removed root as DIRECT/SELECTED in the meantime.
        if (snapshot.controlledId === target || snapshot.selectedId === target) {
            snapshot = {
                ...snapshot,
                selectedId: snapshot.selectedId === target ? null : snapshot.selectedId,
                controlledId: snapshot.controlledId === target ? null : snapshot.controlledId
            };
        }
        // Drop inspector selection when its root was removed. Choosing "none" is the
        // honest state (the smoke requires OBSERVE/no selected); any remaining loaded
        // source is still one Inspect click away. Source-only inspection would work,
        // but deliberately deselecting avoids a selected card whose actions are all
        // disabled by a stale entity id.
        if (selectedId === model.id) {
            selectedId = null;
            schemaSelected = false;
            schemaButton.setAttribute('aria-pressed', 'false');
        }
        actionMessage = `${model.title} unloaded`;
        actionError = null;
        // Follow the authoritative core snapshot immediately instead of inventing a
        // post-unload camera/control state in the UI.
        pollSnapshot();
        renderAll();
    }

    // Retry a terminal external-asset failure through the documented core path:
    // unload the registered root, then register the same manifest again. If the
    // unload fails the root is still live, so no duplicate load is attempted.
    function retryModel(model: CatalogModel): void {
        const state = modelState(model.id);
        if (state.status !== 'loaded') return;
        unloadModelSource(model);
        if (modelState(model.id).status === 'unloaded') loadModelSource(model);
    }

    // One entry point for the sidebar checkbox: direction is derived from the
    // requested checked state, but an in-flight load wins (no stale toggle races).
    function setModelLoaded(model: CatalogModel, shouldLoad: boolean): void {
        if (modelState(model.id).status === 'loading') return;
        if (shouldLoad) loadModelSource(model);
        else unloadModelSource(model);
    }

    // Startup loads exactly the deterministic default: the preferred Scarlet
    // Knight assembly when it is present and parseable, otherwise the first
    // parseable sorted source. All other sources remain unloaded until toggled;
    // nothing is loaded then hidden, and an empty/failed default never blocks the
    // rest of the UI.
    function loadInitialModels(): void {
        for (const model of selectInitialModels(catalog)) loadModelSource(model);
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
            runtimeDetail = 'Engine linked · loading default model';
            renderRuntime();
            // Initial snapshot before loading: gives Rust a chance to report ready
            // status and any startup/WebGL error. Snapshot poll is manual here.
            pollSnapshot();
            loadInitialModels();
            startPolling();
            // One final poll so active counts appear immediately after the default
            // load; remaining sources stay unloaded until their toggles are used.
            pollSnapshot();
            runtimeDetail = `Engine linked · ${loadedCount()} / ${catalog.length} sources loaded`;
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
            const target = engineTargetFor(model);
            // Unloaded sources are inspectable locally, but no engine select is sent
            // for them (no folder-path guesses, no throw, no pretend-loaded state).
            if (target) {
                try {
                    engine.select(target);
                    actionMessage = null;
                    actionError = null;
                    // Reflect the authoritative engine selection immediately (the
                    // polling timer may be disabled in tests/hosts).
                    pollSnapshot();
                } catch (cause) {
                    actionMessage = `Selection failed: ${errorMessage(cause)}`;
                    actionError = actionMessage;
                    inputFeed.reset();
                }
            }
        }
        renderAll();
    }

    function takeControl(): void {
        const model = selectedModel();
        if (!engine || !model) return;
        const target = engineTargetFor(model);
        if (!target) return;
        try {
            engine.take_control(target);
            requestedControlId = target;
            actionMessage = `Control requested for ${model.title}`;
            actionError = null;
            // Immediate poll resolves the requested/actual state without waiting a
            // full interval. Do not assume success before the snapshot says so.
            pollSnapshot();
        } catch (cause) {
            requestedControlId = null;
            inputFeed.reset();
            actionMessage = `Take control failed: ${errorMessage(cause)}`;
            actionError = actionMessage;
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
            actionError = null;
            pollSnapshot();
        } catch (cause) {
            inputFeed.reset();
            actionMessage = `Release failed: ${errorMessage(cause)}`;
            actionError = actionMessage;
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
                actionError = null;
            } catch (cause) {
                // The last snapshot is the authoritative pre-request camera; roll
                // back to it rather than inventing a previous mode.
                currentView = snapshot.cameraView;
                actionMessage = `View change failed: ${errorMessage(cause)}`;
                actionError = actionMessage;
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
                actionError = null;
            } catch (cause) {
                currentView = snapshot.cameraView;
                actionMessage = `Reset failed: ${errorMessage(cause)}`;
                actionError = actionMessage;
            }
        } else {
            currentView = 'orbit';
        }
        renderViewControls();
        renderStage();
        renderScene();
    }

    // ---- Cutscene transport actions --------------------------------------
    // All commands are synchronous by contract and followed by an immediate
    // snapshot poll; the UI never sets time/status/camera locally.
    function reportCutsceneUnavailable(): void {
        actionMessage = CUTSCENE_REBUILD_MESSAGE;
        actionError = CUTSCENE_REBUILD_MESSAGE;
        renderAll();
    }

    function playSelectedCutscene(): void {
        const model = selectedModel();
        const cutscene = model?.cutscene ?? null;
        if (!engine || !model || !cutscene) return;
        if (typeof engine.play_cutscene !== 'function') {
            reportCutsceneUnavailable();
            return;
        }
        // Disabled UI guards: unloaded sources and controlled entities cannot
        // start playback. No folder path is ever used as a cutscene id.
        if (modelState(model.id).status !== 'loaded' || !cutscene.id) return;
        if (snapshot.controlledId !== null) return;
        try {
            engine.play_cutscene(cutscene.id);
            actionMessage = `Playing cutscene ${cutscene.label}`;
            actionError = null;
            pollSnapshot();
        } catch (cause) {
            actionMessage = `Play cutscene failed: ${errorMessage(cause)}`;
            actionError = actionMessage;
        }
        renderAll();
    }

    function pauseCutscene(): void {
        if (!engine || !snapshot.cutscene.id) return;
        if (typeof engine.pause_cutscene !== 'function') {
            reportCutsceneUnavailable();
            return;
        }
        try {
            engine.pause_cutscene();
            actionMessage = 'Cutscene paused';
            actionError = null;
            pollSnapshot();
        } catch (cause) {
            actionMessage = `Pause cutscene failed: ${errorMessage(cause)}`;
            actionError = actionMessage;
        }
        renderAll();
    }

    function resumeCutscene(): void {
        if (!engine || !snapshot.cutscene.id) return;
        if (typeof engine.resume_cutscene !== 'function') {
            reportCutsceneUnavailable();
            return;
        }
        // Rust rejects controlled resume; the button is disabled, and this guard
        // prevents a programmatic click from surfacing a confusing throw.
        if (snapshot.controlledId !== null) return;
        try {
            engine.resume_cutscene();
            actionMessage = 'Cutscene resumed';
            actionError = null;
            pollSnapshot();
        } catch (cause) {
            actionMessage = `Resume cutscene failed: ${errorMessage(cause)}`;
            actionError = actionMessage;
        }
        renderAll();
    }

    function stopCutscene(): void {
        if (!engine || !snapshot.cutscene.id) return;
        if (typeof engine.stop_cutscene !== 'function') {
            reportCutsceneUnavailable();
            return;
        }
        try {
            // Rust stops playback; with no controlled entity it restores the
            // pre-cutscene camera, while a controlled entity keeps its possession
            // camera. The UI follows the snapshot instead of inventing a view.
            engine.stop_cutscene();
            actionMessage = 'Cutscene stopped';
            actionError = null;
            pollSnapshot();
        } catch (cause) {
            actionMessage = `Stop cutscene failed: ${errorMessage(cause)}`;
            actionError = actionMessage;
        }
        renderAll();
    }

    function seekCutscene(transport: CutsceneTransportUi): void {
        if (!engine || !snapshot.cutscene.id) return;
        if (typeof engine.seek_cutscene !== 'function') {
            reportCutsceneUnavailable();
            return;
        }
        const duration = snapshot.cutscene.duration;
        if (duration <= 0) return;
        const raw = transport.seek.valueAsNumber;
        if (!Number.isFinite(raw)) return;
        // Bound to the actual snapshot timeline; never use a locally invented
        // duration or send NaN/Infinity (Rust rejects those).
        const seconds = Math.min(Math.max(raw, 0), duration);
        // Native range controls fire input continuously and change on release;
        // both route here, so dedupe the identical final value of one gesture.
        // Only a successful call records the value: a thrown seek must not poison a
        // deliberate retry, and the next snapshot clears this latch when playback
        // moves the timeline (see renderCutsceneTransport).
        if (seconds === transport.lastSeekValue) return;
        try {
            engine.seek_cutscene(seconds);
            transport.lastSeekValue = seconds;
            actionError = null;
            actionMessage = null;
            pollSnapshot();
        } catch (cause) {
            actionMessage = `Seek failed: ${errorMessage(cause)}`;
            actionError = actionMessage;
        }
        renderAll();
    }

    async function copySource(): Promise<void> {
        const source = sourceContext();
        if (!source || typeof navigator === 'undefined' || !navigator.clipboard) return;
        try {
            await navigator.clipboard.writeText(source.raw);
            actionMessage = 'Source copied to clipboard';
            actionError = null;
        } catch (cause) {
            actionMessage = `Copy failed: ${errorMessage(cause)}`;
            actionError = actionMessage;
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
            const action = target.closest<HTMLElement>('[data-action][data-model-id]');
            if (!action?.dataset.modelId) return;
            const modelId = action.dataset.modelId;
            if (action.dataset.action === 'toggle-model') {
                // Loading is not selection: stop the event so a checkbox click can
                // never bubble into the inspect/engine-select path or other UI.
                event.stopPropagation();
                const model = findCatalogModel(catalog, modelId);
                if (!model) return;
                // The native checkbox already flipped; reconcile from runtime state
                // so a stale/in-flight click cannot load the wrong direction twice.
                const shouldLoad = modelState(model.id).status !== 'loaded';
                // Force a catalog rebuild even when the runtime state does not
                // change (failed unload/load): the native checkbox must snap back
                // to the authoritative loaded flag instead of lying.
                lastCatalogKey = '';
                setModelLoaded(model, shouldLoad);
                return;
            }
            if (action.dataset.action === 'retry-model') {
                // Terminal external-asset failure: retry is exactly unload + load,
                // reusing the same synchronous engine semantics as the checkbox.
                const model = findCatalogModel(catalog, modelId);
                if (!model) return;
                lastCatalogKey = '';
                retryModel(model);
                return;
            }
            if (action.dataset.action === 'inspect-model') {
                // Inspect works for loaded AND unloaded sources; selectModel only
                // talks to the engine when a live target exists.
                selectModel(modelId);
            }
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

    // Cutscene transport listeners. Pause/Resume/Stop/seek are global commands
    // (they act on the single active snapshot timeline), so both transport
    // instances bind them; only the selection transport owns Play.
    selectionTransport.play.addEventListener('click', playSelectedCutscene, { signal });
    for (const transport of [selectionTransport, activeTransport]) {
        transport.pause.addEventListener('click', pauseCutscene, { signal });
        transport.resume.addEventListener('click', resumeCutscene, { signal });
        transport.stop.addEventListener('click', stopCutscene, { signal });
        transport.seek.addEventListener('input', () => seekCutscene(transport), { signal });
        // Some hosts only emit change on keyboard/release; input and change share
        // the same bounded seek handler and dedupe the identical final value.
        transport.seek.addEventListener('change', () => seekCutscene(transport), { signal });
        // Track an active drag/key interaction so 4–8 Hz snapshot polls never
        // overwrite the thumb mid-seek; assigning .value never dispatches input.
        transport.seek.addEventListener(
            'pointerdown',
            () => {
                transport.seeking = true;
            },
            { signal }
        );
        transport.seek.addEventListener(
            'change',
            () => {
                transport.seeking = false;
            },
            { signal }
        );
        transport.seek.addEventListener(
            'blur',
            () => {
                transport.seeking = false;
            },
            { signal }
        );
        window.addEventListener(
            'pointerup',
            () => {
                transport.seeking = false;
            },
            { signal }
        );
        window.addEventListener(
            'pointercancel',
            () => {
                transport.seeking = false;
            },
            { signal }
        );
    }

    selectButton.addEventListener(
        'click',
        () => {
            const model = selectedModel();
            if (!engine || !model) return;
            const target = engineTargetFor(model);
            if (!target) return;
            try {
                if (typeof engine.focus === 'function') engine.focus(target);
                else engine.select(target);
                actionMessage = `Selection requested for ${model.title}`;
                actionError = null;
                // Pull the selected entity id back from the snapshot immediately.
                pollSnapshot();
            } catch (cause) {
                actionMessage = `Selection failed: ${errorMessage(cause)}`;
                inputFeed.reset();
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
