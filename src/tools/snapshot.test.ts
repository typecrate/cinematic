/**
 * Deterministic normalization tests. The expected values pin the tolerant
 * camelCase/snake_case behavior the dashboard relies on while the Rust snapshot
 * shape evolves.
 */
import { describe, expect, it } from 'vitest';
import {
    createEmptySnapshot,
    createIdleCutscene,
    normalizeCameraView,
    normalizeCutscene,
    normalizeCutsceneStatus,
    normalizeSnapshot,
    parseLoadSummary,
    parseSnapshotJson
} from './snapshot';

describe('normalizeSnapshot', () => {
    it('normalizes a complete camel/snake snapshot without losing fields', () => {
        const snapshot = normalizeSnapshot({
            ready: true,
            status_message: 'Scene ready',
            entities: [
                {
                    id: 'vehicles/car',
                    name: 'Coupe',
                    group: 'vehicles',
                    type: 'vehicle',
                    vertices: 120,
                    triangles: 40,
                    parts: 3,
                    transform: { translation: { x: 1, y: 2.5, z: -3 } }
                }
            ],
            models: [
                {
                    id: 'vehicles/car',
                    name: 'Coupe',
                    metrics: { vertices: 120, triangles: 40, parts: 3 },
                    status: 'loaded'
                }
            ],
            selected_id: 'vehicles/car',
            controlled_id: 'vehicles/car',
            view: 'chase',
            position: { x: 1, y: 2.5, z: -3 },
            state: { mode: 'drive', speed: 2 }
        });

        expect(snapshot).toEqual({
            ready: true,
            status: 'Scene ready',
            error: null,
            entities: [
                {
                    id: 'vehicles/car',
                    name: 'Coupe',
                    group: 'vehicles',
                    kind: 'vehicle',
                    vertices: 120,
                    triangles: 40,
                    parts: 3,
                    position: { x: 1, y: 2.5, z: -3 },
                    controllable: true
                }
            ],
            models: [
                {
                    id: 'vehicles/car',
                    name: 'Coupe',
                    vertices: 120,
                    triangles: 40,
                    parts: 3,
                    loaded: true,
                    error: null
                }
            ],
            selectedId: 'vehicles/car',
            controlledId: 'vehicles/car',
            cameraView: 'follow',
            position: { x: 1, y: 2.5, z: -3 },
            state: '{"mode":"drive","speed":2}',
            cutscene: createIdleCutscene()
        });
    });

    it('uses model records as entities when no entity list is reported', () => {
        const snapshot = normalizeSnapshot({
            status: 'ready',
            catalog: {
                models: [
                    {
                        model_id: 'landscapes/valley',
                        name: 'Valley',
                        vertex_count: 90,
                        triangle_count: 30
                    }
                ]
            }
        });

        expect(snapshot).toEqual({
            ready: true,
            status: 'ready',
            error: null,
            entities: [
                {
                    id: 'landscapes/valley',
                    name: 'Valley',
                    group: '',
                    kind: '',
                    vertices: 90,
                    triangles: 30,
                    parts: 0,
                    position: null,
                    controllable: true
                }
            ],
            models: [
                {
                    id: 'landscapes/valley',
                    name: 'Valley',
                    vertices: 90,
                    triangles: 30,
                    parts: 0,
                    loaded: null,
                    error: null
                }
            ],
            selectedId: null,
            controlledId: null,
            cameraView: 'orbit',
            position: null,
            state: null,
            cutscene: createIdleCutscene()
        });
    });

    it('returns safe defaults for an empty/malformed object', () => {
        expect(normalizeSnapshot({})).toEqual(createEmptySnapshot());
        expect(normalizeSnapshot(null)).toEqual(createEmptySnapshot());
    });

    it('threads the entity controllable flag and defaults legacy snapshots to true', () => {
        const snapshot = normalizeSnapshot({
            entities: [
                { id: 'people.scarlet-knight-head', controllable: false },
                { id: 'people.scarlet-knight', controllable: true },
                { id: 'legacy.entity' },
                { id: 'alias.entity', can_control: 'false' }
            ]
        });
        expect(snapshot.entities.map((entity) => [entity.id, entity.controllable])).toEqual([
            ['people.scarlet-knight-head', false],
            ['people.scarlet-knight', true],
            ['legacy.entity', true],
            ['alias.entity', false]
        ]);
    });

    it('joins error arrays and derives controlled position from entities', () => {
        const snapshot = normalizeSnapshot({
            errors: ['WebGL context lost', { message: 'Retry failed' }],
            controlled_id: 'castle',
            entities: [
                {
                    entity_id: 'castle',
                    title: 'Castle',
                    position: [4, 0, -2],
                    metrics: { triangles: '12', vertices: 8, parts: 2 }
                }
            ],
            camera: { mode: 'first_person' }
        });

        expect(snapshot.error).toBe('WebGL context lost; Retry failed');
        expect(snapshot.ready).toBe(false);
        expect(snapshot.entities).toEqual([
            {
                id: 'castle',
                name: 'Castle',
                group: '',
                kind: '',
                vertices: 8,
                triangles: 12,
                parts: 2,
                position: { x: 4, y: 0, z: -2 },
                controllable: true
            }
        ]);
        expect(snapshot.cameraView).toBe('pov');
        expect(snapshot.position).toEqual({ x: 4, y: 0, z: -2 });
    });
});

describe('cutscene snapshot', () => {
    it('normalizes the frozen camelCase cutscene object exactly', () => {
        expect(
            normalizeSnapshot({
                ready: true,
                cutscene: {
                    id: 'tidebreak-arrival',
                    status: 'playing',
                    time: 3.25,
                    duration: 24.5,
                    cameraActive: true,
                    unresolvedTargets: ['beach/boat', { id: 'dock/figure' }]
                }
            }).cutscene
        ).toEqual({
            id: 'tidebreak-arrival',
            status: 'playing',
            time: 3.25,
            duration: 24.5,
            cameraActive: true,
            unresolvedTargets: ['beach/boat', 'dock/figure']
        });
    });

    it('accepts snake_case fields and a cutscene_state container', () => {
        expect(
            normalizeSnapshot({
                cutscene_state: {
                    id: 'tidebreak-arrival',
                    status: 'PAUSED',
                    current_time: '7.5',
                    duration_seconds: '20',
                    camera_active: 'true',
                    unresolved_targets: [{ name: 'beach/boat' }]
                }
            }).cutscene
        ).toEqual({
            id: 'tidebreak-arrival',
            status: 'paused',
            time: 7.5,
            duration: 20,
            cameraActive: true,
            unresolvedTargets: ['beach/boat']
        });
    });

    it('defaults a legacy snapshot without a cutscene object to idle', () => {
        expect(normalizeSnapshot({ ready: true, status: 'ready' }).cutscene).toEqual(
            createIdleCutscene()
        );
    });

    it('maps unknown statuses to idle and clamps invalid timings to zero', () => {
        expect(
            normalizeCutscene({
                id: 'clip',
                status: 'buffering',
                time: -4,
                duration: 'not-a-number',
                unresolvedTargets: []
            })
        ).toEqual({
            id: 'clip',
            status: 'idle',
            time: 0,
            duration: 0,
            cameraActive: false,
            unresolvedTargets: []
        });
    });

    it.each([
        ['playing', 'playing'],
        ['Play', 'playing'],
        ['paused', 'paused'],
        ['Paused ', 'paused'],
        ['completed', 'completed'],
        ['finished', 'completed'],
        ['idle', 'idle'],
        ['whatever', 'idle']
    ] as const)('maps cutscene status %s to %s', (input, expected) => {
        expect(normalizeCutsceneStatus(input)).toBe(expected);
        expect(normalizeCutsceneStatus({ state: input })).toBe(expected);
    });
});

describe('camera view aliases', () => {
    it.each([
        ['orbit', 'orbit'],
        ['free', 'orbit'],
        ['chase', 'follow'],
        ['third_person', 'follow'],
        ['First Person', 'pov'],
        ['fps', 'pov'],
        ['unknown', 'orbit']
    ] as const)('maps %s to %s', (input, expected) => {
        expect(normalizeCameraView(input)).toBe(expected);
    });

    it('accepts camera objects and an explicit fallback', () => {
        expect(normalizeCameraView({ mode: 'chase' })).toBe('follow');
        expect(normalizeCameraView(undefined, 'follow')).toBe('follow');
    });
});

describe('parseSnapshotJson', () => {
    it('throws a descriptive error for an empty snapshot', () => {
        expect(() => parseSnapshotJson('')).toThrowError('Engine snapshot was empty');
    });

    it('throws a descriptive error for invalid JSON', () => {
        expect(() => parseSnapshotJson('{')).toThrowError(/Engine snapshot is not valid JSON/);
    });

    it('parses valid JSON through the same normalizer', () => {
        expect(parseSnapshotJson('{"status":"ready","camera_view":"orbit"}')).toEqual({
            ...createEmptySnapshot(),
            ready: true,
            status: 'ready'
        });
    });
});

describe('parseLoadSummary', () => {
    it('parses metrics and ids from a JSON summary', () => {
        expect(
            parseLoadSummary(
                '{"ok":true,"model_id":"car","message":"Loaded Car","metrics":{"vertices":12,"triangles":4,"parts":2}}'
            )
        ).toEqual({
            ok: true,
            id: 'car',
            message: 'Loaded Car',
            vertices: 12,
            triangles: 4,
            parts: 2
        });
    });

    it('treats a plain-text summary as a successful message', () => {
        expect(parseLoadSummary('generated 4 parts')).toEqual({
            ok: true,
            id: null,
            message: 'generated 4 parts',
            vertices: 0,
            triangles: 0,
            parts: 0
        });
    });

    it('reports an error object as a failed load', () => {
        expect(parseLoadSummary('{"error":"bad geometry"}')).toEqual({
            ok: false,
            id: null,
            message: 'bad geometry',
            vertices: 0,
            triangles: 0,
            parts: 0
        });
    });

    it('treats an empty summary as success with no message', () => {
        expect(parseLoadSummary('')).toEqual({
            ok: true,
            id: null,
            message: '',
            vertices: 0,
            triangles: 0,
            parts: 0
        });
    });
});
