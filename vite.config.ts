/**
 * Vite app config for the standalone cinematic dashboard.
 *
 * - root demo/: the app lives under demo/ (index.html + src/).
 * - publicDir ../public: generated wasm-bindgen output is expected at
 *   public/pkg/cinematic_engine.js (+ *_bg.wasm) and is served at `<base>pkg/...`.
 *   The TypeScript build never creates or imports those files.
 * - build.outDir ../dist: allowed app build output for this package.
 * - base './': GitHub Pages project paths and local static serving both resolve
 *   the wasm URL against the document base; loadEngine joins BASE_URL + pkg/.
 */
import { defineConfig } from 'vite';

export default defineConfig({
    root: 'demo',
    base: './',
    publicDir: '../public',
    build: {
        outDir: '../dist',
        emptyOutDir: true,
        target: 'es2022'
    }
});
