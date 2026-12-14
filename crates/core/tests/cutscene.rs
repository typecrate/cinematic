// Portable cutscene lifecycle tests: play/pause/resume/seek/stop, completion and
// looping, camera reservation/restore, possession/user interruption, presentation
// tracks, unresolved targets, duplicate ids, and validation. No Bevy/GPU.
use cinematic_core::{
    EngineError, EngineState, MovementInput, ViewMode, parse_model_json, sample_track,
};
use serde_json::{Value, json};

fn actor_json(id: &str, translation: [f64; 3]) -> String {
    json!({
        "schema": "cinematic.model/v1",
        "id": id,
        "name": "Actor",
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

fn camera_keys() -> Value {
    json!([
        {"time": 0.0, "position": [0.0, 10.0, 20.0], "target": [10.0, 0.0, 0.0]},
        {"time": 10.0, "position": [10.0, 10.0, 20.0], "target": [10.0, 0.0, 0.0]}
    ])
}

fn cutscene(id: &str, looping: bool, tracks: Value) -> Value {
    json!({
        "id": id,
        "name": "Test Tour",
        "duration": 10.0,
        "loop": looping,
        "camera": camera_keys(),
        "tracks": tracks
    })
}

fn source_json(id: &str, cutscene: Value) -> String {
    json!({
        "schema": "cinematic.model/v1",
        "id": id,
        "name": "Tour Source",
        "root": {
            "name": "body",
            "geometry": {"kind": "cuboid", "size": [2.0, 2.0, 2.0]},
            "transform": {
                "translation": [0.0, 0.0, 0.0],
                "rotation_deg": [0.0, 0.0, 0.0],
                "scale": [1.0, 1.0, 1.0]
            }
        },
        "cutscene": cutscene
    })
    .to_string()
}

fn engine_with_tour() -> EngineState {
    let mut engine = EngineState::new();
    engine
        .load_model_json(&source_json(
            "prop.source",
            cutscene("tour.test", false, json!([])),
        ))
        .unwrap();
    engine
}

fn assert_close(actual: [f32; 3], expected: [f32; 3]) {
    for axis in 0..3 {
        assert!(
            (actual[axis] - expected[axis]).abs() <= 1.0e-5,
            "axis {axis}: {actual:?} != {expected:?}"
        );
    }
}

#[test]
fn idle_cutscene_snapshot_is_compact_and_zeroed() {
    let engine = EngineState::new();
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.cutscene.id, None);
    assert_eq!(snapshot.cutscene.status, "idle");
    assert_eq!(snapshot.cutscene.time, 0.0);
    assert_eq!(snapshot.cutscene.duration, 0.0);
    assert!(!snapshot.cutscene.camera_active);
    assert!(snapshot.cutscene.unresolved_targets.is_empty());
    let value: Value = serde_json::from_str(&engine.snapshot_json().unwrap()).unwrap();
    assert_eq!(value["cutscene"]["status"], "idle");
    assert_eq!(value["cutscene"]["cameraActive"], false);
    assert_eq!(value["cutscene"]["unresolvedTargets"], json!([]));
}

#[test]
fn play_pause_seek_resume_complete_and_stop_restore_camera_and_view() {
    let mut engine = engine_with_tour();
    engine.select("prop.source").unwrap();
    engine.set_view("pov").unwrap();
    let camera_before = engine.camera();
    let view_before = engine.view();
    assert_eq!(view_before, ViewMode::Pov);

    engine.play_cutscene("tour.test").unwrap();
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.cutscene.id.as_deref(), Some("tour.test"));
    assert_eq!(snapshot.cutscene.status, "playing");
    assert_eq!(snapshot.cutscene.time, 0.0);
    assert_eq!(snapshot.cutscene.duration, 10.0);
    assert!(snapshot.cutscene.camera_active);
    assert_close(snapshot.camera.position, [0.0, 10.0, 20.0]);
    assert_close(snapshot.camera.target, [10.0, 0.0, 0.0]);

    // 0.25 s over a 10 s smoothstep segment: raw = 0.025, eased = 0.00184375,
    // so the camera x is 10 * eased = 0.0184375.
    engine.advance(0.25, MovementInput::default());
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.cutscene.time, 0.25);
    assert_close(snapshot.camera.position, [0.018_437_5, 10.0, 20.0]);

    engine.pause_cutscene().unwrap();
    let paused = engine.snapshot();
    assert_eq!(paused.cutscene.status, "paused");
    assert!(!paused.cutscene.camera_active);
    let revision = engine.revision();
    engine.advance(1.0, MovementInput::default());
    assert_eq!(engine.revision(), revision);
    assert_eq!(engine.snapshot().cutscene.time, 0.25);

    // Paused scrubbing moves the visible frame but stays paused/camera-inactive.
    engine.seek_cutscene(5.0).unwrap();
    let scrubbed = engine.snapshot();
    assert_eq!(scrubbed.cutscene.time, 5.0);
    assert_eq!(scrubbed.cutscene.status, "paused");
    assert!(!scrubbed.cutscene.camera_active);
    assert_close(scrubbed.camera.position, [5.0, 10.0, 20.0]);

    // Non-finite seeks are rejected; out-of-range values clamp to [0, duration].
    let error = engine.seek_cutscene(f64::NAN).unwrap_err();
    assert_eq!(
        error,
        EngineError::InvalidInput {
            field: "cutscene time",
            reason: "must be finite"
        }
    );
    assert_eq!(engine.snapshot().cutscene.time, 5.0);
    engine.seek_cutscene(-100.0).unwrap();
    assert_eq!(engine.snapshot().cutscene.time, 0.0);
    engine.seek_cutscene(1_000.0).unwrap();
    assert_eq!(engine.snapshot().cutscene.time, 10.0);

    // Resume then let the non-loop timeline complete and hold the final pose.
    engine.seek_cutscene(5.0).unwrap();
    engine.resume_cutscene().unwrap();
    assert_eq!(engine.snapshot().cutscene.status, "playing");
    for _ in 0..20 {
        engine.advance(0.25, MovementInput::default());
    }
    let completed = engine.snapshot();
    assert_eq!(completed.cutscene.status, "completed");
    assert_eq!(completed.cutscene.time, 10.0);
    assert!(!completed.cutscene.camera_active);
    assert_close(completed.camera.position, [10.0, 10.0, 20.0]);
    let revision = engine.revision();
    engine.advance(1.0, MovementInput::default());
    assert_eq!(engine.revision(), revision);

    // Stop restores the camera and POV view reserved before play.
    engine.stop_cutscene().unwrap();
    let stopped = engine.snapshot();
    assert_eq!(stopped.cutscene.status, "idle");
    assert_eq!(stopped.cutscene.id, None);
    assert_eq!(stopped.cutscene.time, 0.0);
    assert_eq!(stopped.view, "pov");
    assert_eq!(stopped.view, view_before.as_str());
    assert_close(stopped.camera.position, camera_before.position);
    assert_close(stopped.camera.target, camera_before.target);
    assert_eq!(stopped.camera.distance, camera_before.distance);

    // No active timeline: pause/resume/seek are errors, stop is a safe no-op.
    assert_eq!(
        engine.pause_cutscene().unwrap_err(),
        EngineError::NoActiveCutscene
    );
    assert_eq!(
        engine.resume_cutscene().unwrap_err(),
        EngineError::NoActiveCutscene
    );
    assert_eq!(
        engine.seek_cutscene(1.0).unwrap_err(),
        EngineError::NoActiveCutscene
    );
    engine.stop_cutscene().unwrap();
}

#[test]
fn seek_while_controlled_updates_clock_without_stealing_camera() {
    let mut engine = engine_with_tour();
    engine
        .load_model_json(&actor_json("prop.actor", [10.0, 0.0, 0.0]))
        .unwrap();
    engine.play_cutscene("tour.test").unwrap();
    engine.take_control("prop.actor").unwrap();
    let camera_owned = engine.camera();
    let selection = engine.selected_id().map(str::to_owned);

    engine.seek_cutscene(7.0).unwrap();
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.cutscene.time, 7.0);
    assert_eq!(snapshot.cutscene.status, "paused");
    assert_eq!(snapshot.controlled.as_deref(), Some("prop.actor"));
    assert_eq!(snapshot.selected, selection);
    assert_eq!(snapshot.camera, camera_owned);
}

#[test]
fn cutscene_camera_angles_use_position_minus_target_so_orbit_and_zoom_keep_the_ray() {
    // Literal non-symmetric pose: the old target-position delta produced yaw
    // 180°+atan2(23,29) and pitch -asin(8/d), mirroring the camera through the
    // target and below the waterline on the first paused orbit/zoom refresh.
    let mut engine = EngineState::new();
    engine
        .load_model_json(&source_json(
            "prop.source",
            json!({
                "id": "tour.orbit",
                "duration": 10.0,
                "camera": [
                    {"time": 0.0, "position": [23.0, 10.0, 29.0], "target": [0.0, 2.0, 0.0]},
                    {"time": 10.0, "position": [23.0, 10.0, 29.0], "target": [0.0, 2.0, 0.0]}
                ]
            }),
        ))
        .unwrap();
    engine.play_cutscene("tour.orbit").unwrap();
    engine.advance(0.25, MovementInput::default());
    let played = engine.camera();
    assert_close(played.position, [23.0, 10.0, 29.0]);
    assert_close(played.target, [0.0, 2.0, 0.0]);
    let delta = [23.0_f32, 8.0, 29.0];
    let distance = (delta[0] * delta[0] + delta[1] * delta[1] + delta[2] * delta[2]).sqrt();
    let expected_yaw = delta[0].atan2(delta[2]).to_degrees();
    let expected_pitch = (delta[1] / distance).asin().to_degrees();
    assert!((played.distance - distance).abs() < 1.0e-4);
    assert!(
        (played.yaw_deg - expected_yaw).abs() < 1.0e-4,
        "yaw {} != position-target yaw {expected_yaw}",
        played.yaw_deg
    );
    assert!(
        (played.pitch_deg - expected_pitch).abs() < 1.0e-4,
        "pitch {} != position-target pitch {expected_pitch}",
        played.pitch_deg
    );
    // Convention check: camera is in +X/+Y/+Z from the target, i.e. yaw 0 faces
    // +Z and positive pitch lifts the camera above the target.
    assert!(played.yaw_deg > 0.0 && played.yaw_deg < 90.0);
    assert!(played.pitch_deg > 0.0);

    // A zero orbit delta only pauses and refreshes: the exact cinematic pose must
    // survive, not invert through the target.
    engine.orbit(0.0, 0.0).unwrap();
    let refreshed = engine.camera();
    assert_close(refreshed.position, played.position);
    assert_eq!(engine.snapshot().cutscene.status, "paused");
    for axis in 0..3 {
        let before = played.position[axis] - played.target[axis];
        let after = refreshed.position[axis] - refreshed.target[axis];
        assert!(
            before.signum() == after.signum(),
            "direction component {axis} flipped after orbit(0,0): {before} -> {after}"
        );
    }

    // Paused zoom moves radially along the same target->camera ray. With the old
    // inverted angles this landed at target - 0.88*delta (y = 2 - 7.04 < 0).
    engine.zoom(1.0).unwrap();
    let zoomed = engine.camera();
    let expected = [
        0.0 + delta[0] * 0.88,
        2.0 + delta[1] * 0.88,
        0.0 + delta[2] * 0.88,
    ];
    assert_close(zoomed.position, expected);
    assert!(zoomed.position[1] > zoomed.target[1]);
    assert!(zoomed.position[1] > 0.0);
    for axis in 0..3 {
        let ratio = (zoomed.position[axis] - zoomed.target[axis])
            / (played.position[axis] - played.target[axis]);
        assert!(
            (ratio - 0.88).abs() < 1.0e-4,
            "zoom axis {axis} is not radial (ratio {ratio})"
        );
    }
}

#[test]
fn stop_while_controlled_preserves_the_possession_camera_and_release_stays_idle() {
    let mut engine = engine_with_tour();
    engine
        .load_model_json(&actor_json("prop.actor", [10.0, 0.0, 0.0]))
        .unwrap();
    let pre_play_camera = engine.camera();
    let pre_play_view = engine.view();
    engine.play_cutscene("tour.test").unwrap();
    engine.take_control("prop.actor").unwrap();
    let owned_camera = engine.camera();
    let owned_view = engine.view();
    let owned_selection = engine.selected_id().map(str::to_owned);
    assert_eq!(owned_view, ViewMode::Follow);

    engine.stop_cutscene().unwrap();
    let stopped = engine.snapshot();
    assert_eq!(stopped.cutscene.status, "idle");
    assert_eq!(stopped.cutscene.id, None);
    assert_eq!(stopped.controlled.as_deref(), Some("prop.actor"));
    assert_eq!(stopped.selected, owned_selection);
    assert_eq!(stopped.view, owned_view.as_str());
    // Exact preservation: no restore of the reserved pre-play camera/view.
    assert_eq!(stopped.camera, owned_camera);
    assert_ne!(stopped.view, pre_play_view.as_str());
    assert_ne!(stopped.camera, pre_play_camera);

    // Possession still moves the actor after Stop; the timeline cannot have stolen
    // the camera or reset the controlled pose selection.
    let before = engine.entity_summary("prop.actor").unwrap().position;
    engine.advance(
        0.25,
        MovementInput {
            forward: 1.0,
            ..Default::default()
        },
    );
    let after = engine.entity_summary("prop.actor").unwrap().position;
    assert!((after[2] - before[2] - 1.25).abs() < 1.0e-4);
    assert_eq!(engine.controlled_id(), Some("prop.actor"));

    // Release must not resurrect the discarded pre-play reservation or auto-resume.
    engine.release_control().unwrap();
    let released = engine.snapshot();
    assert_eq!(released.cutscene.status, "idle");
    assert_eq!(released.cutscene.id, None);
    assert_eq!(released.controlled, None);
    assert_eq!(released.view, ViewMode::Follow.as_str());
    assert_ne!(released.camera, pre_play_camera);
}

#[test]
fn unloading_the_playing_source_while_controlled_preserves_possession_camera() {
    let mut engine = engine_with_tour();
    engine
        .load_model_json(&actor_json("prop.actor", [10.0, 0.0, 0.0]))
        .unwrap();
    let pre_play_camera = engine.camera();
    engine.play_cutscene("tour.test").unwrap();
    engine.take_control("prop.actor").unwrap();
    let owned_camera = engine.camera();
    let owned_view = engine.view();

    engine.unload_model("prop.source").unwrap();
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.cutscene.status, "idle");
    assert_eq!(snapshot.cutscene.id, None);
    assert_eq!(snapshot.controlled.as_deref(), Some("prop.actor"));
    assert_eq!(snapshot.view, owned_view.as_str());
    assert_eq!(snapshot.camera, owned_camera);
    assert_eq!(snapshot.entity_count, 1);
    assert_eq!(snapshot.models[0].id, "prop.actor");

    // Control still moves after the source unload, and release does not restore the
    // discarded pre-play camera or auto-resume the removed timeline.
    let before = engine.entity_summary("prop.actor").unwrap().position;
    engine.advance(
        0.25,
        MovementInput {
            forward: 1.0,
            ..Default::default()
        },
    );
    let after = engine.entity_summary("prop.actor").unwrap().position;
    assert!((after[2] - before[2] - 1.25).abs() < 1.0e-4);
    engine.release_control().unwrap();
    let released = engine.snapshot();
    assert_eq!(released.cutscene.status, "idle");
    assert_eq!(released.controlled, None);
    assert_eq!(released.view, ViewMode::Follow.as_str());
    assert_ne!(released.camera, pre_play_camera);
}

#[test]
fn unloading_the_playing_only_source_returns_a_ready_finite_empty_scene() {
    let mut engine = EngineState::new();
    engine.mark_frame_ready();
    engine
        .load_model_json(&source_json(
            "prop.source",
            cutscene("tour.source", false, json!([])),
        ))
        .unwrap();
    engine.select("prop.source").unwrap();
    engine.play_cutscene("tour.source").unwrap();
    engine.advance(0.25, MovementInput::default());

    engine.unload_model("prop.source").unwrap();
    let snapshot = engine.snapshot();
    assert!(snapshot.ready);
    assert_eq!(snapshot.entity_count, 0);
    assert!(snapshot.entities.is_empty());
    assert_eq!(snapshot.cutscene.status, "idle");
    assert_eq!(snapshot.cutscene.id, None);
    assert_eq!(snapshot.view, "orbit");
    // The saved camera referenced the removed root; the empty-scene fallback must
    // still yield a finite frame instead of NaN/stale POV distance 0.
    assert!(
        snapshot
            .camera
            .position
            .iter()
            .all(|value| value.is_finite())
    );
    assert!(snapshot.camera.target.iter().all(|value| value.is_finite()));
    assert!(snapshot.camera.distance.is_finite() && snapshot.camera.distance > 0.0);
    assert_eq!(snapshot.camera.target, [0.0, 1.5, 0.0]);
}

#[test]
fn entity_heading_interpolates_the_shortest_signed_arc_and_holds_endpoints_exactly() {
    let file = parse_model_json(&source_json(
        "prop.heading",
        json!({
            "id": "tour.heading",
            "duration": 10.0,
            "camera": camera_keys(),
            "tracks": [
                {
                    "target": "actor.wrap",
                    "keys": [
                        {"time": 0.0, "heading_deg": 350.0},
                        {"time": 10.0, "heading_deg": 10.0}
                    ]
                },
                {
                    "target": "actor.negative",
                    "keys": [
                        {"time": 0.0, "heading_deg": 160.0},
                        {"time": 10.0, "heading_deg": -160.0}
                    ]
                }
            ]
        }),
    ))
    .unwrap();
    let cutscene = file.cutscene.as_ref().unwrap();

    // 350 -> 10 is +20 through 0, not -340; halfway is 360 ≡ 0 modulo 360.
    let (_, halfway) = sample_track(cutscene, "actor.wrap", 5.0).unwrap();
    assert!(
        halfway.rem_euclid(360.0).abs() < 1.0e-5,
        "350->10 halfway should be 0 modulo 360, got {halfway}"
    );
    // Endpoint/hold uses the authored key exactly, not the generic lerp endpoint.
    let (_, final_wrap) = sample_track(cutscene, "actor.wrap", 10.0).unwrap();
    assert_eq!(final_wrap, 10.0);
    let (_, held_wrap) = sample_track(cutscene, "actor.wrap", 25.0).unwrap();
    assert_eq!(held_wrap, 10.0);

    // 160 -> -160 shortest signed delta is +40 (through 180), halfway 180.
    let (_, halfway_negative) = sample_track(cutscene, "actor.negative", 5.0).unwrap();
    assert_eq!(halfway_negative, 180.0);
    let (_, final_negative) = sample_track(cutscene, "actor.negative", 10.0).unwrap();
    assert_eq!(final_negative, -160.0);
    let (_, held_negative) = sample_track(cutscene, "actor.negative", 25.0).unwrap();
    assert_eq!(held_negative, -160.0);
}

#[test]
fn loop_wraps_time_and_keeps_playing() {
    let mut engine = EngineState::new();
    engine
        .load_model_json(&source_json(
            "prop.source",
            json!({
                "id": "tour.loop",
                "duration": 2.0,
                "loop": true,
                "camera": [
                    {"time": 0.0, "position": [0.0, 10.0, 20.0], "target": [10.0, 0.0, 0.0]},
                    {"time": 2.0, "position": [2.0, 10.0, 20.0], "target": [10.0, 0.0, 0.0]}
                ]
            }),
        ))
        .unwrap();
    engine.play_cutscene("tour.loop").unwrap();
    for _ in 0..9 {
        engine.advance(0.25, MovementInput::default());
    }
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.cutscene.status, "playing");
    assert!((snapshot.cutscene.time - 0.25).abs() < 1.0e-9);
    assert!(snapshot.cutscene.camera_active);
    // Raw segment progress 0.125 -> smoothstep 0.04296875 -> x = 0.0859375.
    assert_close(snapshot.camera.position, [0.085_937_5, 10.0, 20.0]);
}

#[test]
fn unknown_cutscene_and_play_while_controlled_are_rejected_without_state_change() {
    let mut engine = engine_with_tour();
    let camera_before = engine.camera();
    let error = engine.play_cutscene("tour.missing").unwrap_err();
    assert_eq!(
        error,
        EngineError::UnknownCutscene {
            id: "tour.missing".to_owned()
        }
    );
    assert_eq!(engine.snapshot().camera, camera_before);
    assert_eq!(engine.snapshot().cutscene.status, "idle");

    engine.take_control("prop.source").unwrap();
    let error = engine.play_cutscene("tour.test").unwrap_err();
    assert_eq!(
        error,
        EngineError::CutsceneWhileControlled {
            id: "tour.test".to_owned(),
            controlled: "prop.source".to_owned()
        }
    );
    assert_eq!(engine.snapshot().cutscene.status, "idle");
}

#[test]
fn take_control_pauses_and_clears_camera_ownership_then_resume_is_explicit() {
    let mut engine = engine_with_tour();
    engine
        .load_model_json(&actor_json("prop.actor", [10.0, 0.0, 0.0]))
        .unwrap();
    engine.play_cutscene("tour.test").unwrap();
    engine.seek_cutscene(5.0).unwrap();
    assert_eq!(engine.snapshot().cutscene.time, 5.0);

    // Possession wins: timeline freezes, cinematic camera releases immediately.
    engine.take_control("prop.actor").unwrap();
    let after_take = engine.snapshot();
    assert_eq!(after_take.cutscene.status, "paused");
    assert!(!after_take.cutscene.camera_active);
    assert_eq!(after_take.cutscene.time, 5.0);
    assert_eq!(after_take.controlled.as_deref(), Some("prop.actor"));
    assert_eq!(after_take.view, "follow");
    assert_eq!(
        engine.resume_cutscene().unwrap_err(),
        EngineError::ResumeWhileControlled {
            id: "tour.test".to_owned(),
            controlled: "prop.actor".to_owned()
        }
    );

    engine.advance(
        0.25,
        MovementInput {
            forward: 1.0,
            ..Default::default()
        },
    );
    assert_eq!(
        engine.entity_summary("prop.actor").unwrap().position,
        [10.0, 0.0, 1.25]
    );
    assert_eq!(engine.snapshot().cutscene.time, 5.0);

    // Release does not auto-resume; an explicit resume restarts camera ownership.
    engine.release_control().unwrap();
    assert_eq!(engine.snapshot().cutscene.status, "paused");
    engine.resume_cutscene().unwrap();
    let resumed = engine.snapshot();
    assert_eq!(resumed.cutscene.status, "playing");
    assert!(resumed.cutscene.camera_active);
    assert_close(resumed.camera.position, [5.0, 10.0, 20.0]);
}

#[test]
fn user_orbit_select_or_reset_freezes_the_timeline_instead_of_being_overwritten() {
    let mut engine = engine_with_tour();
    engine.play_cutscene("tour.test").unwrap();
    engine.advance(0.25, MovementInput::default());
    let cutscene_camera = engine.camera();

    engine.orbit(10.0, 5.0).unwrap();
    let after_orbit = engine.snapshot();
    assert_eq!(after_orbit.cutscene.status, "paused");
    assert!(!after_orbit.cutscene.camera_active);
    assert_eq!(after_orbit.cutscene.time, 0.25);
    assert_ne!(after_orbit.camera, cutscene_camera);
    let revision = engine.revision();
    engine.advance(1.0, MovementInput::default());
    assert_eq!(engine.revision(), revision);
    assert_eq!(engine.snapshot().camera, after_orbit.camera);

    // A later explicit resume re-owns the camera at the frozen time.
    engine.resume_cutscene().unwrap();
    assert_eq!(engine.snapshot().cutscene.status, "playing");
    assert_ne!(engine.snapshot().camera, after_orbit.camera);

    // Selecting during playback pauses too; reset_camera is a user action as well.
    engine.orbit(1.0, 1.0).unwrap();
    engine.play_cutscene("tour.test").unwrap();
    assert_eq!(engine.snapshot().cutscene.status, "playing");
    engine.select("prop.source").unwrap();
    assert_eq!(engine.snapshot().cutscene.status, "paused");
    engine.play_cutscene("tour.test").unwrap();
    assert_eq!(engine.snapshot().cutscene.status, "playing");
    engine.reset_camera().unwrap();
    assert_eq!(engine.snapshot().cutscene.status, "paused");
}

#[test]
fn presentation_tracks_override_render_only_and_report_unresolved_targets() {
    let mut engine = EngineState::new();
    engine
        .load_model_json(&actor_json("prop.actor", [10.0, 0.0, 0.0]))
        .unwrap();
    let tracks = json!([
        {
            "target": "prop.actor",
            "keys": [
                {"time": 0.0, "offset": [0.0, 0.0, 0.0], "heading_deg": 0.0},
                {"time": 10.0, "offset": [4.0, 0.0, 0.0], "heading_deg": 90.0}
            ]
        },
        {
            "target": "prop.ghost",
            "keys": [{"time": 0.0, "offset": [1.0, 1.0, 1.0]}]
        }
    ]);
    engine
        .load_model_json(&source_json(
            "prop.source",
            cutscene("tour.tracks", false, tracks),
        ))
        .unwrap();
    let actor_base = engine.pose("prop.actor").unwrap();
    let actor_center = engine.entity_summary("prop.actor").unwrap().position;

    // Unresolved/unloaded targets are warnings in the snapshot, never load errors.
    engine.play_cutscene("tour.tracks").unwrap();
    assert_eq!(
        engine.snapshot().cutscene.unresolved_targets,
        vec!["prop.ghost".to_owned()]
    );

    // At t=5 the smoothstep track is halfway: offset [2,0,0], heading 45°.
    engine.seek_cutscene(5.0).unwrap();
    let summary = engine.entity_summary("prop.actor").unwrap();
    assert_close(summary.position, [actor_center[0] + 2.0, 0.0, 0.0]);
    assert!((summary.rotation_y_deg - 45.0).abs() < 1.0e-4);
    let rendered = engine.render_pose("prop.actor").unwrap();
    assert!((rendered.rotation_y_deg - 45.0).abs() < 1.0e-4);
    // RuntimePose is untouched; presentation is a separate layer.
    assert_eq!(engine.pose("prop.actor").unwrap(), actor_base);
    assert_eq!(engine.pose("prop.actor").unwrap().offset, [0.0, 0.0, 0.0]);

    // Controlled roots win: taking control pauses playback and drops the override.
    engine.take_control("prop.actor").unwrap();
    let controlled = engine.entity_summary("prop.actor").unwrap();
    assert_close(controlled.position, actor_center);
    assert_eq!(controlled.rotation_y_deg, 0.0);
    assert_eq!(engine.pose("prop.actor").unwrap(), actor_base);
    assert_eq!(engine.snapshot().cutscene.status, "paused");
}

#[test]
fn unloading_a_track_target_keeps_playing_and_updates_unresolved_list() {
    let mut engine = EngineState::new();
    engine
        .load_model_json(&actor_json("prop.actor", [10.0, 0.0, 0.0]))
        .unwrap();
    let tracks = json!([{
        "target": "prop.actor",
        "keys": [
            {"time": 0.0, "offset": [0.0, 0.0, 0.0]},
            {"time": 10.0, "offset": [4.0, 0.0, 0.0]}
        ]
    }]);
    engine
        .load_model_json(&source_json(
            "prop.source",
            cutscene("tour.tracks", false, tracks),
        ))
        .unwrap();
    engine.play_cutscene("tour.tracks").unwrap();
    assert!(engine.snapshot().cutscene.unresolved_targets.is_empty());
    engine.unload_model("prop.actor").unwrap();
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.cutscene.status, "playing");
    assert_eq!(
        snapshot.cutscene.unresolved_targets,
        vec!["prop.actor".to_owned()]
    );
    engine.advance(0.25, MovementInput::default());
    assert_eq!(engine.snapshot().cutscene.status, "playing");
}

#[test]
fn unloading_the_source_model_stops_the_timeline_and_restores_camera() {
    let mut engine = EngineState::new();
    engine
        .load_model_json(&actor_json("prop.actor", [10.0, 0.0, 0.0]))
        .unwrap();
    engine
        .load_model_json(&source_json(
            "prop.source",
            cutscene("tour.source", false, json!([])),
        ))
        .unwrap();
    let camera_before = engine.camera();
    engine.play_cutscene("tour.source").unwrap();
    engine.advance(0.25, MovementInput::default());
    assert_eq!(engine.snapshot().cutscene.status, "playing");

    engine.unload_model("prop.source").unwrap();
    let snapshot = engine.snapshot();
    assert_eq!(snapshot.cutscene.status, "idle");
    assert_eq!(snapshot.cutscene.id, None);
    assert_eq!(snapshot.entity_count, 1);
    assert_eq!(snapshot.models[0].id, "prop.actor");
    assert_close(snapshot.camera.position, camera_before.position);
    assert_close(snapshot.camera.target, camera_before.target);
}

#[test]
fn duplicate_cutscene_ids_and_invalid_cutscenes_are_rejected_atomically() {
    let mut engine = EngineState::new();
    engine
        .load_model_json(&source_json(
            "prop.source-a",
            cutscene("tour.same", false, json!([])),
        ))
        .unwrap();
    let error = engine
        .load_model_json(&source_json(
            "prop.source-b",
            cutscene("tour.same", false, json!([])),
        ))
        .unwrap_err();
    assert_eq!(
        error,
        cinematic_core::ModelError::DuplicateCutsceneId {
            id: "tour.same".to_owned(),
            registered_by: "prop.source-a".to_owned()
        }
    );
    assert_eq!(engine.snapshot().entity_count, 1);

    let invalid = [
        (
            "bad duration",
            json!({"id": "tour.bad", "duration": 0.0, "camera": camera_keys()}),
            "cutscene.duration",
        ),
        (
            "one camera key",
            json!({
                "id": "tour.bad",
                "duration": 10.0,
                "camera": [{"time": 0.0, "position": [0, 10, 20], "target": [0, 0, 0]}]
            }),
            "cutscene.camera",
        ),
        (
            "decreasing times",
            json!({
                "id": "tour.bad",
                "duration": 10.0,
                "camera": [
                    {"time": 5.0, "position": [0, 10, 20], "target": [0, 0, 0]},
                    {"time": 5.0, "position": [1, 10, 20], "target": [0, 0, 0]}
                ]
            }),
            "cutscene.camera.time",
        ),
        (
            "key beyond duration",
            json!({
                "id": "tour.bad",
                "duration": 10.0,
                "camera": [
                    {"time": 0.0, "position": [0, 10, 20], "target": [0, 0, 0]},
                    {"time": 11.0, "position": [1, 10, 20], "target": [0, 0, 0]}
                ]
            }),
            "cutscene.camera.time",
        ),
        (
            "degenerate view direction",
            json!({
                "id": "tour.bad",
                "duration": 10.0,
                "camera": [
                    {"time": 0.0, "position": [4.0, 2.0, 0.0], "target": [4.0, 2.0, 0.0]},
                    {"time": 10.0, "position": [1, 10, 20], "target": [0, 0, 0]}
                ]
            }),
            "cutscene.camera.position",
        ),
        (
            "degenerate near-zero view direction",
            json!({
                "id": "tour.bad",
                "duration": 10.0,
                "camera": [
                    {"time": 0.0, "position": [0.0, 2.0, 5.0], "target": [0.000_05, 2.0, 5.0]},
                    {"time": 10.0, "position": [1, 10, 20], "target": [0, 0, 0]}
                ]
            }),
            "cutscene.camera.position",
        ),
        (
            "bad id",
            json!({"id": "-bad", "duration": 10.0, "camera": camera_keys()}),
            "cutscene.id",
        ),
    ];
    for (label, value, expected_field) in invalid {
        let json = source_json("prop.invalid", value);
        let error = parse_model_json(&json).unwrap_err();
        match error {
            cinematic_core::ModelError::InvalidValue { field, .. } => {
                assert_eq!(field, expected_field, "{label}")
            }
            other => panic!("{label}: expected InvalidValue, got {other:?}"),
        }
    }
}

#[test]
fn command_json_exposes_cutscene_actions() {
    let mut engine = engine_with_tour();
    engine
        .command_json(r#"{"action":"play_cutscene","id":"tour.test"}"#)
        .unwrap();
    assert_eq!(engine.snapshot().cutscene.status, "playing");
    engine
        .command_json(r#"{"action":"seek_cutscene","time":4.0}"#)
        .unwrap();
    assert_eq!(engine.snapshot().cutscene.time, 4.0);
    engine
        .command_json(r#"{"action":"pause_cutscene"}"#)
        .unwrap();
    assert_eq!(engine.snapshot().cutscene.status, "paused");
    engine
        .command_json(r#"{"action":"resume_cutscene"}"#)
        .unwrap();
    assert_eq!(engine.snapshot().cutscene.status, "playing");
    engine
        .command_json(r#"{"action":"stop_cutscene"}"#)
        .unwrap();
    assert_eq!(engine.snapshot().cutscene.status, "idle");
}
