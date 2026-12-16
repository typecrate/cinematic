/**
 * Minimal column-major 4x4 / quaternion math for the animal GLB inspector.
 *
 * Kept dependency-free and allocation-light on purpose: it evaluates exported
 * glTF bytes (not Blender scenes) and is shared by the animation-envelope and
 * ground-contact checks. All matrices are glTF column-major `Float64Array(16)`.
 */

export type Vec3 = [number, number, number];
export type Quat = [number, number, number, number];

export function vec3(x = 0, y = 0, z = 0): Vec3 {
    return [x, y, z];
}

export function quatIdentity(): Quat {
    return [0, 0, 0, 1];
}

export function mat4Identity(): Float64Array {
    const out = new Float64Array(16);
    out[0] = 1;
    out[5] = 1;
    out[10] = 1;
    out[15] = 1;
    return out;
}

/** Compose TRS (quaternion x,y,z,w) into a column-major matrix. */
export function composeTrs(translation: Vec3, rotation: Quat, scale: Vec3): Float64Array {
    const [x, y, z, w] = rotation;
    const x2 = x + x;
    const y2 = y + y;
    const z2 = z + z;
    const xx = x * x2;
    const xy = x * y2;
    const xz = x * z2;
    const yy = y * y2;
    const yz = y * z2;
    const zz = z * z2;
    const wx = w * x2;
    const wy = w * y2;
    const wz = w * z2;
    const out = new Float64Array(16);
    out[0] = (1 - (yy + zz)) * scale[0];
    out[1] = (xy + wz) * scale[0];
    out[2] = (xz - wy) * scale[0];
    out[3] = 0;
    out[4] = (xy - wz) * scale[1];
    out[5] = (1 - (xx + zz)) * scale[1];
    out[6] = (yz + wx) * scale[1];
    out[7] = 0;
    out[8] = (xz + wy) * scale[2];
    out[9] = (yz - wx) * scale[2];
    out[10] = (1 - (xx + yy)) * scale[2];
    out[11] = 0;
    out[12] = translation[0];
    out[13] = translation[1];
    out[14] = translation[2];
    out[15] = 1;
    return out;
}

export function multiplyMat4(a: Float64Array, b: Float64Array): Float64Array {
    const out = new Float64Array(16);
    for (let column = 0; column < 4; column += 1) {
        for (let row = 0; row < 4; row += 1) {
            let sum = 0;
            for (let k = 0; k < 4; k += 1) sum += a[k * 4 + row] * b[column * 4 + k];
            out[column * 4 + row] = sum;
        }
    }
    return out;
}

/** Transform a point by a matrix (w = 1, no perspective divide for affine data). */
export function transformPoint(matrix: Float64Array, point: Vec3): Vec3 {
    const [x, y, z] = point;
    return [
        matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12],
        matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13],
        matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14]
    ];
}

/**
 * Full affine inverse. Inverse bind matrices and node matrices are affine, but
 * an exporter may legally bake a non-uniform scale into them, so the adjugate
 * form is used rather than assuming rigid transforms.
 */
export function invertMat4(m: Float64Array): Float64Array {
    const out = new Float64Array(16);
    const a00 = m[0], a01 = m[1], a02 = m[2], a03 = m[3];
    const a10 = m[4], a11 = m[5], a12 = m[6], a13 = m[7];
    const a20 = m[8], a21 = m[9], a22 = m[10], a23 = m[11];
    const a30 = m[12], a31 = m[13], a32 = m[14], a33 = m[15];
    const b00 = a00 * a11 - a01 * a10;
    const b01 = a00 * a12 - a02 * a10;
    const b02 = a00 * a13 - a03 * a10;
    const b03 = a01 * a12 - a02 * a11;
    const b04 = a01 * a13 - a03 * a11;
    const b05 = a02 * a13 - a03 * a12;
    const b06 = a20 * a31 - a21 * a30;
    const b07 = a20 * a32 - a22 * a30;
    const b08 = a20 * a33 - a23 * a30;
    const b09 = a21 * a32 - a22 * a31;
    const b10 = a21 * a33 - a23 * a31;
    const b11 = a22 * a33 - a23 * a32;
    let det = b00 * b11 - b01 * b10 + b02 * b09 + b03 * b08 - b04 * b07 + b05 * b06;
    if (det === 0) throw new Error('singular matrix');
    det = 1 / det;
    out[0] = (a11 * b11 - a12 * b10 + a13 * b09) * det;
    out[1] = (a02 * b10 - a01 * b11 - a03 * b09) * det;
    out[2] = (a31 * b05 - a32 * b04 + a33 * b03) * det;
    out[3] = (a22 * b04 - a21 * b05 - a23 * b03) * det;
    out[4] = (a12 * b08 - a10 * b11 - a13 * b07) * det;
    out[5] = (a00 * b11 - a02 * b08 + a03 * b07) * det;
    out[6] = (a32 * b02 - a30 * b05 - a33 * b01) * det;
    out[7] = (a20 * b05 - a22 * b02 + a23 * b01) * det;
    out[8] = (a10 * b10 - a11 * b08 + a13 * b06) * det;
    out[9] = (a01 * b08 - a00 * b10 - a03 * b06) * det;
    out[10] = (a30 * b04 - a31 * b02 + a33 * b00) * det;
    out[11] = (a21 * b02 - a20 * b04 - a23 * b00) * det;
    out[12] = (a11 * b07 - a10 * b09 - a12 * b06) * det;
    out[13] = (a00 * b09 - a01 * b07 + a02 * b06) * det;
    out[14] = (a31 * b01 - a30 * b03 - a32 * b00) * det;
    out[15] = (a20 * b03 - a21 * b01 + a22 * b00) * det;
    return out;
}

/**
 * Quaternion angle in degrees with q == -q folded. Used for loop-seam evidence:
 * a naive angle difference reports 359 deg for an identical rotation.
 */
export function quatAngleDeg(a: Quat, b: Quat): number {
    let dot = a[0] * b[0] + a[1] * b[1] + a[2] * b[2] + a[3] * b[3];
    dot = Math.max(-1, Math.min(1, Math.abs(dot)));
    return (2 * Math.acos(dot) * 180) / Math.PI;
}

export function quatNormalize(q: Quat): Quat {
    const length = Math.hypot(q[0], q[1], q[2], q[3]);
    if (length === 0) return quatIdentity();
    return [q[0] / length, q[1] / length, q[2] / length, q[3] / length];
}

/** Spherical linear interpolation; used to sample exported rotation tracks. */
export function quatSlerp(a: Quat, b: Quat, t: number): Quat {
    let [ax, ay, az, aw] = a;
    let [bx, by, bz, bw] = b;
    let dot = ax * bx + ay * by + az * bz + aw * bw;
    if (dot < 0) {
        bx = -bx;
        by = -by;
        bz = -bz;
        bw = -bw;
        dot = -dot;
    }
    if (dot > 0.9995) {
        return quatNormalize([ax + (bx - ax) * t, ay + (by - ay) * t, az + (bz - az) * t, aw + (bw - aw) * t]);
    }
    const theta = Math.acos(Math.min(1, dot));
    const sinTheta = Math.sin(theta);
    const weightA = Math.sin((1 - t) * theta) / sinTheta;
    const weightB = Math.sin(t * theta) / sinTheta;
    return [ax * weightA + bx * weightB, ay * weightA + by * weightB, az * weightA + bz * weightB, aw * weightA + bw * weightB];
}

export function lerpNumber(a: number, b: number, t: number): number {
    return a + (b - a) * t;
}

export function lerpVec3(a: Vec3, b: Vec3, t: number): Vec3 {
    return [lerpNumber(a[0], b[0], t), lerpNumber(a[1], b[1], t), lerpNumber(a[2], b[2], t)];
}

/** Keyframe interval search for a monotonically increasing time track. */
export function findInterval(times: Float64Array, value: number): { index: number; fraction: number } {
    const count = times.length;
    if (count === 0) return { index: 0, fraction: 0 };
    if (value <= times[0]) return { index: 0, fraction: 0 };
    if (value >= times[count - 1]) return { index: count - 1, fraction: 0 };
    let low = 0;
    let high = count - 1;
    while (high - low > 1) {
        const middle = (low + high) >> 1;
        if (times[middle] <= value) low = middle;
        else high = middle;
    }
    const span = times[high] - times[low];
    return { index: low, fraction: span === 0 ? 0 : (value - times[low]) / span };
}

/**
 * glTF cubic-spline Hermite evaluation for one segment/component. glTF stores
 * [inTangent, value, outTangent] per key; the segment uses the previous key's
 * out-tangent and the next key's in-tangent (the previous in-tangent is unused).
 */
export function cubicSpline(value0: number, outTangent0: number, value1: number, inTangent1: number, t: number, delta: number): number {
    const t2 = t * t;
    const t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    return h00 * value0 + h10 * delta * outTangent0 + h01 * value1 + h11 * delta * inTangent1;
}
