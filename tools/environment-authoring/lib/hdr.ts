/**
 * Radiance HDR (.hdr, RGBE) decoder for the T38 IBL stage.
 *
 * Poly Haven publishes CC0 HDRIs as Radiance `.hdr`; the prefilter toolchain wants
 * exactly this input. Decoding it here (instead of shelling out to ImageMagick or
 * Python) keeps the pipeline dependency-free and lets the IBL stage measure the
 * real radiance distribution: mean luminance, sun direction, sky/ground split and
 * L2 spherical-harmonic irradiance.
 *
 * Supported input: the modern scanline-RLE encoding (`2 2 <hi> <lo>` per scanline)
 * plus the flat RGBE fallback, `FORMAT=32-bit_rle_rgbe`, and the `-Y H +X W`
 * orientation Poly Haven ships. Anything else throws — a silently wrong
 * orientation would silently light the scene from the ground.
 */

import { readFileSync } from 'node:fs';
import { assert } from './util';

export type HdrImage = {
    width: number;
    height: number;
    /** Linear RGB radiance, row-major, row 0 = top of the equirect (north pole +Y). */
    rgb: Float32Array;
    header: Record<string, string>;
    /** Pixels flagged in the header (EXPOSURE multiplied in), informational. */
    exposure: number;
    bytes: number;
};

function rgbeToFloat(red: number, green: number, blue: number, exponent: number): [number, number, number] {
    if (exponent === 0) return [0, 0, 0];
    // value = mantissa * 2^(E - 128) / 256 (Radiance's shared-exponent convention).
    const scale = 2 ** (exponent - 128) / 256;
    return [red * scale, green * scale, blue * scale];
}

export function decodeHdr(path: string): HdrImage {
    const bytes = readFileSync(path);
    let offset = 0;
    const readLine = (): string => {
        let end = offset;
        while (end < bytes.length && bytes[end] !== 0x0a) end += 1;
        const line = bytes.toString('ascii', offset, end);
        offset = end + 1;
        return line;
    };

    const magic = readLine();
    assert(magic.startsWith('#?'), `${path}: not a Radiance HDR file (magic ${magic.slice(0, 8)})`);
    const header: Record<string, string> = {};
    let line = readLine();
    while (line.length > 0) {
        const separator = line.indexOf('=');
        if (separator > 0) header[line.slice(0, separator).trim()] = line.slice(separator + 1).trim();
        line = readLine();
    }
    assert(header.FORMAT === '32-bit_rle_rgbe', `${path}: unsupported FORMAT ${header.FORMAT ?? '<none>'}`);
    const resolution = readLine();
    const match = /^-Y (\d+) \+X (\d+)$/.exec(resolution);
    assert(match !== null, `${path}: unsupported resolution line "${resolution}" (only -Y H +X W is handled)`);
    const height = Number(match[1]);
    const width = Number(match[2]);
    const rgb = new Float32Array(width * height * 3);
    const exposure = Number(header.EXPOSURE ?? '1');

    const scanline = new Uint8Array(width * 4);
    for (let row = 0; row < height; row += 1) {
        if (offset + 4 > bytes.length) throw new Error(`${path}: truncated at scanline ${row}`);
        const isRle = bytes[offset] === 2 && bytes[offset + 1] === 2 && (bytes[offset + 2] & 0x80) === 0 && width >= 8 && width < 0x8000;
        if (!isRle) {
            // Flat scanline: width RGBE quadruples, no per-channel runs.
            assert(offset + width * 4 <= bytes.length, `${path}: truncated flat scanline ${row}`);
            bytes.copy(Buffer.from(scanline.buffer, 0, width * 4), 0, offset, offset + width * 4);
            offset += width * 4;
        } else {
            offset += 4;
            for (let channel = 0; channel < 4; channel += 1) {
                let column = 0;
                while (column < width) {
                    const count = bytes[offset];
                    offset += 1;
                    if (count > 128) {
                        // Run: value repeated (count - 128) times.
                        const value = bytes[offset];
                        offset += 1;
                        for (let repeat = 0; repeat < count - 128; repeat += 1) scanline[(column + repeat) * 4 + channel] = value;
                        column += count - 128;
                    } else {
                        for (let literal = 0; literal < count; literal += 1) scanline[(column + literal) * 4 + channel] = bytes[offset + literal];
                        offset += count;
                        column += count;
                    }
                }
            }
        }
        for (let column = 0; column < width; column += 1) {
            const [red, green, blue] = rgbeToFloat(scanline[column * 4], scanline[column * 4 + 1], scanline[column * 4 + 2], scanline[column * 4 + 3]);
            const at = (row * width + column) * 3;
            rgb[at] = red;
            rgb[at + 1] = green;
            rgb[at + 2] = blue;
        }
    }
    return { width, height, rgb, header, exposure, bytes: bytes.length };
}

/** Direction vector for an equirect pixel (row 0 = +Y pole, u wraps east). */
export function directionAt(width: number, height: number, column: number, row: number): [number, number, number] {
    const phi = ((column + 0.5) / width) * Math.PI * 2;
    const theta = ((row + 0.5) / height) * Math.PI;
    const sinTheta = Math.sin(theta);
    return [sinTheta * Math.cos(phi), Math.cos(theta), sinTheta * Math.sin(phi)];
}

/** Solid angle of one equirect pixel (dΩ = sinθ dθ dφ). */
export function solidAngleAt(width: number, height: number, row: number): number {
    const theta = ((row + 0.5) / height) * Math.PI;
    return Math.sin(theta) * (Math.PI / height) * ((Math.PI * 2) / width);
}

export type HdrStats = {
    meanLuminance: number;
    maxLuminance: number;
    medianLuminance: number;
    /** Sun direction from the brightest 0.5 % of pixels, luminance-weighted. */
    sunDirection: [number, number, number];
    sunAzimuthDeg: number;
    sunElevationDeg: number;
    /** Mean radiance of the upper/lower hemisphere (sky vs ground bounce). */
    skyMeanLuminance: number;
    groundMeanLuminance: number;
    /** Fraction of total solid-angle-weighted radiance inside the sun disc. */
    sunRadianceFraction: number;
};

/**
 * Photometric summary of the HDRI. Every number is measured from the decoded
 * pixels, so the assembly descriptor can state the real sun angle instead of the
 * authored guess in the recipe.
 */
export function analyseHdr(image: HdrImage): HdrStats {
    const { width, height, rgb } = image;
    const lum = new Float32Array(width * height);
    let total = 0;
    let sum = 0;
    for (let row = 0; row < height; row += 1) {
        const weight = solidAngleAt(width, height, row);
        for (let column = 0; column < width; column += 1) {
            const at = (row * width + column) * 3;
            const value = 0.2126 * rgb[at] + 0.7152 * rgb[at + 1] + 0.0722 * rgb[at + 2];
            lum[row * width + column] = value;
            sum += value * weight;
            total += weight;
        }
    }
    const mean = sum / total;
    const sorted = Float32Array.from(lum).sort();
    const median = sorted[Math.floor(sorted.length / 2)] ?? 0;
    const max = sorted[sorted.length - 1] ?? 0;

    // Sun estimate: take the brightest N pixels (0.05 % — a few hundred texels, the
    // visible disc) and average their directions weighted by luminance.
    const threshold = max * 0.25;
    let sunWeight = 0;
    let sunX = 0;
    let sunY = 0;
    let sunZ = 0;
    let sunRadiance = 0;
    let skySum = 0;
    let groundSum = 0;
    let skyWeight = 0;
    let groundWeight = 0;
    for (let row = 0; row < height; row += 1) {
        const weight = solidAngleAt(width, height, row);
        for (let column = 0; column < width; column += 1) {
            const value = lum[row * width + column];
            const [x, y, z] = directionAt(width, height, column, row);
            if (value >= threshold) {
                sunWeight += value;
                sunX += x * value;
                sunY += y * value;
                sunZ += z * value;
                sunRadiance += value * weight;
            }
            if (y >= 0) {
                skySum += value * weight;
                skyWeight += weight;
            } else {
                groundSum += value * weight;
                groundWeight += weight;
            }
        }
    }
    const length = Math.hypot(sunX, sunY, sunZ) || 1;
    const direction: [number, number, number] = [sunX / length, sunY / length, sunZ / length];
    const azimuth = ((Math.atan2(direction[2], direction[0]) * 180) / Math.PI + 360) % 360;
    const elevation = (Math.asin(Math.max(-1, Math.min(1, direction[1]))) * 180) / Math.PI;
    return {
        meanLuminance: mean,
        maxLuminance: max,
        medianLuminance: median,
        sunDirection: direction,
        sunAzimuthDeg: azimuth,
        sunElevationDeg: elevation,
        skyMeanLuminance: skyWeight > 0 ? skySum / skyWeight : 0,
        groundMeanLuminance: groundWeight > 0 ? groundSum / groundWeight : 0,
        sunRadianceFraction: sum > 0 ? sunRadiance / (sum * total) : 0
    };
}

/**
 * Project the HDRI onto L2 (9-coefficient) spherical harmonics.
 *
 * These are the exact coefficients a shader needs for a diffuse irradiance probe:
 *   E(n) = Σ c_lm Y_lm(n), with c_lm = ∫ L(ω) Y_lm(ω) dω
 * They are an honest *diffuse* intermediate: the specular GGX prefilter and the
 * KTX2 container are the parts that need the external toolchain (see lib/ibl.ts).
 */
export function sphericalHarmonics(image: HdrImage): { coefficients: { r: number[]; g: number[]; b: number[] }; basisNote: string } {
    const { width, height, rgb } = image;
    const channels = { r: new Array<number>(9).fill(0), g: new Array<number>(9).fill(0), b: new Array<number>(9).fill(0) };
    for (let row = 0; row < height; row += 1) {
        const weight = solidAngleAt(width, height, row);
        for (let column = 0; column < width; column += 1) {
            const at = (row * width + column) * 3;
            const [x, y, z] = directionAt(width, height, column, row);
            // Real SH L2 basis in a Y-up polar frame (y is the polar axis), in the
            // canonical coefficient order Y00, Y1-1, Y10, Y11, Y2-2, Y2-1, Y20, Y21, Y22.
            const basis = [
                0.282095,
                0.488603 * y,
                0.488603 * z,
                0.488603 * x,
                1.092548 * x * z,
                1.092548 * y * z,
                0.315392 * (3 * y * y - 1),
                1.092548 * x * y,
                0.546274 * (x * x - z * z)
            ];
            for (let index = 0; index < 9; index += 1) {
                channels.r[index] += basis[index] * rgb[at] * weight;
                channels.g[index] += basis[index] * rgb[at + 1] * weight;
                channels.b[index] += basis[index] * rgb[at + 2] * weight;
            }
        }
    }
    const tidy = (values: number[]): number[] => values.map((value) => Number(value.toExponential(6)));
    return {
        coefficients: { r: tidy(channels.r), g: tidy(channels.g), b: tidy(channels.b) },
        basisNote: 'real SH L2 projection, 9 coefficients per colour channel in canonical order Y00,Y1-1,Y10,Y11,Y2-2,Y2-1,Y20,Y21,Y22, Y-up scene frame; a shader evaluates E(n) = Σ c·Y(n)'
    };
}
