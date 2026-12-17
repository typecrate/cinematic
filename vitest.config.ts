/**
 * Scoped Vitest config for the cinematic package.
 *
 * happy-dom is sufficient: the dashboard is plain DOM and tests inject fake engine
 * objects, so no real WebAssembly/WebGL is touched. Tests import vitest
 * explicitly (globals disabled) to keep ambient type pollution out of the
 * published source.
 */
import { defineConfig } from 'vitest/config';
import { fileURLToPath } from 'node:url';

export default defineConfig({
    test: {
        setupFiles: [fileURLToPath(new URL('../../../vitest.setup.ts', import.meta.url))],
        environment: 'happy-dom',
        globals: false,
        include: ['src/**/*.test.ts', 'demo/src/**/*.test.ts'],
        exclude: ['**/node_modules/**', '**/Temp/**', '**/dist/**'],
        restoreMocks: true
    }
});
