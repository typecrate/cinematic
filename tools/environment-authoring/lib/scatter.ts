/**
 * Deterministic scatter placement for instanced environment content.
 *
 * The runtime batches one GLB per scatter tier and applies the transforms this
 * module emits, so placement must be reproducible from the recipe alone: same
 * recipe + same heightmap ⇒ same transforms, byte for byte. Rejection sampling
 * (slope, height band, spacing) is used rather than a grid so the layout does not
 * read as a lattice.
 *
 * Failure behaviour: if the filters cannot accept `count` points after a bounded
 * number of attempts the stage throws. Silently emitting fewer instances would
 * make the triangle report and the visual evidence disagree with the recipe.
 */

import { assert, seededRandom } from './util';
import type { ScatterRule, TerrainSampler, Vec3 } from './scene';

export type ScatterInstance = {
    /** Scene-frame position (metres) with the terrain height already applied. */
    position: Vec3;
    rotationYDeg: number;
    scale: number;
    /** Terrain height at the accepted point (metres) — kept for validation. */
    groundY: number;
    slopeDeg: number;
};

export function generateScatter(rule: ScatterRule, sampler: TerrainSampler): ScatterInstance[] {
    const random = seededRandom(rule.seed);
    const accepted: ScatterInstance[] = [];
    const maxAttempts = rule.count * 400;
    let attempts = 0;
    while (accepted.length < rule.count && attempts < maxAttempts) {
        attempts += 1;
        const x = rule.area.minX + random() * (rule.area.maxX - rule.area.minX);
        const z = rule.area.minZ + random() * (rule.area.maxZ - rule.area.minZ);
        const groundY = sampler.heightAt(x, z);
        if (groundY < rule.minHeight || groundY > rule.maxHeight) continue;
        const slopeDeg = sampler.slopeDegAt(x, z);
        if (slopeDeg > rule.maxSlopeDeg) continue;
        // Keep the eye-level camera clear so an edge-on canopy card cannot fill the
        // evidence still (see ScatterRule.clear).
        if (rule.clear !== undefined && Math.hypot(x - rule.clear.x, z - rule.clear.z) < rule.clear.radiusMeters) continue;
        const tooClose = accepted.some((instance) => Math.hypot(instance.position[0] - x, instance.position[2] - z) < rule.minSpacingMeters);
        if (tooClose) continue;
        const scale = rule.scale.min + random() * (rule.scale.max - rule.scale.min);
        // Yaw is uniformly random; 0.1 deg quantisation keeps the descriptor stable
        // across floating-point runs without a visible pattern.
        const rotationYDeg = Math.round(random() * 3600) / 10;
        accepted.push({
            position: [Number(x.toFixed(3)), Number(groundY.toFixed(3)), Number(z.toFixed(3))],
            rotationYDeg,
            scale: Number(scale.toFixed(3)),
            groundY: Number(groundY.toFixed(3)),
            slopeDeg: Number(slopeDeg.toFixed(2))
        });
    }
    assert(
        accepted.length === rule.count,
        `scatter produced ${accepted.length}/${rule.count} instances after ${attempts} attempts — relax area/slope/spacing in the recipe`
    );
    return accepted;
}

/**
 * Resolve one explicit placement against the terrain. `absoluteY` wins (water
 * props); otherwise the terrain height plus the authored offset is used.
 */
export function resolvePlacement(
    placement: { x: number; z: number; yOffset: number; absoluteY?: number; rotationYDeg: number; scale: number },
    sampler: TerrainSampler
): { position: Vec3; rotationYDeg: number; scale: number } {
    const groundY = placement.absoluteY ?? sampler.heightAt(placement.x, placement.z) + placement.yOffset;
    return {
        position: [Number(placement.x.toFixed(3)), Number(groundY.toFixed(3)), Number(placement.z.toFixed(3))],
        rotationYDeg: placement.rotationYDeg,
        scale: placement.scale
    };
}
