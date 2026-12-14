/**
 * @typecrate/cinematic — browser-facing TypeScript surface.
 *
 * Source-only package: consumers import `.ts`; the Rust wasm glue is generated
 * separately and is never re-exported here. Importing this entry has no side
 * effects (loadEngine only touches wasm when called).
 */

export * from './tools';
