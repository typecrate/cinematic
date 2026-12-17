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
- Dashboard catalog: the shipped app has **no visible single-asset rows**. The demo
  eager-globs `assets/catalog/**/*.json` (empty) plus the promoted
  `assets/assemblies/**/*.json` roots (`cinematic.assembly/v1`) and merges the two
  channels into the same sidebar as `models/**/*.json`. Components are hidden library
  definitions under `assets/library/assets/**` (see the hidden-library section
  below): they are registered with the core library, never listed. A manifest's
  schema-valid `group` decides the sidebar group (dots render as spaces:
  `cinematic.people` → **CINEMATIC PEOPLE**); the legacy `technical-fixtures`
  identifier and manifests without a group stay in the fixed **TECHNICAL FIXTURES**
  group. Startup is the explicit preferred person assembly
  `cinematic.person.scarlet-knight` (see `PREFERRED_INITIAL_MODEL_ID`), not the first
  sorted row.

**What is shipped in this iteration.** 13 assembly roots in `assemblies/` and 58
hidden component manifests in `library/assets/`:

- `assemblies/{bay-horse,donkey,elk,grizzly-bear,herring-gull}.json` — five animals,
  group `cinematic.animals`, one body leaf each with an autoplaying idle clip.
- `assemblies/{forest-solduc,landscape-trecime,shore-pfeiffer}.json` — three static
  environment assemblies, group `cinematic.environment`, composing 189/146/112
  rock/vegetation/terrain leaves from 34 environment GLBs.
- `assemblies/{forest-ranger,harbour-warden,scarlet-knight}.json` — three modular
  people, group `cinematic.people`, composing 3/4/4 head/body/armour/sword leaves
  from 11 people GLBs with one shared idle group.
- `assemblies/{car,tank}.json` — two vehicles, group `vehicles`: a coupe (body + four
  references to one wheel GLB) and an authored T-34/85-inspired tank (18 leaves from
  6 vehicle GLBs), both using parameter-scrubbed animation groups.

`assets/catalog/` is **empty** on purpose: no single-asset row is promoted. The 58
component manifests each declare a source URI served from
`public/assets/{animals,environments,people,vehicles}/`; each family carries
`ATTRIBUTION.md` + `provenance.json`. The two technical GLB fixtures
(`public/assets/fixtures/BoomBox.glb`, `RiggedFigure.glb`) remain **internal**: they
are loaded only by the assembly browser gate, never by a catalog row. “Internal” here
means **uncatalogued, not unreachable**: both fixtures are still publicly served under
`public/assets/fixtures/` and copied into `dist/` by the build.

`schema.json` and `example.asset.json` are authoring/test documents and are
deliberately outside the catalog/assembly globs, so the dashboard never lists them.

**What the dashboard does.** Checking an external row calls `load_asset_json`
(procedural rows still call `load_model_json`); checking an assembly row registers
library definitions once and calls `load_assembly_json`; unchecking always calls
`unload_model` with the exact runtime id from the synchronous load result (the
current wasm facade returns the entity summary; its root `id` is the handle, and
the TypeScript normalizer accepts both shapes). Registration is
`pending`; the row shows `GLB pending`, then the Rust snapshot's additive
`asset.status` drives `GLB ready` or `GLB failed`. An assembly row shows the same
readiness with per-leaf counts (`Assembly ready · 4 / 4`). A failure is terminal:
the card shows the sanitized adapter error and a **Retry** action that performs the
documented unload + reload. Selection, inspection and the disabled possession
state (`controllable:false`) stay available throughout. External entity/metric
counts keep their historical zero values; measured source counts are exposed in
the additive `asset.measured` row (see below), so zero must never be read as an
empty scene. Assembly rows report measured instance totals in
`assembly.measured` and in their entity/model metrics (`metrics.parts` is the
resolved leaf count). Inspect shows the served
URI, declared bounds, root placement, animation and provenance (license/author/
URL/attribution) from the manifest.

### Internal fixture bounds and placement (assembly-gate only)

> These two manifests are the assembly gate's hidden fixtures. They are **not**
> shipped catalog rows in this tree; the bounds below remain the documented fixture
> contract used by `tools/assembly-browser-gate.ts` and its inline gate documents.

Both fixture manifests declare the **local-space AABB the engine uses for framing and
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

`failed` is terminal for that registration; retry with `unload_model(id)` plus a new
`load_asset_json`. Every load stamps a new descriptor generation and a monotonic
`GeneratedModel::registration`, so an unload+reload that lands in **one JS tick**
(no adapter frame in between) still counts as a fresh registration: the adapter
re-arms the failed row and re-requests a failed source instead of inheriting the
sticky failure. Healthy sources stay cached (exactly one fetch per URI until no
live row/leaf/library definition references them); a failed source is retried only
by a fresh registration, never once per frame, so a pending row cannot flap.
Readiness never bumps `catalog_revision`, so the renderer adapter must not
rebuild/respawn the full scene on a status change (that revision remains the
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

Once the renderer adapter has measured a source, the same row gains an additive
`measured` object (`vertices`, `triangles`, `images`, `textureBytes`). It is
omitted until measured; these are measured source facts, never estimates, and the
entity/model `metrics` fields intentionally keep their historical values.

## Modular assemblies (`cinematic.assembly/v1`)

`cinematic.assembly/v1` composes already-authored GLB content into one model root
without copying geometry: a car may reference four instances of one wheel asset,
a person may reference body + head + armour. Core only resolves the tree; the
renderer adapter instantiates each leaf from one URI-keyed source load, so a
duplicate reference never causes a second fetch.

```json
{
  "schema": "cinematic.assembly/v1",
  "id": "cinematic.person.scarlet-knight",
  "name": "Scarlet Knight (assembled)",
  "group": "cinematic.people",
  "root": { "transform": { "translation": [29, 0, 6] }, "controllable": true },
  "animation_groups": {
    "wardrobe": { "clip": 0, "play": true, "repeat": true, "speed": 1, "time": 0 }
  },
  "components": [
    { "name": "body", "asset": "cinematic.person.scarlet-knight-body", "animation_group": "wardrobe" },
    { "name": "head", "asset": "cinematic.person.scarlet-knight-head", "transform": { "translation": [0, 0, 0] } },
    { "name": "armour", "asset": "cinematic.person.scarlet-knight-armour", "animation_group": "wardrobe" },
    { "name": "left-wheel", "assembly": "vehicle.sun-skiff-wheel", "transform": { "translation": [-1, 0, 0] } }
  ]
}
```

Rules (enforced by `crates/core/src/assembly.rs`; the Rust types are the schema):

- A component sets **exactly one** of `asset` (library asset id) or `assembly`
  (nested definition id). Names are unique within a definition and become path
  segments (`wheels/wheel-left`).
- Limits: 256 components per definition, 8 definitions per resolution chain
  (top-level included), 512 resolved leaves per instance, 64 animation groups.
  The group cap is enforced on the **resolved instance** as well as each authored
  map: nested definitions merge their referenced groups, so two individually legal
  documents cannot materialize more than 64 group states. Circular references,
  duplicate names and conflicting group declarations fail the load with a
  descriptive error.
- Library definitions are registered by id (`register_asset_library_json`,
  `register_assembly_library_json`): synchronous, no I/O, **no catalog row**, and
  they persist when an instance unloads. `load_assembly_json` accepts a library id
  or the raw document (trimmed text starting with `{`) and creates one catalog
  root with every leaf `pending`.
- Bounds are derived from the eight transformed corners of each referenced asset's
  declared local bounds: `top_root * component_chain * asset_root * local`.
  A nested assembly's own `root` is **ignored** when it is used as a component;
  the referencing component transform is the only placement a consumer controls.
- `animation` overrides and `animation_group` are only allowed on asset refs. A
  leaf `animation` object **replaces** (never merges with) that asset manifest's
  authored default animation; without either, a static leaf has no clip. A group
  is a shared desired state (`clip/play/repeat/speed/time`, glTF clip index per
  source GLB); grouped leaves ignore leaf overrides and synchronized components
  should share the clip layout. Runtime commands use `animation_command_json` with
  `{"action":"set_animation","target":"<instance id>","group"|"component":"...",
  "clip"?, "play"?, "repeat"?, "speed"?, "time"?}`. Exactly one of `group` or
  `component` is required; targeting the `component` path of a leaf that belongs
  to a group is a **convenience alias for its group** (the shared state is never
  forked per leaf), and unknown fields are rejected (a typo such as `"timee"` is
  an error, not a silent partial update).
- Shared groups are **phase-synchronized by the adapter**, not merely
  desired-state matched: every frame it compares members of an actively playing
  group against the lowest-key leader's measured
  `AnimationPlayer::animation(node).seek_time()` and seeks any follower further
  than 0.03 s away. That repairs staggered source readiness (body/armour GLBs
  resolving on different frames) and accumulated drift. Snapshot `time` remains
  the last commanded seek target, never a fabricated live clock.
- A command that cannot be applied does not claim success. A command-time clip
  index outside that leaf source's clip table leaves the previous clip playing,
  and a clip command on a scene with no `AnimationPlayer` cannot apply either;
  both set the leaf's non-terminal `warning` (readiness stays `ready`, snapshot
  `warning` carries the text) which a later applicable command clears. This holds
  for commands issued **before readiness** too: commands are preserved in desired
  state while the source loads, and once the scene spawns they apply with the same
  warning semantics. Spawn-time validation only examines the AUTHORED clip (group
  declaration, component override or asset manifest default); an authored clip the
  source cannot play, or an authored animation on a scene with no
  `AnimationPlayer`, still fails the leaf terminally. Per-source clip layout must
  match the authored indices.
- Loading a **raw document** is atomic: resolution runs against a candidate
  library and the definition is committed only after the instance registers. A
  failed resolution leaves no definition behind, no catalog row and no revision
  bump, so a corrected document with the same id can be loaded afterwards.
  Repeated registration of a successful identical document stays idempotent.
- Snapshots add an optional `assembly` object on the entity/model row:
  `definitionId`, `generation`, aggregate `status`, `componentCount`, a per-leaf
  `components[]` table (`key`, `assetId`, `uri`, `group`, `status`, `error`,
  optional non-terminal `warning`, desired `animation`, optional `measured`) and
  instance `measured` metrics that appear only when every leaf's source has been
  measured. Instance totals count duplicate references per leaf (four wheels =
  4x wheel source counts); they are not unique-GPU-memory numbers. The renderer
  still shares one source load/GPU asset set per URI.
- Assembly rows set `kind: "assembly"` (asset rows keep `kind: "model"`). Their
  entity/model `metrics.parts` is the resolved `componentCount`, and
  `metrics.vertices`/`metrics.triangles` are the measured instance totals above
  (0 until measured) — unlike legacy asset rows, whose historical metric fields
  intentionally stay 0 and only expose the additive `asset.measured` object.
- Failure is per leaf and terminal until unload + reload; the whole instance is
  `failed` if any leaf is, `ready` only when all are. Library definitions survive
  unload, so a reload reuses healthy renderer source handles (no extra fetch) and
  re-requests only a source that had failed.

Assembly manifests live under `assets/assemblies/**` for user-facing roots, with
hidden component/nested definitions under `assets/library/**` (next section). This
tree promotes **13 roots**: five animals, three environments, three modular people
and two vehicles (see "What is shipped in this iteration" above). The browser gate
additionally builds hidden test assemblies from the BoomBox/RiggedFigure fixtures,
plus gate-local delayed / one-shot-404 URLs that stream the same RiggedFigure bytes
(no shipped asset or catalog manifest is modified).

## Hidden library channel (`assets/library/`)

Reusable definitions are authored outside the visible catalog so component
manifests cannot flood the sidebar:

| Directory | Kind | Dashboard visibility |
|---|---|---|
| `assets/library/assets/**/*.json` | `cinematic.asset/v1` component GLBs | **hidden** library definition |
| `assets/library/assemblies/**/*.json` | `cinematic.assembly/v1` nested assemblies | **hidden** library definition |
| `assets/assemblies/**/*.json` | `cinematic.assembly/v1` user-facing roots | one catalog row per file |
| `assets/catalog/**/*.json` | `cinematic.asset/v1` single-asset rows | one catalog row per file |

`demo/src/main.ts` eager-globs both library directories as raw strings and passes
them to `mountCinematicDashboard` as `libraryAssetSources` /
`libraryAssemblySources`. `demo/src/app.ts` keeps them out of
`createDashboardCatalog`: they create no catalog row, count, search hit, runtime
state or load. `registerCatalogLibraries` registers them into the core library
registry (hidden assets first, then hidden nested assemblies) immediately after
the visible catalog rows and before the first `load_assembly_json`, with the same
per-entry error isolation as visible rows. A malformed hidden definition is
ignored there; the targeted assembly load reports the missing id.

Both globs are populated in this tree: `library/assets` holds exactly 58 component
manifests and `library/assemblies` is empty (a missing/empty directory behaves
exactly like an empty glob). **Promotion** is a file
move, not a format change: move an asset manifest into `assets/catalog/` or an
assembly root into `assets/assemblies/` to give it a visible row; the file may
leave `assets/library/` at that point (a promoted assembly row is itself
registered as a library document, so other assemblies can still reference it).

## Out of scope in this iteration

Measured renderer metrics for external GLBs are reported in the additive
`asset.measured`/`assembly.measured` rows (entity-level procedural metrics are
unchanged), a general animation transport UI beyond the assembly inspector,
cross-document cutscene composition, morph/LOD, a general KTX2 texture pipeline beyond
the shared prefiltered IBL cubemaps, and per-scene authored IBL environments remain
future work. The renderer adapter owns GLB fetch/decode/spawn and readiness
reporting; core intentionally stops at validated descriptors + readiness state so the
renderer adopts them without another schema change. The renderer loads one global
prefiltered HDRI/IBL pair (local CC0 Studio Small 08 source under
`public/assets/ibl/`, with attribution/provenance and the optional
`tools/ibl-authoring/` regeneration pipeline) and applies conservative thresholded
HDR Bloom (`Bloom::NATURAL` base with intensity `0.10`, low-frequency boost `0.0`,
high-pass frequency `0.5`, prefilter threshold `1.0` / softness `0.5`, additive
composite), with the analytic gradient kept as loading/failure fallback; this is a
shared studio environment, not per-scene HDRIs (the environment source HDRIs are
evidence-render references only and are not redistributed). Photorealism is **not**
certified: the promoted library is game-cinematic quality with documented art gaps (see each
family's `ATTRIBUTION.md`), and the two technical fixtures are loader/attribution
probes, not an asset library. SSAO, SSR, DOF and TAA remain unavailable on Bevy
0.20.1 WebGL2 and are not silently enabled. The environment assemblies still use
card-based tree canopies, no LOD/texture streaming, no collision shapes, and no
runtime water; the tank tracks are static.
