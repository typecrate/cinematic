/**
 * Browser boot for the cinematic dashboard.
 *
 * Five eager raw globs keep the catalog available without wasm:
 * - `../../models/**` → procedural `cinematic.model/v1` sources;
 * - `../../assets/catalog/**` → external `cinematic.asset/v1` manifests;
 * - `../../assets/assemblies/**` → user-facing `cinematic.assembly/v1` rows;
 * - `../../assets/library/assets/**` → hidden `cinematic.asset/v1` definitions;
 * - `../../assets/library/assemblies/**` → hidden nested
 *   `cinematic.assembly/v1` definitions.
 * The two library globs are registration-only: `app.ts` feeds them to the core
 * library registry and never merges them into the sidebar/catalog. The shipped
 * tree holds the 58 promoted component GLBs (`library/assets`) and no nested
 * `library/assemblies` documents yet; an empty glob simply yields no matches,
 * exactly like a missing directory. `models/schema.json` is split out as docs and
 * never fed to the engine; the asset-specific globs are rooted at their own
 * directories, so `assets/schema.json` and `assets/example.asset.json` cannot
 * become rows.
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
// link. Vite rewrites these globs at build time. Eager catalog is not eager
// engine loading: app.ts loads only its deterministic default source at startup;
// every other raw string stays an unloaded source.
const rawSources = import.meta.glob('../../models/**/*.json', {
    eager: true,
    query: '?raw',
    import: 'default'
}) as Record<string, string>;

const rawAssetSources = import.meta.glob('../../assets/catalog/**/*.json', {
    eager: true,
    query: '?raw',
    import: 'default'
}) as Record<string, string>;

const rawAssemblySources = import.meta.glob('../../assets/assemblies/**/*.json', {
    eager: true,
    query: '?raw',
    import: 'default'
}) as Record<string, string>;

// Hidden library channel: these documents are registered with the core library
// registry by the dashboard and never become sidebar rows. `library/assets` holds
// the 58 promoted component manifests; `library/assemblies` is empty until a
// nested definition is authored, and an empty glob yields no matches.
const rawLibraryAssetSources = import.meta.glob('../../assets/library/assets/**/*.json', {
    eager: true,
    query: '?raw',
    import: 'default'
}) as Record<string, string>;

const rawLibraryAssemblySources = import.meta.glob('../../assets/library/assemblies/**/*.json', {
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
    assetSources: rawAssetSources,
    assemblySources: rawAssemblySources,
    libraryAssetSources: rawLibraryAssetSources,
    libraryAssemblySources: rawLibraryAssemblySources,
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
