/**
 * Safe formatting helpers for JSON source in the dashboard inspector.
 *
 * Prompt injection/XSS is handled by writing strings with `textContent`, never
 * `innerHTML`; these helpers only decide what that text is. Invalid JSON must
 * remain readable, so pretty formatting falls back to the original source
 * instead of hiding the asset.
 */

export type JsonParseResult =
    | { ok: true; value: unknown }
    | { ok: false; error: string };

// Parse without throwing; the error text is suitable for a small status line.
export function parseJsonSafe(raw: string): JsonParseResult {
    try {
        return { ok: true, value: JSON.parse(raw) as unknown };
    } catch (cause) {
        return { ok: false, error: cause instanceof Error ? cause.message : String(cause) };
    }
}

export interface FormattedJsonSource {
    text: string;
    valid: boolean;
    error: string | null;
}

// Pretty-print when valid, otherwise return the raw source untouched. The raw
// string is intentionally not trimmed so line/column context in an editor still
// lines up with the file.
export function formatJsonSource(raw: string, indent: number = 2): FormattedJsonSource {
    const parsed = parseJsonSafe(raw);
    if (!parsed.ok) return { text: raw, valid: false, error: parsed.error };
    try {
        return { text: JSON.stringify(parsed.value, null, indent), valid: true, error: null };
    } catch (cause) {
        return {
            text: raw,
            valid: false,
            error: cause instanceof Error ? cause.message : String(cause)
        };
    }
}

// Stringify arbitrary values (snapshot/state displays) without ever throwing on
// BigInt/circular test doubles. `undefined` mirrors JSON.stringify's top-level
// behavior by rendering the literal token "null".
export function safeJsonStringify(value: unknown, indent: number = 2, fallback: string = '[unserializable]'): string {
    try {
        const text = JSON.stringify(value, null, indent);
        return text === undefined ? 'null' : text;
    } catch {
        return fallback;
    }
}
