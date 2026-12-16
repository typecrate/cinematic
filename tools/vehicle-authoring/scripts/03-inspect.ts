// Stage 03 — validate and measure every authored GLB.
//
// Validation is independent of Blender: the GLB bytes are parsed here and every metric
// (triangles, bounds, tangents, texture sizes, animation envelopes) is recomputed from the
// binary payload. Findings are written as machine-readable checks so regressions are
// visible without reading prose.
//
// Usage:
//   yarn vite-node packages/typecrate/cinematic/tools/vehicle-authoring/scripts/03-inspect.ts
//
// Outputs (under Temp/t43/report/):
//   validation.json   — per-file checks + metrics
//   metrics.json      — flat per-file summary table

import { join } from 'node:path';
import { basename, extname } from 'node:path';
import { parseGlb } from '../src/gltf';
import type { Inspection } from '../src/inspect';
import { inspectDocument } from '../src/inspect';
import { defaultOutputRoot, formatBytes, listFiles, readBytes, relativeToRepo, sha256Bytes, writeJson } from '../src/io';

/**
 * Semantic expectations per asset, derived from the accepted source facts:
 * an E30 M3 is 4.345 × 1.680 × 1.370 m (body shell excludes a little of the greenhouse, so
 * the ranges are wide enough for a body-only component), a T-34/85 is 6.10 × 3.00 × 2.45 m.
 * `facing` records which axis the front of the vehicle must point along.
 */
const EXPECTATIONS: Record<
    string,
    {
        role: string;
        /** Allowed size per axis in metres; `null` skips the axis. */
        size: { x: [number, number] | null; y: [number, number] | null; z: [number, number] | null };
        clips: string[];
        /** Nodes that must exist by name. */
        nodes: string[];
        /** Expected `bounds.min.y` for axle-pivoted components (wheel radius, metres). */
        pivotMinY?: number;
    }
> = {
    'car-body.glb': {
        role: 'body',
        // Width includes mirrors (1.744 m); height is the shell only; length is the full car.
        size: { x: [1.5, 1.9], y: [1.0, 1.5], z: [4.1, 4.5] },
        clips: [],
        nodes: ['car-body'],
    },    'car-wheel.glb': {
        role: 'wheel',
        // A wheel assembly is tyre-diameter tall and wide and ~250 mm thick.
        size: { x: [0.2, 0.35], y: [0.55, 0.7], z: [0.55, 0.7] },
        clips: ['spin', 'spin-reverse', 'drive-steer', 'drive-steer-reverse', 'steer'],
        nodes: ['car-wheel', 'car-wheel-steer', 'car-wheel-spin', 'car-brake-caliper'],
        pivotMinY: -0.3116,
    },
    'tank-turret.glb': {
        role: 'turret',
        // T51: the gun is now a child of the yaw node inside this asset, so the component spans the
        // turret shell plus the barrel: ≈2.16 m wide, ≈1.4 m tall and ≈6.6 m from the turret bustle
        // to the muzzle. The gun is NOT a separate component any more (see 05-assembly.ts).
        size: { x: [2.0, 2.4], y: [0.7, 1.6], z: [5.5, 7.0] },
        clips: ['yaw', 'pitch'],
        nodes: ['tank-turret', 'tank-turret-body', 'tank-gun-barrel'],
    },
    'tank-road-wheel.glb': {
        role: 'wheel',
        size: { x: [0.1, 0.3], y: [0.75, 0.9], z: [0.75, 0.9] },
        clips: ['spin', 'spin-reverse'],
        nodes: ['tank-road-wheel', 'tank-road-wheel-spin'],
        pivotMinY: -0.415,
    },
    'tank-sprocket.glb': {
        role: 'sprocket',
        size: { x: [0.15, 0.5], y: [0.5, 0.9], z: [0.5, 0.9] },
        clips: ['spin', 'spin-reverse'],
        nodes: ['tank-sprocket', 'tank-sprocket-spin'],
    },
    'tank-idler.glb': {
        role: 'idler',
        size: { x: [0.1, 0.4], y: [0.45, 0.75], z: [0.45, 0.75] },
        clips: ['spin', 'spin-reverse'],
        nodes: ['tank-idler', 'tank-idler-spin'],
    },
    'tank-track.glb': {
        role: 'track',
        size: { x: [0.4, 0.6], y: [0.9, 1.2], z: [5.0, 6.2] },
        clips: [],
        nodes: ['tank-track'],
    },
    'tank-hull.glb': {
        role: 'hull',
        size: { x: [2.8, 3.3], y: [1.3, 1.9], z: [5.8, 6.4] },
        clips: [],
        nodes: ['tank-hull'],
    },
};

/** Build the flat metrics row for a report table. */
function metricsRow(inspection: Inspection, findings: string[]): Record<string, unknown> {
    return {
        file: inspection.file,
        role: EXPECTATIONS[basename(inspection.file)]?.role ?? null,
        bytes: inspection.bytes,
        bytesLabel: formatBytes(inspection.bytes),
        triangles: inspection.triangleCount,
        vertices: inspection.vertexCount,
        nodes: inspection.nodeCount,
        meshes: inspection.meshCount,
        materials: inspection.materialCount,
        textures: inspection.textureCount,
        textureBytes: inspection.textureBytes,
        vramBytes: inspection.vramBytes,
        vramLabel: formatBytes(inspection.vramBytes),
        animations: inspection.animations.map((animation) => ({
            name: animation.name,
            duration: animation.duration,
            channels: animation.channels,
            paths: animation.targetPaths,
        })),
        bounds: inspection.bounds,
        boundsWithAnimation: inspection.boundsWithAnimation,
        ok: inspection.ok,
        problems: findings,
    };
}

/** Apply the semantic expectations for one file and return human-readable findings. */
function applyExpectations(inspection: Inspection): string[] {
    const expectation = EXPECTATIONS[basename(inspection.file)];
    if (!expectation) return [];
    const findings: string[] = [];
    const bounds = inspection.bounds;
    if (!bounds) {
        findings.push('no bounds');
        return findings;
    }
    const size = [bounds.max[0] - bounds.min[0], bounds.max[1] - bounds.min[1], bounds.max[2] - bounds.min[2]];
    for (const [axis, index] of [
        ['x', 0],
        ['y', 1],
        ['z', 2],
    ] as const) {
        const range = expectation.size[axis];
        if (!range) continue;
        if (size[index] < range[0] || size[index] > range[1]) {
            findings.push(`${axis} size ${size[index].toFixed(3)} m outside [${range[0]}, ${range[1]}]`);
        }
    }
    // Ground contact: a body shell floats above the ground (the assembled vehicle rests on
    // its tyres), so only "is the shell floor where a chassis floor belongs" is asserted here.
    // The assembled vehicle's ground contact is asserted on the descriptor stage.
    if (expectation.role === 'body' && (bounds.min[1] < 0.05 || bounds.min[1] > 0.3)) {
        findings.push(`body shell floor y=${bounds.min[1].toFixed(4)} outside [0.05, 0.30]`);
    }
    if (expectation.pivotMinY !== undefined && Math.abs(bounds.min[1] - expectation.pivotMinY) > 0.002) {
        findings.push(
            `pivot not at axle centre: min.y=${bounds.min[1].toFixed(4)} (expected ${expectation.pivotMinY})`,
        );
    }
    const clipNames = inspection.animations.map((animation) => animation.name);
    for (const clip of expectation.clips) {
        if (!clipNames.includes(clip)) findings.push(`missing clip ${clip}`);
    }
    for (const clip of clipNames) {
        if (!expectation.clips.includes(clip)) findings.push(`unexpected clip ${clip}`);
    }
    for (const node of expectation.nodes) {
        if (!inspection.nodeNames.includes(node)) findings.push(`missing node ${node}`);
    }
    return findings;
}

/** Entry point. */
async function main(): Promise<void> {
    const root = defaultOutputRoot();
    const files = (await listFiles(join(root, 'out'), (path) => extname(path) === '.glb')).sort();
    if (files.length === 0) throw new Error('no GLB files found under Temp/t43/out — run the build stages first');

    const inspections: Inspection[] = [];
    const metrics: Record<string, unknown>[] = [];
    const summary: string[] = [];

    for (const file of files) {
        const bytes = await readBytes(file);
        const inspection = inspectDocument(parseGlb(bytes), relativeToRepo(file), bytes.byteLength);
        // Hash the exact bytes that were parsed so the verification stage can prove the shipped file is
        // still the inspected one (T36 checked this against its descriptor; the core schema has no hash).
        inspection.sha256 = sha256Bytes(bytes);
        const findings = applyExpectations(inspection);
        // Expectation failures are promoted to error-severity checks so the gate covers them.
        for (const finding of findings) {
            inspection.checks.push({ id: 'expectation', severity: 'error', message: finding });
        }
        inspection.ok = !inspection.checks.some((check) => check.severity === 'error');
        inspections.push(inspection);
        metrics.push(metricsRow(inspection, findings));
        summary.push(
            `${inspection.ok ? 'OK  ' : 'FAIL'} ${relativeToRepo(file)} — ${inspection.triangleCount} tris, ` +
                `${formatBytes(inspection.bytes)}, ${inspection.animations.length} clip(s), VRAM ${formatBytes(inspection.vramBytes)}`,
        );
    }

    await writeJson(join(root, 'report', 'validation.json'), {
        generatedBy: 'packages/typecrate/cinematic/tools/vehicle-authoring/scripts/03-inspect.ts',
        files: inspections,
    });
    await writeJson(join(root, 'report', 'metrics.json'), {
        generatedBy: 'packages/typecrate/cinematic/tools/vehicle-authoring/scripts/03-inspect.ts',
        assets: metrics,
    });

    console.log(summary.join('\n'));
    for (const inspection of inspections) {
        const errors = inspection.checks.filter((check) => check.severity === 'error');
        const warnings = inspection.checks.filter((check) => check.severity === 'warn');
        if (errors.length > 0) {
            console.error(`\n${inspection.file} errors:`);
            for (const check of errors) console.error(`  [${check.id}] ${check.message}`);
        }
        if (warnings.length > 0) {
            console.log(`\n${inspection.file} warnings:`);
            for (const check of warnings) console.log(`  [${check.id}] ${check.message}`);
        }
    }

    if (inspections.some((inspection) => !inspection.ok)) {
        throw new Error('GLB validation failed — see report/validation.json');
    }
}

await main();
