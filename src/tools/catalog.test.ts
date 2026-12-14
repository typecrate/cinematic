/**
 * Catalog discovery tests: relative path normalization, schema exclusion,
 * tolerant source metadata, deterministic grouping/search and entity matching.
 * Fixtures are inline universal JSON; no files under models/ are required.
 */
import { describe, expect, it } from 'vitest';
import {
    createModelCatalog,
    filterCatalogModels,
    findCatalogModel,
    groupCatalogModels,
    humanizeModelTitle,
    isCutsceneModel,
    matchEntityToModel,
    matchMetricsToModel,
    normalizeModelPath,
    parseCutsceneMetadata,
    parseModelMetadata,
    splitSchemaSources,
    sumSourceMetrics
} from './catalog';
import type { EngineEntity } from './snapshot';

const carRaw = JSON.stringify({
    name: 'Low Poly Car',
    type: 'vehicle',
    description: 'Track-ready coupe',
    objects: [
        { vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], indices: [0, 1, 2] },
        {
            geometry: {
                positions: [[0, 0, 0], [1, 0, 0], [1, 1, 0], [0, 1, 0]],
                indices: [0, 1, 2, 0, 2, 3]
            }
        }
    ]
});

const castleRaw = JSON.stringify({
    title: 'Hill Castle',
    kind: 'architecture',
    summary: 'Stone keep',
    parts: [{ vertices: 6, triangles: 2, parts: [] }],
    vertex_count: 6
});

// Film fixture: the root has the frozen `cutscene` object but its catalog path
// differs from the authored clip id, which must remain the play_cutscene handle.
const filmRaw = JSON.stringify({
    schema: 'cinematic.model/v1',
    id: 'landscape.tidebreak-beach',
    name: 'Tidebreak Beach',
    group: 'landscapes',
    root: {
        parts: [{ name: 'sand', geometry: { kind: 'heightfield', size: [30, 24] } }]
    },
    cutscene: {
        id: 'tidebreak-arrival',
        name: 'Tidebreak Arrival',
        duration: 24.5,
        loop: true,
        camera: [
            { time: 0, position: [0, 4, 10], target: [0, 2, 0] },
            { time: 12, position: [6, 3, 4], target: [0, 1, 0] }
        ],
        tracks: [{ target: 'beach/boat', keys: [] }]
    }
});

const sources: Record<string, string> = {
    '../../models/vehicles/car.json': carRaw,
    '../../models/landscapes/castle.json': castleRaw,
    '../../models/schema.json': '{"$id":"schema"}',
    '/tmp/work/packages/typecrate/cinematic/models/landscapes/broken.json': '{'
};

describe('path and schema helpers', () => {
    it('normalizes relative and absolute model paths to models-root-relative paths', () => {
        expect(normalizeModelPath('../../models/vehicles/car.json')).toBe('vehicles/car.json');
        expect(normalizeModelPath('models/vehicles/car.json')).toBe('vehicles/car.json');
        expect(normalizeModelPath('/srv/app/models/landscapes/valley.json')).toBe(
            'landscapes/valley.json'
        );
        expect(normalizeModelPath('..\\models\\vehicles\\car.json')).toBe('vehicles/car.json');
    });

    it('splits schema.json out of engine sources', () => {
        const split = splitSchemaSources(sources);
        expect(Object.keys(split.schema)).toEqual(['../../models/schema.json']);
        expect(Object.keys(split.models).sort()).toEqual([
            '../../models/landscapes/castle.json',
            '../../models/vehicles/car.json',
            '/tmp/work/packages/typecrate/cinematic/models/landscapes/broken.json'
        ]);
    });

    it('humanizes file stems', () => {
        expect(humanizeModelTitle('low_poly-car')).toBe('Low Poly Car');
    });
});

describe('parseModelMetadata', () => {
    it('extracts display metadata and sums object geometry', () => {
        expect(parseModelMetadata(carRaw, 'car')).toEqual({
            title: 'Low Poly Car',
            type: 'vehicle',
            description: 'Track-ready coupe',
            sourceName: 'Low Poly Car',
            sourceId: null,
            metrics: { vertices: 7, triangles: 3, parts: 2 },
            parseError: null,
            cutscene: null
        });
    });

    it('understands the universal cinematic v1 wrapper and group-as-type', () => {
        const spireRaw = JSON.stringify({
            schema: 'cinematic.model/v1',
            id: 'architecture.relay-spire',
            name: 'Relay Spire',
            group: 'architecture',
            description: 'Procedural relay tower',
            root: {
                parts: [
                    { name: 'plinth', geometry: { kind: 'cuboid', size: [9, 1, 9] } },
                    { name: 'hub', geometry: { kind: 'uv_sphere', radius: 0.6 } }
                ]
            }
        });
        expect(parseModelMetadata(spireRaw, 'relay-spire')).toEqual({
            title: 'Relay Spire',
            type: 'architecture',
            description: 'Procedural relay tower',
            sourceName: 'Relay Spire',
            sourceId: 'architecture.relay-spire',
            metrics: { vertices: 0, triangles: 0, parts: 2 },
            parseError: null,
            cutscene: null
        });
    });

    it('counts a root with its own geometry as part of the generated part total', () => {
        // tideglass-isle shape: heightfield root + five child parts = six parts.
        // The root geometry is procedural (no vertex array), so this specifically
        // guards against deriving parts from the child array alone.
        const tideglassRaw = JSON.stringify({
            schema: 'cinematic.model/v1',
            id: 'landscape.tideglass-isle',
            name: 'Tideglass Isle',
            root: {
                name: 'terrain',
                geometry: { kind: 'heightfield', size: [30, 24], segments: [64, 52] },
                parts: [
                    { name: 'beacon', geometry: { kind: 'cylinder', radius: 0.28, height: 4.6 } },
                    { name: 'crown', geometry: { kind: 'uv_sphere', radius: 0.55 } },
                    { name: 'shard-a', geometry: { kind: 'cuboid', size: [0.95, 3.4, 0.7] } },
                    { name: 'shard-b', geometry: { kind: 'cuboid', size: [0.65, 2.3, 0.55] } },
                    { name: 'shard-c', geometry: { kind: 'cuboid', size: [0.5, 1.7, 0.4] } }
                ]
            }
        });
        expect(parseModelMetadata(tideglassRaw, 'tideglass-isle')).toEqual({
            title: 'Tideglass Isle',
            type: 'model',
            description: '',
            sourceName: 'Tideglass Isle',
            sourceId: 'landscape.tideglass-isle',
            metrics: { vertices: 0, triangles: 0, parts: 6 },
            parseError: null,
            cutscene: null
        });
    });

    it('trusts root aggregate counts when present', () => {
        expect(parseModelMetadata(castleRaw, 'castle')).toEqual({
            title: 'Hill Castle',
            type: 'architecture',
            description: 'Stone keep',
            sourceName: 'Hill Castle',
            sourceId: null,
            metrics: { vertices: 6, triangles: 2, parts: 1 },
            parseError: null,
            cutscene: null
        });
    });

    it('detects authored cutscene id, name, duration, loop and key counts', () => {
        expect(parseModelMetadata(filmRaw, 'tidebreak-beach').cutscene).toEqual({
            id: 'tidebreak-arrival',
            name: 'Tidebreak Arrival',
            label: 'Tidebreak Arrival',
            duration: 24.5,
            loop: true,
            cameraKeys: 2,
            tracks: 1
        });
    });

    it('derives a humanized cutscene label from the authored id tail', () => {
        expect(
            parseCutsceneMetadata(
                { cutscene: { id: 'beach.tidebreak-arrival', duration: 12 } },
                'tidebreak-beach'
            )
        ).toEqual({
            id: 'beach.tidebreak-arrival',
            name: null,
            label: 'Tidebreak Arrival',
            duration: 12,
            loop: false,
            cameraKeys: 0,
            tracks: 0
        });
        expect(parseCutsceneMetadata({ name: 'No cutscene' }, 'plain')).toBeNull();
    });

    it('keeps a malformed source visible with a parse error', () => {
        const parsed = parseModelMetadata('{', 'broken asset');
        expect(parsed.title).toBe('Broken Asset');
        expect(parsed.type).toBe('invalid json');
        expect(parsed.metrics).toBeNull();
        expect(parsed.parseError).toMatch(/JSON/);
    });
});

describe('createModelCatalog', () => {
    const catalog = createModelCatalog(sources);

    it('excludes schema and keeps the malformed model in sorted groups', () => {
        expect(
            catalog.map((model) => ({
                id: model.id,
                title: model.title,
                type: model.type,
                group: model.group,
                groupLabel: model.groupLabel,
                relativePath: model.relativePath,
                basename: model.basename,
                sourceName: model.sourceName,
                sourceId: model.sourceId,
                metrics: model.metrics,
                invalid: model.parseError !== null
            }))
        ).toEqual([
            {
                id: 'landscapes/broken',
                title: 'Broken',
                type: 'invalid json',
                group: 'landscapes',
                groupLabel: 'LANDSCAPES',
                relativePath: 'landscapes/broken.json',
                basename: 'broken',
                sourceName: null,
                sourceId: null,
                metrics: null,
                invalid: true
            },
            {
                id: 'landscapes/castle',
                title: 'Hill Castle',
                type: 'architecture',
                group: 'landscapes',
                groupLabel: 'LANDSCAPES',
                relativePath: 'landscapes/castle.json',
                basename: 'castle',
                sourceName: 'Hill Castle',
                sourceId: null,
                metrics: { vertices: 6, triangles: 2, parts: 1 },
                invalid: false
            },
            {
                id: 'vehicles/car',
                title: 'Low Poly Car',
                type: 'vehicle',
                group: 'vehicles',
                groupLabel: 'VEHICLES',
                relativePath: 'vehicles/car.json',
                basename: 'car',
                sourceName: 'Low Poly Car',
                sourceId: null,
                metrics: { vertices: 7, triangles: 3, parts: 2 },
                invalid: false
            }
        ]);
        expect(catalog[2]?.raw).toBe(carRaw);
    });

    it('groups deterministically and preserves catalog order', () => {
        expect(
            groupCatalogModels(catalog).map((group) => ({
                key: group.key,
                label: group.label,
                ids: group.models.map((model) => model.id)
            }))
        ).toEqual([
            {
                key: 'landscapes',
                label: 'LANDSCAPES',
                ids: ['landscapes/broken', 'landscapes/castle']
            },
            { key: 'vehicles', label: 'VEHICLES', ids: ['vehicles/car'] }
        ]);
    });
});

describe('catalog selectors and matching', () => {
    const catalog = createModelCatalog(sources);

    it('filters by title, type, description and group', () => {
        expect(filterCatalogModels(catalog, 'vehicle').map((model) => model.id)).toEqual([
            'vehicles/car'
        ]);
        expect(filterCatalogModels(catalog, 'stone').map((model) => model.id)).toEqual([
            'landscapes/castle'
        ]);
        expect(filterCatalogModels(catalog, 'landscapes').map((model) => model.id)).toEqual([
            'landscapes/broken',
            'landscapes/castle'
        ]);
        expect(filterCatalogModels(catalog, '  ').map((model) => model.id)).toEqual([
            'landscapes/broken',
            'landscapes/castle',
            'vehicles/car'
        ]);
    });

    it('finds by id, relative path and unique basename', () => {
        expect(findCatalogModel(catalog, 'vehicles/car')?.title).toBe('Low Poly Car');
        expect(findCatalogModel(catalog, 'landscapes/castle.json')?.title).toBe('Hill Castle');
        expect(findCatalogModel(catalog, 'castle')?.id).toBe('landscapes/castle');
        expect(findCatalogModel(catalog, 'missing')).toBeUndefined();
    });

    it('sums source estimates only', () => {
        expect(sumSourceMetrics(catalog)).toEqual({ vertices: 13, triangles: 5, parts: 3 });
    });

    it('exposes cutscene sources through stable metadata, badges and search', () => {
        const filmCatalog = createModelCatalog({
            '../../models/landscapes/tidebreak-beach.json': filmRaw,
            '../../models/vehicles/car.json': carRaw
        });
        const film = findCatalogModel(filmCatalog, 'landscapes/tidebreak-beach');
        if (!film) throw new Error('film fixture missing');
        expect(film.cutscene).toEqual({
            id: 'tidebreak-arrival',
            name: 'Tidebreak Arrival',
            label: 'Tidebreak Arrival',
            duration: 24.5,
            loop: true,
            cameraKeys: 2,
            tracks: 1
        });
        expect(isCutsceneModel(film)).toBe(true);
        expect(isCutsceneModel(findCatalogModel(filmCatalog, 'vehicles/car')!)).toBe(false);
        expect(filterCatalogModels(filmCatalog, 'cutscene').map((model) => model.id)).toEqual([
            'landscapes/tidebreak-beach'
        ]);
        expect(filterCatalogModels(filmCatalog, 'film').map((model) => model.id)).toEqual([
            'landscapes/tidebreak-beach'
        ]);
        expect(filterCatalogModels(filmCatalog, 'tidebreak arrival').map((model) => model.id)).toEqual([
            'landscapes/tidebreak-beach'
        ]);
        expect(filterCatalogModels(filmCatalog, 'tidebreak-arrival').map((model) => model.id)).toEqual([
            'landscapes/tidebreak-beach'
        ]);
    });

    it('reconciles catalog entries with engine entities and metrics', () => {
        const car = findCatalogModel(catalog, 'vehicles/car');
        if (!car) throw new Error('fixture car missing');
        const entities: EngineEntity[] = [
            {
                id: 'car-root',
                name: 'Low Poly Car',
                group: 'vehicles',
                kind: 'vehicle',
                vertices: 7,
                triangles: 3,
                parts: 2,
                position: null,
                controllable: true
            },
            {
                id: 'unrelated',
                name: 'Rock',
                group: 'landscapes',
                kind: 'landscape',
                vertices: 1,
                triangles: 1,
                parts: 1,
                position: null,
                controllable: true
            }
        ];
        expect(matchEntityToModel(car, entities)?.id).toBe('car-root');
        expect(matchEntityToModel(car, [entities[1]!])).toBeNull();
        expect(
            matchMetricsToModel(car, [
                {
                    id: 'vehicles/car',
                    name: 'Car',
                    vertices: 7,
                    triangles: 3,
                    parts: 2,
                    loaded: true,
                    error: null
                }
            ])?.id
        ).toBe('vehicles/car');
    });
});
