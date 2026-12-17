# Cinematic Engine (`@typecrate/cinematic`)

A renderer-swappable cinematic engine built from **JSON-authored procedural models**,
a **renderer-neutral Rust core**, and one **Bevy adapter compiled to WebAssembly** for
the browser. The package ships a reusable TypeScript browser surface, a standalone
live dashboard, the promoted **13-assembly / 58-component model library** (people,
animals, vehicles and environments, all modular GLB assemblies), and a CI pipeline
that builds the real Rust `wasm32-unknown-unknown` artifact and validates it in real
headless Chromium.

This repository is embedded in the larger noobscript monorepo as
`packages/typecrate/cinematic`, but it is a **standalone repo/package** (its own Cargo
workspace, toolchain pin, Vite/Vitest config, and GitHub Actions workflow). It can be
checked out and built without the monorepo root.

---

## What this is — and the boundary

The engine is deliberately split so the renderer is replaceable:

| Layer | Crate | Responsibility |
|---|---|---|
| Core | `cinematic-core` | Schemas/validation, procedural mesh generation, catalog, selection/control/camera/movement state, JSON snapshots. **No Bevy, no DOM.** |
| Renderer adapter | `cinematic-bevy` | The only crate that links Bevy. Owns entities/meshes/materials/lights/camera and keyboard input; consumes core state. |
| Browser facade | `cinematic-wasm` (`lib.name = cinematic_engine`) | wasm-bindgen string/JSON API. No Bevy type crosses into JS. |

The TypeScript layer (`src/`) is the browser-facing wrapper/dashboard tooling. It knows
only the fixed JS seam below and never imports generated Rust glue into the source graph.

**The fixed JS seam** (`src/tools/engine.ts`):

```ts
new CinematicEngine('#cinematic-canvas') // constructs and starts the Bevy app
load_model_json(rawJson): string
load_asset_json(rawManifest): string // external cinematic.asset/v1; returns runtime id (summary JSON accepted), async readiness
register_asset_library_json(rawManifest): string // assembly library: no catalog row, no I/O (idempotent)
register_assembly_library_json(rawAssembly): string // assembly library definition by stable id
load_assembly_json(rawAssemblyOrId): string // one assembly instance; additive `assembly` snapshot row
animation_command_json(json): void // {"action":"set_animation", target, group|component, clip/play/repeat/speed/time}
unload_model(id): void // exact authored root id; synchronous; unknown id throws
select(id), take_control(id), release_control()
set_view('orbit' | 'follow' | 'pov')
play_cutscene(id), pause_cutscene(), resume_cutscene()
seek_cutscene(seconds), stop_cutscene()
orbit(dx, dy), zoom(amount), reset_camera()
set_movement(forward, strafe, turn) // real wasm export: persistent analog axes in [-1,1]
command_json(json), snapshot_json(), is_running
start() // idempotent; the constructor already starts the event loop
```

`unload_model` removes a previously loaded root from the active catalog. It takes the
**exact runtime entity id returned in `load_model_json`'s summary** (for example
`architecture.relay-spire`), never the dashboard's folder-relative source handle
(`architecture/relay-spire`). The Rust core catalog is **active-model-only**: after a
successful unload the root is absent from `snapshot_json()`'s `entities` and `models`,
while the TypeScript sidebar keeps the JSON source visible as an unloaded row.

The generated `cinematic_engine` wasm class exposes those methods (plus
wasm-bindgen's `free`); it does **not** export `movement`, `key`, or `focus`.
`CinematicEngineApi` in `src/tools/engine.ts` declares those three as optional
injected-host helpers, so an alternate host may provide a raw key or `(x, z)`
movement feed; the dashboard's input adapter prefers such a feed when present and
otherwise uses the real `set_movement` wasm export. `movement` is a TypeScript
host-feed helper only.

`snapshot_json()` is camelCase `cinematic.snapshot/v1` and includes `ready: boolean`.
The dashboard's `ready` runtime status requires that flag, which the Bevy adapter
sets only after its first `Update` tick completes; the wasm constructor's `running`
status alone means "mounted", not "first frame rendered".

`snapshot_json()` is camelCase `cinematic.snapshot/v1`. The TypeScript normalizer in
`src/tools/snapshot.ts` accepts the current shape and compatible snake_case aliases so
the dashboard never breaks on a benign field rename.

`App::run()` returns immediately on wasm: it installs the winit event loop rather than
blocking. The constructor sets status to `running` before installing the loop, and all
later mutations go through shared engine state polled by the Bevy `Update` schedule.
Snapshots are therefore asynchronous — callers poll `snapshot_json()` (the dashboard
polls at ~5 Hz). There is no believed-impossible portability claim here: the browser
build is the deployed target; native linking is only used for tests/tooling.

---

## Layout

```
.
├── Cargo.toml                  # package workspace; Bevy =0.20.1, wasm-bindgen =0.2.130
├── Cargo.lock                  # committed, --locked everywhere
├── crates/
│   ├── core/                   # renderer-neutral engine (JSON → MeshData + state)
│   ├── bevy/                   # single Bevy renderer adapter
│   └── wasm/                   # wasm-bindgen facade → cinematic_engine.js/_bg.wasm
├── models/
│   ├── schema.json             # cinematic.model/v1 JSON Schema (Draft 2020-12)
│   └── README.md               # procedural format reference (schema-only tree)
├── assets/
│   ├── catalog/                # VISIBLE single-asset rows: empty in this tree
│   ├── assemblies/             # 13 user-facing cinematic.assembly/v1 roots
│   ├── library/
│   │   ├── assets/             # 58 hidden cinematic.asset/v1 component definitions
│   │   └── assemblies/         # hidden cinematic.assembly/v1 nested definitions (none yet)
│   ├── schema.json             # asset manifest JSON Schema (authoring/test only)
│   └── README.md               # GLB manifest, readiness, URI, provenance, limits
├── crates/core/tests/fixtures/models/  # procedural fixture scenes (engine tests only)
├── public/
│   ├── pkg/                    # generated wasm glue (git-ignored except .gitkeep)
│   └── assets/
│       ├── ibl/                # CC0 Studio Small 08 HDR + prefiltered diffuse/specular KTX2 + ATTRIBUTION/provenance
│       ├── animals/            # 5 animal GLBs + ATTRIBUTION/provenance
│       ├── environments/       # 34 environment GLBs + ATTRIBUTION/provenance
│       ├── people/             # 11 people GLBs + ATTRIBUTION/provenance
│       ├── vehicles/           # 8 vehicle GLBs + ATTRIBUTION/provenance
│       └── fixtures/           # 2 internal technical GLBs (assembly-gate only)
├── src/                        # published TypeScript source (no wasm imports)
│   ├── index.ts                # package entry (source-only export)
│   └── tools/                  # catalog, snapshot normalizer, input helpers, loader
├── demo/                       # standalone Vite dashboard (plain DOM)
├── tools/                      # build/smoke automation + animal/vehicle/environment/character authoring pipelines
│   └── ibl-authoring/          # optional offline CC0 HDR → prefiltered KTX2 pipeline (not in build/test/CI)
├── dist/                       # dashboard build output (git-ignored)
├── Temp/                       # scratch, logs, screenshot (git-ignored)
└── .github/workflows/ci.yml    # test → build wasm/app → real browser smoke → Pages
```

The published library (`main`/`module`/`types`/`exports`) points only at
`./src/index.ts` and `./src/tools/index.ts`. Generated wasm and `.d.ts` files are never
exported.

---

## Universal model language

Every asset is a JSON document matching
[`models/schema.json`](./models/schema.json) — JSON Schema **Draft 2020-12**,
discriminator `"schema": "cinematic.model/v1"`. It is renderer- and
language-independent: it describes **geometry, transforms, materials, and hierarchy**,
not source-language objects, class instances, or a serialized object graph. The Rust
core parses it, generates all vertices/normals/UVs/indices, and hands the renderer plain
`MeshData`.

There are **no textures, fonts, HDRIs, or image maps in the procedural format**. A
model can be authored by hand, generated by TypeScript/Python/Rust/shell — anything
that emits the JSON. Subfolders are authoring groups; the authoritative display
group is the document's `group` field (falling back to the id prefix). The
dashboard discovers `models/**/*.json` and excludes `schema.json`.

The shipped catalog is **assembly-only**: 13 `cinematic.assembly/v1` roots under
`assets/assemblies/` compose 58 hidden `cinematic.asset/v1` component definitions
under `assets/library/assets/`. `assets/catalog/` is **empty** (there are no visible
single-asset rows), so the sidebar groups are CINEMATIC ANIMALS (5), CINEMATIC
ENVIRONMENT (3), CINEMATIC PEOPLE (3) and VEHICLES (2). The two internal technical
fixtures (`BoomBox`, `RiggedFigure`) stay under `public/assets/fixtures/` for the
assembly browser gate and are not catalog rows. See
[`assets/README.md`](./assets/README.md) for the manifest schema, readiness
lifecycle, group rules, measured-metrics rules and provenance.

Coordinate and color rules (full detail in [`models/README.md`](./models/README.md)):

- **Axes:** right-handed, **+Y up**, **+Z forward at heading 0°**. Units are arbitrary
  metres. Rotation is Euler degrees `[pitch_x, yaw_y, roll_z]`, applied
  `Ry(yaw) * Rx(pitch) * Rz(roll)`. Transforms compose parent → child.
- **Colors are linear**, not sRGB: `base_color` is linear RGBA in `[0,1]`, `emissive`
  linear RGB. The reference Bevy adapter renders opaque materials (alpha is accepted
  by the format for future renderers but not blended).
- Geometry primitives: `cuboid`, `cylinder`, `uv_sphere`, `heightfield`, and
  `composite` groups. Bounds/limits are enforced by `cinematic-core`; malformed JSON is
  a descriptive error, never a panic.
- The id `architecture.relay-spire` (authored in the document) is the **engine entity
  id** used by `select`/`take_control`/`unload_model` and snapshots. The dashboard's
  catalog handle `architecture/relay-spire` is the folder-relative source path.
- The shipped catalog contains **13 assembly sources** (nothing else): five animal
  rigs, three environment assemblies, three modular people and two vehicles. The
  dashboard loads only the explicit preferred startup source
  (`cinematic.person.scarlet-knight`, catalog handle `assemblies/scarlet-knight`)
  and leaves the other twelve as unloaded sidebar sources until toggled. The
  preference is a named policy (`PREFERRED_INITIAL_MODEL_ID`), not the first sorted
  row: CINEMATIC ANIMALS sorts first, so "first row" would have started on Bay Horse.
  Every assembly is one possessable root: components are leaves that follow it, so
  body/head/armour/sword (or hull/turret/wheels/tracks) move together. Vehicles use
  parameter-scrubbed animation groups (`play=false`) that the inspector drives one
  group at a time; people and animals autoplay their `idle` group. No assembly
  carries an authored cutscene, so the sidebar has no `FILM` badge and this tree
  ships no cutscene content (the cutscene engine remains covered by Rust tests and
  the procedural fixtures under `crates/core/tests/fixtures/models/`).

---

## Tidebreak Cove: procedural fixture (historical shipped scene)

> **Historical / engine fixture.** `models/landscapes/tidebreak-cove.json` was the
> procedural sunset-cove demo shipped before the GLB library was promoted. T70 moved
> the nine procedural scene documents out of the shipped `models/` tree into
> `crates/core/tests/fixtures/models/`; the dashboard no longer lists them. The
> section below documents the procedural `motion` feature itself (still supported by
> the format and exercised by Rust tests), not current catalog content.

`crates/core/tests/fixtures/models/landscapes/tidebreak-cove.json` is a complete
sunset cove authored only from the same primitives: 20 parts, **9,168 vertices /
16,884 triangles** (root entity id `landscape.tidebreak-cove`, catalog handle
`landscapes/tidebreak-cove` when a host serves the fixture). The shore, dunes, and
88×64 ocean are `heightfield` leaves; palms, rocks, umbrella, driftwood, and the
emissive sun are cylinders/spheres/cuboids.

The ocean leaf (`water`, **5,785 animated vertices**) carries a JSON `motion` array of
two declarative wave terms:

```json
"motion": [
  { "kind": "wave", "amplitude": 0.16, "wavelength": 8.5, "speed": 1.45,
    "phase": 0.1, "direction": [1.0, 0.25] },
  { "kind": "wave", "amplitude": 0.045, "wavelength": 2.6, "speed": 0.9,
    "phase": 1.1, "direction": [0.2, 1.0] }
]
```

- This is **data, not executable JavaScript**. The portable wave formula, analytic
  normal derivatives, phase/direction normalization, and all validation live in Rust
  (`crates/core/src/motion.rs`). JSON cannot carry expressions/callbacks.
- The Bevy adapter samples the terms every `Update` with Bevy's virtual
  `Res<Time>::elapsed_secs()` (`animate_waves` in `crates/bevy/src/lib.rs`), rewrites
  the existing mesh positions/normals in place, and leaves the ocean driven by that
  independent time source while a cutscene timeline is paused. (Virtual time is
  host-scalable/pausable; wall-clock continuity is not claimed.) Animated normals add
  the wave gradient to the authored base heightfield slope, so a non-flat static
  surface keeps its shading.
- The supported surface is deliberately narrow: `kind: "wave"` is valid **only on an
  XZ-aligned heightfield leaf with `falloff: "none"`** (no authored rotation on that
  node or ancestors). Rotated/composite/cuboid/group motion and motion on a radial
  heightfield are rejected with a descriptive error; there are no generic
  expressions, shaders, or per-frame scripts in the schema. Full grammar and limits
  are in [`models/README.md`](./models/README.md#procedural-motion-motion).
- The same document carries the 22-second, non-looping `tidebreak-arrival` cutscene
  (five world-space camera keys, no presentation tracks), covered by the transport
  section below.

---

## Legacy procedural character (test fixture only)

> **Test fixture.** The original procedural low-poly character is kept only for the
> Rust character tests and the procedural-format regression suite. T70 moved its four
> JSON documents from `models/people/` to
> `crates/core/tests/fixtures/models/people/`; the dashboard no longer lists them.
> The promoted character content is the three modular GLB people assemblies
> documented in [Modular assembly library](#modular-assembly-library-13-assemblies--58-components).

`crates/core/tests/fixtures/models/people/` holds an authored low-poly adult woman
knight generated by [`tools/generate-people.ts`](./tools/generate-people.ts) from the
pure builders in [`tools/people-model.ts`](./tools/people-model.ts): very long
burgundy hair with bangs, pale face and dark eyes, an ivory high-neck blouse, a shaped
silver/dark-steel cuirass with layered pauldrons, vambraces, gauntlets, faulds,
greaves and sabatons, a brown belt, a dark-navy pleated skirt, dark boots, and a
downward-pointing longsword held in the right hand.

- Four JSON documents are emitted from **one set of builders**: `buildHead()`,
  `buildBody()`, and `buildArmour()`. The standalone components wrap one builder
  each; `people/scarlet-knight.json` wraps exactly `[head, body, armour]`. Part
  meshes/materials/paths are identical across the standalone and combined files,
  and the union of component bounds equals the combined bounds. The acceptance
  test is `crates/core/tests/characters.rs`.
- All four roots use the same translation `(20, 0, 2)`, rotation `(0, 0, 0)` and
  scale `(1, 1, 1)`, with feet at local `y = 0` and the face toward `+Z`. The
  components therefore align exactly if loaded together.
- Standalone roots are `controllable:false`; the combined root is
  `controllable:true`. Separate model roots do not share possession/movement, so
  the components exist for overlay/inspection tests, not as one actor.
- Fixture metrics: combined **9,415 verts / 11,856 tris / 129 parts**; head 2,857 /
  4,056 / 29; body 2,440 / 2,640 / 44; armour 4,118 / 5,160 / 56. They are engine
  fixtures, not catalog totals; the shipped dashboard catalog contains no
  procedural rows.
- Regenerate with `yarn vite-node tools/generate-people.ts`; verify checked-in
  files with `yarn vite-node tools/generate-people.ts --check`. Both write/check
  `crates/core/tests/fixtures/models/people/` and are never run automatically by
  build/test commands. The armour builder's `includeSword` option is enabled for the
  checked-in reference silhouette; the sword is a named `armour/sword` accessory
  group, not a fourth component category.

---

## Modular assembly library (13 assemblies / 58 components)

The shipped catalog is built from `cinematic.assembly/v1` roots that compose hidden
`cinematic.asset/v1` component definitions. Nothing is copied into the catalog: one
assembly is one possessable root whose leaves are instantiated from URI-cached GLB
sources. All 13 roots are identity placements (`t 0,0,0 · r 0,0,0° · s 1,1,1`) and
`controllable:true`. Identity roots do not imply identity leaves: the five animals and
three people place every component at identity, while five assemblies (the car, the
tank and all three environments) author non-identity component transforms to lay out
their parts.

| Sidebar group | Assembly (catalog handle) | Definition id | Components | Animation |
|---|---|---|---:|---|
| CINEMATIC ANIMALS | `assemblies/bay-horse` | `cinematic.animal.bay-horse.rig` | 1 | idle clip 2 autoplay |
| | `assemblies/donkey` | `cinematic.animal.donkey.rig` | 1 | idle clip 2 autoplay |
| | `assemblies/elk` | `cinematic.animal.elk.rig` | 1 | idle clip 1 autoplay |
| | `assemblies/grizzly-bear` | `cinematic.animal.grizzly-bear.rig` | 1 | idle clip 0 autoplay |
| | `assemblies/herring-gull` | `cinematic.animal.herring-gull.rig` | 1 | idle clip 3 autoplay |
| CINEMATIC ENVIRONMENT | `assemblies/forest-solduc` | `cinematic.environment.forest-solduc` | 189 | static |
| | `assemblies/landscape-trecime` | `cinematic.environment.landscape-trecime` | 146 | static |
| | `assemblies/shore-pfeiffer` | `cinematic.environment.shore-pfeiffer` | 112 | static |
| CINEMATIC PEOPLE | `assemblies/forest-ranger` | `cinematic.person.forest-ranger` | 3 | idle clip 0 autoplay |
| | `assemblies/harbour-warden` | `cinematic.person.harbour-warden` | 4 | idle clip 0 autoplay |
| | `assemblies/scarlet-knight` | `cinematic.person.scarlet-knight` | 4 | idle clip 0 autoplay |
| VEHICLES | `assemblies/car` | `vehicle.car.e30-style` | 5 | 4 wheel groups, `play=false` |
| | `assemblies/tank` | `vehicle.tank.t34-85-inspired` | 18 | turret/wheels/sprockets/idlers, `play=false` |

- **People** (11 component GLBs): three 53-joint MakeHuman/MPFB-derived actors
  exported from one armature per person as head, body, armour (+sword for the knight
  and warden). Every component declares the same clip index, so the `idle` group is
  phase-synchronized by the adapter.
- **Animals** (5 GLBs): single-body rigs from two sources. Bay Horse, Donkey, Grizzly
  Bear and Herring Gull are vinish.dev models under **CC BY 4.0** (attribution plus a
  modification statement are required: `"<title>" by vinish.dev
  (https://vinish.dev/free-3d-models/), CC BY 4.0`; per-model changes are listed in
  `public/assets/animals/ATTRIBUTION.md`). The Elk is “Old Deer Male” by CDmir on
  OpenGameArt under **CC0 1.0** (credit kept voluntarily). Quaternius supplies only
  the people animation library (UAL1 Standard, CC0), not any animal geometry. The
  assembly wraps the body leaf and autoplays its authored idle clip.
- **Vehicles** (8 GLBs): the coupe is a body plus four references to one wheel asset
  (the same URI is fetched once); the tank is an authored hull/turret with five road
  wheels, sprocket, idler and a static track band per side. Both use
  parameter-scrubbed groups (`play=false`) so the inspector can drive one group at a
  time; the tank tracks are static geometry with no track-motion clip.
- **Environments** (34 GLBs): three authored scenes assembled from terrain, rock,
  vegetation and prop leaves (Sol Duc conifer slope 189 leaves, Dolomites alpine
  basin 146, Pfeiffer Beach cove 112). They are static scenery: no animation groups.
- **Modularity contract:** components may reference an asset id or a nested assembly
  id; the car's four wheels prove the duplicate-reference path, and the people prove
  the shared-rig path. A group command addressed by `component` aliases its group
  (the shared state is never forked per leaf).
- **Startup:** `PREFERRED_INITIAL_MODEL_ID = cinematic.person.scarlet-knight` owns
  the single startup slot; without it the policy falls back to the first parseable
  sorted row. The preference is explicit because the alphabetically first row is now
  an animal (CINEMATIC ANIMALS).
- Components live in `assets/library/assets/` as hidden registrations: they never
  become rows, counts, search hits or load states. `assets/catalog/` stays empty, and
  the two uncatalogued technical fixture GLBs under `public/assets/fixtures/` are used
  only by the assembly browser gate. “Internal-only” means **no catalog row**, not
  inaccessible over HTTP: both fixtures stay publicly served from
  `public/assets/fixtures/` and are copied into `dist/` like every other public asset.
- **Quality claim and honest limits:** the library is coherent, textured,
  animation-ready game-cinematic content, not certified photorealism. The renderer
  now applies real prefiltered HDRI/IBL: a local CC0 Studio Small 08 source
  (`public/assets/ibl/`, with attribution/provenance) prefiltered offline to diffuse
  and specular RGB9E5+Zstd KTX2 cubemaps, staged in after GPU-ready load over a
  deterministic analytic hemispherical-gradient fallback, plus conservative
  thresholded HDR Bloom (settings in
  [Renderer and browser constraints](#renderer-and-browser-constraints)). That is one
  global studio environment, not per-scene HDRI lighting; optional regeneration is
  documented in
  [`tools/ibl-authoring/README.md`](./tools/ibl-authoring/README.md) and is not part
  of the default build/test/CI. Known gaps: SSAO, SSR, DOF and TAA remain unavailable
  on Bevy 0.20.1 WebGL2 and are not silently enabled; card-based tree canopies; no
  LOD, morph targets, no general KTX2 texture pipeline beyond the shared IBL
  cubemaps, and no promise of texture streaming; no collision shapes/colliders; no
  runtime water or authored cutscene in the shipped environments; static tank tracks;
  measured counts are instance totals (four wheels count the wheel source four times,
  not unique GPU memory); people keep the stock MakeHuman face/skin resolution and
  card-shell accessories. The prior single-knight art notes (plate wobble, painted
  brows, approximated blouse, flat tasset cards, scene lighting making vertical
  surfaces read grey) still apply to the knight components.
- **Build (authoring, repeatable, cache-only inputs except one pinned archive, all raw
  assets confined to `Temp/`):**

```bash
yarn vite-node tools/character-authoring/build.ts --all --workspace Temp/t54 --cache Temp/t34/cache
yarn vite-node tools/character-authoring/build.ts --bundle --workspace Temp/t54 --cache Temp/t34/cache
```

- **Evidence:** the assembly browser gate exercises the wasm animation seam against
  hidden fixtures; the dashboard smoke loads all 13 shipped assemblies one at a time,
  pins their measured totals and proves idle/vehicle motion plus a static environment
  baseline through real compositor pixels. Attribution and licences per family are in
  `public/assets/<family>/ATTRIBUTION.md` + `provenance.json`.

---

## Renderer and browser constraints

---

## Renderer and browser constraints

- **Bevy pinned exactly `=0.20.1`**; **wasm-bindgen pinned exactly `=0.2.130`** (crate
  and CLI must match). Rust toolchain **1.99.1**, edition 2024.
- Default backend: **WebGL2** (`bevy` feature `webgl2`).
- Optional backend: `CINEMATIC_BACKEND=webgpu yarn build:wasm` forwards the
  `cinematic-bevy/webgpu` Cargo feature. This is opt-in; the default build and CI do
  not claim WebGPU support.
- The browser build is **single-threaded**. GitHub Pages does not send COOP/COEP
  headers, so `SharedArrayBuffer`/threaded wasm is not used or promised. No custom
  server headers are required.
- The wasm-bindgen output is generated by the build tool into `public/pkg/`:
  `cinematic_engine.js` + `cinematic_engine_bg.wasm`, using `--target web`,
  `--no-typescript`, `--out-name cinematic_engine`. `public/pkg/` is git-ignored (the
  `.gitkeep` placeholder is the only committed file), and Vite copies it into `dist/`
  for deployment.
- **Lighting stack:** the runtime loads a prefiltered studio IBL pair at startup from
  `assets/ibl/studio_small_08_diffuse_rgb9e5_zstd.ktx2` and
  `assets/ibl/studio_small_08_specular_rgb9e5_zstd.ktx2` (derived from the local CC0
  Studio Small 08 source `public/assets/ibl/studio_small_08_1k.hdr`;
  `public/assets/ibl/ATTRIBUTION.md` and `provenance.json` record the source and
  pins). The analytic hemispherical-gradient environment stays as the deterministic
  fallback while the maps load or if either fails, and the camera swaps to the real
  `EnvironmentMapLight` only after both GPU-ready images exist. HDR Bloom uses the
  `Bloom::NATURAL` base with conservative overrides: intensity `0.10`,
  `low_frequency_boost: 0.0`, `high_pass_frequency: 0.5`, prefilter threshold `1.0` /
  softness `0.5`, and `BloomCompositeMode::Additive`, inheriting NATURAL curvature
  `0.95`, max mip `512` and scale `1`. Plain `Bloom::NATURAL` was rejected after the
  browser gate exposed 91 ±1-red cross-half pixels; these overrides keep bloom visible
  only on strong HDR emitters while it remains visibly active. SSAO, SSR, DOF and TAA
  remain unavailable on Bevy 0.20.1 WebGL2 and are not silently enabled; photorealism is
  **not certified**. Regeneration is optional and authoring-only: see
  [`tools/ibl-authoring/README.md`](./tools/ibl-authoring/README.md) (for example
  `yarn vite-node tools/ibl-authoring/build.ts --work-dir Temp/t8` from this package
  directory); it is never run by `yarn build`, tests, or CI.

---

## Controls

- **W/S** — forward/reverse along heading
- **A/D** — strafe right/left
- **ArrowLeft/ArrowRight or Q/E** — turn (native Bevy keyboard input; the canvas
  must have focus, e.g. after a pointer press. The dashboard feed does not synthesize
  these turn keys.)
- **V** — cycle camera views in the dashboard (`orbit → follow → pov → orbit`)
- **Esc** — release control (dashboard shortcut)
- Pointer drag — orbit; wheel — zoom (orbit/follow)
- **POV** is an explicit camera mode; possession is not required to view POV, but
  `take_control` enables movement.
- The live UI shows runtime/status, Bevy/backend metadata, per-model loaded state and
  live vertex/triangle/part counts, selection/control state, and engine snapshots.
  Camera and control state in the inspector come from the Rust snapshot.

The TypeScript wrapper feeds WASD through the exported `set_movement(forward,
strafe, turn)` method (with `movement(x, z)` and `key(code, pressed)` accepted when a
host provides them). It sends forward/strafe only; turn stays zero.

---

## Cutscene transport

A universal JSON source may carry an authored `cutscene` root object. The exact
schema (camera keyframe grammar, optional name/loop fields and any track support)
is documented with the model language in [`models/README.md`](./models/README.md);
this section only describes the fixed transport seam.

- **Authoring vs playback.** The JSON declares the clip `id`, duration and camera
  keyframes. The Rust/Bevy adapter owns the timeline: it evaluates camera
  keyframes and any ambient/procedural motion on the engine frame clock. The
  browser never advances a cutscene, never invents a duration, and never runs a
  second animation loop. It calls the synchronous wasm methods
  `play_cutscene(id)`, `pause_cutscene()`, `resume_cutscene()`,
  `seek_cutscene(seconds)` and `stop_cutscene()`, then reads the next
  `snapshot_json()` for status/time/camera authority.
- **Snapshot shape.** `snapshot_json()` additively reports
  `cutscene: { id, status, time, duration, cameraActive, unresolvedTargets }`.
  `status` is one of `idle`, `playing`, `paused`, `completed`; `id` may be
  `null`. `cameraActive: true` means a keyframe currently owns the camera (the
  stage displays `CUTSCENE` instead of `DIRECT`/`OBSERVE`). A legacy snapshot
  without the object normalizes to idle with zero time/duration, so old wasm
  builds keep working.
- **Control interaction.** `take_control` pauses an active cutscene, releases
  cutscene camera authority and switches to the direct camera; it does not stop
  or unload the model. Releasing control does **not** auto-resume playback — the
  transport stays paused until Resume is clicked. Starting another clip while
  one is playing calls `play_cutscene` for the new clip; the UI keeps no queued
  local playback state. Pause/Stop/seek are available without direct control;
  Resume is disabled while an entity is controlled because Rust rejects
  controlled resume. Pause/Resume/seek operate on the snapshot clock; the slider
  dedupes only one input+change gesture and clears that latch as soon as the
  authoritative time moves or the clip stops, so scrubbing backward to the same
  numeric second remains possible.
- **UI surface.** Film sources get a small `FILM` badge in the sidebar and a
  compact transport strip (Play, Pause/Resume, Stop, range seek, `mm:ss / mm:ss`
  time, optional `LOOP` tag). The selected loaded film owns Play; an active clip
  belonging to another source remains independently controllable
  (pause/resume/stop/seek) while inspecting other assets. Unresolved authored
  targets reported by Rust are warnings only — the dashboard never auto-loads
  missing entity files.
- **Live browser path (verified).** The integrated smoke drives the real generated
  wasm from Playwright Chromium: status/time and `CUTSCENE`/`DIRECT`/`OBSERVE`
  authority come from `snapshot_json()`, the seek slider calls the exported
  `seek_cutscene`, pause freezes the keyed clock, and take-control pauses the timeline
  without auto-resuming on release. Because Tidebreak's ocean is animated from world
  time, two paused-canvas screenshots still differ in the water region while the
  cutscene clock is provably frozen. See the verification evidence below.
- **Stop and possession.** With no controlled entity, `stop_cutscene` restores the
  camera/view reserved at play time and revalidates it against the live scene (an
  empty scene still gets a finite fallback frame). While an entity is controlled,
  Stop or unloading the cutscene source discards the timeline **and** the saved
  reservation without touching the possession camera/view/selection; a later release
  cannot resurrect the pre-play camera or auto-resume. Play itself remains rejected
  while controlled. The reviewed camera-angle convention is also fixed: cinematic
  keys derive orbit yaw/pitch from `position - target`, so pausing and orbiting or
  zooming moves radially along the same view ray instead of mirroring through the
  target.
- **Stale wasm builds.** The five cutscene methods are optional on the
  TypeScript engine interface; an older generated package still links, and the
  transport shows `Rebuild the engine for cutscene controls` instead of dead
  controls. `load_asset_json` is declared on the interface but also checked at
  call time: a stale package keeps every procedural row working and shows
  `Rebuild the engine for external asset loading` on an external row.

---

## Model sidebar: load and unload

The sidebar lists **every discovered source**, but startup deliberately loads only
**one deterministic default**: the explicit preferred source
`cinematic.person.scarlet-knight` (`assemblies/scarlet-knight`) when it is present and
parseable, otherwise the first parseable entry of the catalog as sorted by group
label, title, and id. Nothing else is generated at startup, nothing is loaded-then-
hidden, and an empty or failed default does not block browsing or loading another
source.

- Each row has an explicit **Load** checkbox and a separate **Inspect** button.
  Checking a procedural row calls `load_model_json`; checking an external manifest
  row calls `load_asset_json`. Unchecking always calls `unload_model` with the exact
  runtime root id from the synchronous load result. The checkbox is locked while a
  load is pending, so double clicks cannot create duplicate roots.
- External rows report renderer readiness separately from registration: `GLB
  pending` → `GLB ready` / `GLB failed`. A failed GLB shows the sanitized adapter
  error and a **Retry** action that unloads then reloads the same manifest (the
  terminal-failure path documented in `assets/README.md`). Retry works even when
  both calls land in one JS tick: each registration gets a new generation, the
  adapter re-arms the failed row and re-requests a failed source, while healthy
  sources stay cached at one fetch per URI. Renderer-measured source counts are
  exposed in the additive `asset.measured` row (and assembled instance totals in
  `assembly.measured`); the historical entity/model metric fields stay unchanged,
  so zero is never presented as an empty scene.
- Assembly rows (`assets/assemblies/**`, registration-only) register every library
  source once, then call `load_assembly_json`; the inspector shows the resolved
  leaf table with per-component status, non-terminal `warning` text and measured
  source counts, plus group/component animation controls backed by
  `animation_command_json`. Assembly rows report `kind: "assembly"` with
  `metrics.parts` = resolved component count and measured vertex/triangle
  instance totals; shared animation groups are phase-locked by the adapter, and a
  grouped leaf addressed by `component` aliases its group. Reusable component and
  nested-assembly definitions live under `assets/library/assets/**` and
  `assets/library/assemblies/**`: the dashboard eager-globs them
  (`libraryAssetSources` / `libraryAssemblySources`) and registers them into the
  core library registry after visible rows but before the first assembly load,
  with **no catalog row, count, search hit, runtime state or load**. Promotion is
  a file move into `assets/catalog/` or `assets/assemblies/`. The shipped tree
  promotes exactly the 13 assembly roots (all 58 components stay hidden) and leaves
  `assets/catalog/` empty.
- The card stays in the list after unload, marked `Unloaded`, with its chip and
  source-estimate metrics (procedural) or manifest metadata (external). Unloaded
  rows are not a filtered viewer of active models.
- **Inspect** works for loaded and unloaded sources: raw JSON, source metrics, and
  validation remain available. External inspection additionally shows the served
  GLB URI, declared local bounds, root placement, animation, live asset status and
  provenance (license/author/URL/attribution). For an unloaded source the engine
  actions (Focus/select, Take control) stay disabled and no source path is ever
  passed to `select`.
- Loading is **not** selection and does not protect IP: all model/manifest JSON is
  shipped to the browser and can be inspected/copied while unloaded. The Rust
  catalog is active-only, so headers, cards, and inspector counts describe the
  loaded subset (`1 / 13 loaded`), never a pretend-live total of every source.
- Unloading the controlled/selected root releases the local input feed and clears the
  request/selection, then follows the Rust snapshot. Deselecting everything is valid:
  the canvas stays live and `ready`, the header reads `0 / N`, and the scene is empty.
- Reloading an unloaded source loads it again from its retained raw JSON with no
  duplicate root; the card metrics come back from the new snapshot/load summary.
- No localStorage persistence is added; load state is per page session.

---

## Build prerequisites

- **Rust 1.99.1** with `rustfmt`, `clippy`, and target `wasm32-unknown-unknown`
  (`rust-toolchain.toml` pins all three).
- **wasm-bindgen CLI 0.2.130** — must match `Cargo.lock` exactly:
  ```sh
  cargo install --locked wasm-bindgen-cli --version 0.2.130
  ```
- **Node 24** and **Yarn 1.22.22**.
- Linux native tests do not need GPU/display libraries; Bevy is feature-gated for the
  wasm build. The browser smoke needs Playwright Chromium.

```sh
yarn install
```

## Build, test, run

Run these from this package directory:

```sh
# TypeScript
yarn typecheck                 # app tsconfig + tools tsconfig
yarn test:ts                   # Vitest: source + dashboard
yarn lint:strict               # ESLint strict, package-local config

# Rust
yarn cargo:fmt                 # cargo fmt --all -- --check
yarn test:rust                 # cargo test --workspace --locked (native, no GPU)
yarn cargo:clippy              # cargo clippy --workspace --all-targets --locked -- -D warnings
yarn cargo:check               # cargo check --workspace --locked

# Build the real wasm runtime and dashboard
yarn build:wasm                # vite-node tools/build-wasm.ts → public/pkg/
yarn build:dashboard           # vite build → dist/
yarn build                     # both, in that order

# Serve the built app
yarn preview

# Real headless-browser acceptance (requires `yarn build` first)
yarn playwright install chromium
yarn smoke:browser --timeout 600000  # 13-assembly shipped library pass
yarn gate:assembly                   # real-wasm assembly gate (hidden fixtures)
```

`yarn vite-node tools/generate-people.ts --check` verifies the procedural character
fixtures under `crates/core/tests/fixtures/models/people/` have not drifted; it is a
deliberate authoring check, never part of `yarn build` or the test commands.
Optional IBL regeneration is likewise authoring-only and documented in
[`tools/ibl-authoring/README.md`](./tools/ibl-authoring/README.md)
(`yarn vite-node tools/ibl-authoring/build.ts --work-dir Temp/t8` from this package
directory); it is not part of `yarn build`, tests, or CI.

`yarn build:wasm` asks `cargo metadata --format-version 1 --no-deps` for the effective
`target_directory` instead of hardcoding a path: in the monorepo the root Cargo config
moves artifacts to `<repo>/.rust/target`; a standalone checkout uses `./target`. It then
runs exactly:

```sh
cargo build --release --locked --target wasm32-unknown-unknown -p cinematic-wasm
```

and verifies the CLI version, the actual release `.wasm`, the generated
`cinematic_engine.js`/`cinematic_engine_bg.wasm` artifacts, and the absence of generated
`.d.ts`. A missing/mismatched `wasm-bindgen` is reported with the exact install command.

Development server: `yarn dev` (Vite root is `demo/`; public wasm is served from
`public/pkg/`). The dashboard is not required by the library and vice versa.

---

## Static fallback vs live runtime

If `public/pkg/` has not been built (or the wasm/WebGL init fails), the dashboard still
renders a browsable static catalog, raw JSON inspection, and clearly labelled
"Static preview" camera buttons. That fallback is intentional UX and is **not** proof
the engine works. Engine-owned actions (focus/select/take control/release, load
checkboxes, live movement) remain disabled without a live engine. The CI smoke treats
the fallback as a failure and only passes on `data-engine="live"`, `ready` runtime
status, the deterministic preferred-person startup (`13 sources · 1 / 13 loaded`),
sequential load/ready/unload of all 13 assemblies with their exact measured totals,
real animated pixels for a people and an animal idle clip, a driven car wheel group,
a static environment baseline, the startup person moving as one controlled root, and
live selection/control/unload.

`tools/smoke-browser.ts` starts Vite preview programmatically on an ephemeral loopback
port, launches full Playwright Chromium with
`--no-sandbox --disable-dev-shm-usage --use-angle=swiftshader
--enable-unsafe-swiftshader`, asserts the generated `dist/pkg/*.wasm` responses are
actually served, requires both `dist/assets/ibl/studio_small_08_{diffuse,specular}_rgb9e5_zstd.ktx2`
outputs byte-identical to their `public/assets/ibl/` sources, proves the real page
requested both URIs with HTTP 200 (same-origin, no failures), then:
- requires startup to load exactly `cinematic.person.scarlet-knight` (`1 / 13`) and
  verifies the other twelve assembly rows are visible but unloaded with no fabricated
  metrics/status, the exact 13-title/group thumbprint, and zero legacy FILM badges;
- inspects the startup assembly (definition id, authored leaf table, idle group, root
  placement, exact measured totals) and unloads it to prove `0 / 13` keeps the canvas
  and engine live;
- loads the 13 assemblies **strictly one at a time**: waits for the terminal `ready`
  assembly status, asserts the exact card/entity/assembly-summary metrics and clip
  inventory, then unloads back to `0 / 13` before the next load (environments with
  189/146/112 leaves are never loaded together);
- proves animation with real compositor pixels: the autoplaying people idle clip and
  an animal idle clip must change frames over elapsed time, and the static Pfeiffer
  Beach environment must be pixel-identical over the same interval;
- drives the car's `wheel-front-left` group (clip 3, play, speed 1) through the visible
  assembly inspector, asserts the exact per-leaf desired state that comes back in the
  snapshot, and proves the wheels move pixels;
- takes control of the startup person once, moves it with W (entity position delta,
  no canvas focus needed), cycles CHASE/POV/ORBIT, and releases — body/head/armour/
  sword move as one root;
- verifies the built tree carries all 58 component GLBs the hidden library manifests
  reference plus the two internal fixture GLBs, then reloads the startup person for
  the final screenshot and reports page/console/network failures. It tolerates only
  narrow, explicitly listed software-GPU fallback messages; contract, HTTP 404,
  external-request, or WebGL driver errors fail the run. The documented invocation is
  `--timeout 600000` (or `CINEMATIC_SMOKE_TIMEOUT_MS`); the guarded default is 600 s.

Cutscene content is intentionally absent from this smoke: no shipped assembly carries
an authored cutscene, so the run asserts zero FILM badges instead of faking a phase.
Cutscene transport/engine semantics stay covered by the Rust core/bevy tests and the
assembly browser gate.

---

## CI and GitHub Pages

`.github/workflows/ci.yml` runs on pushes to `main`, pull requests, and manual dispatch:

1. Node 24 + Yarn 1 install (frozen lock when present).
2. Rust 1.99.1 with rustfmt/clippy/wasm target, Rust cache.
3. `cargo install --locked wasm-bindgen-cli --version 0.2.130`.
4. `cargo fmt --check`, `cargo test --workspace --locked`, clippy `-D warnings`.
5. `yarn typecheck`, `yarn test:ts`, `yarn lint:strict`.
6. Playwright Chromium install.
7. `yarn build` (release wasm + dashboard) then `yarn smoke:browser` against the built
   `dist/` — a real browser run, not a static-file smoke.
8. Upload the `dist/` directory as the Pages artifact.

Only a **push to `main`** reaches the deploy job, which uses
`actions/configure-pages@v5`, `actions/upload-pages-artifact@v3`, and
`actions/deploy-pages@v4` with `pages: write` / `id-token: write` and a `pages`
concurrency group. The app uses Vite `base: './'`, so the same `dist/` works at a
project Pages path. No local command deploys or fakes deployment.

In an independent checkout the workflow is at the repository root, so all paths are
package-relative as written.

---

## Verification evidence

> **Current state (2026-12-17).** The shipped catalog is the **13-assembly / 58-component
> GLB library** and nothing else; startup is the explicit preferred person assembly
> (`13 sources · 1 / 13 loaded`), with prefiltered studio IBL and conservative
> thresholded HDR Bloom. The T70/T71 section below records the promoted-library
> baseline before the IBL/Bloom pass, and the T25/T41/T46/T48 and earlier sections are
> kept as **historical** evidence for the iterations that built them (their `1 / 15`
> and `1 / 11` counts describe those trees, not this one). Photorealism remains **not
> certified**; see the limitation list in
> [Modular assembly library](#modular-assembly-library-13-assemblies--58-components).

### 2026-12-17 IBL/Bloom verification

Final production state verified in this tree on 2026-12-17 from
`packages/typecrate/cinematic`:

- **Look stack:** prefiltered Studio Small 08 diffuse/specular RGB9E5+Zstd KTX2 IBL
  (raw HDR 1,508,872 B SHA-256
  `f6a989f89432eb4eee3191364a9c1ceed195c4ec3544173a3c04fd96cb91d0ba`; diffuse 19,720 B
  SHA-256 `bc4004ee7d45efbad2475fdfb23ebedfb9d89ea5c01a44768fdb1a8feeeb2d29`;
  specular 1,600,037 B SHA-256
  `6c4ebcce439580e280991d46b26fc2fe375e6c581b1148f5d57362dd7ab3b49e`),
  staged over the deterministic analytic hemispherical-gradient fallback, on the
  HDR + TonyMcMapface + MSAA4 camera. Bloom is the conservative thresholded config in
  `crates/bevy/src/lib.rs` (`cinematic_bloom`): intensity `0.10`,
  `low_frequency_boost: 0.0`, `high_pass_frequency: 0.5`, prefilter threshold `1.0`,
  softness `0.5`, `BloomCompositeMode::Additive`, inheriting NATURAL curvature `0.95`,
  max mip `512`, scale one. It replaced plain `Bloom::NATURAL` after a real gate
  exposed 91 ±1-red cross-half pixels; final Bloom remains visibly active (diagnostic
  BoomBox bloom halo), while exact paused/independent/shared-group frames pass.

| Command | Outcome |
|---|---|
| `cargo fmt --all -- --check` | pass |
| `cargo test --workspace --locked` | pass — **145 tests** (24 bevy + 121 core/integration), 0 failed |
| `cargo clippy --workspace --all-targets --locked -- -D warnings` | pass |
| `cargo check --workspace --locked` | pass |
| `cargo check -p cinematic-bevy --target wasm32-unknown-unknown --locked` | pass |
| `yarn typecheck` | pass |
| `yarn lint:strict` | pass |
| `yarn vitest run` | pass — **142 tests / 8 files** |
| `yarn build` | pass — final wasm **33,226,156 B**, SHA-256 `fb89789df9916ca043d99da61269553c90c690508436f730f9c6ef054ad2fcea`; `public/pkg` and `dist/pkg` identical; dashboard 456.63 kB JS / 27.82 kB CSS |
| `yarn gate:assembly` | pass on final configuration twice (`Temp/t12/gate-config1/`, `Temp/t12/gate-final/`): paused **0 / 518400**; independent leftPaused **0 / 259200**, rightPaused **0 / 259200**; sharedPairVsSolo **0 / 518400**; seek halves **0**; moving/seek diffs present. Evidence: `Temp/t12/gate-final/gate-report.json`, 15 PNGs, `Temp/t12/gate-assembly-final.log` |
| `CINEMATIC_SMOKE_TEMP=Temp/t12/smoke yarn smoke:browser --timeout 600000` | pass — all 13 assemblies, both KTX2 dist hash checks + actual same-origin HTTP 200 requests, people/animal/car motion, static environment exact 0 changed, startup person/control. Evidence: `Temp/t12/smoke/`, `Temp/t12/smoke-browser-final.log` |

- **Visual inspection:** `Temp/t12/smoke/cinematic-browser.png` shows the startup
  Scarlet Knight lit and detailed with readable specular highlights and no
  pink/black/fallback canvas. The earlier T11 visual assessment called the exposure
  moody/dim but clearly lit; photorealism remains **not certified**.
- **Environmental disclosure:** initial T11 browser attempts SIGTRAPed when Chromium's
  TMPDIR was on `/run/media`; the final browser gate and smoke ran with a browser-only
  `TMPDIR=/tmp/opencode` workaround (pre-approved), with all evidence remaining under
  the package `Temp/`.
- **Verification gaps:** character-authoring `--browser` mode was **not run**: its
  generated per-variant workspace/cache inputs were absent and running it would
  require the ~950 MB character-pack generation flow; its static serving change was
  typechecked/linted, and the main smoke covers the actual IBL requests. SSAO, SSR,
  DOF and TAA remain unavailable on Bevy 0.20.1 WebGL2 and are not silently enabled;
  no external photoreal reference comparison was performed, screenshots are headless
  SwiftShader captures, and photorealism remains **uncertified**.

### Promoted library + dashboard/smoke integration (T70/T71, historical baseline)

Verified in this tree on 2026-12-16 against the promoted library (58 GLBs, 13
assemblies) and the rebuilt release wasm. Commands run from
`packages/typecrate/cinematic`:

| Command | Outcome |
|---|---|
| `yarn vite-node tools/generate-people.ts --check` | pass — 4 procedural fixture sources match the generator |
| `yarn typecheck` | pass — `tsconfig.json` + `tools/tsconfig.json` |
| `yarn lint:strict` | pass — 0 warnings in `src demo tools` |
| `yarn vitest run` | pass — **142 tests / 8 files** |
| `cargo fmt --all -- --check` | pass |
| `yarn cargo:clippy` | pass — `--all-targets --locked -- -D warnings` |
| `cargo test --workspace --locked` | pass — **139 tests** (18 bevy adapter + 121 core/library tests) |
| `yarn build` | pass — wasm 33,216,181 B + dashboard (456.63 kB JS / 27.82 kB CSS) |
| `yarn gate:assembly` | pass — hidden-fixture assembly gate (measured instance 14,670 verts / 24,400 tris, 15 screenshots under `Temp/t48/gate/`) |
| `yarn smoke:browser --timeout 600000` | pass — full 13-assembly pass, evidence under `Temp/t71/smoke-final/` |

The smoke's exact per-assembly measured totals (loaded one at a time, unloaded
between loads):

| Assembly | Leaves | Verts | Tris | Groups |
|---|---:|---:|---:|---|
| Bay Horse | 1 | 28,508 | 27,997 | idle 2 |
| Donkey | 1 | 23,179 | 25,998 | idle 2 |
| Elk | 1 | 3,207 | 4,924 | idle 1 |
| Grizzly Bear | 1 | 20,984 | 25,997 | idle 0 |
| Herring Gull | 1 | 17,315 | 21,997 | idle 3 |
| Forest — Sol Duc | 189 | 798,219 | 905,150 | none |
| Landscape — Trecime | 146 | 1,176,401 | 988,486 | none |
| Shore — Pfeiffer | 112 | 613,175 | 1,003,433 | none |
| Forest Ranger | 3 | 76,486 | 131,697 | idle 0 |
| Harbour Warden | 4 | 116,533 | 170,128 | idle 0 |
| Scarlet Knight (startup) | 4 | 149,587 | 189,058 | idle 0 |
| E30-style coupe | 5 | 86,980 | 115,775 | 4 wheel groups |
| T-34/85 tank | 18 | 228,530 | 98,080 | turret + 6 running-gear groups |

Motion proof (real compositor pixels, 706×695 canvas, 490,670 px): people idle
**3,866 changed / 806 strong**, animal idle **3,841 / 391**, driven car wheel group
**1,147 / 283**, static Pfeiffer Beach **0 / 0** over the same elapsed interval. The
controlled startup person moved as one root (entity position delta **3.75**) and the
camera cycled CHASE → POV → ORBIT. The run also proves 13 source rows, the preferred
startup `1 / 13`, `0 / 13` clear-all with a live canvas, zero FILM badges, 58 served
component GLBs, and no page/console/network failures.

Catalog/startup semantics pinned by the tests: `src/tools/catalog.test.ts` globs the
real `assets/assemblies/*.json` set (13 exact ids/titles/groups/order/leaf counts) and
the 58 hidden `assets/library/assets/*.json` manifests, and proves
`createAssetCatalog(assets/catalog/*.json)` is empty. `demo/src/app.test.ts` pins
`PREFERRED_INITIAL_MODEL_ID = cinematic.person.scarlet-knight`, the fallback to the
first parseable row when it is absent/unparseable, the `count` cap, and the shipped
glob picking the person assembly even though the sorted catalog starts with Bay Horse.
`demo/src/assembly-app.test.ts` mounts the dashboard with a preferred-id assembly and
proves startup registers/loads only that assembly (never the first sorted procedural
row).

Not verified / honest gaps (this recorded run predates the shared prefiltered IBL +
subtle Bloom pass described in
[Renderer and browser constraints](#renderer-and-browser-constraints)): no external
photoreal reference comparison (the library is game-cinematic quality, not certified
photoreal); card canopies, no LOD or general KTX2 texture pipeline beyond the shared
IBL cubemaps, static tank tracks, no runtime water; the assembly gate remains
the animation-transport authority, and this smoke drives only the car's
`wheel-front-left` group — the tank's turret and running-gear groups are structurally
pinned in the inspector but not pixel-driven; and the screenshots are headless
SwiftShader captures, so GPU-specific visual differences are out of scope.

### Assembly runtime hardening (T41/T46/T48, historical runtime baseline)

The current `cinematic.assembly/v1` runtime is the T41/T46/T48 line:

- **T41** fixed failed-entry/source retry (including unload+reload in one JS tick),
  measured-clock group phase synchronization, the resolved 64-group cap, silent
  animation no-ops (non-terminal per-leaf `warning`), raw-document atomicity, the
  `AnimationGraph` cleanup path, non-indexed triangle counts, unknown command
  fields and procedural same-id reload stamping.
- **T46** independently reviewed that runtime and judged it safe for broad content
  promotion, with one caveat: commands issued before leaf readiness failed the
  leaf terminally instead of warning.
- **T48** closes that caveat: spawn-time validation now uses only the authored
  clip/group state, so pre-ready invalid-clip/no-player commands are preserved and
  surface the documented warning once the scene is ready; authored invalid clips
  still fail at spawn. Legacy animated assets now release their single
  `AnimationGraph` on reload/unload too.

Verification in this tree (details in each task report):

- Rust `cargo test --workspace --locked` — **139 tests** (18 Bevy adapter tests,
  121 core integration tests).
- TypeScript `yarn vitest run` — **132 tests** in 8 files.
- `yarn build` — release wasm + dashboard pass.
- `yarn gate:assembly` — extended real-browser gate: retry after deliberate 404s,
  warnings (including pre-ready commands), failure paths, unload during pending,
  independent-group pause/speed/seek, staggered shared-group phase coherence.
  Evidence: `Temp/t48/gate/gate-report.json` + canvas screenshots.
- `yarn smoke:browser --timeout 300000` — legacy 15-source pass unchanged.

### Open-base cinematic knight set (T25)

Verified in this tree on 2026-12-15 with the pinned Blender 4.5.17 LTS + MPFB
2.0.18 (isolated `Temp/` env/caches, no OS temp) and production cinematic wasm:

- `yarn vite-node tools/character-authoring/build.ts --generate --workspace Temp/t25 --cache Temp/t23/cache`
  — pass; four GLBs from one source scene/rig (bytes / triangles):
  combined 29,541,556 / 188,726; head 7,595,792 / 31,180; body 16,320,944 /
  49,092; armour 13,409,284 / 108,454. Armour is 41 rigid plate/trim objects
  (`KnightBase_Armour_*`) fitted against the merged clothed-surface proxy;
  generation asserts every plate is parented to KnightBase, rigidly weighted to
  real rig bones, UV-mapped and tangent-complete, and reports the clearance probe
  (930/25,970 outer vertices have cloth within 4 mm on a grazing probe; the
  authoritative check is the rendered GLB).
- Repeatability: two fresh generations produced identical geometry fingerprints
  (`structuralSha256` combined `3e53db57…`, head `8e7b6dca…`, body `8c12b2c1…`,
  armour `4e668144…`). Byte hashes are not stable because Blender's glTF exporter
  duplicates tangent-space seam vertices differently across identical runs; the
  inspector's triangle/material fingerprint is the deterministic check, and
  `--inspect` refuses a published set that no longer matches it.
- `--inspect` — pass: exact component partition (head+body+armour = combined),
  identical inverse bind matrices/joint order, identity roots, one skin, no
  cameras/lights/animations/helpers, valid UV/TANGENT/PBR/alpha, budgets
  (combined 40 MB, armour 26 MB, textures 28 MB; actual combined texture bytes
  18.1 MB).
- `--render` — 28 Blender re-import renders of the shipped bytes (front/back/3⁄4
  for all four, head/torso/leg close-ups, posed arm and posed joints for combined
  and armour, plus an assembled head+body+armour render). Imported skinning proofs
  pass (body upperarm, skirt thigh, armour upperarm). Visual inspection found a
  coherent adult knight with plate, ivory blouse, navy skirt, boots and burgundy
  hair; no invisible/upside-down geometry, no nude body leakage, and the assembled
  render matches the combined render. Documented art gaps: plate-scale surface
  wobble, flat tasset cards, exaggerated bust lobes, narrow front greave seam,
  stock face/skin, card hair.
- `--browser` — production wasm loads the three components together and the
  combined file after unloading them; both report the declared bounds, the
  combined actor is one entity, and the component-vs-combined canvas diff is
  1,799 changed pixels (1,481 strong) of 1,080,000 (<0.2 %), i.e. the components
  are pixel-aligned with the combined export. Isolated body/armour captures prove
  the runtime's grey blouse chest and dark skirt/boot bands are the adapter's hard
  warm key + strong cool ambient (surface-orientation shading), not texture or
  load corruption.
- `--promote` — copies only the four GLBs to `public/assets/people/` and writes
  `provenance.json` (SHA-256, byte count, triangles, bounds, VRAM, licences,
  recipe/lock/toolchain). Published hashes: combined `b3393022…`, head
  `4be469ba…`, body `5531385b…`, armour `c779a0f6…`.
- Package checks — `yarn typecheck`, `yarn lint:strict`, `yarn test` (Rust
  workspace 111 tests + vitest 6 files / 117 tests), `yarn build:dashboard` pass.
- `yarn smoke:browser --timeout 300000` — pass against the final `dist/`:
  `1 / 15` default Relay Spire, 14 unloaded rows, Tidebreak exact +9,168/+16,884,
  `0 / 15` clear, all 15 toggled (35,355 verts / 52,304 tris), all six external
  GLB sources ready, combined cinematic knight possessed and moved
  `29.00, 0.85, 6.04 → 29.00, 0.85, 6.86` as one root, 14 remaining after controlled
  unload, static baseline 0 changed pixels, paused beach wave diff 144,136 px,
  final screenshot beach-only `1 / 15`; no page/console/network errors (one
  tolerated SwiftShader performance log).

### External GLB/PBR vertical slice + full dashboard pass (T17, historical)

Verified in this working tree on Linux x64 on 2026-12-15 with Node 24.19.0,
Yarn 1.22.22, Rust 1.99.1, wasm-bindgen CLI 0.2.130, and Playwright Chromium
(SwiftShader WebGL2), after the final source changes:

- `yarn vite-node tools/generate-people.ts --check` — pass
  (`[people] 4 sources match the generator`).
- `yarn typecheck`, `yarn lint:strict`, `cargo fmt --all -- --check`, and
  `cargo clippy --workspace --all-targets --locked -- -D warnings` — pass.
- `yarn test` — pass: `cargo test --workspace --locked` **111 tests** (10 Bevy
  asset-runtime/placement + 20 external assets + 7 characters + 17 cutscene +
  24 engine integration + 15 generation + 7 models + 11 motion; core/wasm unit
  and doc targets 0) and `yarn vitest run` **6 files / 116 tests** in jsdom. The
  external-asset tests pin the full manifest contract, URI policy,
  duplicate detection, pending/ready/failed transitions, unload-while-pending,
  snapshot legacy shape, catalog grouping/readiness display and Retry = unload +
  reload; no prior procedural/character assertion was removed or weakened.
- `yarn build` (release wasm + dashboard) — pass. wasm-bindgen emitted
  `public/pkg/cinematic_engine.js` (**117,439 bytes**) and
  `public/pkg/cinematic_engine_bg.wasm` (**32,977,174 bytes**); Vite emitted
  `dist/assets/index-DgSESl15.js` (294.88 kB) and `index-Dyk7lJPN.css`
  (26.00 kB). The `dist/pkg/cinematic_engine_bg.wasm` copy matched `public/pkg/`
  by SHA-256 (`6fc3c756…f3e226`).
- `yarn smoke:browser --timeout 300000` — pass against the final `dist/` in full
  Playwright Chromium with real WebGL2 (SwiftShader), no static fallback:
  - startup loaded exactly `architecture/relay-spire` (**1,537 vertices /
    1,888 triangles**, header `1 / 11`, `10 unloaded sources`);
  - loading Tidebreak from its checkbox produced exactly +9,168 verts / +16,884
    tris (`2 / 11`, 10,705 / 18,772) and unloading it returned to `1 / 11`;
  - clear-all reached `0 / 11` with the engine/canvas live and ready; loading all
    eleven checkboxes reached `11 / 11`, **35,355 vertices / 52,304 triangles**,
    with both GLB rows `pending` → `ready` and no fabricated external metrics.
    Every loaded source was inspected; the three modular character components and
    both GLB fixtures stayed `controllable:false` (inspected-only), while the
    combined character and procedural scene roots kept possession enabled;
  - unload + reload of `landscape.tideglass-isle` returned the exact 35,355-vertex
    total with no duplicate root; the all-eleven canvas measured 706×694 draw
    buffer, 424 unique colors, non-dark ratio 0.316, luminance range 249.1;
  - Sun Skiff W movement moved `12.17, 6.14, -7.08` → `12.17, 6.14, -1.67`
    (Δ 5.41) through the dashboard feed and then → `12.17, 6.14, 2.21` (Δ 3.88)
    through native canvas focus; unloading the **controlled** Sun Skiff produced
    OBSERVE/no selection, ten remaining loaded roots (34,406 procedural
    vertices), and no stuck input;
  - the real Tidebreak cutscene played/paused/resumed, paused clock stayed frozen
    across a 520 ms read, seek landed at exactly 6.000s (`00:06 / 00:22`), a
    repeat seek back to 6.0 after advancing to 6.34s reached 6.000s,
    take-control paused at 6.38s (`DIRECT`/`CHASE`), release stayed paused,
    Stop-while-controlled kept `DIRECT` and live movement, completion reached
    exactly 22s without loop wrap, and unload-while-playing returned idle with
    ten roots and no autoplay;
  - static pixel baseline: after removing the two GLB fixtures the eight
    remaining procedural roots changed **0 / 0** pixels of 490,670 across 900 ms;
    the paused beach wave frames changed **163,503 / 71,512 strong** of 450,428;
  - final beach-only scene: Tidebreak selected (`1 / 11`, 9,168 verts / 16,884
    tris), final paused frames changed **132,589 / 31,715 strong**, canvas
    706×638, 379 unique colors, non-dark ratio 0.579, luminance range 249.8, and
    `Temp/cinematic-browser.png` was written (**582,125 bytes**);
  - no page errors, no non-benign console errors, no failed HTTP responses, no
    external/remote requests, no failed network requests. The only console
    warnings were two SwiftShader `outsideRenderPass queueSerial` performance
    messages.
- Request-count evidence (independent T17 Playwright capture against the same
  final `dist/`): loading each fixture once through its sidebar checkbox produced
  exactly **one** HTTP 200 `model/gltf-binary` response for
  `/assets/fixtures/BoomBox.glb` and exactly **one** for
  `/assets/fixtures/RiggedFigure.glb`; zero `.meta`, zero `#label`, zero embedded
  `.png`/`.jpg` requests. The shipped bytes still hash to
  `f8b91844…c0bc8f15` (BoomBox, 10,614,184 B / CC0-1.0 / Microsoft) and
  `d6be8541…eb38cf5` (RiggedFigure, 50,116 B / CC-BY-4.0 / Cesium) as documented
  in `public/assets/fixtures/ATTRIBUTION.md`.
- Failure/retry evidence (same T17 final `dist/`): intercepting the first
  RiggedFigure request with HTTP 404 made the row show `GLB failed` with the
  sanitized error `failed to load assets/fixtures/RiggedFigure.glb`, an enabled
  **Retry** action, an error-highlighted (still registered/loaded) card and a
  `degraded` runtime header — never an indefinite pending spinner. Clicking Retry
  ran the documented unload + reload: exactly one new request (HTTP 200) reached
  `GLB ready`, the row error cleared, Retry disappeared and the runtime returned to
  `ready`. T15's browser slice separately proved terminal `failed` for a missing
  GLB, a missing scene index and a missing animation clip.
- RiggedFigure bounds/orientation resolution: the GLB is Z-up bind space and its
  scene root `Z_UP` matrix converts it to Y-up; the renderer adds no extra
  rotation, so the manifest root stays identity and the figure renders upright.
  The previous manifest declared the bind-pose accessor box pushed through the
  scene nodes (`1.44992` tall, `0.19498` deep), while T15 had measured a narrower
  first-keyframe skinned box (`0.27480` half-width). T17 sampled all 57 LINEAR
  animation channels at 129 times across the 1.25 s clip and skinned the mesh,
  giving the envelope `min [-0.5894606932, -5.94e-8, -0.1309195599]`,
  `max [0.5894630096, 1.4761413549, 0.2399555521]`. The manifest and its
  attribution/docs now declare the outward-rounded box
  `min [-0.589461, 0, -0.130920]`, `max [0.589464, 1.476142, 0.239956]`;
  core's pivot is `24.000001, 0.738071, 3.054518` and the live UI read
  `24.00, 0.74, 3.05`. Selection frames the whole upright figure (no absurd crop)
  and the 900 ms animation capture changed **6,282 pixels / 5,064 strong** in
  the figure region; the narrower first-keyframe box is superseded because later
  clip poses reach the full T-pose arm span.
- Visual inspection of the actual dashboard: `Temp/t17/boombox.png` shows a
  recognizable glossy PBR BoomBox with base-color detail, metallic/roughness
  response, blue emissive dial and antenna; `Temp/t17/rigged-a.png`/`rigged-b.png`
  show the upright animated figure; `Temp/t17/scarlet-knight.png` and
  `Temp/t17/crystal-grove.png` show the pre-existing people/landscape art still
  lit and saturated (not blanked/darkened) under HDR + TonyMcMapface + MSAA4 +
  analytic environment lighting.
- T17 integration fix: the smoke's final "empty the scene except Tidebreak" loop
  was iterating **every** non-beach row, including the two external fixtures that
  had just been unloaded for the pixel baseline. Clicking their unchecked boxes
  reloaded them, so `0 / 11` was unreachable and the run only ended at the 630 s
  watchdog. The loop now skips the external rows already unloaded for the
  baseline (the preceding `8 / 11` assertion proves that state), and the run above
  completes in ~55 s. No runtime source changed for this fix; only the smoke
  control-flow did.
- Known gaps kept explicit: this is a working PBR/GLB **foundation**, not final
  photoreal delivery. There is still no realistic scanned/hero human, no
  real-world landscape/terrain asset, no licensed HDR/IBL map (the current
  environment is an analytic 1×1×6 gradient), no morph targets, compressed
  textures, root motion or playback controls, no measured external vertex/
  triangle reporting, no LOD/streaming and no calibrated photoreal material/
  lighting pipeline.

### Modular character + beach pass (pre-T16 historical)

Verified in this working tree on Linux x64 on 2026-12-14 with Node 24.19.0,
Yarn 1.22.22, Rust 1.99.1, wasm-bindgen CLI 0.2.130, and Playwright Chromium
(SwiftShader WebGL2), after the final source changes:

- `yarn typecheck` — pass (app + tools projects).
- `yarn test` — pass: `cargo test --workspace --locked` **83 tests**
  (2 Bevy + 17 cutscene + 24 engine integration + 15 generation + 7 models +
  7 character + 11 motion; core/wasm unit and doc targets 0) and `yarn vitest run`
  **6 files / 100 tests** in jsdom. The added character coverage pins parse/generate
  counts for all four `people/` documents, mesh-for-mesh component/combined
  equivalence, ordered bounds union, shared root transforms, the inspect-only
  component roots versus the single possessable combined root, AABB scene placement
  clearance, the downward sword tip below its grip, and the reference
  material/ground/height anchors. Dashboard/snapshot tests pin the `controllable`
  snapshot flag and the disabled/enabled `Take control` state for inspect-only
  versus controllable roots.
- `yarn lint:strict`, `cargo fmt --all -- --check`, and
  `cargo clippy --workspace --all-targets --locked -- -D warnings` — pass.
- `yarn build:dashboard` — pass. Vite emitted `dist/assets/index-BkLXhELu.js`
  (284.47 kB) and `dist/assets/index-CfJ9WLNL.css` (25.17 kB), bundling the nine
  raw model sources. The generated wasm in `public/pkg/` is unchanged by this
  models/TS-only change (the Rust engine was not edited) and was served by the
  smoke from `dist/pkg/` (HTTP 200, `application/wasm`).
- `yarn smoke:browser --timeout 180000` — pass against `dist/` in full Playwright
  Chromium with real WebGL2 (SwiftShader), no static fallback:
  - startup loaded exactly `architecture/relay-spire` with **1,537 vertices /
    1,888 triangles** (header `1 / 9`); the other eight sources stayed visible,
    unchecked, and labelled `source est.`;
  - inspecting the unloaded Tidebreak film exposed `landscapes/tidebreak-cove.json`,
    `Tidebreak Arrival`, `tidebreak-arrival`, `00:22 · one-shot`, `5 camera · 0
    tracks`, a disabled Play, and no LOOP tag; checking its Load box raised the live
    header to `2 / 9`, **10,705 vertices / 18,772 triangles**, exactly
    +9,168 verts / +16,884 tris, with a `FILM` badge; unchecking it returned to
    exactly Relay-only `1 / 9` without disturbing other rows;
  - clear-all reached `0 / 9` with the engine/canvas still live (`ready`, no
    fallback, Take control disabled); loading every checkbox reached `9 / 9`,
    **35,355 vertices / 52,304 triangles**, with exact per-card counts
    (1,537/1,888, 1,185/1,764, 9,168/16,884, 3,686/6,908, 9,415/11,856,
    4,118/5,160, 2,440/2,640, 2,857/4,056, 949/1,148). Every loaded source was
    inspected; `selectModel` asserts the three modular components' `Take control`
    action is disabled with the inspect-only title, while the combined character and
    the scene roots keep it enabled. Sun Skiff remains the browser movement fixture;
    the focused Rust test additionally proves the combined character root is the only
    possessable character root;
  - unloading/reloading `landscape.tideglass-isle` returned the 35,355-vertex total
    with no duplicate root; the all-nine canvas measured 706×694 draw buffer,
    432 unique colors, non-dark ratio 0.316, luminance range 249.3;
  - Sun Skiff W movement through the dashboard feed without canvas focus changed
    `12.17, 6.14, -7.08` → `12.17, 6.14, -1.12` (Δ 5.96); a second W hold through
    native canvas focus reached `12.17, 6.14, 2.48` (Δ 3.60); unloading the
    **controlled** Sun Skiff produced OBSERVE, no selected/controlled entity, eight
    remaining loaded sources totalling **34,406 vertices**, and no stuck W input;
  - the real Tidebreak cutscene played: status `playing`, stage `CUTSCENE`,
    `tidebreak-arrival`, clock advanced 1.12s → 2.04s with the `00:01 / 00:22`
    display; pause froze the exact keyed clock across a 520ms read and
    dropped authority to `OBSERVE`; Resume advanced 2.38s → 2.78s; the slider seek
    requested 6.0s and settled at exactly 6.000s with `00:06 / 00:22`; after
    playback advanced to 6.37s a **repeat seek back to 6.0s** reached the real
    engine and settled at 6.000s; take-control paused at 6.41s and switched to
    `DIRECT`/`CHASE`, with Resume disabled and titled
    "Release control before resuming playback"; release stayed paused at 6.41s with
    `OBSERVE` and an enabled Resume, with no auto-resume;
  - pressing **Stop while still controlling** left `DIRECT`/`CHASE`, the selected and
    controlled beach id, and live W movement intact (`-46.00, 5.40, -0.15` →
    `-46.00, 5.40, 2.31`, Δ 2.46); release then stayed `idle`/`OBSERVE` with Play
    enabled and no deferred pre-play camera/Resume;
  - after seeking to 21.4s and resuming, the non-loop timeline reached `completed`
    at exactly 22s, held `00:22 / 00:22`, showed no LOOP tag, and did not wrap;
    Stop returned `idle`, restored `Snapshot camera` to `ORBIT`, removed the active
    transport and disabled seek; playing again and unloading the source returned
    `idle`, cleared selection, left eight loaded sources, and never autoplayed a
    different clip;
  - ambient-wave proof while the timeline was frozen: two paused canvas frames
    changed **165,059 pixels / 69,293 strong** of 450,428; a static eight-model scene
    baseline captured with the same HUD hidden changed **0 / 0** of 490,670; the
    final paused beach frames changed **158,855 pixels / 36,969 strong** of 450,428,
    bounds `{minX:0, minY:334, maxX:705, maxY:636}`, so the water alone moved while
    the cutscene clock was provably frozen;
  - the final scene loaded **only** Tidebreak Cove (`1 / 9`, 9,168 verts / 16,884
    tris), selected it, played the cutscene, paused at the authored 10.5s camera key
    (`00:10 / 00:22`), and saved `Temp/cinematic-browser.png` (**516,387 bytes**) plus
    `Temp/cinematic-wave-a.png` (**213,421 bytes**) and
    `Temp/cinematic-wave-b.png` (**212,358 bytes**). The final beach canvas measured
    706×638, 373 unique colors, non-dark ratio 0.579, luminance range 250.0. The
    screenshot visibly shows the beach/ocean/palms/umbrella with the nine sidebar
    sources but only Tidebreak loaded and selected;
  - a separate focused Playwright capture loaded and selected only
    `people.scarlet-knight` (no scene models) and saved
    `Temp/scarlet-knight-front.png` and `Temp/scarlet-knight-back.png`. Visual
    inspection confirmed the adult stylized silhouette: burgundy bangs and a long
    back hair mass, ivory high collar, shaped steel cuirass with layered pauldrons,
    visible faulds/tassets, navy pleated skirt, dark boots/sabatons, and the
    downward longsword held forward clear of the skirt;
  - no page errors, no non-benign console errors, no failed HTTP responses, no
    external requests, and no failed network requests. Three SwiftShader
    `outsideRenderPass queueSerial` performance warnings were reported as warnings
    only. The final pass ran against the rebuilt dashboard `dist/` (exit 0).

Raw stdout/stderr for the current pass:
`Temp/t3/generate-check.log`, `Temp/t3/typecheck.log`, `Temp/t3/test.log`,
`Temp/t3/lint.log`, `Temp/t3/fmt.log`, `Temp/t3/clippy.log`,
`Temp/t3/build-dashboard.log`, `Temp/t3/smoke.log`, and
`Temp/character-metrics.txt` (generated model metrics). The character front/back
captures and beach screenshot/wave PNGs are under `Temp/`.

### Earlier load/unload evidence (U3, superseded)

Verified in this working tree for the integrated Rust + TypeScript load/unload change on
Linux x64 on 2026-12-14 with Node 24.19.0, Yarn 1.22.22, Rust 1.99.1, and wasm-bindgen
CLI 0.2.130:

- `yarn typecheck` — pass (app + tools projects).
- `yarn test` — pass: `cargo test --workspace --locked` **45 tests** (1 Bevy + 24 engine
  integration + 15 generation + 5 models; core unit/doc targets 0) and
  `yarn vitest run` **6 files / 72 tests** in jsdom.
- `yarn lint:strict`, `cargo fmt --all -- --check`, and
  `cargo clippy --workspace --all-targets --locked -- -D warnings` — pass.
- `yarn build` — pass; the release wasm compiled, wasm-bindgen emitted
  `public/pkg/cinematic_engine.js` (111,648 bytes) and
  `public/pkg/cinematic_engine_bg.wasm` (29,074,212 bytes) including the new
  `unload_model(id)` method, and Vite built `dist/` (the copied `dist/pkg/` wasm
  matched `public/pkg/` by SHA-256).
- `yarn smoke:browser --timeout 180000` — pass against `dist/` in full Playwright
  Chromium with real WebGL2 (SwiftShader):
  - served `dist/pkg/cinematic_engine_bg.wasm` as `application/wasm`, HTTP 200;
    `data-engine="live"`, runtime `ready`, no static fallback;
  - startup loaded exactly `architecture/relay-spire` with 1537 vertices / 1888
    triangles and header `1 / 4`; the other three sources stayed visible/unloaded with
    `source est.` metrics;
  - clearing the default reached `0 / 4` while the engine stayed live/`ready` and the
    canvas stayed a live `706×706` WebGL2 surface; no fallback appeared, Take control
    was disabled, and the selection read "No asset selected";
  - loading every source through its checkbox reached 4 sources, 7357 vertices, and
    11,708 triangles (header `4 / 4`);
  - unload + reload of `vehicle.sun-skiff` returned the all-model 7357-vertex total with
    no duplicate root;
  - the rendered canvas measured 706×706 with 401 unique colors, non-dark ratio 0.098,
    and luminance range 248.6;
  - Sun Skiff movement through the dashboard feed without canvas focus changed the
    entity position from `12.17, 6.14, -7.08` to `12.17, 6.14, -1.35` (Δ 5.73); with
    native canvas focus a second W hold moved it to `12.17, 6.14, 2.30` (Δ 3.65);
  - unloading the **controlled** Sun Skiff from its checkbox produced OBSERVE, no
    selected/controlled entity, three remaining models (6408 vertices), no stuck W
    input, and `4 sources · 3 / 4 loaded`;
  - final inspection selected the loaded Relay Spire without control; the screenshot
    from that pass (preserved as `Temp/ui-toggle/final-cinematic-browser.png`) shows
    the three remaining models rendered (header `10,560` triangles, `3 / 4`);
  - no page errors and no non-benign console errors.
- Reloading a source appends it to the end of the engine's internal catalog order; the
  authored engine ids stay stable and the sidebar order comes from the discovered
  sources, so that internal order is not user-visible.

Raw stdout/stderr and exit codes are retained in the git-ignored
`Temp/final/{typecheck,test,lint,fmt,clippy,build,smoke}.log` plus matching `.exit`
files, with the smoke log/screenshot copied under `Temp/ui-toggle/`.

### Cutscene transport verification (TypeScript layer, superseded by the integrated pass)

The additive cutscene transport was verified in this working tree on 2026-12-14
with the TypeScript-only commands required for that layer:

- `yarn typecheck` — pass (app + tools projects).
- `yarn test:ts` — pass: `yarn vitest run` **6 files / 97 tests** in jsdom. This
  count includes the new snapshot-normalization, catalog film-detection and
  dashboard transport tests. The dashboard tests inject fake engines and explicit
  fake snapshots; they assert the commands sent and the rendered selectors, not a
  real Rust timeline.
- `yarn lint:strict` — pass.

That TypeScript-only pass did not load real beach JSON into the wasm engine and did
not run `yarn build:wasm`, Vite build or Playwright for the cutscene transport; the
45-test Rust / 72-test TypeScript figures above are the prior U3 load/unload evidence.
The limitation was lifted by the current integrated beach + cutscene pass above, which
does load the real JSON, builds the new wasm exports, and exercises the actual Rust
timeline in headless Chromium.

The GitHub Actions workflow (`.github/workflows/ci.yml`) was **not executed
remotely** from this workstation for either pass: it requires pushing the package to
its own standalone repository and enabling GitHub Pages there. The local commands above
are the workflow commands with a local smoke timeout bound only; no remote CI success,
Pages deployment, real-window remote deployment, commit, or push is claimed. Raw
stdout/stderr and exit codes for these commands are retained in the git-ignored
`Temp/` directory.

Known, non-blocking build note: the release profile's `strip = "symbols"` causes
wasm-bindgen to warn that the `target_features` custom section is missing. This run's
artifact still built and the real-browser WebGL2 smoke above passed; changing the Rust
release profile was left out of this integration scope.
