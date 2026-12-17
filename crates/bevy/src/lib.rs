// Bevy 0.20 renderer adapter.
//
// RESPONSIBILITY SPLIT: cinematic-core owns all schema/generation/state math. This
// crate only:
//   * copies core MeshData into Bevy Mesh attributes (normals are already computed),
//   * converts core Material to StandardMaterial (linear colors; opaque),
//   * spawns one root entity per model + one child per part + camera/lights,
//   * for external `cinematic.asset/v1` models (no core parts): spawns the pose root,
//     a manifest-root child and (async) the imported GLB scene under it via the
//     `asset_runtime` module, then reports pending -> ready|failed through core,
//   * ticks core state once per frame with keyboard input and writes back root and
//     camera Transforms.
// Therefore replacing this crate with another renderer never changes the model
// format, selection/possession state, snapshots, or the JS API.
//
// FEATURES: the workspace pins Bevy =0.20.1 with `default-features = false` and a
// surgical 3D list. `bevy_gltf` + `gltf_animation` + `jpeg` are required for the
// external GLB path; the rest of the canonical `3d` feature (gamepad/libudev,
// Wayland, clipboard, fonts) is still intentionally absent and the CI host does not
// have those system headers. Default backend is WebGL2; an optional `webgpu` feature
// forwards to Bevy for deployers that opt in.
//
// THREADING: wasm is single-threaded. The same Arc<Mutex<EngineState>> compiles and
// runs natively. Every lock is scoped to one short read/write; assets are added
// after the state lock is released.
use std::collections::{HashMap, hash_map::Entry};

use bevy::{
    asset::{AssetMetaCheck, AssetPlugin, LoadState, RenderAssetUsages},
    camera::{Exposure, Hdr, visibility::NoFrustumCulling},
    color::LinearRgba,
    mesh::{Indices, VertexAttributeValues},
    post_process::bloom::{Bloom, BloomCompositeMode, BloomPrefilter},
    prelude::*,
    render::{
        render_resource::PrimitiveTopology,
        view::{Msaa, Tonemapping},
    },
};
use cinematic_core::{
    CAMERA_FAR, CAMERA_NEAR, CameraSnapshot, EngineState, Material, MeshData, MovementInput,
    RenderPose, SharedEngine, WaveTerm, wave_height_and_gradient, wave_normal_with_base,
};

// External GLB runtime (`cinematic.asset/v1` + `cinematic.assembly/v1`). Lives in
// its own module because the load/instantiate/animate lifecycle is long enough to
// deserve focused tests; this module owns every Bevy type it needs (nothing new
// leaks through the JS facade).
mod asset_runtime;
use asset_runtime::{
    AssemblyLeafPlacement, AssemblyPlacement, AssetPlacement, AssetRuntime, advance_asset_loads,
    apply_assembly_animations, compose_leaf_transform, on_asset_instance_ready,
    placement_transform, reconcile_entries,
};

/// Resource wrapper so the adapter never confuses the shared engine with another
/// Arc<Mutex<...>> resource in a host app.
#[derive(Resource, Clone)]
pub struct CinematicBridge(pub SharedEngine);

#[derive(Component)]
struct MainCamera;

#[derive(Resource, Debug)]
struct CameraRig(Entity);

// Real prefiltered studio IBL (CC0 Studio Small 08 HDR, prefiltered offline to
// KTX2 in the separate HDRI asset pipeline; see public/assets/ibl/ATTRIBUTION.md).
// Bevy 0.20.1's raw `.hdr` loader produces only a 2D equirect `Image`, which
// cannot drive `EnvironmentMapLight`, so the renderer consumes the prefiltered
// diffuse/specular cubemap pair instead. Both URIs are document-base-relative and
// include the authored `assets/` segment, matching `AssetPlugin::file_path`:
// wasm `""` fetches `/assets/ibl/...` from Vite's public root, native `"public"`
// resolves `public/assets/ibl/...`.
const IBL_DIFFUSE_PATH: &str = "assets/ibl/studio_small_08_diffuse_rgb9e5_zstd.ktx2";
const IBL_SPECULAR_PATH: &str = "assets/ibl/studio_small_08_specular_rgb9e5_zstd.ktx2";

// Intensity of the prefiltered pair. Bevy IBL examples commonly use 1000-2000 for
// a bright sky HDR. This scene already runs a 15,000 key / 5,000 rim directional
// rig plus AmbientLight 180 and the analytic gradient fallback at 120, so 300 is
// a deliberately conservative starting point: it adds real studio diffuse
// radiance + specular reflections without overpowering the authored light
// balance. Tune visually later; nothing else depends on this number.
const IBL_INTENSITY: f32 = 300.0;

// Intensity of the analytic hemispherical gradient fallback used while the KTX2
// pair is loading (and permanently if either load fails). Unchanged from the
// pre-IBL renderer so pending/failed loads keep the previous deterministic look.
const FALLBACK_ENVIRONMENT_INTENSITY: f32 = 120.0;

// Spatially conservative, thresholded HDR bloom on top of the existing Hdr +
// TonyMcMapface camera. The NATURAL preset's `low_frequency_boost: 0.7` gave the
// broadest mip ~0.63 extra blend weight on top of intensity (Bevy 0.20.1
// `compute_blend_factor`), so a moving HDR figure bled a 1/255 red delta into the
// paused figure's half of the frame and broke exact independent-animation pixel
// gates. This configuration keeps bloom nonzero but confines it to strong HDR
// sources and tight radii, using Bevy 0.20.1 semantics:
//   * `intensity: 0.10` (below NATURAL's 0.15) stays subtle.
//   * `low_frequency_boost: 0.0` removes the low-shelf boost on the widest mips.
//   * `high_pass_frequency: 0.5` caps maximum scattering angle at 45° (docs:
//     0 = 0°, 1 = 90°); `compute_blend_factor` linearly fades the normalized mip
//     range above 0.5 to zero, suppressing the bottom half of the 512px pyramid
//     (the broad low-frequency bleed).
//   * `prefilter: threshold 1.0, softness 0.5` keeps only scene-linear HDR values
//     above white (with a smooth knee from ~0.5) as emitters; Bevy's docs require
//     `BloomCompositeMode::Additive` for a non-default prefilter, which also
//     avoids dimming the base image. Inherited NATURAL values: curvature 0.95
//     (inert with boost 0), max_mip_dimension 512, scale Vec2::ONE.
// No ColorGrading / vignette / DOF / motion blur / SSAO / SSR / TAA: those are
// either unsupported on WebGL2 or non-deterministic under paused/static gates.
const BLOOM_INTENSITY: f32 = 0.10;
const BLOOM_LOW_FREQUENCY_BOOST: f32 = 0.0;
const BLOOM_HIGH_PASS_FREQUENCY: f32 = 0.5;
const BLOOM_PREFILTER_THRESHOLD: f32 = 1.0;
const BLOOM_PREFILTER_SOFTNESS: f32 = 0.5;

/// Build the conservative thresholded bloom component from the `Bloom::NATURAL`
/// base. Kept as a helper so the unit test pins every inherited field GPU-free.
fn cinematic_bloom() -> Bloom {
    Bloom {
        intensity: BLOOM_INTENSITY,
        low_frequency_boost: BLOOM_LOW_FREQUENCY_BOOST,
        high_pass_frequency: BLOOM_HIGH_PASS_FREQUENCY,
        prefilter: BloomPrefilter {
            threshold: BLOOM_PREFILTER_THRESHOLD,
            threshold_softness: BLOOM_PREFILTER_SOFTNESS,
        },
        composite_mode: BloomCompositeMode::Additive,
        ..Bloom::NATURAL
    }
}

/// GPU-free classification of one `AssetServer` load state for the IBL pair.
/// `None` (entry not registered yet), `NotLoaded`, and `Loading` are all pending:
/// a handle requested in Startup can briefly report `None`/`NotLoaded` before the
/// load task first touches the entry. `Failed` is terminal for this renderer
/// because the handles are requested exactly once and never reloaded.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum IblLoadStatus {
    Pending,
    Ready,
    Failed,
}

fn classify_ibl_load_state(state: Option<&LoadState>) -> IblLoadStatus {
    match state {
        Some(LoadState::Loaded) => IblLoadStatus::Ready,
        Some(LoadState::Failed(_)) => IblLoadStatus::Failed,
        Some(LoadState::NotLoaded | LoadState::Loading) | None => IblLoadStatus::Pending,
    }
}

/// Lifecycle of the camera's environment map.
///   * `Loading`: analytic gradient fallback stays on the camera; poll `LoadState`.
///   * `Ready`: both KTX2 maps reported `Loaded` on an earlier Update. The
///     analytic fallback deliberately stays for that full frame so Bevy's render
///     schedule has one frame to prepare `RenderAssets<GpuImage>` from the
///     main-world `Image`s before the camera references them (avoiding an
///     extracted frame with neither fallback nor real environment). The next
///     Update swaps the component and settles on `Applied`.
///   * `Applied` / `Fallback`: sticky settled states. Once the real pair is
///     applied a later state change can never bring the fallback back; a failed
///     pair settles permanently on the analytic gradient with no retries/reloads.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum EnvironmentPhase {
    Loading,
    Ready,
    Applied,
    Fallback,
}

/// Pure transition function for the staged/sticky environment lifecycle (tested
/// without GPU/App). Any failed map settles on `Fallback`; both ready enters the
/// one-frame `Ready` staging state (no swap yet); `Ready` then settles on
/// `Applied` once the system has installed the component on the camera.
fn next_environment_phase(
    phase: EnvironmentPhase,
    diffuse: IblLoadStatus,
    specular: IblLoadStatus,
) -> EnvironmentPhase {
    match phase {
        // Terminal phases are sticky. In particular, a healthy loaded pair is
        // never replaced by the fallback on a later frame.
        EnvironmentPhase::Applied | EnvironmentPhase::Fallback => phase,
        EnvironmentPhase::Loading => {
            if diffuse == IblLoadStatus::Failed || specular == IblLoadStatus::Failed {
                EnvironmentPhase::Fallback
            } else if diffuse == IblLoadStatus::Ready && specular == IblLoadStatus::Ready {
                // Staged handoff: keep the analytic fallback on the camera for
                // this Update and swap on a subsequent one (see `Ready` docs).
                EnvironmentPhase::Ready
            } else {
                EnvironmentPhase::Loading
            }
        }
        // Load states were both Ready when this phase was entered; the next
        // Update installs the real component and records the settle. If the
        // camera is missing the system skips this transition and stays `Ready`.
        EnvironmentPhase::Ready => EnvironmentPhase::Applied,
    }
}

/// Build the camera's real-pair `EnvironmentMapLight`: prefiltered diffuse +
/// specular maps at the documented conservative intensity, identity rotation,
/// and default lightmap-diffuse behavior. No skybox component is added (IBL only).
fn prefiltered_environment(
    diffuse_map: Handle<Image>,
    specular_map: Handle<Image>,
) -> EnvironmentMapLight {
    EnvironmentMapLight {
        diffuse_map,
        specular_map,
        intensity: IBL_INTENSITY,
        rotation: Quat::IDENTITY,
        affects_lightmapped_mesh_diffuse: true,
    }
}

/// Strong handles to the one-time IBL KTX2 requests plus the lifecycle phase.
/// Requested in `setup_camera_and_lights` once; the poll system only reads
/// `LoadState` while `Loading` (at most one Readiness probe per frame before the
/// staged handoff) and never polls after settling on `Applied`/`Fallback`, so
/// there is no per-frame reload, handle churn, or blocking wait, and no change to
/// engine readiness/snapshot semantics.
#[derive(Resource, Debug)]
struct EnvironmentIbl {
    diffuse_map: Handle<Image>,
    specular_map: Handle<Image>,
    phase: EnvironmentPhase,
}

/// Animated water (or any wave-bearing heightfield) part. This component keeps the
/// mesh handle plus immutable base positions and base normals and normalized
/// descriptors; the per-frame system rewrites vertex positions/normals in place,
/// never allocating a mesh/material/entity or touching any Transform. Base data is
/// baked authored coordinates (model root runtime pose is applied by the
/// hierarchy). The cached normals encode each vertex's static heightfield slope, so
/// animated shading keeps the authored base relief instead of pretending the base
/// plane is flat.
#[derive(Component, Debug, Clone)]
struct WaveMeshVisual {
    handle: Handle<Mesh>,
    base_positions: Vec<[f32; 3]>,
    base_normals: Vec<[f32; 3]>,
    terms: Vec<WaveTerm>,
}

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
    /// models were loaded/unloaded (from JS before or after start).
    catalog_revision: Option<u64>,
    /// Per-model root entities, keyed by the stable runtime model id. Reconciliation
    /// is incremental: an unrelated catalog change never despawns/respawns an
    /// existing root, so animations and external instances keep running untouched.
    roots: HashMap<String, ModelRootVisual>,
}

/// One rendered model root plus exactly the Mesh/StandardMaterial values created
/// for it. Handles are released when the root is removed (despawn alone does not
/// free Mesh/Material assets).
struct ModelRootVisual {
    entity: Entity,
    /// Per-registration generation at spawn time (asset or assembly). A reload of
    /// the same model id (unload + load in one frame) gets a new generation, so
    /// this root is respawned with fresh placement entities even though the catalog
    /// gate only reports one final revision.
    generation: Option<u64>,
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
            .init_resource::<AssetRuntime>()
            .add_systems(Startup, setup_camera_and_lights)
            // Chain guarantees: model sync -> external GLB advancement -> one state
            // tick -> ambient mesh animation -> visual/camera write. Bevy `Res<Time>`
            // is virtual time (host-scalable/pausable), not a wall-clock guarantee;
            // the cutscene timeline is nevertheless independently parameterized and
            // does not stop this ambient sampler when the timeline is paused.
            //
            // `WorldInstanceReady` (the external GLB spawn proof) is an observer, not
            // an Update system; it runs when the world instance spawner flushes.
            .add_systems(
                Update,
                (
                    sync_models,
                    advance_asset_loads,
                    apply_assembly_animations,
                    tick_engine,
                    animate_waves,
                    apply_root_transforms,
                    apply_camera_transform,
                    // Environment poll runs after the camera transform write; it
                    // only swaps EnvironmentMapLight once, when both KTX2 maps load.
                    apply_environment_map_light,
                )
                    .chain(),
            )
            .add_observer(on_asset_instance_ready);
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
    app.add_plugins(
        DefaultPlugins
            .set(WindowPlugin {
                primary_window: Some(window),
                ..default()
            })
            // External-asset URI policy (see `asset_runtime.rs`): cinematic.asset/v1
            // URIs are document-base-relative and include the `assets/` segment
            // (`assets/fixtures/BoomBox.glb`). On wasm the HTTP reader prefixes
            // `file_path` in front of every asset path, so clearing it makes the
            // authored URI the exact fetch URL — Vite serves
            // `public/assets/fixtures/BoomBox.glb` at `/assets/fixtures/BoomBox.glb`,
            // resolved once against the document base (no `/assets/assets/...`).
            // Native hosts use `public/` as the root so the same URI resolves to
            // `public/assets/fixtures/...`. Web has no `.meta` sidecars; Vite's SPA
            // fallback would answer a `.meta` probe with index.html and fail the
            // whole load, so never check meta on any target (T13 evidence).
            .set(AssetPlugin {
                file_path: if cfg!(target_arch = "wasm32") {
                    String::new()
                } else {
                    "public".to_owned()
                },
                meta_check: AssetMetaCheck::Never,
                ..default()
            }),
    );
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
fn setup_camera_and_lights(
    mut commands: Commands,
    shared: Res<CinematicBridge>,
    mut images: ResMut<Assets<Image>>,
    asset_server: Res<AssetServer>,
) {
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

    // Analytic environment lighting fallback: Bevy 0.20 builds a 1x1x6 Rgba16Float
    // gradient cubemap in memory, so even with the KTX2 pair pending/failed there
    // is deterministic ambient/specular context and no runtime IBL compute pass on
    // WebGL2. Intensity stays low so the existing key/rim/ambient balance holds.
    let environment = EnvironmentMapLight::hemispherical_gradient(
        &mut images,
        Color::srgb(0.42, 0.52, 0.72),
        Color::srgb(0.28, 0.32, 0.40),
        Color::srgb(0.10, 0.085, 0.07),
    )
    .with_intensity(FALLBACK_ENVIRONMENT_INTENSITY);

    // Request the prefiltered studio IBL pair exactly once at startup. The handles
    // are retained in the resource (strong handles keep the loads alive); the
    // first Update poll swaps the camera component only after both maps are Loaded.
    let diffuse_map = asset_server.load::<Image>(IBL_DIFFUSE_PATH);
    let specular_map = asset_server.load::<Image>(IBL_SPECULAR_PATH);
    commands.insert_resource(EnvironmentIbl {
        diffuse_map,
        specular_map,
        phase: EnvironmentPhase::Loading,
    });

    let camera_entity = commands
        .spawn((
            Camera3d::default(),
            // First-stage cinematic PBR stack (proven by the T13 spike on
            // wasm/WebGL2): HDR view target, a LUT tonemapper compiled in through
            // `tonemapping_luts`, explicit exposure (BLENDER calibration default)
            // and camera-scoped 4x MSAA. No TAA/SSAO/SSR/DOF. Subtle energy-
            // conserving HDR bloom is layered on top (WebGL2-safe post subset).
            Hdr,
            Tonemapping::TonyMcMapface,
            Exposure::default(),
            Msaa::Sample4,
            cinematic_bloom(),
            environment,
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

/// Poll the one-time KTX2 IBL loads and swap the main camera's
/// `EnvironmentMapLight` from the analytic gradient fallback to the real
/// prefiltered diffuse/specular pair once both maps are `Loaded`.
///
/// SCHEDULING: main-world `LoadState::Loaded` (observed in `Update`) can precede
/// the render schedule's preparation of `RenderAssets<GpuImage>` for the KTX2
/// images. Swapping in that same Update could therefore produce an extracted
/// frame with neither fallback nor real environment. The transition is staged:
/// the first Update with both maps `Loaded` marks `Ready` and leaves the analytic
/// component in place; a subsequent Update swaps in the real pair and settles
/// `Applied`. This assumes at least one full Update/render frame elapses between
/// the two, so the GPU image preparation for that frame completes before the
/// camera references the handles.
///
/// Non-blocking: reads `AssetServer::get_load_state` only while `Loading`; `Ready`
/// only attempts the component swap, and `Applied`/`Fallback` return immediately
/// (sticky, no per-frame polling after settlement). A missing camera never
/// settles the phase (stays `Ready` and retries next Update). Readiness and
/// snapshot semantics are untouched (core never observes this system).
fn apply_environment_map_light(
    asset_server: Res<AssetServer>,
    mut state: ResMut<EnvironmentIbl>,
    rig: Res<CameraRig>,
    mut environments: Query<&mut EnvironmentMapLight, With<MainCamera>>,
) {
    match state.phase {
        // Settled states: sticky and no asset polling.
        EnvironmentPhase::Applied | EnvironmentPhase::Fallback => return,
        EnvironmentPhase::Ready => {
            // Staged swap: both maps reported Loaded on an earlier Update, so the
            // render schedule has had one full frame to prepare GpuImage. Only
            // settle after the component is actually installed; a missing camera
            // keeps `Ready` so a later Update can retry instead of prematurely
            // settling.
            let Ok(mut environment) = environments.get_mut(rig.0) else {
                return;
            };
            *environment =
                prefiltered_environment(state.diffuse_map.clone(), state.specular_map.clone());
            state.phase = next_environment_phase(
                EnvironmentPhase::Ready,
                IblLoadStatus::Ready,
                IblLoadStatus::Ready,
            );
            return;
        }
        EnvironmentPhase::Loading => {}
    }
    // `Loading` only: classify the one-time KTX2 load states. Both Loaded enters
    // the staged `Ready` phase without swapping this frame; Failed settles
    // `Fallback` (sticky, keeps the analytic gradient, no reload).
    let diffuse_state = asset_server.get_load_state(&state.diffuse_map);
    let specular_state = asset_server.get_load_state(&state.specular_map);
    let diffuse = classify_ibl_load_state(diffuse_state.as_ref());
    let specular = classify_ibl_load_state(specular_state.as_ref());
    state.phase = next_environment_phase(state.phase, diffuse, specular);
}

/// Per-registration generation for a model (procedural included). EngineState
/// stamps every catalog load, so a same-id unload+reload in one tick respawns the
/// renderer root instead of silently retaining the previous meshes/instances.
fn model_generation(model: &cinematic_core::GeneratedModel) -> Option<u64> {
    Some(model.registration)
}

/// Release the Mesh/StandardMaterial values created for one root. Despawn frees
/// entities, not asset values; handles are tracked exactly once per root, so this
/// is single-pass and safe for shared procedural materials.
fn release_root_assets(
    meshes: &mut Assets<Mesh>,
    materials: &mut Assets<StandardMaterial>,
    visual: &ModelRootVisual,
) {
    for handle in &visual.meshes {
        meshes.remove(handle.id());
    }
    for handle in &visual.materials {
        materials.remove(handle.id());
    }
}

/// Reconcile the rendered scene with the live catalog INCREMENTALLY.
///
/// Why not rebuild everything on every revision: an assembly instance's animation
/// players, imported world instances and source loads all belong to their root.
/// Despawning/rebuilding the whole scene because an unrelated model was appended
/// would restart every animation and re-spawn every GLB. Therefore:
///   * roots are keyed by stable model id; only removed/changed ids are despawned,
///   * only new ids get a fresh root and (for external content) placement entities,
///   * existing roots are left completely untouched (their pose is applied by
///     `apply_root_transforms` every frame anyway).
///
/// A same-id assembly reload is detected through the per-registration generation.
// System params are Bevy resources/queries; the count is the system signature, not
// a call-site argument list (same allow as `advance_asset_loads`).
#[allow(clippy::too_many_arguments)]
fn sync_models(
    shared: Res<CinematicBridge>,
    mut visuals: ResMut<SceneVisuals>,
    mut commands: Commands,
    mut meshes: ResMut<Assets<Mesh>>,
    mut materials: ResMut<Assets<StandardMaterial>>,
    asset_server: Res<AssetServer>,
    mut asset_runtime: ResMut<AssetRuntime>,
    mut graphs: ResMut<Assets<AnimationGraph>>,
) {
    let (revision, models, poses, orphan_graphs) = {
        let Ok(engine) = shared.0.lock() else {
            return;
        };
        let revision = engine.catalog_revision();
        if visuals.catalog_revision == Some(revision) {
            return;
        }
        let models = engine.models().to_vec();
        // Capture the current runtime pose for every model so a newly added root
        // does not flash at identity for one frame.
        let poses: HashMap<String, RenderPose> = models
            .iter()
            .filter_map(|model| {
                engine
                    .render_pose(&model.id)
                    .map(|pose| (model.id.clone(), pose))
            })
            .collect();
        // Prune adapter entries for unloaded models and sources nothing references.
        // This runs under the same revision gate as the visuals, so a status-only
        // change (ready/failed) never touches the scene or the source cache.
        let orphan_graphs = reconcile_entries(&mut asset_runtime, &engine);
        (revision, models, poses, orphan_graphs)
    };
    for handle in orphan_graphs {
        graphs.remove(handle.id());
    }

    // Remove roots that disappeared, or whose assembly registration generation
    // changed (same id, fresh registration). Everything else is preserved.
    let remove_ids: Vec<String> = visuals
        .roots
        .iter()
        .filter(|(id, visual)| {
            let model = models.iter().find(|model| &model.id == *id);
            match model {
                Some(model) => model_generation(model) != visual.generation,
                None => true,
            }
        })
        .map(|(id, _)| id.clone())
        .collect();
    for id in remove_ids {
        if let Some(visual) = visuals.roots.remove(&id) {
            // Recursively despawns ChildOf descendants (placement + world instance).
            commands.entity(visual.entity).despawn();
            release_root_assets(&mut meshes, &mut materials, &visual);
        }
    }

    let mut material_cache: HashMap<MaterialKey, Handle<StandardMaterial>> = HashMap::new();
    for model in &models {
        if visuals.roots.contains_key(&model.id) {
            continue;
        }
        // Per-root material cache: a material shared between roots must not be
        // released when the first root goes away, so handle ownership is per root.
        material_cache.clear();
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
        let mut visual = ModelRootVisual {
            entity: root,
            generation: model_generation(model),
            meshes: Vec::new(),
            materials: Vec::new(),
        };

        // External (cinematic.asset/v1) model: core supplies no generated parts.
        // The root above already applies core's runtime pose (translation pivots the
        // declared world-bounds center). This child owns the manifest root TRS and
        // receives `WorldAssetRoot` once the GLB scene is ready.
        if let Some(descriptor) = &model.asset {
            let placement = commands
                .spawn((
                    Name::new(format!("{} (glb root)", model.name)),
                    AssetPlacement {
                        id: model.id.clone(),
                    },
                    placement_transform(&descriptor.root),
                    ChildOf(root),
                ))
                .id();
            asset_runtime.ensure_asset_model(&asset_server, &model.id, descriptor, placement);
            visuals.roots.insert(model.id.clone(), visual);
            continue;
        }

        // Assembly instance: one assembly placement (top-level definition root)
        // and one child placement per resolved asset leaf. Each leaf carries the
        // composed component chain; the runtime inserts `WorldAssetRoot` into the
        // leaf once its source scene is ready.
        if let Some(descriptor) = &model.assembly {
            let assembly_root = commands
                .spawn((
                    Name::new(format!("{} (assembly root)", model.name)),
                    AssemblyPlacement,
                    placement_transform(&descriptor.root),
                    ChildOf(root),
                ))
                .id();
            let mut leaf_entities = HashMap::new();
            for leaf in &descriptor.leaves {
                let entity = commands
                    .spawn((
                        Name::new(format!("{} / {}", model.name, leaf.key)),
                        AssemblyLeafPlacement {
                            instance_id: model.id.clone(),
                            key: leaf.key.clone(),
                        },
                        compose_leaf_transform(&leaf.transforms),
                        ChildOf(assembly_root),
                    ))
                    .id();
                leaf_entities.insert(leaf.key.clone(), entity);
            }
            let replaced_graphs = asset_runtime.ensure_assembly_instance(
                &asset_server,
                &model.id,
                descriptor,
                &leaf_entities,
            );
            for handle in replaced_graphs {
                graphs.remove(handle.id());
            }
            visuals.roots.insert(model.id.clone(), visual);
            continue;
        }

        for part in &model.parts {
            let animated = part.motion.as_ref();
            let mesh_handle = meshes.add(mesh_from_core(&part.mesh, animated.is_some()));
            visual.meshes.push(mesh_handle.clone());
            let key = MaterialKey::from(&part.material);
            // Track each newly created material once; shared materials stay shared
            // within this root and are removed exactly once on removal.
            let material_handle = match material_cache.entry(key) {
                Entry::Occupied(entry) => entry.get().clone(),
                Entry::Vacant(entry) => {
                    let handle = materials.add(material_from_core(&part.material));
                    visual.materials.push(handle.clone());
                    entry.insert(handle).clone()
                }
            };
            let mut entity = commands.spawn((
                Name::new(part.name.clone()),
                Mesh3d(mesh_handle.clone()),
                MeshMaterial3d(material_handle),
                // Part geometry is baked in authored scene coordinates; the root
                // owns the runtime offset/heading.
                Transform::default(),
                ChildOf(root),
            ));
            if let Some(terms) = animated {
                // MAIN_WORLD retention lets animate_waves mutate the same Mesh every
                // frame; static parts stay RENDER_WORLD-only. NoFrustumCulling avoids
                // a per-frame AABB recompute.
                entity.insert((
                    WaveMeshVisual {
                        handle: mesh_handle,
                        base_positions: part.mesh.positions.clone(),
                        base_normals: part.mesh.normals.clone(),
                        terms: terms.clone(),
                    },
                    NoFrustumCulling,
                ));
            }
        }
        visuals.roots.insert(model.id.clone(), visual);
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

/// Ambient wave animation. Uses `Res<Time>::elapsed_secs()` — Bevy virtual time, so
/// a host may scale or pause it; it is not claimed to be wall time. It is independent
/// of the cutscene timeline parameter: pausing the cinematic clock does not by itself
/// stop this sampler. `Assets<Mesh>::get_mut` is safe here because animated meshes
/// are created with MAIN_WORLD | RENDER_WORLD (see `mesh_from_core`).
fn animate_waves(time: Res<Time>, mut meshes: ResMut<Assets<Mesh>>, waves: Query<&WaveMeshVisual>) {
    let now = time.elapsed_secs() as f64;
    for wave in &waves {
        let Some(mut mesh) = meshes.get_mut(&wave.handle) else {
            continue;
        };
        write_wave_vertices(&mut mesh, wave, now);
    }
}

/// Rewrite one animated mesh in place: positions = base + wave displacement along
/// +Y, normals = combined static base gradient + wave gradient, normalized. Two
/// passes keep the borrow of each Bevy vertex attribute scoped; trig is still modest
/// for the authored ~6k-vertex ocean grid. Attribute containers are resized/allocated
/// during sync only. Base positions/normals come from the component cache, so the
/// normal pass never borrows two mesh attributes at once or reads a per-frame AABB.
fn write_wave_vertices(mesh: &mut Mesh, visual: &WaveMeshVisual, time: f64) {
    {
        let Ok(attribute) = mesh.try_attribute_mut(Mesh::ATTRIBUTE_POSITION) else {
            return;
        };
        let VertexAttributeValues::Float32x3(positions) = attribute else {
            return;
        };
        for (position, base) in positions.iter_mut().zip(visual.base_positions.iter()) {
            let (height, _, _) = wave_height_and_gradient(&visual.terms, base[0], base[2], time);
            *position = [base[0], base[1] + height, base[2]];
        }
    }
    {
        let Ok(attribute) = mesh.try_attribute_mut(Mesh::ATTRIBUTE_NORMAL) else {
            return;
        };
        let VertexAttributeValues::Float32x3(normals) = attribute else {
            return;
        };
        for ((normal, base), base_normal) in normals
            .iter_mut()
            .zip(visual.base_positions.iter())
            .zip(visual.base_normals.iter())
        {
            *normal = wave_normal_with_base(&visual.terms, *base_normal, base[0], base[2], time);
        }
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
fn mesh_from_core(data: &MeshData, animated: bool) -> Mesh {
    // Animated parts keep the CPU copy so in-place vertex updates are possible every
    // frame; static parts stay RENDER_WORLD-only and drop their CPU copy after upload.
    let usages = if animated {
        RenderAssetUsages::MAIN_WORLD | RenderAssetUsages::RENDER_WORLD
    } else {
        RenderAssetUsages::RENDER_WORLD
    };
    Mesh::new(PrimitiveTopology::TriangleList, usages)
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
    use bevy::asset::{AssetLoadError, AssetPath};

    // T39 finding 7: procedural models used to report no generation, so a same-id
    // unload+reload in ONE JS tick kept the stale renderer root (old meshes stayed
    // visible). Every registration now stamps `GeneratedModel::registration`, which
    // is what `model_generation` returns for every format.
    #[test]
    fn model_generation_advances_for_a_procedural_same_id_reload() {
        const CUBE: &str = r#"{
            "schema": "cinematic.model/v1",
            "id": "gate.cube",
            "name": "Gate Cube",
            "root": { "geometry": { "kind": "cuboid", "size": [1.0, 1.0, 1.0] } }
        }"#;
        let mut engine = EngineState::new();
        let id = engine.load_model_json(CUBE).unwrap();
        let generation = |engine: &EngineState| {
            engine
                .models()
                .iter()
                .find(|model| model.id == id)
                .map(model_generation)
                .expect("model present")
        };
        assert_eq!(generation(&engine), Some(1));
        // Unload + reload with no adapter frame in between: the catalog gate only
        // observes the final state, and the registration still advances.
        engine.unload_model(&id).unwrap();
        engine.load_model_json(CUBE).unwrap();
        assert_eq!(generation(&engine), Some(2));
    }

    // Resource-level, GPU-free proof that removing one root releases exactly its
    // mesh/material values instead of retaining every historical asset.
    #[test]
    fn release_root_assets_removes_the_roots_mesh_and_material_handles() {
        let mut meshes = Assets::<Mesh>::default();
        let mut materials = Assets::<StandardMaterial>::default();
        let mesh = meshes.add(Mesh::new(
            PrimitiveTopology::TriangleList,
            RenderAssetUsages::default(),
        ));
        let material = materials.add(StandardMaterial::default());
        let visual = ModelRootVisual {
            entity: Entity::PLACEHOLDER,
            generation: None,
            meshes: vec![mesh.clone()],
            materials: vec![material.clone()],
        };

        release_root_assets(&mut meshes, &mut materials, &visual);

        assert!(meshes.get(mesh.id()).is_none());
        assert!(materials.get(material.id()).is_none());
    }

    // GPU-free proof that the per-frame wave path updates the same Bevy Mesh in
    // place: attributes/indices survive, positions change with time, and normals
    // remain finite unit vectors. No App/GPU/Assets is required.
    #[test]
    fn wave_mesh_visual_rewrites_positions_and_normals_without_replacing_attributes() {
        let base_positions = vec![[0.0, 0.0, 0.0], [1.0, 0.0, 0.0], [0.0, 0.0, 1.0]];
        let data = MeshData {
            positions: base_positions.clone(),
            normals: vec![[0.0, 1.0, 0.0]; 3],
            uvs: vec![[0.0, 0.0]; 3],
            indices: vec![0, 1, 2],
        };
        let mut mesh = mesh_from_core(&data, true);
        let visual = WaveMeshVisual {
            handle: Handle::default(),
            base_positions: base_positions.clone(),
            base_normals: data.normals.clone(),
            terms: vec![WaveTerm {
                amplitude: 0.5,
                wavelength: 4.0,
                speed: 1.0,
                phase: 0.0,
                direction: [1.0, 0.0],
            }],
        };

        write_wave_vertices(&mut mesh, &visual, 0.0);
        let at_zero = wave_positions(&mut mesh);
        // At t=0 the first vertex sits at phase 0 (height 0); x=1 is a quarter
        // wavelength in, where sin = 1 and the 0.5 amplitude is fully raised.
        assert_eq!(at_zero[0], [0.0, 0.0, 0.0]);
        assert_eq!(at_zero[1][1], 0.5);
        write_wave_vertices(&mut mesh, &visual, 0.5);
        let at_half = wave_positions(&mut mesh);
        assert_ne!(at_half, at_zero);
        assert!((at_half[0][1] - (-0.353_553_4)).abs() < 1.0e-5);
        assert_eq!(at_half[0][0], 0.0);
        assert_eq!(at_half[0][2], 0.0);

        let VertexAttributeValues::Float32x3(normals) =
            mesh.try_attribute_mut(Mesh::ATTRIBUTE_NORMAL).unwrap()
        else {
            panic!("normals attribute must stay Float32x3");
        };
        for normal in normals.iter() {
            let length =
                (normal[0] * normal[0] + normal[1] * normal[1] + normal[2] * normal[2]).sqrt();
            assert!((length - 1.0).abs() < 1.0e-5);
        }
        let VertexAttributeValues::Float32x2(uvs) =
            mesh.try_attribute_mut(Mesh::ATTRIBUTE_UV_0).unwrap()
        else {
            panic!("uv attribute must survive wave updates");
        };
        assert_eq!(uvs.len(), 3);
        let indices = mesh.indices().expect("indices must survive wave updates");
        assert_eq!(indices.len(), 3);
    }

    // IBL contract: the renderer requests the exact published prefiltered pair
    // paths and the conservative documented intensity; no runtime path synthesis.
    #[test]
    fn ibl_paths_and_intensity_match_the_documented_contract() {
        assert_eq!(
            IBL_DIFFUSE_PATH,
            "assets/ibl/studio_small_08_diffuse_rgb9e5_zstd.ktx2"
        );
        assert_eq!(
            IBL_SPECULAR_PATH,
            "assets/ibl/studio_small_08_specular_rgb9e5_zstd.ktx2"
        );
        assert_eq!(IBL_INTENSITY, 300.0);
        assert_eq!(FALLBACK_ENVIRONMENT_INTENSITY, 120.0);
    }

    // Bloom must stay the spatially conservative, thresholded HDR configuration:
    // subtle additive intensity, no low-frequency boost, 45° scattering cap
    // (high_pass_frequency 0.5), prefilter threshold 1.0 / softness 0.5, and the
    // inherited NATURAL constants pinned to concrete Bevy 0.20.1 values rather
    // than re-reading `Bloom::NATURAL`.
    #[test]
    fn bloom_is_subtle_thresholded_and_spatially_conservative() {
        let bloom = cinematic_bloom();
        assert_eq!(bloom.intensity, 0.10);
        assert_eq!(bloom.composite_mode, BloomCompositeMode::Additive);
        assert_eq!(bloom.low_frequency_boost, 0.0);
        assert_eq!(bloom.low_frequency_boost_curvature, 0.95);
        assert_eq!(bloom.high_pass_frequency, 0.5);
        assert_eq!(bloom.prefilter.threshold, 1.0);
        assert_eq!(bloom.prefilter.threshold_softness, 0.5);
        assert_eq!(bloom.max_mip_dimension, 512);
        assert_eq!(bloom.scale, Vec2::ONE);
    }

    // GPU-free mapping of AssetServer load states: a handle requested in Startup
    // can report None/NotLoaded before the loader touches it, so those and Loading
    // all keep the fallback active; only Loaded is ready and Failed is terminal.
    #[test]
    fn ibl_load_state_mapping_treats_missing_and_in_progress_as_pending() {
        let failed = LoadState::Failed(std::sync::Arc::new(AssetLoadError::EmptyPath(
            AssetPath::from(""),
        )));
        assert_eq!(classify_ibl_load_state(None), IblLoadStatus::Pending);
        assert_eq!(
            classify_ibl_load_state(Some(&LoadState::NotLoaded)),
            IblLoadStatus::Pending
        );
        assert_eq!(
            classify_ibl_load_state(Some(&LoadState::Loading)),
            IblLoadStatus::Pending
        );
        assert_eq!(
            classify_ibl_load_state(Some(&LoadState::Loaded)),
            IblLoadStatus::Ready
        );
        assert_eq!(
            classify_ibl_load_state(Some(&failed)),
            IblLoadStatus::Failed
        );
    }

    // The real pair is staged only when BOTH KTX2 maps are Loaded: the first
    // Loaded Update enters Ready (analytic fallback stays for that full frame),
    // and the following Update settles Applied. A failed map (including both
    // failed) settles permanently on the analytic fallback (no retry/reload).
    #[test]
    fn environment_phase_waits_then_stages_only_a_both_ready_pair() {
        use EnvironmentPhase::{Fallback, Loading, Ready};
        use IblLoadStatus::Ready as Loaded;
        use IblLoadStatus::{Failed, Pending};
        assert_eq!(next_environment_phase(Loading, Pending, Pending), Loading);
        assert_eq!(next_environment_phase(Loading, Loaded, Pending), Loading);
        assert_eq!(next_environment_phase(Loading, Pending, Loaded), Loading);
        // Both Loaded does NOT swap in the same Update; it enters the staged
        // Ready state so the GPU image has one full frame to prepare.
        assert_eq!(next_environment_phase(Loading, Loaded, Loaded), Ready);
        assert_eq!(next_environment_phase(Loading, Failed, Loaded), Fallback);
        assert_eq!(next_environment_phase(Loading, Loaded, Failed), Fallback);
        assert_eq!(next_environment_phase(Loading, Failed, Pending), Fallback);
        assert_eq!(next_environment_phase(Loading, Failed, Failed), Fallback);
    }

    // The Ready staging state settles on Applied on the subsequent Update; both
    // applied and fallback remain sticky so no later load state can revive the
    // fallback over a healthy pair or retry a failed pair.
    #[test]
    fn ready_phase_settles_and_settled_phases_are_sticky() {
        use EnvironmentPhase::{Applied, Fallback, Ready};
        use IblLoadStatus::Ready as Loaded;
        use IblLoadStatus::{Failed, Pending};
        assert_eq!(next_environment_phase(Ready, Loaded, Loaded), Applied);
        for state in [Pending, Loaded, Failed] {
            assert_eq!(next_environment_phase(Applied, state, state), Applied);
            assert_eq!(next_environment_phase(Fallback, state, state), Fallback);
        }
        assert_eq!(next_environment_phase(Applied, Failed, Loaded), Applied);
        assert_eq!(next_environment_phase(Applied, Loaded, Failed), Applied);
        assert_eq!(next_environment_phase(Fallback, Loaded, Loaded), Fallback);
        assert_eq!(next_environment_phase(Fallback, Failed, Failed), Fallback);
    }

    // The constructed prefiltered EnvironmentMapLight keeps the exact handles and
    // conservative constant contract, independent of any GPU/app. Distinct valid
    // image handles prove diffuse/specular cannot be cross-wired.
    #[test]
    fn prefiltered_environment_uses_handles_intensity_and_default_lightmap_flag() {
        let mut images = Assets::<Image>::default();
        let diffuse = images.add(Image::default());
        let specular = images.add(Image::default());
        assert_ne!(diffuse.id(), specular.id());
        let environment = prefiltered_environment(diffuse.clone(), specular.clone());
        assert_eq!(environment.diffuse_map.id(), diffuse.id());
        assert_eq!(environment.specular_map.id(), specular.id());
        assert_ne!(environment.diffuse_map.id(), specular.id());
        assert_ne!(environment.specular_map.id(), diffuse.id());
        assert_ne!(environment.diffuse_map.id(), environment.specular_map.id());
        assert_eq!(environment.intensity, IBL_INTENSITY);
        assert_eq!(environment.rotation, Quat::IDENTITY);
        assert!(environment.affects_lightmapped_mesh_diffuse);
    }

    fn wave_positions(mesh: &mut Mesh) -> Vec<[f32; 3]> {
        let VertexAttributeValues::Float32x3(positions) =
            mesh.try_attribute_mut(Mesh::ATTRIBUTE_POSITION).unwrap()
        else {
            panic!("positions attribute must stay Float32x3");
        };
        positions.clone()
    }
}
