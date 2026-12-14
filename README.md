# Cinematic Engine (`@typecrate/cinematic`)

A renderer-swappable cinematic engine built from **JSON-authored procedural models**,
a **renderer-neutral Rust core**, and one **Bevy adapter compiled to WebAssembly** for
the browser. The package ships a reusable TypeScript browser surface, a standalone
live dashboard, generated asset/model sources (including a wave-animated beach and an
authored camera cutscene), and a CI pipeline that builds the real Rust
`wasm32-unknown-unknown` artifact and validates it in real headless Chromium.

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
│   ├── README.md               # axes, primitives, motion/cutscene, limits, authoring
│   ├── architecture/           # Relay Spire
│   ├── landscapes/             # Crystal Grove, Tidebreak Cove, Tideglass Isle
│   ├── people/                 # Scarlet Knight combined + head/body/armour
│   └── vehicles/               # Sun Skiff
├── src/                        # published TypeScript source (no wasm imports)
│   ├── index.ts                # package entry (source-only export)
│   └── tools/                  # catalog, snapshot normalizer, input helpers, loader
├── demo/                       # standalone Vite dashboard (plain DOM)
├── tools/                      # build + real-browser smoke automation
├── public/pkg/                 # generated wasm glue (git-ignored except .gitkeep)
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

There are **no textures, glTF/scene files, fonts, HDRIs, image maps, or binary
assets**. A model can be authored by hand, generated by TypeScript/Python/Rust/shell —
anything that emits the JSON. Subfolders are authoring groups; the authoritative
display group is the document's `group` field (falling back to the id prefix). The
dashboard discovers `models/**/*.json` and excludes `schema.json`.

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
- The checked-in catalog contains nine JSON sources: the five scene models (Relay
  Spire, Crystal Grove, Tidebreak Cove, Tideglass Isle, Sun Skiff) and four
  modular character documents (Scarlet Knight combined, head, body, armour). The
  dashboard loads only the first sorted source by default and leaves the other
  eight as unloaded sidebar sources until toggled. The four character documents
  share one root frame; the combined model is the controllable actor and the
  head/body/armour components are inspect-only. Tidebreak Cove is the only source
  with authored procedural waves and the only source with an authored cutscene;
  its card carries a `FILM` badge.

---

## Tidebreak Cove: JSON beach + moving water

`models/landscapes/tidebreak-cove.json` is a complete sunset cove authored only from
the same primitives: 20 parts, **9,168 vertices / 16,884 triangles** (root entity id
`landscape.tidebreak-cove`, source handle `landscapes/tidebreak-cove`). The shore,
dunes, and 88×64 ocean are `heightfield` leaves; palms, rocks, umbrella, driftwood, and
the emissive sun are cylinders/spheres/cuboids.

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

## Modular character: separate head, body, and armour

`models/people/` is an authored low-poly adult woman knight generated by
[`tools/generate-people.ts`](./tools/generate-people.ts) from the pure builders in
[`tools/people-model.ts`](./tools/people-model.ts): very long burgundy hair
with bangs, pale face and dark eyes, an ivory high-neck blouse, a shaped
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
  load the three components for inspection/overlay, or load the combined model for
  interaction. The dashboard surfaces the snapshot's `controllable` flag and
  disables `Take control` for the three components while keeping it enabled for
  the combined model. Do not use all four as one actor in a movement scene (they
  overlap as four coincident copies).
- Live metrics: combined **9,415 verts / 11,856 tris / 129 parts**; head 2,857 /
  4,056 / 29; body 2,440 / 2,640 / 44; armour 4,118 / 5,160 / 56. The all-source
  catalog total is **35,355 verts / 52,304 tris**; the five scene models remain
  **16,525 / 28,592**.
- Regenerate with `yarn vite-node tools/generate-people.ts`; verify checked-in
  files with `yarn vite-node tools/generate-people.ts --check`. The generator is
  deliberate and is never run automatically by build/test commands. The armour
  builder's `includeSword` option is enabled for the checked-in reference
  silhouette; the sword is a named `armour/sword` accessory group, not a fourth
  component category.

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
  controls.

---

## Model sidebar: load and unload

The sidebar lists **every discovered source**, but startup deliberately loads only
**one deterministic default**: the first parseable entry of the catalog as sorted by
group label, title, and id — currently `architecture/relay-spire`. Nothing else is
generated at startup, nothing is loaded-then-hidden, and an empty or failed default
does not block browsing or loading another source.

- Each row has an explicit **Load** checkbox and a separate **Inspect** button.
  Checking Load calls `load_model_json`; unchecking calls `unload_model` with the exact
  runtime root id from the load summary. The checkbox is locked while a load is
  pending, so double clicks cannot create duplicate roots.
- The card stays in the list after unload, marked `Unloaded`, with its chip and
  source-estimate metrics. Unloaded rows are not a filtered viewer of active models.
- **Inspect** works for loaded and unloaded sources: raw JSON, source metrics, and
  validation remain available. For an unloaded source the engine actions (Focus/select,
  Take control) stay disabled and no source path is ever passed to `select`.
- Loading is **not** selection and does not protect IP: all model JSON is shipped to
  the browser and can be inspected/copied while unloaded. The Rust catalog is
  active-only, so headers, cards, and inspector counts describe the loaded subset
  (`1 / 9 loaded`), never a pretend-live total of every source.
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
yarn smoke:browser
```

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
status, the deterministic one-model startup (`1 / 9`), toggleable 0/9→9/9 loading with
nonzero real geometry (35,355 verts / 52,304 tris), real WebGL2 pixels, the authored
Tidebreak cutscene/wave path, and live selection/control/unload.

`tools/smoke-browser.ts` starts Vite preview programmatically on an ephemeral loopback
port, launches full Playwright Chromium with
`--no-sandbox --disable-dev-shm-usage --use-angle=swiftshader
--enable-unsafe-swiftshader`, asserts the generated `dist/pkg/*.wasm` responses are
actually served, then:
- requires startup to load exactly `architecture/relay-spire` (`1 / 9`) and verifies
  the other eight sources are visible but unloaded with source estimates;
- inspects the unloaded Tidebreak film, loads it through its checkbox and asserts the
  exact +9,168 verts / +16,884 tris delta and `FILM` badge, then unloads it without
  disturbing the other rows;
- clears all models (`0 / 9`) while proving the canvas/engine stay live, loads all nine
  through the sidebar (`9 / 9`, 35,355 verts / 52,304 tris), inspects every loaded
  source (the four character documents included; the three components are inspect-only
  and overlap by design), and unload/reloads one source to prove there are no duplicate
  roots;
- exercises Sun Skiff control, follow/POV/orbit/reset, and W movement (entity position
  delta) both without canvas focus and through the native focused canvas;
- unloads the **controlled** Sun Skiff from its checkbox and asserts OBSERVE/no
  selection, eight remaining nonzero models (34,406 verts), and no stuck movement input;
- plays `tidebreak-arrival` through the real wasm seam, checks paused-clock freeze,
  resumed clock advance, slider seek, a repeat seek to the same second after playback
  advances, take-control auto-pause (`DIRECT`), release staying paused (`OBSERVE`),
  Stop-while-controlled keeping `DIRECT`/selection and actor movement, completion at
  22s without loop wrap, Stop→idle camera restore, and unload-while-playing→idle with
  no autoplay;
- captures two paused canvas PNGs and diffs their RGB pixels against a static-scene
  baseline to prove the JSON wave motion keeps animating while the timeline is frozen;
- finally loads **only** Tidebreak Cove (`1 / 9`), pauses at the 10.5s scenic key,
  writes the beach screenshot and two wave frames, and reports page/console/network
  failures. It tolerates only narrow, explicitly listed software-GPU fallback messages;
  contract, HTTP 404, external-request, or WebGL driver errors fail the run. Default
  timeout is 120 s (`--timeout <ms>` or `CINEMATIC_SMOKE_TIMEOUT_MS`).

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

### Modular character + beach pass (current)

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
