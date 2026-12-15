/**
 * Catalog discovery tests: relative path normalization, schema exclusion,
 * tolerant source metadata, deterministic grouping/search and entity matching.
 * Fixtures are inline universal JSON; no files under models/ are required.
 */
/// <reference types="vite/client" />
import { describe, expect, it } from 'vitest';
import {
    ASSET_CATALOG_GROUP,
    createAssetCatalog,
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
// dashboard uses. This pins the checked-in ids/URIs/bounds/provenance instead of
// only the inline test copy.
const shippedAssetSources = import.meta.glob('../../assets/catalog/*.json', {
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

    it('discovers the six shipped manifests from the real catalog files', () => {
        expect(Object.keys(shippedAssetSources).sort()).toEqual([
            '../../assets/catalog/boombox.json',
            '../../assets/catalog/rigged-figure.json',
            '../../assets/catalog/scarlet-knight-armour.json',
            '../../assets/catalog/scarlet-knight-body.json',
            '../../assets/catalog/scarlet-knight-head.json',
            '../../assets/catalog/scarlet-knight.json'
        ]);
        const shipped = createAssetCatalog(shippedAssetSources);
        expect(
            shipped.map((model) => ({
                id: model.id,
                group: model.group,
                groupLabel: model.groupLabel,
                title: model.title,
                sourceId: model.sourceId,
                uri: model.asset?.uri,
                metrics: model.metrics,
                parseError: model.parseError,
                license: model.asset?.provenance?.license,
                author: model.asset?.provenance?.author
            }))
        ).toEqual([
            {
                id: 'catalog/scarlet-knight',
                group: 'cinematic.people',
                groupLabel: 'CINEMATIC PEOPLE',
                title: 'Scarlet Knight (cinematic GLB)',
                sourceId: 'cinematic.person.scarlet-knight',
                uri: 'assets/people/scarlet-knight.glb',
                metrics: null,
                parseError: null,
                license: 'CC0-1.0',
                author: 'MakeHuman/MPFB base (CC0), ambientCG + Poly Haven materials (CC0), generated armour'
            },
            {
                id: 'catalog/scarlet-knight-armour',
                group: 'cinematic.people',
                groupLabel: 'CINEMATIC PEOPLE',
                title: 'Scarlet Knight Armour (inspect-only component)',
                sourceId: 'cinematic.person.scarlet-knight-armour',
                uri: 'assets/people/scarlet-knight-armour.glb',
                metrics: null,
                parseError: null,
                license: 'CC0-1.0',
                author: 'Generated plate (this pipeline), ambientCG Metal009 (Lennart Demes, CC0), ambientCG Leather026 (CC0)'
            },
            {
                id: 'catalog/scarlet-knight-body',
                group: 'cinematic.people',
                groupLabel: 'CINEMATIC PEOPLE',
                title: 'Scarlet Knight Body (inspect-only component)',
                sourceId: 'cinematic.person.scarlet-knight-body',
                uri: 'assets/people/scarlet-knight-body.glb',
                metrics: null,
                parseError: null,
                license: 'CC0-1.0',
                author: 'MakeHuman/MPFB base (CC0), Poly Haven terlenka and ambientCG Leather026 (CC0)'
            },
            {
                id: 'catalog/scarlet-knight-head',
                group: 'cinematic.people',
                groupLabel: 'CINEMATIC PEOPLE',
                title: 'Scarlet Knight Head (inspect-only component)',
                sourceId: 'cinematic.person.scarlet-knight-head',
                uri: 'assets/people/scarlet-knight-head.glb',
                metrics: null,
                parseError: null,
                license: 'CC0-1.0',
                author: 'MakeHuman/MPFB base (CC0)'
            },
            {
                id: 'catalog/boombox',
                group: ASSET_CATALOG_GROUP,
                groupLabel: 'TECHNICAL FIXTURES',
                title: 'PBR BoomBox (technical rendering fixture)',
                sourceId: 'fixture.boombox',
                uri: 'assets/fixtures/BoomBox.glb',
                metrics: null,
                parseError: null,
                license: 'CC0-1.0',
                author: 'Microsoft'
            },
            {
                id: 'catalog/rigged-figure',
                group: ASSET_CATALOG_GROUP,
                groupLabel: 'TECHNICAL FIXTURES',
                title: 'Rigged Figure (technical rendering fixture)',
                sourceId: 'fixture.rigged-figure',
                uri: 'assets/fixtures/RiggedFigure.glb',
                metrics: null,
                parseError: null,
                license: 'CC-BY-4.0',
                author: 'Cesium'
            }
        ]);
        // Bounds are the declared local GLB AABB (BoomBox fixture is ~0.02 units,
        // not the [0,1] placeholder; RiggedFigure is the full 1.25s skinned-clip
        // envelope: 1.476 units tall, T-pose arm span, feet on y=0). The knight
        // components share one local frame but declare their own partial extents.
        const byId = new Map(shipped.map((model) => [model.id, model]));
        expect(byId.get('catalog/scarlet-knight')?.asset?.bounds).toEqual({
            min: [-0.516708, 0.0, -0.236639],
            max: [0.516708, 1.702515, 0.321311]
        });
        expect(byId.get('catalog/scarlet-knight-armour')?.asset?.bounds).toEqual({
            min: [-0.506444, 0.096395, -0.188056],
            max: [0.506444, 1.473933, 0.260374]
        });
        expect(byId.get('catalog/boombox')?.asset?.bounds).toEqual({
            min: [-0.009921154, -0.00977163, -0.0100762453],
            max: [0.009921154, 0.00977163, 0.0100762453]
        });
        expect(byId.get('catalog/rigged-figure')?.asset?.bounds).toEqual({
            min: [-0.589461, 0.0, -0.13092],
            max: [0.589464, 1.476142, 0.239956]
        });
        expect(byId.get('catalog/rigged-figure')?.asset?.animation).toEqual({
            clip: 0,
            autoplay: true,
            repeat: true
        });
        // The four knight files are one asset set: identical root placement, and
        // only the combined actor is possessable.
        const placements = new Set(
            ['catalog/scarlet-knight', 'catalog/scarlet-knight-armour', 'catalog/scarlet-knight-body', 'catalog/scarlet-knight-head'].map(
                (id) => JSON.stringify(byId.get(id)?.asset?.transform?.translation)
            )
        );
        expect([...placements]).toEqual([JSON.stringify([29.0, 0.0, 6.0])]);
        expect(byId.get('catalog/scarlet-knight')?.asset?.transform?.controllable).toBe(true);
        for (const id of [
            'catalog/scarlet-knight-armour',
            'catalog/scarlet-knight-body',
            'catalog/scarlet-knight-head'
        ]) {
            expect(byId.get(id)?.asset?.transform?.controllable).toBe(false);
        }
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
