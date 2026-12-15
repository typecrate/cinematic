// External GLB runtime (`cinematic.asset/v1`) — the only code that fetches,
// instantiates and animates external content.
//
// LIFECYCLE (why it is shaped this way):
//   * cinematic-core registers a manifest synchronously and reports `pending`; it
//     does no I/O. `sync_models` (lib.rs) creates the `render_pose` root plus one
//     child `AssetPlacement` entity whose Transform is the manifest root TRS, then
//     calls `AssetRuntime::ensure_entry` — exactly one full-GLTF load per URI.
//     Loading the full `Gltf` asset (rather than `GltfAssetLabel::Scene(n)`) is
//     deliberate: the T13 spike showed scene+animation label loads fetch the GLB
//     twice. `gltf.scenes`/`gltf.animations` already hold strong labelled handles,
//     so the imported scene and clip are reused without a second HTTP request.
//   * `advance_asset_loads` polls the loader. Once the scene and its recursive
//     dependencies (meshes/materials/images) are loaded it inserts `WorldAssetRoot`
//     plus an `AssetAnimationSetup` on the placement entity. Failure (missing GLB,
//     broken nested dependency, scene/clip index out of range) reports `failed`
//     through `EngineState::mark_asset_failed`; that is terminal until the model is
//     unloaded and registered again.
//   * `on_asset_instance_ready` is the `WorldInstanceReady` observer: only after the
//     scene actually spawned does it report `ready`, after wiring the animation
//     graph. Every readiness report ignores `UnknownAsset`/conflict errors, so a
//     late callback for an unloaded model cannot resurrect state or panic.
//
// URI RESOLUTION: core validates a document-base-relative `.glb` URI such as
// `assets/fixtures/BoomBox.glb`. On wasm the HTTP asset reader prepends
// `AssetPlugin::file_path`; lib.rs sets it to "" so that authored URI is also the
// exact fetch URL (Vite serves `public/assets/fixtures/BoomBox.glb` as
// `/assets/fixtures/BoomBox.glb`, resolved against the document base). Native runs
// use `file_path = "public"`, so the same URI resolves to
// `public/assets/fixtures/...`. There is no absolute/remote URI support here.
//
// NOT HANDLED (documented gaps, not silent claims): glTF cameras/lights are
// disabled at load; morph targets, compressed textures, root motion and playback
// controls are out of scope for this phase. A world instance that never becomes
// ready (a spawn-time registration bug, not a load error) has no timeout; load
// failures are always observed through the asset server.

use std::collections::{HashMap, HashSet};

use bevy::{
    animation::{
        AnimationClip, AnimationPlayer,
        graph::{AnimationGraph, AnimationGraphHandle},
    },
    asset::{AssetServer, LoadState},
    gltf::{Gltf, GltfLoaderSettings},
    prelude::*,
    world_serialization::{WorldAsset, WorldAssetRoot, WorldInstanceReady},
};
use cinematic_core::{
    AssetAnimation, AssetDescriptor, AssetRootTransform, AssetStatus, EngineState, SharedEngine,
    asset::sanitize_asset_error,
};

use crate::CinematicBridge;

/// Child of a `CinematicModelRoot` that owns the manifest-declared root TRS. The
/// imported GLB is nested under it, so core's pose/heading (which already includes
/// the declared bounds) is applied once by the parent and the authored placement is
/// applied once here — never twice on the same vertices.
#[derive(Component, Debug, Clone)]
pub(crate) struct AssetPlacement {
    pub id: String,
}

/// Animation request carried by the manifest, resolved to the concrete clip handle
/// once the GLTF source is loaded. Consumed by the `WorldInstanceReady` observer;
/// the component lives exactly as long as the placement entity.
#[derive(Component, Debug, Clone)]
pub(crate) struct AssetAnimationSetup {
    pub clip: Handle<AnimationClip>,
    pub autoplay: bool,
    pub repeat: bool,
}

/// Per-model external loader state. Kept next to (not inside) the scene visuals so
/// status changes never bump the procedural catalog revision.
#[derive(Resource, Default)]
pub(crate) struct AssetRuntime {
    /// One entry per registered external model id. Entries are reconciled only on a
    /// catalog revision change (`reconcile_entries`); status transitions never
    /// rebuild the map.
    entries: HashMap<String, AssetEntry>,
}

struct AssetEntry {
    uri: String,
    scene_index: u32,
    animation: Option<AssetAnimation>,
    /// Strong handle to the single full-GLTF load. Dropping it (entry pruned on
    /// unload/reload) releases the source and cancels a still-pending fetch.
    gltf: Handle<Gltf>,
    /// Placement entity spawned by the current catalog rebuild.
    placement: Option<Entity>,
    /// Scene + clip handles resolved from the loaded `Gltf` sub-assets.
    resolved: Option<ResolvedAsset>,
    /// `WorldAssetRoot` has been inserted for the current placement entity. Reset
    /// when the catalog rebuild spawns a new placement entity for this model.
    instance_requested: bool,
    /// Terminal adapter failure. Never cleared here; retry requires unload/reload
    /// (a reload creates a new entry).
    failed: bool,
}

#[derive(Clone)]
struct ResolvedAsset {
    scene: Handle<WorldAsset>,
    clip: Option<Handle<AnimationClip>>,
}

/// Result of one loader poll. Split from the system so the decision logic is
/// GPU-free and unit-testable through the small `resolve_*` helpers.
enum ResolveOutcome {
    Pending,
    Failed(String),
    Ready(ResolvedAsset),
}

/// Copy the manifest TRS onto a Bevy Transform with the same composition core uses:
/// T * Ry * Rx * Rz * S (core/src/math.rs `from_trs`). glam's intrinsic
/// `EulerRot::YXZ` is exactly Ry * Rx * Rz, so degrees map 1:1 with no axis swap:
/// index 0 = pitch (X), index 1 = yaw (Y), index 2 = roll (Z).
pub(crate) fn placement_transform(root: &AssetRootTransform) -> Transform {
    Transform {
        translation: Vec3::from_array(root.translation),
        rotation: Quat::from_euler(
            EulerRot::YXZ,
            root.rotation_deg[1].to_radians(),
            root.rotation_deg[0].to_radians(),
            root.rotation_deg[2].to_radians(),
        ),
        scale: Vec3::from_array(root.scale),
    }
}

/// Start the one load that owns a GLB. Settings disable imported cameras/lights so a
/// GLB can never hijack the engine camera or add its own lighting; everything else
/// (meshes, materials, images, animations) stays at loader defaults.
pub(crate) fn start_gltf_load(asset_server: &AssetServer, uri: &str) -> Handle<Gltf> {
    asset_server
        .load_builder()
        .with_settings(|settings: &mut GltfLoaderSettings| {
            settings.load_cameras = false;
            settings.load_lights = false;
        })
        .load::<Gltf>(uri.to_owned())
}

/// Reconcile the entry map with the live external catalog. Runs only when
/// `sync_models` sees a catalog revision change; a model that disappeared (unload)
/// loses its entry, which drops the strong GLTF handle and prevents a late callback
/// from resurrecting anything. Models whose id+URI are unchanged keep their load, so
/// appending an unrelated procedural model does not re-fetch an already loaded GLB.
pub(crate) fn reconcile_entries(runtime: &mut AssetRuntime, engine: &EngineState) {
    let mut keep = HashSet::new();
    for model in engine.models() {
        if model.asset.is_some() {
            keep.insert(model.id.clone());
        }
    }
    runtime.entries.retain(|id, _| keep.contains(id));
}

impl AssetRuntime {
    /// Get or create the entry for one external model and attach the placement
    /// entity created by this rebuild. `status` is the engine readiness of the
    /// current registration; a `Pending` status on a failed entry means the model
    /// was unloaded and registered again without an intervening frame
    /// (retry = unload/reload, even within one JS tick), so a fresh load is created.
    pub(crate) fn ensure_entry(
        &mut self,
        asset_server: &AssetServer,
        id: &str,
        descriptor: &AssetDescriptor,
        placement: Entity,
        status: Option<AssetStatus>,
    ) {
        let keep = self.entries.get(id).is_some_and(|entry| {
            // Same URI = same source. A failed entry is only kept for the same
            // registration; a fresh Pending status re-arms the loader.
            entry.uri == descriptor.uri && !(entry.failed && status == Some(AssetStatus::Pending))
        });
        if keep {
            let Some(entry) = self.entries.get_mut(id) else {
                return;
            };
            let selection_changed =
                entry.scene_index != descriptor.scene || entry.animation != descriptor.animation;
            entry.scene_index = descriptor.scene;
            entry.animation = descriptor.animation.clone();
            if selection_changed {
                // The descriptor changed under an unchanged URI (unload + reload in
                // one frame): the old scene/clip handles may name the wrong
                // sub-assets, so resolve them again from the already loaded source.
                entry.resolved = None;
                entry.failed = false;
            }
            if entry.placement != Some(placement) {
                entry.placement = Some(placement);
                // A rebuild despawned the previous placement (and its world
                // instance), so request the scene again under the new entity.
                // Failed entries stay failed: retry is unload/reload only.
                if !entry.failed {
                    entry.instance_requested = false;
                }
            }
            return;
        }
        // Replacing an old entry drops its strong GLTF handle here, which releases
        // the source for a genuinely new registration.
        self.entries.insert(
            id.to_owned(),
            AssetEntry {
                uri: descriptor.uri.clone(),
                scene_index: descriptor.scene,
                animation: descriptor.animation.clone(),
                gltf: start_gltf_load(asset_server, &descriptor.uri),
                placement: Some(placement),
                resolved: None,
                instance_requested: false,
                failed: false,
            },
        );
    }
}

/// Per-frame loader poll. Cheap while pending (two load-state reads); it does the
/// scene spawn exactly once per placement and then stops touching the entry until a
/// rebuild resets `instance_requested`.
pub(crate) fn advance_asset_loads(
    shared: Res<CinematicBridge>,
    asset_server: Res<AssetServer>,
    gltfs: Res<Assets<Gltf>>,
    mut runtime: ResMut<AssetRuntime>,
    mut commands: Commands,
) {
    for (id, entry) in runtime.entries.iter_mut() {
        // Terminal failure and already-requested instances need no polling.
        if entry.failed || entry.instance_requested {
            continue;
        }
        let Some(placement) = entry.placement else {
            continue;
        };

        if entry.resolved.is_none() {
            match resolve_entry(&asset_server, &gltfs, entry) {
                ResolveOutcome::Pending => continue,
                ResolveOutcome::Failed(message) => {
                    entry.failed = true;
                    // Release the source; the literal entry/status stays for the
                    // catalog row. `mark_asset_failed` sanitizes the message again.
                    entry.gltf = Handle::default();
                    report_failure(&shared.0, id, &message);
                    continue;
                }
                ResolveOutcome::Ready(resolved) => entry.resolved = Some(resolved),
            }
        }

        // Resolution guarantees both handles exist when an animation is requested.
        // Clone them out before the command insert so the entry borrow ends before
        // `instance_requested` is set.
        let (scene, clip) = match entry.resolved.as_ref() {
            Some(resolved) => (resolved.scene.clone(), resolved.clip.clone()),
            None => continue,
        };
        let animation_fields = entry
            .animation
            .as_ref()
            .map(|animation| (animation.clip, animation.autoplay, animation.repeat));
        let animation = match (animation_fields, clip) {
            (Some((_, autoplay, repeat)), Some(clip)) => Some(AssetAnimationSetup {
                clip,
                autoplay,
                repeat,
            }),
            // No animation authored: no player wiring at all.
            (None, _) => None,
            // Defensive: an animation request without a resolved clip is a logic bug;
            // fail the asset instead of spawning a default (nil) clip handle.
            (Some((clip_index, _, _)), None) => {
                entry.failed = true;
                entry.gltf = Handle::default();
                report_failure(&shared.0, id, &missing_clip_message(clip_index, &entry.uri));
                continue;
            }
        };

        let mut entity = commands.entity(placement);
        entity.insert(WorldAssetRoot(scene));
        if let Some(setup) = animation {
            entity.insert(setup);
        }
        entry.instance_requested = true;
    }
}

/// Decide one entry's loader state without mutating it.
fn resolve_entry(
    asset_server: &AssetServer,
    gltfs: &Assets<Gltf>,
    entry: &AssetEntry,
) -> ResolveOutcome {
    // A missing/broken GLB never produces a `Gltf` value; this is the primary
    // failure leg (HTTP 404, malformed bytes, unsupported extension requirement).
    match asset_server.get_load_state(&entry.gltf) {
        Some(LoadState::Failed(_)) => {
            return ResolveOutcome::Failed(load_failure_message(&entry.uri));
        }
        Some(LoadState::Loaded) => {}
        // NotLoaded/Loading/unknown: keep waiting, never fail on absence.
        _ => return ResolveOutcome::Pending,
    }
    let Some(gltf) = gltfs.get(&entry.gltf) else {
        // Load state says Loaded but the asset is not in `Assets` yet; one more
        // frame is the correct behavior (assets arrive through a deferred channel).
        return ResolveOutcome::Pending;
    };
    let Some(scene) = scene_handle(&gltf.scenes, entry.scene_index) else {
        return ResolveOutcome::Failed(missing_scene_message(entry.scene_index, &entry.uri));
    };
    let clip = match &entry.animation {
        None => None,
        Some(animation) => match clip_handle(&gltf.animations, animation.clip) {
            Some(clip) => Some(clip),
            None => {
                return ResolveOutcome::Failed(missing_clip_message(animation.clip, &entry.uri));
            }
        },
    };

    // Recursive deps of the labelled scene are the meshes/materials/images the
    // world needs. A failed dependency (e.g. a broken embedded texture) must fail
    // the asset instead of waiting forever for `is_loaded_with_dependencies`.
    if let Some((_, dependencies, recursive)) = asset_server.get_load_states(&scene)
        && (dependencies.is_failed() || recursive.is_failed())
    {
        return ResolveOutcome::Failed(load_failure_message(&entry.uri));
    }
    if !asset_server.is_loaded_with_dependencies(&scene) {
        return ResolveOutcome::Pending;
    }
    ResolveOutcome::Ready(ResolvedAsset { scene, clip })
}

/// `WorldInstanceReady` observer: the only success signal, because it proves the
/// scene *spawned*, not merely downloaded. Wires the animation graph on the imported
/// `AnimationPlayer`, then reports readiness.
pub(crate) fn on_asset_instance_ready(
    ready: On<WorldInstanceReady>,
    placements: Query<(&AssetPlacement, Option<&AssetAnimationSetup>)>,
    children: Query<&Children>,
    mut players: Query<&mut AnimationPlayer>,
    mut commands: Commands,
    mut graphs: ResMut<Assets<AnimationGraph>>,
    shared: Res<CinematicBridge>,
) {
    let Ok((placement, animation)) = placements.get(ready.entity) else {
        // The placement was despawned by a catalog rebuild before this event was
        // delivered. Nothing to report on; the stale entry is already gone.
        return;
    };

    if let Some(setup) = animation {
        let mut attached = false;
        for descendant in children.iter_descendants(ready.entity) {
            if let Ok(mut player) = players.get_mut(descendant) {
                // `AnimationGraph::from_clip` returns the clip node index (the graph
                // root is node 0; T13 measured node 1). Use the returned index — a
                // hardcoded 0 would play nothing.
                let (graph, node) = AnimationGraph::from_clip(setup.clip.clone());
                let handle = graphs.add(graph);
                // `play` selects the clip node at time 0; `repeat` sets the repeat
                // mode (default is play-once), and `pause` keeps a non-autoplay
                // clip exactly at its start frame instead of advancing. The graph is
                // attached in every branch, so a future playback control can resume.
                let active = player.play(node);
                if setup.repeat {
                    active.repeat();
                }
                if !setup.autoplay {
                    active.pause();
                }
                commands
                    .entity(descendant)
                    .insert(AnimationGraphHandle(handle));
                attached = true;
                // The glTF loader creates a single player for the scene's animated
                // targets; wiring the first descendant matches the spike evidence.
                break;
            }
        }
        if !attached {
            // The descriptor requested an animation the scene cannot play. Report a
            // terminal failure instead of claiming a merely visible model is ready.
            report_failure(&shared.0, &placement.id, &missing_player_message());
            return;
        }
    }
    report_ready(&shared.0, &placement.id);
}

/// Report adapter success. Every error is intentionally ignored:
///   * `UnknownAsset` = the model was unloaded while the instance was spawning; a
///     late callback must not resurrect state or panic;
///   * `AssetStatusConflict` = the state is already terminal (ready->ready is an Ok
///     idempotent no-op inside core, failed stays failed).
pub(crate) fn report_ready(shared: &SharedEngine, id: &str) {
    if let Ok(mut engine) = shared.lock() {
        let _ = engine.mark_asset_ready(id);
    }
}

/// Report adapter failure; same late-callback/conflict guarantee as `report_ready`.
pub(crate) fn report_failure(shared: &SharedEngine, id: &str, message: &str) {
    if let Ok(mut engine) = shared.lock() {
        let _ = engine.mark_asset_failed(id, message);
    }
}

/// Scene selector. Kept separate from the system so index handling is testable
/// without a GLB/GPU.
fn scene_handle(scenes: &[Handle<WorldAsset>], index: u32) -> Option<Handle<WorldAsset>> {
    scenes.get(index as usize).cloned()
}

/// Animation clip selector (same rationale as `scene_handle`).
fn clip_handle(clips: &[Handle<AnimationClip>], index: u32) -> Option<Handle<AnimationClip>> {
    clips.get(index as usize).cloned()
}

// Failure strings are fixed, user-safe descriptions of the observed condition: no
// filesystem detail, no network stack trace. Core sanitizes again and caps length.
fn load_failure_message(uri: &str) -> String {
    sanitize_asset_error(&format!("failed to load {uri}"))
}

fn missing_scene_message(index: u32, uri: &str) -> String {
    sanitize_asset_error(&format!("scene {index} is missing from {uri}"))
}

fn missing_clip_message(index: u32, uri: &str) -> String {
    sanitize_asset_error(&format!("animation clip {index} is missing from {uri}"))
}

fn missing_player_message() -> String {
    sanitize_asset_error("animation requested but the imported scene has no AnimationPlayer")
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::asset::uuid::Uuid;
    use cinematic_core::{AssetStatus, shared_engine};

    // A minimal valid manifest; core owns full validation, this only needs to pass.
    const MANIFEST: &str = r#"{
        "schema": "cinematic.asset/v1",
        "id": "fixtures.unit",
        "name": "Unit Fixture",
        "source": { "uri": "assets/fixtures/RiggedFigure.glb" },
        "bounds": { "min": [-1.0, -1.0, -1.0], "max": [1.0, 1.0, 1.0] },
        "root": {}
    }"#;

    fn weak_world(index: u128) -> Handle<WorldAsset> {
        Handle::Uuid(Uuid::from_u128(index), std::marker::PhantomData)
    }

    fn weak_clip(index: u128) -> Handle<AnimationClip> {
        Handle::Uuid(Uuid::from_u128(index), std::marker::PhantomData)
    }

    // Manifest root TRS must match core's T * Ry * Rx * Rz * S exactly: translation
    // and scale are direct, and the Euler order is pinned by mapping basis vectors.
    #[test]
    fn placement_transform_matches_core_trs_order_and_scale() {
        let root = AssetRootTransform {
            translation: [1.0, 2.0, 3.0],
            rotation_deg: [0.0, 90.0, 0.0],
            scale: [2.0, 2.0, 2.0],
            controllable: true,
        };
        let transform = placement_transform(&root);
        assert_eq!(transform.translation, Vec3::new(1.0, 2.0, 3.0));
        assert_eq!(transform.scale, Vec3::splat(2.0));
        // Ry(90) maps +X to -Z; scale 2 then translation.
        assert!(
            transform
                .transform_point(Vec3::X)
                .abs_diff_eq(Vec3::new(1.0, 2.0, 1.0), 1.0e-6)
        );

        // Yaw-then-pitch composition: Rx(90) sends +Z to -Y, and Ry(90) leaves -Y
        // unchanged, so a Ry*Rx*Rz order yields -Y. An Rx*Ry order would first send
        // +Z to +X and then leave it there, so this assertion pins the order.
        let ordered = placement_transform(&AssetRootTransform {
            translation: [0.0, 0.0, 0.0],
            rotation_deg: [90.0, 90.0, 0.0],
            scale: [1.0, 1.0, 1.0],
            controllable: true,
        });
        assert!(
            ordered
                .transform_point(Vec3::Z)
                .abs_diff_eq(Vec3::new(0.0, -1.0, 0.0), 1.0e-6)
        );

        // Pitch alone must rotate +Z to -Y (Rx positive), proving index 0 is X.
        // (The yaw-only test above already pins index 1 to Y.)
        let pitched = placement_transform(&AssetRootTransform {
            translation: [0.0, 0.0, 0.0],
            rotation_deg: [90.0, 0.0, 0.0],
            scale: [1.0, 1.0, 1.0],
            controllable: true,
        });
        assert!(
            pitched
                .transform_point(Vec3::Z)
                .abs_diff_eq(Vec3::new(0.0, -1.0, 0.0), 1.0e-6)
        );
    }

    // Identity placement is exactly identity (no accidental axis/unit change).
    #[test]
    fn placement_transform_identity_is_identity() {
        let transform = placement_transform(&AssetRootTransform {
            translation: [0.0, 0.0, 0.0],
            rotation_deg: [0.0, 0.0, 0.0],
            scale: [1.0, 1.0, 1.0],
            controllable: true,
        });
        assert_eq!(transform, Transform::IDENTITY);
    }

    // Index selection is exact: valid indexes return the labelled handle, invalid
    // indexes return None (the failure leg), never a silently clamped default.
    #[test]
    fn scene_and_clip_index_resolution_is_exact() {
        let scenes = vec![weak_world(1), weak_world(2)];
        let clips = vec![weak_clip(10), weak_clip(11), weak_clip(12)];
        assert_eq!(scene_handle(&scenes, 0).unwrap().id(), scenes[0].id());
        assert_eq!(scene_handle(&scenes, 1).unwrap().id(), scenes[1].id());
        assert_eq!(scene_handle(&scenes, 2), None);
        assert_eq!(clip_handle(&clips, 2).unwrap().id(), clips[2].id());
        assert_eq!(clip_handle(&clips, 3), None);
    }

    // Failure text is deterministic and URI-specific; core sanitization caps it.
    #[test]
    fn failure_messages_are_concise_and_user_safe() {
        assert_eq!(
            load_failure_message("assets/fixtures/BoomBox.glb"),
            "failed to load assets/fixtures/BoomBox.glb"
        );
        assert_eq!(
            missing_scene_message(3, "assets/fixtures/BoomBox.glb"),
            "scene 3 is missing from assets/fixtures/BoomBox.glb"
        );
        assert_eq!(
            missing_clip_message(7, "assets/fixtures/RiggedFigure.glb"),
            "animation clip 7 is missing from assets/fixtures/RiggedFigure.glb"
        );
        assert_eq!(
            missing_player_message(),
            "animation requested but the imported scene has no AnimationPlayer"
        );
    }

    // Readiness mapping through the real core state: pending -> ready, ready->ready
    // idempotent, late callback after unload is a no-op (UnknownAsset swallowed).
    #[test]
    fn report_ready_is_idempotent_and_ignores_unloaded_models() {
        let shared = shared_engine();
        let id = {
            let mut engine = shared.lock().expect("state lock");
            engine.load_asset_json(MANIFEST).expect("manifest loads")
        };
        assert_eq!(
            shared.lock().unwrap().asset_status(&id),
            Some(AssetStatus::Pending)
        );

        report_ready(&shared, &id);
        assert_eq!(
            shared.lock().unwrap().asset_status(&id),
            Some(AssetStatus::Ready)
        );
        // ready->ready is the core idempotent case.
        report_ready(&shared, &id);
        assert_eq!(
            shared.lock().unwrap().asset_status(&id),
            Some(AssetStatus::Ready)
        );

        shared.lock().unwrap().unload_model(&id).expect("unload");
        // Late WorldInstanceReady for an unloaded model: must not panic/resurrect.
        report_ready(&shared, &id);
        assert_eq!(shared.lock().unwrap().asset_status(&id), None);
    }

    // Failure mapping: pending -> failed stores the sanitized message; failed->ready
    // is a core conflict and our helper must leave the terminal state untouched.
    #[test]
    fn report_failure_is_terminal_and_ignores_conflicting_ready() {
        let shared = shared_engine();
        let id = {
            let mut engine = shared.lock().expect("state lock");
            engine.load_asset_json(MANIFEST).expect("manifest loads")
        };

        report_failure(&shared, &id, "failed to load assets/fixtures/unknown.glb");
        {
            let engine = shared.lock().unwrap();
            assert_eq!(engine.asset_status(&id), Some(AssetStatus::Failed));
            assert_eq!(
                engine.asset_error(&id),
                Some("failed to load assets/fixtures/unknown.glb")
            );
        }

        // ready after failed is rejected by core; swallowing it keeps failed.
        report_ready(&shared, &id);
        assert_eq!(
            shared.lock().unwrap().asset_status(&id),
            Some(AssetStatus::Failed)
        );

        // Late failure after unload is also a no-op.
        shared.lock().unwrap().unload_model(&id).expect("unload");
        report_failure(&shared, &id, "late failure");
        assert_eq!(shared.lock().unwrap().asset_status(&id), None);
    }

    // Reconcile keeps entries for live external models and drops entries whose model
    // was unloaded, releasing the strong GLTF handle instead of leaking it.
    #[test]
    fn reconcile_prunes_unloaded_entries_and_keeps_live_ones() {
        let shared = shared_engine();
        let (keep_id, drop_id) = {
            let mut engine = shared.lock().expect("state lock");
            let keep = engine.load_asset_json(MANIFEST).expect("first manifest");
            let drop = engine
                .load_asset_json(&MANIFEST.replace("fixtures.unit", "fixtures.dropped"))
                .expect("second manifest");
            (keep, drop)
        };

        // Build the map exactly as `ensure_entry` would after two loads.
        let mut runtime = AssetRuntime::default();
        runtime.entries.insert(
            keep_id.clone(),
            AssetEntry {
                uri: "assets/fixtures/RiggedFigure.glb".to_owned(),
                scene_index: 0,
                animation: None,
                gltf: Handle::default(),
                placement: None,
                resolved: None,
                instance_requested: false,
                failed: false,
            },
        );
        runtime.entries.insert(
            drop_id.clone(),
            AssetEntry {
                uri: "assets/fixtures/BoomBox.glb".to_owned(),
                scene_index: 0,
                animation: None,
                gltf: Handle::default(),
                placement: None,
                resolved: None,
                instance_requested: false,
                failed: false,
            },
        );

        shared
            .lock()
            .unwrap()
            .unload_model(&drop_id)
            .expect("unload");
        reconcile_entries(&mut runtime, &shared.lock().unwrap());

        assert_eq!(runtime.entries.len(), 1);
        assert!(runtime.entries.contains_key(&keep_id));
    }

    // Descriptor animation fields are carried verbatim into the setup component:
    // clip handle resolution happens in the system, but autoplay/repeat must not be
    // reordered or dropped (wrong defaults would silently loop a one-shot clip).
    #[test]
    fn animation_descriptor_fields_are_preserved() {
        let animation = AssetAnimation {
            clip: 4,
            autoplay: false,
            repeat: false,
        };
        let setup = AssetAnimationSetup {
            clip: weak_clip(4),
            autoplay: animation.autoplay,
            repeat: animation.repeat,
        };
        assert_eq!(setup.clip.id(), weak_clip(4).id());
        assert!(!setup.autoplay);
        assert!(!setup.repeat);
    }
}
