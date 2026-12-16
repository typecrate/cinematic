/**
 * Model catalog discovery/metadata for the cinematic dashboard.
 *
 * The Vite entry point loads every universal model JSON as a raw string with
 * `import.meta.glob('../../models/** /*.json', { eager: true, query: '?raw',
 * import: 'default' })`; this module deliberately does NOT know about Vite.
 * It accepts the resulting `{ globKey: rawSource }` record so the same catalog
 * logic can be reused from a Node script, a test fixture, or a future docs
 * viewer. `schema.json` is excluded from the engine catalog (the UI may still
 * display it as documentation).
 *
 * Universal model shape is still in flux, so metadata extraction is tolerant:
 * names/descriptions/types are looked up at the root and common nested
 * containers, while metrics are only derived from clear geometric fields. The
 * snapshot is authoritative once the Rust engine reports counts.
 */

import type { EngineEntity, EngineModelMetrics } from './snapshot';

// Static counts available before the wasm engine parses a model. The dashboard
// labels these as source estimates and replaces them with snapshot metrics.
export interface ModelMetrics {
    vertices: number;
    triangles: number;
    parts: number;
}

// Source-only cutscene metadata (root `cutscene` object in a universal model).
// `id` is the exact value passed to `play_cutscene`; `label` is display text
// derived from the authored name or a humanized id tail. The dashboard uses the
// raw catalog entry to decide whether a source is a film; timing shown before a
// timeline exists comes from this authored `duration`, never a fake timer.
export interface CatalogCutscene {
    id: string | null;
    name: string | null;
    label: string;
    /** Authored timeline length in seconds (0 when absent/malformed). */
    duration: number;
    loop: boolean;
    /** Number of camera keyframes in the authored JSON (display only). */
    cameraKeys: number;
    /** Number of authored target tracks (display only; generic tracks). */
    tracks: number;
}

// Which authoring format produced a catalog row. The dashboard branches on this
// only for the load call: procedural rows use `load_model_json`, external GLB
// manifests use `load_asset_json`, modular assemblies register their library
// dependencies and use `load_assembly_json` (see app.ts). Unload always uses the
// common runtime model id in every case.
export type CatalogSourceKind = 'model' | 'asset' | 'assembly';

/**
 * Fallback sidebar group for `assets/catalog/**` manifests that do not declare a
 * `group` (or still declare the legacy `technical-fixtures` identifier). The shipped
 * tree promotes no single-asset rows (`assets/catalog/` is empty), so this group is
 * only a safety net for a future promoted asset, not a current catalog section. It
 * is deliberately not the file path (`catalog`), and its label keeps the historical
 * TECHNICAL FIXTURES name. Startup no longer depends on this group's sort order: the
 * app uses the explicit `PREFERRED_INITIAL_MODEL_ID` person assembly and falls back
 * to the first parseable sorted row only when that id is absent. A manifest may
 * declare its own schema-valid group identifier (e.g. `cinematic.animals`), shown as
 * CINEMATIC ANIMALS; dots separate words because the core group pattern forbids
 * spaces.
 */
export const ASSET_CATALOG_GROUP = 'technical fixtures';

/**
 * Fallback sidebar group for `assets/assemblies/**` roots without a declared `group`.
 * The shipped library promotes 13 roots and every one declares its own group
 * (`cinematic.animals`, `cinematic.environment`, `cinematic.people`, `vehicles`), so
 * this fallback is only visible when an assembly source omits `group`.
 */
export const ASSEMBLY_CATALOG_GROUP = 'assemblies';

/** Authored default animation selection on an external GLB manifest. */
export interface CatalogAssetAnimation {
    clip: number;
    autoplay: boolean;
    repeat: boolean;
}

/** Declared LOCAL GLB bounds (the manifest's `bounds` object). */
export interface CatalogAssetBounds {
    min: [number, number, number];
    max: [number, number, number];
}

/** Manifest root placement, display-only in the sidebar/inspector. */
export interface CatalogAssetTransform {
    translation: [number, number, number];
    rotationDeg: [number, number, number];
    scale: [number, number, number];
    controllable: boolean | null;
}

/** License/credit metadata surfaced by the inspector; never fetched. */
export interface CatalogAssetProvenance {
    license: string | null;
    author: string | null;
    url: string | null;
    attribution: string | null;
}

/**
 * Source-side fields parsed from a `cinematic.asset/v1` manifest for catalog
 * display. This is intentionally a tolerant, display-oriented projection: the
 * Rust core remains the authority for validation/load errors. Metrics are never
 * derived from a GLB here, so external rows stay metric-less until the renderer
 * reports measured counts (which this iteration does not).
 */
export interface CatalogAssetMetadata {
    /** Schema-valid manifest group identifier, or null for the fixtures fallback. */
    group: string | null;
    uri: string | null;
    scene: number;
    animation: CatalogAssetAnimation | null;
    bounds: CatalogAssetBounds | null;
    transform: CatalogAssetTransform | null;
    eyeOffset: [number, number, number] | null;
    provenance: CatalogAssetProvenance | null;
}

/** Desired animation state authored on an assembly component/group. */
export interface CatalogAssemblyAnimation {
    /** glTF animation index inside the leaf's source GLB; null when unset. */
    clip: number | null;
    play: boolean;
    repeat: boolean;
    speed: number;
    /** Last authored seek target in seconds; null when unset. */
    time: number | null;
}

/** One authored assembly component (asset ref or nested assembly ref). */
export interface CatalogAssemblyComponent {
    name: string;
    /** Library asset id when this component references a GLB source. */
    asset: string | null;
    /** Library assembly id when this component nests another definition. */
    assembly: string | null;
    transform: CatalogAssetTransform;
    animationGroup: string | null;
    animation: CatalogAssemblyAnimation | null;
}

/**
 * Source-side projection of a `cinematic.assembly/v1` manifest for the catalog and
 * inspector. Deliberately tolerant/display-oriented: Rust owns validation,
 * resolution, cycle detection and bounds derivation. Components keep authored
 * order. No metrics are derived here (assembly metrics are measured by the
 * renderer adapter and arrive through snapshots).
 */
export interface CatalogAssemblyMetadata {
    /** Declared source group identifier, or null for the fallback group. */
    group: string | null;
    /** Top-level placement declared by the definition (display only). */
    root: CatalogAssetTransform | null;
    /** Authored shared animation groups, in JSON key order. */
    animationGroups: { name: string; animation: CatalogAssemblyAnimation }[];
    components: CatalogAssemblyComponent[];
}

// One catalog entry, independent of engine load state (which the dashboard owns).
export interface CatalogModel {
    /** Stable catalog ID: folder-relative path without `.json` (e.g. "vehicles/car"). */
    id: string;
    /** Original glob key, kept verbatim for debugging and source references. */
    path: string;
    /** Path relative to the models root (e.g. "vehicles/car.json"). */
    relativePath: string;
    /** Folder relative to models root; "uncategorized" for files at the root. */
    group: string;
    /** Display heading for the folder ("VEHICLES", "LANDSCAPES / VALLEY"). */
    groupLabel: string;
    /** Source name when present, otherwise a humanized filename. */
    title: string;
    /** Source type/kind/category; "model" when absent. */
    type: string;
    /** Concise source description; empty when source has none. */
    description: string;
    /** Filename stem used to match engine entities back to catalog entries. */
    basename: string;
    /** Raw JSON text; the engine consumes exactly this string. */
    raw: string;
    /** Source-only geometry counts; null when the JSON exposes no clear geometry. */
    metrics: ModelMetrics | null;
    /** JSON parse error, if the file is invalid; the entry remains visible. */
    parseError: string | null;
    /** Original `name`/`title` from the JSON, used for engine reconciliation. */
    sourceName: string | null;
    /** Original `id` from the JSON (often dotted, e.g. "vehicle.sun-skiff"). */
    sourceId: string | null;
    /** Authored cutscene metadata; null when the root has no `cutscene` object. */
    cutscene: CatalogCutscene | null;
    /** Authoring format: procedural model, external GLB manifest or assembly. */
    sourceKind: CatalogSourceKind;
    /** External manifest display metadata; null for procedural/assembly rows. */
    asset: CatalogAssetMetadata | null;
    /** Assembly display metadata; null for procedural/asset rows and bad JSON. */
    assembly: CatalogAssemblyMetadata | null;
}

export interface CatalogGroup {
    key: string;
    label: string;
    models: CatalogModel[];
}

export interface ParsedModelMetadata {
    title: string;
    type: string;
    description: string;
    sourceName: string | null;
    sourceId: string | null;
    metrics: ModelMetrics | null;
    parseError: string | null;
    cutscene: CatalogCutscene | null;
}

export interface ModelCatalogOptions {
    /** Additional entries to exclude, receives the normalized relative path. */
    exclude?: (relativePath: string) => boolean;
}

type UnknownRecord = Record<string, unknown>;

const SCHEMA_FILENAME = 'schema.json';

function asRecord(value: unknown): UnknownRecord | null {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as UnknownRecord)
        : null;
}

function readString(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : null;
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

// Seconds must keep decimals (24.5s is a real authored duration); `readCount`
// intentionally floors counts and is not reused here.
function readSeconds(value: unknown): number | null {
    const numeric =
        typeof value === 'number'
            ? value
            : typeof value === 'string' && value.trim().length > 0
              ? Number(value)
              : Number.NaN;
    return Number.isFinite(numeric) ? Math.max(0, numeric) : null;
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

// Id-source label: authored cutscene name wins, then a humanized id tail, then
// the source title. Stable across file/folder renames because the authored id
// remains the handle passed to `play_cutscene`.
function cutsceneLabel(name: string | null, id: string | null, fallback: string): string {
    if (name) return name;
    if (id) {
        const tail = id.split(/[./\\]+/).filter(Boolean).pop() ?? id;
        const humanized = humanizeModelTitle(tail);
        if (humanized) return humanized;
    }
    return fallback;
}

/**
 * Detect an authored cutscene from an already-parsed root value. Returns null
 * when the root has no object `cutscene` field (the only shape the engine
 * contract promises). Camera/track counts are display-only; their absence is 0.
 */
export function parseCutsceneMetadata(root: unknown, fallbackTitle: string): CatalogCutscene | null {
    const rootRecord = asRecord(root);
    const record = asRecord(rootRecord?.cutscene);
    if (!record) return null;
    const id = pickString([record], ['id', 'cutscene_id', 'cutsceneId', 'clip', 'clip_id', 'clipId']);
    const name = pickString([
        record,
        asRecord(record.metadata),
        asRecord(record.meta)
    ], ['name', 'title', 'label', 'display_name', 'displayName']);
    const cameraValue = record.camera;
    const cameraKeys = Array.isArray(cameraValue)
        ? cameraValue.length
        : Array.isArray(asRecord(cameraValue)?.keys)
          ? (asRecord(cameraValue)?.keys as unknown[]).length
          : readCount(record.camera_keys ?? record.cameraKeys) ?? 0;
    const tracks = Array.isArray(record.tracks)
        ? record.tracks.length
        : readCount(record.track_count ?? record.trackCount) ?? 0;
    return {
        id,
        name,
        label: cutsceneLabel(name, id, humanizeModelTitle(fallbackTitle)),
        duration: readSeconds(record.duration ?? record.duration_seconds ?? record.durationSeconds) ?? 0,
        loop: readBoolean(record.loop ?? record.repeat) ?? false,
        cameraKeys,
        tracks
    };
}

// Predicate used by the dashboard/sidebar for a stable "film" badge. Only raw
// source metadata decides this; load state and snapshots never relabel a model.
export function isCutsceneModel(model: { cutscene: CatalogCutscene | null }): boolean {
    return model.cutscene !== null;
}

// First non-empty string at any of the supplied field names.
function pickString(records: readonly (UnknownRecord | null)[], keys: readonly string[]): string | null {
    for (const record of records) {
        if (!record) continue;
        for (const key of keys) {
            const value = readString(record[key]);
            if (value) return value;
        }
    }
    return null;
}

// First numeric count at any of the supplied field names.
function pickCount(records: readonly (UnknownRecord | null)[], keys: readonly string[]): number | null {
    for (const record of records) {
        if (!record) continue;
        for (const key of keys) {
            const value = readCount(record[key]);
            if (value !== null) return value;
        }
    }
    return null;
}

// Strip leading `../` segments and normalize separators for stable IDs on every
// platform. Glob keys from demo/src look like "../../models/vehicles/car.json";
// absolute Vitest fixture paths also work because we anchor on the last
// `/models/` segment.
export function normalizeModelPath(path: string): string {
    const posix = path.replace(/\\/g, '/');
    const lastModels = posix.lastIndexOf('/models/');
    const relative = posix.startsWith('models/')
        ? posix.slice('models/'.length)
        : lastModels >= 0
          ? posix.slice(lastModels + '/models/'.length)
          : posix.replace(/^(?:\.\.?\/)+/, '').replace(/^\//, '');
    return relative;
}

export function isSchemaSourcePath(path: string): boolean {
    const relative = normalizeModelPath(path);
    return relative.toLowerCase().split('/').pop() === SCHEMA_FILENAME;
}

/**
 * Normalize an asset-manifest glob key to an `assets`-root-relative path.
 * Mirrors `normalizeModelPath`, anchored on the last `/assets/` segment so an
 * absolute Vitest fixture path and Vite's `../../assets/...` key both resolve to
 * `catalog/boombox.json`. Schema/example documents are filtered by filename,
 * never accidentally loaded as catalog rows.
 */
export function normalizeAssetPath(path: string): string {
    const posix = path.replace(/\\/g, '/');
    const lastAssets = posix.lastIndexOf('/assets/');
    if (posix.startsWith('assets/')) return posix.slice('assets/'.length);
    if (lastAssets >= 0) return posix.slice(lastAssets + '/assets/'.length);
    return posix.replace(/^(?:\.\.?\/)+/, '').replace(/^\//, '');
}

// Split raw glob sources into engine models and documentation sources. Keeping
// schema.json separate is required by the engine contract: it is docs, not a
// loadable model.
export function splitSchemaSources(sources: Record<string, string>): {
    models: Record<string, string>;
    schema: Record<string, string>;
} {
    const models: Record<string, string> = {};
    const schema: Record<string, string> = {};
    for (const [path, raw] of Object.entries(sources)) {
        if (typeof raw !== 'string') continue;
        if (isSchemaSourcePath(path)) schema[path] = raw;
        else models[path] = raw;
    }
    return { models, schema };
}

// Humanize a file stem for sources that do not carry a display name.
export function humanizeModelTitle(basename: string): string {
    return basename
        .replace(/\.[^.]+$/, '')
        .replace(/[-_.]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/\b\w/g, (letter) => letter.toUpperCase());
}

// Folder/group label used by the sidebar. Full nested folders are preserved
// ("landscapes / valley"); dots in asset group identifiers become spaces
// ("cinematic.people" -> "CINEMATIC PEOPLE"); the UI styles headings uppercase.
export function catalogGroupLabel(group: string): string {
    return (group === 'uncategorized' ? 'UNCATEGORIZED' : group.replace(/\./g, ' ').replace(/\//g, ' / ')).toUpperCase();
}

// Count vertices from a coordinate array. Flat number arrays are XYZ triples;
// arrays of tuples/objects count one vertex per entry.
function countVertexArray(value: unknown): number | null {
    if (!Array.isArray(value)) return null;
    if (value.length === 0) return 0;
    if (value.every((entry) => typeof entry === 'number')) return Math.floor(value.length / 3);
    return value.length;
}

// Count indices/faces into triangles. An index array is grouped in triples.
function countTriangleArray(value: unknown): number | null {
    if (!Array.isArray(value)) return null;
    if (value.length === 0) return 0;
    if (value.every((entry) => typeof entry === 'number')) return Math.floor(value.length / 3);
    return value.length;
}

// Look inside `geometry`/`mesh` containers because universal models may keep
// arrays there rather than at the object root.
function geometryRecord(record: UnknownRecord | null): UnknownRecord | null {
    if (!record) return null;
    return asRecord(record.geometry) ?? asRecord(record.mesh) ?? null;
}

function nodeVertices(record: UnknownRecord): number | null {
    const geometry = geometryRecord(record);
    const direct =
        pickCount([record, asRecord(record.metrics), asRecord(record.stats)], [
            'vertices',
            'vertex_count',
            'vertexCount'
        ]) ??
        countVertexArray(record.vertices) ??
        countVertexArray(record.positions) ??
        countVertexArray(record.points);
    if (direct !== null) return direct;
    if (!geometry) return null;
    return (
        pickCount([geometry], ['vertices', 'vertex_count', 'vertexCount']) ??
        countVertexArray(geometry.vertices) ??
        countVertexArray(geometry.positions) ??
        countVertexArray(geometry.points)
    );
}

function nodeTriangles(record: UnknownRecord): number | null {
    const geometry = geometryRecord(record);
    const direct =
        pickCount([record, asRecord(record.metrics), asRecord(record.stats)], [
            'triangles',
            'triangle_count',
            'triangleCount',
            'faces',
            'face_count',
            'faceCount'
        ]) ??
        countTriangleArray(record.indices) ??
        countTriangleArray(record.faces) ??
        countTriangleArray(record.triangles);
    if (direct !== null) return direct;
    if (!geometry) return null;
    return (
        pickCount([geometry], ['triangles', 'triangle_count', 'triangleCount', 'faces']) ??
        countTriangleArray(geometry.indices) ??
        countTriangleArray(geometry.faces) ??
        countTriangleArray(geometry.triangles)
    );
}

function nodeParts(record: UnknownRecord): number | null {
    for (const key of ['parts', 'objects', 'nodes', 'meshes']) {
        if (Array.isArray(record[key])) return (record[key] as unknown[]).length;
    }
    return pickCount([record], ['parts', 'part_count', 'partCount']);
}

// Direct child object arrays. Only these recognized keys are traversed so a
// generic `children` array (which may contain non-geometry entities) is not
// counted as parts accidentally.
function childNodes(record: UnknownRecord): UnknownRecord[] {
    for (const key of ['parts', 'objects', 'nodes', 'meshes']) {
        const value = record[key];
        if (Array.isArray(value)) {
            return value.map(asRecord).filter((entry): entry is UnknownRecord => entry !== null);
        }
    }
    return [];
}

// A node that carries its own generated geometry in addition to child parts is
// itself one generated part (the Rust generator emits the root mesh plus each
// child). `geometry` includes procedural kinds such as heightfield, which expose
// no explicit vertex arrays but still produce a root mesh; direct array fields
// cover flat authoring styles. Aggregate count fields (vertex_count, parts) do
// NOT imply root geometry and must not add a phantom part.
function hasOwnGeometry(record: UnknownRecord): boolean {
    if (geometryRecord(record) !== null) return true;
    return ['vertices', 'positions', 'points', 'indices', 'faces', 'triangles'].some((key) =>
        Array.isArray(record[key])
    );
}

// Aggregate a small, explicit stat record. The heuristic: if the root states
// aggregate counts, trust them; otherwise sum direct child objects (one level)
// and fall back to root geometry. A root with BOTH its own geometry and a parts
// array counts itself as one part in addition to its children (tideglass-isle:
// heightfield root + five parts = six generated parts). This avoids
// double-counting nested catalogs while still producing useful numbers for
// simple universal JSON files.
function deriveMetrics(root: UnknownRecord): ModelMetrics | null {
    const rootVertices = nodeVertices(root);
    const rootTriangles = nodeTriangles(root);
    const rootParts = nodeParts(root);
    const children = childNodes(root);

    let vertices = rootVertices ?? 0;
    let triangles = rootTriangles ?? 0;
    if (children.length > 0) {
        if (rootVertices === null) {
            vertices = children.reduce((sum, child) => sum + (nodeVertices(child) ?? 0), 0);
        }
        if (rootTriangles === null) {
            triangles = children.reduce((sum, child) => sum + (nodeTriangles(child) ?? 0), 0);
        }
    }
    // `parts`/`objects` arrays list children only. Add the root itself when it
    // also owns geometry, matching the Rust generator's part count.
    const childPartCount = rootParts ?? children.length;
    const rootPart = children.length > 0 && hasOwnGeometry(root) ? 1 : 0;
    const parts = childPartCount + rootPart;
    const hasEvidence =
        vertices > 0 ||
        triangles > 0 ||
        parts > 0 ||
        rootVertices !== null ||
        rootTriangles !== null ||
        rootParts !== null;
    if (hasEvidence) return { vertices, triangles, parts };

    // Universal cinematic models wrap their actual scene in `root` (or `model`).
    // Procedural geometry exposes no vertex/index arrays, but the nested parts
    // array still gives a useful source estimate; vertex/triangle counts become
    // authoritative once the Rust snapshot arrives.
    const nested = asRecord(root.root) ?? asRecord(root.model);
    if (nested) return deriveMetrics(nested);
    return null;
}

// Parse one raw model source. Invalid JSON never disappears from the catalog:
// it returns a `parseError` plus a humanized filename title, so the producer can
// see which asset is broken and still inspect its raw source.
export function parseModelMetadata(raw: string, fallbackTitle: string): ParsedModelMetadata {
    const fallback = humanizeModelTitle(fallbackTitle);
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        return {
            title: fallback,
            type: 'invalid json',
            description: '',
            sourceName: null,
            sourceId: null,
            metrics: null,
            parseError: message,
            cutscene: null
        };
    }
    const root = asRecord(parsed);
    if (!root) {
        return {
            title: fallback,
            type: 'unknown',
            description: '',
            sourceName: null,
            sourceId: null,
            metrics: null,
            parseError: 'Model source must be a JSON object',
            cutscene: null
        };
    }
    // Common metadata containers. Root values win over nested `model`/`metadata`
    // values by being listed first.
    const containers: (UnknownRecord | null)[] = [
        root,
        asRecord(root.model),
        asRecord(root.metadata),
        asRecord(root.meta),
        asRecord(root.definition)
    ];
    const title =
        pickString(containers, ['title', 'name', 'label', 'display_name', 'displayName']) ?? fallback;
    const sourceName = pickString(containers, ['name', 'title', 'label', 'display_name', 'displayName']);
    const sourceId = pickString(containers, ['id', 'model_id', 'modelId', 'slug']);
    const type =
        pickString(containers, ['type', 'kind', 'category', 'class', 'model_type', 'modelType']) ??
        pickString(containers, ['group']) ??
        'model';
    const description =
        pickString(containers, ['description', 'summary', 'notes', 'comment', 'about']) ?? '';
    return {
        title,
        type,
        description,
        sourceName,
        sourceId,
        metrics: deriveMetrics(root),
        parseError: null,
        cutscene: parseCutsceneMetadata(root, fallback)
    };
}

// ---------------------------------------------------------------- external GLB
// `cinematic.asset/v1` display parsing. This layer deliberately does NOT mirror
// the Rust validator: unknown fields, URI policy, bound ranges and duplicate ids
// stay core-owned so a browser-only catalog can never accept something Rust
// rejects. Here we only extract what the sidebar/inspector shows and stay
// tolerant of missing display fields (the row remains visible).

export interface ParsedAssetMetadata {
    title: string;
    type: string;
    description: string;
    sourceName: string | null;
    sourceId: string | null;
    parseError: string | null;
    asset: CatalogAssetMetadata | null;
}

// Read a finite 3-tuple; anything shorter/non-numeric returns null so display
// formatting can never print NaN.
function readVector3(value: unknown): [number, number, number] | null {
    if (!Array.isArray(value) || value.length < 3) return null;
    const x = readNumberStrict(value[0]);
    const y = readNumberStrict(value[1]);
    const z = readNumberStrict(value[2]);
    return x === null || y === null || z === null ? null : [x, y, z];
}

function readNumberStrict(value: unknown): number | null {
    const numeric =
        typeof value === 'number'
            ? value
            : typeof value === 'string' && value.trim().length > 0
              ? Number(value)
              : Number.NaN;
    return Number.isFinite(numeric) ? numeric : null;
}

function parseAssetTransform(root: UnknownRecord | null): CatalogAssetTransform | null {
    if (!root) return null;
    const transform = asRecord(root.transform);
    const translation = readVector3(transform?.translation) ?? [0, 0, 0];
    const rotationDeg = readVector3(transform?.rotation_deg ?? transform?.rotationDeg) ?? [0, 0, 0];
    const scale = readVector3(transform?.scale) ?? [1, 1, 1];
    return {
        translation,
        rotationDeg,
        scale,
        controllable: readBoolean(root.controllable)
    };
}

function parseAssetProvenance(value: unknown): CatalogAssetProvenance | null {
    const record = asRecord(value);
    if (!record) return null;
    const provenance: CatalogAssetProvenance = {
        license: readString(record.license),
        author: readString(record.author),
        url: readString(record.url),
        attribution: readString(record.attribution)
    };
    return provenance.license || provenance.author || provenance.url || provenance.attribution
        ? provenance
        : null;
}

/**
 * Parse one `cinematic.asset/v1` manifest for catalog display. Invalid JSON gets
 * the same `parseError` treatment as procedural sources (visible row, load
 * disabled); a syntactically valid manifest with bad/missing fields remains
 * loadable so the Rust validator's precise error is surfaced by the load path.
 */
export function parseAssetMetadata(raw: string, fallbackTitle: string): ParsedAssetMetadata {
    const fallback = humanizeModelTitle(fallbackTitle);
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        return {
            title: fallback,
            type: 'invalid json',
            description: '',
            sourceName: null,
            sourceId: null,
            parseError: message,
            asset: null
        };
    }
    const root = asRecord(parsed);
    if (!root) {
        return {
            title: fallback,
            type: 'glb asset',
            description: '',
            sourceName: null,
            sourceId: null,
            parseError: 'Asset manifest must be a JSON object',
            asset: null
        };
    }
    const source = asRecord(root.source);
    const bounds = asRecord(root.bounds);
    const boundsMin = readVector3(bounds?.min);
    const boundsMax = readVector3(bounds?.max);
    const animation = asRecord(source?.animation);
    const eye = asRecord(root.eye);
    return {
        title: readString(root.name) ?? readString(root.title) ?? fallback,
        // The manifest has no free-form type; the format itself is the type.
        type: 'glb asset',
        description: readString(root.description) ?? '',
        sourceName: readString(root.name) ?? readString(root.title),
        sourceId: readString(root.id),
        parseError: null,
        asset: {
            group: readString(root.group),
            uri: readString(source?.uri),
            scene: readCount(source?.scene) ?? 0,
            animation: animation
                ? {
                      clip: readCount(animation.clip) ?? 0,
                      autoplay: readBoolean(animation.autoplay) ?? true,
                      repeat: readBoolean(animation.repeat) ?? true
                  }
                : null,
            bounds:
                boundsMin && boundsMax
                    ? {
                          min: boundsMin,
                          max: boundsMax
                      }
                    : null,
            transform: parseAssetTransform(asRecord(root.root)),
            eyeOffset: readVector3(eye?.offset),
            provenance: parseAssetProvenance(root.provenance)
        }
    };
}

// ---------------------------------------------------------------- assemblies
// `cinematic.assembly/v1` display parsing. Like the asset layer this is a tolerant
// projection for the sidebar/inspector; the Rust resolver is authoritative.

export interface ParsedAssemblyMetadata {
    title: string;
    type: string;
    description: string;
    sourceName: string | null;
    sourceId: string | null;
    parseError: string | null;
    assembly: CatalogAssemblyMetadata | null;
}

function parseAssemblyAnimation(value: unknown): CatalogAssemblyAnimation | null {
    const record = asRecord(value);
    if (!record) return null;
    return {
        clip: readCount(record.clip),
        play: readBoolean(record.play) ?? true,
        repeat: readBoolean(record.repeat) ?? true,
        speed: readNumberStrict(record.speed) ?? 1,
        time: readSeconds(record.time)
    };
}

function parseAssemblyGroups(value: unknown): { name: string; animation: CatalogAssemblyAnimation }[] {
    const record = asRecord(value);
    if (!record) return [];
    const groups: { name: string; animation: CatalogAssemblyAnimation }[] = [];
    for (const [name, state] of Object.entries(record)) {
        const animation = parseAssemblyAnimation(state);
        if (animation) groups.push({ name, animation });
    }
    return groups;
}

function parseAssemblyComponents(value: unknown): CatalogAssemblyComponent[] {
    if (!Array.isArray(value)) return [];
    const components: CatalogAssemblyComponent[] = [];
    for (const entry of value) {
        const record = asRecord(entry);
        if (!record) continue;
        const name = readString(record.name);
        if (!name) continue;
        components.push({
            name,
            asset: readString(record.asset),
            assembly: readString(record.assembly),
            transform: parseAssetTransform(asRecord(record.transform) ? { transform: record.transform } : null) ?? {
                translation: [0, 0, 0],
                rotationDeg: [0, 0, 0],
                scale: [1, 1, 1],
                controllable: null
            },
            animationGroup: readString(record.animation_group ?? record.animationGroup),
            animation: parseAssemblyAnimation(record.animation)
        });
    }
    return components;
}

/**
 * Parse one `cinematic.assembly/v1` manifest for catalog display. Invalid JSON
 * gets the same visible-row/parseError treatment as the other formats; a valid
 * document with bad library references stays loadable so the Rust resolver can
 * report the precise missing id.
 */
export function parseAssemblyMetadata(raw: string, fallbackTitle: string): ParsedAssemblyMetadata {
    const fallback = humanizeModelTitle(fallbackTitle);
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch (cause) {
        const message = cause instanceof Error ? cause.message : String(cause);
        return {
            title: fallback,
            type: 'invalid json',
            description: '',
            sourceName: null,
            sourceId: null,
            parseError: message,
            assembly: null
        };
    }
    const root = asRecord(parsed);
    if (!root) {
        return {
            title: fallback,
            type: 'assembly',
            description: '',
            sourceName: null,
            sourceId: null,
            parseError: 'Assembly manifest must be a JSON object',
            assembly: null
        };
    }
    return {
        title: readString(root.name) ?? readString(root.title) ?? fallback,
        // The manifest has no free-form type; the format itself is the type.
        type: 'assembly',
        description: readString(root.description) ?? '',
        sourceName: readString(root.name) ?? readString(root.title),
        sourceId: readString(root.id),
        parseError: null,
        assembly: {
            group: readString(root.group),
            root: parseAssetTransform(asRecord(root.root)),
            animationGroups: parseAssemblyGroups(root.animation_groups ?? root.animationGroups),
            components: parseAssemblyComponents(root.components)
        }
    };
}

/**
 * Normalize an assembly-manifest glob key to an `assets`-root-relative path
 * (`assemblies/robot.json`), exactly like `normalizeAssetPath` for catalog rows.
 * The catalog id therefore keeps the `assemblies/` prefix while the inspector
 * displays `assets/<relativePath>`.
 */
export function normalizeAssemblyPath(path: string): string {
    const posix = path.replace(/\\/g, '/');
    const lastAssets = posix.lastIndexOf('/assets/');
    if (posix.startsWith('assets/')) return posix.slice('assets/'.length);
    if (lastAssets >= 0) return posix.slice(lastAssets + '/assets/'.length);
    return posix.replace(/^(?:\.\.?\/)+/, '').replace(/^\//, '');
}

// Build assembly catalog rows from raw `assets/assemblies/**` manifest strings.
// Rows are registration-only: loading one registers every library source and then
// calls `load_assembly_json`; no metrics are estimated.
export function createAssemblyCatalog(
    sources: Record<string, string>,
    options: ModelCatalogOptions = {}
): CatalogModel[] {
    const models: CatalogModel[] = [];
    for (const [path, raw] of Object.entries(sources)) {
        if (typeof raw !== 'string' || isSchemaSourcePath(path)) continue;
        const relativePath = normalizeAssemblyPath(path);
        if (options.exclude?.(relativePath)) continue;
        const slash = relativePath.lastIndexOf('/');
        const filename = relativePath.slice(slash + 1);
        const basename = filename.replace(/\.json$/i, '');
        if (!basename || !relativePath.toLowerCase().endsWith('.json')) continue;
        const metadata = parseAssemblyMetadata(raw, basename);
        const id = relativePath.replace(/\.json$/i, '');
        const declaredGroup = metadata.assembly?.group;
        const group =
            declaredGroup !== null && declaredGroup !== undefined ? declaredGroup : ASSEMBLY_CATALOG_GROUP;
        models.push({
            id,
            path,
            relativePath,
            group,
            groupLabel: catalogGroupLabel(group),
            title: metadata.title,
            type: metadata.type,
            description: metadata.description,
            basename,
            raw,
            metrics: null,
            parseError: metadata.parseError,
            sourceName: metadata.sourceName,
            sourceId: metadata.sourceId,
            cutscene: null,
            sourceKind: 'assembly',
            asset: null,
            assembly: metadata.assembly
        });
    }
    return models.sort(compareCatalogModels);
}

// Build external-asset catalog rows from raw `assets/catalog/**` manifest strings.
// A manifest's own schema-valid `group` (dots as word separators) wins; otherwise
// the fixed `technical fixtures` group keeps any uncatalogued probe manifest out of
// the authored families. The shipped tree has no files under `assets/catalog/`, so
// this builder yields no rows today; the real content is the 13 assembly roots plus
// 58 hidden component definitions. Metrics stay null: core does not measure external
// GLBs and counts must never be invented from bounds.
export function createAssetCatalog(
    sources: Record<string, string>,
    options: ModelCatalogOptions = {}
): CatalogModel[] {
    const models: CatalogModel[] = [];
    for (const [path, raw] of Object.entries(sources)) {
        if (typeof raw !== 'string' || isSchemaSourcePath(path)) continue;
        const relativePath = normalizeAssetPath(path);
        if (options.exclude?.(relativePath)) continue;
        const slash = relativePath.lastIndexOf('/');
        const filename = relativePath.slice(slash + 1);
        const basename = filename.replace(/\.json$/i, '');
        if (!basename || !relativePath.toLowerCase().endsWith('.json')) continue;
        const metadata = parseAssetMetadata(raw, basename);
        const id = relativePath.replace(/\.json$/i, '');
        // The legacy `technical-fixtures` identifier has always been displayed as the
        // fixed TECHNICAL FIXTURES group, so keep the established key for it and honor
        // any new group a manifest introduces. No shipped manifest uses it today:
        // `assets/catalog/` is empty and the two fixture GLBs are uncatalogued probes.
        const declaredGroup = metadata.asset?.group;
        const group =
            declaredGroup !== null && declaredGroup !== undefined && declaredGroup !== 'technical-fixtures'
                ? declaredGroup
                : ASSET_CATALOG_GROUP;
        models.push({
            id,
            path,
            relativePath,
            group,
            // Core groups are identifiers (no spaces), so dots render as spaces.
            groupLabel: catalogGroupLabel(group),
            title: metadata.title,
            type: metadata.type,
            description: metadata.description,
            basename,
            raw,
            metrics: null,
            parseError: metadata.parseError,
            sourceName: metadata.sourceName,
            sourceId: metadata.sourceId,
            cutscene: null,
            sourceKind: 'asset',
            asset: metadata.asset,
            assembly: null
        });
    }
    return models.sort(compareCatalogModels);
}

// Shared deterministic catalog order. Group label first (ARCHITECTURE ...,
// TECHNICAL FIXTURES, VEHICLES), then title, then the stable id.
function compareCatalogModels(left: CatalogModel, right: CatalogModel): number {
    return (
        left.groupLabel.localeCompare(right.groupLabel) ||
        left.title.localeCompare(right.title) ||
        left.id.localeCompare(right.id)
    );
}

/**
 * Merge procedural model sources and external asset manifests into the single
 * dashboard catalog. Both source kinds share grouping/sorting/selection/load
 * bookkeeping; only the load call differs (see `sourceKind`). Keeping the two raw
 * globs separate means `models/schema.json`, `assets/schema.json` and the example
 * manifest can never be pulled into a catalog accidentally.
 */
export function createDashboardCatalog(
    modelSources: Record<string, string>,
    assetSources: Record<string, string> = {},
    assemblySources: Record<string, string> = {}
): CatalogModel[] {
    return [
        ...createModelCatalog(modelSources),
        ...createAssetCatalog(assetSources),
        ...createAssemblyCatalog(assemblySources)
    ].sort(compareCatalogModels);
}

// Build the catalog from raw glob sources. Every model remains present even when
// its JSON is malformed; the caller decides whether to feed it to the engine.
export function createModelCatalog(
    sources: Record<string, string>,
    options: ModelCatalogOptions = {}
): CatalogModel[] {
    const models: CatalogModel[] = [];
    for (const [path, raw] of Object.entries(sources)) {
        if (typeof raw !== 'string' || isSchemaSourcePath(path)) continue;
        const relativePath = normalizeModelPath(path);
        if (options.exclude?.(relativePath)) continue;
        const slash = relativePath.lastIndexOf('/');
        const group = slash > 0 ? relativePath.slice(0, slash) : 'uncategorized';
        const filename = relativePath.slice(slash + 1);
        const basename = filename.replace(/\.json$/i, '');
        const metadata = parseModelMetadata(raw, basename);
        const id = `${group === 'uncategorized' ? '' : `${group}/`}${basename}`;
        models.push({
            id,
            path,
            relativePath,
            group,
            groupLabel: catalogGroupLabel(group),
            title: metadata.title,
            type: metadata.type,
            description: metadata.description,
            basename,
            raw,
            metrics: metadata.metrics,
            parseError: metadata.parseError,
            sourceName: metadata.sourceName,
            sourceId: metadata.sourceId,
            cutscene: metadata.cutscene,
            sourceKind: 'model',
            asset: null,
            assembly: null
        });
    }
    return models.sort(compareCatalogModels);
}

// Group sorted catalog entries for the sidebar. Group order is deterministic:
// alphabetical by display label, models retain the catalog sort.
export function groupCatalogModels(models: readonly CatalogModel[]): CatalogGroup[] {
    const groups = new Map<string, CatalogModel[]>();
    for (const model of models) {
        const entries = groups.get(model.group) ?? [];
        entries.push(model);
        groups.set(model.group, entries);
    }
    return [...groups.entries()]
        .map(([key, entries]) => ({ key, label: catalogGroupLabel(key), models: entries }))
        .sort(
            (left, right) =>
                left.label.localeCompare(right.label) || left.key.localeCompare(right.key)
        );
}

// Search across the fields a producer would use: title, source path/id, type,
// folder, and description. Empty query returns all entries unchanged.
export function filterCatalogModels(models: readonly CatalogModel[], query: string): CatalogModel[] {
    const needle = query.trim().toLowerCase();
    if (!needle) return [...models];
    return models.filter((model) =>
        [
            model.title,
            model.id,
            model.relativePath,
            model.type,
            model.group,
            model.groupLabel,
            model.description,
            // External manifest metadata is searchable by its served URI, license,
            // author and the words "glb"/"external"/"fixture" without changing the
            // matching semantics of procedural rows.
            model.asset
                ? `glb external asset fixture ${model.asset.uri ?? ''} ${
                      model.asset.provenance?.author ?? ''
                  } ${model.asset.provenance?.license ?? ''}`
                : '',
            // Assembly rows are searchable by their authored component/library ids
            // and the words "assembly"/"modular" without changing other matching.
            model.assembly
                ? `assembly modular ${model.assembly.components
                      .flatMap((component) => [component.asset ?? '', component.assembly ?? ''])
                      .join(' ')}`
                : '',
            // Film metadata is searchable by its authored name/id plus the words
            // "cutscene"/"film", without changing unrelated model matching.
            model.cutscene
                ? `cutscene film ${model.cutscene.label} ${model.cutscene.name ?? ''} ${model.cutscene.id ?? ''}`
                : ''
        ]
            .join('\n')
            .toLowerCase()
            .includes(needle)
    );
}

// Look up by stable ID, original path, relative path, or (as a last resort) the
// filename stem. The stem fallback is intentionally last: nested folders can
// legitimately contain the same filename.
export function findCatalogModel(
    models: readonly CatalogModel[],
    idOrPath: string
): CatalogModel | undefined {
    const needle = idOrPath.trim();
    if (!needle) return undefined;
    const normalizedModelPath = normalizeModelPath(needle);
    const normalizedAssetPath = normalizeAssetPath(needle);
    const exact = models.find(
        (model) =>
            model.id === needle ||
            model.path === needle ||
            model.relativePath === needle ||
            model.sourceId === needle ||
            model.id === normalizedModelPath ||
            // External/assembly rows display `assets/<relativePath>` in the
            // inspector; accept that spelling as well as the root-relative path.
            ((model.sourceKind === 'asset' || model.sourceKind === 'assembly') &&
                (model.relativePath === normalizedAssetPath ||
                    `assets/${model.relativePath}` === normalizedAssetPath))
    );
    if (exact) return exact;
    return models.find((model) => model.basename === needle);
}

// Sum source-only estimates. The header uses this only before engine counts are
// available; snapshot metrics replace it once models are loaded.
export function sumSourceMetrics(models: readonly CatalogModel[]): ModelMetrics {
    return models.reduce<ModelMetrics>(
        (total, model) => ({
            vertices: total.vertices + (model.metrics?.vertices ?? 0),
            triangles: total.triangles + (model.metrics?.triangles ?? 0),
            parts: total.parts + (model.metrics?.parts ?? 0)
        }),
        { vertices: 0, triangles: 0, parts: 0 }
    );
}

// Normalize an identifier for matching engine IDs against catalog IDs. This is
// deliberately conservative: punctuation becomes separators, case is folded,
// and a trailing `.json` / leading folder path is stripped for basename use.
function matchToken(value: string): string {
    return value
        .trim()
        .toLowerCase()
        .replace(/\.json$/i, '')
        .replace(/[\\/]+/g, '/')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_+|_+$/g, '');
}

function matchCandidates(model: CatalogModel): string[] {
    const idTail = model.id.split('/').pop() ?? model.id;
    return [
        ...new Set(
            [
                model.id,
                idTail,
                model.basename,
                model.title,
                model.sourceName ?? '',
                model.sourceId ?? ''
            ].map(matchToken)
        )
    ].filter((token) => token.length > 0);
}

function entityCandidates(entity: EngineEntity): string[] {
    const idTail = entity.id.split(/[\\/]/).pop() ?? entity.id;
    return [...new Set([entity.id, idTail, entity.name].map(matchToken))].filter(
        (token) => token.length > 0
    );
}

// Reconcile a catalog entry with the engine's selectable entity list. Returns
// null rather than guessing when names do not overlap; the UI then falls back to
// the catalog ID for display but does not pretend the entity is live.
export function matchEntityToModel(
    model: CatalogModel,
    entities: readonly EngineEntity[]
): EngineEntity | null {
    const catalogTokens = matchCandidates(model);
    for (const entity of entities) {
        const tokens = entityCandidates(entity);
        if (tokens.some((token) => catalogTokens.includes(token))) return entity;
    }
    return null;
}

// Same reconciliation for per-model metrics. `EngineModelMetrics` is kept
// separate from entities in the normalized snapshot, so lookup accepts either.
export function matchMetricsToModel(
    model: CatalogModel,
    metrics: readonly EngineModelMetrics[]
): EngineModelMetrics | null {
    const catalogTokens = matchCandidates(model);
    for (const entry of metrics) {
        const idTail = entry.id.split(/[\\/]/).pop() ?? entry.id;
        const tokens = [...new Set([entry.id, idTail, entry.name].map(matchToken))];
        if (tokens.some((token) => catalogTokens.includes(token))) return entry;
    }
    return null;
}
