/**
 * Browser boot for the cinematic dashboard.
 *
 * The raw model glob is intentionally rooted at the package's `models/` folder
 * (not duplicated into demo/): `../../models` from `demo/src` resolves to
 * `packages/typecrate/cinematic/models`. `schema.json` is split out as docs and
 * never sent to `load_model_json`.
 *
 * The generated wasm runtime is built separately and resolved by `loadEngine`
 * under `BASE_URL + pkg/cinematic_engine.js`; no generated files are imported
 * here at build time.
 */

import './styles.css';
import { splitSchemaSources } from '../../src/tools/catalog';
import { loadEngine } from '../../src/tools/engine';
import { mountCinematicDashboard } from './app';

// Eager raw strings keep the catalog available even when the engine fails to
// link. Vite rewrites this glob at build time; schema.json is filtered below.
// Eager catalog is not eager engine loading: app.ts loads only its deterministic
// default source at startup; every other raw string stays an unloaded source.
const rawSources = import.meta.glob('../../models/**/*.json', {
    eager: true,
    query: '?raw',
    import: 'default'
}) as Record<string, string>;

const { models, schema } = splitSchemaSources(rawSources);
const schemaEntry = Object.entries(schema)[0] ?? null;
const container = document.getElementById('app');

if (!(container instanceof HTMLElement)) {
    throw new Error('Cinematic dashboard mount point #app is missing');
}

const dashboard = mountCinematicDashboard(container, {
    sources: models,
    schemaSource: schemaEntry?.[1] ?? null,
    schemaPath: schemaEntry?.[0] ?? 'models/schema.json',
    loadEngine: () => loadEngine()
});

// SPA/HMR teardown: remove timers/listeners, but leave the last static DOM in
// place (the next mount replaces the container contents).
window.addEventListener('pagehide', () => dashboard.dispose(), { once: true });

if (import.meta.hot) {
    import.meta.hot.dispose(() => dashboard.dispose());
}
