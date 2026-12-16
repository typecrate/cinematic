/**
 * Version-tolerant decoding of `CinematicEngine.snapshot_json()` and
 * `load_model_json()` summaries.
 *
 * Why this file is defensive:
 * - The Rust owner writes the authoritative JSON, and its field spelling/shape
 *   may change while the engine is being built. The dashboard must survive
 *   camelCase, snake_case, missing fields, extra fields and unknown nested
 *   containers.
 * - Bevy/wasm-bindgen types must never leak into this package (the wasm glue is
 *   generated separately and is not part of the TypeScript source build). The
 *   public shapes in this file are the only contract the browser UI knows.
 *
 * The normalizer is intentionally lossy but never throws on an unknown object:
 * missing values become safe defaults (empty list, `orbit`, `null`, `0`).
 * `parseSnapshotJson` is the only function here that throws, because malformed
 * JSON is a real snapshot failure the dashboard should surface.
 */

// Camera modes agreed with the Rust owner. `follow` is the chase camera and
// `pov` is the controlled (or selected) entity's eye. Keep this tuple as the
// source of truth for UI cycle order: Orbit -> Follow -> POV.
export const CAMERA_VIEWS = ['orbit', 'follow', 'pov'] as const;
export type CameraView = (typeof CAMERA_VIEWS)[number];

// Simple public vector used by entity positions and the controlled camera.
export interface Vector3 {
    x: number;
    y: number;
    z: number;
}

// One selectable entity reported by the engine. `id` is the stable handle that
// must be passed back to `select`, `take_control` and optional focus helpers.
export interface EngineEntity {
    id: string;
    name: string;
    /** Folder/model grouping when Rust reports one; empty string otherwise. */
    group: string;
    /** Free-form type from the source JSON (landscape, vehicle, ...). */
    kind: string;
    vertices: number;
    triangles: number;
    parts: number;
    position: Vector3 | null;
    /**
     * Root possession flag from the authored model. Rust's EntitySummary already
     * emits `controllable`; legacy snapshots that omit it default to true so an
     * older wasm build keeps the previous dashboard behavior. The UI must only
     * disable Take control when this is explicitly false.
     */
    controllable: boolean;
    /** External-asset readiness; absent on procedural and legacy snapshots. */
    asset?: EngineAsset | null;
    /** Assembly instance readiness/components; only for assembly rows. */
    assembly?: EngineAssembly | null;
}

// Cutscene statuses agreed with the Rust owner (see the frozen seam in
// engine.ts). Rust serializes lowercase variants; the normalizer also accepts a
// few benign aliases so a status rename cannot blank the transport.
export const CUTSCENE_STATUSES = ['idle', 'playing', 'paused', 'completed'] as const;
export type CutsceneStatus = (typeof CUTSCENE_STATUSES)[number];

// Additive `cutscene` object in `cinematic.snapshot/v1`. The id is the authored
// `root.cutscene.id` (never a catalog folder path). `time`/`duration` are in
// seconds and drive the UI timeline; the TypeScript side never advances them. A
// legacy Rust snapshot that omits the whole object normalizes to the idle
// default below, so old builds keep the dashboard fully functional.
export interface EngineCutscene {
    id: string | null;
    status: CutsceneStatus;
    time: number;
    duration: number;
    /** Rust camera authority is a cutscene keyframe (stage shows CUTSCENE). */
    cameraActive: boolean;
    /** Authored entity/target references whose source files are not loaded. */
    unresolvedTargets: string[];
}

// Canonical default shared by `createEmptySnapshot` and every malformed/absent
// cutscene field. A fresh object is returned each call so callers can mutate it
// without leaking state across snapshots.
export function createIdleCutscene(): EngineCutscene {
    return {
        id: null,
        status: 'idle',
        time: 0,
        duration: 0,
        cameraActive: false,
        unresolvedTargets: []
    };
}

// Per-model metrics, separate from entities because the snapshot can report a
// catalog even when a model failed to instantiate. `loaded: null` means the
// engine did not say; the dashboard then falls back to its own load state.
export interface EngineModelMetrics {
    id: string;
    name: string;
    vertices: number;
    triangles: number;
    parts: number;
    loaded: boolean | null;
    error: string | null;
    /** External-asset readiness; absent on procedural and legacy snapshots. */
    asset?: EngineAsset | null;
    /** Assembly instance readiness/components; only for assembly rows. */
    assembly?: EngineAssembly | null;
}

// External-asset readiness reported by the Rust `AssetSummary` (only for
// `cinematic.asset/v1` rows). `pending` means registered but the adapter has not
// finished; `failed` is terminal until unload + reload. The dashboard must show
// this instead of interpreting 0 metrics as an empty/finished scene.
export const ASSET_STATUSES = ['pending', 'ready', 'failed'] as const;
export type AssetStatus = (typeof ASSET_STATUSES)[number];

export interface EngineAssetAnimation {
    clip: number;
    autoplay: boolean;
    repeat: boolean;
}

// Adapter-measured source facts (`cinematic.snapshot/v1` additive `measured`).
// Core never derives these; absent means "not measured yet", never an estimate.
export interface EngineMeasuredMetrics {
    vertices: number;
    triangles: number;
    images: number;
    textureBytes: number;
}

export interface EngineAsset {
    /** Document-base-relative GLB path as authored in the manifest. */
    uri: string;
    /** glTF scene index inside the GLB. */
    scene: number;
    /** Declarative default animation; null when the manifest omitted it. */
    animation: EngineAssetAnimation | null;
    status: AssetStatus;
    /** Sanitized adapter failure text; only present while failed. */
    error: string | null;
    /** Measured source counts; null/absent until the renderer reports them. */
    measured?: EngineMeasuredMetrics | null;
}

// Desired playback of one assembly leaf (or of a shared animation group when the
// leaf belongs to one). `clip` is a glTF animation index inside the leaf's source
// GLB; `time` is the last commanded seek target, not a live player clock.
// `generation` increments on explicit seeks so a repeated same-second seek is
// still observable.
export interface EngineAssemblyAnimation {
    clip: number | null;
    play: boolean;
    repeat: boolean;
    speed: number;
    time: number | null;
    generation: number;
}

// One resolved asset leaf of an assembly instance.
export interface EngineAssemblyComponent {
    key: string;
    assetId: string;
    uri: string;
    group: string | null;
    status: AssetStatus;
    /** Sanitized adapter failure text; only present while failed. */
    error: string | null;
    /**
     * Non-terminal adapter warning for this leaf (e.g. a command-time clip the
     * source cannot play, or an animation command on a scene with no
     * AnimationPlayer). Readiness can still be `ready`; the warning is how a
     * command that could not be applied stays visible instead of silently
     * claiming success. Cleared when a later command becomes applicable.
     */
    warning: string | null;
    animation: EngineAssemblyAnimation;
    measured?: EngineMeasuredMetrics | null;
}

// Additive `assembly` row on entity/model snapshots for `cinematic.assembly/v1`
// instances. `components` is the resolved leaf table; `measured` is present only
// when every leaf's source has been measured (no partial totals).
export interface EngineAssembly {
    definitionId: string;
    generation: number;
    status: AssetStatus;
    componentCount: number;
    components: EngineAssemblyComponent[];
    /** Distinct clip indexes referenced by the components (display/control aid). */
    clips: number[];
    measured?: EngineMeasuredMetrics | null;
}

// Authoritative TypeScript view of one engine snapshot. Defaults are chosen so
// a totally absent field still renders: not ready, no error, orbit view.
export interface EngineSnapshot {
    ready: boolean;
    status: string;
    error: string | null;
    entities: EngineEntity[];
    models: EngineModelMetrics[];
    selectedId: string | null;
    controlledId: string | null;
    cameraView: CameraView;
    position: Vector3 | null;
    state: string | null;
    /** Additive transport state; idle defaults for legacy snapshots. */
    cutscene: EngineCutscene;
}

// Summary returned by `load_model_json`. The engine contract says it returns a
// JSON summary string; a non-JSON string is still accepted as a human message
// so logging never breaks the dashboard.
export interface ModelLoadSummary {
    ok: boolean;
    id: string | null;
    message: string;
    vertices: number;
    triangles: number;
    parts: number;
}

type UnknownRecord = Record<string, unknown>;

// Read a property from an unknown value without asserting its shape. Callers
// always handle `null`, which keeps malformed snapshots from crashing polling.
function asRecord(value: unknown): UnknownRecord | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as UnknownRecord)
        : null;
}

// First own property whose key is present and not undefined/null. Keys are
// supplied in priority order (camelCase first, then snake_case aliases).
function readAny(record: UnknownRecord | null, keys: readonly string[]): unknown {
    if (!record) return undefined;
    for (const key of keys) {
        if (Object.prototype.hasOwnProperty.call(record, key)) {
            const value = record[key];
            if (value !== undefined && value !== null) return value;
        }
    }
    return undefined;
}

// Dot-path reader for known snapshot containers (e.g. "camera.view"). Arrays
// are not traversed; field paths are deliberately shallow and explicit.
function readPath(value: unknown, path: string): unknown {
    let current: unknown = value;
    for (const segment of path.split('.')) {
        const record = asRecord(current);
        if (!record) return undefined;
        current = record[segment];
        if (current === undefined) return undefined;
    }
    return current;
}

// First non-empty result from a list of known field paths.
function readFirst(value: unknown, paths: readonly string[]): unknown {
    for (const path of paths) {
        const found = readPath(value, path);
        if (found !== undefined && found !== null) return found;
    }
    return undefined;
}

function readString(value: unknown): string | null {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed.length > 0 ? trimmed : null;
    }
    // IDs/counts are occasionally numeric; preserving them as strings avoids
    // losing an engine handle just because Rust serialized it as u64.
    if (typeof value === 'number' && Number.isFinite(value)) return String(value);
    return null;
}

function readCount(value: unknown): number | null {
    const numeric =
        typeof value === 'number'
            ? value
            : typeof value === 'string' && value.trim().length > 0
              ? Number(value)
              : Number.NaN;
    if (!Number.isFinite(numeric)) return null;
    return Math.max(0, Math.floor(numeric));
}

function readBoolean(value: unknown): boolean | null {
    if (typeof value === 'boolean') return value;
    if (typeof value === 'string') {
        const normalized = value.trim().toLowerCase();
        if (normalized === 'true' || normalized === 'yes') return true;
        if (normalized === 'false' || normalized === 'no') return false;
    }
    return null;
}

/**
 * Normalize the frozen external-asset readiness variants. Unknown values return
 * null (the caller treats the asset row as absent) instead of guessing a state:
 * a made-up "pending" could turn a renderer failure into an indefinite spinner.
 */
export function normalizeAssetStatus(value: unknown): AssetStatus | null {
    const raw =
        typeof value === 'string'
            ? value
            : readString(readAny(asRecord(value), ['status', 'state', 'readiness']));
    if (!raw) return null;
    const normalized = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (normalized === 'pending' || normalized === 'loading' || normalized === 'queued') {
        return 'pending';
    }
    if (normalized === 'ready' || normalized === 'loaded' || normalized === 'ok') return 'ready';
    if (normalized === 'failed' || normalized === 'error' || normalized === 'missing') {
        return 'failed';
    }
    return null;
}

/**
 * Normalize the optional additive snapshot `asset` object. Requires a non-empty
 * URI and a recognized status; malformed rows normalize to null so a legacy/fake
 * snapshot (which never had the field) and a broken new row look the same to the
 * UI. `scene`/`clip` are counts, animation flags preserve the manifest defaults.
 */
export function normalizeAsset(value: unknown): EngineAsset | null {
    const record = asRecord(value);
    if (!record) return null;
    const uri = readString(readAny(record, ['uri', 'path', 'source']));
    if (!uri) return null;
    const status = normalizeAssetStatus(readAny(record, ['status', 'state', 'readiness']));
    if (!status) return null;
    const animationRecord = asRecord(readAny(record, ['animation', 'anim']));
    const animation: EngineAssetAnimation | null = animationRecord
        ? {
              clip: readCount(readAny(animationRecord, ['clip', 'clip_index', 'clipIndex'])) ?? 0,
              autoplay: readBoolean(readAny(animationRecord, ['autoplay', 'autoPlay'])) ?? true,
              repeat: readBoolean(readAny(animationRecord, ['repeat', 'loop'])) ?? true
          }
        : null;
    const measured = normalizeMeasuredMetrics(readAny(record, ['measured', 'metrics']));
    return {
        uri,
        scene: readCount(readAny(record, ['scene', 'scene_index', 'sceneIndex'])) ?? 0,
        animation,
        status,
        error: readString(readAny(record, ['error', 'message', 'detail'])),
        // Omit the additive key when unmeasured so legacy asset snapshots stay
        // byte-identical to earlier releases.
        ...(measured ? { measured } : {})
    };
}

/**
 * Normalize the additive measured-metrics object. Counts are non-negative floors;
// a row with no valid vertices/triangles/images key normalizes to null so the UI
// hides "measured" instead of printing zeros that were never observed.
 */
export function normalizeMeasuredMetrics(value: unknown): EngineMeasuredMetrics | null {
    const record = asRecord(value);
    if (!record) return null;
    const vertices = readCount(readAny(record, ['vertices', 'vertexCount', 'vertex_count']));
    const triangles = readCount(readAny(record, ['triangles', 'triangleCount', 'triangle_count']));
    const images = readCount(readAny(record, ['images', 'imageCount', 'image_count']));
    const textureBytes = readCount(
        readAny(record, ['textureBytes', 'texture_bytes', 'bytes'])
    );
    if (vertices === null && triangles === null && images === null && textureBytes === null) {
        return null;
    }
    return {
        vertices: vertices ?? 0,
        triangles: triangles ?? 0,
        images: images ?? 0,
        textureBytes: textureBytes ?? 0
    };
}

/**
 * Normalize one desired-assembly-animation row. Desired playback is always fully
 * specified by Rust; missing flags fall back to the documented neutral state
 * (playing, looping, speed 1, no clip/time) so a partial row still renders.
 */
export function normalizeAssemblyAnimation(value: unknown): EngineAssemblyAnimation {
    const record = asRecord(value);
    return {
        clip: readCount(readAny(record, ['clip', 'clipIndex', 'clip_index'])),
        play: readBoolean(readAny(record, ['play', 'playing', 'autoplay'])) ?? true,
        repeat: readBoolean(readAny(record, ['repeat', 'loop'])) ?? true,
        speed: readNumber(readAny(record, ['speed', 'rate'])) ?? 1,
        time: readNumber(readAny(record, ['time', 'timeSeconds', 'time_seconds'])),
        generation: readCount(readAny(record, ['generation', 'seekGeneration', 'seek_generation'])) ?? 0
    };
}

// Normalize one resolved assembly component row. Returns null when there is no
// stable key: an unkeyed row cannot be addressed by animation commands, so it is
// not a usable component.
export function normalizeAssemblyComponent(value: unknown): EngineAssemblyComponent | null {
    const record = asRecord(value);
    const key = readString(readAny(record, ['key', 'path', 'component', 'name']));
    if (!key) return null;
    const status = normalizeAssetStatus(readAny(record, ['status', 'state'])) ?? 'pending';
    return {
        key,
        assetId: readString(readAny(record, ['assetId', 'asset_id', 'asset'])) ?? '',
        uri: readString(readAny(record, ['uri', 'source'])) ?? '',
        group: readString(readAny(record, ['group', 'animationGroup', 'animation_group'])),
        status,
        error: readString(readAny(record, ['error', 'message', 'detail'])),
        warning: readString(readAny(record, ['warning', 'adapterWarning', 'adapter_warning'])),
        animation: normalizeAssemblyAnimation(readAny(record, ['animation', 'playback'])),
        measured: normalizeMeasuredMetrics(readAny(record, ['measured', 'metrics']))
    };
}

/**
 * Normalize the additive `assembly` object. Requires a definition id (the stable
 * instance identity) and a recognized status; malformed rows become null so a
 * legacy snapshot and a broken new row look the same. Components keep snapshot
 * order (resolved depth-first component order), and `clips` is derived from the
 * normalized components so the UI never sees a divergent clip list.
 */
export function normalizeAssembly(value: unknown): EngineAssembly | null {
    const record = asRecord(value);
    if (!record) return null;
    const definitionId = readString(
        readAny(record, ['definitionId', 'definition_id', 'id', 'name'])
    );
    if (!definitionId) return null;
    const status = normalizeAssetStatus(readAny(record, ['status', 'state', 'readiness']));
    if (!status) return null;
    const componentValues = readAny(record, ['components', 'parts', 'leaves']);
    const components = Array.isArray(componentValues)
        ? componentValues
              .map((entry) => normalizeAssemblyComponent(entry))
              .filter((entry): entry is EngineAssemblyComponent => entry !== null)
        : [];
    const clips = [
        ...new Set(
            components
                .map((component) => component.animation.clip)
                .filter((clip): clip is number => clip !== null)
        )
    ].sort((left, right) => left - right);
    return {
        definitionId,
        generation:
            readCount(readAny(record, ['generation', 'registration', 'instanceGeneration'])) ?? 0,
        status,
        componentCount:
            readCount(readAny(record, ['componentCount', 'component_count'])) ?? components.length,
        components,
        clips,
        measured: normalizeMeasuredMetrics(readAny(record, ['measured', 'metrics']))
    };
}

// Position can arrive as `{x,y,z}`, `[x,y,z]`, `{position:{...}}`, or a Bevy
// `Transform.translation` object. Returns null rather than inventing zeroes so
// the inspector can honestly hide an unreported position.
function normalizeVector(value: unknown): Vector3 | null {
    if (Array.isArray(value) && value.length >= 3) {
        const x = readNumber(value[0]);
        const y = readNumber(value[1]);
        const z = readNumber(value[2]);
        return x === null || y === null || z === null ? null : { x, y, z };
    }
    const record = asRecord(value);
    if (!record) return null;
    const nested = readAny(record, ['translation', 'position', 'value']);
    if (nested !== undefined && nested !== value) {
        const normalized = normalizeVector(nested);
        if (normalized) return normalized;
    }
    const x = readNumber(readAny(record, ['x', '0']));
    const y = readNumber(readAny(record, ['y', '1']));
    const z = readNumber(readAny(record, ['z', '2']));
    return x === null || y === null || z === null ? null : { x, y, z };
}

function readNumber(value: unknown): number | null {
    const numeric =
        typeof value === 'number'
            ? value
            : typeof value === 'string' && value.trim().length > 0
              ? Number(value)
              : Number.NaN;
    return Number.isFinite(numeric) ? numeric : null;
}

// Normalize any camera spelling to the three UI modes. Unknown values return
// the supplied fallback (orbit by default) instead of failing the snapshot.
export function normalizeCameraView(value: unknown, fallback: CameraView = 'orbit'): CameraView {
    const raw = typeof value === 'string' ? value : readString(readAny(asRecord(value), ['mode', 'view', 'name']));
    if (!raw) return fallback;
    const normalized = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (normalized === 'orbit' || normalized === 'free' || normalized === 'orbit_camera') return 'orbit';
    if (
        normalized === 'follow' ||
        normalized === 'chase' ||
        normalized === 'chase_camera' ||
        normalized === 'third_person' ||
        normalized === 'thirdperson'
    ) {
        return 'follow';
    }
    if (
        normalized === 'pov' ||
        normalized === 'first_person' ||
        normalized === 'firstperson' ||
        normalized === 'fps' ||
        normalized === 'eye'
    ) {
        return 'pov';
    }
    return fallback;
}

function readCameraView(source: unknown): CameraView {
    return normalizeCameraView(
        readFirst(source, [
            'camera_view',
            'cameraView',
            'view',
            'camera.view',
            'camera.mode',
            'camera',
            'viewport.view',
            'mode'
        ])
    );
}

// Accept error strings, arrays of messages, and Rust error objects. Joining with
// "; " keeps all diagnostics visible without an HTML injection surface.
function readError(source: unknown): string | null {
    const value = readFirst(source, ['error', 'errors', 'fatal_error', 'fatalError', 'last_error', 'lastError']);
    if (value === undefined) return null;
    if (typeof value === 'string') return readString(value);
    if (Array.isArray(value)) {
        const messages = value.map((entry) => readString(entry) ?? readString(readAny(asRecord(entry), ['message']))).filter((entry): entry is string => Boolean(entry));
        return messages.length > 0 ? messages.join('; ') : null;
    }
    const record = asRecord(value);
    return record ? (readString(readAny(record, ['message', 'detail', 'reason', 'error'])) ?? null) : null;
}

function readStatus(source: unknown): string | null {
    const value = readFirst(source, ['status', 'status_message', 'statusMessage', 'message', 'phase']);
    return readString(value);
}

// Normalize the frozen Rust status variants (`idle|playing|paused|completed`).
// A status object is accepted too because some snapshots wrap state objects.
// Unknown/absent values become idle, never throw and never invent playback.
export function normalizeCutsceneStatus(value: unknown): CutsceneStatus {
    const raw =
        typeof value === 'string'
            ? value
            : readString(readAny(asRecord(value), ['status', 'state', 'name']));
    if (!raw) return 'idle';
    const normalized = raw.trim().toLowerCase().replace(/[\s-]+/g, '_');
    if (normalized === 'playing' || normalized === 'play' || normalized === 'running' || normalized === 'active') {
        return 'playing';
    }
    if (normalized === 'paused' || normalized === 'pause' || normalized === 'hold' || normalized === 'held') {
        return 'paused';
    }
    if (
        normalized === 'completed' ||
        normalized === 'complete' ||
        normalized === 'finished' ||
        normalized === 'ended' ||
        normalized === 'done'
    ) {
        return 'completed';
    }
    return 'idle';
}

// Unresolved target references may be plain strings or objects carrying an
// id/name/path. They are display-only warnings: the UI never auto-loads them.
function readStringArray(value: unknown): string[] {
    const entries = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
    const values: string[] = [];
    for (const entry of entries) {
        const text =
            readString(entry) ??
            readString(readAny(asRecord(entry), ['id', 'name', 'target', 'path', 'file', 'source']));
        if (text) values.push(text);
    }
    return values;
}

// Normalize one `cutscene` object. Aliases cover camelCase/snake_case and a bare
// string id; every numeric value is clamped to a finite, non-negative seconds
// value so a malformed duration cannot poison the range input.
export function normalizeCutscene(value: unknown): EngineCutscene {
    const record = asRecord(value);
    if (!record) {
        // A bare string carries just an id; treating it as idle keeps the
        // transport honest until Rust reports a real status object.
        const bareId = readString(value);
        return { ...createIdleCutscene(), id: bareId };
    }
    const id = readString(
        readAny(record, ['id', 'cutscene_id', 'cutsceneId', 'clip', 'clip_id', 'clipId'])
    );
    const time = Math.max(
        0,
        readNumber(readAny(record, ['time', 'current_time', 'currentTime', 'elapsed', 'seconds', 'playhead'])) ?? 0
    );
    const duration = Math.max(
        0,
        readNumber(readAny(record, ['duration', 'duration_seconds', 'durationSeconds', 'length', 'total'])) ?? 0
    );
    return {
        id,
        status: normalizeCutsceneStatus(readAny(record, ['status', 'state', 'playback'])),
        time,
        duration,
        cameraActive:
            readBoolean(readAny(record, ['cameraActive', 'camera_active', 'cameraActiveState', 'activeCamera'])) ??
            false,
        unresolvedTargets: readStringArray(
            readAny(record, ['unresolvedTargets', 'unresolved_targets', 'targetsUnresolved', 'unresolved'])
        )
    };
}

// Ready is explicit when available; otherwise infer from a conventional status.
// No status means "not ready" so the UI never claims a live engine prematurely.
function readReady(source: unknown, error: string | null, status: string | null): boolean {
    const explicit = readBoolean(readAny(asRecord(source), ['ready', 'initialized', 'is_ready', 'isReady']));
    if (explicit !== null) return explicit;
    if (error) return false;
    if (!status) return false;
    return /^(ready|loaded|running|ok)$/i.test(status.trim());
}

// Read a numeric metric from the object itself, then from common metric
// containers (`metrics`, `stats`, `model`) which Rust may use for catalogs.
function readMetric(source: UnknownRecord | null, keys: readonly string[], containerKeys: readonly string[] = ['metrics', 'stats', 'model', 'summary']): number | null {
    const direct = readCount(readAny(source, keys));
    if (direct !== null) return direct;
    for (const containerKey of containerKeys) {
        const nested = asRecord(readAny(source, [containerKey]));
        const value = readCount(readAny(nested, keys));
        if (value !== null) return value;
    }
    return null;
}

// Count parts directly: numeric count, `parts`/`objects` arrays, or known count
// aliases. A nested `entities` array is deliberately NOT used because that
// usually means child entities, not parts.
function readParts(source: UnknownRecord | null): number | null {
    if (!source) return null;
    for (const key of ['parts', 'objects', 'nodes', 'meshes']) {
        const value = source[key];
        if (Array.isArray(value)) return value.length;
    }
    return readCount(readAny(source, ['part_count', 'partCount', 'parts_count', 'partsCount']));
}

// Normalize one entity-like record. Keys include both conventions the Rust
// serializer may choose, plus a shallow `metrics` fallback.
function normalizeEntity(value: unknown, index: number): EngineEntity {
    const record = asRecord(value);
    const rawId = readString(readAny(record, ['id', 'entity_id', 'entityId', 'model_id', 'modelId', 'uuid', 'key']));
    const rawName = readString(readAny(record, ['name', 'title', 'label', 'model_name', 'modelName']));
    const id = rawId ?? rawName ?? `entity-${index + 1}`;
    const name = rawName ?? rawId ?? `Entity ${index + 1}`;
    const partsFromArray = readParts(record);
    const vertices = readMetric(record, ['vertices', 'vertex_count', 'vertexCount']);
    const triangles = readMetric(record, ['triangles', 'triangle_count', 'triangleCount']);
    const parts = partsFromArray ?? readMetric(record, ['parts', 'part_count', 'partCount']);
    const position = normalizeVector(
        readFirst(record, ['position', 'translation', 'transform.translation', 'local_position', 'localPosition'])
    );
    // Omit the optional `asset` key entirely when absent/invalid so procedural and
    // legacy normalized snapshots stay byte-identical to earlier releases.
    const asset = normalizeAsset(readAny(record, ['asset', 'external_asset', 'externalAsset']));
    const assembly = normalizeAssembly(readAny(record, ['assembly', 'instance']));
    return {
        id,
        name,
        group: readString(readAny(record, ['group', 'folder', 'category', 'model'])) ?? '',
        kind: readString(readAny(record, ['kind', 'type', 'entity_type', 'entityType'])) ?? '',
        vertices: vertices ?? 0,
        triangles: triangles ?? 0,
        parts: parts ?? 0,
        position,
        // Default true preserves possession on snapshots from before the
        // EntitySummary gained the flag; only an explicit false is inspect-only.
        controllable:
            readBoolean(readAny(record, ['controllable', 'canControl', 'can_control'])) ?? true,
        ...(asset ? { asset } : {}),
        ...(assembly ? { assembly } : {})
    };
}

// Normalize a catalog/model metrics record. If it also has entity fields, the
// caller may additionally use it as an entity fallback.
function normalizeModelMetrics(value: unknown, index: number): EngineModelMetrics {
    const record = asRecord(value);
    const rawId = readString(readAny(record, ['id', 'model_id', 'modelId', 'entity_id', 'entityId', 'key']));
    const rawName = readString(readAny(record, ['name', 'title', 'label']));
    const id = rawId ?? rawName ?? `model-${index + 1}`;
    const status = readString(readAny(record, ['status', 'state']));
    const explicitLoaded = readBoolean(readAny(record, ['loaded', 'is_loaded', 'isLoaded', 'active', 'ready']));
    const loaded =
        explicitLoaded ??
        (status ? /^(loaded|ready|active|ok)$/i.test(status.trim()) : null);
    const vertices = readMetric(record, ['vertices', 'vertex_count', 'vertexCount']) ?? 0;
    const triangles = readMetric(record, ['triangles', 'triangle_count', 'triangleCount']) ?? 0;
    const parts = readParts(record) ?? readMetric(record, ['parts', 'part_count', 'partCount']) ?? 0;
    // Omit `asset`/`assembly` when absent/invalid (legacy/procedural snapshots
    // stay byte-identical to earlier releases).
    const asset = normalizeAsset(readAny(record, ['asset', 'external_asset', 'externalAsset']));
    const assembly = normalizeAssembly(readAny(record, ['assembly', 'instance']));
    return {
        id,
        name: rawName ?? rawId ?? `Model ${index + 1}`,
        vertices,
        triangles,
        parts,
        loaded,
        error: readError(record),
        ...(asset ? { asset } : {}),
        ...(assembly ? { assembly } : {})
    };
}

// Pull an entity array from known containers. `models` is included as a last
// resort: some engine versions expose per-model root entities without a
// separate `entities` list, and the UI still needs selectable handles.
function readArrayAt(value: unknown, paths: readonly string[]): unknown[] {
    for (const path of paths) {
        const candidate = readPath(value, path);
        if (Array.isArray(candidate)) return candidate;
    }
    return [];
}

function readState(source: unknown): string | null {
    const value = readFirst(source, ['state', 'control_state', 'controlState', 'runtime_state', 'runtimeState']);
    if (value === undefined || value === null) {
        const controlled = readFirst(source, ['controlled.state', 'control.state']);
        return controlled === undefined || controlled === null ? null : serializeState(controlled);
    }
    return serializeState(value);
}

// State may be a string ("idle") or an object ({speed: 2}); both are useful to
// display in the inspector. JSON is deterministic for parsed object key order.
function serializeState(value: unknown): string | null {
    if (typeof value === 'string') return readString(value);
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    const record = asRecord(value);
    if (!record) return null;
    try {
        return JSON.stringify(value);
    } catch {
        // Circular objects cannot come out of JSON.parse, but injected test
        // doubles can pass one; never let display formatting break polling.
        return '[unserializable state]';
    }
}

// Asking for a child object handle by path (`selection.selected`) may return an
// object; read its id, otherwise treat the scalar itself as the id.
function readId(source: unknown, paths: readonly string[]): string | null {
    const value = readFirst(source, paths);
    if (value === undefined) return null;
    const direct = readString(value);
    if (direct !== null) return direct;
    return readString(readAny(asRecord(value), ['id', 'entity_id', 'entityId', 'name']));
}

/**
 * Normalize any raw snapshot value (already parsed) into `EngineSnapshot`.
 * Never throws for malformed/partial objects: every branch uses safe defaults.
 */
export function normalizeSnapshot(value: unknown): EngineSnapshot {
    const source = asRecord(value);
    const error = source ? readError(source) : null;
    const status = source ? readStatus(source) : null;
    const ready = source ? readReady(source, error, status) : false;

    // Accept an array snapshot as a bare entity list for resilience during early
    // Rust iterations.
    const entityValues = Array.isArray(value)
        ? value
        : readArrayAt(source, ['entities', 'scene.entities', 'world.entities', 'catalog.entities']);
    const modelValues = readArrayAt(source, ['models', 'catalog.models', 'model_metrics', 'modelMetrics']);

    const entities = entityValues.map((entry, index) => normalizeEntity(entry, index));
    const models = modelValues.map((entry, index) => normalizeModelMetrics(entry, index));

    // If the engine only reports a model catalog, expose those records as
    // entities too. They are still valid selection/control handles, just with
    // catalog-level rather than instance-level metrics.
    if (entities.length === 0 && modelValues.length > 0) {
        entities.push(...modelValues.map((entry, index) => normalizeEntity(entry, index)));
    }

    const selectedId = readId(source, [
        'selected_id',
        'selectedId',
        'selection.selected_id',
        'selection.selectedId',
        'selection.selected',
        'selected'
    ]);
    const controlledId = readId(source, [
        'controlled_id',
        'controlledId',
        'control.controlled_id',
        'control.controlledId',
        'control.controlled',
        'controlled'
    ]);

    const directPosition = normalizeVector(
        readFirst(source, [
            'position',
            'camera_position',
            'cameraPosition',
            'camera.position',
            'controlled_position',
            'controlledPosition',
            'state.position'
        ])
    );
    // Prefer the controlled entity's own reported position so the UI can show
    // real movement even when the engine omits a top-level position.
    const controlledEntity =
        controlledId === null ? null : entities.find((entity) => entity.id === controlledId) ?? null;
    const position = directPosition ?? controlledEntity?.position ?? null;

    return {
        ready,
        status: status ?? '',
        error,
        entities,
        models,
        selectedId,
        controlledId,
        cameraView: readCameraView(source),
        position,
        state: source ? readState(source) : null,
        // The frozen additive object is `cutscene`; snake_case/state aliases are
        // accepted for tolerance while the Rust owner lands the shape.
        cutscene: normalizeCutscene(
            readFirst(source, ['cutscene', 'cutscene_state', 'cutsceneState', 'playback.cutscene'])
        )
    };
}

// Safely parse the JSON string returned by snapshot_json(). Throws only here so
// the caller can distinguish transport/JSON failure from a valid empty snapshot.
export function parseSnapshotJson(raw: string): EngineSnapshot {
    if (typeof raw !== 'string' || raw.trim().length === 0) {
        throw new Error('Engine snapshot was empty');
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`Engine snapshot is not valid JSON: ${detail}`);
    }
    return normalizeSnapshot(parsed);
}

// Default snapshot used by the dashboard while WebAssembly is still starting or
// when a poll fails. Frozen arrays prevent accidental shared mutation.
export function createEmptySnapshot(): EngineSnapshot {
    return {
        ready: false,
        status: '',
        error: null,
        entities: [],
        models: [],
        selectedId: null,
        controlledId: null,
        cameraView: 'orbit',
        position: null,
        state: null,
        cutscene: createIdleCutscene()
    };
}

/**
 * Normalize `load_model_json`'s summary string. The Rust owner may return a
 * richer object later; only the stable dashboard-relevant fields are extracted.
 * A non-JSON string is treated as a successful human-readable message because
 * the method contract is "returns a summary json or throws".
 */
export function parseLoadSummary(raw: string): ModelLoadSummary {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (text.length === 0) {
        return { ok: true, id: null, message: '', vertices: 0, triangles: 0, parts: 0 };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return { ok: true, id: null, message: text, vertices: 0, triangles: 0, parts: 0 };
    }
    const record = asRecord(parsed);
    if (!record) {
        return { ok: true, id: null, message: text, vertices: 0, triangles: 0, parts: 0 };
    }
    const error = readError(record);
    const explicitOk = readBoolean(readAny(record, ['ok', 'success', 'loaded']));
    const id = readString(readAny(record, ['id', 'model_id', 'modelId', 'entity_id', 'entityId']));
    const message = readString(readAny(record, ['message', 'status', 'summary'])) ?? '';
    return {
        ok: explicitOk ?? error === null,
        id,
        message: error ?? message,
        vertices: readMetric(record, ['vertices', 'vertex_count', 'vertexCount']) ?? 0,
        triangles: readMetric(record, ['triangles', 'triangle_count', 'triangleCount']) ?? 0,
        parts: readParts(record) ?? readMetric(record, ['parts', 'part_count', 'partCount']) ?? 0
    };
}

// Identifier grammar shared with core's asset ids. The accepted contract returns
// a bare id string; a plain value in this shape is the synchronous success handle.
const ASSET_LOAD_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/**
 * Normalize `load_asset_json`'s synchronous return value. The accepted core
 * contract is the exact runtime id string; the current wasm facade serializes an
 * entity summary whose root `id` is that handle. Both are accepted (plus a future
 * summary object) so the UI cannot lose the handle over a benign seam upgrade.
 * Anything else is a failed load contract (empty/error text) instead of a
 * pretend-loaded row.
 *
 * External assets report no measured geometry, so vertices/triangles/parts stay
 * 0 here. They are also 0 in snapshots until a renderer metric API exists; the
 * dashboard surfaces `asset.status` rather than treating those zeroes as empty.
 */
export function parseAssetLoadSummary(raw: string): ModelLoadSummary {
    const text = typeof raw === 'string' ? raw.trim() : '';
    if (text.length === 0) {
        return {
            ok: false,
            id: null,
            message: 'Engine returned an empty external-asset id',
            vertices: 0,
            triangles: 0,
            parts: 0
        };
    }
    let parsed: unknown;
    let parsedOk = true;
    try {
        parsed = JSON.parse(text);
    } catch {
        parsedOk = false;
    }
    const record = parsedOk ? asRecord(parsed) : null;
    if (record) {
        const error = readError(record);
        const explicitOk = readBoolean(readAny(record, ['ok', 'success', 'loaded']));
        const id = readString(readAny(record, ['id', 'model_id', 'modelId', 'entity_id', 'entityId']));
        return {
            ok: explicitOk ?? (error === null && id !== null),
            id,
            message: error ?? readString(readAny(record, ['message', 'status', 'summary'])) ?? '',
            vertices: 0,
            triangles: 0,
            parts: 0
        };
    }
    if (!parsedOk && ASSET_LOAD_ID_PATTERN.test(text)) {
        return { ok: true, id: text, message: '', vertices: 0, triangles: 0, parts: 0 };
    }
    return {
        ok: false,
        id: null,
        message: text,
        vertices: 0,
        triangles: 0,
        parts: 0
    };
}
