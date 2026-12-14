/**
 * Safe JSON display tests: valid source is pretty-printed exactly, invalid
 * source is preserved verbatim, and arbitrary values never throw serialization.
 */
import { describe, expect, it } from 'vitest';
import { formatJsonSource, parseJsonSafe, safeJsonStringify } from './json';

describe('formatJsonSource', () => {
    it('pretty-prints valid JSON with two spaces by default', () => {
        expect(formatJsonSource('{"name":"car","parts":[1,2]}')).toEqual({
            text: '{\n  "name": "car",\n  "parts": [\n    1,\n    2\n  ]\n}',
            valid: true,
            error: null
        });
    });

    it('returns invalid source unchanged', () => {
        const formatted = formatJsonSource('{"name":', 4);
        expect(formatted.text).toBe('{"name":');
        expect(formatted.valid).toBe(false);
        expect(formatted.error).toMatch(/JSON/);
    });
});

describe('parseJsonSafe', () => {
    it('returns parsed values or an error without throwing', () => {
        expect(parseJsonSafe('{"ok":true}')).toEqual({ ok: true, value: { ok: true } });
        const failure = parseJsonSafe('{');
        expect(failure.ok).toBe(false);
        if (!failure.ok) expect(failure.error).toMatch(/JSON/);
    });
});

describe('safeJsonStringify', () => {
    it('serializes values and falls back for circular/bigint input', () => {
        expect(safeJsonStringify({ a: 1 })).toBe('{\n  "a": 1\n}');
        expect(safeJsonStringify(undefined)).toBe('null');
        const circular: Record<string, unknown> = {};
        circular.self = circular;
        expect(safeJsonStringify(circular)).toBe('[unserializable]');
        expect(safeJsonStringify(1n)).toBe('[unserializable]');
    });
});
