/**
 * Reusable keyboard/camera/pointer math for the cinematic dashboard.
 *
 * No DOM construction lives here: these are pure helpers plus a thin adapter
 * around the engine's optional movement feed. Keeping this independent makes the
 * input contract testable without wasm and lets other browser clients reuse the
 * exact behavior.
 *
 * Agreed feed convention (Rust may implement any of these optional methods):
 * - `key(code, pressed)`: raw KeyboardEvent.code, engine owns WASD semantics.
 * - `movement(x, z)`: x > 0 strafes right (KeyD), z > 0 moves forward (KeyW),
 *   both typically in the range -1..1. The engine applies speed/delta time.
 * - `set_movement(forward, strafe, turn)`: persistent analog axes in [-1,1].
 *   This is the method the REAL generated wasm exports today (see
 *   crates/wasm/src/lib.rs); `movement` remains an accepted compatibility alias.
 * The dashboard only ever feeds W/S (forward) and A/D (strafe) through these
 * methods. ArrowLeft/ArrowRight and Q/E turning is a native winit feature: it
 * reaches the engine only when the canvas itself has focus, and the dashboard
 * does not synthesize turn input. If no feed exists, keyboard movement is
 * unavailable and the UI must not promise WASD. V/Esc are dashboard shortcuts
 * (view cycle/release), not engine feeds.
 */

import type { CinematicEngineApi } from './engine';
import { normalizeCameraView, type CameraView } from './snapshot';

// UI cycle order is fixed by the product contract.
export const CAMERA_VIEW_CYCLE: readonly CameraView[] = ['orbit', 'follow', 'pov'];

// Keys owned by movement input. V and Escape are handled by the dashboard itself.
export const MOVEMENT_KEY_CODES = ['KeyW', 'KeyA', 'KeyS', 'KeyD'] as const;
export type MovementKeyCode = (typeof MOVEMENT_KEY_CODES)[number];

export interface MovementVector {
    x: number;
    z: number;
}

export type EngineInputMode = 'key' | 'movement' | 'none';

export interface EngineInputFeed {
    mode: EngineInputMode;
    /** Feed one key transition. Returns true when the key belongs to movement. */
    handleKey(code: string, pressed: boolean): boolean;
    /** Release all tracked movement keys (e.g. on Esc/blur/dispose). */
    reset(): void;
}

// Predictable view cycle used by the V shortcut and by repeated clicks if we
// ever support them: orbit -> follow -> pov -> orbit.
export function cycleCameraView(current: CameraView): CameraView {
    const index = CAMERA_VIEW_CYCLE.indexOf(normalizeCameraView(current));
    return CAMERA_VIEW_CYCLE[(index + 1) % CAMERA_VIEW_CYCLE.length] ?? 'orbit';
}

export function isMovementKey(code: string): code is MovementKeyCode {
    return (MOVEMENT_KEY_CODES as readonly string[]).includes(code);
}

// Convert a set of pressed movement keys into the engine feed vector. W/S are
// positive/negative Z; D/A are positive/negative X. Opposing keys cancel. We do
// not normalize diagonals: the engine is expected to normalize its own input so
// speed limits/acceleration are applied in one place.
export function movementForPressedKeys(pressed: Iterable<string>): MovementVector {
    const keys = pressed instanceof Set ? pressed : new Set(pressed);
    let x = 0;
    let z = 0;
    if (keys.has('KeyD')) x += 1;
    if (keys.has('KeyA')) x -= 1;
    if (keys.has('KeyW')) z += 1;
    if (keys.has('KeyS')) z -= 1;
    return { x, z };
}

// Wheel up (negative deltaY) should zoom in. The engine receives a small signed
// amount; using a sign instead of raw pixels keeps trackpad/wheel behavior sane
// across devices. Zero deltas are ignored.
export function normalizeWheelZoom(deltaY: number): number {
    if (!Number.isFinite(deltaY) || deltaY === 0) return 0;
    return deltaY < 0 ? 1 : -1;
}

// Detect whether focus is inside a text-entry control. Global shortcuts must not
// steal keys from the model search field or future source editing.
export function isEditableTarget(target: EventTarget | null): boolean {
    if (!target || typeof Element === 'undefined' || !(target instanceof Element)) return false;
    const element = target as HTMLElement;
    const tag = element.tagName.toLowerCase();
    if (tag === 'input' || tag === 'textarea' || tag === 'select') return true;
    if (element.isContentEditable) return true;
    return element.closest('[contenteditable=""],[contenteditable="true"]') !== null;
}

// Build the engine feed adapter. Prefer `key` because it preserves raw press/
// release semantics and lets Rust decide turn-vs-strafe; then the `movement`
// compatibility alias; finally the real generated wasm's `set_movement` method,
// whose third (turn) axis the dashboard leaves at zero because browser turn keys
// remain native-canvas-only (documented in the module header).
export function createEngineInputFeed(
    engine: Pick<CinematicEngineApi, 'key' | 'movement' | 'set_movement'>
): EngineInputFeed {
    if (typeof engine.key === 'function') {
        const pressed = new Set<string>();
        return {
            mode: 'key',
            handleKey(code, isPressed) {
                if (!isMovementKey(code)) return false;
                if (isPressed) pressed.add(code);
                else pressed.delete(code);
                engine.key?.(code, isPressed);
                return true;
            },
            reset() {
                for (const code of [...pressed]) {
                    pressed.delete(code);
                    engine.key?.(code, false);
                }
            }
        };
    }
    if (typeof engine.movement === 'function') {
        const pressed = new Set<string>();
        const send = () => {
            const vector = movementForPressedKeys(pressed);
            engine.movement?.(vector.x, vector.z);
        };
        return {
            mode: 'movement',
            handleKey(code, isPressed) {
                if (!isMovementKey(code)) return false;
                if (isPressed) pressed.add(code);
                else pressed.delete(code);
                send();
                return true;
            },
            reset() {
                pressed.clear();
                send();
            }
        };
    }
    // The generated wasm class exports set_movement(forward, strafe, turn), not
    // movement(x, z). It is surfaced through the same `movement` UI mode (and hint)
    // as the compatibility alias. Reuse the same W/S/A/D vector so the mapping is
    // identical: W => (1,0,0), W+D => (1,1,0), W released while D remains =>
    // (0,1,0), and reset/blur/control-end => (0,0,0). Turn is always zero: this
    // adapter only forwards the four dashboard movement keys.
    if (typeof engine.set_movement === 'function') {
        const pressed = new Set<string>();
        const send = () => {
            const vector = movementForPressedKeys(pressed);
            engine.set_movement?.(vector.z, vector.x, 0);
        };
        return {
            mode: 'movement',
            handleKey(code, isPressed) {
                if (!isMovementKey(code)) return false;
                if (isPressed) pressed.add(code);
                else pressed.delete(code);
                send();
                return true;
            },
            reset() {
                pressed.clear();
                send();
            }
        };
    }
    return {
        mode: 'none',
        handleKey: () => false,
        reset: () => undefined
    };
}

export interface ControlHintOptions {
    /** Engine runtime is live. Static mode never promises engine interactions. */
    live: boolean;
    /** Snapshot says an entity is under control (controlled_id present). */
    controlled: boolean;
    feed: EngineInputMode;
}

// Instruction line rendered below the canvas. Only mention a shortcut when the
// dashboard/engine actually implements it. Static mode is explicitly marked.
export function controlHint({ live, controlled, feed }: ControlHintOptions): string {
    if (!live) return 'Static preview · catalog and source remain browsable';
    if (controlled) {
        const parts: string[] = [];
        if (feed === 'key') parts.push('W/S move · A/D turn/strafe');
        if (feed === 'movement') parts.push('W/S move · A/D strafe');
        if (feed === 'none') parts.push('keyboard feed unavailable');
        parts.push('V views · Esc release');
        return parts.join(' · ');
    }
    const parts = ['Drag to orbit', 'Wheel to zoom'];
    if (feed === 'none') parts.push('keyboard feed unavailable');
    else parts.push('WASD after taking control');
    return parts.join(' · ');
}
