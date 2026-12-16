/**
 * Catalog discovery tests: relative path normalization, schema exclusion,
 * tolerant source metadata, deterministic grouping/search and entity matching.
 * Fixtures are inline universal JSON; the shipped-fixture section pins the 13
 * promoted `assets/assemblies` roots and the 58 hidden `assets/library/assets`
 * component definitions (the visible `assets/catalog` channel is empty).
 */
/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import {
    ASSET_CATALOG_GROUP,
    createAssetCatalog,
    createAssemblyCatalog,
    createDashboardCatalog,
    createModelCatalog,
    filterCatalogModels,
    findCatalogModel,
    groupCatalogModels,
    humanizeModelTitle,
    isCutsceneModel,
    matchEntityToModel,
    matchMetricsToModel,
    normalizeAssetPath,
    normalizeModelPath,
    parseAssetMetadata,
    parseCutsceneMetadata,
    parseModelMetadata,
    splitSchemaSources,
    sumSourceMetrics
} from './catalog';
import type { EngineEntity } from './snapshot';
// Shipped manifests, discovered with the same Vite eager raw glob shape the
// dashboard uses. `assets/assemblies` holds the 13 user-facing promoted roots;
// `assets/catalog` is intentionally empty (no visible single-asset rows). These
// globs pin the checked-in ids/URIs/groups instead of only the inline test copy.
const shippedAssemblySources = import.meta.glob('../../assets/assemblies/*.json', {
    eager: true,
    query: '?raw',
    import: 'default'
}) as Record<string, string>;

const shippedAssetSources = import.meta.glob('../../assets/catalog/*.json', {
    eager: true,
    query: '?raw',
    import: 'default'
}) as Record<string, string>;

// Hidden library channel: component GLBs registered as definitions only (no
// catalog row) plus nested definitions (none shipped yet).
const shippedLibraryAssetSources = import.meta.glob('../../assets/library/assets/*.json', {
    eager: true,
    query: '?raw',
    import: 'default'
}) as Record<string, string>;

const shippedLibraryAssemblySources = import.meta.glob('../../assets/library/assemblies/*.json', {
    eager: true,
    query: '?raw',
    import: 'default'
}) as Record<string, string>;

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

// External manifest fixture mirroring assets/catalog/boombox.json (production
// bounds/provenance/root included so the display projection is pinned exactly).
const boomboxManifestRaw = JSON.stringify({
    schema: 'cinematic.asset/v1',
    id: 'fixture.boombox',
    name: 'PBR BoomBox (technical rendering fixture)',
    group: 'technical-fixtures',
    description: 'Technical GLB loader/material fixture.',
    source: { uri: 'assets/fixtures/BoomBox.glb', scene: 0 },
    bounds: {
        min: [-0.009921154, -0.00977163, -0.0100762453],
        max: [0.009921154, 0.00977163, 0.0100762453]
    },
    root: {
        transform: {
            translation: [24.0, 0.23451912, -3.0],
            rotation_deg: [0.0, 0.0, 0.0],
            scale: [24.0, 24.0, 24.0]
        },
        controllable: false
    },
    provenance: {
        license: 'CC0-1.0',
        author: 'Microsoft',
        url: 'https://github.com/KhronosGroup/glTF-Sample-Assets/tree/e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea/Models/BoomBox',
        attribution: 'BoomBox by Microsoft'
    }
});

describe('external asset catalog', () => {
    it('normalizes asset glob keys to assets-root-relative paths', () => {
        expect(normalizeAssetPath('../../assets/catalog/boombox.json')).toBe(
            'catalog/boombox.json'
        );
        expect(normalizeAssetPath('/srv/app/assets/catalog/boombox.json')).toBe(
            'catalog/boombox.json'
        );
        expect(normalizeAssetPath('..\\assets\\catalog\\boombox.json')).toBe(
            'catalog/boombox.json'
        );
    });

    it('parses the manifest display projection with exact bounds/provenance', () => {
        expect(parseAssetMetadata(boomboxManifestRaw, 'boombox')).toEqual({
            title: 'PBR BoomBox (technical rendering fixture)',
            type: 'glb asset',
            description: 'Technical GLB loader/material fixture.',
            sourceName: 'PBR BoomBox (technical rendering fixture)',
            sourceId: 'fixture.boombox',
            parseError: null,
            asset: {
                group: 'technical-fixtures',
                uri: 'assets/fixtures/BoomBox.glb',
                scene: 0,
                animation: null,
                bounds: {
                    min: [-0.009921154, -0.00977163, -0.0100762453],
                    max: [0.009921154, 0.00977163, 0.0100762453]
                },
                transform: {
                    translation: [24.0, 0.23451912, -3.0],
                    rotationDeg: [0.0, 0.0, 0.0],
                    scale: [24.0, 24.0, 24.0],
                    controllable: false
                },
                eyeOffset: null,
                provenance: {
                    license: 'CC0-1.0',
                    author: 'Microsoft',
                    url: 'https://github.com/KhronosGroup/glTF-Sample-Assets/tree/e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea/Models/BoomBox',
                    attribution: 'BoomBox by Microsoft'
                }
            }
        });
        expect(parseAssetMetadata('{', 'broken').parseError).toMatch(/JSON/);
    });

    it('builds technical-fixture rows with no fabricated metrics', () => {
        const assets = createAssetCatalog({
            '../../assets/catalog/boombox.json': boomboxManifestRaw,
            '../../assets/schema.json': '{"$id":"asset schema"}'
        });
        expect(assets).toHaveLength(1);
        const [boombox] = assets;
        expect(boombox).toMatchObject({
            id: 'catalog/boombox',
            relativePath: 'catalog/boombox.json',
            group: ASSET_CATALOG_GROUP,
            groupLabel: 'TECHNICAL FIXTURES',
            title: 'PBR BoomBox (technical rendering fixture)',
            type: 'glb asset',
            basename: 'boombox',
            metrics: null,
            parseError: null,
            sourceName: 'PBR BoomBox (technical rendering fixture)',
            sourceId: 'fixture.boombox',
            cutscene: null,
            sourceKind: 'asset'
        });
        expect(boombox?.raw).toBe(boomboxManifestRaw);
    });

    it('discovers exactly the 13 promoted assembly roots and no visible asset rows', () => {
        // The visible single-asset channel is empty: the 58 component manifests are
        // hidden library definitions, not catalog rows.
        expect(Object.keys(shippedAssetSources)).toEqual([]);
        expect(Object.keys(shippedAssemblySources).sort()).toEqual([
            '../../assets/assemblies/bay-horse.json',
            '../../assets/assemblies/car.json',
            '../../assets/assemblies/donkey.json',
            '../../assets/assemblies/elk.json',
            '../../assets/assemblies/forest-ranger.json',
            '../../assets/assemblies/forest-solduc.json',
            '../../assets/assemblies/grizzly-bear.json',
            '../../assets/assemblies/harbour-warden.json',
            '../../assets/assemblies/herring-gull.json',
            '../../assets/assemblies/landscape-trecime.json',
            '../../assets/assemblies/scarlet-knight.json',
            '../../assets/assemblies/shore-pfeiffer.json',
            '../../assets/assemblies/tank.json'
        ]);
        const shipped = createAssemblyCatalog(shippedAssemblySources);
        expect(
            shipped.map((model) => ({
                id: model.id,
                title: model.title,
                group: model.group,
                groupLabel: model.groupLabel,
                sourceId: model.sourceId,
                relativePath: model.relativePath,
                type: model.type,
                sourceKind: model.sourceKind,
                components: model.assembly?.components.length ?? null,
                metrics: model.metrics,
                parseError: model.parseError,
                cutscene: model.cutscene
            }))
        ).toEqual([
            {
                id: 'assemblies/bay-horse',
                title: 'Bay Horse',
                group: 'cinematic.animals',
                groupLabel: 'CINEMATIC ANIMALS',
                sourceId: 'cinematic.animal.bay-horse.rig',
                relativePath: 'assemblies/bay-horse.json',
                type: 'assembly',
                sourceKind: 'assembly',
                components: 1,
                metrics: null,
                parseError: null,
                cutscene: null
            },
            {
                id: 'assemblies/donkey',
                title: 'Donkey',
                group: 'cinematic.animals',
                groupLabel: 'CINEMATIC ANIMALS',
                sourceId: 'cinematic.animal.donkey.rig',
                relativePath: 'assemblies/donkey.json',
                type: 'assembly',
                sourceKind: 'assembly',
                components: 1,
                metrics: null,
                parseError: null,
                cutscene: null
            },
            {
                id: 'assemblies/elk',
                title: 'Elk (Old Deer Male)',
                group: 'cinematic.animals',
                groupLabel: 'CINEMATIC ANIMALS',
                sourceId: 'cinematic.animal.elk.rig',
                relativePath: 'assemblies/elk.json',
                type: 'assembly',
                sourceKind: 'assembly',
                components: 1,
                metrics: null,
                parseError: null,
                cutscene: null
            },
            {
                id: 'assemblies/grizzly-bear',
                title: 'Grizzly Bear',
                group: 'cinematic.animals',
                groupLabel: 'CINEMATIC ANIMALS',
                sourceId: 'cinematic.animal.grizzly-bear.rig',
                relativePath: 'assemblies/grizzly-bear.json',
                type: 'assembly',
                sourceKind: 'assembly',
                components: 1,
                metrics: null,
                parseError: null,
                cutscene: null
            },
            {
                id: 'assemblies/herring-gull',
                title: 'Herring Gull',
                group: 'cinematic.animals',
                groupLabel: 'CINEMATIC ANIMALS',
                sourceId: 'cinematic.animal.herring-gull.rig',
                relativePath: 'assemblies/herring-gull.json',
                type: 'assembly',
                sourceKind: 'assembly',
                components: 1,
                metrics: null,
                parseError: null,
                cutscene: null
            },
            {
                id: 'assemblies/forest-solduc',
                title: 'Forest — Sol Duc conifer slope',
                group: 'cinematic.environment',
                groupLabel: 'CINEMATIC ENVIRONMENT',
                sourceId: 'cinematic.environment.forest-solduc',
                relativePath: 'assemblies/forest-solduc.json',
                type: 'assembly',
                sourceKind: 'assembly',
                components: 189,
                metrics: null,
                parseError: null,
                cutscene: null
            },
            {
                id: 'assemblies/landscape-trecime',
                title: 'Landscape — Dolomites alpine basin',
                group: 'cinematic.environment',
                groupLabel: 'CINEMATIC ENVIRONMENT',
                sourceId: 'cinematic.environment.landscape-trecime',
                relativePath: 'assemblies/landscape-trecime.json',
                type: 'assembly',
                sourceKind: 'assembly',
                components: 146,
                metrics: null,
                parseError: null,
                cutscene: null
            },
            {
                id: 'assemblies/shore-pfeiffer',
                title: 'Shore — Pfeiffer Beach cliff-backed cove',
                group: 'cinematic.environment',
                groupLabel: 'CINEMATIC ENVIRONMENT',
                sourceId: 'cinematic.environment.shore-pfeiffer',
                relativePath: 'assemblies/shore-pfeiffer.json',
                type: 'assembly',
                sourceKind: 'assembly',
                components: 112,
                metrics: null,
                parseError: null,
                cutscene: null
            },
            {
                id: 'assemblies/forest-ranger',
                title: 'Forest Ranger (modular assembly)',
                group: 'cinematic.people',
                groupLabel: 'CINEMATIC PEOPLE',
                sourceId: 'cinematic.person.forest-ranger',
                relativePath: 'assemblies/forest-ranger.json',
                type: 'assembly',
                sourceKind: 'assembly',
                components: 3,
                metrics: null,
                parseError: null,
                cutscene: null
            },
            {
                id: 'assemblies/harbour-warden',
                title: 'Harbour Warden (modular assembly)',
                group: 'cinematic.people',
                groupLabel: 'CINEMATIC PEOPLE',
                sourceId: 'cinematic.person.harbour-warden',
                relativePath: 'assemblies/harbour-warden.json',
                type: 'assembly',
                sourceKind: 'assembly',
                components: 4,
                metrics: null,
                parseError: null,
                cutscene: null
            },
            {
                id: 'assemblies/scarlet-knight',
                title: 'Scarlet Knight (modular assembly)',
                group: 'cinematic.people',
                groupLabel: 'CINEMATIC PEOPLE',
                sourceId: 'cinematic.person.scarlet-knight',
                relativePath: 'assemblies/scarlet-knight.json',
                type: 'assembly',
                sourceKind: 'assembly',
                components: 4,
                metrics: null,
                parseError: null,
                cutscene: null
            },
            {
                id: 'assemblies/car',
                title: 'E30-style 1980s coupe (modular, de-badged)',
                group: 'vehicles',
                groupLabel: 'VEHICLES',
                sourceId: 'vehicle.car.e30-style',
                relativePath: 'assemblies/car.json',
                type: 'assembly',
                sourceKind: 'assembly',
                components: 5,
                metrics: null,
                parseError: null,
                cutscene: null
            },
            {
                id: 'assemblies/tank',
                title: 'T-34/85-inspired tank (modular running gear, authored)',
                group: 'vehicles',
                groupLabel: 'VEHICLES',
                sourceId: 'vehicle.tank.t34-85-inspired',
                relativePath: 'assemblies/tank.json',
                type: 'assembly',
                sourceKind: 'assembly',
                components: 18,
                metrics: null,
                parseError: null,
                cutscene: null
            }
        ]);
        // Assembly rows are findable by their authored definition id (the engine
        // entity id) as well as by the assets-relative path.
        expect(findCatalogModel(shipped, 'cinematic.person.scarlet-knight')?.id).toBe(
            'assemblies/scarlet-knight'
        );
        expect(findCatalogModel(shipped, 'assets/assemblies/car.json')?.id).toBe('assemblies/car');
    });

    it('groups the shipped assemblies in deterministic sidebar order', () => {
        const shipped = createAssemblyCatalog(shippedAssemblySources);
        expect(
            groupCatalogModels(shipped).map((group) => ({
                key: group.key,
                label: group.label,
                ids: group.models.map((model) => model.id)
            }))
        ).toEqual([
            {
                key: 'cinematic.animals',
                label: 'CINEMATIC ANIMALS',
                ids: [
                    'assemblies/bay-horse',
                    'assemblies/donkey',
                    'assemblies/elk',
                    'assemblies/grizzly-bear',
                    'assemblies/herring-gull'
                ]
            },
            {
                key: 'cinematic.environment',
                label: 'CINEMATIC ENVIRONMENT',
                ids: [
                    'assemblies/forest-solduc',
                    'assemblies/landscape-trecime',
                    'assemblies/shore-pfeiffer'
                ]
            },
            {
                key: 'cinematic.people',
                label: 'CINEMATIC PEOPLE',
                ids: [
                    'assemblies/forest-ranger',
                    'assemblies/harbour-warden',
                    'assemblies/scarlet-knight'
                ]
            },
            {
                key: 'vehicles',
                label: 'VEHICLES',
                ids: ['assemblies/car', 'assemblies/tank']
            }
        ]);
    });

    it('pins the modular component and animation inventory', () => {
        const shipped = createAssemblyCatalog(shippedAssemblySources);
        const byId = new Map(shipped.map((model) => [model.id, model]));
        const groups = (id: string) =>
            byId.get(id)?.assembly?.animationGroups.map((group) => ({
                name: group.name,
                animation: group.animation
            }));
        const components = (id: string) =>
            byId.get(id)?.assembly?.components.map((component) => ({
                name: component.name,
                asset: component.asset,
                assembly: component.assembly,
                animationGroup: component.animationGroup
            }));

        // People: one shared idle group per person; components carry the same clip
        // index so the adapter can phase-synchronize them.
        expect(
            shipped
                .filter((model) => model.group === 'cinematic.people')
                .map((model) => [
                    model.id,
                    model.assembly?.components.length,
                    groups(model.id)
                ])
        ).toEqual([
            [
                'assemblies/forest-ranger',
                3,
                [
                    {
                        name: 'idle',
                        animation: { clip: 0, play: true, repeat: true, speed: 1, time: 0 }
                    }
                ]
            ],
            [
                'assemblies/harbour-warden',
                4,
                [
                    {
                        name: 'idle',
                        animation: { clip: 0, play: true, repeat: true, speed: 1, time: 0 }
                    }
                ]
            ],
            [
                'assemblies/scarlet-knight',
                4,
                [
                    {
                        name: 'idle',
                        animation: { clip: 0, play: true, repeat: true, speed: 1, time: 0 }
                    }
                ]
            ]
        ]);
        expect(components('assemblies/scarlet-knight')).toEqual([
            {
                name: 'head',
                asset: 'cinematic.person.scarlet-knight-head',
                assembly: null,
                animationGroup: 'idle'
            },
            {
                name: 'body',
                asset: 'cinematic.person.scarlet-knight-body',
                assembly: null,
                animationGroup: 'idle'
            },
            {
                name: 'armour',
                asset: 'cinematic.person.scarlet-knight-armour',
                assembly: null,
                animationGroup: 'idle'
            },
            {
                name: 'sword',
                asset: 'cinematic.person.scarlet-knight-sword',
                assembly: null,
                animationGroup: 'idle'
            }
        ]);

        // Animals: one autoplaying idle clip per body, exact authored clip index.
        expect(
            shipped
                .filter((model) => model.group === 'cinematic.animals')
                .map((model) => [model.id, groups(model.id)])
        ).toEqual([
            [
                'assemblies/bay-horse',
                [
                    {
                        name: 'idle',
                        animation: { clip: 2, play: true, repeat: true, speed: 1, time: null }
                    }
                ]
            ],
            [
                'assemblies/donkey',
                [
                    {
                        name: 'idle',
                        animation: { clip: 2, play: true, repeat: true, speed: 1, time: null }
                    }
                ]
            ],
            [
                'assemblies/elk',
                [
                    {
                        name: 'idle',
                        animation: { clip: 1, play: true, repeat: true, speed: 1, time: null }
                    }
                ]
            ],
            [
                'assemblies/grizzly-bear',
                [
                    {
                        name: 'idle',
                        animation: { clip: 0, play: true, repeat: true, speed: 1, time: null }
                    }
                ]
            ],
            [
                'assemblies/herring-gull',
                [
                    {
                        name: 'idle',
                        animation: { clip: 3, play: true, repeat: true, speed: 1, time: null }
                    }
                ]
            ]
        ]);

        // Vehicles: parameter-scrubbed groups (play=false) so the dashboard drives
        // one group at a time.
        expect(groups('assemblies/car')).toEqual([
            {
                name: 'wheel-front-left',
                animation: { clip: 3, play: false, repeat: true, speed: 1, time: null }
            },
            {
                name: 'wheel-front-right',
                animation: { clip: 2, play: false, repeat: true, speed: 1, time: null }
            },
            {
                name: 'wheel-rear-left',
                animation: { clip: 1, play: false, repeat: true, speed: 1, time: null }
            },
            {
                name: 'wheel-rear-right',
                animation: { clip: 0, play: false, repeat: true, speed: 1, time: null }
            }
        ]);
        expect(components('assemblies/car')).toEqual([
            { name: 'body', asset: 'asset.car.body', assembly: null, animationGroup: null },
            {
                name: 'wheel-front-left',
                asset: 'asset.car.wheel',
                assembly: null,
                animationGroup: 'wheel-front-left'
            },
            {
                name: 'wheel-front-right',
                asset: 'asset.car.wheel',
                assembly: null,
                animationGroup: 'wheel-front-right'
            },
            {
                name: 'wheel-rear-left',
                asset: 'asset.car.wheel',
                assembly: null,
                animationGroup: 'wheel-rear-left'
            },
            {
                name: 'wheel-rear-right',
                asset: 'asset.car.wheel',
                assembly: null,
                animationGroup: 'wheel-rear-right'
            }
        ]);
        expect(groups('assemblies/tank')).toEqual([
            {
                name: 'turret',
                animation: { clip: 0, play: false, repeat: true, speed: 1, time: null }
            },
            {
                name: 'road-wheels-left',
                animation: { clip: 1, play: false, repeat: true, speed: 1, time: null }
            },
            {
                name: 'road-wheels-right',
                animation: { clip: 0, play: false, repeat: true, speed: 1, time: null }
            },
            {
                name: 'sprockets-left',
                animation: { clip: 1, play: false, repeat: true, speed: 1, time: null }
            },
            {
                name: 'sprockets-right',
                animation: { clip: 0, play: false, repeat: true, speed: 1, time: null }
            },
            {
                name: 'idlers-left',
                animation: { clip: 1, play: false, repeat: true, speed: 1, time: null }
            },
            {
                name: 'idlers-right',
                animation: { clip: 0, play: false, repeat: true, speed: 1, time: null }
            }
        ]);
        expect(components('assemblies/tank')?.length).toBe(18);
        // Environments are static scenery: no authored animation groups and no
        // per-leaf animation group.
        expect(
            shipped
                .filter((model) => model.group === 'cinematic.environment')
                .map((model) => [
                    model.id,
                    model.assembly?.animationGroups.map((group) => group.name),
                    model.assembly?.components.some((component) => component.animationGroup !== null)
                ])
        ).toEqual([
            ['assemblies/forest-solduc', [], false],
            ['assemblies/landscape-trecime', [], false],
            ['assemblies/shore-pfeiffer', [], false]
        ]);
    });

    it('builds the dashboard catalog from assemblies only (empty visible asset channel)', () => {
        expect(createAssetCatalog(shippedAssetSources)).toEqual([]);
        const dashboard = createDashboardCatalog({}, shippedAssetSources, shippedAssemblySources);
        expect(dashboard.map((model) => [model.id, model.sourceKind])).toEqual([
            ['assemblies/bay-horse', 'assembly'],
            ['assemblies/donkey', 'assembly'],
            ['assemblies/elk', 'assembly'],
            ['assemblies/grizzly-bear', 'assembly'],
            ['assemblies/herring-gull', 'assembly'],
            ['assemblies/forest-solduc', 'assembly'],
            ['assemblies/landscape-trecime', 'assembly'],
            ['assemblies/shore-pfeiffer', 'assembly'],
            ['assemblies/forest-ranger', 'assembly'],
            ['assemblies/harbour-warden', 'assembly'],
            ['assemblies/scarlet-knight', 'assembly'],
            ['assemblies/car', 'assembly'],
            ['assemblies/tank', 'assembly']
        ]);
        // Assembly rows never fabricate source geometry estimates.
        expect(sumSourceMetrics(dashboard)).toEqual({ vertices: 0, triangles: 0, parts: 0 });
    });

    it('ships 58 hidden component definitions that are never catalog rows', () => {
        expect(Object.keys(shippedLibraryAssemblySources)).toEqual([]);
        expect(Object.keys(shippedLibraryAssetSources)).toHaveLength(58);
        interface LibraryManifest {
            schema: string;
            id: string;
            group: string;
            name: string;
            source: { uri: string };
        }
        const manifests = Object.values(shippedLibraryAssetSources).map(
            (raw) => JSON.parse(raw) as LibraryManifest
        );
        expect(manifests.every((manifest) => manifest.schema === 'cinematic.asset/v1')).toBe(true);
        const ids = manifests.map((manifest) => manifest.id);
        expect(new Set(ids).size).toBe(58);
        const uris = manifests.map((manifest) => manifest.source.uri);
        expect(new Set(uris).size).toBe(58);
        const familyCounts = manifests.reduce<Record<string, number>>((counts, manifest) => {
            const family = manifest.source.uri.split('/')[1] ?? '<missing>';
            counts[family] = (counts[family] ?? 0) + 1;
            return counts;
        }, {});
        expect(familyCounts).toEqual({
            animals: 5,
            environments: 34,
            people: 11,
            vehicles: 8
        });
        expect(
            manifests
                .filter((manifest) => manifest.group === 'cinematic.people')
                .map((manifest) => manifest.id)
                .sort()
        ).toEqual([
            'cinematic.person.forest-ranger-armour',
            'cinematic.person.forest-ranger-body',
            'cinematic.person.forest-ranger-head',
            'cinematic.person.harbour-warden-armour',
            'cinematic.person.harbour-warden-body',
            'cinematic.person.harbour-warden-head',
            'cinematic.person.harbour-warden-sword',
            'cinematic.person.scarlet-knight-armour',
            'cinematic.person.scarlet-knight-body',
            'cinematic.person.scarlet-knight-head',
            'cinematic.person.scarlet-knight-sword'
        ]);
        const dashboard = createDashboardCatalog({}, shippedAssetSources, shippedAssemblySources);
        const visibleIds = new Set(
            dashboard.flatMap((model) => [model.id, model.sourceId].filter((value): value is string => value !== null))
        );
        expect(ids.filter((id) => visibleIds.has(id))).toEqual([]);
    });

    it('keeps the fixtures fallback group when a manifest declares no group', () => {
        const rows = createAssetCatalog({ '../../assets/catalog/boombox.json': boomboxManifestRaw });
        expect(rows.map((model) => ({ group: model.group, label: model.groupLabel }))).toEqual([
            { group: ASSET_CATALOG_GROUP, label: 'TECHNICAL FIXTURES' }
        ]);
    });

    it('merges asset rows into one sorted catalog and keeps startup procedural', () => {
        const dashboardCatalog = createDashboardCatalog(
            {
                '../../models/vehicles/car.json': carRaw,
                '../../models/architecture/relay.json': JSON.stringify({
                    name: 'Relay Spire',
                    group: 'architecture'
                })
            },
            {
                '../../assets/catalog/boombox.json': boomboxManifestRaw,
                'assets/catalog/rigged-figure.json': JSON.stringify({
                    schema: 'cinematic.asset/v1',
                    id: 'fixture.rigged-figure',
                    name: 'Rigged Figure (technical rendering fixture)',
                    group: 'technical-fixtures',
                    source: {
                        uri: 'assets/fixtures/RiggedFigure.glb',
                        scene: 0,
                        animation: { clip: 0, autoplay: true, repeat: true }
                    },
                    bounds: { min: [-1, 0, -1], max: [1, 2, 1] },
                    root: { transform: {}, controllable: false }
                })
            }
        );
        expect(dashboardCatalog.map((model) => model.id)).toEqual([
            'architecture/relay',
            'catalog/boombox',
            'catalog/rigged-figure',
            'vehicles/car'
        ]);
        expect(groupCatalogModels(dashboardCatalog).map((group) => group.key)).toEqual([
            'architecture',
            ASSET_CATALOG_GROUP,
            'vehicles'
        ]);
        // External entries are searchable by URI/author and by the format words.
        expect(filterCatalogModels(dashboardCatalog, 'boom').map((model) => model.id)).toEqual([
            'catalog/boombox'
        ]);
        expect(filterCatalogModels(dashboardCatalog, 'microsoft').map((model) => model.id)).toEqual([
            'catalog/boombox'
        ]);
        expect(filterCatalogModels(dashboardCatalog, 'glb').map((model) => model.id)).toEqual([
            'catalog/boombox',
            'catalog/rigged-figure'
        ]);
        expect(findCatalogModel(dashboardCatalog, 'assets/catalog/boombox.json')?.id).toBe(
            'catalog/boombox'
        );
        expect(findCatalogModel(dashboardCatalog, 'fixture.rigged-figure')?.id).toBe(
            'catalog/rigged-figure'
        );
        // Source metrics never include external rows.
        expect(sumSourceMetrics(dashboardCatalog)).toEqual({ vertices: 7, triangles: 3, parts: 2 });
    });
});
