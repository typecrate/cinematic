// Minimal linear-algebra helpers for glTF authoring and validation.
//
// Why hand-rolled: the repo has no three.js / gl-matrix dependency (verified:
// `node_modules/three` and `node_modules/gl-matrix` are absent), and these files run
// under `yarn vite-node`, which cannot pull new deps in this task's ownership scope.
// The subset below is exactly what glTF node TRS math and animation envelopes need.
//
// Conventions (glTF): column-major 4x4 matrices (m[col*4+row]), right-handed,
// +Y up, +Z forward for our assets, quaternions stored as [x, y, z, w].

/** A 3-component vector. */
export type Vector3 = [number, number, number];

/** A quaternion in glTF order: [x, y, z, w]. */
export type Quaternion = [number, number, number, number];

/** Column-major 4x4 matrix, length 16. */
export type Matrix4 = number[];

/** Identity matrix. */
export function matrixIdentity(): Matrix4 {
    return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

/** Multiply two column-major matrices: result = a * b. */
export function matrixMultiply(a: Matrix4, b: Matrix4): Matrix4 {
    const out = new Array<number>(16).fill(0);
    for (let col = 0; col < 4; col++) {
        for (let row = 0; row < 4; row++) {
            let sum = 0;
            for (let k = 0; k < 4; k++) {
                sum += a[k * 4 + row] * b[col * 4 + k];
            }
            out[col * 4 + row] = sum;
        }
    }
    return out;
}

/** Build a TRS matrix equivalent to glTF node semantics (T * R * S). */
export function matrixFromTrs(translation: Vector3, rotation: Quaternion, scale: Vector3): Matrix4 {
    const [x, y, z, w] = rotation;
    // Standard unit-quaternion rotation matrix entries.
    const xx = x * x;
    const yy = y * y;
    const zz = z * z;
    const xy = x * y;
    const xz = x * z;
    const yz = y * z;
    const wx = w * x;
    const wy = w * y;
    const wz = w * z;

    const r00 = 1 - 2 * (yy + zz);
    const r01 = 2 * (xy - wz);
    const r02 = 2 * (xz + wy);
    const r10 = 2 * (xy + wz);
    const r11 = 1 - 2 * (xx + zz);
    const r12 = 2 * (yz - wx);
    const r20 = 2 * (xz - wy);
    const r21 = 2 * (yz + wx);
    const r22 = 1 - 2 * (xx + yy);

    const [sx, sy, sz] = scale;
    const [tx, ty, tz] = translation;

    // Column-major layout: elements of column `col` are contiguous.
    return [
        r00 * sx, r10 * sx, r20 * sx, 0,
        r01 * sy, r11 * sy, r21 * sy, 0,
        r02 * sz, r12 * sz, r22 * sz, 0,
        tx, ty, tz, 1,
    ];
}

/** Transform a point by a column-major matrix (w = 1, no perspective divide). */
export function matrixTransformPoint(m: Matrix4, point: Vector3): Vector3 {
    const [x, y, z] = point;
    return [
        m[0] * x + m[4] * y + m[8] * z + m[12],
        m[1] * x + m[5] * y + m[9] * z + m[13],
        m[2] * x + m[6] * y + m[10] * z + m[14],
    ];
}

/** Extract the translation column of a matrix. */
export function matrixTranslation(m: Matrix4): Vector3 {
    return [m[12], m[13], m[14]];
}

/** Decompose a TRS/matrix node `transform` object into a matrix. */
export function matrixFromNodeTransform(transform: {
    matrix?: number[];
    translation?: number[];
    rotation?: number[];
    scale?: number[];
}): Matrix4 {
    if (transform.matrix && transform.matrix.length === 16) {
        return [...transform.matrix];
    }
    return matrixFromTrs(
        (transform.translation as Vector3 | undefined) ?? [0, 0, 0],
        (transform.rotation as Quaternion | undefined) ?? [0, 0, 0, 1],
        (transform.scale as Vector3 | undefined) ?? [1, 1, 1],
    );
}

/** Axis-aligned bounding box accumulated in doubles. */
export type Box3 = { min: Vector3; max: Vector3 };

/** Create an empty (invalid) box that grows with `boxExpand`. */
export function boxEmpty(): Box3 {
    return { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] };
}

/** Grow `box` in place to include `point`. */
export function boxExpand(box: Box3, point: Vector3): void {
    // Guard against NaN from malformed accessors so the failure is visible in bounds
    // output instead of silently poisoning every subsequent comparison.
    if (!Number.isFinite(point[0]) || !Number.isFinite(point[1]) || !Number.isFinite(point[2])) {
        throw new Error(`boxExpand: non-finite point ${JSON.stringify(point)}`);
    }
    for (let axis = 0; axis < 3; axis++) {
        if (point[axis] < box.min[axis]) box.min[axis] = point[axis];
        if (point[axis] > box.max[axis]) box.max[axis] = point[axis];
    }
}

/** Test whether a box received at least one point. */
export function boxIsValid(box: Box3): boolean {
    return Number.isFinite(box.min[0]) && box.max[0] >= box.min[0];
}

/** Box size per axis. */
export function boxSize(box: Box3): Vector3 {
    return [box.max[0] - box.min[0], box.max[1] - box.min[1], box.max[2] - box.min[2]];
}

/** Box centre. */
export function boxCenter(box: Box3): Vector3 {
    return [
        (box.max[0] + box.min[0]) / 2,
        (box.max[1] + box.min[1]) / 2,
        (box.max[2] + box.min[2]) / 2,
    ];
}

/** Merge `source` into `target` (in place). */
export function boxMerge(target: Box3, source: Box3): void {
    if (!boxIsValid(source)) return;
    boxExpand(target, source.min);
    boxExpand(target, source.max);
}

/** Round a float to a fixed number of decimals for stable JSON output. */
export function round(value: number, decimals = 5): number {
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
}

/** Round every component of a vector. */
export function roundVector(value: Vector3, decimals = 5): Vector3 {
    return [round(value[0], decimals), round(value[1], decimals), round(value[2], decimals)];
}
