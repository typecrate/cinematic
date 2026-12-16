/**
 * `cinematic.assembly/v1` TypeScript surface: tolerant source parsing, catalog
 * row construction, snapshot normalization for assembly/components/clips/measured
 * metrics, and the optional wasm capability seam. All fixtures are inline; the
 * Rust resolver remains authoritative for validation/resolution.
 */
import { describe, expect, it } from 'vitest';
import {
    ASSEMBLY_CATALOG_GROUP,
    createAssemblyCatalog,
    createDashboardCatalog,
    findCatalogModel,
    normalizeAssemblyPath,
    parseAssemblyMetadata
} from './catalog';
import {
    ASSEMBLY_LOADER_REBUILD_MESSAGE,
    hasAssemblyLoader
} from './engine';
import {
    normalizeAssembly,
    normalizeAssemblyAnimation,
    normalizeAssemblyComponent,
    normalizeMeasuredMetrics,
    normalizeSnapshot
} from './snapshot';

const assemblyRaw = JSON.stringify({
    schema: 'cinematic.assembly/v1',
    id: 'robot.full',
    name: 'Robot Full',
    group: 'cinematic.robots',
    description: 'Modular test robot',
    root: {
        transform: {
            translation: [10, 0, 0],
            rotation_deg: [0, 90, 0],
            scale: [2, 2, 2]
        }
    },
    animation_groups: {
        idle: { clip: 1, play: true, repeat: true, speed: 2, time: 0.5 }
    },
    components: [
        { name: 'torso', asset: 'library.body' },
        {
            name: 'wheels',
            assembly: 'robot.wheels',
            transform: { translation: [0, 0, 3] }
        },
        {
            name: 'head',
            asset: 'library.head',
            animation_group: 'idle'
        }
    ]
});

describe('assembly source parsing', () => {
    it('parses the authored projection exactly', () => {
        const parsed = parseAssemblyMetadata(assemblyRaw, 'robot');
        expect(parsed.parseError).toBeNull();
        expect(parsed.title).toBe('Robot Full');
        expect(parsed.type).toBe('assembly');
        expect(parsed.description).toBe('Modular test robot');
        expect(parsed.sourceName).toBe('Robot Full');
        expect(parsed.sourceId).toBe('robot.full');
        expect(parsed.assembly).toEqual({
            group: 'cinematic.robots',
            root: {
                translation: [10, 0, 0],
                rotationDeg: [0, 90, 0],
                scale: [2, 2, 2],
                controllable: null
            },
            animationGroups: [
                {
                    name: 'idle',
                    animation: { clip: 1, play: true, repeat: true, speed: 2, time: 0.5 }
                }
            ],
            components: [
                {
                    name: 'torso',
                    asset: 'library.body',
                    assembly: null,
                    transform: {
                        translation: [0, 0, 0],
                        rotationDeg: [0, 0, 0],
                        scale: [1, 1, 1],
                        controllable: null
                    },
                    animationGroup: null,
                    animation: null
                },
                {
                    name: 'wheels',
                    asset: null,
                    assembly: 'robot.wheels',
                    transform: {
                        translation: [0, 0, 3],
                        rotationDeg: [0, 0, 0],
                        scale: [1, 1, 1],
                        controllable: null
                    },
                    animationGroup: null,
                    animation: null
                },
                {
                    name: 'head',
                    asset: 'library.head',
                    assembly: null,
                    transform: {
                        translation: [0, 0, 0],
                        rotationDeg: [0, 0, 0],
                        scale: [1, 1, 1],
                        controllable: null
                    },
                    animationGroup: 'idle',
                    animation: null
                }
            ]
        });
    });

    it('keeps malformed JSON visible as a parse error row', () => {
        const parsed = parseAssemblyMetadata('{oops', 'broken-robot');
        expect(parsed.title).toBe('Broken Robot');
        expect(parsed.type).toBe('invalid json');
        expect(parsed.assembly).toBeNull();
        expect(parsed.parseError).not.toBeNull();
    });

    it('builds registration-only catalog rows with the declared group', () => {
        const rows = createAssemblyCatalog({
            '../../assets/assemblies/robot.json': assemblyRaw
        });
        expect(rows).toHaveLength(1);
        const row = rows[0]!;
        expect(row.id).toBe('assemblies/robot');
        expect(row.relativePath).toBe('assemblies/robot.json');
        expect(row.sourceKind).toBe('assembly');
        expect(row.group).toBe('cinematic.robots');
        expect(row.groupLabel).toBe('CINEMATIC ROBOTS');
        expect(row.type).toBe('assembly');
        expect(row.metrics).toBeNull();
        expect(row.asset).toBeNull();
        expect(row.assembly?.components).toHaveLength(3);
        expect(findCatalogModel(rows, 'assets/assemblies/robot.json')).toBe(row);
        expect(findCatalogModel(rows, 'robot.full')).toBe(row);
    });

    it('falls back to the assemblies group and normalizes asset-relative paths', () => {
        const minimal = JSON.stringify({
            schema: 'cinematic.assembly/v1',
            id: 'plain',
            name: 'Plain',
            components: []
        });
        const rows = createAssemblyCatalog({
            '/tmp/work/assets/assemblies/sub/plain.json': minimal
        });
        expect(rows[0]?.id).toBe('assemblies/sub/plain');
        expect(rows[0]?.group).toBe(ASSEMBLY_CATALOG_GROUP);
        expect(rows[0]?.groupLabel).toBe('ASSEMBLIES');
        expect(normalizeAssemblyPath('assets/assemblies/sub/plain.json')).toBe(
            'assemblies/sub/plain.json'
        );
        expect(normalizeAssemblyPath('../../assets/assemblies/sub/plain.json')).toBe(
            'assemblies/sub/plain.json'
        );
    });

    it('merges model, asset and assembly rows into one sorted catalog', () => {
        const model = JSON.stringify({
            schema: 'cinematic.model/v1',
            id: 'architecture.relay',
            name: 'Relay',
            group: 'architecture',
            root: { geometry: { kind: 'cuboid', size: [1, 1, 1] } }
        });
        const asset = JSON.stringify({
            schema: 'cinematic.asset/v1',
            id: 'library.arm',
            name: 'Arm',
            source: { uri: 'assets/fixtures/BoomBox.glb' },
            bounds: { min: [0, 0, 0], max: [1, 1, 1] },
            root: {}
        });
        const catalog = createDashboardCatalog(
            { '../../models/architecture/relay.json': model },
            { '../../assets/catalog/arm.json': asset },
            { '../../assets/assemblies/robot.json': assemblyRaw }
        );
        expect(catalog.map((entry) => entry.sourceKind)).toEqual([
            'model',
            'assembly',
            'asset'
        ]);
    });
});

describe('assembly snapshot normalization', () => {
    it('normalizes components, desired animation and measured metrics', () => {
        const assembly = normalizeAssembly({
            definitionId: 'robot.full',
            generation: 4,
            status: 'pending',
            componentCount: 2,
            measured: {
                vertices: 120,
                triangles: 60,
                images: 3,
                textureBytes: 4096
            },
            components: [
                {
                    key: 'torso',
                    assetId: 'library.body',
                    uri: 'assets/people/body.glb',
                    status: 'ready',
                    warning: 'animation clip 3 is missing from assets/people/body.glb',
                    animation: {
                        clip: 1,
                        play: true,
                        repeat: true,
                        speed: 2,
                        time: 0.5,
                        generation: 3
                    },
                    measured: {
                        vertices: 100,
                        triangles: 50,
                        images: 2,
                        textureBytes: 3000
                    }
                },
                {
                    key: 'head',
                    assetId: 'library.head',
                    uri: 'assets/people/head.glb',
                    group: 'idle',
                    status: 'failed',
                    error: 'head failed',
                    warning: null,
                    animation: {
                        clip: null,
                        play: false,
                        repeat: false,
                        speed: 1,
                        time: null,
                        generation: 0
                    }
                }
            ]
        });
        expect(assembly).toEqual({
            definitionId: 'robot.full',
            generation: 4,
            status: 'pending',
            componentCount: 2,
            clips: [1],
            measured: {
                vertices: 120,
                triangles: 60,
                images: 3,
                textureBytes: 4096
            },
            components: [
                {
                    key: 'torso',
                    assetId: 'library.body',
                    uri: 'assets/people/body.glb',
                    group: null,
                    status: 'ready',
                    error: null,
                    warning: 'animation clip 3 is missing from assets/people/body.glb',
                    animation: {
                        clip: 1,
                        play: true,
                        repeat: true,
                        speed: 2,
                        time: 0.5,
                        generation: 3
                    },
                    measured: {
                        vertices: 100,
                        triangles: 50,
                        images: 2,
                        textureBytes: 3000
                    }
                },
                {
                    key: 'head',
                    assetId: 'library.head',
                    uri: 'assets/people/head.glb',
                    group: 'idle',
                    status: 'failed',
                    error: 'head failed',
                    warning: null,
                    animation: {
                        clip: null,
                        play: false,
                        repeat: false,
                        speed: 1,
                        time: null,
                        generation: 0
                    },
                    measured: null
                }
            ]
        });
    });

    it('omits malformed assembly rows and keeps legacy snapshots unchanged', () => {
        const snapshot = normalizeSnapshot({
            status: 'running',
            entities: [
                { id: 'model.a', name: 'A', assembly: { status: 'ready' } },
                { id: 'model.b', name: 'B' }
            ]
        });
        expect(snapshot.entities[0]).not.toHaveProperty('assembly');
        expect(snapshot.entities[1]).not.toHaveProperty('assembly');
        expect(snapshot.entities[1]).not.toHaveProperty('asset');
    });

    it('normalizes non-terminal warning text and keeps it distinct from errors', () => {
        const component = normalizeAssemblyComponent({
            key: 'arm',
            status: 'ready',
            warning: 'animation clip 2 is missing from assets/fixtures/BoomBox.glb',
            animation: { clip: 0 }
        });
        expect(component).toEqual({
            key: 'arm',
            assetId: '',
            uri: '',
            group: null,
            status: 'ready',
            error: null,
            warning: 'animation clip 2 is missing from assets/fixtures/BoomBox.glb',
            animation: {
                clip: 0,
                play: true,
                repeat: true,
                speed: 1,
                time: null,
                generation: 0
            },
            measured: null
        });
        // A healthy row has an explicit null (never undefined) so callers can rely on
        // the field without optional chaining.
        expect(normalizeAssemblyComponent({ key: 'leg' })?.warning).toBeNull();
        expect(normalizeAssemblyComponent({ key: 'leg' })?.error).toBeNull();
    });

    it('normalizes the default animation flags and measured metrics precisely', () => {
        expect(normalizeAssemblyAnimation({})).toEqual({
            clip: null,
            play: true,
            repeat: true,
            speed: 1,
            time: null,
            generation: 0
        });
        expect(normalizeMeasuredMetrics({ vertices: 5, triangles: 3 })).toEqual({
            vertices: 5,
            triangles: 3,
            images: 0,
            textureBytes: 0
        });
        expect(normalizeMeasuredMetrics({})).toBeNull();
    });
});

describe('assembly engine seam', () => {
    it('requires all four optional methods and exposes the rebuild message', () => {
        expect(hasAssemblyLoader(null)).toBe(false);
        expect(
            hasAssemblyLoader({
                register_asset_library_json() {},
                register_assembly_library_json() {},
                load_assembly_json() {},
                animation_command_json() {}
            })
        ).toBe(true);
        expect(
            hasAssemblyLoader({
                register_asset_library_json() {},
                register_assembly_library_json() {},
                load_assembly_json() {}
            })
        ).toBe(false);
        expect(ASSEMBLY_LOADER_REBUILD_MESSAGE).toBe(
            'Rebuild the engine for assembly loading'
        );
    });
});
