// Bevy 0.20 renderer adapter.
//
// RESPONSIBILITY SPLIT: cinematic-core owns all schema/generation/state math. This
// crate only:
//   * copies core MeshData into Bevy Mesh attributes (normals are already computed),
//   * converts core Material to StandardMaterial (linear colors; opaque),
//   * spawns one root entity per model + one child per part + camera/lights,
//   * ticks core state once per frame with keyboard input and writes back root and
//     camera Transforms.
// Therefore replacing this crate with another renderer never changes the model
// format, selection/possession state, snapshots, or the JS API.
//
// FEATURES: the workspace pins Bevy =0.20.1 with `default-features = false` and a
// surgical 3D list. The canonical `3d` feature also enables glTF, gamepad
// (libudev), X11/Wayland, clipboard and fonts; this package uses none of them and
// the CI host does not have those system headers. Default backend is WebGL2; an
// optional `webgpu` feature forwards to Bevy for deployers that opt in.
//
// THREADING: wasm is single-threaded. The same Arc<Mutex<EngineState>> compiles and
// runs natively. Every lock is scoped to one short read/write; assets are added
// after the state lock is released.
use std::collections::{HashMap, hash_map::Entry};

use bevy::{
    asset::RenderAssetUsages, color::LinearRgba, mesh::Indices, prelude::*,
    render::render_resource::PrimitiveTopology,
};
use cinematic_core::{
    CAMERA_FAR, CAMERA_NEAR, CameraSnapshot, EngineState, Material, MeshData, MovementInput,
    RenderPose, SharedEngine,
};

/// Resource wrapper so the adapter never confuses the shared engine with another
/// Arc<Mutex<...>> resource in a host app.
#[derive(Resource, Clone)]
pub struct CinematicBridge(pub SharedEngine);

#[derive(Component)]
struct MainCamera;

#[derive(Resource, Debug)]
struct CameraRig(Entity);

/// Component keyed by the cinematic entity id (model root only). Part entities use
/// baked geometry coordinates and inherit the root transform through ChildOf.
#[derive(Component, Debug)]
struct CinematicModelRoot(String);

/// Marker for entities owned by the current catalog revision; despawned as a group
/// when models are added (despawn recursively removes ChildOf descendants).
#[derive(Component)]
struct CinematicSceneRoot;

#[derive(Resource, Default)]
struct SceneVisuals {
    /// `None` forces a sync on the first frame. A revision change means one or more
    /// models were loaded (from JS before or after start).
    catalog_revision: Option<u64>,
    roots: Vec<Entity>,
    /// Handles created by the current rebuild. Shared materials appear once because
    /// the transient material cache deduplicates within one sync. Stored so the next
    /// rebuild can remove the previous assets instead of leaking them.
    meshes: Vec<Handle<Mesh>>,
    materials: Vec<Handle<StandardMaterial>>,
}

/// The renderer plugin. Mount with `build_bevy_app`/`mount`; the wasm facade keeps
/// the App until `start()`.
pub struct BevyCinematicPlugin {
    pub shared: SharedEngine,
}

impl Plugin for BevyCinematicPlugin {
    fn build(&self, app: &mut App) {
        app.insert_resource(CinematicBridge(self.shared.clone()))
            .init_resource::<SceneVisuals>()
            .add_systems(Startup, setup_camera_and_lights)
            // Chain guarantees: model sync -> one state tick -> visual/camera write.
            // Commands spawned in sync_scene become visible next frame; the roots are
            // spawned at identity, which is already the correct initial render pose
            // (authored geometry is baked and offset/heading start at zero).
            .add_systems(
                Update,
                (
                    sync_models,
                    tick_engine,
                    apply_root_transforms,
                    apply_camera_transform,
                )
                    .chain(),
            );
    }
}

/// Create the Bevy App for a canvas selector. On wasm this does NOT run the event
/// loop; call `App::run()` (the facade's explicit `start()`). On native the
/// selector is ignored by winit but stored in the Window as documented by Bevy.
pub fn build_bevy_app(shared: SharedEngine, canvas_selector: Option<&str>) -> App {
    let window = Window {
        title: "Cinematic Engine".to_owned(),
        resizable: true,
        canvas: canvas_selector.map(str::to_owned),
        // fit_canvas_to_parent only makes sense when a canvas was specified; using
        // it without one would let the page drive a desktop window size.
        fit_canvas_to_parent: canvas_selector.is_some(),
        // Keep arrow keys / space from scrolling the embedding dashboard page. The
        // wrapper should also focus the canvas on pointer down for reliable focus.
        prevent_default_event_handling: true,
        ..default()
    };

    let mut app = App::new();
    app.add_plugins(DefaultPlugins.set(WindowPlugin {
        primary_window: Some(window),
        ..default()
    }));
    app.insert_resource(ClearColor(Color::srgb(0.012, 0.018, 0.03)));
    app.add_plugins(BevyCinematicPlugin { shared });
    app
}

/// Convenience alias for browser hosts that always have a canvas selector.
pub fn mount(shared: SharedEngine, canvas_selector: &str) -> App {
    build_bevy_app(shared, Some(canvas_selector))
}

/// Opaque, Bevy-type-free handle over the App for the wasm facade and any host
/// that must not import Bevy directly. `build_bevy_app` still returns the App for
/// native embedders; the wasm crate stores this wrapper instead so no Bevy type
/// appears in its source or its exported JS surface.
pub struct CinematicRuntime {
    app: App,
}

impl CinematicRuntime {
    /// Build (but do not run) the renderer app. `None` means the native default
    /// window; browser hosts pass their CSS canvas selector.
    pub fn new(shared: SharedEngine, canvas_selector: Option<&str>) -> Self {
        Self {
            app: build_bevy_app(shared, canvas_selector),
        }
    }

    /// Run the Bevy/winit loop. On wasm this installs the loop and returns
    /// immediately (the event loop owns the App); on native it blocks until exit.
    pub fn run(mut self) {
        self.app.run();
    }

    /// Native host hook: advance the App one frame without entering winit. Kept
    /// deliberately minimal; the wasm facade does not use it after `run()` because
    /// the event loop owns the App.
    pub fn update(&mut self) {
        self.app.update();
    }

    /// Escape hatch for a native host that needs Bevy's App directly. Not used by
    /// the wasm facade, which is why no Bevy name crosses that boundary.
    pub fn app_mut(&mut self) -> &mut App {
        &mut self.app
    }
}

/// Startup: exactly one 3D camera and a three-light rig. Lights are authored in
/// the adapter, not the model format, so a future renderer can choose its own
/// environment. Positions are relative to the authored scene origin; all four
/// sample models fit within ~40 units.
fn setup_camera_and_lights(mut commands: Commands, shared: Res<CinematicBridge>) {
    let camera = shared
        .0
        .lock()
        .map(|engine| engine.camera())
        .unwrap_or_else(|_| CameraSnapshot {
            position: [14.0, 9.0, 26.0],
            target: [0.0, 1.5, 0.0],
            yaw_deg: 35.0,
            pitch_deg: 22.0,
            distance: 26.0,
        });

    let camera_entity = commands
        .spawn((
            Camera3d::default(),
            Projection::Perspective(PerspectiveProjection {
                near: CAMERA_NEAR,
                far: CAMERA_FAR,
                ..default()
            }),
            Transform::from_translation(Vec3::from_array(camera.position))
                .looking_at(Vec3::from_array(camera.target), Vec3::Y),
            // Bevy 0.20 moved AmbientLight from a resource to a camera component.
            AmbientLight {
                color: Color::srgb(0.52, 0.63, 0.8),
                brightness: 180.0,
                affects_lightmapped_meshes: false,
            },
            MainCamera,
        ))
        .id();
    commands.insert_resource(CameraRig(camera_entity));
    // Warm key with shadows.
    commands.spawn((
        DirectionalLight {
            color: Color::srgb(1.0, 0.93, 0.82),
            illuminance: 15_000.0,
            shadow_maps_enabled: true,
            ..default()
        },
        Transform::from_xyz(18.0, 30.0, 22.0).looking_at(Vec3::ZERO, Vec3::Y),
    ));
    // Cool rim without shadows (cheaper + separates silhouettes).
    commands.spawn((
        DirectionalLight {
            color: Color::srgb(0.38, 0.58, 0.92),
            illuminance: 5_000.0,
            shadow_maps_enabled: false,
            ..default()
        },
        Transform::from_xyz(-22.0, 16.0, -18.0).looking_at(Vec3::ZERO, Vec3::Y),
    ));
    // A soft warm accent above the authored origin gives emissive geometry context.
    commands.spawn((
        PointLight {
            color: Color::srgb(1.0, 0.6, 0.28),
            intensity: 900_000.0,
            range: 80.0,
            radius: 1.0,
            shadow_maps_enabled: false,
            ..default()
        },
        Transform::from_xyz(0.0, 10.0, 0.0),
    ));
}

/// Drop every asset created by the previous rebuild. The roots are despawned by
/// `sync_models` as a group, but despawn does not free Mesh/StandardMaterial
/// values; without this a catalog revision leaked the whole previous GPU/CPU asset
/// set. Handles are stored exactly once per rebuild (material cache deduplicates
/// shared materials), so removal is single-pass and safe for shared handles.
fn release_scene_assets(
    meshes: &mut Assets<Mesh>,
    materials: &mut Assets<StandardMaterial>,
    visuals: &mut SceneVisuals,
) {
    for handle in visuals.meshes.drain(..) {
        meshes.remove(handle.id());
    }
    for handle in visuals.materials.drain(..) {
        materials.remove(handle.id());
    }
}

/// Rebuild the rendered scene when models are appended. Mesh vertices include all
/// authored transforms, so every part is a child with an identity Transform; only
/// the root moves for possession.
fn sync_models(
    shared: Res<CinematicBridge>,
    mut visuals: ResMut<SceneVisuals>,
    mut commands: Commands,
    mut meshes: ResMut<Assets<Mesh>>,
    mut materials: ResMut<Assets<StandardMaterial>>,
) {
    let (revision, models, poses) = {
        let Ok(engine) = shared.0.lock() else {
            return;
        };
        let revision = engine.catalog_revision();
        if visuals.catalog_revision == Some(revision) {
            return;
        }
        let models = engine.models().to_vec();
        // Capture the current runtime pose for every model so a reload (which
        // happens when a later model is appended after the user has moved something)
        // does not flash at identity for one frame.
        let poses: HashMap<String, RenderPose> = models
            .iter()
            .filter_map(|model| {
                engine
                    .render_pose(&model.id)
                    .map(|pose| (model.id.clone(), pose))
            })
            .collect();
        (revision, models, poses)
    };

    for root in visuals.roots.drain(..) {
        // Recursively despawns ChildOf descendants as documented by Bevy 0.20.
        commands.entity(root).despawn();
    }
    // Free the previous rebuild's asset values before adding the replacement set.
    // Despawn commands are applied later this frame, so no frame renders between
    // the old entities losing their handles and the new ones being spawned.
    release_scene_assets(&mut meshes, &mut materials, &mut visuals);

    let mut material_cache: HashMap<MaterialKey, Handle<StandardMaterial>> = HashMap::new();
    for model in &models {
        let root_transform = poses
            .get(&model.id)
            .map(|pose| {
                Transform::from_translation(Vec3::from_array(pose.translation))
                    .with_rotation(Quat::from_rotation_y(pose.rotation_y_deg.to_radians()))
            })
            .unwrap_or_default();
        let root = commands
            .spawn((
                Name::new(model.name.clone()),
                CinematicModelRoot(model.id.clone()),
                CinematicSceneRoot,
                root_transform,
                Visibility::default(),
            ))
            .id();
        visuals.roots.push(root);

        for part in &model.parts {
            let mesh_handle = meshes.add(mesh_from_core(&part.mesh));
            visuals.meshes.push(mesh_handle.clone());
            let key = MaterialKey::from(&part.material);
            // Track each newly created material once; shared materials stay shared
            // within this rebuild and are removed exactly once on the next sync.
            let material_handle = match material_cache.entry(key) {
                Entry::Occupied(entry) => entry.get().clone(),
                Entry::Vacant(entry) => {
                    let handle = materials.add(material_from_core(&part.material));
                    visuals.materials.push(handle.clone());
                    entry.insert(handle).clone()
                }
            };
            commands.spawn((
                Name::new(part.name.clone()),
                Mesh3d(mesh_handle),
                MeshMaterial3d(material_handle),
                // Part geometry is baked in authored scene coordinates; the root
                // owns the runtime offset/heading.
                Transform::default(),
                ChildOf(root),
            ));
        }
    }
    visuals.catalog_revision = Some(revision);
}

/// One state tick per frame: keyboard input is fed into core, which owns movement
/// integration and camera placement. Pending requests are drained here too so any
/// async producer (not just the synchronous wasm facade) is honored.
fn tick_engine(shared: Res<CinematicBridge>, keys: Res<ButtonInput<KeyCode>>, time: Res<Time>) {
    // Numeric axes, -1..1. W/S forward, A/D strafe, arrows or Q/E turn. Shift is
    // deliberately not a speed modifier: core clamps axes, keeping snapshots stable.
    let forward = axis(keys.pressed(KeyCode::KeyW), keys.pressed(KeyCode::KeyS));
    let strafe = axis(keys.pressed(KeyCode::KeyD), keys.pressed(KeyCode::KeyA));
    let turn = axis(
        keys.pressed(KeyCode::ArrowLeft) || keys.pressed(KeyCode::KeyQ),
        keys.pressed(KeyCode::ArrowRight) || keys.pressed(KeyCode::KeyE),
    );
    let host = MovementInput {
        forward,
        strafe,
        turn,
    };

    let Ok(mut engine) = shared.0.lock() else {
        return;
    };
    engine.apply_pending();
    engine.advance(time.delta_secs(), host);
    // This tick is the first completed renderer frame, so flip the snapshot's
    // `ready` flag only now (status was set to Running by the wasm constructor
    // before App::run installed the loop).
    engine.mark_frame_ready();
}

fn axis(positive: bool, negative: bool) -> f32 {
    match (positive, negative) {
        (true, false) => 1.0,
        (false, true) => -1.0,
        _ => 0.0,
    }
}

/// Write core's exact root transform for each model. Core computes translation as
/// center + offset - Ry(heading)*center so heading pivots at the visual center.
fn apply_root_transforms(
    shared: Res<CinematicBridge>,
    mut roots: Query<(&CinematicModelRoot, &mut Transform)>,
) {
    let Ok(engine) = shared.0.lock() else {
        return;
    };
    for (root, mut transform) in &mut roots {
        if let Some(pose) = engine.render_pose(&root.0) {
            transform.translation = Vec3::from_array(pose.translation);
            transform.rotation = Quat::from_rotation_y(pose.rotation_y_deg.to_radians());
        }
    }
}

/// Write core's camera position/look target. Core already clamps pitch and ensures
/// distance > 0, so orbiting never produces a degenerate look_at (NaN rotation).
fn apply_camera_transform(
    shared: Res<CinematicBridge>,
    rig: Res<CameraRig>,
    mut cameras: Query<&mut Transform, With<MainCamera>>,
) {
    let Ok(engine) = shared.0.lock() else {
        return;
    };
    let camera = engine.camera();
    let Ok(mut transform) = cameras.get_mut(rig.0) else {
        return;
    };
    let position = Vec3::from_array(camera.position);
    let target = Vec3::from_array(camera.target);
    *transform = Transform::from_translation(position).looking_at(target, Vec3::Y);
}

/// Core MeshData -> Bevy Mesh. Normals/UVs are supplied explicitly; Bevy must not
/// recompute them (core's winding + inverse-transpose rules are the contract).
fn mesh_from_core(data: &MeshData) -> Mesh {
    Mesh::new(
        PrimitiveTopology::TriangleList,
        // RENDER_WORLD keeps the GPU copy and drops the CPU copy after upload; the
        // authored/generated data remains in core snapshots for inspection.
        RenderAssetUsages::RENDER_WORLD,
    )
    .with_inserted_attribute(Mesh::ATTRIBUTE_POSITION, data.positions.clone())
    .with_inserted_attribute(Mesh::ATTRIBUTE_NORMAL, data.normals.clone())
    .with_inserted_attribute(Mesh::ATTRIBUTE_UV_0, data.uvs.clone())
    .with_inserted_indices(Indices::U32(data.indices.clone()))
}

/// Core Material -> StandardMaterial. `base_color`/`emissive` are linear in the
/// authored format, so use Color::linear_rgba / LinearRgba directly (no sRGB
/// conversion). Alpha is accepted by the schema but the reference adapter is opaque.
fn material_from_core(material: &Material) -> StandardMaterial {
    StandardMaterial {
        base_color: Color::linear_rgba(
            material.base_color[0] as f32,
            material.base_color[1] as f32,
            material.base_color[2] as f32,
            material.base_color[3] as f32,
        ),
        emissive: LinearRgba {
            red: material.emissive[0] as f32,
            green: material.emissive[1] as f32,
            blue: material.emissive[2] as f32,
            alpha: 1.0,
        },
        perceptual_roughness: (material.roughness as f32).clamp(0.05, 1.0),
        metallic: (material.metallic as f32).clamp(0.0, 1.0),
        ..default()
    }
}

/// Cheap hashable identity for material sharing across parts. f32::to_bits is used
/// deliberately: exact authored equality is what we want, not epsilon grouping.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct MaterialKey {
    base_color: [u32; 4],
    roughness: u32,
    metallic: u32,
    emissive: [u32; 3],
}

impl From<&Material> for MaterialKey {
    fn from(material: &Material) -> Self {
        Self {
            base_color: [
                (material.base_color[0] as f32).to_bits(),
                (material.base_color[1] as f32).to_bits(),
                (material.base_color[2] as f32).to_bits(),
                (material.base_color[3] as f32).to_bits(),
            ],
            roughness: (material.roughness as f32).to_bits(),
            metallic: (material.metallic as f32).to_bits(),
            emissive: [
                (material.emissive[0] as f32).to_bits(),
                (material.emissive[1] as f32).to_bits(),
                (material.emissive[2] as f32).to_bits(),
            ],
        }
    }
}

/// Optional native helper used by a future native host loop. It performs one state
/// tick without keyboard input, which is exactly what a wrapper-driven host needs.
/// Kept public and tested only through compilation; it never touches the GPU.
pub fn tick_shared_engine(shared: &SharedEngine, dt_seconds: f32, movement: MovementInput) {
    if let Ok(mut engine) = shared.lock() {
        engine.apply_pending();
        engine.advance(dt_seconds, movement);
    }
}

/// Read the shared engine snapshot for native embedders. Returns None only if the
/// mutex is poisoned; the wasm facade has its own JS error fallback.
pub fn snapshot_shared_engine(shared: &SharedEngine) -> Option<String> {
    let Ok(engine) = shared.lock() else {
        return None;
    };
    engine.snapshot_json().ok()
}

/// Exposed for integration tests / future renderers that want to inspect the engine
/// through the adapter without depending on cinematic-core directly.
pub fn with_engine<R>(
    shared: &SharedEngine,
    callback: impl FnOnce(&mut EngineState) -> R,
) -> Option<R> {
    shared.lock().ok().map(|mut engine| callback(&mut engine))
}

#[cfg(test)]
mod tests {
    use super::*;

    // Resource-level, GPU-free proof that a rebuild releases the previous asset
    // values instead of retaining every historical mesh/material in Assets.
    #[test]
    fn release_scene_assets_removes_stored_mesh_and_material_handles() {
        let mut meshes = Assets::<Mesh>::default();
        let mut materials = Assets::<StandardMaterial>::default();
        let mesh = meshes.add(Mesh::new(
            PrimitiveTopology::TriangleList,
            RenderAssetUsages::default(),
        ));
        let material = materials.add(StandardMaterial::default());
        let mut visuals = SceneVisuals {
            meshes: vec![mesh.clone()],
            materials: vec![material.clone()],
            ..Default::default()
        };

        release_scene_assets(&mut meshes, &mut materials, &mut visuals);

        assert!(meshes.get(mesh.id()).is_none());
        assert!(materials.get(material.id()).is_none());
        assert!(visuals.meshes.is_empty());
        assert!(visuals.materials.is_empty());
    }
}
