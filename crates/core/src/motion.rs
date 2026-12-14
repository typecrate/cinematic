// Pure, renderer-neutral sampling for declarative heightfield wave motion.
//
// WHY THIS MODULE EXISTS: model JSON carries wave *descriptors* (amplitude,
// wavelength, speed, phase, direction), never code. Both the Bevy adapter and
// unit tests call these same functions, so the rendered surface and the tested
// math cannot drift apart. Sampling is a closed-form sine sum: deterministic for
// a given input/time, with no RNG, clock, allocation, or renderer dependency.
//
// COORDINATES (also documented in models/README.md): x/z are the *baked* authored
// model coordinates stored in GeneratedPart::mesh.positions, i.e. after authored
// ancestor transforms but before the model root's runtime pose. The descriptor's
// direction is normalized on the XZ plane at load time. Displacement is along
// +Y, matching the heightfield's authored up axis; validation rejects motion on
// a rotated heightfield so this assumption is exact, not approximate.
use std::f64::consts::TAU;

use crate::mesh::WaveTerm;
use crate::schema::Motion;

/// Sum of wave heights at (x, z) and time `time` seconds. Kept public because it
/// is the smallest readable statement of the authored formula in tests.
pub fn wave_displacement(terms: &[WaveTerm], x: f32, z: f32, time: f64) -> f32 {
    wave_height_and_gradient(terms, x, z, time).0
}

/// Height plus analytic partial derivatives dh/dx and dh/dz at one sample.
///
/// For each term:
///   displacement(x,z,t) = A * sin(k * (dirx*x + dirz*z) - k*speed*t + phase)
///   dh/dx               = A * k * dirx * cos(...)
///   dh/dz               = A * k * dirz * cos(...)
/// where k = 2*pi / wavelength and (dirx, dirz) is unit length. f64 is used for
/// the phase/trig even though authored/vertex data is f32: this keeps the wave
/// stable after long elapsed times and avoids accumulating phase error.
///
/// Invalid terms can only come from external construction of the public
/// WaveTerm struct (validated JSON never produces one); they are skipped rather
/// than emitting NaN into a Mesh attribute. That includes zero/NaN directions
/// (a normalizer would divide by zero) and sub-normal scalars/time phases that
/// would overflow the sine argument.
pub fn wave_height_and_gradient(terms: &[WaveTerm], x: f32, z: f32, time: f64) -> (f32, f32, f32) {
    // Non-finite sample coordinates have no meaningful height; return a finite
    // static sample instead of poisoning every downstream vertex.
    if !x.is_finite() || !z.is_finite() || !time.is_finite() {
        return (0.0, 0.0, 0.0);
    }
    let mut height = 0.0_f64;
    let mut dh_dx = 0.0_f64;
    let mut dh_dz = 0.0_f64;
    for term in terms {
        if !term.wavelength.is_finite() || term.wavelength <= 0.0 || !term.wavelength.is_normal() {
            continue;
        }
        // Amplitude 0 is a valid intentional static term; skipping it is
        // equivalent to evaluating it and avoids pointless trig.
        if !term.speed.is_finite()
            || term.speed <= 0.0
            || !term.amplitude.is_finite()
            || !term.phase.is_finite()
            || term.amplitude == 0.0
        {
            continue;
        }
        let dir_x = term.direction[0] as f64;
        let dir_z = term.direction[1] as f64;
        let direction_length = (dir_x * dir_x + dir_z * dir_z).sqrt();
        // Raw WaveTerm values may bypass schema normalization; a zero/NaN or
        // vanishing direction must be skipped, never divided by.
        if !direction_length.is_finite() || direction_length < 1.0e-6 {
            continue;
        }
        let k = TAU / (term.wavelength as f64);
        let spatial = k * (dir_x * x as f64 + dir_z * z as f64);
        let temporal = k * (term.speed as f64) * time;
        if !spatial.is_finite() || !temporal.is_finite() {
            continue;
        }
        let angle = spatial - temporal + term.phase as f64;
        if !angle.is_finite() {
            continue;
        }
        let (sin, cos) = angle.sin_cos();
        height += (term.amplitude as f64) * sin;
        dh_dx += (term.amplitude as f64) * k * dir_x * cos;
        dh_dz += (term.amplitude as f64) * k * dir_z * cos;
    }
    // Sums of finite terms are finite, but keep the public output contract safe if
    // an extreme raw term still overflows f32 during the final cast.
    let height = height as f32;
    let dh_dx = dh_dx as f32;
    let dh_dz = dh_dz as f32;
    if height.is_finite() && dh_dx.is_finite() && dh_dz.is_finite() {
        (height, dh_dx, dh_dz)
    } else {
        (0.0, 0.0, 0.0)
    }
}

/// Unit surface normal for y = h(x,z): (-dh/dx, 1, -dh/dz), normalized.
/// The water heightfield's base plane is authored flat, so this is the complete
/// normal for wave-only geometry. Use `wave_normal_with_base` when the mesh has a
/// non-flat authored static heightfield.
pub fn wave_normal(terms: &[WaveTerm], x: f32, z: f32, time: f64) -> [f32; 3] {
    wave_normal_with_base(terms, [0.0, 1.0, 0.0], x, z, time)
}

/// Unit normal for an animated surface whose static base is non-flat:
/// y(x,z) = base_height(x,z) + sum(wave_terms). The authored static normal encodes
/// the base gradient (`n ∝ (-dh/dx, 1, -dh/dz)`), so gradients add:
/// gx = -n.x/n.y + dw/dx and gz = -n.z/n.y + dw/dz, final normal [-gx,1,-gz]/len.
///
/// Heightfields carrying motion are validated XZ-aligned, so a local vertex normal
/// is an exact static slope sample; callers cache the generated base normals next
/// to base positions and never recompute a mesh/AABB. A near-horizontal `n.y`
/// (degenerate authored normal) falls back to the wave-only slope instead of
/// dividing by ~0. Invalid/non-finite raw terms are skipped by the sampler.
pub fn wave_normal_with_base(
    terms: &[WaveTerm],
    base_normal: [f32; 3],
    x: f32,
    z: f32,
    time: f64,
) -> [f32; 3] {
    let (_, wave_dh_dx, wave_dh_dz) = wave_height_and_gradient(terms, x, z, time);
    let (base_dh_dx, base_dh_dz) = if base_normal[0].is_finite()
        && base_normal[1].is_finite()
        && base_normal[2].is_finite()
        && base_normal[1].abs() > 1.0e-6
    {
        (
            -base_normal[0] / base_normal[1],
            -base_normal[2] / base_normal[1],
        )
    } else {
        // No usable authored slope: treat the static surface as flat at this
        // vertex rather than propagating inf/NaN into the shader.
        (0.0, 0.0)
    };
    let normal = [-base_dh_dx - wave_dh_dx, 1.0, -base_dh_dz - wave_dh_dz];
    let length = (normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]).sqrt();
    if !length.is_finite() || length <= 1.0e-20 {
        [0.0, 1.0, 0.0]
    } else {
        [normal[0] / length, normal[1] / length, normal[2] / length]
    }
}

/// Convert authored descriptors to validated normalized renderer terms kept on
/// GeneratedPart. Direction normalization happens exactly once (here), so the
/// renderer never re-normalizes per frame and the authored direction magnitude has
/// no hidden effect on amplitude. Invalid raw descriptors (zero/NaN direction,
/// non-finite or sub-f32 scalars, non-positive wavelength/speed) are skipped rather
/// than divided by or cast into silent static/NaN terms; JSON still rejects the same
/// inputs with a descriptive validation error before this function runs.
pub fn normalized_wave_terms(motion: &[Motion]) -> Vec<WaveTerm> {
    motion
        .iter()
        .filter_map(|term| match term {
            Motion::Wave {
                amplitude,
                wavelength,
                speed,
                phase,
                direction,
            } => {
                let amplitude = *amplitude as f32;
                let wavelength = *wavelength as f32;
                let speed = *speed as f32;
                let phase = *phase as f32;
                let dir_x = direction[0] as f32;
                let dir_z = direction[1] as f32;
                let length = (dir_x * dir_x + dir_z * dir_z).sqrt();
                if !amplitude.is_finite()
                    || !wavelength.is_finite()
                    || wavelength <= 0.0
                    || !wavelength.is_normal()
                    || !speed.is_finite()
                    || speed <= 0.0
                    || !speed.is_normal()
                    || !phase.is_finite()
                    || !length.is_finite()
                    || length <= 1.0e-12
                {
                    return None;
                }
                Some(WaveTerm {
                    amplitude,
                    wavelength,
                    speed,
                    phase,
                    direction: [dir_x / length, dir_z / length],
                })
            }
        })
        .collect()
}
