# IBL environment map provenance and attribution

This directory holds the CC0 **Studio Small 08** HDRI source and the two derived
prefiltered KTX2 cubemaps consumed at runtime for real-time image-based lighting (IBL)
in the Cinematic Engine.

## Raw source vs runtime assets

- **Raw source (authoring input, not a runtime cubemap):**
  `public/assets/ibl/studio_small_08_1k.hdr` is the unmodified Poly Haven CC0
  equirectangular Radiance HDR panorama. It is preserved byte-identically and is not
  renamed or wrapped as a prefiltered cubemap.
- **Runtime assets (derived cubemaps actually loaded by the renderer):**
  `studio_small_08_diffuse_rgb9e5_zstd.ktx2` and
  `studio_small_08_specular_rgb9e5_zstd.ktx2` are offline-prefiltered, RGB9E5+Zstd
  KTX2 cubemaps derived from the raw HDR above. They are the files the renderer
  consumes for real diffuse irradiance and specular reflections.

## studio_small_08_1k.hdr — raw source

- Title: **Studio Small 08** (neutral studio lighting)
- Author: **Sergej Majboroda**
- File: `public/assets/ibl/studio_small_08_1k.hdr`
- Locally served at: `assets/ibl/studio_small_08_1k.hdr` (Vite `public/` root)
- Role: **unmodified raw HDRI source** used to author the derived runtime KTX2 cubemaps
- Bytes: **1,508,872**
- MD5: `de3ba64222895aca876b1d1c2e0cf81a` (official Poly Haven API checksum)
- SHA-256: `f6a989f89432eb4eee3191364a9c1ceed195c4ec3544173a3c04fd96cb91d0ba`
- Format: Radiance RGBE (`.hdr`), header `FORMAT=32-bit_rle_rgbe`, resolution `-Y 512 +X 1024` (1024×512)
- Licence: **Creative Commons Zero v1.0 Universal (CC0 1.0)**
  - <https://creativecommons.org/publicdomain/zero/1.0/>
  - <https://polyhaven.com/license>
- Asset page: <https://polyhaven.com/a/studio_small_08>
- Official download: <https://dl.polyhaven.org/file/ph-assets/HDRIs/hdr/1k/studio_small_08_1k.hdr>
- Retrieved: **2026-12-17** from the official Poly Haven download URL.

**Redistribution status:** redistributed **unmodified** — the checked-in file is
a byte-identical copy of the official 1K download (size and MD5 match the
official values; SHA-256 above is of the shipped file).

## Derived runtime cubemaps (KTX2, RGB9E5 + Zstandard, not Basis)

Both files are derived from `studio_small_08_1k.hdr` and inherit the source's
**CC0 1.0** dedication (no additional restrictions; credit retained voluntarily).
They are served at `assets/ibl/...` by Vite's `public/` root.

- `public/assets/ibl/studio_small_08_diffuse_rgb9e5_zstd.ktx2`
  - Role: diffuse irradiance cubemap
  - Bytes: **19,720**
  - SHA-256: `bc4004ee7d45efbad2475fdfb23ebedfb9d89ea5c01a44768fdb1a8feeeb2d29`
  - Format: KTX2 cubemap, `VK_FORMAT_E5B9G9R9_UFLOAT_PACK32` (vkFormat 123),
    `typeSize` 4, `faceCount` 6, levelCount 1, 32×32, DFD length 124,
    `KTX_SS_ZSTD` (supercompressionScheme 2, `--zstd 3`), face order
    `+X,-X,+Y,-Y,+Z,-Z`. Level 0 uncompressed bytes: 24,576 (`32² × 6 × 4`).
- `public/assets/ibl/studio_small_08_specular_rgb9e5_zstd.ktx2`
  - Role: prefiltered specular (GGX roughness mip chain) cubemap
  - Bytes: **1,600,037**
  - SHA-256: `6c4ebcce439580e280991d46b26fc2fe375e6c581b1148f5d57362dd7ab3b49e`
  - Format: KTX2 cubemap, `VK_FORMAT_E5B9G9R9_UFLOAT_PACK32` (vkFormat 123),
    `typeSize` 4, `faceCount` 6, levelCount 8, 256×256 (levels 256, 128, 64, 32,
    16, 8, 4, 2), DFD length 124, `KTX_SS_ZSTD` (supercompressionScheme 2,
    `--zstd 3`), face order `+X,-X,+Y,-Y,+Z,-Z`. Uncompressed bytes per level:
    1,572,864 / 393,216 / 98,304 / 24,576 / 6,144 / 1,536 / 384 / 96
    (`side² × 6 × 4`).

### Derivation pipeline (offline, authoring-only)

- Source HDR: `public/assets/ibl/studio_small_08_1k.hdr` (unchanged; SHA-256
  `f6a989f89432eb4eee3191364a9c1ceed195c4ec3544173a3c04fd96cb91d0ba`).
- Prefilter tool: Khronos **glTF-IBL-Sampler**, source commit
  `bd32f8a9ae502df5797ad18c705312eda247dbfd` (Apache-2.0),
  <https://github.com/KhronosGroup/glTF-IBL-Sampler>; run on Vulkan (tested on
  NVIDIA GeForce RTX 5070 Laptop GPU). Intermediate output is RGBA16F KTX2 in
  `Temp/` only.
  - Diffuse: `-distribution Lambertian -cubeMapResolution 32 -sampleCount 1024 -targetFormat R16G16B16A16_SFLOAT` (1 level).
  - Specular: `-distribution GGX -cubeMapResolution 256 -mipLevelCount 8 -sampleCount 1024 -lodBias 0 -targetFormat R16G16B16A16_SFLOAT` (levels 256..2).
- Final encode/validation tool: Khronos **KTX-Software v4.4.2** Linux x86_64,
  archive `KTX-Software-4.4.2-Linux-x86_64.tar.bz2` (7,030,325 bytes, official
  SHA-1 `c6b08c817f8c8dd299deccae4f2fbb8d55e9acd2`) from
  <https://github.com/KhronosGroup/KTX-Software/releases/download/v4.4.2/KTX-Software-4.4.2-Linux-x86_64.tar.bz2>.
  - `ktx extract --all` exported each face/level to linear EXR (Temp only).
  - `ktx create --format E5B9G9R9_UFLOAT_PACK32 --cubemap [--levels 8] --zstd 3`
    read faces in `+X,-X,+Y,-Y,+Z,-Z` order and level-major input order.
  - Final encoding is RGB9E5 + Zstd, **not Basis**.
- Repeatable authoring script and pins: `tools/ibl-authoring/build.ts`,
  `tools/ibl-authoring/validate.ts`, `tools/ibl-authoring/lock.json`,
  `tools/ibl-authoring/README.md` (not wired into default build/test/CI).
- Offline validation performed on 2026-12-17: both files pass `ktx validate`
  (KTX-Software v4.4.2, exit 0) and the independent KTX2 header parser in
  `tools/ibl-authoring/validate.ts`; a second full sampler→extract→encode run in
  the same environment reproduced both SHA-256 hashes bit-identically.
- **Browser load and visual/lighting validation performed on 2026-12-17:** the final
  built dashboard loads both derived KTX2 files in the real WebGL2 browser path.
  `CINEMATIC_SMOKE_TEMP=Temp/t12/smoke yarn smoke:browser --timeout 600000` passed
  with the built `dist/assets/ibl/` copies byte-identical to these public sources,
  the real page requesting both same-origin KTX2 URIs with HTTP 200 and no load
  failures, rendered pixels proving people/animal/car motion and a static environment
  baseline, and the startup Scarlet Knight loaded and controllable. The assembly gate
  passed paused/independent/shared-group exact pixel checks on the same final renderer
  configuration (prefiltered IBL with conservative thresholded Bloom active). Visual
  inspection of `Temp/t12/smoke/cinematic-browser.png` recorded a lit/detailed Scarlet
  Knight with readable specular highlights and no pink/black/fallback canvas. This
  validates the browser KTX2/Zstd load path and visible IBL contribution for the one
  global studio environment; it is not an external photoreal reference comparison or
  a photorealism certification, and the character-authoring `--browser` mode was not
  run. Screenshots are headless SwiftShader captures. Evidence: package
  `Temp/t12/smoke/`, `Temp/t12/gate-final/`, `Temp/t12/smoke-browser-final.log`,
  `Temp/t12/gate-assembly-final.log`, and the `README.md` verification section.
- No Bevy `pisa` IBL assets were used (their redistribution license is unresolved).

`provenance.json` (next to this file) records the same facts, derived-artifact
geometry/sizes/hashes, tool pins and conversion parameters in machine-readable form.
