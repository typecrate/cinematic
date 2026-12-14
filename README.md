# Cinematic Engine (`@typecrate/cinematic`)

A renderer-swappable cinematic engine built from **JSON-authored procedural models**,
a **renderer-neutral Rust core**, and one **Bevy adapter compiled to WebAssembly** for
the browser. The package ships a reusable TypeScript browser surface, a standalone
live dashboard, generated asset/model sources, and a CI pipeline that builds the real
Rust `wasm32-unknown-unknown` artifact and validates it in real headless Chromium.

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
select(id), take_control(id), release_control()
set_view('orbit' | 'follow' | 'pov')
orbit(dx, dy), zoom(amount), reset_camera()
set_movement(forward, strafe, turn) // real wasm export: persistent analog axes in [-1,1]
command_json(json), snapshot_json(), is_running
start() // idempotent; the constructor already starts the event loop
```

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
│   ├── README.md               # axes, primitives, limits, authoring rules
│   ├── architecture/           # Relay Spire
│   ├── landscapes/             # Crystal Grove, Tideglass Isle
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
  id** used by `select`/`take_control` and snapshots. The dashboard's catalog handle
  `architecture/relay-spire` is the folder-relative source path.

The checked-in catalog contains four models: Relay Spire, Crystal Grove, Tideglass
Isle, and Sun Skiff.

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
the engine works. Engine-owned actions (focus/select/take control/release, live
movement) remain disabled without a live engine. The CI smoke treats the fallback as a
failure and only passes on `data-engine="live"`, `ready` runtime status, four loaded
models with nonzero real geometry, real WebGL2 pixels, and live selection/control.

`tools/smoke-browser.ts` starts Vite preview programmatically on an ephemeral loopback
port, launches full Playwright Chromium with
`--no-sandbox --disable-dev-shm-usage --use-angle=swiftshader
--enable-unsafe-swiftshader`, asserts the generated `dist/pkg/*.wasm` responses are
actually served, exercises two models, follow/POV/orbit/reset, and W movement (entity
position delta), reports page/console errors, and saves a screenshot to
`Temp/cinematic-browser.png`. It tolerates only narrow, explicitly listed software-GPU
fallback messages; contract or WebGL driver errors fail the run. Default timeout is
120 s (`--timeout <ms>` or `CINEMATIC_SMOKE_TIMEOUT_MS`).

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

Recorded from the final local acceptance run on Linux x64 with Node 24.19.0,
Yarn 1.22.22, rustc/cargo 1.99.1, wasm-bindgen CLI 0.2.130, Playwright 1.65.1,
and its bundled Chromium — no projected or invented results:

- `yarn typecheck` — pass (app + tools projects).
- `yarn vitest run` — **6 files / 65 tests pass**.
- `yarn lint:strict` — pass.
- `cargo fmt --all -- --check` — pass.
- `cargo test --workspace --locked` — **38 tests pass** (1 Bevy renderer unit,
  18 engine, 15 generation, 4 authored-model; native, no GPU initialization).
- `cargo clippy --workspace --all-targets --locked -- -D warnings` — pass.
- `yarn build` — release wasm build finished with cargo metadata's effective target
  directory (`.rust/target` in the monorepo, `target` standalone), then wasm-bindgen
  emitted `cinematic_engine.js` (110,565 bytes) and
  `cinematic_engine_bg.wasm` (29,071,120 bytes); Vite built `dist/` with the wasm copy.
- `yarn smoke:browser --timeout 180000` — **PASS** in full headless Chromium with
  SwiftShader:
  - live catalog **4 models, 7357 vertices, 11,708 triangles**;
  - served `dist/pkg/cinematic_engine_bg.wasm` as `application/wasm`, HTTP 200;
  - canvas screenshot 706×706; 405 color buckets, 10.4% non-dark pixels,
    luminance range 248.6 (real rendered geometry). Raw `readPixels` returned zero
    because the default drawing buffer is not preserved after presentation, so the
    screenshot-pixel check is the nonblank proof;
  - selected/took control of Relay Spire (`architecture.relay-spire`) and Sun Skiff
    (`vehicle.sun-skiff`), exercised follow/POV/orbit/reset, and held W without
    focusing the canvas: entity position changed from
    `-13.00, 6.72, -9.00` to `-13.00, 6.72, -2.70` (≈6.3 units); a second W hold
    with native canvas focus changed it from `-13.00, 6.72, -2.70` to
    `-13.00, 6.72, 0.98` (≈3.7 units);
  - no page errors and no non-benign console errors; screenshot at
    `Temp/cinematic-browser.png` (git-ignored).

The GitHub Actions workflow (`.github/workflows/ci.yml`) was **not executed
remotely** from this workstation: it requires pushing the package to its own
standalone repository and enabling GitHub Pages there. The local commands above are
the workflow commands with a local smoke timeout bound only; no remote CI success,
Pages deployment, commit, or push is claimed. Raw stdout/stderr and exit codes for
these commands are retained in the git-ignored `Temp/final/` directory.

Known, non-blocking build note: the release profile's `strip = "symbols"` causes
wasm-bindgen to warn that the `target_features` custom section is missing. The artifact
still builds and the real-browser WebGL2 smoke above passes; changing the Rust release
profile was left out of this integration scope.
