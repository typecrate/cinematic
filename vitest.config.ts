/**
 * Scoped Vitest config for the cinematic package.
 *
 * jsdom is sufficient: the dashboard is plain DOM and tests inject fake engine
 * objects, so no real WebAssembly/WebGL is touched. Tests import vitest
 * explicitly (globals disabled) to keep ambient type pollution out of the
 * published source.
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
    test: {
        environment: 'jsdom',
        globals: false,
        include: ['src/**/*.test.ts', 'demo/src/**/*.test.ts'],
        exclude: ['**/node_modules/**', '**/Temp/**', '**/dist/**'],
        restoreMocks: true
    }
});
