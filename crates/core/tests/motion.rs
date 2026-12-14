// Pure wave-math and motion-validation tests. No renderer/GPU involved: core is
// the single source of truth that cinematic-bevy samples every frame.
use cinematic_core::error::ModelError;
use cinematic_core::{
    Geometry, HeightFalloff, Material, ModelFile, ModelNode, Motion, Transform, WaveTerm,
    generate_model, parse_model_json, wave_displacement, wave_height_and_gradient, wave_normal,
    wave_normal_with_base,
};

fn model(id: &str, node: ModelNode) -> ModelFile {
    ModelFile {
        schema: "cinematic.model/v1".to_owned(),
        id: id.to_owned(),
        name: "Wave Test".to_owned(),
        group: None,
        description: None,
        root: node,
        cutscene: None,
    }
}

fn wave_term() -> Motion {
    Motion::Wave {
        amplitude: 2.0,
        wavelength: 4.0,
        speed: 2.0,
        phase: 0.5,
        direction: [2.0, 0.0],
    }
}

fn heightfield(motion: Vec<Motion>) -> ModelNode {
    ModelNode {
        geometry: Some(Geometry::Heightfield {
            size: [10.0, 10.0],
            segments: [4, 4],
            height: 0.1,
            seed: 1,
            falloff: HeightFalloff::None,
        }),
        motion,
        ..Default::default()
    }
}

fn generated_terms(motion: Vec<Motion>) -> Vec<WaveTerm> {
    let model = generate_model(&model("test.wave", heightfield(motion))).unwrap();
    model.parts[0].motion.clone().unwrap()
}

#[test]
fn wave_samples_match_the_documented_formula_at_t0_and_quarter_period() {
    let terms = generated_terms(vec![wave_term()]);
    assert_eq!(terms.len(), 1);
    // Direction [2,0] normalizes to [1,0] at load time.
    assert_eq!(terms[0].direction, [1.0, 0.0]);
    let term = terms[0];

    // k = 2*pi/4 = pi/2. t=0 at x=1,z=0: sin(pi/2 + 0.5).
    let (height, dh_dx, dh_dz) = wave_height_and_gradient(&terms, 1.0, 0.0, 0.0);
    assert!((height - 1.755_165_1).abs() < 1.0e-6, "h={height}");
    assert!((dh_dx - (-1.506_159_8)).abs() < 1.0e-6, "dhdx={dh_dx}");
    assert_eq!(dh_dz, 0.0);
    assert!((wave_displacement(&terms, 1.0, 0.0, 0.0) - height).abs() < 1.0e-6);

    // Temporal period = wavelength/speed = 2 s; quarter period t=0.5:
    // angular phase becomes exactly 0.5 at x=1.
    let (height, dh_dx, dh_dz) = wave_height_and_gradient(&terms, 1.0, 0.0, 0.5);
    assert!((height - 0.958_851_1).abs() < 1.0e-6, "h={height}");
    assert!((dh_dx - 2.757_007).abs() < 1.0e-6, "dhdx={dh_dx}");
    assert_eq!(dh_dz, 0.0);

    // Every sampled value is finite, including the analytic normal.
    for value in [
        height,
        dh_dx,
        dh_dz,
        wave_displacement(&[term], 0.0, 0.0, 0.5),
    ] {
        assert!(value.is_finite());
    }
    let normal = wave_normal(&terms, 1.0, 0.0, 0.5);
    assert!(normal.iter().all(|value| value.is_finite()));
    let length = (normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]).sqrt();
    assert!((length - 1.0).abs() < 1.0e-6);
    // y = h(x,z) normal is (-dh/dx, 1, -dh/dz)/len; as h steepens, y stays positive.
    assert!(normal[1] > 0.0);
    let expected_length = (dh_dx * dh_dx + 1.0).sqrt();
    assert!((normal[0] - (-dh_dx / expected_length)).abs() < 1.0e-5);
    assert!((normal[1] - 1.0 / expected_length).abs() < 1.0e-5);
}

#[test]
fn analytic_gradient_matches_a_central_difference_probe() {
    let terms = generated_terms(vec![Motion::Wave {
        amplitude: 0.7,
        wavelength: 6.3,
        speed: 1.1,
        phase: 1.2,
        direction: [0.3, 1.0],
    }]);
    let epsilon = 1.0e-3_f32;
    for (x, z, time) in [(0.4, -1.7, 0.0), (2.2, 0.9, 1.3), (-3.1, 3.4, 5.7)] {
        let (_, dh_dx, dh_dz) = wave_height_and_gradient(&terms, x, z, time);
        let finite_dx = (wave_displacement(&terms, x + epsilon, z, time)
            - wave_displacement(&terms, x - epsilon, z, time))
            / (2.0 * epsilon);
        let finite_dz = (wave_displacement(&terms, x, z + epsilon, time)
            - wave_displacement(&terms, x, z - epsilon, time))
            / (2.0 * epsilon);
        assert!((dh_dx - finite_dx).abs() < 2.0e-4, "{dh_dx} vs {finite_dx}");
        assert!((dh_dz - finite_dz).abs() < 2.0e-4, "{dh_dz} vs {finite_dz}");
    }
}

#[test]
fn motion_is_only_valid_on_an_xz_aligned_heightfield_leaf() {
    let cases = [
        (
            ModelNode {
                geometry: Some(Geometry::Cuboid {
                    size: [1.0, 1.0, 1.0],
                }),
                motion: vec![wave_term()],
                ..Default::default()
            },
            "motion",
        ),
        (
            ModelNode {
                geometry: Some(Geometry::UvSphere {
                    radius: 1.0,
                    segments: 8,
                    rings: 6,
                }),
                motion: vec![wave_term()],
                ..Default::default()
            },
            "motion",
        ),
        (
            ModelNode {
                motion: vec![wave_term()],
                parts: vec![ModelNode {
                    geometry: Some(Geometry::Cuboid {
                        size: [1.0, 1.0, 1.0],
                    }),
                    ..Default::default()
                }],
                ..Default::default()
            },
            "motion",
        ),
        (
            ModelNode {
                geometry: Some(Geometry::Heightfield {
                    size: [10.0, 10.0],
                    segments: [4, 4],
                    height: 0.1,
                    seed: 1,
                    falloff: HeightFalloff::None,
                }),
                transform: Some(Transform {
                    rotation_deg: [0.0, 0.0, 12.0],
                    ..Default::default()
                }),
                motion: vec![wave_term()],
                ..Default::default()
            },
            "motion",
        ),
    ];
    for (node, expected_field) in cases {
        let error = generate_model(&model("test.bad-motion", node)).unwrap_err();
        match error {
            ModelError::InvalidValue { field, .. } => assert_eq!(field, expected_field),
            other => panic!("expected InvalidValue {expected_field}, got {other:?}"),
        }
    }
}

#[test]
fn invalid_wave_terms_are_rejected_with_specific_fields() {
    let terms = [
        (
            Motion::Wave {
                amplitude: -0.1,
                wavelength: 4.0,
                speed: 1.0,
                phase: 0.0,
                direction: [1.0, 0.0],
            },
            "motion.amplitude",
        ),
        (
            Motion::Wave {
                amplitude: 0.1,
                wavelength: 0.0,
                speed: 1.0,
                phase: 0.0,
                direction: [1.0, 0.0],
            },
            "motion.wavelength",
        ),
        (
            Motion::Wave {
                amplitude: 0.1,
                wavelength: 4.0,
                speed: 0.0,
                phase: 0.0,
                direction: [1.0, 0.0],
            },
            "motion.speed",
        ),
        (
            Motion::Wave {
                amplitude: 0.1,
                wavelength: 4.0,
                speed: 1.0,
                phase: 0.0,
                direction: [0.0, 0.0],
            },
            "motion.direction",
        ),
    ];
    for (term, expected_field) in terms {
        let error = generate_model(&model("test.bad-wave", heightfield(vec![term]))).unwrap_err();
        match error {
            ModelError::InvalidValue { field, .. } => assert_eq!(field, expected_field),
            other => panic!("expected InvalidValue {expected_field}, got {other:?}"),
        }
    }

    // Too many terms at one leaf.
    let too_many = vec![wave_term(); 5];
    let error = generate_model(&model("test.bad-wave", heightfield(too_many))).unwrap_err();
    assert!(matches!(
        error,
        ModelError::InvalidValue {
            field: "motion",
            ..
        }
    ));
}

#[test]
fn radial_falloff_motion_is_rejected_instead_of_dropping_the_static_shape() {
    let node = ModelNode {
        geometry: Some(Geometry::Heightfield {
            size: [10.0, 10.0],
            segments: [4, 4],
            height: 1.0,
            seed: 1,
            falloff: HeightFalloff::Radial,
        }),
        motion: vec![wave_term()],
        ..Default::default()
    };
    let error = generate_model(&model("test.radial-wave", node)).unwrap_err();
    match error {
        ModelError::InvalidValue { field, reason, .. } => {
            assert_eq!(field, "motion");
            assert!(
                reason.contains("falloff: \"none\""),
                "radial motion rejection must name the supported falloff: {reason}"
            );
        }
        other => panic!("expected InvalidValue for radial motion, got {other:?}"),
    }
}

#[test]
fn sub_f32_wave_scalars_are_rejected_instead_of_becoming_static() {
    // 1e-40 is positive in f64 but casts to an f32 subnormal (and 1e-46 to 0);
    // accepting either would ship a silently static/ill-conditioned term. The
    // schema rejects it with the wave field.
    for (wavelength, speed, expected_field) in [
        (1.0e-40_f64, 1.0, "motion.wavelength"),
        (4.0, 1.0e-40, "motion.speed"),
    ] {
        let json = serde_json::json!({
            "schema": "cinematic.model/v1",
            "id": "test.subnormal-wave",
            "name": "Subnormal Wave",
            "root": {
                "geometry": {
                    "kind": "heightfield",
                    "size": [4, 4],
                    "segments": [2, 2],
                    "height": 1.0,
                    "seed": 1
                },
                "motion": [{
                    "kind": "wave",
                    "amplitude": 0.1,
                    "wavelength": wavelength,
                    "speed": speed,
                    "phase": 0.0,
                    "direction": [1.0, 0.0]
                }]
            }
        })
        .to_string();
        let file = parse_model_json(&json).unwrap();
        match generate_model(&file).unwrap_err() {
            ModelError::InvalidValue { field, .. } => {
                assert_eq!(
                    field, expected_field,
                    "wavelength={wavelength}, speed={speed}"
                )
            }
            other => panic!("expected InvalidValue {expected_field}, got {other:?}"),
        }
    }
}

#[test]
fn direct_invalid_wave_terms_are_skipped_without_nan_output() {
    // Public WaveTerm construction can bypass schema validation. Zero/NaN
    // directions, zero speeds, sub-f32 wavelengths, non-finite phase and non-finite
    // sample coordinates must all collapse to a finite static sample.
    let raw_terms = [
        WaveTerm {
            amplitude: 1.0,
            wavelength: 4.0,
            speed: 1.0,
            phase: 0.0,
            direction: [0.0, 0.0],
        },
        WaveTerm {
            amplitude: 1.0,
            wavelength: 4.0,
            speed: 1.0,
            phase: 0.0,
            direction: [f32::NAN, 1.0],
        },
        WaveTerm {
            amplitude: 1.0,
            wavelength: 0.0,
            speed: 1.0,
            phase: 0.0,
            direction: [1.0, 0.0],
        },
        WaveTerm {
            amplitude: 1.0,
            wavelength: 4.0,
            speed: 0.0,
            phase: 0.0,
            direction: [1.0, 0.0],
        },
        WaveTerm {
            amplitude: 1.0,
            wavelength: 4.0,
            speed: 1.0,
            phase: f32::NAN,
            direction: [1.0, 0.0],
        },
    ];
    for term in raw_terms {
        let (height, dh_dx, dh_dz) = wave_height_and_gradient(&[term], 1.0, -2.0, 3.0);
        assert_eq!((height, dh_dx, dh_dz), (0.0, 0.0, 0.0));
        assert_eq!(wave_normal(&[term], 1.0, -2.0, 3.0), [0.0, 1.0, 0.0]);
        assert_eq!(
            wave_normal_with_base(&[term], [0.3, 1.0, -0.2], 1.0, -2.0, 3.0),
            wave_normal_with_base(&[], [0.3, 1.0, -0.2], 1.0, -2.0, 3.0)
        );
    }
    assert_eq!(
        wave_height_and_gradient(&[], f32::NAN, 0.0, 1.0),
        (0.0, 0.0, 0.0)
    );
}

#[test]
fn combined_normal_matches_a_finite_difference_of_base_height_plus_wave() {
    // Static height-1, 8x8-unit heightfield with 64 segments per axis: the cached
    // generated normals are exact analytic base slopes, while a central difference
    // of (base mesh height + wave displacement) at neighboring vertices probes the
    // actual rendered surface. The base normal is deliberately non-flat.
    let file = model(
        "test.base-slope",
        ModelNode {
            geometry: Some(Geometry::Heightfield {
                size: [8.0, 8.0],
                segments: [64, 64],
                height: 1.0,
                seed: 7,
                falloff: HeightFalloff::None,
            }),
            motion: vec![Motion::Wave {
                amplitude: 0.4,
                wavelength: 3.0,
                speed: 1.2,
                phase: 0.3,
                direction: [1.0, 0.5],
            }],
            ..Default::default()
        },
    );
    let part = &generate_model(&file).unwrap().parts[0];
    let terms = part.motion.as_ref().unwrap();
    let stride = 65usize;
    let index = 32 * stride + 32;
    let base = part.mesh.positions[index];
    let base_normal = part.mesh.normals[index];
    assert!(
        base_normal[0].abs() + base_normal[2].abs() > 0.01,
        "test base heightfield must have a varying static slope: {base_normal:?}"
    );
    let time = 0.75_f64;
    let surface_height =
        |position: [f32; 3]| position[1] + wave_displacement(terms, position[0], position[2], time);
    let plus_x = part.mesh.positions[index + 1];
    let minus_x = part.mesh.positions[index - 1];
    let plus_z = part.mesh.positions[index + stride];
    let minus_z = part.mesh.positions[index - stride];
    let dx = plus_x[0] - minus_x[0];
    let dz = plus_z[2] - minus_z[2];
    let finite_dh_dx = (surface_height(plus_x) - surface_height(minus_x)) / dx;
    let finite_dh_dz = (surface_height(plus_z) - surface_height(minus_z)) / dz;

    let actual = wave_normal_with_base(terms, base_normal, base[0], base[2], time);
    let expected_length = (finite_dh_dx * finite_dh_dx + 1.0 + finite_dh_dz * finite_dh_dz).sqrt();
    let expected_normal = [
        -finite_dh_dx / expected_length,
        1.0 / expected_length,
        -finite_dh_dz / expected_length,
    ];
    for axis in 0..3 {
        assert!(
            (actual[axis] - expected_normal[axis]).abs() < 1.0e-3,
            "axis {axis}: combined {actual:?} != finite-difference {expected_normal:?}"
        );
    }
    let length = (actual[0] * actual[0] + actual[1] * actual[1] + actual[2] * actual[2]).sqrt();
    assert!((length - 1.0).abs() < 1.0e-6);
    // Wave-only shading would ignore the static slope, so the combined normal must
    // differ from the flat-base sampler at this vertex.
    assert_ne!(
        actual,
        wave_normal(terms, base[0], base[2], time),
        "base slope must contribute to the animated normal"
    );
}

#[test]
fn unknown_motion_kind_is_a_json_error_not_silently_ignored() {
    let error = parse_model_json(
        r#"{
          "schema": "cinematic.model/v1",
          "id": "test.drift",
          "name": "Drift",
          "root": {
            "geometry": {"kind": "heightfield", "size": [4,4], "segments": [2,2], "height": 0.1, "seed": 1},
            "motion": [{"kind": "drift", "amplitude": 1.0}]
          }
        }"#,
    )
    .unwrap_err();
    match error {
        ModelError::Json { message } => {
            assert!(message.contains("unknown variant"), "message: {message}");
        }
        other => panic!("expected JSON error, got {other:?}"),
    }
}

#[test]
fn animated_vertex_budget_is_enforced_separately_from_generation_budget() {
    // (200+1)^2 = 40401 animated vertices, over the 30000 per-frame animation cap
    // but still under the 500000 model generation cap.
    let node = ModelNode {
        geometry: Some(Geometry::Heightfield {
            size: [50.0, 50.0],
            segments: [200, 200],
            height: 0.1,
            seed: 1,
            falloff: HeightFalloff::None,
        }),
        motion: vec![wave_term()],
        ..Default::default()
    };
    let error = generate_model(&model("test.big-wave", node)).unwrap_err();
    assert_eq!(
        error,
        ModelError::AnimatedVertexBudgetExceeded {
            count: 40_401,
            max: 30_000
        }
    );
}

#[test]
fn material_inheritance_still_applies_to_animated_heightfields() {
    let sand = Material {
        base_color: [0.4, 0.3, 0.2, 1.0],
        roughness: 0.8,
        metallic: 0.0,
        emissive: [0.0, 0.0, 0.0],
    };
    let mut node = heightfield(vec![wave_term()]);
    node.material = None;
    let file = ModelFile {
        schema: "cinematic.model/v1".to_owned(),
        id: "test.inherit".to_owned(),
        name: "Inherit".to_owned(),
        group: None,
        description: None,
        root: ModelNode {
            material: Some(sand.clone()),
            parts: vec![node],
            ..Default::default()
        },
        cutscene: None,
    };
    let generated = generate_model(&file).unwrap();
    assert_eq!(generated.parts[0].material, sand);
    assert!(generated.parts[0].motion.is_some());
}
