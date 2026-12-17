# IBL authoring — Studio Small 08 prefiltered KTX2

Authoring-only pipeline for the two runtime image-based-lighting cubemaps consumed by
the Cinematic Engine renderer:

- `public/assets/ibl/studio_small_08_diffuse_rgb9e5_zstd.ktx2`
- `public/assets/ibl/studio_small_08_specular_rgb9e5_zstd.ktx2`

**Not part of the default build, test, CI, or `environment-authoring` tools.** Run it
deliberately with `yarn vite-node` when regenerating the runtime assets. Everything it
downloads, builds, samples, extracts or logs stays under the package's git-ignored
`Temp/` directory (default work dir `Temp/ibl-authoring`; the checked-in artifacts were
generated with `--work-dir Temp/t8`). No system packages are installed and no global
environment variables are changed; child-process `TMP`/`TEMP`/`TMPDIR` are redirected
into `<work-dir>/tmp`.

## Files

| File | Purpose |
|---|---|
| `lock.json` | Pinned source HDR, tool URLs/checksums/commits, conversion parameters, frozen output byte counts/SHA-256, validation contract. |
| `build.ts` | Repeatable authoring CLI: verify source, download/extract pinned tools, clone/build sampler, prefilter, extract/encode, validate. |
| `validate.ts` | Independent KTX2 header parser/validator (no libktx); complements `ktx validate`. Imported by `build.ts`; no separate CLI entry because vite-node does not expose the script path in `process.argv`. |

## Commands

Run from `packages/typecrate/cinematic` (repository TypeScript entrypoints use
`yarn vite-node`; never raw `node`/`tsx`/`ts-node`):

```bash
# Full authoring pass (downloads/builds into Temp/t8, writes the two runtime assets,
# runs ktx validate + independent header validation, prints a JSON evidence report).
yarn vite-node tools/ibl-authoring/build.ts --work-dir Temp/t8

# Validate existing outputs without fetching/building/sampling. Includes
# `ktx validate` when the pinned KTX-Software tree already exists under <work-dir>/ktx.
yarn vite-node tools/ibl-authoring/build.ts --validate-only --work-dir Temp/t8

# Stage regenerated files elsewhere (still checks bytes/SHA-256 against lock.json).
yarn vite-node tools/ibl-authoring/build.ts --work-dir Temp/t8 --output-dir Temp/t8/repro/out

# Force a CMake reconfigure/rebuild of the sampler CLI.
yarn vite-node tools/ibl-authoring/build.ts --work-dir Temp/t8 --rebuild
```

Options: `--work-dir <path>` (default `Temp/ibl-authoring`), `--output-dir <path>`
(default `public/assets/ibl`), `--rebuild`, `--validate-only`, `--help`. Relative paths
resolve against the package root.

## Pinned inputs and tools (`lock.json`)

| Item | Pin |
|---|---|
| Source HDRI | `public/assets/ibl/studio_small_08_1k.hdr`, 1,508,872 bytes, SHA-256 `f6a989f89432eb4eee3191364a9c1ceed195c4ec3544173a3c04fd96cb91d0ba`, 1024×512 Radiance `32-bit_rle_rgbe`, Poly Haven Studio Small 08 by Sergej Majboroda, CC0-1.0. Preserved unmodified. |
| Prefilter tool | Khronos `glTF-IBL-Sampler`, <https://github.com/KhronosGroup/glTF-IBL-Sampler>, commit `bd32f8a9ae502df5797ad18c705312eda247dbfd`, Apache-2.0. Submodules: `thirdparty/stb` `af1a5bc352164740c1cc1354942b1c6b72eacb8a`, `thirdparty/glslang` `9bb8cfffb0eed010e07132282c41d73064a7a609`, `thirdparty/KTX-Software` `d1a25c8a20607a432b2d910a7a761d663c907e8e` (v4.0.0 library used by the sampler). |
| Final encode/validate tool | Khronos KTX-Software **v4.4.2** Linux x86_64: <https://github.com/KhronosGroup/KTX-Software/releases/download/v4.4.2/KTX-Software-4.4.2-Linux-x86_64.tar.bz2>. Archive 7,030,325 bytes; official SHA-1 `c6b08c817f8c8dd299deccae4f2fbb8d55e9acd2`; computed SHA-256 `a8781bad05f9624edbf910b7f258cd0a4ba7d3e63b49ecc0a0ab440bf6a0a245`. |
| CMake | Kitware CMake 3.31.6 Linux x86_64 archive (`cmake-3.31.6-linux-x86_64.tar.gz`, 55,010,959 bytes, SHA-256 `5a1133ff103c71eb5120e2cc3de922733e7d8a26a98ae716397e8676adb367bf`), extracted under `Temp/`. |
| Vulkan headers | Khronos Vulkan-Headers v1.3.296 (`Vulkan-Headers.tar.gz`, 2,358,613 bytes, SHA-256 `e204e0b3c19f622d197df945737f5db913d6621830999b8578d34e80a7c90585`), extracted under `Temp/`. |
| Vulkan loader | System `libvulkan.so.1` (tested: loader instance 1.4.357). CMake needs an unversioned `libvulkan.so`; the script symlinks the found loader into `<work-dir>/lib/libvulkan.so` instead of installing anything. Override the loader with `VULKAN_LIBRARY=/path/to/libvulkan.so.1`. |

Tested environment: Linux x86_64, `g++ (Ubuntu 15.3.0-4ubuntu1) 15.3.0`,
NVIDIA GeForce RTX 5070 Laptop GPU (sampler reports API 1.4.312, driverVersion
2435908032; system driver 580.196.07). The system build originally lacked CMake,
Vulkan headers, and `glslangValidator`, so the script self-provisions CMake,
Vulkan-Headers, glslang (sampler submodule), and KTX-Software v4.0.0 library
(sampler submodule) under `Temp/`. Other Vulkan 1.3+ devices/ICDs (e.g. lavapipe)
should run the sampler, but have not been tested here.

## Conversion recipe

1. `glTF-IBL-Sampler` prefilters the HDR equirectangular panorama on Vulkan to RGBA16F KTX2 cubemaps (`-targetFormat R16G16B16A16_SFLOAT`, `-sampleCount 1024`):
   - **Diffuse**: `-distribution Lambertian -cubeMapResolution 32` → 32×32, 1 level.
   - **Specular**: `-distribution GGX -cubeMapResolution 256 -mipLevelCount 8 -lodBias 0` → 256×256, 8 levels (256, 128, 64, 32, 16, 8, 4, 2).
   - `-outLUT <work>/work/studio_small_08_<id>_brdf_lut.png` is an unavoidable sampler side output kept only in `Temp/`.
2. KTX-Software v4.4.2 `ktx extract --all` exports each level/face to linear EXR.
3. KTX-Software v4.4.2 `ktx create`:
   - Diffuse: `--format E5B9G9R9_UFLOAT_PACK32 --cubemap --zstd 3` with 6 faces.
   - Specular: `--format E5B9G9R9_UFLOAT_PACK32 --cubemap --levels 8 --zstd 3` with 48 inputs.
   - Face order is `+X, -X, +Y, -Y, +Z, -Z`; input order is **level-major**
     (level 0 faces 0..5, level 1 faces 0..5, … level 7 faces 0..5).
   - Final format is RGB9E5 (`VK_FORMAT_E5B9G9R9_UFLOAT_PACK32`, vkFormat 123) +
     Zstandard supercompression (scheme 2), **not Basis**.

## Outputs and validation

| Artifact | Bytes | SHA-256 | Header contract |
|---|---|---|---|
| `public/assets/ibl/studio_small_08_diffuse_rgb9e5_zstd.ktx2` | 19,720 | `bc4004ee7d45efbad2475fdfb23ebedfb9d89ea5c01a44768fdb1a8feeeb2d29` | 32×32, 1 level, vkFormat 123, typeSize 4, 6 faces, scheme 2, DFD 124, level 0 uncompressed 24,576 |
| `public/assets/ibl/studio_small_08_specular_rgb9e5_zstd.ktx2` | 1,600,037 | `6c4ebcce439580e280991d46b26fc2fe375e6c581b1148f5d57362dd7ab3b49e` | 256×256, 8 levels, vkFormat 123, typeSize 4, 6 faces, scheme 2, DFD 124, uncompressed 1,572,864 / 393,216 / 98,304 / 24,576 / 6,144 / 1,536 / 384 / 96 |

Each level's uncompressed byte count is `side² × 6 faces × 4 bytes` (RGB9E5 packs
RGB into one 32-bit word). `build.ts` verifies:

- `ktx validate` (KTX-Software v4.4.2; clean file exits 0 with no output — note
  `ktx info`, not `ktx validate`, prints "Validation successful"),
- independent header parsing via `validate.ts` (KTX2 magic, vkFormat 123, typeSize 4,
  faceCount 6, supercompressionScheme 2, DFD byte length/total size 124, geometry and
  per-level uncompressed bytes, level payload bounds),
- output byte size and SHA-256 against `lock.json`,
- source HDR size and SHA-256 unchanged before conversion.

Generated 2026-12-17. Re-running sampler → extract → create on the same recorded
environment (NVIDIA GPU, driver, pinned toolchain) reproduced both output SHA-256 hashes
byte-identically. Other GPUs/drivers may differ in the last bit of filtered floating-point
values while preserving geometry/format; if that happens, verify with the checks above and
update the recorded hashes deliberately (source/test fixtures are not modified by this
tool).

**Not claimed:** browser loading/decoding or visual/lighting quality has not been
validated by this authoring pipeline; that is deferred to runtime integration. No Bevy
`pisa` IBL assets were used (their redistribution license remains unresolved). Logs,
downloads, built binaries and intermediate EXR/KTX2 files stay in `Temp/` and are never
committed.
