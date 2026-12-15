# GLB fixture provenance and attribution

These two binaries are **technical render-path fixtures only** for the Cinematic
Engine's `cinematic.asset/v1` GLB/PBR/animation runtime. They prove that the
Bevy 0.20.1 wasm/WebGL2 renderer can fetch a GLB from the Vite `public/` tree,
instantiate its scene, bind its PBR maps and evaluate a skinned clip. They are
**not** final character/landscape art and must not be presented as photorealism
or as the product's realistic-people/landscape content.

No modification was made to either binary: both are byte-identical copies of the
files at the pinned upstream commit below. They are checked in so production
Rust/wasm integration and the browser vertical slice can be reproduced offline.

## Source

- Repository: <https://github.com/KhronosGroup/glTF-Sample-Assets>
- Pinned upstream commit: `e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea`
- Both files are downloaded from `raw.githubusercontent.com` at that commit.

## BoomBox.glb

- Title: BoomBox (`Models/BoomBox`)
- File: `public/assets/fixtures/BoomBox.glb`
- Bytes: **10,614,184**
- SHA-256: `f8b918445ebdd006768232205a62f5182d2208ca57f84c6ccc084943c0bc8f15`
- Author / attribution: **© 2017 Microsoft for Everything**
- License: **Creative Commons Zero v1.0 Universal (CC0 1.0)**
  <https://creativecommons.org/publicdomain/zero/1.0/legalcode>
- Upstream README (license evidence at the pinned commit):
  <https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea/Models/BoomBox/README.md>
  (SHA-256 of that README: `4a0ba4006d903b85dea52788053399d835b22ebb3ab4b1e305ccee103d7b2271`)
- Source binary at the pinned commit:
  <https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea/Models/BoomBox/glTF-Binary/BoomBox.glb>
- Technical facts (from the GLB bytes): 1 mesh / 1 primitive / 6,036 triangles /
  3,575 vertices; four embedded 2048×2048 PNG maps (baseColor, normal,
  metallicRoughness+occlusion ORM, emissive); no skins/animations/cameras/lights.
  POSITION AABB (glTF local): min `[-0.009921154, -0.00977163, -0.0100762453]`,
  max `[0.009921154, 0.00977163, 0.0100762453]`.

## RiggedFigure.glb

- Title: RiggedFigure (`Models/RiggedFigure`)
- File: `public/assets/fixtures/RiggedFigure.glb`
- Bytes: **50,116**
- SHA-256: `d6be85417d3e256861ee733eea6916093a7af7c79c16366181fd8abcaeb38cf5`
- Author / attribution: **© 2017 Cesium for Everything**
- License: **Creative Commons Attribution 4.0 International (CC-BY 4.0)**
  <https://creativecommons.org/licenses/by/4.0/legalcode>
  - CC-BY 4.0 requires attribution to Cesium in any distributed work that
    includes this model. This attribution file is that notice; do not remove it
    while the fixture is retained.
- Upstream README (license evidence at the pinned commit):
  <https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea/Models/RiggedFigure/README.md>
  (SHA-256 of that README: `fdac90fe042c2cbd4f4e988a473990f249da8466bae57746f871dbd5eeac8de7`)
- Source binary at the pinned commit:
  <https://raw.githubusercontent.com/KhronosGroup/glTF-Sample-Assets/e124e8d8d7330a5372bc2b4d00d39a4a9d7997ea/Models/RiggedFigure/glTF-Binary/RiggedFigure.glb>
- Technical facts (from the GLB bytes): 1 mesh / 1 primitive / 256 triangles /
  370 vertices; untextured default material; 19-joint skin (Armature); one 1.25 s
  animation with 57 channels; scene 0; animation index 0; no cameras/lights.
  The raw POSITION accessor AABB is min
  `[-0.5894609689712524, -0.19497710466384888, 0]`, max
  `[0.5894609689712524, 0.13091780245304108, 1.4499199390411377]` (Z-up bind
  space). The scene root node `Z_UP` carries a column-major matrix that converts
  Z-up to Y-up. The rendered mesh is skinned, so its world AABB is not the
  accessor box: evaluating all 57 LINEAR animation channels at 129 samples across
  the 1.25 s clip, applying the 19-joint skin palette and the `Z_UP` scene matrix,
  gives the full-clip envelope min
  `[-0.5894606931523418, -0.00000005943502215605544, -0.13091955990278287]`,
  max `[0.5894630096253242, 1.4761413548911906, 0.23995555211774972]`. The
  `cinematic.asset/v1` manifest declares the outward-rounded box
  `min [-0.589461, 0, -0.130920]`, `max [0.589464, 1.476142, 0.239956]`
  (height ≈ 1.476, feet at the y=0 ground plane); this covers both the animated
  silhouette and the T-pose width. The earlier first-keyframe-only AABB was
  narrower and is superseded because later clip poses reach the full arm span.
  The engine applies the manifest root on top and never rewrites GLB geometry.
  The renderer is left at Bevy's default coordinate conversion (no extra
  rotation), so the GLB's own `Z_UP` matrix is the single orientation source and
  the manifest root stays identity.

## Verification performed when checking these files in

- `sha256sum` and byte sizes matched the pinned commit values above exactly.
- Upstream `README.md` files at the pinned commit were fetched and hashed; their
  license/attribution lines are quoted under each fixture.
- No `data:`/remote URI is used at runtime: the engine loads
  `assets/fixtures/<name>.glb` relative to the Vite `public/` root.
