// Private math for deterministic mesh generation and camera placement.
//
// Deliberate choice: no glam dependency. Bevy 0.20 pins its own glam version;
// adding glam to core either duplicates that version or couples the portable
// crate to the renderer adapter. Matrices are row-major 4x4 affines and every
// operation used by the generator is covered by unit tests.
//
// Rotation order: Ry(yaw) * Rx(pitch) * Rz(roll), angles in degrees. This matches
// the documented model format (`rotation_deg: [x, y, z]` with x=pitch, y=yaw,
// z=roll, applied roll-first then pitch then yaw).
pub(crate) type Mat4 = [[f32; 4]; 4];

pub(crate) fn identity() -> Mat4 {
    [
        [1.0, 0.0, 0.0, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ]
}

/// Row-major matrix multiply: `multiply(a, b)` applies `b` first, then `a`.
pub(crate) fn multiply(a: Mat4, b: Mat4) -> Mat4 {
    let mut out = [[0.0_f32; 4]; 4];
    for row in 0..4 {
        for col in 0..4 {
            let mut value = 0.0;
            for k in 0..4 {
                value += a[row][k] * b[k][col];
            }
            out[row][col] = value;
        }
    }
    out
}

fn rotation_x_deg(deg: f32) -> Mat4 {
    let (s, c) = deg.to_radians().sin_cos();
    [
        [1.0, 0.0, 0.0, 0.0],
        [0.0, c, -s, 0.0],
        [0.0, s, c, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ]
}

fn rotation_y_deg(deg: f32) -> Mat4 {
    let (s, c) = deg.to_radians().sin_cos();
    [
        [c, 0.0, s, 0.0],
        [0.0, 1.0, 0.0, 0.0],
        [-s, 0.0, c, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ]
}

fn rotation_z_deg(deg: f32) -> Mat4 {
    let (s, c) = deg.to_radians().sin_cos();
    [
        [c, -s, 0.0, 0.0],
        [s, c, 0.0, 0.0],
        [0.0, 0.0, 1.0, 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ]
}

/// Build T * Ry * Rx * Rz * S. Scale is positive-only (validated before this is
/// called); a negative component would invert orientation and make CCW winding
/// render as back faces.
pub(crate) fn from_trs(translation: [f32; 3], rotation_deg: [f32; 3], scale: [f32; 3]) -> Mat4 {
    let scale_m = [
        [scale[0], 0.0, 0.0, 0.0],
        [0.0, scale[1], 0.0, 0.0],
        [0.0, 0.0, scale[2], 0.0],
        [0.0, 0.0, 0.0, 1.0],
    ];
    let rotation = multiply(
        rotation_y_deg(rotation_deg[1]),
        multiply(
            rotation_x_deg(rotation_deg[0]),
            rotation_z_deg(rotation_deg[2]),
        ),
    );
    let mut m = multiply(rotation, scale_m);
    m[0][3] = translation[0];
    m[1][3] = translation[1];
    m[2][3] = translation[2];
    m
}

/// Transform a position (w = 1). Affines produced here keep the last row exact.
pub(crate) fn transform_point(m: Mat4, p: [f32; 3]) -> [f32; 3] {
    [
        m[0][0] * p[0] + m[0][1] * p[1] + m[0][2] * p[2] + m[0][3],
        m[1][0] * p[0] + m[1][1] * p[1] + m[1][2] * p[2] + m[1][3],
        m[2][0] * p[0] + m[2][1] * p[1] + m[2][2] * p[2] + m[2][3],
    ]
}

/// Inverse-transpose of the upper-left 3x3. This is what keeps normals
/// perpendicular to surfaces under non-uniform scale; for rotation*positive-scale
/// it reduces to R*S^-1. Returns None for a singular or mirrored transform.
pub(crate) fn normal_matrix(m: Mat4) -> Option<[[f32; 3]; 3]> {
    let a = m[0][0];
    let b = m[0][1];
    let c = m[0][2];
    let d = m[1][0];
    let e = m[1][1];
    let f = m[1][2];
    let g = m[2][0];
    let h = m[2][1];
    let i = m[2][2];

    let det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g);
    // A mirrored transform has det < 0 and would turn authored CCW triangles into
    // clockwise ones. Singular transforms are equally unusable.
    if !det.is_finite() || det <= 1.0e-12 {
        return None;
    }
    let inv_det = 1.0 / det;

    // The cofactor matrix divided by det IS the inverse-transpose:
    //   inverse = adjugate/det = cofactor^T/det  =>  inverse^T = cofactor/det.
    // Writing the cofactor matrix directly therefore gives the normal matrix and
    // avoids a second transpose/allocation. Do NOT transpose it again.
    let cofactor = [
        [
            (e * i - f * h) * inv_det,
            (f * g - d * i) * inv_det,
            (d * h - e * g) * inv_det,
        ],
        [
            (c * h - b * i) * inv_det,
            (a * i - c * g) * inv_det,
            (b * g - a * h) * inv_det,
        ],
        [
            (b * f - c * e) * inv_det,
            (c * d - a * f) * inv_det,
            (a * e - b * d) * inv_det,
        ],
    ];
    Some(cofactor)
}

pub(crate) fn transform_normal(n: [[f32; 3]; 3], v: [f32; 3]) -> [f32; 3] {
    normalize([
        n[0][0] * v[0] + n[0][1] * v[1] + n[0][2] * v[2],
        n[1][0] * v[0] + n[1][1] * v[1] + n[1][2] * v[2],
        n[2][0] * v[0] + n[2][1] * v[1] + n[2][2] * v[2],
    ])
}

pub(crate) fn subtract(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}

pub(crate) fn cross(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}

pub(crate) fn dot(a: [f32; 3], b: [f32; 3]) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}

pub(crate) fn length(v: [f32; 3]) -> f32 {
    dot(v, v).sqrt()
}

/// Returns the zero vector for near-zero length; callers only feed non-zero
/// quad/triangle edges, and mesh validation rejects zero normals.
pub(crate) fn normalize(v: [f32; 3]) -> [f32; 3] {
    let len = length(v);
    if !len.is_finite() || len <= 1.0e-20 {
        [0.0, 0.0, 0.0]
    } else {
        [v[0] / len, v[1] / len, v[2] / len]
    }
}

pub(crate) fn add(a: [f32; 3], b: [f32; 3]) -> [f32; 3] {
    [a[0] + b[0], a[1] + b[1], a[2] + b[2]]
}

/// Rotate a point/vector about +Y. Used for runtime heading (pivot = bounds center)
/// and for follow/POV camera placement; exposed publicly as `engine::rotate_y_deg`.
pub(crate) fn rotate_y_deg(deg: f32, p: [f32; 3]) -> [f32; 3] {
    let (s, c) = deg.to_radians().sin_cos();
    [c * p[0] + s * p[2], p[1], -s * p[0] + c * p[2]]
}

/// Normalize an angle in degrees to [-180, 180). Deterministic and used by both
/// orbit yaw and movement heading so snapshots never grow unbounded.
pub(crate) fn wrap_degrees(deg: f32) -> f32 {
    if !deg.is_finite() {
        return 0.0;
    }
    let wrapped = (deg + 180.0) % 360.0;
    let wrapped = if wrapped < 0.0 {
        wrapped + 360.0
    } else {
        wrapped
    };
    wrapped - 180.0
}

pub(crate) fn clamp_finite(value: f32, min: f32, max: f32, fallback: f32) -> f32 {
    if value.is_finite() {
        value.clamp(min, max)
    } else {
        fallback
    }
}
