# Cinematic Engine External Assets (`cinematic.asset/v1`)

`cinematic.asset/v1` describes **external GLB content** (high-resolution scanned or
authored people, landscapes, PBR props) in a renderer-neutral way. It is the
counterpart to the procedural `cinematic.model/v1` format in
[`../models/README.md`](../models/README.md): both end up in the same catalog and use
the same selection/possession/cutscene/camera math, but only the model format
guarantees core-generated meshes.

- JSON Schema: [`schema.json`](./schema.json) (Draft 2020-12) — structural contract.
- Rust: `crates/core/src/asset.rs` (types/validation/conversion),
  `crates/core/src/engine.rs` (registration + readiness state),
  `crates/core/src/mesh.rs` (`GeneratedModel::asset`).
- Example: [`example.asset.json`](./example.asset.json). It is parsed by
  `crates/core/tests/assets.rs` so the docs cannot drift from the code.
- Dashboard catalog: [`catalog/`](./catalog/). The demo runs a second eager raw
  glob (`assets/catalog/**/*.json`) and merges these manifests into the same
  sidebar as `models/**/*.json`. A manifest's schema-valid `group` decides the
  sidebar group (dots render as spaces: `cinematic.people` → **CINEMATIC
  PEOPLE**); the legacy `technical-fixtures` identifier and manifests without a
  group stay in the fixed **TECHNICAL FIXTURES** group, which sorts after
  ARCHITECTURE/LANDSCAPES/PEOPLE and before VEHICLES, so the default startup
  source remains `architecture/relay-spire`. CINEMATIC PEOPLE sorts after
  ARCHITECTURE and before LANDSCAPES, so it cannot change the startup default
  either.

**What is shipped in this iteration.** Six manifests in `catalog/`:

- `scarlet-knight.json`, `scarlet-knight-head.json`, `scarlet-knight-body.json`,
  `scarlet-knight-armour.json` — the final open-base cinematic GLB knight set
  (group `cinematic.people`, ids `cinematic.person.scarlet-knight*`, served from
  `public/assets/people/`). They are one source scene/rig exported as a combined
  actor plus three inspect-only components; identical root placement
  `(29, 0, 6)`, accurate per-file local bounds, only the combined file
  `controllable:true`. Licences, hashes and limitations:
  `public/assets/people/ATTRIBUTION.md` and `provenance.json`.
- `boombox.json`, `rigged-figure.json` — provisional GLB fixtures served from
  `public/assets/fixtures/` (`BoomBox.glb`, `RiggedFigure.glb`) that prove the
  external-asset pipeline end to end (manifest validation, catalog grouping,
  load/status UI, real renderer fetch). They are not final characters or terrain.

`schema.json` and `example.asset.json` are authoring/test documents and are
deliberately outside the `catalog/` glob, so the dashboard never lists them.

**What the dashboard does.** Checking an external row calls `load_asset_json`
(procedural rows still call `load_model_json`); unchecking always calls
`unload_model` with the exact runtime id from the synchronous load result (the
current wasm facade returns the entity summary; its root `id` is the handle, and
the TypeScript normalizer accepts both shapes). Registration is
`pending`; the row shows `GLB pending`, then the Rust snapshot's additive
`asset.status` drives `GLB ready` or `GLB failed`. A failure is terminal: the card
shows the sanitized adapter error and a **Retry** action that performs the
documented unload + reload. Selection, inspection and the disabled possession
state (`controllable:false`) stay available throughout. External rows show no
vertex/triangle metrics because core/the renderer do not report measured counts
yet; zero metrics must never be read as an empty scene. Inspect shows the served
URI, declared bounds, root placement, animation and provenance (license/author/
URL/attribution) from the manifest.

### Shipped fixture bounds and placement

Both manifests declare the **local-space AABB the engine uses for framing and
pivots** (never the placeholder `[0,1]` box):

- `BoomBox.glb` — the single node applies a 180° Y rotation; the POSITION accessor
  is symmetric, so the static scene AABB is
  `min [-0.009921154, -0.00977163, -0.0100762453]`,
  `max [0.009921154, 0.00977163, 0.0100762453]`. The manifest scales it by 24 and
  places it at `[24, 0.23451912, -3]`, so it sits on the ground at y≈0 with a
  ~0.47-unit height, clear of the people/scene roots.
- `RiggedFigure.glb` — the raw accessors are Z-up (`POSITION` z spans 0…1.45), and
  the scene's `Z_UP` root node converts that to Y-up. The mesh is skinned, so the
  rendered silhouette is not the bind-pose accessor box: the manifest declares the
  **union of the skinned mesh over the full 1.25 s autoplay clip** (all 57 LINEAR
  channels sampled 129 times, 19-joint palette, `Z_UP` scene matrix applied).
  That envelope is
  `min [-0.5894606932, -0.0000000594, -0.1309195599]`,
  `max [0.5894630096, 1.4761413549, 0.2399555521]`; the manifest rounds it
  outward to `min [-0.589461, 0, -0.130920]`,
  `max [0.589464, 1.476142, 0.239956]` (the lower-Y float noise is clamped to the
  y=0 ground plane). This covers both the animated silhouette and the T-pose
  width, unlike the earlier first-keyframe-only box. The Bevy adapter spawns the
  whole glTF scene, so the `Z_UP` node transform is already applied; the manifest
  therefore uses identity rotation and places the figure upright at `[24, 0, 3]`.
  No second axis conversion is authored.

Both roots are `controllable:false` (inspect/select/cutscene targets are still
valid) and their provenance URLs point at the Khronos `glTF-Sample-Assets` model
directories at commit `e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea`. Byte hashes and
license evidence are in `public/assets/fixtures/ATTRIBUTION.md`.

## What core does and does not do

Core is renderer-neutral by construction. For an external asset it:

- parses and validates the manifest (JSON only, no I/O);
- stores a stable `GeneratedModel` record with the source descriptor, declared local
  bounds, root placement, and **transformed scene bounds**;
- tracks readiness (`pending` → `ready`/`failed`) in `EngineState`.

Core does **not**: fetch or resolve the URI, read GLB bytes, decode images/audio,
detect animations, compute measured vertex/triangle counts, or link Bevy/glTF.
Loading and spawning belong to the renderer adapter (`crates/bevy`), which will
report results back through the engine methods below.

## File shape

```json
{
  "schema": "cinematic.asset/v1",
  "id": "asset.example-human",
  "name": "Example Human",
  "group": "assets",
  "description": "optional authoring note",
  "source": {
    "uri": "assets/people/example-human.glb",
    "scene": 0,
    "animation": { "clip": 0, "autoplay": true, "repeat": true }
  },
  "bounds": {
    "min": [-0.35, 0.0, -0.22],
    "max": [0.35, 1.75, 0.22]
  },
  "root": {
    "transform": {
      "translation": [0.0, 0.0, 0.0],
      "rotation_deg": [0.0, 0.0, 0.0],
      "scale": [1.0, 1.0, 1.0]
    },
    "controllable": true
  },
  "eye": { "offset": [0.0, 0.745, 0.06] },
  "provenance": {
    "license": "CC0-1.0",
    "author": "Example Author",
    "url": "https://creativecommons.org/publicdomain/zero/1.0/",
    "attribution": "credit line"
  }
}
```

Required: `schema`, `id`, `name`, `source`, `bounds`, `root`. Optional: `group`,
`description`, `eye`, `provenance`, and within `source` the `scene`/`animation`
members. Every object rejects unknown fields, so typos fail loudly.

- `id` matches `[A-Za-z0-9][A-Za-z0-9._-]{0,127}` and is **unique across the whole
  catalog**. Procedural models and external assets share one id space: registering
  an id that already exists — in either order — is rejected with the same
  `ModelError::DuplicateModelId` a duplicate procedural load produces.
- `group` matches `[A-Za-z0-9][A-Za-z0-9._-]{0,63}` and defaults to the id prefix
  before the first `.` (`asset.example-human` → `asset`), the procedural convention.
  The dashboard displays dots as spaces; `technical-fixtures` keeps the fixed
  TECHNICAL FIXTURES sidebar group for the legacy fixtures.
- `name` is 1..=128 non-blank characters; `description` is at most 1000 characters.
- `source.scene` is the glTF scene index (default `0`, max `4096`).
- `source.animation` is the default animation selection: `clip` index (default `0`,
  max `4096`), `autoplay` (default `true`), `repeat` (default `true`). Omitting the
  block means "no animation selected"; it is a declarative request the adapter
  applies once the asset is ready.
- `bounds` is the **declared local-space AABB** (the GLB's own coordinates). It is
  never derived from mesh data in core. Each component must be finite, within
  `±10000`, and `min < max` on every axis; zero-thickness axes are rejected in this
  iteration because they make the pivot/radius degenerate. The transformed scene AABB
  must also keep a positive extent in f32, so sub-f32 scales/extents such as `1e-300`
  are rejected instead of registering an invisible-but-selectable asset.
- `root.transform` defaults to identity, uses the model-format TRS convention
  (`[pitch_x, yaw_y, roll_z]` Euler degrees applied `Ry*Rx*Rz`, positive scale only
  `<= 1000`), and `root.controllable` defaults to `true`.
- `eye.offset` is optional and expressed in **scene axes relative to the transformed
  scene bounds center** (world units), the same convention as cutscene entity-key
  offsets. It is validated and stored in the descriptor for adapters; current POV
  camera math stays bounds-derived for every model so this schema addition does not
  change existing behavior.
- `provenance` is optional, display-only metadata: `license` (≤64), `author` (≤256),
  `url` (≤512, must be an explicit `http(s)://` link), `attribution` (≤1000). All
  must be non-blank printable text. Core never fetches any of these strings — future
  open-licensed asset sourcing (CC0/CC-BY scanned humans and landscapes) should record
  its license here so dashboards can surface attribution.

## Bounds, pivot and placement (deterministic, no mesh access)

```
scene_bounds = AABB(root.transform * 8 corners of declared local bounds)
pivot        = scene_bounds.center()
```

This mirrors a procedural model whose root transform was baked into its vertices:
`EngineState::render_pose` keeps the pivot fixed while applying the runtime offset
and heading (`T = pivot + offset - Ry(heading) * pivot`), and cutscene track offsets
are relative to the pivot. Camera framing (`select`, `take_control`, follow/POV)
uses the same scene bounds, so a pending external asset is already selectable,
possessable (when controllable), and usable as a cutscene target using its declared
bounds.

Renderer contract (implemented by the Bevy adapter): apply the GLB's own transform
from `AssetDescriptor::root` under the entity that receives `render_pose`, then let
the engine's runtime pose move/rotate that root. If the declared bounds are wrong,
camera framing and heading pivot will be wrong; there is no core mesh inspection to
correct them.

`GeneratedModel` records for external assets have `parts: []` and
`vertex_count`/`triangle_count` of `0` because core has nothing to measure. Snapshot
metrics therefore stay `0/0/0` (parts included) until a renderer reporting API
exists; these are deliberately **not** invented as measured counts.

## Asset URI policy

`source.uri` must be a same-origin, **document-base-relative** path to a single-file
`.glb`:

- **Leading `/` is not allowed.** The dashboard is built with Vite `base: './'` and
  can be served from a project sub-path; only base-relative paths resolve there.
- Rejected by validation: absolute `http(s)://`, protocol-relative `//host`, `data:`,
  `javascript:`, any other scheme (`:` is never allowed), backslashes, `%`-encoding,
  query strings/fragments, empty path segments (`//`), `.`/`..` segments (traversal),
  non-ASCII, and any extension other than lowercase `.glb`.
- Allowed characters: ASCII letters, digits, `.`, `-`, `_`, `~`, `/`; length ≤512.
- The last segment must name a file, e.g. `assets/people/name.glb`, not `.glb`.

This is a pure string rule (core has no filesystem/network): the adapter resolves the
path against the served base and reports failure through `mark_asset_failed` if the
file is missing.

## Readiness lifecycle

Registration is synchronous and starts `pending`:

```rust
let id = engine.load_asset_json(manifest_json)?;   // pending, catalogRevision += 1
// adapter later, off the JS call path:
engine.mark_asset_ready(&id)?;                     // revision += 1, catalogRevision unchanged
// or:
engine.mark_asset_failed(&id, "HTTP 404 for assets/people/x.glb")?;
```

Queries: `asset_status(id) -> Option<AssetStatus>` (`pending|ready|failed`),
`asset_error(id) -> Option<&str>`, `pending_asset_ids() -> Vec<&str>` (catalog
order), `asset_descriptor(id) -> Option<&AssetDescriptor>`.

Transition rules:

| From | To | Result |
|---|---|---|
| pending | ready | `Ok`; error cleared; `revision += 1`; **`catalog_revision` unchanged** |
| pending | failed | `Ok`; sanitized error stored; `revision += 1`; **`catalog_revision` unchanged** |
| ready | ready | `Ok`, idempotent no-op (no revision churn) |
| failed | failed | `Ok`, keeps the **first** error message (deterministic) |
| ready | failed | `Err(EngineError::AssetStatusConflict)` |
| failed | ready | `Err(EngineError::AssetStatusConflict)` |
| unknown/procedural/unloaded id | any | `Err(EngineError::UnknownAsset)` |

`failed` is terminal for that registration: a retry is `unload_model(id)` plus a new
`load_asset_json`. Readiness never bumps `catalog_revision`, so the renderer adapter
must not rebuild/respawn the full scene on a status change (that revision remains the
geometry-level signal). Registration and `unload_model` *do* bump it because a
catalog row/entity appears or disappears.

Successful status calls (including idempotent repeats) clear `lastError`; failure
detail lives in `asset.error`. Conflict/unknown-id errors are returned to the caller
and leave every revision and state field untouched (same shape as `select` /
`take_control` rejecting an unknown id).

Failure messages are sanitized for snapshots: control characters and whitespace runs
collapse to single spaces, leading/trailing space is trimmed, the result is capped at
256 characters, and a blank message becomes `"asset failed to load"`. Raw adapter
errors belong in logs.

## Snapshots and TypeScript

Snapshot `models[]` and `entities[]` rows gain an optional `asset` object **only for
external records** (the field is omitted for procedural rows, so existing snapshots
are unchanged):

```json
{
  "id": "asset.example-human",
  "kind": "model",
  "controllable": true,
  "bounds": { "min": [-0.35, 0, -0.22], "max": [0.35, 1.75, 0.22], "center": [0, 0.875, 0], "radius": 0.9678 },
  "metrics": { "vertices": 0, "triangles": 0, "parts": 0 },
  "parts": [],
  "asset": {
    "uri": "assets/people/example-human.glb",
    "scene": 0,
    "animation": { "clip": 0, "autoplay": true, "repeat": true },
    "status": "pending",
    "error": "..."        // only while failed
  }
}
```

`loaded: true` on a model row keeps its historical meaning — registered in the
catalog — and is not GPU readiness. External readiness is `asset.status`.
`kind` stays `"model"` because the record is still a model root; branch on the
presence of `asset` to distinguish imported from procedural content.

## Out of scope in this iteration

Measured renderer vertex/triangle reporting for external GLBs, a general animation
transport UI, cross-document cutscene composition, animation/morph/LOD/KTX2 and a
production IBL environment remain future work. The renderer adapter owns GLB
fetch/decode/spawn and readiness reporting; core intentionally stops at validated
descriptors + readiness state so the renderer adopts them without another schema
change. Photorealism is **not** certified: the cinematic knight set is game
cinematic quality with documented art gaps (see its ATTRIBUTION.md), and the two
technical fixtures are loader/attribution probes, not an asset library.
