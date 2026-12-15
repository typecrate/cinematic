import { defineConfig } from 'vite';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// The tracked browser harness never owns the production wasm or GLB. build.ts
// materializes both into a Temp public directory, then points this config at it.
const root = dirname(fileURLToPath(import.meta.url));
const publicDir = process.env.CHARACTER_AUTHORING_BROWSER_PUBLIC ?? resolve(root, 'public');
const outDir = process.env.CHARACTER_AUTHORING_BROWSER_DIST ?? resolve(root, 'dist');

export default defineConfig({
    root,
    base: './',
    publicDir,
    build: {
        outDir,
        emptyOutDir: true
    }
});
