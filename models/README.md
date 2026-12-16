# Cinematic Engine Model Format (`cinematic.model/v1`)

The procedural format is still a first-class engine feature: Rust (`cinematic-core`)
parses the JSON, validates it, generates all geometry/normals/UVs, and hands plain
`MeshData` to the renderer adapter. There are **no textures, glTF/scene files, fonts,
HDRIs, binary blobs, or network fetches** in this format. A third-party procedural
generator only has to emit this format.

**Shipped `models/` is schema-only.** The nine authored procedural documents that used
to live here were moved to `crates/core/tests/fixtures/models/` in T70 (they are
`include_str!` fixtures for the Rust integration tests and are not catalog content).
This directory now contains only [`schema.json`](./schema.json) and this README. The
dashboard's `models/**/*.json` glob therefore yields no model rows; the shipped
sidebar is the 13-assembly GLB library described in
[`../assets/README.md`](../assets/README.md).

> External GLB content is **not** authored in this format. `cinematic.asset/v1`
> declares a GLB source plus declared local bounds and root placement; core registers
> it in the same catalog as a `pending` external record and leaves loading to the
> renderer adapter. `cinematic.assembly/v1` composes those records into one root.
> This file remains the complete contract for procedural models.

- JSON Schema: [`schema.json`](./schema.json) (Draft 2020-12). It is the
  **structural** contract (property types, enums, array bounds, numeric ranges,
  required fields). `cinematic-core` additionally enforces semantic rules that the
  schema cannot express cleanly — XZ-aligned heightfields for motion, `falloff:
  "none"` for motion, normal-range f32 wavelength/speed, non-degenerate camera
  position/target, and catalog-wide unique ids. Both layers are authoritative; a
  document must pass both.
- Rust source: `crates/core/src/schema.rs` (types/defaults), `generate.rs`
  (primitives + flattening), `mesh.rs` (output contract)
- Subfolders are source groups, but the canonical group name is the model's
  `group` field (fallback: the id prefix before the first `.`). A host that serves
  procedural documents discovers `models/**/*.json`; `schema.json` is not a model.
  The shipped dashboard globs `models/**/*.json` but this tree is schema-only, so it
  contributes no rows.

## File shape

```json
{
  "schema": "cinematic.model/v1",
  "id": "vehicle.sun-skiff",
  "name": "Sun Skiff",
  "group": "vehicles",
  "description": "optional authoring note",
  "root": {
    "name": "hull",
    "geometry": { "kind": "cuboid", "size": [5.4, 0.7, 1.6] },
    "transform": {
      "translation": [12.0, 4.5, -7.0],
      "rotation_deg": [0.0, -25.0, 3.0],
      "scale": [1.0, 1.0, 1.0]
    },
    "material": {
      "base_color": [0.55, 0.22, 0.06, 1.0],
      "roughness": 0.3,
      "metallic": 0.7,
      "emissive": [0.0, 0.0, 0.0]
    },
    "controllable": true,
    "parts": []
  }
}
```

- `schema`, `id`, `name`, `root` are required. Unknown fields are rejected.
- `motion` and `cutscene` are **optional additive** fields: a document without
  them is parsed and generated exactly as in earlier versions of this format.
- `id` must match `[A-Za-z0-9][A-Za-z0-9._-]{0,127}` and be unique across the
  catalog. It is the entity id used by `select`/`take_control` and snapshots.
- `group` is optional (`[A-Za-z0-9][A-Za-z0-9._-]{0,63}`); it defaults to the id
  prefix (`landscape.tideglass-isle` → `landscape`). Authored files here set it to
  the directory category (`landscapes`, `vehicles`, `architecture`).
- `description` is optional and not rendered.
- The root transform **places** the model in the shared scene. Its authored bounds
  center is also the pivot for runtime possession heading, so turning a model never
  swings it around the world origin.

## Axes, units, transforms

- Right-handed, **+Y up**, **+Z forward at heading 0°**. Units are arbitrary
  “metres”; `1.0` is one unit in every axis.
- Rotation is Euler **degrees** in `[pitch_x, yaw_y, roll_z]`, applied as
  `Ry(yaw) * Rx(pitch) * Rz(roll)` (roll first, then pitch, then yaw).
- Transform fields are optional and default to translation `[0,0,0]`, rotation
  `[0,0,0]`, scale `[1,1,1]`. Transforms compose **parent → child**.
- Scale components must be finite, `> 0`, and `<= 1000`. Negative/mirrored scale is
  rejected because it would flip authored CCW winding; zero/singular transforms are
  rejected for the same reason.
- Translation/Euler components are finite and bounded to `±100000`.

## Materials and color

- Colors are **linear**, not sRGB: `base_color` is linear RGBA, `emissive` linear
  RGB, both in `[0,1]`. `roughness` and `metallic` are in `[0,1]`.
- Defaults: base `[0.8, 0.8, 0.82, 1]`, roughness `0.6`, metallic `0`, emissive
  `[0,0,0]`.
- Materials are inherited by the subtree; a node-level material overrides for that
  node and all descendants.
- There are no textures, alpha modes, or UV maps authored. Alpha is accepted in the
  format for future renderers, but the reference Bevy adapter renders **opaque**
  materials and ignores alpha blending.

## Nodes and composition

A node has `geometry`, child `parts`/`children`, or both:

- **Leaf**: `geometry` emits one part. `parts` attached to a leaf become a nested
  group labelled by the leaf name.
- **Group**: `parts`/`children` only. Emits no mesh; its transform/material are
  inherited. `parts` is canonical; `children` is an alias, and specifying both is
  invalid.
- **Composite geometry**: `{"kind":"composite","parts":[...]}` is a grouping
  primitive. It emits no mesh itself; its node transform/material apply to children.
- Node `name` becomes a stable path segment. Unnamed leaves get deterministic
  `part_0`, `part_1`, … names. Full part paths look like
  `vehicle.sun-skiff/hull` or `test.rig/rig/bundle/right`; duplicate resulting paths
  are rejected.
- `controllable` is honored **only on the model root** (default `true`). `false`
  keeps the model selectable/viewable but `take_control` returns an explicit error.
  Nested values are accepted for shape uniformity and ignored.

## Geometry primitives

All primitives are centered at their node origin. Winding is CCW viewed from
outside. Core generates normals (flat for cuboids/caps, smooth for sphere/cylinder
sides and heightfields) and UVs; the renderer never recomputes them.

| `kind` | Fields | Output |
|---|---|---|
| `cuboid` | `size: [x,y,z]` (full dimensions) | 6 flat-shaded faces, 24 verts / 12 tris |
| `cylinder` | `radius`, `height`, `segments` (3–256) | Y-axis cylinder, smooth side + flat ±Y caps. `4s+4` verts / `4s` tris |
| `uv_sphere` | `radius`, `segments` (3–256 lon), `rings` (2–256 lat) | Smooth sphere. `(r+1)(s+1)` verts / `2s(r-1)` tris |
| `heightfield` | `size: [width_x, depth_z]`, `segments: [x,z]` (1–256), `height`, `seed`, optional `falloff` | Single-sided XZ surface. `(sx+1)(sz+1)` verts / `2·sx·sz` tris |
| `composite` | `parts: [node…]` | No mesh; children flattened |

Heightfield details:

- Height is `amplitude * (three seeded sine/cosine layers) * taper`.
- `falloff: "none"` (default) keeps waves across the whole rectangle.
  `falloff: "radial"` smoothly tapers to exactly `y=0` at the rectangle edge
  (island/plateau). Normals use the analytic gradient, so edge normals are exactly
  +Y for radial falloff. Radial heightfields are **static only**: adding `motion`
  is rejected because the wave sampler has no per-vertex taper mask and would
  silently discard the authored zero-edge shape.
- `seed` is a deterministic phase seed; there is no RNG. Same seed + inputs always
  produce byte-identical mesh data.
- The surface is one-sided (top only). Do not rely on seeing it from below; combine
  it with solids if a closed underside is needed.

Heightfield normals/positions are deterministic across runs; trig results may differ
by tiny ULPs across platforms, so generators should not hardcode last-bit floats.

## Procedural motion (`motion`)

An optional node-level `motion` array describes **declarative procedural motion**.
It is data, not code: the portable algorithms live in Rust (`crates/core/src/motion.rs`),
JSON cannot contain expressions/callbacks, and future algorithms are schema
extensions. Only `kind: "wave"` exists in this version.

```json
"motion": [
  { "kind": "wave", "amplitude": 0.16, "wavelength": 8.5, "speed": 1.45,
    "phase": 0.1, "direction": [1.0, 0.25] },
  { "kind": "wave", "amplitude": 0.045, "wavelength": 2.6, "speed": 0.9,
    "phase": 1.1, "direction": [0.2, 1.0] }
]
```

- The descriptor is supported **only on a heightfield leaf** with `falloff: "none"`
  whose baked surface is XZ-aligned (no authored rotation on that node or any
  ancestor). Putting `motion` on a cuboid/cylinder/uv_sphere/composite/group node, on
  a rotated heightfield, or on a radial heightfield is rejected with a descriptive
  error — it is never silently ignored. (`falloff` is a static geometry feature; the
  motion sampler has no per-vertex radial mask.) Unknown `kind` values are JSON parse
  errors.
- Formula: `displacement(x,z,t) = A * sin(k*(dirX*x + dirZ*z) - k*speed*t + phase)`
  with `k = 2*pi/wavelength`. `direction` is a non-zero finite XZ vector normalized
  at load time; `phase` defaults to `0`, `direction` to `[1,0]`.
- `x/z` are the **baked authored model coordinates** stored in each part's mesh
  (ancestor authored transforms applied, before the model root's runtime
  offset/heading). Displacement is along authored **+Y**. The runtime root pose is a
  rigid transform, so controls move the whole cove/ocean together.
- Normals combine the animated wave gradient with the authored base heightfield
  slope: `gx = -n.x/n.y + dw/dx`, `gz = -n.z/n.y + dw/dz`, then
  `(-gx, 1, -gz)` normalized. A flat base uses `n = +Y`, reducing to
  `(-dh/dx, 1, -dh/dz)`. This assumes the base water surface is XZ-aligned; that is
  why rotated wave heightfields are rejected.
- Limits: at most **4 wave terms per leaf**, amplitude `0..=4`, wavelength
  `>0..=10000`, speed `>0..=1000`, and at most **30,000 animated vertices per
  model** (separate from the total 500,000 vertex generation cap). Wavelength and
  speed must still be normal and `>0` after conversion to the f32 renderer
  descriptor (sub-f32 values such as `1e-40` are rejected, not silently frozen or
  ill-conditioned). Generated parts retain the validated normalized descriptors in
  `GeneratedPart.motion`.
- Multiple terms sum linearly. Waves are deterministic pure math (no RNG/clock in
  core). The Bevy adapter samples them with Bevy's virtual `Res<Time>` elapsed
  seconds, which a host may scale/pause independently of the cutscene timeline; a
  paused cutscene does not by itself stop the water.

## Cutscenes (`cutscene`)

An optional root-level `cutscene` gives the model a registered camera timeline while
the source model is loaded. Without this field nothing changes. `cutscene.id` is
required, must match the identifier rule, and must be unique across the **loaded
catalog**; `unload_model(sourceId)` removes the definition and stops it if active.

```json
"cutscene": {
  "id": "tidebreak-arrival",
  "name": "Tidebreak Arrival",
  "duration": 22.0,
  "loop": false,
  "camera": [
    { "time": 0.0, "position": [-23.0, 10.5, 32.0], "target": [-46.0, 1.4, 3.0] },
    { "time": 5.5, "position": [-34.0, 3.2, 25.0], "target": [-46.5, 1.0, 7.0] }
  ],
  "tracks": [
    {
      "target": "landscape.crystal-grove",
      "keys": [
        { "time": 0.0, "offset": [0.0, 0.0, 0.0], "heading_deg": 0.0 },
        { "time": 10.0, "offset": [4.0, 0.0, 0.0], "heading_deg": 90.0 }
      ]
    }
  ]
}
```

- `duration` is finite, `>0`, and at most **3600 s**. `loop` defaults to false.
- `camera` needs **2..=256 keys**, each `{time, position, target, easing?}`.
  Times must be finite, in `[0, duration]`, and strictly increasing. Each key's
  `position` and `target` must differ by more than `1e-4` in Euclidean distance; a
  zero-length view direction is rejected because yaw/pitch would be undefined.
  Positions and targets are **shared world-space** coordinates (they already include
  the authored model placement). Times before the first / after the last key hold
  that key. The sampler interpolates position and target independently, so avoid a
  segment whose two vectors cross (interpolated direction reaching zero); there is no
  extra multi-turn camera mode.
  Non-loop playback clamps at duration and leaves the final camera frame until stop
  or a user camera action; loop wraps time modulo duration. `seek_cutscene(time)`
  clamps to `[0, duration]` and updates the visible camera frame even while paused;
  if an entity is controlled it updates only the clock, never the owner's camera.
- `easing` is `"smoothstep"` (default, `t*t*(3-2t)`) or `"linear"` and applies to the
  segment starting at that key. Camera and track interpolation use the same rule.
- `tracks` is optional, at most **32** tracks with **1..=256 keys** each
  (`time`, optional `offset`, optional `heading_deg`, optional `easing`; target ids
  unique). A track supplies a **presentation override** for a loaded model root:
  `offset` replaces the runtime offset and `heading_deg` is the absolute presentation
  heading, both interpolated. Heading uses the **shortest signed angular delta**:
  350° → 10° crosses 0° (halfway 360° ≡ 0°), not backwards through 350°; the final
  or held key returns its authored value exactly. `RuntimePose` is never mutated, so
  releasing a cutscene restores user movement. Track targets that are not loaded are listed in snapshot
  `cutscene.unresolvedTargets` (never autoloaded, never a load error).
- A **controlled root always wins**: take_control pauses the timeline immediately and
  the controlled root ignores any matching track. `play_cutscene` is rejected while
  an entity is controlled. Orbit/zoom/select/set_view/reset_camera pause a live
  timeline so the user's camera action is not overwritten. `release_control` does not
  auto-resume; call `resume_cutscene` explicitly. Resume is also rejected while
  controlled.
- **Stop/unload while controlled preserves possession.** `stop_cutscene` (and
  unloading the active source) discards the timeline and the saved pre-play camera
  reservation without restoring either; the controlled entity keeps its camera, view,
  selection and pose. Releasing control afterwards stays idle — the old pre-play
  camera cannot reappear later. With no controlled entity, a normal Stop restores the
  camera/view reserved before play, and the empty-scene fallback keeps the restored
  frame finite if the source removed the last model.
- Snapshot field `cutscene` is compact `{id, status, time, duration, cameraActive,
  unresolvedTargets}` with `status` one of `idle|playing|paused|completed`.
  `cameraActive` is true only while the timeline is actively driving the camera.

## Limits (wasm-safe caps)

- 512 flattened parts and 500,000 vertices per model.
- 300,000 vertices per part.
- Node depth ≤ 16 below the root (root depth 0).
- `segments`/`rings` each ≤ 256.
- dimensions/radius/height/width/depth ≤ 10,000; scale ≤ 1,000.
- Wave motion: ≤ 4 terms per leaf, amplitude ≤ 4, wavelength/speed bounded as
  above (and finite/>0 after f32 conversion), ≤ 30,000 animated vertices per model;
  `falloff` must be `"none"`.
- Cutscene: duration ≤ 3,600 s, camera keys 2..=256 (position/target separation
  > 1e-4), tracks ≤ 32, track keys 1..=256.
- JSON is parsed into the core with `serde`; oversized resolution is rejected
  before mesh generation, not clamped silently.

The nine procedural fixture documents under `crates/core/tests/fixtures/models/`
total 16,525 vertices / 28,592 triangles for the five scene models (Relay Spire,
Crystal Grove, Tideglass Isle, Sun Skiff and Tidebreak Cove); Tidebreak Cove alone is
9,168 / 16,884. The four modular character fixtures add 18,830 vertices / 23,712
triangles when all are loaded, of which the combined character alone is 9,415 /
11,856. These are **fixture totals for the Rust tests**, not shipped catalog totals:
the dashboard catalog is the 13 GLB assemblies and contains no procedural rows. The
format's size caps still apply to any generator.

## Placement of the procedural fixtures

These fixture documents are authored as one coherent scene (all in terms of the
shared origin) for the Rust integration tests:

| File | Entity id | Placement |
|---|---|---|
| `landscapes/tideglass-isle.json` | `landscape.tideglass-isle` | origin, radial heightfield island |
| `vehicles/sun-skiff.json` | `vehicle.sun-skiff` | `(12, 4.5, -7)`, yaw −25° |
| `architecture/relay-spire.json` | `architecture.relay-spire` | `(-13, 0, -9)`, yaw 15° |
| `landscapes/crystal-grove.json` | `landscape.crystal-grove` | `(9, 0, 12)`, yaw −20° |
| `landscapes/tidebreak-cove.json` | `landscape.tidebreak-cove` | `(-46, -0.4, 4)`, sunset cove with animated ocean + cutscene |
| `people/scarlet-knight.json` | `people.scarlet-knight` | `(20, 0, 2)`, yaw 0°; combined character, controllable |
| `people/scarlet-knight-head.json` | `people.scarlet-knight-head` | same root `(20, 0, 2)`, yaw 0°; inspect-only component |
| `people/scarlet-knight-body.json` | `people.scarlet-knight-body` | same root `(20, 0, 2)`, yaw 0°; inspect-only component |
| `people/scarlet-knight-armour.json` | `people.scarlet-knight-armour` | same root `(20, 0, 2)`, yaw 0°; inspect-only component |

The engine auto-frames the union of these bounds on initial load. All fixture roots
are selectable and possessable. The four character fixtures deliberately share one
root transform and therefore overlap in scene space; that is an engine test contract,
not a four-actor scene (see the fixture character section below). Tidebreak Cove
carries the only wave-animated part (the `water` heightfield, 5,785 animated vertices)
and the only authored cutscene (`tidebreak-arrival`, 22 s, five world-space camera
keys); both remain covered by the Rust tests.

## Modular character fixtures (`people/`) — engine test only

> **Test fixture.** The four `people/scarlet-knight*.json` documents are the original
> procedural low-poly character. They live under
> `crates/core/tests/fixtures/models/people/` and are consumed by
> `crates/core/tests/characters.rs`; they are not catalog content and are not the
> cinematic deliverable. The promoted people are the three `cinematic.assembly/v1`
> modular GLB assemblies in `assets/assemblies/` (head/body/armour/sword leaves over
> one shared rig per person); see [`../assets/README.md`](../assets/README.md).

The `people/` fixtures are emitted by `tools/generate-people.ts`. Its pure builders
live in `tools/people-model.ts`; the same three builders (`buildHead`, `buildBody`,
`buildArmour`) emit both the standalone components and the combined model, so the
four documents share one person-local coordinate frame:

| File | Entity id | Content | Parts | Vertices | Triangles | Root |
|---|---|---|---:|---:|---:|---|
| `people/scarlet-knight-head.json` | `people.scarlet-knight-head` | neck, face, dark eyes and very long burgundy hair with bangs | 29 | 2,857 | 4,056 | `controllable:false` |
| `people/scarlet-knight-body.json` | `people.scarlet-knight-body` | ivory blouse, skin hands, brown belt, navy pleated skirt, tights and dark boots | 44 | 2,440 | 2,640 | `controllable:false` |
| `people/scarlet-knight-armour.json` | `people.scarlet-knight-armour` | steel cuirass/gorget, layered pauldrons, arm/leg plate, faulds, tassets and optional sword | 56 | 4,118 | 5,160 | `controllable:false` |
| `people/scarlet-knight.json` | `people.scarlet-knight` | exact `[head, body, armour]` assembly | 129 | 9,415 | 11,856 | `controllable:true` |

Paths in the table are relative to `crates/core/tests/fixtures/models/`.

Assembly contract:

- All four roots use translation `(20, 0, 2)`, rotation `(0, 0, 0)` and scale
  `(1, 1, 1)`. Every node uses absolute person-local coordinates: feet at local
  `y = 0`, face toward `+Z`, adult height ≈ 1.85 units. There are no per-file
  offsets or hidden pivots.
- The three standalone documents wrap one builder each; the combined document
  wraps all three in the same order. Component meshes, materials and paths are
  identical to the corresponding combined subtrees, and the union of the three
  component bounds equals the combined bounds. `crates/core/tests/characters.rs`
  pins this equivalence and the placement clearance.
- The three component roots are `controllable:false`, so they are selectable and
  viewable but `take_control` is rejected. This is intentional: separate model
  roots do not share possession/movement, so moving one component would tear the
  character apart. A host serving these fixtures can load the components only for
  inspection/overlay (they align exactly), or load the combined
  `people.scarlet-knight` root for interaction. Any such host exposes the snapshot's
  `controllable` flag and disables its `Take control` action for these three roots.
  The Rust tests never load all four as a single actor; they are four coincident
  copies.
- The armour builder accepts `includeSword`; the raw builder defaults to no
  weapon, while the checked-in files opt in because the reference silhouette has
  a downward-pointing longsword. The sword is a named `armour/sword` accessory
  group and is not a fourth component category.

Regenerate / verify (from the package directory; writes/checks
`crates/core/tests/fixtures/models/people/`; never run automatically by build or test
commands):

```sh
yarn vite-node tools/generate-people.ts          # writes the four fixture JSON files
yarn vite-node tools/generate-people.ts --check  # fails if checked-in fixtures drift
```

## Third-party generators

1. Emit one JSON object per model using the shape above; validate it against
   `models/schema.json`.
2. Use only the primitives above. Compose large objects hierarchically instead of
   exceeding segment caps. Prefer many named parts over one giant mesh when you need
   per-part material changes or traversal clarity.
3. Colors must be linear `[0,1]`; no texture references exist. Use emissive values
   for glowing elements.
4. Give every leaf a unique name within its group and every model a unique id.
   Cutscene ids share a catalog-wide registry; duplicate ids are rejected on load.
5. Motion is declarative (`kind: "wave"`) and only valid on XZ-aligned heightfield
   leaves with `falloff: "none"`. Cutscene camera keys are world-space, strictly
   increasing in time, and position must not equal target; track headings interpolate
   along the shortest signed arc.
6. Load the JSON through the engine: `load_model_json(&str)` (Rust/wasm). The
   renderer generates meshes on the next frame; the returned entity summary reports
   metrics and world bounds.
7. Do not reference files, URLs, or external assets. The Rust engine never opens a
   model file itself; the host supplies the JSON text.

Runtime control (documented here because it shapes placement choices):

- `orbit` (default): free camera; selecting focuses an entity; while controlling, the
  orbit target tracks it at fixed angles. Taking control from orbit switches to
  `follow`; an already-selected follow/POV mode is preserved.
- `follow`: chase camera behind the selected/controlled entity’s heading.
- `pov`: eye-level camera at the selected/controlled entity. Possession is not
  required to view POV, but `take_control` enables movement.
- W/S forward/reverse, A/D strafe, arrows or Q/E turn. The wrapper may also send
  persistent analog axes via `set_movement`/`command_json`.
- Cutscene JS/Rust API: `play_cutscene(id)`, `pause_cutscene()`,
  `resume_cutscene()`, `seek_cutscene(time)`, `stop_cutscene()` (also available as
  `command_json` actions). `play_cutscene` takes the registered `cutscene.id`, not
  the source model id. With no controlled entity, `stop` restores the camera/view
  reserved before play; while controlling, `stop` keeps the possession camera/view
  and merely discards the timeline (see the cutscene section above).
- Snapshot schema is `cinematic.snapshot/v1` with camelCase fields (`entityCount`,
  `entities[]`, `models[]`, `metrics.vertices`, `camera.position`,
  `cutscene.cameraActive`, etc.).
