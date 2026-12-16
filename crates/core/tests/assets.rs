// External-asset (cinematic.asset/v1) acceptance tests.
//
// These pin the renderer-neutral contract added for GLB content:
//   * manifests parse/validate strictly and convert into a catalog record with
//     declared, root-transformed bounds and zero measured metrics;
//   * registration is pending, shares the id space with procedural models, and is
//     immediately usable by select/take_control/cutscene track targets;
//   * readiness transitions never bump catalog_revision (no scene rebuild) and are
//     terminal/idempotent exactly as documented in assets/README.md;
//   * procedural snapshots stay byte-compatible (no `asset` field at all).
//
// No file is fetched and no GLB is parsed: core has no I/O by design.
use cinematic_core::{
    ASSET_SCHEMA, AssetAnimation, AssetBounds, AssetDescriptor, AssetError, AssetEye, AssetFile,
    AssetLocalBounds, AssetProvenance, AssetRoot, AssetRootTransform, AssetSource, AssetStatus,
    AssetSummary, EngineError, EngineState, ModelError, Transform, generate_asset_model,
    parse_asset_json,
};
use serde_json::{Value, json};

// Base manifest: required fields only, identity root, no optional members. Tests
// mutate one member at a time so each failure has a single cause.
fn manifest(id: &str) -> Value {
    json!({
        "schema": "cinematic.asset/v1",
        "id": id,
        "name": "Test Asset",
        "source": { "uri": "assets/people/test.glb" },
        "bounds": { "min": [-0.5, 0.0, -0.25], "max": [0.5, 2.0, 0.25] },
        "root": {}
    })
}

fn parse_error(value: &Value) -> AssetError {
    parse_asset_json(&value.to_string()).expect_err("manifest unexpectedly parsed")
}

// One procedural cuboid used to prove the two formats share a catalog/id space.
fn procedural_json(id: &str, translation: [f64; 3]) -> String {
    json!({
        "schema": "cinematic.model/v1",
        "id": id,
        "name": "Procedural Prop",
        "group": "props",
        "root": {
            "name": "body",
            "geometry": {"kind": "cuboid", "size": [2.0, 2.0, 2.0]},
            "transform": {
                "translation": translation,
                "rotation_deg": [0.0, 0.0, 0.0],
                "scale": [1.0, 1.0, 1.0]
            },
            "controllable": true
        }
    })
    .to_string()
}

fn assert_close(actual: [f32; 3], expected: [f32; 3], tolerance: f32) {
    for axis in 0..3 {
        assert!(
            (actual[axis] - expected[axis]).abs() <= tolerance,
            "axis {axis}: {actual:?} != {expected:?}"
        );
    }
}

fn assert_scalar_close(actual: f32, expected: f32, tolerance: f32) {
    assert!(
        (actual - expected).abs() <= tolerance,
        "{actual} != {expected}"
    );
}

fn default_animation() -> AssetAnimation {
    AssetAnimation {
        clip: 0,
        autoplay: true,
        repeat: true,
    }
}

#[test]
fn valid_manifest_registers_a_pending_external_record() {
    let manifest_value = json!({
        "schema": "cinematic.asset/v1",
        "id": "asset.human-a",
        "name": "Human A",
        "group": "assets",
        "description": "Scanned human",
        "source": {
            "uri": "assets/people/human-a.glb",
            "scene": 2,
            "animation": { "clip": 3, "autoplay": false, "repeat": true }
        },
        "bounds": { "min": [-0.5, 0.0, -0.25], "max": [0.5, 2.0, 0.25] },
        "root": {
            "transform": {
                "translation": [10.0, 0.0, -4.0],
                "rotation_deg": [0.0, 0.0, 0.0],
                "scale": [2.0, 2.0, 2.0]
            },
            "controllable": true
        },
        "eye": { "offset": [0.0, 1.0, 0.1] },
        "provenance": {
            "license": "CC0-1.0",
            "author": "Studio",
            "url": "https://example.com/asset",
            "attribution": "Credit Studio"
        }
    });
    let json_text = manifest_value.to_string();

    // Full manifest equality: every field/default is pinned, not sampled.
    let file = parse_asset_json(&json_text).unwrap();
    assert_eq!(
        file,
        AssetFile {
            schema: ASSET_SCHEMA.to_owned(),
            id: "asset.human-a".to_owned(),
            name: "Human A".to_owned(),
            group: Some("assets".to_owned()),
            description: Some("Scanned human".to_owned()),
            source: AssetSource {
                uri: "assets/people/human-a.glb".to_owned(),
                scene: 2,
                animation: Some(AssetAnimation {
                    clip: 3,
                    autoplay: false,
                    repeat: true,
                }),
            },
            bounds: AssetBounds {
                min: [-0.5, 0.0, -0.25],
                max: [0.5, 2.0, 0.25],
            },
            root: AssetRoot {
                transform: Transform {
                    translation: [10.0, 0.0, -4.0],
                    rotation_deg: [0.0, 0.0, 0.0],
                    scale: [2.0, 2.0, 2.0],
                },
                controllable: true,
            },
            eye: Some(AssetEye {
                offset: [0.0, 1.0, 0.1],
            }),
            provenance: Some(AssetProvenance {
                license: Some("CC0-1.0".to_owned()),
                author: Some("Studio".to_owned()),
                url: Some("https://example.com/asset".to_owned()),
                attribution: Some("Credit Studio".to_owned()),
            }),
        }
    );

    let mut engine = EngineState::new();
    // The exact source text is registered synchronously; no I/O happens here.
    assert_eq!(
        engine.load_asset_json(&json_text).unwrap(),
        "asset.human-a".to_owned()
    );
    assert_eq!(engine.catalog_revision(), 1);
    assert_eq!(engine.revision(), 1);
    assert_eq!(engine.snapshot().entity_count, 1);
    assert_eq!(
        engine.asset_status("asset.human-a"),
        Some(AssetStatus::Pending)
    );
    assert_eq!(engine.asset_error("asset.human-a"), None);
    assert_eq!(engine.pending_asset_ids(), vec!["asset.human-a"]);

    // Declared local bounds scaled by 2 then translated: AABB is exact in f32 for
    // these values (no rotation), so no tolerance is used.
    let model = &engine.models()[0];
    assert_eq!(model.id, "asset.human-a");
    assert_eq!(model.name, "Human A");
    assert_eq!(model.group, "assets");
    assert_eq!(model.description.as_deref(), Some("Scanned human"));
    assert!(model.controllable);
    assert!(model.parts.is_empty());
    assert_eq!(model.vertex_count, 0);
    assert_eq!(model.triangle_count, 0);
    assert_eq!(model.cutscene, None);
    assert_eq!(model.bounds.min, [9.0, 0.0, -4.5]);
    assert_eq!(model.bounds.max, [11.0, 4.0, -3.5]);
    assert_eq!(model.bounds.center(), [10.0, 2.0, -4.0]);
    assert_eq!(model.bounds.size(), [2.0, 4.0, 1.0]);
    assert_scalar_close(model.bounds.radius(), 21.0_f32.sqrt() * 0.5, 1.0e-6);

    // The renderer descriptor mirrors manifest fields in f32 precision and keeps
    // the authored local bounds/root placement for the adapter.
    assert_eq!(
        model.asset,
        Some(AssetDescriptor {
            // EngineState stamps a per-registration generation (first load = 1).
            generation: 1,
            uri: "assets/people/human-a.glb".to_owned(),
            scene: 2,
            animation: Some(AssetAnimation {
                clip: 3,
                autoplay: false,
                repeat: true,
            }),
            local_bounds: AssetLocalBounds {
                min: [-0.5, 0.0, -0.25],
                max: [0.5, 2.0, 0.25],
            },
            root: AssetRootTransform {
                translation: [10.0, 0.0, -4.0],
                rotation_deg: [0.0, 0.0, 0.0],
                scale: [2.0, 2.0, 2.0],
                controllable: true,
            },
            eye: Some([0.0, 1.0, 0.1]),
            provenance: Some(AssetProvenance {
                license: Some("CC0-1.0".to_owned()),
                author: Some("Studio".to_owned()),
                url: Some("https://example.com/asset".to_owned()),
                attribution: Some("Credit Studio".to_owned()),
            }),
        })
    );

    // Snapshot rows expose the compact TS-facing row (uri/scene/animation/status).
    let snapshot = engine.snapshot();
    assert_eq!(
        snapshot.models[0].asset,
        Some(AssetSummary {
            uri: "assets/people/human-a.glb".to_owned(),
            scene: 2,
            animation: Some(AssetAnimation {
                clip: 3,
                autoplay: false,
                repeat: true,
            }),
            status: "pending",
            error: None,
            // No adapter metric report in this pure-core test: absent, not zero.
            measured: None,
        })
    );
    let entity = engine.entity_summary("asset.human-a").unwrap();
    assert_eq!(entity.asset, snapshot.models[0].asset);
    assert_eq!(entity.metrics.vertices, 0);
    assert_eq!(entity.metrics.triangles, 0);
    assert_eq!(entity.metrics.parts, 0);
    assert!(entity.parts.is_empty());
    assert_eq!(entity.kind, "model");
    assert_eq!(entity.bounds.min, [9.0, 0.0, -4.5]);
    assert_eq!(entity.bounds.max, [11.0, 4.0, -3.5]);
    assert_eq!(entity.bounds.center, [10.0, 2.0, -4.0]);
    assert_scalar_close(entity.bounds.radius, 21.0_f32.sqrt() * 0.5, 1.0e-6);
    assert_eq!(entity.position, [10.0, 2.0, -4.0]);

    // Exact JSON contract for both row kinds: optional members are omitted, and
    // `error` appears only after a failure.
    let value: Value = serde_json::from_str(&engine.snapshot_json().unwrap()).unwrap();
    let expected_asset = json!({
        "uri": "assets/people/human-a.glb",
        "scene": 2,
        "animation": { "clip": 3, "autoplay": false, "repeat": true },
        "status": "pending"
    });
    assert_eq!(value["models"][0]["asset"], expected_asset);
    assert_eq!(value["entities"][0]["asset"], expected_asset);
    assert_eq!(value["models"][0]["loaded"], true);
    assert_eq!(value["models"][0]["vertices"], 0);
    assert_eq!(value["models"][0]["triangles"], 0);
    assert_eq!(value["models"][0]["parts"], 0);
    assert_eq!(
        value["entities"][0]["metrics"],
        json!({"vertices": 0, "triangles": 0, "parts": 0})
    );
    assert_eq!(value["entities"][0]["parts"], json!([]));
    assert_eq!(
        value["entities"][0]["bounds"]["min"],
        json!([9.0, 0.0, -4.5])
    );
    assert_eq!(
        value["entities"][0]["bounds"]["max"],
        json!([11.0, 4.0, -3.5])
    );
    assert_eq!(
        value["entities"][0]["bounds"]["center"],
        json!([10.0, 2.0, -4.0])
    );

    // GeneratedModel serialization is the Rust-side adapter contract: descriptor
    // fields are camelCase and the procedural-only fields are empty/absent.
    let model_value = serde_json::to_value(model).unwrap();
    assert_eq!(model_value["parts"], json!([]));
    assert_eq!(
        model_value["asset"]["localBounds"],
        json!({"min": [-0.5, 0.0, -0.25], "max": [0.5, 2.0, 0.25]})
    );
    assert_eq!(
        model_value["asset"]["root"],
        json!({
            "translation": [10.0, 0.0, -4.0],
            "rotationDeg": [0.0, 0.0, 0.0],
            "scale": [2.0, 2.0, 2.0],
            "controllable": true
        })
    );
    assert_eq!(
        model_value["asset"]["eye"],
        json!([0.0_f32, 1.0_f32, 0.1_f32])
    );
    assert_eq!(
        model_value["asset"]["provenance"]["license"],
        json!("CC0-1.0")
    );
    assert!(model_value.get("cutscene").is_none());
}

#[test]
fn minimal_manifest_uses_documented_defaults() {
    let value = manifest("asset.min");
    let file = parse_asset_json(&value.to_string()).unwrap();
    assert_eq!(file.group, None);
    assert_eq!(file.description, None);
    assert_eq!(file.source.scene, 0);
    assert_eq!(file.source.animation, None);
    assert_eq!(file.bounds.min, [-0.5, 0.0, -0.25]);
    assert_eq!(file.bounds.max, [0.5, 2.0, 0.25]);
    assert_eq!(file.root.transform, Transform::default());
    assert!(file.root.controllable);
    assert_eq!(file.eye, None);
    assert_eq!(file.provenance, None);

    let mut engine = EngineState::new();
    engine.load_asset_json(&value.to_string()).unwrap();
    let model = &engine.models()[0];
    // group falls back to the id prefix before the first '.', exactly like
    // generate_model does for procedural ids.
    assert_eq!(model.group, "asset");
    // Identity placement: scene bounds equal the declared local bounds.
    assert_eq!(model.bounds.min, [-0.5, 0.0, -0.25]);
    assert_eq!(model.bounds.max, [0.5, 2.0, 0.25]);
    let descriptor = model.asset.as_ref().unwrap();
    assert_eq!(descriptor.uri, "assets/people/test.glb");
    assert_eq!(descriptor.scene, 0);
    assert_eq!(descriptor.animation, None);
    assert_eq!(descriptor.root.translation, [0.0, 0.0, 0.0]);
    assert_eq!(descriptor.root.rotation_deg, [0.0, 0.0, 0.0]);
    assert_eq!(descriptor.root.scale, [1.0, 1.0, 1.0]);
    assert!(descriptor.root.controllable);
    assert_eq!(descriptor.eye, None);
    assert_eq!(descriptor.local_bounds.min, [-0.5, 0.0, -0.25]);
    assert_eq!(descriptor.local_bounds.max, [0.5, 2.0, 0.25]);

    let value: Value = serde_json::from_str(&engine.snapshot_json().unwrap()).unwrap();
    assert_eq!(
        value["models"][0]["asset"],
        json!({
            "uri": "assets/people/test.glb",
            "scene": 0,
            "status": "pending"
        })
    );
    assert_eq!(engine.asset_error("asset.min"), None);
    assert_eq!(engine.asset_status("asset.min"), Some(AssetStatus::Pending));
}

#[test]
fn procedural_rows_remain_synchronous_and_omit_asset_fields() {
    let mut engine = EngineState::new();
    engine
        .load_model_json(&procedural_json("prop.test", [0.0, 0.0, 0.0]))
        .unwrap();
    // Procedural registration is still synchronous and complete on return.
    assert_eq!(engine.catalog_revision(), 1);
    assert_eq!(engine.snapshot().entity_count, 1);
    assert!(engine.snapshot().last_error.is_none());
    assert_eq!(engine.models()[0].asset, None);
    assert_eq!(engine.snapshot().models[0].asset, None);
    assert_eq!(engine.snapshot().entities[0].asset, None);
    assert!(engine.pending_asset_ids().is_empty());
    assert_eq!(engine.asset_status("prop.test"), None);
    assert_eq!(engine.asset_error("prop.test"), None);
    assert_eq!(engine.asset_descriptor("prop.test"), None);

    // Backward compatibility: the field is skipped entirely, so procedural
    // snapshot JSON is byte-identical to the pre-external-asset contract.
    let value: Value = serde_json::from_str(&engine.snapshot_json().unwrap()).unwrap();
    assert!(value["models"][0].get("asset").is_none());
    assert!(value["entities"][0].get("asset").is_none());
    assert_eq!(value["models"][0]["loaded"], true);
    assert_eq!(value["models"][0]["vertices"], 24);
    assert_eq!(value["models"][0]["triangles"], 12);
    assert_eq!(value["models"][0]["parts"], 1);
}

#[test]
fn declared_bounds_are_transformed_by_root_placement() {
    let mut value = manifest("asset.placed");
    value["bounds"] = json!({ "min": [0.0, 0.0, 0.0], "max": [1.0, 2.0, 3.0] });
    value["root"] = json!({
        "transform": {
            "translation": [10.0, 0.0, -4.0],
            "rotation_deg": [0.0, 0.0, 0.0],
            "scale": [2.0, 3.0, 4.0]
        }
    });
    let file = parse_asset_json(&value.to_string()).unwrap();
    let model = generate_asset_model(&file).unwrap();
    // scale then translate: [0,0,0] scales to 0; [1,2,3] -> [2,6,12].
    assert_eq!(model.bounds.min, [10.0, 0.0, -4.0]);
    assert_eq!(model.bounds.max, [12.0, 6.0, 8.0]);
    assert_eq!(model.bounds.center(), [11.0, 3.0, 2.0]);
    assert_eq!(model.bounds.size(), [2.0, 6.0, 12.0]);
    assert_eq!(model.asset.unwrap().local_bounds.max, [1.0, 2.0, 3.0]);
}

#[test]
fn root_rotation_maps_bounds_with_the_documented_trs_order() {
    let mut value = manifest("asset.rotated");
    value["bounds"] = json!({ "min": [0.0, 0.0, 0.0], "max": [1.0, 2.0, 3.0] });
    value["root"] = json!({
        "transform": {
            "translation": [0.0, 0.0, 0.0],
            "rotation_deg": [0.0, 90.0, 0.0],
            "scale": [1.0, 1.0, 1.0]
        }
    });
    let model = generate_asset_model(&parse_asset_json(&value.to_string()).unwrap()).unwrap();
    // Ry(90): (x, z) -> (z, -x), so x in [0,3] and z in [-1,0]. Trig is f32, so the
    // exact AABB is asserted with a tiny tolerance instead of bit equality.
    assert_close(model.bounds.min, [0.0, 0.0, -1.0], 1.0e-5);
    assert_close(model.bounds.max, [3.0, 2.0, 0.0], 1.0e-5);
    assert_close(model.bounds.center(), [1.5, 1.0, -0.5], 1.0e-5);
}

#[test]
fn wrong_schema_and_invalid_headers_are_rejected_exactly() {
    let mut value = manifest("asset.test");
    value["schema"] = json!("cinematic.model/v1");
    assert_eq!(
        parse_error(&value),
        AssetError::WrongSchema {
            expected: ASSET_SCHEMA,
            actual: "cinematic.model/v1".to_owned(),
        }
    );

    for id in ["", ".hidden", "with space", "slash/id"] {
        let mut value = manifest("asset.test");
        value["id"] = json!(id);
        assert_eq!(
            parse_error(&value),
            AssetError::InvalidAssetId { id: id.to_owned() }
        );
    }
    // Identifier cap is 128 chars: 129 must fail.
    let long_id = format!("a{}", "b".repeat(128));
    let mut value = manifest("asset.test");
    value["id"] = json!(long_id);
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidAssetId { id: long_id }
    );

    for name in ["", "   "] {
        let mut value = manifest("asset.test");
        value["name"] = json!(name);
        assert_eq!(
            parse_error(&value),
            AssetError::InvalidAssetName {
                name: name.to_owned(),
            }
        );
    }
    let long_name = "n".repeat(129);
    let mut value = manifest("asset.test");
    value["name"] = json!(long_name);
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidAssetName { name: long_name }
    );

    let mut value = manifest("asset.test");
    value["group"] = json!("bad group");
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidAssetGroup {
            group: "bad group".to_owned(),
        }
    );
    let long_group = "g".repeat(65);
    let mut value = manifest("asset.test");
    value["group"] = json!(long_group);
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidAssetGroup { group: long_group }
    );

    let long_description = "d".repeat(1001);
    let mut value = manifest("asset.test");
    value["description"] = json!(long_description);
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidValue {
            path: "asset.test".to_owned(),
            field: "description",
            reason: "must be at most 1000 characters".to_owned(),
        }
    );
}

#[test]
fn unknown_fields_are_rejected_at_every_level() {
    // (path into the manifest, JSON to install there). Every nested object is
    // deny_unknown_fields, so a typo can never silently fall back to a default.
    let cases: [(&[&str], &str); 8] = [
        (&[], "top"),
        (&["source"], "source"),
        (&["source", "animation"], "animation"),
        (&["bounds"], "bounds"),
        (&["root"], "root"),
        (&["root", "transform"], "transform"),
        (&["eye"], "eye"),
        (&["provenance"], "provenance"),
    ];
    for (path, field) in cases {
        let mut value = manifest("asset.test");
        if path == ["source", "animation"] {
            // The animation object only exists when the author asks for one.
            value["source"]["animation"] = json!({});
        }
        if path == ["eye"] {
            value["eye"] = json!({ "offset": [0.0, 0.0, 0.0] });
        }
        if path == ["provenance"] {
            value["provenance"] = json!({});
        }
        let mut target = &mut value;
        for segment in path {
            target = &mut target[*segment];
        }
        target[field] = json!(1);
        match parse_error(&value) {
            AssetError::Json { message } => assert!(
                message.contains(field),
                "unknown field {field:?} not named in {message:?}"
            ),
            other => panic!("unknown field {field:?} parsed as {other:?}"),
        }
    }
}

#[test]
fn unsafe_asset_uris_are_rejected_and_safe_relative_glbs_are_accepted() {
    // Surface forms a hostile or mistaken manifest could use. Every one must fail
    // the source.uri rule (same typed variant/field), never reach the catalog.
    let rejected = [
        "",
        "https://example.com/a.glb",
        "http://example.com/a.glb",
        "//example.com/a.glb",
        "data:model/gltf-binary;base64,AAAA",
        "javascript:alert(1).glb",
        "/absolute/a.glb",
        "../escape.glb",
        "assets/../escape.glb",
        "assets/./a.glb",
        "assets//a.glb",
        "assets\\windows.glb",
        "assets/a.png",
        "assets/a.gltf",
        "assets/a.glb?rev=1",
        "assets/a.glb#scene",
        "assets/%2e%2e/a.glb",
        "assets/a b.glb",
        "C:/drive/a.glb",
        "assets/.glb",
        "assets/a.GLB",
        "assets/ä.glb",
        "assets/a.glb/",
        "assets/",
    ];
    for uri in rejected {
        let mut value = manifest("asset.test");
        value["source"]["uri"] = json!(uri);
        let error = parse_error(&value);
        assert!(
            matches!(
                &error,
                AssetError::InvalidValue {
                    field: "source.uri",
                    ..
                }
            ),
            "uri {uri:?} produced {error:?}"
        );
    }

    // Exact reasons for the representative attack shapes so the policy text cannot
    // drift silently.
    let mut value = manifest("asset.test");
    value["source"]["uri"] = json!("../escape.glb");
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidValue {
            path: "asset.test".to_owned(),
            field: "source.uri",
            reason: "must not contain empty, '.' or '..' path segments".to_owned(),
        }
    );
    let mut value = manifest("asset.test");
    value["source"]["uri"] = json!("https://example.com/a.glb");
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidValue {
            path: "asset.test".to_owned(),
            field: "source.uri",
            reason: "must not contain a scheme/authority (absolute and protocol-relative URIs are rejected)"
                .to_owned(),
        }
    );
    let mut value = manifest("asset.test");
    value["source"]["uri"] = json!("/absolute/a.glb");
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidValue {
            path: "asset.test".to_owned(),
            field: "source.uri",
            reason: "must be relative to the document base; a leading '/' is not allowed"
                .to_owned(),
        }
    );

    for uri in [
        "a.glb",
        "assets/people/human-a_01.glb",
        "deep/nested/path/asset~v1.glb",
    ] {
        let mut value = manifest("asset.test");
        value["source"]["uri"] = json!(uri);
        assert_eq!(
            parse_asset_json(&value.to_string()).unwrap().source.uri,
            uri
        );
    }
}

#[test]
fn invalid_bounds_transforms_eye_and_provenance_are_rejected() {
    // Bounds: strictly increasing on every axis.
    let mut value = manifest("asset.test");
    value["bounds"] = json!({ "min": [0.5, 0.0, 0.0], "max": [0.5, 2.0, 0.25] });
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidValue {
            path: "asset.test".to_owned(),
            field: "bounds",
            reason: "axis 0 must satisfy min < max with a positive extent (got 0.5 .. 0.5)"
                .to_owned(),
        }
    );
    let mut value = manifest("asset.test");
    value["bounds"] = json!({ "min": [1.0, 0.0, 0.0], "max": [0.5, 2.0, 0.25] });
    assert!(matches!(
        parse_error(&value),
        AssetError::InvalidValue {
            field: "bounds",
            ..
        }
    ));
    // Extent cap and finiteness.
    for (min, max, field) in [
        (
            json!([-10001.0, 0.0, 0.0]),
            json!([0.5, 2.0, 0.25]),
            "bounds.min",
        ),
        (
            json!([-0.5, 0.0, 0.0]),
            json!([10001.0, 2.0, 0.25]),
            "bounds.max",
        ),
    ] {
        let mut value = manifest("asset.test");
        value["bounds"] = json!({ "min": min, "max": max });
        assert!(matches!(
            parse_error(&value),
            AssetError::InvalidValue { field: actual, .. } if actual == field
        ));
    }
    // Direct struct construction (JSON cannot express NaN) must hit the same rules.
    let mut file = parse_asset_json(&manifest("asset.test").to_string()).unwrap();
    file.bounds.min[1] = f64::NAN;
    assert_eq!(
        generate_asset_model(&file).unwrap_err(),
        AssetError::InvalidValue {
            path: "asset.test".to_owned(),
            field: "bounds.min",
            reason: "value NaN is outside the finite local-extent range [-10000, 10000]".to_owned(),
        }
    );
    file.bounds.min[1] = 0.0;
    file.bounds.max[2] = f64::INFINITY;
    assert!(matches!(
        generate_asset_model(&file).unwrap_err(),
        AssetError::InvalidValue {
            field: "bounds.max",
            ..
        }
    ));
    // f64-valid but sub-f32 scale collapses the scene AABB: reject rather than
    // register a selectable asset with a zero-size pivot/radius.
    let mut value = manifest("asset.test");
    value["root"] = json!({ "transform": { "scale": [1.0e-300, 1.0, 1.0] } });
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidValue {
            path: "asset.test".to_owned(),
            field: "bounds",
            reason: "declared bounds/root transform collapse below f32 resolution (scene bounds need a positive extent on every axis)"
                .to_owned(),
        }
    );

    // Root transform reuses validate_transform: scale must be positive/finite and
    // translation/Euler components are capped.
    let mut value = manifest("asset.test");
    value["root"] = json!({ "transform": { "scale": [0.0, 1.0, 1.0] } });
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidValue {
            path: "asset.test".to_owned(),
            field: "transform.scale",
            reason: "each component must be finite, > 0 and <= 1000 (got 0)".to_owned(),
        }
    );
    let mut value = manifest("asset.test");
    value["root"] = json!({ "transform": { "scale": [-1.0, 1.0, 1.0] } });
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidValue {
            path: "asset.test".to_owned(),
            field: "transform.scale",
            reason: "each component must be finite, > 0 and <= 1000 (got -1)".to_owned(),
        }
    );
    let mut value = manifest("asset.test");
    value["root"] = json!({ "transform": { "scale": [1001.0, 1.0, 1.0] } });
    assert!(matches!(
        parse_error(&value),
        AssetError::InvalidValue {
            field: "transform.scale",
            ..
        }
    ));
    let mut value = manifest("asset.test");
    value["root"] = json!({ "transform": { "translation": [100001.0, 0.0, 0.0] } });
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidValue {
            path: "asset.test".to_owned(),
            field: "transform.translation",
            reason: "value 100001 is outside the finite range [-100000, 100000]".to_owned(),
        }
    );

    // Eye anchor and provenance are bounded/printable text only.
    let mut value = manifest("asset.test");
    value["eye"] = json!({ "offset": [0.0, 1000000.0, 0.0] });
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidValue {
            path: "asset.test".to_owned(),
            field: "eye.offset",
            reason: "value 1000000 is outside the finite range [-100000, 100000]".to_owned(),
        }
    );
    let mut value = manifest("asset.test");
    value["provenance"] = json!({ "license": "   " });
    assert!(matches!(
        parse_error(&value),
        AssetError::InvalidValue {
            field: "provenance.license",
            ..
        }
    ));
    let mut value = manifest("asset.test");
    value["provenance"] = json!({ "license": "l".repeat(65) });
    assert!(matches!(
        parse_error(&value),
        AssetError::InvalidValue {
            field: "provenance.license",
            ..
        }
    ));
    let mut value = manifest("asset.test");
    value["provenance"] = json!({ "author": "line\nbreak" });
    assert!(matches!(
        parse_error(&value),
        AssetError::InvalidValue {
            field: "provenance.author",
            ..
        }
    ));
    let mut value = manifest("asset.test");
    value["provenance"] = json!({ "attribution": "a".repeat(1001) });
    assert!(matches!(
        parse_error(&value),
        AssetError::InvalidValue {
            field: "provenance.attribution",
            ..
        }
    ));
    for url in [
        "ftp://example.com/asset",
        "assets/people/test.glb",
        "https://example.com/two words",
    ] {
        let mut value = manifest("asset.test");
        value["provenance"] = json!({ "url": url });
        assert!(
            matches!(
                parse_error(&value),
                AssetError::InvalidValue {
                    field: "provenance.url",
                    ..
                }
            ),
            "url {url:?}"
        );
    }
    let mut value = manifest("asset.test");
    value["provenance"] = json!({
        "license": "CC-BY-4.0",
        "author": "Author",
        "url": "https://example.com/credit",
        "attribution": "Credit line"
    });
    parse_asset_json(&value.to_string()).unwrap();

    // Scene/clip indices are capped so a typo fails before the adapter sees it.
    let mut value = manifest("asset.test");
    value["source"]["scene"] = json!(4097);
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidValue {
            path: "asset.test".to_owned(),
            field: "source.scene",
            reason: "must be <= 4096 (got 4097)".to_owned(),
        }
    );
    let mut value = manifest("asset.test");
    value["source"]["animation"] = json!({ "clip": 4097 });
    assert_eq!(
        parse_error(&value),
        AssetError::InvalidValue {
            path: "asset.test".to_owned(),
            field: "source.animation.clip",
            reason: "must be <= 4096 (got 4097)".to_owned(),
        }
    );
}

#[test]
fn duplicate_ids_are_rejected_across_procedural_and_external_sources() {
    // Procedural first, external second: the shared catalog rejects the collision
    // with the same typed error a duplicate procedural load raises.
    let mut engine = EngineState::new();
    engine
        .load_model_json(&procedural_json("asset.shared", [0.0, 0.0, 0.0]))
        .unwrap();
    let mut value = manifest("asset.shared");
    value["name"] = json!("External Collision");
    let error = engine.load_asset_json(&value.to_string()).unwrap_err();
    assert_eq!(
        error,
        EngineError::Model(ModelError::DuplicateModelId {
            id: "asset.shared".to_owned(),
        })
    );
    assert_eq!(engine.catalog_revision(), 1);
    assert_eq!(engine.snapshot().entity_count, 1);
    // A rejected registration must not leave a pending asset row behind.
    assert_eq!(engine.asset_status("asset.shared"), None);
    assert!(engine.pending_asset_ids().is_empty());
    assert_eq!(engine.models()[0].asset, None);

    // External first, procedural second: procedural loads return ModelError
    // directly, so the same duplicate variant surfaces without the EngineError
    // wrapper.
    let mut engine = EngineState::new();
    engine.load_asset_json(&value.to_string()).unwrap();
    let error = engine
        .load_model_json(&procedural_json("asset.shared", [0.0, 0.0, 0.0]))
        .unwrap_err();
    assert_eq!(
        error,
        ModelError::DuplicateModelId {
            id: "asset.shared".to_owned(),
        }
    );
    assert_eq!(engine.catalog_revision(), 1);
    assert_eq!(
        engine.asset_status("asset.shared"),
        Some(AssetStatus::Pending)
    );
    assert_eq!(engine.pending_asset_ids(), vec!["asset.shared"]);

    // Two external registrations with the same id also collide.
    let mut engine = EngineState::new();
    engine.load_asset_json(&value.to_string()).unwrap();
    let error = engine.load_asset_json(&value.to_string()).unwrap_err();
    assert_eq!(
        error,
        EngineError::Model(ModelError::DuplicateModelId {
            id: "asset.shared".to_owned(),
        })
    );
    assert_eq!(engine.catalog_revision(), 1);
}

#[test]
fn failed_registration_leaves_no_catalog_state_and_records_last_error() {
    let mut value = manifest("asset.bad");
    value["source"]["uri"] = json!("https://evil.example/a.glb");
    let asset_error = AssetError::InvalidValue {
        path: "asset.bad".to_owned(),
        field: "source.uri",
        reason:
            "must not contain a scheme/authority (absolute and protocol-relative URIs are rejected)"
                .to_owned(),
    };
    let mut engine = EngineState::new();
    assert_eq!(
        engine.load_asset_json(&value.to_string()).unwrap_err(),
        EngineError::Asset(asset_error.clone())
    );
    assert_eq!(engine.catalog_revision(), 0);
    assert_eq!(engine.snapshot().entity_count, 0);
    assert_eq!(engine.asset_status("asset.bad"), None);
    assert!(engine.pending_asset_ids().is_empty());
    // Matches load_model_json: a rejected load records the inner validation message
    // and touches the UI revision, but never the catalog revision.
    assert_eq!(engine.revision(), 1);
    assert_eq!(engine.snapshot().last_error, Some(asset_error.to_string()));
}

#[test]
fn pending_external_asset_is_selectable_possessable_and_render_posed() {
    let mut value = manifest("asset.pilot");
    value["root"] = json!({
        "transform": {
            "translation": [10.0, 0.0, -4.0],
            "rotation_deg": [0.0, 0.0, 0.0],
            "scale": [2.0, 2.0, 2.0]
        }
    });
    let mut engine = EngineState::new();
    engine.load_asset_json(&value.to_string()).unwrap();
    // Still pending: no adapter has reported readiness.
    assert_eq!(
        engine.asset_status("asset.pilot"),
        Some(AssetStatus::Pending)
    );

    // select frames the transformed declared bounds center immediately.
    engine.select("asset.pilot").unwrap();
    assert_eq!(engine.selected_id(), Some("asset.pilot"));
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.camera.target, [10.0, 2.0, -4.0]);
    let radius = 21.0_f32.sqrt() * 0.5;
    assert_scalar_close(snapshot.camera.distance, 3.0 * radius + 2.0, 1.0e-5);

    // take_control succeeds while pending because controllable=true is authored.
    engine.take_control("asset.pilot").unwrap();
    assert_eq!(engine.controlled_id(), Some("asset.pilot"));
    assert_eq!(engine.view(), cinematic_core::ViewMode::Follow);
    let pose = engine.render_pose("asset.pilot").unwrap();
    assert_eq!(pose.translation, [0.0, 0.0, 0.0]);
    assert_eq!(pose.rotation_y_deg, 0.0);

    // 90°/s for 1 s: the pivot is the transformed declared bounds center, so the
    // pose rotates around [10,2,-4] exactly like a procedural model.
    for _ in 0..4 {
        engine.advance(
            0.25,
            cinematic_core::MovementInput {
                turn: 1.0,
                ..Default::default()
            },
        );
    }
    let pose = engine.render_pose("asset.pilot").unwrap();
    assert_eq!(pose.rotation_y_deg, 90.0);
    assert_close(pose.translation, [14.0, 0.0, 6.0], 1.0e-5);
    let entity = engine.entity_summary("asset.pilot").unwrap();
    // Center [10,2,-4] is unchanged by turning in place: only the heading moved.
    assert_close(entity.position, [10.0, 2.0, -4.0], 1.0e-4);
    assert_eq!(entity.rotation_y_deg, 90.0);
    assert_eq!(entity.metrics.parts, 0);
    assert!(entity.parts.is_empty());

    // Readiness can also arrive after possession started without disturbing it.
    engine.mark_asset_ready("asset.pilot").unwrap();
    assert_eq!(engine.asset_status("asset.pilot"), Some(AssetStatus::Ready));
    assert_eq!(engine.controlled_id(), Some("asset.pilot"));
    assert_eq!(engine.render_pose("asset.pilot").unwrap(), pose);
}

#[test]
fn non_controllable_external_asset_rejects_possession_but_stays_selectable() {
    let mut value = manifest("asset.scenery");
    value["root"] = json!({ "controllable": false });
    let mut engine = EngineState::new();
    engine.load_asset_json(&value.to_string()).unwrap();
    let generated = &engine.models()[0];
    assert!(!generated.controllable);
    assert!(!generated.asset.as_ref().unwrap().root.controllable);

    assert_eq!(
        engine.take_control("asset.scenery").unwrap_err(),
        EngineError::NotControllable {
            id: "asset.scenery".to_owned(),
        }
    );
    // The failed possession leaves selection/control untouched.
    assert_eq!(engine.selected_id(), None);
    assert_eq!(engine.controlled_id(), None);
    // Selection and rendering still work from declared bounds.
    engine.select("asset.scenery").unwrap();
    assert_eq!(engine.selected_id(), Some("asset.scenery"));
    assert!(engine.render_pose("asset.scenery").is_some());
}

#[test]
fn readiness_transitions_never_bump_the_geometry_catalog_revision() {
    let mut engine = EngineState::new();
    engine
        .load_asset_json(&manifest("asset.ready").to_string())
        .unwrap();
    let catalog_revision = engine.catalog_revision();
    let revision = engine.revision();
    assert_eq!((catalog_revision, revision), (1, 1));

    // pending -> ready: snapshot revision moves, catalog geometry revision does not
    // (the adapter must not respawn the whole scene for a status change).
    engine.mark_asset_ready("asset.ready").unwrap();
    assert_eq!(engine.asset_status("asset.ready"), Some(AssetStatus::Ready));
    assert_eq!(engine.asset_error("asset.ready"), None);
    assert_eq!(engine.catalog_revision(), catalog_revision);
    assert_eq!(engine.revision(), revision + 1);
    assert!(engine.pending_asset_ids().is_empty());
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.models[0].asset.as_ref().unwrap().status, "ready");
    let value: Value = serde_json::from_str(&engine.snapshot_json().unwrap()).unwrap();
    assert_eq!(
        value["models"][0]["asset"],
        json!({
            "uri": "assets/people/test.glb",
            "scene": 0,
            "status": "ready"
        })
    );
    assert!(value["models"][0]["asset"].get("error").is_none());

    // ready -> ready is an idempotent no-op: a repeated adapter notification must
    // not churn snapshots or the catalog.
    engine.mark_asset_ready("asset.ready").unwrap();
    assert_eq!(engine.catalog_revision(), catalog_revision);
    assert_eq!(engine.revision(), revision + 1);

    // ready -> failed is rejected: a spawned scene must be unloaded, not relabeled.
    assert_eq!(
        engine
            .mark_asset_failed("asset.ready", "late failure")
            .unwrap_err(),
        EngineError::AssetStatusConflict {
            id: "asset.ready".to_owned(),
            status: "ready",
            requested: "failed",
        }
    );
    assert_eq!(engine.asset_status("asset.ready"), Some(AssetStatus::Ready));
    assert_eq!(engine.asset_error("asset.ready"), None);
    assert_eq!(engine.revision(), revision + 1);
}

#[test]
fn failure_sanitizes_messages_is_terminal_and_never_bumps_catalog_revision() {
    let mut engine = EngineState::new();
    engine
        .load_asset_json(&manifest("asset.broken").to_string())
        .unwrap();
    // A preceding error is cleared by the successful failure report; the detail
    // lives on the asset row, not in lastError.
    engine.load_model_json("not json").unwrap_err();
    assert!(engine.snapshot().last_error.is_some());

    let long = "x".repeat(400);
    engine.mark_asset_failed("asset.broken", &long).unwrap();
    assert_eq!(
        engine.asset_status("asset.broken"),
        Some(AssetStatus::Failed)
    );
    let stored = engine
        .asset_error("asset.broken")
        .expect("failed asset must carry an error")
        .to_owned();
    assert_eq!(stored.len(), 256);
    assert_eq!(stored, "x".repeat(256));
    assert_eq!(engine.catalog_revision(), 1);
    assert_eq!(engine.revision(), 3);
    assert_eq!(engine.snapshot().last_error, None);
    let value: Value = serde_json::from_str(&engine.snapshot_json().unwrap()).unwrap();
    assert_eq!(value["models"][0]["asset"]["status"], "failed");
    assert_eq!(value["models"][0]["asset"]["error"], json!("x".repeat(256)));

    // failed -> failed keeps the FIRST message and does not touch revisions.
    engine.mark_asset_failed("asset.broken", "other").unwrap();
    assert_eq!(engine.asset_error("asset.broken"), Some(stored.as_str()));
    assert_eq!(engine.revision(), 3);
    // failed -> ready is rejected: failed is terminal (retry = unload + reload).
    assert_eq!(
        engine.mark_asset_ready("asset.broken").unwrap_err(),
        EngineError::AssetStatusConflict {
            id: "asset.broken".to_owned(),
            status: "failed",
            requested: "ready",
        }
    );
    assert_eq!(
        engine.asset_status("asset.broken"),
        Some(AssetStatus::Failed)
    );

    // Whitespace/control sanitization and the blank fallback, each on a fresh id.
    let mut engine = EngineState::new();
    engine
        .load_asset_json(&manifest("asset.disk").to_string())
        .unwrap();
    engine
        .mark_asset_failed("asset.disk", "  disk \t failure\nline 2  ")
        .unwrap();
    assert_eq!(
        engine.asset_error("asset.disk"),
        Some("disk failure line 2")
    );
    let mut engine = EngineState::new();
    engine
        .load_asset_json(&manifest("asset.blank").to_string())
        .unwrap();
    engine.mark_asset_failed("asset.blank", " \n\t ").unwrap();
    assert_eq!(
        engine.asset_error("asset.blank"),
        Some("asset failed to load")
    );
}

#[test]
fn unload_while_pending_removes_asset_state_selection_and_control() {
    let mut engine = EngineState::new();
    engine
        .load_model_json(&procedural_json("prop.keep", [0.0, 0.0, 0.0]))
        .unwrap();
    let mut value = manifest("asset.pending");
    value["root"] = json!({ "transform": { "translation": [20.0, 0.0, 0.0] } });
    engine.load_asset_json(&value.to_string()).unwrap();
    engine.select("asset.pending").unwrap();
    engine.take_control("asset.pending").unwrap();
    assert_eq!(engine.controlled_id(), Some("asset.pending"));

    engine.unload_model("asset.pending").unwrap();
    assert_eq!(engine.selected_id(), None);
    assert_eq!(engine.controlled_id(), None);
    assert_eq!(engine.view(), cinematic_core::ViewMode::Orbit);
    assert_eq!(engine.catalog_revision(), 3);
    assert_eq!(engine.snapshot().entity_count, 1);
    assert_eq!(engine.asset_status("asset.pending"), None);
    assert_eq!(engine.asset_descriptor("asset.pending"), None);
    assert_eq!(engine.asset_error("asset.pending"), None);
    assert!(engine.pending_asset_ids().is_empty());
    assert_eq!(engine.snapshot().models.len(), 1);
    assert_eq!(engine.snapshot().models[0].id, "prop.keep");
    // Camera was reframed onto the remaining procedural model, never left on a
    // dead pending root.
    assert_eq!(engine.snapshot().camera.target, [0.0, 0.0, 0.0]);

    // A late adapter callback after unload must fail instead of resurrecting state.
    assert_eq!(
        engine.mark_asset_ready("asset.pending").unwrap_err(),
        EngineError::UnknownAsset {
            id: "asset.pending".to_owned(),
        }
    );
    assert_eq!(
        engine
            .mark_asset_failed("asset.pending", "late")
            .unwrap_err(),
        EngineError::UnknownAsset {
            id: "asset.pending".to_owned(),
        }
    );
    // Unload/re-register is the documented retry path.
    assert_eq!(
        engine.load_asset_json(&value.to_string()).unwrap(),
        "asset.pending".to_owned()
    );
    assert_eq!(
        engine.asset_status("asset.pending"),
        Some(AssetStatus::Pending)
    );
    assert_eq!(engine.catalog_revision(), 4);
}

#[test]
fn status_methods_reject_unknown_and_procedural_ids() {
    let mut engine = EngineState::new();
    assert_eq!(
        engine.mark_asset_ready("asset.missing").unwrap_err(),
        EngineError::UnknownAsset {
            id: "asset.missing".to_owned(),
        }
    );
    assert_eq!(
        engine
            .mark_asset_failed("asset.missing", "why")
            .unwrap_err(),
        EngineError::UnknownAsset {
            id: "asset.missing".to_owned(),
        }
    );
    engine
        .load_model_json(&procedural_json("prop.test", [0.0, 0.0, 0.0]))
        .unwrap();
    // A procedural id exists in the catalog but is not an external asset: status
    // APIs must not pretend it has a load lifecycle.
    assert_eq!(
        engine.mark_asset_ready("prop.test").unwrap_err(),
        EngineError::UnknownAsset {
            id: "prop.test".to_owned(),
        }
    );
    assert_eq!(
        engine.mark_asset_failed("prop.test", "why").unwrap_err(),
        EngineError::UnknownAsset {
            id: "prop.test".to_owned(),
        }
    );
    assert_eq!(engine.asset_status("prop.test"), None);
    assert_eq!(engine.asset_error("prop.test"), None);
    assert_eq!(engine.asset_descriptor("prop.test"), None);
}

#[test]
fn pending_asset_ids_follow_catalog_order() {
    let mut engine = EngineState::new();
    engine
        .load_asset_json(&manifest("asset.first").to_string())
        .unwrap();
    engine
        .load_model_json(&procedural_json("prop.middle", [0.0, 0.0, 0.0]))
        .unwrap();
    engine
        .load_asset_json(&manifest("asset.last").to_string())
        .unwrap();
    assert_eq!(
        engine.pending_asset_ids(),
        vec!["asset.first", "asset.last"]
    );
    // Catalog (scene/snapshot) order is the registration order across formats.
    let snapshot = engine.snapshot();
    let ids: Vec<&str> = snapshot
        .models
        .iter()
        .map(|model| model.id.as_str())
        .collect();
    assert_eq!(ids, vec!["asset.first", "prop.middle", "asset.last"]);
    engine.mark_asset_ready("asset.first").unwrap();
    assert_eq!(engine.pending_asset_ids(), vec!["asset.last"]);
}

#[test]
fn cutscene_tracks_can_override_a_pending_external_root() {
    let mut engine = EngineState::new();
    // Cutscene authorship stays on procedural models in this iteration; the track
    // targets the external id, which is registered pending.
    let director = json!({
        "schema": "cinematic.model/v1",
        "id": "prop.director",
        "name": "Director",
        "root": {
            "name": "body",
            "geometry": {"kind": "cuboid", "size": [1.0, 1.0, 1.0]}
        },
        "cutscene": {
            "id": "shot.arrival",
            "duration": 2.0,
            "camera": [
                { "time": 0.0, "position": [0.0, 2.0, -10.0], "target": [0.0, 1.0, 0.0] },
                { "time": 2.0, "position": [0.0, 2.0, -8.0], "target": [0.0, 1.0, 0.0] }
            ],
            "tracks": [
                {
                    "target": "asset.actor",
                    "keys": [
                        { "time": 0.0, "offset": [4.0, 0.0, 0.0], "heading_deg": 90.0 },
                        { "time": 2.0, "offset": [4.0, 0.0, 0.0], "heading_deg": 90.0 }
                    ]
                }
            ]
        }
    })
    .to_string();
    engine.load_model_json(&director).unwrap();
    let mut value = manifest("asset.actor");
    value["root"] = json!({ "transform": { "translation": [10.0, 0.0, -4.0] } });
    engine.load_asset_json(&value.to_string()).unwrap();

    engine.play_cutscene("shot.arrival").unwrap();
    assert!(engine.cutscene_metadata().unresolved_targets.is_empty());
    // Declared bounds center is [10,1,-4]; track pose T = center + offset - R*center
    // with R = Ry(90): R(center) = [-4,1,-10] -> T = [18,0,6].
    let pose = engine.render_pose("asset.actor").unwrap();
    assert_eq!(pose.rotation_y_deg, 90.0);
    assert_close(pose.translation, [18.0, 0.0, 6.0], 1.0e-5);
    // Track keys hold their values across the segment.
    engine.advance(0.5, cinematic_core::MovementInput::default());
    let pose = engine.render_pose("asset.actor").unwrap();
    assert_close(pose.translation, [18.0, 0.0, 6.0], 1.0e-5);
    // The external entity summary uses the same presentation pose.
    let entity = engine.entity_summary("asset.actor").unwrap();
    assert_close(entity.position, [14.0, 1.0, -4.0], 1.0e-5);
    assert_eq!(entity.rotation_y_deg, 90.0);

    // A controlled root wins over the track: possession pauses the timeline and the
    // pending external actor returns to its runtime pose.
    engine.take_control("asset.actor").unwrap();
    assert_eq!(
        engine.cutscene_status(),
        cinematic_core::CutsceneStatus::Paused
    );
    assert_eq!(
        engine.render_pose("asset.actor").unwrap(),
        cinematic_core::RenderPose {
            translation: [0.0, 0.0, 0.0],
            rotation_y_deg: 0.0,
        }
    );
}

#[test]
fn schema_document_and_example_manifest_stay_in_sync() {
    let schema: Value = serde_json::from_str(include_str!("../../../assets/schema.json")).unwrap();
    assert_eq!(
        schema["$schema"],
        "https://json-schema.org/draft/2020-12/schema"
    );
    assert_eq!(schema["title"], "Cinematic Engine External Asset v1");
    assert_eq!(schema["properties"]["schema"]["const"], ASSET_SCHEMA);
    assert_eq!(
        schema["required"],
        json!(["schema", "id", "name", "source", "bounds", "root"])
    );
    assert_eq!(schema["additionalProperties"], false);
    assert_eq!(schema["$defs"]["source"]["required"], json!(["uri"]));
    assert_eq!(
        schema["$defs"]["source"]["properties"]["uri"]["pattern"],
        "^[A-Za-z0-9._~-]+(?:/[A-Za-z0-9._~-]+)*\\.glb$"
    );
    assert_eq!(
        schema["$defs"]["source"]["properties"]["scene"]["maximum"],
        4096
    );
    assert_eq!(
        schema["$defs"]["source"]["properties"]["animation"]["$ref"],
        "#/$defs/animation"
    );
    assert_eq!(
        schema["$defs"]["animation"]["properties"]["autoplay"]["default"],
        true
    );
    assert_eq!(
        schema["$defs"]["animation"]["properties"]["repeat"]["default"],
        true
    );
    assert_eq!(schema["$defs"]["bounds"]["required"], json!(["min", "max"]));
    assert_eq!(
        schema["$defs"]["bounds"]["properties"]["min"]["$ref"],
        "#/$defs/extentVec3"
    );
    assert_eq!(
        schema["$defs"]["bounds"]["properties"]["max"]["$ref"],
        "#/$defs/extentVec3"
    );
    assert_eq!(
        schema["$defs"]["root"]["properties"]["controllable"]["default"],
        true
    );
    assert_eq!(schema["$defs"]["eye"]["required"], json!(["offset"]));
    assert_eq!(
        schema["$defs"]["provenance"]["properties"]["url"]["pattern"],
        "^https?://\\S+$"
    );

    // The checked-in example is a real, valid manifest (and stays pending when
    // registered). Its URI is illustrative: no GLB is shipped in this iteration.
    let example = include_str!("../../../assets/example.asset.json");
    let file = parse_asset_json(example).unwrap();
    assert_eq!(file.id, "asset.example-human");
    assert_eq!(file.name, "Example Human (manifest only)");
    assert_eq!(file.group.as_deref(), Some("assets"));
    assert_eq!(file.source.uri, "assets/people/example-human.glb");
    assert_eq!(file.source.scene, 0);
    assert_eq!(file.source.animation, Some(default_animation()));
    assert_eq!(file.bounds.min, [-0.35, 0.0, -0.22]);
    assert_eq!(file.bounds.max, [0.35, 1.75, 0.22]);
    assert_eq!(file.root.transform, Transform::default());
    assert!(file.root.controllable);
    assert_eq!(
        file.eye,
        Some(AssetEye {
            offset: [0.0, 0.745, 0.06],
        })
    );
    let provenance = file.provenance.unwrap();
    assert_eq!(provenance.license.as_deref(), Some("CC0-1.0"));
    assert_eq!(provenance.author.as_deref(), Some("Example Author"));
    assert_eq!(
        provenance.url.as_deref(),
        Some("https://creativecommons.org/publicdomain/zero/1.0/")
    );

    let mut engine = EngineState::new();
    engine.load_asset_json(example).unwrap();
    assert_eq!(
        engine.asset_status("asset.example-human"),
        Some(AssetStatus::Pending)
    );
    let generated = &engine.models()[0];
    assert_eq!(generated.bounds.min, [-0.35, 0.0, -0.22]);
    assert_eq!(generated.bounds.max, [0.35, 1.75, 0.22]);
    assert_eq!(generated.bounds.center(), [0.0, 0.875, 0.0]);
    // The authored eye anchor is relative to the scene bounds center.
    assert_eq!(
        generated.asset.as_ref().unwrap().eye,
        Some([0.0, 0.745, 0.06])
    );
}
