# Cinematic Engine Model Format (`cinematic.model/v1`)

Every asset in the Cinematic Engine is generated from a JSON document in this
directory. Rust (`cinematic-core`) parses the JSON, validates it, generates all
geometry/normals/UVs, and hands plain `MeshData` to the renderer adapter. There are
**no textures, glTF/scene files, fonts, HDRIs, binary blobs, or network fetches**.
A third-party procedural generator only has to emit this format.

- JSON Schema: [`schema.json`](./schema.json) (Draft 2020-12)
- Rust source: `crates/core/src/schema.rs` (types/defaults), `generate.rs`
  (primitives + flattening), `mesh.rs` (output contract)
- Subfolders are source groups, but the canonical group name is the model's
  `group` field (fallback: the id prefix before the first `.`). The dashboard
  discovers `models/**/*.json`; `schema.json` is not a model.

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
  +Y for radial falloff.
- `seed` is a deterministic phase seed; there is no RNG. Same seed + inputs always
  produce byte-identical mesh data.
- The surface is one-sided (top only). Do not rely on seeing it from below; combine
  it with solids if a closed underside is needed.

Heightfield normals/positions are deterministic across runs; trig results may differ
by tiny ULPs across platforms, so generators should not hardcode last-bit floats.

## Limits (wasm-safe caps)

- 512 flattened parts and 500,000 vertices per model.
- 300,000 vertices per part.
- Node depth ≤ 16 below the root (root depth 0).
- `segments`/`rings` each ≤ 256.
- dimensions/radius/height/width/depth ≤ 10,000; scale ≤ 1,000.
- JSON is parsed into the core with `serde`; oversized resolution is rejected
  before mesh generation, not clamped silently.

The four authored models total 7,357 vertices, comfortably below these caps.

## Placement of the authored scene

These files are authored as one coherent scene (all in terms of the shared origin):

| File | Entity id | Placement |
|---|---|---|
| `landscapes/tideglass-isle.json` | `landscape.tideglass-isle` | origin, radial heightfield island |
| `vehicles/sun-skiff.json` | `vehicle.sun-skiff` | `(12, 4.5, -7)`, yaw −25° |
| `architecture/relay-spire.json` | `architecture.relay-spire` | `(-13, 0, -9)`, yaw 15° |
| `landscapes/crystal-grove.json` | `landscape.crystal-grove` | `(9, 0, 12)`, yaw −20° |

The engine auto-frames the union of these bounds on initial load. All four roots are
selectable and possessable.

## Third-party generators

1. Emit one JSON object per model using the shape above; validate it against
   `models/schema.json`.
2. Use only the primitives above. Compose large objects hierarchically instead of
   exceeding segment caps. Prefer many named parts over one giant mesh when you need
   per-part material changes or traversal clarity.
3. Colors must be linear `[0,1]`; no texture references exist. Use emissive values
   for glowing elements.
4. Give every leaf a unique name within its group and every model a unique id.
5. Load the JSON through the engine: `load_model_json(&str)` (Rust/wasm). The
   renderer generates meshes on the next frame; the returned entity summary reports
   metrics and world bounds.
6. Do not reference files, URLs, or external assets. The Rust engine never opens a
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
- Snapshot schema is `cinematic.snapshot/v1` with camelCase fields (`entityCount`,
  `entities[]`, `models[]`, `metrics.vertices`, `camera.position`, etc.).
