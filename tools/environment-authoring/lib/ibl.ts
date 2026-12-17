/**
 * Lighting/IBL stage for the environment pipeline (T45).
 *
 * Per-scene IBL textures stay deferred: this stage produces no scene-specific KTX2
 * and embeds no IBL in a GLB; the scene HDRIs are evidence-render references only.
 * The runtime instead applies one shared prefiltered Studio Small 08 IBL pair
 * (`public/assets/ibl/`, see `tools/ibl-authoring/`) with the analytic gradient as
 * loading/failure fallback, plus the sun direction and SH irradiance measured here.
 *
 * What this stage really produces, from the real CC0 HDRI:
 *   1. decoded header, dimensions and SHA-256 (provenance),
 *   2. measured photometry: mean/median/max luminance, sky vs ground radiance, and the
 *      sun direction implied by the brightest texels (compared with the authored sun),
 *   3. an L2 spherical-harmonic irradiance probe, which is genuine prefiltering math and
 *      is usable by a shader today,
 *   4. the follow-up command list for the deferred KTX2 work, so nothing is faked.
 *
 * T38 claimed "real HDRI" lighting for evidence renders while the path was wrong and
 * Blender fell back to a flat blue world; that claim is gone. The HDRI is used for
 * evidence *renders* only, and `render.json` records the exact file that was loaded.
 */

import { existsSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { decodeHdr, analyseHdr, sphericalHarmonics, type HdrStats } from './hdr';
import { ensureDir, run, sha256File, writeJson, round } from './util';

export type IblResult = {
    schema: 'environment-authoring.lighting/v1';
    sceneId: string;
    hdriId: string;
    /** `deferred` is the only value this pipeline produces until the runtime supports IBL. */
    status: 'deferred';
    hdri: { path: string; bytes: number; sha256: string; width: number; height: number; format: string; exposure: number };
    analysis: HdrStats & { sunAzimuthRecipeDeg: number; sunElevationRecipeDeg: number; sunAzimuthErrorDeg: number; sunElevationErrorDeg: number };
    /** Real L2 SH irradiance probe (diffuse), or null when the HDRI could not be decoded. */
    sh: ReturnType<typeof sphericalHarmonics> | null;
    runtimeLighting: {
        mode: 'analytic';
        sun: { azimuthDeg: number; elevationDeg: number };
        note: string;
    };
    evidenceRenderHdri: { path: string; note: string };
    followUp: {
        blockedOn: string[];
        commands: string[];
        expectedOutputs: string[];
        notes: string[];
    };
};

export type IblRequest = {
    workspace: string;
    sceneId: string;
    hdriId: string;
    hdriPath: string;
    outputDir: string;
    meta: { sunAzimuthDeg: number; sunElevationDeg: number; note: string };
};

function which(binary: string): string | null {
    const result = run('bash', ['-lc', `command -v ${binary} || true`], { quiet: true });
    const path = result.stdout.trim();
    return path.length > 0 ? path : null;
}

export async function prepareIbl(request: IblRequest): Promise<IblResult> {
    ensureDir(request.outputDir);
    if (!existsSync(request.hdriPath) || statSync(request.hdriPath).size === 0) {
        throw new Error(`ibl: HDRI missing or empty: ${request.hdriPath}`);
    }
    const image = decodeHdr(request.hdriPath);
    const analysis = analyseHdr(image);
    const sh = sphericalHarmonics(image);

    // Angle difference normalised to [-180, 180] so a wrap-around sun reads as 2°.
    const angleDelta = (left: number, right: number): number => round(((left - right + 540) % 360) - 180, 2);
    const relativeHdri = relative(request.workspace, request.hdriPath);
    const cmake = which('cmake');
    const sampler = which('gltf-ibl-sampler');

    const result: IblResult = {
        schema: 'environment-authoring.lighting/v1',
        sceneId: request.sceneId,
        hdriId: request.hdriId,
        status: 'deferred',
        hdri: {
            path: relativeHdri,
            bytes: image.bytes,
            sha256: sha256File(request.hdriPath),
            width: image.width,
            height: image.height,
            format: image.header.FORMAT ?? 'unknown',
            exposure: image.exposure
        },
        analysis: {
            ...analysis,
            sunAzimuthRecipeDeg: request.meta.sunAzimuthDeg,
            sunElevationRecipeDeg: request.meta.sunElevationDeg,
            sunAzimuthErrorDeg: angleDelta(analysis.sunAzimuthDeg, request.meta.sunAzimuthDeg),
            sunElevationErrorDeg: round(analysis.sunElevationDeg - request.meta.sunElevationDeg, 2)
        },
        sh,
        runtimeLighting: {
            mode: 'analytic',
            sun: { azimuthDeg: analysis.sunAzimuthDeg, elevationDeg: analysis.sunElevationDeg },
            note: 'Ship these authored sun/SH values; the analytic gradient remains the loading/failure fallback. No per-scene IBL texture is produced or embedded here (the runtime applies one shared prefiltered Studio Small 08 pair from public/assets/ibl/).'
        },
        evidenceRenderHdri: { path: relativeHdri, note: 'Blender loads this exact file for evidence renders; the loaded path is recorded in render.json.' },
        followUp: {
            blockedOn: [
                ...(cmake === null ? ['cmake is not installed (glTF-IBL-Sampler needs a CMake build)'] : []),
                ...(sampler === null ? ['gltf-ibl-sampler binary not found (no Linux release archive)'] : []),
                'per-scene IBL textures remain deferred; the runtime loads one shared prefiltered Studio Small 08 KTX2 pair from public/assets/ibl/ instead'
            ],
            commands: [
                '# Per-scene IBL remains deferred (the runtime loads one shared Studio Small 08 pair instead). Inputs and hashes are pinned.',
                `git clone --depth 1 --branch v1.0.0 https://github.com/KhronosGroup/glTF-IBL-Sampler.git ${request.workspace}/env/gltf-ibl-sampler`,
                `cmake -S ${request.workspace}/env/gltf-ibl-sampler -B ${request.workspace}/env/gltf-ibl-sampler/build -DCMAKE_BUILD_TYPE=Release`,
                `cmake --build ${request.workspace}/env/gltf-ibl-sampler/build --parallel`,
                `${request.workspace}/env/gltf-ibl-sampler/build/bin/gltf-ibl-sampler --inputFile ${relativeHdri} --outputDiffuseSpecular ${relative(request.workspace, join(request.outputDir, 'ibl'))} --verbose false`,
                '# Convert to Bevy RGB9E5 + zstd KTX2 with bevy_mod_environment_map_tools, then promote as KTX2 assets (not inside the GLBs).',
                'yarn vite-node packages/typecrate/cinematic/tools/environment-authoring/build.ts --ibl --assets --validate --scene ' + request.sceneId
            ],
            expectedOutputs: [relative(request.workspace, join(request.outputDir, 'diffuse-rgb9e5-zstd.ktx2')), relative(request.workspace, join(request.outputDir, 'specular-rgb9e5-zstd.ktx2')), relative(request.workspace, join(request.outputDir, 'skybox-cubemap.ktx2'))],
            notes: [
                'Do not fabricate a KTX2 pair: a luminance-only cube lights the scene wrongly and passes a naive file-exists check.',
                'The SH probe in this report is already usable for diffuse ambient lighting; only the GGX specular chain is missing.',
                'Evidence renders use the real HDRI through Blender, which is why they can show material quality without claiming runtime IBL.'
            ]
        }
    };
    writeJson(join(request.outputDir, 'lighting.json'), result);
    return result;
}
