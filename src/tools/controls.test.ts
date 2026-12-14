/**
 * Pure input/camera logic tests. The engine adapter is exercised with recording
 * doubles only; no wasm or canvas is created.
 */
import { describe, expect, it } from 'vitest';
import {
    controlHint,
    createEngineInputFeed,
    cycleCameraView,
    isEditableTarget,
    isMovementKey,
    movementForPressedKeys,
    normalizeWheelZoom
} from './controls';

describe('camera cycling', () => {
    it('cycles orbit -> follow -> pov -> orbit', () => {
        expect(cycleCameraView('orbit')).toBe('follow');
        expect(cycleCameraView('follow')).toBe('pov');
        expect(cycleCameraView('pov')).toBe('orbit');
    });
});

describe('movement math', () => {
    it('maps WASD to x/z and cancels opposing keys', () => {
        expect(movementForPressedKeys([])).toEqual({ x: 0, z: 0 });
        expect(movementForPressedKeys(['KeyW'])).toEqual({ x: 0, z: 1 });
        expect(movementForPressedKeys(['KeyS'])).toEqual({ x: 0, z: -1 });
        expect(movementForPressedKeys(['KeyA'])).toEqual({ x: -1, z: 0 });
        expect(movementForPressedKeys(['KeyD'])).toEqual({ x: 1, z: 0 });
        expect(movementForPressedKeys(['KeyW', 'KeyD'])).toEqual({ x: 1, z: 1 });
        expect(movementForPressedKeys(['KeyW', 'KeyS', 'KeyA', 'KeyD'])).toEqual({ x: 0, z: 0 });
    });

    it('recognizes only movement keys', () => {
        expect(isMovementKey('KeyW')).toBe(true);
        expect(isMovementKey('KeyD')).toBe(true);
        expect(isMovementKey('KeyV')).toBe(false);
        expect(isMovementKey('Escape')).toBe(false);
    });

    it('normalizes wheel direction', () => {
        expect(normalizeWheelZoom(-120)).toBe(1);
        expect(normalizeWheelZoom(120)).toBe(-1);
        expect(normalizeWheelZoom(0)).toBe(0);
        expect(normalizeWheelZoom(Number.NaN)).toBe(0);
    });
});

describe('editable target detection', () => {
    it('ignores typing targets but not buttons/window', () => {
        const input = document.createElement('input');
        const textarea = document.createElement('textarea');
        const select = document.createElement('select');
        const editable = document.createElement('div');
        editable.setAttribute('contenteditable', 'true');
        const button = document.createElement('button');
        expect(isEditableTarget(input)).toBe(true);
        expect(isEditableTarget(textarea)).toBe(true);
        expect(isEditableTarget(select)).toBe(true);
        expect(isEditableTarget(editable)).toBe(true);
        expect(isEditableTarget(button)).toBe(false);
        expect(isEditableTarget(window)).toBe(false);
        expect(isEditableTarget(null)).toBe(false);
    });
});

describe('engine input feed', () => {
    it('prefers the raw key feed and releases tracked keys on reset', () => {
        const calls: [string, boolean][] = [];
        const feed = createEngineInputFeed({
            key: (code, pressed) => calls.push([code, pressed])
        });
        expect(feed.mode).toBe('key');
        expect(feed.handleKey('KeyW', true)).toBe(true);
        expect(feed.handleKey('KeyV', true)).toBe(false);
        expect(feed.handleKey('KeyA', true)).toBe(true);
        expect(feed.handleKey('KeyA', false)).toBe(true);
        feed.reset();
        expect(calls).toEqual([
            ['KeyW', true],
            ['KeyA', true],
            ['KeyA', false],
            ['KeyW', false]
        ]);
    });

    it('falls back to movement vectors and zeroes on reset', () => {
        const calls: [number, number][] = [];
        const feed = createEngineInputFeed({
            movement: (x, z) => calls.push([x, z])
        });
        expect(feed.mode).toBe('movement');
        expect(feed.handleKey('KeyW', true)).toBe(true);
        expect(feed.handleKey('KeyD', true)).toBe(true);
        expect(feed.handleKey('KeyW', false)).toBe(true);
        expect(feed.handleKey('Escape', true)).toBe(false);
        feed.reset();
        expect(calls).toEqual([
            [0, 1],
            [1, 1],
            [1, 0],
            [0, 0]
        ]);
    });

    it('falls back to set_movement forward/strafe/turn and zeroes all axes on reset', () => {
        // The real generated wasm class exports set_movement(forward, strafe, turn)
        // and no movement(x, z) alias. Pin the exact Rust-facing mapping.
        const calls: [number, number, number][] = [];
        const feed = createEngineInputFeed({
            set_movement: (forward, strafe, turn) => calls.push([forward, strafe, turn])
        });
        expect(feed.mode).toBe('movement');
        expect(feed.handleKey('KeyW', true)).toBe(true);
        expect(feed.handleKey('KeyD', true)).toBe(true);
        expect(feed.handleKey('KeyW', false)).toBe(true);
        expect(feed.handleKey('Escape', true)).toBe(false);
        feed.reset();
        expect(calls).toEqual([
            [1, 0, 0],
            [1, 1, 0],
            [0, 1, 0],
            [0, 0, 0]
        ]);
    });

    it('reports no feed when the engine has neither optional method', () => {
        const feed = createEngineInputFeed({});
        expect(feed.mode).toBe('none');
        expect(feed.handleKey('KeyW', true)).toBe(false);
        expect(feed.handleKey('KeyW', false)).toBe(false);
        feed.reset();
    });
});

describe('control hint', () => {
    it('never promises movement in static mode', () => {
        expect(controlHint({ live: false, controlled: false, feed: 'key' })).toBe(
            'Static preview · catalog and source remain browsable'
        );
    });

    it('matches available keyboard feed and control state', () => {
        expect(controlHint({ live: true, controlled: false, feed: 'key' })).toBe(
            'Drag to orbit · Wheel to zoom · WASD after taking control'
        );
        expect(controlHint({ live: true, controlled: false, feed: 'movement' })).toBe(
            'Drag to orbit · Wheel to zoom · WASD after taking control'
        );
        expect(controlHint({ live: true, controlled: false, feed: 'none' })).toBe(
            'Drag to orbit · Wheel to zoom · keyboard feed unavailable'
        );
        expect(controlHint({ live: true, controlled: true, feed: 'key' })).toBe(
            'W/S move · A/D turn/strafe · V views · Esc release'
        );
        expect(controlHint({ live: true, controlled: true, feed: 'movement' })).toBe(
            'W/S move · A/D strafe · V views · Esc release'
        );
        expect(controlHint({ live: true, controlled: true, feed: 'none' })).toBe(
            'keyboard feed unavailable · V views · Esc release'
        );
    });
});
