// External GLB runtime (`cinematic.asset/v1` + `cinematic.assembly/v1`) — the
// only code that fetches, instantiates and animates external content.
//
// LIFECYCLE (why it is shaped this way):
//   * One URI-keyed SOURCE CACHE owns the single full-`Gltf` load per URI. The T32
//     spike proved Bevy 0.20.1 supports one source handle instantiated many times
//     (`WorldAssetRoot(scene.clone())`), independent per-instance AnimationPlayers,
//     and unload/reload without re-fetching while the source is retained. Loading
//     the full `Gltf` asset (not `GltfAssetLabel::Scene`) is deliberate: scene and
//     animation label loads fetch the GLB twice; `gltf.scenes`/`gltf.animations`
//     already hold labelled handles.
//   * Legacy asset rows (`load_asset_json`) keep one placement entity per model
//     under the model root. Assembly instances (`load_assembly_json`) keep one
//     assembly placement under the model root and one LEAF placement per resolved
//     asset component. Each leaf inserts `WorldAssetRoot(source_scene)` — never an
//     AssetServer call — so a four-wheel car fetches the wheel GLB once.
//   * Readiness is only reported from the `WorldInstanceReady` observer: it proves
//     the scene actually spawned. Asset rows report pending -> ready|failed through
//     core; assembly leaves report per-leaf and the whole status is aggregated.
//     Failure is terminal until unload/reload in both cases.
//   * RECONCILIATION is incremental (see lib.rs `sync_models`): adding an unrelated
//     model never despawns/respawns existing roots, never restarts their animation,
//     and never re-requests a source. Instances are keyed by stable ids
//     (`model id` for asset rows, `instance id + "/" + leaf key` for assembly
//     leaves) and survive catalog changes that do not mention them.
//   * Unload correctness: removing a model root recursively despawns its placement
//     children; a late `WorldInstanceReady`/animation tick for a despawned entity
//     finds no marker and is ignored. The source cache drops a URI only when no
//     live model/leaf references it AND no registered library asset definition
//     references it, so registrations make unload/reload fetch-free.
//
// URI RESOLUTION: core validates a document-base-relative `.glb` URI such as
// `assets/fixtures/BoomBox.glb`. On wasm the HTTP asset reader prepends
// `AssetPlugin::file_path`; lib.rs sets it to "" so the authored URI is the exact
// fetch URL (Vite serves `public/assets/...` at `/assets/...`). Native runs use
// `file_path = "public"`. No absolute/remote URI support exists.
//
// MEASURED METRICS: after a source resolves, the adapter measures its glTF meshes
// (vertices/triangles), material images and CPU texture bytes and reports them to
// core via `report_source_metrics`. Numbers are measured facts, never estimates;
// when an asset collection is not fully resident yet the measurement waits for a
// later frame instead of reporting a partial total.
//
// NOT HANDLED (documented gaps, not silent claims): glTF cameras/lights are
// disabled at load; morph targets/root motion are out of scope.
//
// VISIBLE FAILURES: a command-time clip outside the source's clip table (or a clip
// command on a scene without an AnimationPlayer) leaves playback untouched but
// records a non-terminal leaf `warning` in core/snapshots, cleared by a later
// applicable command. The authored/default clip is still validated at spawn and
// fails the leaf terminally. Failure is terminal for a registration, but a FRESH
// registration (new descriptor generation, including unload+reload in one JS tick)
// re-arms failed entries and re-requests a failed source; healthy sources stay
// cached. Shared-group members are phase-locked every frame against the leader's
// measured player clock (see `sync_group_phases`).
use std::collections::{HashMap, HashSet};

use bevy::{
    animation::{
        AnimationClip, AnimationPlayer, RepeatAnimation,
        graph::{AnimationGraph, AnimationGraphHandle, AnimationNodeIndex},
    },
    asset::{AssetServer, LoadState},
    gltf::{Gltf, GltfLoaderSettings, GltfMaterial, GltfMesh},
    image::Image,
    mesh::Mesh,
    prelude::*,
    world_serialization::{WorldAsset, WorldAssetRoot, WorldInstanceReady},
};
use cinematic_core::{
    AssemblyAnimationPlayback, AssemblyDescriptor, AssemblyLeaf, AssetAnimation, AssetDescriptor,
    AssetRootTransform, EngineState, SharedEngine, SourceMetrics, asset::sanitize_asset_error,
};

use crate::CinematicBridge;

/// Child of a `CinematicModelRoot` that owns the manifest-declared root TRS for a
/// legacy `cinematic.asset/v1` row. The imported GLB is nested under it.
#[derive(Component, Debug, Clone)]
pub(crate) struct AssetPlacement {
    pub id: String,
}

/// Child of a `CinematicModelRoot` for an assembly instance. Owns the assembly
/// definition's top-level root TRS; every leaf placement is a child of this.
#[derive(Component, Debug, Clone)]
pub(crate) struct AssemblyPlacement;

/// One resolved asset leaf placement of an assembly instance. The instance id and
/// leaf key are the stable instance-key pair the runtime reconciles by.
#[derive(Component, Debug, Clone)]
pub(crate) struct AssemblyLeafPlacement {
    pub instance_id: String,
    pub key: String,
}

/// Animation request carried by a legacy asset manifest, resolved to the concrete
/// clip handle once the GLTF source is loaded.
#[derive(Component, Debug, Clone)]
pub(crate) struct AssetAnimationSetup {
    pub clip: Handle<AnimationClip>,
    pub autoplay: bool,
    pub repeat: bool,
}

/// Per-resource loader/runtime state. One source per URI, one entry per legacy
/// asset model, one instance entry per assembly.
#[derive(Resource, Default)]
pub(crate) struct AssetRuntime {
    sources: HashMap<String, SourceEntry>,
    assets: HashMap<String, AssetEntry>,
    assemblies: HashMap<String, AssemblyInstanceEntry>,
}

pub(crate) struct SourceEntry {
    /// Strong handle to the single full-GLTF load. Dropping it (entry pruned when
    /// no live model/leaf/library definition references the URI) releases the
    /// source and cancels a still-pending fetch.
    gltf: Handle<Gltf>,
    /// Scene/clip handles cloned from the loaded `Gltf` sub-assets. `None` while
    /// loading; kept until the source is pruned.
    resolved: Option<ResolvedSource>,
    /// Terminal source-level failure. Every entry referencing the URI reports its
    /// own failure; the source handle is released.
    failed: bool,
    /// Adapter-measured metrics have been reported for this source.
    measured: bool,
}

#[derive(Clone)]
pub(crate) struct ResolvedSource {
    scenes: Vec<Handle<WorldAsset>>,
    clips: Vec<Handle<AnimationClip>>,
}

struct AssetEntry {
    uri: String,
    /// Per-registration generation from the immutable descriptor; a reload in one
    /// frame produces a new generation and forces a fresh scene request.
    generation: u64,
    scene_index: u32,
    animation: Option<AssetAnimation>,
    placement: Entity,
    /// `WorldAssetRoot` has been inserted for the current placement entity.
    requested: bool,
    /// Terminal per-model failure (source missing, bad scene/clip, no player).
    failed: bool,
    /// Animation graph currently attached for the manifest's authored animation.
    /// Replaced on a respawned placement/registration and released on unload so
    /// legacy rows cannot grow `Assets<AnimationGraph>` across reloads (T46 #2).
    graph: Option<Handle<AnimationGraph>>,
}

struct AssemblyInstanceEntry {
    /// Per-registration generation from the immutable descriptor; a reload with
    /// the same definition id produces a new generation and a fresh leaf set.
    generation: u64,
    leaves: HashMap<String, LeafEntry>,
}

struct LeafEntry {
    uri: String,
    scene_index: u32,
    /// Shared animation group from the descriptor, if any. Group leaves are
    /// phase-locked by `sync_group_phases` after all members have a player.
    group: Option<String>,
    /// Authored clip index frozen from the descriptor at registration (group
    /// declaration, component override, or asset manifest default). Terminal
    /// spawn-time validation uses ONLY this value; command-time desired state is
    /// warning-level state and must never relax authored validation.
    authored_clip: Option<u32>,
    /// The scene reached `WorldInstanceReady`. Until then the leaf has not
    /// attempted playback, so command-time no-player/no-clip warnings must not be
    /// reported yet (a pending source is not a missing player).
    ready: bool,
    placement: Entity,
    /// `WorldAssetRoot` has been inserted for this leaf.
    requested: bool,
    /// Terminal per-leaf failure (source missing, bad scene, no player for a
    /// requested clip, ...).
    failed: bool,
    /// The imported scene's AnimationPlayer entity, discovered on readiness.
    player: Option<Entity>,
    /// Clip handles of this leaf's source, used to resolve desired clip indexes.
    clips: Vec<Handle<AnimationClip>>,
    /// Last applied clip and graph data. `None` clip = no clip desired/playing.
    clip: Option<u32>,
    graph: Option<Handle<AnimationGraph>>,
    node: Option<AnimationNodeIndex>,
    /// Last desired state applied, including its seek generation.
    applied: Option<AssemblyAnimationPlayback>,
    /// Last warning reported to core (dedupes per-frame reporting).
    warning: Option<String>,
}

/// Result of one source loader poll. Split from the system so decision logic is
/// GPU-free and unit-testable through the small `resolve_*` helpers.
pub(crate) enum ResolveOutcome {
    Pending,
    Failed,
    Ready(ResolvedSource),
}

/// Compose manifest/camera-transform TRS with core's T * Ry * Rx * Rz * S order.
/// glam's intrinsic `EulerRot::YXZ` is exactly Ry * Rx * Rz, so degrees map 1:1:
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

/// Compose an assembly leaf's transform chain, outermost frame first, exactly like
/// `bounds = root * chain[0] * ... * chain[n] * local`. Bevy's `mul_transform`
/// applies the argument first, so the fold is order-preserving.
pub(crate) fn compose_leaf_transform(frames: &[AssetRootTransform]) -> Transform {
    frames.iter().fold(Transform::IDENTITY, |acc, frame| {
        acc.mul_transform(placement_transform(frame))
    })
}

/// Start the one load that owns a GLB. Settings disable imported cameras/lights so
/// a GLB can never hijack the engine camera or add its own lighting.
pub(crate) fn start_gltf_load(asset_server: &AssetServer, uri: &str) -> Handle<Gltf> {
    asset_server
        .load_builder()
        .with_settings(|settings: &mut GltfLoaderSettings| {
            settings.load_cameras = false;
            settings.load_lights = false;
        })
        .load::<Gltf>(uri.to_owned())
}

/// Decide one source's loader state without mutating it. A missing/broken GLB
/// never produces a `Gltf` value; that is the primary failure leg (HTTP 404,
/// malformed bytes).
pub(crate) fn resolve_source(
    asset_server: &AssetServer,
    gltfs: &Assets<Gltf>,
    entry: &SourceEntry,
    uri: &str,
) -> ResolveOutcome {
    match asset_server.get_load_state(&entry.gltf) {
        Some(LoadState::Failed(_)) => {
            // The source records a terminal state; each referencing row/leaf
            // synthesizes the same deterministic load_failure_message(uri) text.
            let _ = uri;
            return ResolveOutcome::Failed;
        }
        Some(LoadState::Loaded) => {}
        // NotLoaded/Loading/unknown: keep waiting, never fail on absence.
        _ => return ResolveOutcome::Pending,
    }
    let Some(gltf) = gltfs.get(&entry.gltf) else {
        // Load state says Loaded but the asset is not in `Assets` yet; one more
        // frame is the correct behavior (assets arrive deferred).
        return ResolveOutcome::Pending;
    };
    ResolveOutcome::Ready(ResolvedSource {
        scenes: gltf.scenes.clone(),
        clips: gltf.animations.clone(),
    })
}

/// A different descriptor generation is a FRESH registration: unload+reload in
/// one tick, or a Retry after failure. Fresh registrations re-arm the entry and
/// are the only reloads allowed to retry a failed source.
fn asset_entry_is_fresh(existing: Option<&AssetEntry>, generation: u64) -> bool {
    existing.is_none_or(|entry| entry.generation != generation)
}

/// Authored clip of one resolved descriptor leaf, independent of runtime commands:
///   * grouped leaf -> the group declaration's clip (the group owns its state),
///   * ungrouped leaf -> component animation override (replacement, not merge),
///     else the asset manifest's authored default animation, else no clip.
///
/// This is the only clip used for terminal spawn-time validation; commands mutate
/// runtime desired state and must never turn an authored failure into a warning.
fn authored_leaf_clip(descriptor: &AssemblyDescriptor, leaf: &AssemblyLeaf) -> Option<u32> {
    match &leaf.animation_group {
        Some(group) => descriptor.groups.get(group).and_then(|state| state.clip),
        None => leaf.animation.map(|state| state.clip).unwrap_or_else(|| {
            leaf.default_animation
                .as_ref()
                .map(|animation| animation.clip)
        }),
    }
}

/// The authored clip index if the resolved source cannot play it (spawn-time
/// terminal failure). `None` means no authored clip or a playable one. Command-time
/// clips are validated after readiness by `apply_assembly_animations` as warnings.
fn authored_missing_clip(authored: Option<u32>, clips: &[Handle<AnimationClip>]) -> Option<u32> {
    let clip = authored?;
    clip_handle(clips, clip).is_none().then_some(clip)
}

/// Store a new authored-animation graph on a legacy entry, releasing any previous
/// handle first. A same-id reload or respawned placement creates a fresh graph; the
/// old one is dead and must not accumulate in `Assets<AnimationGraph>`.
fn replace_asset_graph(
    entry: &mut AssetEntry,
    graphs: &mut Assets<AnimationGraph>,
    graph: AnimationGraph,
) -> Handle<AnimationGraph> {
    if let Some(previous) = entry.graph.take() {
        graphs.remove(previous.id());
    }
    let handle = graphs.add(graph);
    entry.graph = Some(handle.clone());
    handle
}

/// Whether `ensure_source` must issue a new AssetServer request:
///   * no entry -> yes (first reference),
///   * healthy entry -> no (one fetch per URI; cached across reloads),
///   * failed entry -> only for a FRESH registration (`retry_failed`); the current
///     registration's failure stays terminal so pending rows do not flap.
fn source_request_required(existing: Option<&SourceEntry>, retry_failed: bool) -> bool {
    match existing {
        None => true,
        Some(entry) => entry.failed && retry_failed,
    }
}

impl AssetRuntime {
    /// Get or create the source entry for one URI. Registration is an AssetServer
    /// request only; no I/O happens synchronously.
    ///
    /// `retry_failed` is true when the caller represents a FRESH registration
    /// (asset generation changed / new assembly instance). A failed source is then
    /// dropped and re-requested, so a transient GLB failure cannot poison every
    /// later reload; a healthy source is always reused (one request per URI).
    fn ensure_source(&mut self, asset_server: &AssetServer, uri: &str, retry_failed: bool) {
        if !source_request_required(self.sources.get(uri), retry_failed) {
            return;
        }
        self.sources.insert(
            uri.to_owned(),
            SourceEntry {
                gltf: start_gltf_load(asset_server, uri),
                resolved: None,
                failed: false,
                measured: false,
            },
        );
    }

    /// Ensure the legacy asset-row entry for one catalog model. Existing entries
    /// keep their source and (unless failed) their requested instance; a new
    /// placement (first spawn or a respawned root) re-requests the scene.
    pub(crate) fn ensure_asset_model(
        &mut self,
        asset_server: &AssetServer,
        id: &str,
        descriptor: &AssetDescriptor,
        placement: Entity,
    ) {
        // A new descriptor generation is a fresh registration (unload + load in one
        // tick, or a Retry after failure). It must clear the terminal adapter flags
        // and re-arm any failed source; otherwise the entry is skipped forever at
        // `advance_asset_loads`.
        let fresh_registration = asset_entry_is_fresh(self.assets.get(id), descriptor.generation);
        self.ensure_source(asset_server, &descriptor.uri, fresh_registration);
        match self.assets.get_mut(id) {
            Some(entry) => {
                let selection_changed = entry.scene_index != descriptor.scene
                    || entry.animation != descriptor.animation;
                let generation_changed = entry.generation != descriptor.generation;
                entry.generation = descriptor.generation;
                entry.uri = descriptor.uri.clone();
                entry.scene_index = descriptor.scene;
                entry.animation = descriptor.animation.clone();
                if generation_changed || selection_changed {
                    // Fresh registration/descriptor change: old scene/clip handles
                    // may name the wrong sub-assets, and a failed entry must retry.
                    entry.failed = false;
                    entry.requested = false;
                }
                if entry.placement != placement {
                    entry.placement = placement;
                    if !entry.failed {
                        entry.requested = false;
                    }
                }
            }
            None => {
                self.assets.insert(
                    id.to_owned(),
                    AssetEntry {
                        uri: descriptor.uri.clone(),
                        generation: descriptor.generation,
                        scene_index: descriptor.scene,
                        animation: descriptor.animation.clone(),
                        placement,
                        requested: false,
                        failed: false,
                        graph: None,
                    },
                );
            }
        }
    }

    /// Ensure the assembly instance entry. A different per-registration generation
    /// replaces the leaf set (the scene sync already respawned the root/children);
    /// an unchanged generation keeps existing leaf instances/animation untouched.
    pub(crate) fn ensure_assembly_instance(
        &mut self,
        asset_server: &AssetServer,
        id: &str,
        descriptor: &AssemblyDescriptor,
        leaves: &HashMap<String, Entity>,
    ) -> Vec<Handle<AnimationGraph>> {
        let same = self
            .assemblies
            .get(id)
            .is_some_and(|entry| entry.generation == descriptor.generation);
        if same {
            return Vec::new();
        }
        // Replacing a registration must not leak graph assets: collect the old
        // leaves' graph handles for the caller to remove from Assets<AnimationGraph>.
        let orphan_graphs = self
            .assemblies
            .remove(id)
            .map(|old| {
                old.leaves
                    .into_values()
                    .filter_map(|leaf| leaf.graph)
                    .collect::<Vec<_>>()
            })
            .unwrap_or_default();
        let mut entries = HashMap::new();
        for leaf in &descriptor.leaves {
            let Some(placement) = leaves.get(&leaf.key).copied() else {
                // The scene sync must create every leaf placement; skip instead of
                // panicking if a future code path forgets one.
                continue;
            };
            // Fresh instance registration: retry a failed source instead of
            // inheriting the sticky failure from library-retained cache state.
            self.ensure_source(asset_server, &leaf.uri, true);
            entries.insert(
                leaf.key.clone(),
                LeafEntry {
                    uri: leaf.uri.clone(),
                    scene_index: leaf.scene,
                    group: leaf.animation_group.clone(),
                    authored_clip: authored_leaf_clip(descriptor, leaf),
                    ready: false,
                    placement,
                    requested: false,
                    failed: false,
                    player: None,
                    clips: Vec::new(),
                    clip: None,
                    graph: None,
                    node: None,
                    applied: None,
                    warning: None,
                },
            );
        }
        self.assemblies.insert(
            id.to_owned(),
            AssemblyInstanceEntry {
                generation: descriptor.generation,
                leaves: entries,
            },
        );
        orphan_graphs
    }
}

/// Reconcile the runtime with the live engine: drop entries for unloaded models,
/// drop assembly instances whose generation/model disappeared, and prune source
/// handles that nothing references anymore. References:
///   * every live legacy asset row (one per model),
///   * every live assembly leaf (duplicate refs count individually),
///   * every REGISTERED library asset definition (this is what keeps a source
///     alive across assembly unload/reload and makes reload fetch-free).
pub(crate) fn reconcile_entries(
    runtime: &mut AssetRuntime,
    engine: &EngineState,
) -> Vec<Handle<AnimationGraph>> {
    let mut asset_ids = HashSet::new();
    let mut assembly_ids = HashSet::new();
    for model in engine.models() {
        if model.asset.is_some() {
            asset_ids.insert(model.id.clone());
        }
        if model.assembly.is_some() {
            assembly_ids.insert(model.id.clone());
        }
    }
    let removed_assets: Vec<String> = runtime
        .assets
        .keys()
        .filter(|id| !asset_ids.contains(*id))
        .cloned()
        .collect();
    let mut orphan_graphs = Vec::new();
    for id in removed_assets {
        if let Some(entry) = runtime.assets.remove(&id)
            && let Some(graph) = entry.graph
        {
            orphan_graphs.push(graph);
        }
    }
    // Removed instances release their graph assets, not just entity handles.
    let removed_instances: Vec<String> = runtime
        .assemblies
        .keys()
        .filter(|id| !assembly_ids.contains(*id))
        .cloned()
        .collect();
    for id in removed_instances {
        if let Some(instance) = runtime.assemblies.remove(&id) {
            orphan_graphs.extend(instance.leaves.into_values().filter_map(|leaf| leaf.graph));
        }
    }

    let mut refs: HashMap<&str, usize> = HashMap::new();
    for model in engine.models() {
        if let Some(asset) = &model.asset {
            *refs.entry(asset.uri.as_str()).or_default() += 1;
        }
        if let Some(assembly) = &model.assembly {
            for leaf in &assembly.leaves {
                *refs.entry(leaf.uri.as_str()).or_default() += 1;
            }
        }
    }
    for uri in engine.library().asset_uris() {
        *refs.entry(uri).or_default() += 1;
    }
    runtime
        .sources
        .retain(|uri, _| refs.get(uri.as_str()).copied().unwrap_or(0) > 0);
    orphan_graphs
}

/// Measure a resolved source. Returns None until every glTF mesh/primitive,
/// material and material image the source names is resident in `Assets`, so a
/// reported total is never a partial sum.
pub(crate) fn measure_source(
    gltf: &Gltf,
    gltf_meshes: &Assets<GltfMesh>,
    meshes: &Assets<Mesh>,
    gltf_materials: &Assets<GltfMaterial>,
    images: &Assets<Image>,
) -> Option<SourceMetrics> {
    let mut metrics = SourceMetrics::default();
    let mut mesh_handles: HashSet<Handle<Mesh>> = HashSet::new();
    for gltf_mesh_handle in &gltf.meshes {
        let gltf_mesh = gltf_meshes.get(gltf_mesh_handle)?;
        for primitive in &gltf_mesh.primitives {
            mesh_handles.insert(primitive.mesh.clone());
        }
    }
    for handle in &mesh_handles {
        let mesh = meshes.get(handle)?;
        metrics.vertices = metrics.vertices.saturating_add(mesh.count_vertices());
        metrics.triangles = metrics.triangles.saturating_add(mesh_triangles(mesh));
    }
    let mut image_handles: HashSet<Handle<Image>> = HashSet::new();
    for material_handle in &gltf.materials {
        let material = gltf_materials.get(material_handle)?;
        for image in [
            &material.base_color_texture,
            &material.emissive_texture,
            &material.metallic_roughness_texture,
            &material.normal_map_texture,
            &material.occlusion_texture,
        ]
        .into_iter()
        .flatten()
        {
            image_handles.insert(image.clone());
        }
    }
    for handle in &image_handles {
        let image = images.get(handle)?;
        metrics.images = metrics.images.saturating_add(1);
        // CPU-side bytes only; a GPU-only image with no resident data counts as 0
        // bytes rather than a guessed format size.
        metrics.texture_bytes = metrics
            .texture_bytes
            .saturating_add(image.data.as_ref().map(Vec::len).unwrap_or(0));
    }
    Some(metrics)
}

/// Triangle count of one primitive. Indexed meshes use `indices/3`; non-indexed
/// triangle lists use `vertices/3`. glTF primitives are triangle lists after
/// Bevy's loader conversion, so no strip/fan branch is needed.
pub(crate) fn mesh_triangles(mesh: &Mesh) -> usize {
    mesh.indices()
        .map(|indices| indices.len() / 3)
        .unwrap_or_else(|| mesh.count_vertices() / 3)
}

/// Per-frame loader poll. Cheap while pending (one load-state read per source).
/// Sources resolve once; legacy rows/assembly leaves then insert `WorldAssetRoot`
/// exactly once per placement.
#[allow(clippy::too_many_arguments)]
pub(crate) fn advance_asset_loads(
    shared: Res<CinematicBridge>,
    asset_server: Res<AssetServer>,
    gltfs: Res<Assets<Gltf>>,
    gltf_meshes: Res<Assets<GltfMesh>>,
    meshes: Res<Assets<Mesh>>,
    gltf_materials: Res<Assets<GltfMaterial>>,
    images: Res<Assets<Image>>,
    mut runtime: ResMut<AssetRuntime>,
    mut commands: Commands,
) {
    // 1. Poll every unresolved source and report measured metrics once resolved.
    // Split borrows are explicit: source mutation must not alias entry lookups.
    let AssetRuntime {
        sources,
        assets,
        assemblies,
    } = &mut *runtime;
    let source_uris: Vec<String> = sources.keys().cloned().collect();
    for uri in source_uris {
        let Some(source) = sources.get_mut(&uri) else {
            continue;
        };
        if !source.failed && source.resolved.is_none() {
            match resolve_source(&asset_server, &gltfs, source, &uri) {
                ResolveOutcome::Pending => {}
                ResolveOutcome::Failed => {
                    // The concrete per-row message is synthesized by the entry
                    // loops below (same load_failure_message text); this source
                    // only records the terminal state and releases the handle.
                    source.failed = true;
                    source.gltf = Handle::default();
                }
                ResolveOutcome::Ready(resolved) => source.resolved = Some(resolved),
            }
        }
        if !source.failed
            && !source.measured
            && source.resolved.is_some()
            && let Some(gltf) = gltfs.get(&source.gltf)
            && let Some(metrics) =
                measure_source(gltf, &gltf_meshes, &meshes, &gltf_materials, &images)
        {
            if let Ok(mut engine) = shared.0.lock() {
                engine.report_source_metrics(&uri, metrics);
            }
            source.measured = true;
        }
    }

    // 2. Legacy asset rows: report source failures and request the scene once the
    //    selected scene (and its recursive mesh/material/image dependencies) is
    //    ready. Scene selection stays per descriptor; the source is shared.
    for (id, entry) in assets.iter_mut() {
        if entry.failed || entry.requested {
            continue;
        }
        let Some(source) = sources.get(&entry.uri) else {
            continue;
        };
        if source.failed {
            entry.failed = true;
            report_failure(&shared.0, id, &load_failure_message(&entry.uri));
            continue;
        }
        let Some(resolved) = &source.resolved else {
            continue;
        };
        let Some(scene) = scene_handle(&resolved.scenes, entry.scene_index) else {
            entry.failed = true;
            report_failure(
                &shared.0,
                id,
                &missing_scene_message(entry.scene_index, &entry.uri),
            );
            continue;
        };
        let animation = match &entry.animation {
            None => None,
            Some(animation) => match clip_handle(&resolved.clips, animation.clip) {
                Some(clip) => Some(AssetAnimationSetup {
                    clip,
                    autoplay: animation.autoplay,
                    repeat: animation.repeat,
                }),
                None => {
                    entry.failed = true;
                    report_failure(
                        &shared.0,
                        id,
                        &missing_clip_message(animation.clip, &entry.uri),
                    );
                    continue;
                }
            },
        };
        match scene_state(&asset_server, &scene) {
            SceneState::Ready(scene) => {
                let mut entity = commands.entity(entry.placement);
                entity.insert(WorldAssetRoot(scene));
                if let Some(setup) = animation {
                    entity.insert(setup);
                }
                entry.requested = true;
            }
            SceneState::Pending => {}
            SceneState::Failed => {
                entry.failed = true;
                report_failure(&shared.0, id, &load_failure_message(&entry.uri));
            }
        }
    }

    // 3. Assembly leaves: same source/scene handling, per-leaf status. Only the
    //    AUTHORED clip is validated here. A command-time clip set before readiness
    //    is preserved in core desired state and becomes a non-terminal warning once
    //    the scene is ready; it must not fail the leaf at spawn (T46 finding).
    for (instance_id, instance) in assemblies.iter_mut() {
        for (key, leaf) in instance.leaves.iter_mut() {
            if leaf.failed || leaf.requested {
                continue;
            }
            let Some(source) = sources.get(&leaf.uri) else {
                continue;
            };
            if source.failed {
                leaf.failed = true;
                report_component_failure(
                    &shared.0,
                    instance_id,
                    key,
                    &load_failure_message(&leaf.uri),
                );
                continue;
            }
            let Some(resolved) = &source.resolved else {
                continue;
            };
            let Some(scene) = scene_handle(&resolved.scenes, leaf.scene_index) else {
                leaf.failed = true;
                report_component_failure(
                    &shared.0,
                    instance_id,
                    key,
                    &missing_scene_message(leaf.scene_index, &leaf.uri),
                );
                continue;
            };
            leaf.clips = resolved.clips.clone();
            if let Some(wanted) = authored_missing_clip(leaf.authored_clip, &resolved.clips) {
                leaf.failed = true;
                report_component_failure(
                    &shared.0,
                    instance_id,
                    key,
                    &missing_clip_message(wanted, &leaf.uri),
                );
                continue;
            }
            match scene_state(&asset_server, &scene) {
                SceneState::Ready(scene) => {
                    commands
                        .entity(leaf.placement)
                        .insert(WorldAssetRoot(scene));
                    leaf.requested = true;
                }
                SceneState::Pending => {}
                SceneState::Failed => {
                    leaf.failed = true;
                    report_component_failure(
                        &shared.0,
                        instance_id,
                        key,
                        &load_failure_message(&leaf.uri),
                    );
                }
            }
        }
    }
}

/// Read the desired playback of every loaded assembly instance from core. The
/// engine lock is scoped here so no lock is held while Bevy mutates players.
fn read_assembly_playbacks(
    shared: &SharedEngine,
) -> HashMap<String, cinematic_core::AssemblyPlayback> {
    let Ok(engine) = shared.lock() else {
        return HashMap::new();
    };
    engine
        .models()
        .iter()
        .filter(|model| model.assembly.is_some())
        .filter_map(|model| {
            engine
                .assembly_playback(&model.id)
                .map(|playback| (model.id.clone(), playback))
        })
        .collect()
}

/// Tri-state scene readiness for one selected scene handle. A failed recursive
/// dependency must fail the row/leaf instead of waiting forever for
/// `is_loaded_with_dependencies`.
pub(crate) enum SceneState {
    Ready(Handle<WorldAsset>),
    Pending,
    Failed,
}

fn scene_state(asset_server: &AssetServer, scene: &Handle<WorldAsset>) -> SceneState {
    if let Some((_, dependencies, recursive)) = asset_server.get_load_states(scene)
        && (dependencies.is_failed() || recursive.is_failed())
    {
        return SceneState::Failed;
    }
    if asset_server.is_loaded_with_dependencies(scene) {
        SceneState::Ready(scene.clone())
    } else {
        SceneState::Pending
    }
}

/// `WorldInstanceReady` observer: the only success signal, because it proves the
/// scene *spawned*, not merely downloaded. Handles legacy asset rows and assembly
/// leaves; wires the animation graph/player and reports readiness through core.
#[allow(clippy::too_many_arguments)]
pub(crate) fn on_asset_instance_ready(
    ready: On<WorldInstanceReady>,
    placements: Query<&AssetPlacement>,
    setups: Query<&AssetAnimationSetup>,
    leaves: Query<&AssemblyLeafPlacement>,
    children: Query<&Children>,
    mut players: Query<&mut AnimationPlayer>,
    mut commands: Commands,
    mut graphs: ResMut<Assets<AnimationGraph>>,
    mut runtime: ResMut<AssetRuntime>,
    shared: Res<CinematicBridge>,
) {
    if let Ok(placement) = placements.get(ready.entity) {
        on_asset_ready(
            ready.entity,
            placement,
            setups.get(ready.entity).ok(),
            &children,
            &mut players,
            &mut commands,
            &mut graphs,
            &mut runtime,
            &shared,
        );
        return;
    }
    let Ok(leaf) = leaves.get(ready.entity) else {
        // The placement was despawned by a catalog change before this event was
        // delivered. Nothing to report on; the stale entry is already gone.
        return;
    };
    let desired = shared
        .0
        .lock()
        .ok()
        .and_then(|engine| engine.assembly_leaf_playback(&leaf.instance_id, &leaf.key));
    let Some(instance) = runtime.assemblies.get_mut(&leaf.instance_id) else {
        // Late callback for an unloaded instance: ignore.
        return;
    };
    let Some(entry) = instance.leaves.get_mut(&leaf.key) else {
        return;
    };

    // Discover the imported scene's player even when no clip is requested yet, so
    // a later animation command can drive an already-spawned scene.
    let mut player_entity = None;
    for descendant in children.iter_descendants(ready.entity) {
        if players.get_mut(descendant).is_ok() {
            player_entity = Some(descendant);
            break;
        }
    }
    entry.player = player_entity;

    // Terminal spawn validation is driven by the AUTHORED clip only. A command
    // issued before readiness stays in core desired state and reaches the warning
    // path after readiness; it cannot weaken authored validation. Authored requests
    // still fail terminally (missing player or clip absent from the source).
    if let Some(authored) = entry.authored_clip {
        let Some(_) = player_entity else {
            entry.failed = true;
            report_component_failure(
                &shared.0,
                &leaf.instance_id,
                &leaf.key,
                &missing_player_message(),
            );
            return;
        };
        if let Some(wanted) = authored_missing_clip(Some(authored), &entry.clips) {
            entry.failed = true;
            report_component_failure(
                &shared.0,
                &leaf.instance_id,
                &leaf.key,
                &missing_clip_message(wanted, &entry.uri),
            );
            return;
        }
    }
    // The scene spawned; readiness is independent of whether a command-time clip
    // can be applied. From here `apply_assembly_animations` owns warning state.
    entry.ready = true;

    // Start the CURRENT desired state when it is fully playable. When it is not
    // (command-time invalid clip, or no player on an otherwise-static scene), leave
    // `applied` unset so the apply system records the warning instead of silently
    // claiming success.
    if let Some(desired) = desired
        && let Some(clip) = desired.clip
        && let Some(player_entity) = player_entity
        && let Some(clip_handle) = clip_handle(&entry.clips, clip)
        && let Ok(mut player) = players.get_mut(player_entity)
    {
        if let Some((graph, node)) =
            start_leaf_animation(&mut player, &mut graphs, clip_handle, &desired)
        {
            commands
                .entity(player_entity)
                .insert(AnimationGraphHandle(graph.clone()));
            entry.graph = Some(graph);
            entry.node = Some(node);
            entry.clip = Some(clip);
        }
        entry.applied = Some(desired);
    }
    report_component_ready(&shared.0, &leaf.instance_id, &leaf.key);
}

/// Legacy asset readiness: wire the manifest animation on the imported player,
/// then report ready. Extracted so the observer stays readable.
#[allow(clippy::too_many_arguments)]
fn on_asset_ready(
    entity: Entity,
    placement: &AssetPlacement,
    setup: Option<&AssetAnimationSetup>,
    children: &Query<&Children>,
    players: &mut Query<&mut AnimationPlayer>,
    commands: &mut Commands,
    graphs: &mut ResMut<Assets<AnimationGraph>>,
    runtime: &mut AssetRuntime,
    shared: &CinematicBridge,
) {
    if let Some(setup) = setup {
        let mut attached = false;
        for descendant in children.iter_descendants(entity) {
            if let Ok(mut player) = players.get_mut(descendant) {
                // `AnimationGraph::from_clip` returns the clip node index (the graph
                // root is node 0; T13 measured node 1). Use the returned index — a
                // hardcoded 0 would play nothing.
                let (graph, node) = AnimationGraph::from_clip(setup.clip.clone());
                let handle = match runtime.assets.get_mut(&placement.id) {
                    Some(entry) => replace_asset_graph(entry, &mut *graphs, graph),
                    // The row was unloaded between readiness and this callback; the
                    // graph is harmless and will never be reachable again.
                    None => graphs.add(graph),
                };
                // `play` selects the clip at time 0; `repeat` sets the repeat mode
                // (default is play-once), and `pause` keeps a non-autoplay clip at
                // its start frame instead of advancing.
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
                // glTF creates one player for the scene's animated targets; wiring
                // the first descendant matches the spike evidence.
                break;
            }
        }
        if !attached {
            // The descriptor requested an animation the scene cannot play. Report a
            // terminal failure instead of claiming a merely visible model is ready;
            // `advance_asset_loads` already set `requested`, so only `failed` needs
            // aligning to stop the adapter from re-requesting this placement.
            if let Some(entry) = runtime.assets.get_mut(&placement.id) {
                entry.failed = true;
            }
            report_failure(&shared.0, &placement.id, &missing_player_message());
            return;
        }
    }
    report_ready(&shared.0, &placement.id);
}

/// Report adapter success for one assembly leaf. Errors are intentionally ignored:
///   * `UnknownAssembly` = the instance was unloaded while the leaf was spawning; a
///     late callback must not resurrect state or panic;
///   * `AssemblyStatusConflict` = the state is already terminal (ready->ready is an
///     idempotent no-op inside core, failed stays failed).
pub(crate) fn report_component_ready(shared: &SharedEngine, instance_id: &str, key: &str) {
    if let Ok(mut engine) = shared.lock() {
        let _ = engine.mark_assembly_component_ready(instance_id, key);
    }
}

pub(crate) fn report_component_failure(
    shared: &SharedEngine,
    instance_id: &str,
    key: &str,
    message: &str,
) {
    if let Ok(mut engine) = shared.lock() {
        let _ = engine.mark_assembly_component_failed(instance_id, key, message);
    }
}

/// Start one clip on a player: a fresh graph per clip switch (the T13/T32 spike
/// pattern), explicit `.repeat()`/`.set_speed()`/seek, and pause for a non-playing
/// desired state. Returns the graph handle + node so callers can insert the
/// component and apply later partial updates.
fn start_leaf_animation(
    player: &mut AnimationPlayer,
    graphs: &mut Assets<AnimationGraph>,
    clip: Handle<AnimationClip>,
    desired: &AssemblyAnimationPlayback,
) -> Option<(Handle<AnimationGraph>, AnimationNodeIndex)> {
    let (graph, node) = AnimationGraph::from_clip(clip);
    let handle = graphs.add(graph);
    let active = player.play(node);
    if desired.repeat {
        active.repeat();
    } else {
        active.set_repeat(RepeatAnimation::Never);
    }
    active.set_speed(desired.speed.max(0.0));
    if let Some(time) = desired.time {
        active.seek_to(time as f32);
    }
    if !desired.play {
        active.pause();
    }
    Some((handle, node))
}

/// Report a non-terminal leaf warning to core, deduping per-frame repeats. The
/// warning is visible in snapshots while readiness stays untouched; a later
/// applicable command clears it.
fn set_leaf_warning(
    shared: &SharedEngine,
    instance_id: &str,
    key: &str,
    leaf: &mut LeafEntry,
    message: Option<String>,
) {
    if leaf.warning == message {
        return;
    }
    if let Ok(mut engine) = shared.lock() {
        let _ = engine.set_assembly_component_warning(instance_id, key, message.as_deref());
    }
    leaf.warning = message;
}

/// Maximum phase difference tolerated between two players in the same animation
/// group. A gap larger than this is corrected by seeking the follower to the
/// leader's measured `seek_time`.
const GROUP_PHASE_TOLERANCE_SECONDS: f32 = 0.03;

/// Phase-lock every actively playing animation group. Staggered readiness (body
/// and armour GLBs resolving on different frames) otherwise starts each leaf's
/// clip at a different time. This uses the leader's MEASURED `seek_time` — never a
/// fabricated clock — and seeks followers to it. Explicit group seek commands are
/// applied to every member in the same frame before this pass, so the normal path
/// is a no-op; this pass handles late readiness and accumulating drift.
fn sync_group_phases(
    instance: &AssemblyInstanceEntry,
    playback: &cinematic_core::AssemblyPlayback,
    players: &mut Query<&mut AnimationPlayer>,
) {
    let mut groups: HashMap<&str, Vec<(&str, Entity, AnimationNodeIndex)>> = HashMap::new();
    for (key, leaf) in &instance.leaves {
        let Some(group) = &leaf.group else {
            continue;
        };
        let (Some(player), Some(node), Some(clip)) = (leaf.player, leaf.node, leaf.clip) else {
            continue;
        };
        let Some(desired) = playback.get(key) else {
            continue;
        };
        // Only actively playing clips with the same selected clip index are
        // phase-comparable; paused/static leaves have no meaningful phase.
        if desired.clip != Some(clip) || !desired.play || desired.speed == 0.0 {
            continue;
        }
        groups.entry(group).or_default().push((key, player, node));
    }
    for members in groups.values_mut() {
        if members.len() < 2 {
            continue;
        }
        // Deterministic leader: lowest leaf key, independent of HashMap order.
        members.sort_by(|left, right| left.0.cmp(right.0));
        let mut leader_phase = None;
        for (_, player_entity, node) in members.iter() {
            if let Ok(player) = players.get(*player_entity)
                && let Some(active) = player.animation(*node)
            {
                leader_phase = Some(active.seek_time());
                break;
            }
        }
        let Some(leader_phase) = leader_phase else {
            continue;
        };
        for (_, player_entity, node) in members.iter() {
            let Ok(mut player) = players.get_mut(*player_entity) else {
                continue;
            };
            if let Some(active) = player.animation_mut(*node)
                && (active.seek_time() - leader_phase).abs() > GROUP_PHASE_TOLERANCE_SECONDS
            {
                active.seek_to(leader_phase);
            }
        }
    }
}

/// Per-frame animation reconciliation for assembly leaves. Desired state is read
/// from core in one scoped lock, then applied only when it changed. Group-synced
/// commands update every grouped leaf in the same command, so they apply on the
/// same frame; a repeated same-second seek is forced by the generation counter.
/// After applying desired state, `sync_group_phases` locks live phases.
pub(crate) fn apply_assembly_animations(
    shared: Res<CinematicBridge>,
    mut runtime: ResMut<AssetRuntime>,
    mut graphs: ResMut<Assets<AnimationGraph>>,
    mut players: Query<&mut AnimationPlayer>,
    mut commands: Commands,
) {
    let playbacks = read_assembly_playbacks(&shared.0);
    let AssetRuntime { assemblies, .. } = &mut *runtime;
    for (instance_id, instance) in assemblies.iter_mut() {
        let Some(playback) = playbacks.get(instance_id) else {
            continue;
        };
        for (key, leaf) in instance.leaves.iter_mut() {
            let Some(desired) = playback.get(key).copied() else {
                continue;
            };
            // A terminally failed leaf must not accumulate a warning on top of its
            // core error; the failure is the authoritative state until a fresh
            // registration recreates the leaf. A pending leaf has not attempted its
            // scene yet, so "no player" is not yet a command problem.
            if leaf.failed || !leaf.ready {
                continue;
            }
            if leaf.applied == Some(desired) {
                continue;
            }
            let Some(player_entity) = leaf.player else {
                // A clip command on a scene with no AnimationPlayer is a visible
                // warning, never a silent success. Readiness stays ready because the
                // leaf itself spawned correctly.
                if desired.clip.is_some() {
                    set_leaf_warning(
                        &shared.0,
                        instance_id,
                        key,
                        leaf,
                        Some(missing_player_message()),
                    );
                } else {
                    set_leaf_warning(&shared.0, instance_id, key, leaf, None);
                }
                leaf.applied = Some(desired);
                continue;
            };
            let Ok(mut player) = players.get_mut(player_entity) else {
                continue;
            };
            // No desired clip: stop advancing and remember the state. The graph can
            // stay attached so a later clip command can reuse the player.
            let Some(clip) = desired.clip else {
                player.pause_all();
                leaf.clip = None;
                set_leaf_warning(&shared.0, instance_id, key, leaf, None);
                leaf.applied = Some(desired);
                continue;
            };
            let Some(clip_handle) = clip_handle(&leaf.clips, clip) else {
                // A command-time clip outside this source's clip table cannot be
                // applied. Keep the previous clip playing but expose a warning in the
                // snapshot so the command is not silently claimed as applied.
                set_leaf_warning(
                    &shared.0,
                    instance_id,
                    key,
                    leaf,
                    Some(missing_clip_message(clip, &leaf.uri)),
                );
                leaf.applied = Some(desired);
                continue;
            };
            if leaf.clip != Some(clip) {
                // Clip switch: new graph/node. Remove the previous graph asset so
                // repeated switching cannot leak graphs during one session.
                if let Some(old) = leaf.graph.take() {
                    graphs.remove(old.id());
                }
                if let Some((graph, node)) =
                    start_leaf_animation(&mut player, &mut graphs, clip_handle, &desired)
                {
                    commands
                        .entity(player_entity)
                        .insert(AnimationGraphHandle(graph.clone()));
                    leaf.graph = Some(graph);
                    leaf.node = Some(node);
                    leaf.clip = Some(clip);
                }
            } else if let Some(node) = leaf.node
                && let Some(active) = player.animation_mut(node)
            {
                active.set_speed(desired.speed.max(0.0));
                active.set_repeat(if desired.repeat {
                    RepeatAnimation::Forever
                } else {
                    RepeatAnimation::Never
                });
                // Only an explicit seek generation re-seeks; ordinary state
                // updates (speed/play/repeat) keep the current phase. Continuous
                // group phase-locking below repairs cross-leaf drift.
                if desired.time.is_some()
                    && leaf
                        .applied
                        .is_none_or(|applied| applied.generation != desired.generation)
                {
                    active.seek_to(desired.time.unwrap_or(0.0) as f32);
                }
                if desired.play {
                    active.resume();
                } else {
                    active.pause();
                }
            }
            set_leaf_warning(&shared.0, instance_id, key, leaf, None);
            leaf.applied = Some(desired);
        }
        // Lock live phase across every shared group in this instance.
        sync_group_phases(instance, playback, &mut players);
    }
}

/// Legacy asset readiness report (unchanged semantics, shared failure text).
pub(crate) fn report_ready(shared: &SharedEngine, id: &str) {
    if let Ok(mut engine) = shared.lock() {
        let _ = engine.mark_asset_ready(id);
    }
}

/// Report adapter failure; late-callback/conflict guarantee identical to assets.
pub(crate) fn report_failure(shared: &SharedEngine, id: &str, message: &str) {
    if let Ok(mut engine) = shared.lock() {
        let _ = engine.mark_asset_failed(id, message);
    }
}

/// Scene selector. Kept separate from the system so index handling is testable
/// without a GLB/GPU.
pub(crate) fn scene_handle(
    scenes: &[Handle<WorldAsset>],
    index: u32,
) -> Option<Handle<WorldAsset>> {
    scenes.get(index as usize).cloned()
}

/// Animation clip selector (same rationale as `scene_handle`).
pub(crate) fn clip_handle(
    clips: &[Handle<AnimationClip>],
    index: u32,
) -> Option<Handle<AnimationClip>> {
    clips.get(index as usize).cloned()
}

// Failure strings are fixed, user-safe descriptions of the observed condition: no
// filesystem detail, no network stack trace. Core sanitizes again and caps length.
pub(crate) fn load_failure_message(uri: &str) -> String {
    sanitize_asset_error(&format!("failed to load {uri}"))
}

pub(crate) fn missing_scene_message(index: u32, uri: &str) -> String {
    sanitize_asset_error(&format!("scene {index} is missing from {uri}"))
}

pub(crate) fn missing_clip_message(index: u32, uri: &str) -> String {
    sanitize_asset_error(&format!("animation clip {index} is missing from {uri}"))
}

pub(crate) fn missing_player_message() -> String {
    sanitize_asset_error("animation requested but the imported scene has no AnimationPlayer")
}

#[cfg(test)]
mod tests {
    use super::*;
    use bevy::{
        asset::{RenderAssetUsages, uuid::Uuid},
        ecs::system::RunSystemOnce,
        mesh::Indices,
        render::render_resource::PrimitiveTopology,
    };
    use cinematic_core::{AssetStatus, shared_engine};

    // Minimal asset-library document (validated by core; only ids/URIs matter here).
    const ASSET: &str = r#"{
        "schema": "cinematic.asset/v1",
        "id": "library.unit",
        "name": "Unit Fixture",
        "source": { "uri": "assets/fixtures/RiggedFigure.glb" },
        "bounds": { "min": [-1.0, 0.0, -1.0], "max": [1.0, 2.0, 1.0] },
        "root": {}
    }"#;

    const SECOND_ASSET: &str = r#"{
        "schema": "cinematic.asset/v1",
        "id": "library.second",
        "name": "Second Fixture",
        "source": { "uri": "assets/fixtures/BoomBox.glb" },
        "bounds": { "min": [-1.0, 0.0, -1.0], "max": [1.0, 2.0, 1.0] },
        "root": {}
    }"#;

    const ASSEMBLY: &str = r#"{
        "schema": "cinematic.assembly/v1",
        "id": "fixture.assembly",
        "name": "Fixture Assembly",
        "components": [
            { "name": "left", "asset": "library.unit", "transform": { "translation": [-2.0, 0.0, 0.0] } },
            { "name": "right", "asset": "library.unit", "transform": { "translation": [2.0, 0.0, 0.0] } }
        ]
    }"#;

    // Two leaves sharing one animation group: the phase-sync fixture.
    const GROUPED_ASSEMBLY: &str = r#"{
        "schema": "cinematic.assembly/v1",
        "id": "fixture.groups",
        "name": "Grouped Fixture",
        "animation_groups": {
            "figure": { "clip": 0, "play": true, "repeat": true, "speed": 1.0, "time": 0.0 }
        },
        "components": [
            { "name": "a", "asset": "library.unit", "animation_group": "figure" },
            { "name": "b", "asset": "library.unit", "animation_group": "figure" }
        ]
    }"#;

    fn weak_world(index: u128) -> Handle<WorldAsset> {
        Handle::Uuid(Uuid::from_u128(index), std::marker::PhantomData)
    }

    fn weak_clip(index: u128) -> Handle<AnimationClip> {
        Handle::Uuid(Uuid::from_u128(index), std::marker::PhantomData)
    }

    fn empty_source() -> SourceEntry {
        SourceEntry {
            gltf: Handle::default(),
            resolved: None,
            failed: false,
            measured: false,
        }
    }

    // Manifest/leaf root TRS must match core's T * Ry * Rx * Rz * S exactly:
    // translation and scale are direct, and the Euler order is pinned by mapping
    // basis vectors (Ry then Rx then Rz).
    #[test]
    fn placement_transform_matches_core_trs_order_and_scale() {
        let transform = placement_transform(&AssetRootTransform {
            translation: [1.0, 2.0, 3.0],
            rotation_deg: [0.0, 90.0, 0.0],
            scale: [2.0, 2.0, 2.0],
            controllable: true,
        });
        assert_eq!(transform.translation, Vec3::new(1.0, 2.0, 3.0));
        assert_eq!(transform.scale, Vec3::splat(2.0));
        assert!(
            transform
                .transform_point(Vec3::X)
                .abs_diff_eq(Vec3::new(1.0, 2.0, 1.0), 1.0e-6)
        );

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

        assert_eq!(
            placement_transform(&AssetRootTransform {
                translation: [0.0, 0.0, 0.0],
                rotation_deg: [0.0, 0.0, 0.0],
                scale: [1.0, 1.0, 1.0],
                controllable: true,
            }),
            Transform::IDENTITY
        );
    }

    // Leaf chains compose outermost-first: a wheels component at z+3 then the
    // wheel at x-1 lands at (-1, 0, 3); the asset root frame is last.
    #[test]
    fn compose_leaf_transform_applies_frames_outermost_first() {
        let frames = [
            AssetRootTransform {
                translation: [0.0, 0.0, 3.0],
                rotation_deg: [0.0, 0.0, 0.0],
                scale: [1.0, 1.0, 1.0],
                controllable: true,
            },
            AssetRootTransform {
                translation: [-1.0, 0.0, 0.0],
                rotation_deg: [0.0, 0.0, 0.0],
                scale: [1.0, 1.0, 1.0],
                controllable: true,
            },
            AssetRootTransform {
                translation: [0.0, 0.0, 0.0],
                rotation_deg: [0.0, 0.0, 0.0],
                scale: [1.0, 1.0, 1.0],
                controllable: true,
            },
        ];
        let composed = compose_leaf_transform(&frames);
        assert_eq!(composed.translation, Vec3::new(-1.0, 0.0, 3.0));
        assert_eq!(composed.rotation, Quat::IDENTITY);
        assert_eq!(composed.scale, Vec3::ONE);
        assert_eq!(compose_leaf_transform(&[]), Transform::IDENTITY);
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

    // A source used only by an unloaded asset row is pruned; a source referenced by
    // a REGISTERED library asset definition survives the unload so a later assembly
    // reload is fetch-free. Assembly leaves count as individual refs.
    #[test]
    fn reconcile_prunes_orphan_sources_and_keeps_library_sources() {
        let shared = shared_engine();
        let (model_id, assembly_id) = {
            let mut engine = shared.lock().unwrap();
            engine
                .register_asset_library_json(ASSET)
                .expect("library asset");
            engine
                .register_asset_library_json(SECOND_ASSET)
                .expect("second asset");
            engine
                .register_assembly_library_json(ASSEMBLY)
                .expect("assembly library");
            let model = engine
                .load_asset_json(SECOND_ASSET)
                .expect("legacy asset model");
            let assembly = engine
                .load_assembly_json("fixture.assembly")
                .expect("assembly instance");
            (model, assembly)
        };

        let mut runtime = AssetRuntime::default();
        runtime.sources.insert(
            "assets/fixtures/RiggedFigure.glb".to_owned(),
            empty_source(),
        );
        runtime
            .sources
            .insert("assets/fixtures/BoomBox.glb".to_owned(), empty_source());
        // A stale source with no live model/leaf/library reference (an orphan).
        runtime
            .sources
            .insert("assets/fixtures/Orphan.glb".to_owned(), empty_source());

        {
            let engine = shared.lock().unwrap();
            reconcile_entries(&mut runtime, &engine);
        }
        // Both library-referenced URIs survive; the orphan is pruned.
        assert_eq!(runtime.sources.len(), 2);
        assert!(!runtime.sources.contains_key("assets/fixtures/Orphan.glb"));

        // Unloading the legacy model prunes its entry, but the BoomBox source is
        // still referenced by the registered SECOND_ASSET library definition.
        shared.lock().unwrap().unload_model(&model_id).unwrap();
        {
            let engine = shared.lock().unwrap();
            reconcile_entries(&mut runtime, &engine);
        }
        assert!(
            runtime
                .sources
                .contains_key("assets/fixtures/RiggedFigure.glb")
        );
        assert!(runtime.sources.contains_key("assets/fixtures/BoomBox.glb"));
        assert!(!runtime.assets.contains_key(&model_id));

        // Unloading the assembly still keeps the library-referenced source.
        shared.lock().unwrap().unload_model(&assembly_id).unwrap();
        {
            let engine = shared.lock().unwrap();
            reconcile_entries(&mut runtime, &engine);
        }
        assert!(
            runtime
                .sources
                .contains_key("assets/fixtures/RiggedFigure.glb")
        );
        assert!(runtime.assemblies.is_empty());
        assert_eq!(runtime.sources.len(), 2);
    }

    // Readiness mapping through the real core state: pending -> ready, ready->ready
    // idempotent, late callback after unload is a no-op.
    #[test]
    fn component_readiness_is_idempotent_and_ignores_unloaded_instances() {
        let shared = shared_engine();
        let id = {
            let mut engine = shared.lock().unwrap();
            engine.register_asset_library_json(ASSET).unwrap();
            engine.register_assembly_library_json(ASSEMBLY).unwrap();
            engine.load_assembly_json("fixture.assembly").unwrap()
        };
        assert_eq!(
            shared
                .lock()
                .unwrap()
                .assembly_component_status(&id, "left"),
            Some(AssetStatus::Pending)
        );

        report_component_ready(&shared, &id, "left");
        report_component_ready(&shared, &id, "right");
        assert_eq!(
            shared
                .lock()
                .unwrap()
                .assembly_component_status(&id, "left"),
            Some(AssetStatus::Ready)
        );
        report_component_ready(&shared, &id, "left");
        assert_eq!(
            shared
                .lock()
                .unwrap()
                .assembly_component_status(&id, "left"),
            Some(AssetStatus::Ready)
        );

        shared.lock().unwrap().unload_model(&id).unwrap();
        // Late WorldInstanceReady for an unloaded instance: no panic/resurrection.
        report_component_ready(&shared, &id, "left");
        assert_eq!(
            shared
                .lock()
                .unwrap()
                .assembly_component_status(&id, "left"),
            None
        );
    }

    // Failure mapping: pending -> failed stores the sanitized message; ready after
    // failed is a core conflict and our helper leaves the terminal state untouched.
    #[test]
    fn component_failure_is_terminal_and_ignores_conflicting_ready() {
        let shared = shared_engine();
        let id = {
            let mut engine = shared.lock().unwrap();
            engine.register_asset_library_json(ASSET).unwrap();
            engine.register_assembly_library_json(ASSEMBLY).unwrap();
            engine.load_assembly_json("fixture.assembly").unwrap()
        };

        report_component_failure(&shared, &id, "left", "failed to load fixture");
        {
            let engine = shared.lock().unwrap();
            assert_eq!(
                engine.assembly_component_status(&id, "left"),
                Some(AssetStatus::Failed)
            );
            assert_eq!(
                engine.assembly_component_error(&id, "left"),
                Some("failed to load fixture")
            );
            assert_eq!(engine.assembly_status(&id), Some(AssetStatus::Failed));
        }

        // ready after failed is rejected by core; swallowing it keeps failed.
        report_component_ready(&shared, &id, "left");
        assert_eq!(
            shared
                .lock()
                .unwrap()
                .assembly_component_status(&id, "left"),
            Some(AssetStatus::Failed)
        );
    }

    // ---- T41 regression coverage -----------------------------------------

    fn asset_entry(generation: u64, failed: bool) -> AssetEntry {
        AssetEntry {
            uri: "assets/fixtures/RiggedFigure.glb".to_owned(),
            generation,
            scene_index: 0,
            animation: None,
            placement: Entity::PLACEHOLDER,
            requested: false,
            failed,
            graph: None,
        }
    }

    fn leaf_entry(
        group: Option<&str>,
        player: Option<Entity>,
        clip: Option<u32>,
        node: Option<AnimationNodeIndex>,
        applied: Option<AssemblyAnimationPlayback>,
    ) -> LeafEntry {
        LeafEntry {
            uri: "assets/fixtures/RiggedFigure.glb".to_owned(),
            scene_index: 0,
            group: group.map(str::to_owned),
            // Most apply-path tests model an already-ready leaf; pending-warning
            // coverage flips this flag explicitly.
            authored_clip: None,
            ready: true,
            placement: Entity::PLACEHOLDER,
            requested: true,
            failed: false,
            player,
            clips: Vec::new(),
            clip,
            graph: None,
            node,
            applied,
            warning: None,
        }
    }

    // T48: a command-time invalid clip issued BEFORE readiness must be preserved and
    // become the same non-terminal warning as a post-ready command; an authored
    // invalid clip still fails at spawn. `authored_leaf_clip` is the spawn-time
    // source of truth and is independent of runtime command state.
    #[test]
    fn authored_clip_is_independent_of_runtime_commands() {
        const ANIMATED_ASSET: &str = r#"{
            "schema": "cinematic.asset/v1",
            "id": "library.animated",
            "name": "Animated Fixture",
            "source": { "uri": "assets/fixtures/RiggedFigure.glb", "animation": { "clip": 2 } },
            "bounds": { "min": [-1.0, 0.0, -1.0], "max": [1.0, 2.0, 1.0] },
            "root": {}
        }"#;
        // Ungrouped leaves: component override replaces the manifest default; a
        // static leaf has no authored clip at all.
        const OVERRIDE_ASSEMBLY: &str = r#"{
            "schema": "cinematic.assembly/v1",
            "id": "fixture.override",
            "name": "Override Fixture",
            "components": [
                { "name": "clip", "asset": "library.animated", "animation": { "clip": 4 } },
                { "name": "default", "asset": "library.animated" },
                { "name": "static", "asset": "library.unit" }
            ]
        }"#;

        let shared = shared_engine();
        let (group_id, override_id) = {
            let mut engine = shared.lock().unwrap();
            engine.register_asset_library_json(ASSET).unwrap();
            engine.register_asset_library_json(ANIMATED_ASSET).unwrap();
            engine
                .register_assembly_library_json(GROUPED_ASSEMBLY)
                .unwrap();
            engine
                .register_assembly_library_json(OVERRIDE_ASSEMBLY)
                .unwrap();
            (
                engine.load_assembly_json("fixture.groups").unwrap(),
                engine.load_assembly_json("fixture.override").unwrap(),
            )
        };
        let authored = |id: &str, key: &str| {
            let engine = shared.lock().unwrap();
            let model = engine.models().iter().find(|model| model.id == id).unwrap();
            let descriptor = model.assembly.as_ref().unwrap();
            let leaf = descriptor
                .leaves
                .iter()
                .find(|leaf| leaf.key == key)
                .unwrap();
            authored_leaf_clip(descriptor, leaf)
        };
        // Both grouped leaves inherit the group declaration's clip 0.
        assert_eq!(authored(&group_id, "a"), Some(0));
        assert_eq!(authored(&group_id, "b"), Some(0));
        assert_eq!(authored(&override_id, "clip"), Some(4));
        assert_eq!(authored(&override_id, "default"), Some(2));
        assert_eq!(authored(&override_id, "static"), None);

        // A command changes runtime desired state only; authored validation remains
        // pinning clip 0 (so the spawn check cannot be relaxed by a pre-ready typo).
        shared
            .lock()
            .unwrap()
            .animation_command_json(
                r#"{"action":"set_animation","target":"fixture.groups","group":"figure","clip":9}"#,
            )
            .unwrap();
        assert_eq!(authored(&group_id, "a"), Some(0));
        assert_eq!(authored(&group_id, "b"), Some(0));

        // Spawn-time failure decision: only the authored index is checked.
        let clips = [weak_clip(1)];
        assert_eq!(authored_missing_clip(None, &clips), None);
        assert_eq!(authored_missing_clip(Some(0), &clips), None);
        assert_eq!(authored_missing_clip(Some(1), &clips), Some(1));
        assert_eq!(authored_missing_clip(Some(0), &[]), Some(0));
    }

    // T48: pending leaves have not attempted their scene, so a desired clip must
    // not produce a spurious no-player warning before readiness. Once ready, the
    // same command state becomes the documented non-terminal warning.
    #[test]
    fn pending_leaves_do_not_warn_until_ready() {
        let shared = shared_engine();
        let instance = {
            let mut engine = shared.lock().unwrap();
            engine.register_asset_library_json(ASSET).unwrap();
            engine.register_assembly_library_json(ASSEMBLY).unwrap();
            let id = engine.load_assembly_json("fixture.assembly").unwrap();
            // Model the scene having spawned before the command is observed.
            engine.mark_assembly_component_ready(&id, "left").unwrap();
            engine
                .animation_command_json(
                    r#"{"action":"set_animation","target":"fixture.assembly","component":"left","clip":2}"#,
                )
                .unwrap();
            id
        };

        let mut world = World::new();
        world.insert_resource(CinematicBridge(shared.clone()));
        world.insert_resource(Assets::<AnimationGraph>::default());
        world.insert_resource(AssetRuntime {
            sources: HashMap::new(),
            assets: HashMap::new(),
            assemblies: HashMap::from([(
                instance.clone(),
                AssemblyInstanceEntry {
                    generation: 1,
                    leaves: HashMap::from([
                        ("left".to_owned(), {
                            let mut leaf = leaf_entry(None, None, None, None, None);
                            // Not observed as ready yet: no warning may be reported.
                            leaf.ready = false;
                            leaf
                        }),
                        ("right".to_owned(), leaf_entry(None, None, None, None, None)),
                    ]),
                },
            )]),
        });

        world.run_system_once(apply_assembly_animations).unwrap();
        assert_eq!(
            shared
                .lock()
                .unwrap()
                .assembly_component_warning(&instance, "left"),
            None
        );

        // Mark the leaf ready with no AnimationPlayer: the command is preserved and
        // now surfaces as the documented warning while readiness itself is untouched.
        {
            let mut runtime = world.get_resource_mut::<AssetRuntime>().unwrap();
            runtime
                .assemblies
                .get_mut(&instance)
                .unwrap()
                .leaves
                .get_mut("left")
                .unwrap()
                .ready = true;
        }
        world.run_system_once(apply_assembly_animations).unwrap();
        let engine = shared.lock().unwrap();
        assert_eq!(
            engine.assembly_component_warning(&instance, "left"),
            Some(missing_player_message().as_str())
        );
        assert_eq!(
            engine.assembly_component_status(&instance, "left"),
            Some(AssetStatus::Ready)
        );
    }

    fn player_phase(world: &World, entity: Entity, node: AnimationNodeIndex) -> f32 {
        let player = world.get::<AnimationPlayer>(entity).expect("player");
        let active = player.animation(node).expect("active animation");
        active.seek_time()
    }

    fn set_player_phase(world: &mut World, entity: Entity, node: AnimationNodeIndex, phase: f32) {
        let mut player = world.get_mut::<AnimationPlayer>(entity).expect("player");
        let active = player.animation_mut(node).expect("active animation");
        active.seek_to(phase);
    }

    // T39 finding 1/2: a failed entry/source must be re-armed by a FRESH
    // registration, while a healthy source keeps its single fetch and a failed
    // source never flaps within one registration.
    #[test]
    fn fresh_registrations_rearm_failed_entries_and_sources() {
        // Legacy asset rows: a new descriptor generation is the only fresh signal.
        assert!(asset_entry_is_fresh(None, 7));
        assert!(!asset_entry_is_fresh(Some(&asset_entry(7, false)), 7));
        assert!(!asset_entry_is_fresh(Some(&asset_entry(7, true)), 7));
        assert!(asset_entry_is_fresh(Some(&asset_entry(6, true)), 7));

        // Sources: first reference requests; healthy entries are never refetched;
        // failed entries retry only when the caller represents a fresh registration.
        assert!(source_request_required(None, false));
        assert!(source_request_required(None, true));
        let healthy = empty_source();
        assert!(!source_request_required(Some(&healthy), false));
        assert!(!source_request_required(Some(&healthy), true));
        let mut failed = empty_source();
        failed.failed = true;
        assert!(!source_request_required(Some(&failed), false));
        assert!(source_request_required(Some(&failed), true));
    }

    // T46 finding 2 (optional): legacy animated rows track the one graph they
    // attach. A reload/respawn replaces it and unload returns it for removal, so
    // legacy rows cannot grow `Assets<AnimationGraph>` either.
    #[test]
    fn legacy_asset_graphs_are_replaced_and_returned_on_unload() {
        let shared = shared_engine();
        let id = {
            let mut engine = shared.lock().unwrap();
            engine.register_asset_library_json(ASSET).unwrap();
            engine.load_asset_json(ASSET).unwrap()
        };

        let mut graphs = Assets::<AnimationGraph>::default();
        let mut entry = asset_entry(1, false);
        let first = replace_asset_graph(
            &mut entry,
            &mut graphs,
            AnimationGraph::from_clip(weak_clip(1)).0,
        );
        assert!(graphs.get(first.id()).is_some());
        assert_eq!(entry.graph.as_ref().map(Handle::id), Some(first.id()));
        let second = replace_asset_graph(
            &mut entry,
            &mut graphs,
            AnimationGraph::from_clip(weak_clip(2)).0,
        );
        assert!(graphs.get(first.id()).is_none());
        assert!(graphs.get(second.id()).is_some());
        assert_eq!(entry.graph.as_ref().map(Handle::id), Some(second.id()));

        let mut runtime = AssetRuntime::default();
        runtime.assets.insert(id.clone(), entry);
        {
            let engine = shared.lock().unwrap();
            assert!(reconcile_entries(&mut runtime, &engine).is_empty());
        }
        assert!(runtime.assets.contains_key(&id));

        shared.lock().unwrap().unload_model(&id).unwrap();
        let orphans = {
            let engine = shared.lock().unwrap();
            reconcile_entries(&mut runtime, &engine)
        };
        assert_eq!(orphans, vec![second]);
        assert!(runtime.assets.is_empty());
    }

    // T39 finding 7: assemblies are unloaded by dropping their entries; every
    // leaf graph handle must come back so `Assets<AnimationGraph>` cannot grow
    // across repeated load/unload cycles.
    #[test]
    fn reconcile_returns_graph_handles_for_removed_instances() {
        let shared = shared_engine();
        let instance = {
            let mut engine = shared.lock().unwrap();
            engine.register_asset_library_json(ASSET).unwrap();
            engine.register_assembly_library_json(ASSEMBLY).unwrap();
            engine.load_assembly_json("fixture.assembly").unwrap()
        };
        let graph_left =
            Handle::<AnimationGraph>::Uuid(Uuid::from_u128(301), std::marker::PhantomData);
        let graph_right =
            Handle::<AnimationGraph>::Uuid(Uuid::from_u128(302), std::marker::PhantomData);
        let mut left = leaf_entry(None, None, Some(0), None, None);
        left.graph = Some(graph_left.clone());
        let mut right = leaf_entry(None, None, Some(0), None, None);
        right.graph = Some(graph_right.clone());

        let mut runtime = AssetRuntime::default();
        runtime.assemblies.insert(
            instance.clone(),
            AssemblyInstanceEntry {
                generation: 1,
                leaves: HashMap::from([("left".to_owned(), left), ("right".to_owned(), right)]),
            },
        );

        // While the instance is loaded, reconcile keeps it and orphans nothing.
        {
            let engine = shared.lock().unwrap();
            assert!(reconcile_entries(&mut runtime, &engine).is_empty());
        }
        assert!(runtime.assemblies.contains_key(&instance));

        // Unloading removes the instance and reports both graph handles exactly once.
        shared.lock().unwrap().unload_model(&instance).unwrap();
        let orphans = {
            let engine = shared.lock().unwrap();
            reconcile_entries(&mut runtime, &engine)
        };
        assert_eq!(orphans.len(), 2);
        assert!(orphans.contains(&graph_left));
        assert!(orphans.contains(&graph_right));
        assert!(runtime.assemblies.is_empty());

        // A second reconcile after cleanup reports nothing (no double removal).
        let again = {
            let engine = shared.lock().unwrap();
            reconcile_entries(&mut runtime, &engine)
        };
        assert!(again.is_empty());
    }

    // T39 finding 7: a non-indexed glTF primitive has no `indices()` array; its
    // triangle count is `vertices / 3`, never a misleading zero.
    #[test]
    fn mesh_triangles_counts_indexed_and_non_indexed_primitives() {
        let mut mesh = Mesh::new(
            PrimitiveTopology::TriangleList,
            RenderAssetUsages::default(),
        );
        mesh.insert_attribute(Mesh::ATTRIBUTE_POSITION, vec![[0.0_f32, 0.0, 0.0]; 6]);
        assert!(mesh.indices().is_none());
        assert_eq!(mesh_triangles(&mesh), 2);
        mesh.insert_indices(Indices::U32(vec![0, 1, 2, 3, 4, 5]));
        assert_eq!(mesh_triangles(&mesh), 2);
    }

    // T39 finding 3: shared groups are phase-locked against the LEADER's measured
    // `seek_time`, not a fabricated clock. A follower further than the tolerance
    // behind is seeked onto the leader; a follower inside the tolerance is left
    // alone so per-frame sync never churns every player.
    #[test]
    fn group_phase_sync_seeks_followers_to_the_measured_leader_phase() {
        let shared = shared_engine();
        let instance = {
            let mut engine = shared.lock().unwrap();
            engine.register_asset_library_json(ASSET).unwrap();
            engine
                .register_assembly_library_json(GROUPED_ASSEMBLY)
                .unwrap();
            engine.load_assembly_json("fixture.groups").unwrap()
        };
        let playback = shared
            .lock()
            .unwrap()
            .assembly_playback(&instance)
            .expect("playback");
        let desired = playback.get("a").copied().expect("group state");

        let node = AnimationNodeIndex::new(1);
        let mut world = World::new();
        world.insert_resource(CinematicBridge(shared.clone()));
        world.insert_resource(Assets::<AnimationGraph>::default());
        let leader = world.spawn(AnimationPlayer::default()).id();
        let follower = world.spawn(AnimationPlayer::default()).id();
        for (entity, phase) in [(leader, 0.5_f32), (follower, 0.1_f32)] {
            let mut player = world.get_mut::<AnimationPlayer>(entity).unwrap();
            let active = player.play(node);
            active.set_speed(1.0);
            active.resume();
            active.seek_to(phase);
        }
        world.insert_resource(AssetRuntime {
            sources: HashMap::new(),
            assets: HashMap::new(),
            assemblies: HashMap::from([(
                instance.clone(),
                AssemblyInstanceEntry {
                    generation: 1,
                    leaves: HashMap::from([
                        (
                            "a".to_owned(),
                            leaf_entry(
                                Some("figure"),
                                Some(leader),
                                Some(0),
                                Some(node),
                                Some(desired),
                            ),
                        ),
                        (
                            "b".to_owned(),
                            leaf_entry(
                                Some("figure"),
                                Some(follower),
                                Some(0),
                                Some(node),
                                Some(desired),
                            ),
                        ),
                    ]),
                },
            )]),
        });

        world.run_system_once(apply_assembly_animations).unwrap();
        // "a" is the lowest-key leader; "b" at 0.1 s is > 30 ms behind 0.5 s.
        assert_eq!(player_phase(&world, leader, node), 0.5);
        assert_eq!(player_phase(&world, follower, node), 0.5);

        // Inside the tolerance the follower keeps its own phase (0.01 s drift is
        // not corrected; only real desync from staggered readiness is).
        set_player_phase(&mut world, leader, node, 2.5);
        set_player_phase(&mut world, follower, node, 2.51);
        world.run_system_once(apply_assembly_animations).unwrap();
        assert_eq!(player_phase(&world, leader, node), 2.5);
        assert_eq!(player_phase(&world, follower, node), 2.51);
    }

    // T39 finding 5: commands that cannot be applied must surface a non-terminal
    // leaf warning (readiness stays ready) and be cleared by a later applicable
    // command, instead of the adapter silently claiming success.
    #[test]
    fn unappliable_clip_commands_surface_warnings_and_clear_when_applicable() {
        let shared = shared_engine();
        let instance = {
            let mut engine = shared.lock().unwrap();
            engine.register_asset_library_json(ASSET).unwrap();
            engine.register_assembly_library_json(ASSEMBLY).unwrap();
            let id = engine.load_assembly_json("fixture.assembly").unwrap();
            engine.mark_assembly_component_ready(&id, "left").unwrap();
            engine.mark_assembly_component_ready(&id, "right").unwrap();
            engine
                .animation_command_json(
                    r#"{"action":"set_animation","target":"fixture.assembly","component":"left","clip":2}"#,
                )
                .unwrap();
            engine
                .animation_command_json(
                    r#"{"action":"set_animation","target":"fixture.assembly","component":"right","clip":2}"#,
                )
                .unwrap();
            id
        };

        let mut world = World::new();
        world.insert_resource(CinematicBridge(shared.clone()));
        world.insert_resource(Assets::<AnimationGraph>::default());
        let right_player = world.spawn(AnimationPlayer::default()).id();
        world.insert_resource(AssetRuntime {
            sources: HashMap::new(),
            assets: HashMap::new(),
            assemblies: HashMap::from([(
                instance.clone(),
                AssemblyInstanceEntry {
                    generation: 1,
                    leaves: HashMap::from([
                        // No imported AnimationPlayer at all.
                        ("left".to_owned(), leaf_entry(None, None, None, None, None)),
                        // A player with an empty clip table: clip 2 is unresolvable.
                        (
                            "right".to_owned(),
                            leaf_entry(None, Some(right_player), None, None, None),
                        ),
                    ]),
                },
            )]),
        });

        world.run_system_once(apply_assembly_animations).unwrap();
        {
            let engine = shared.lock().unwrap();
            // Readiness is untouched by a warning.
            assert_eq!(
                engine.assembly_component_status(&instance, "left"),
                Some(AssetStatus::Ready)
            );
            assert_eq!(
                engine.assembly_component_warning(&instance, "left"),
                Some(missing_player_message().as_str())
            );
            assert_eq!(
                engine.assembly_component_warning(&instance, "right"),
                Some(missing_clip_message(2, "assets/fixtures/RiggedFigure.glb").as_str())
            );
        }

        // Give the player a resolvable clip table and command clip 0: the clip
        // starts and the warning clears (a warning is not sticky).
        {
            let mut engine = shared.lock().unwrap();
            engine
                .animation_command_json(
                    r#"{"action":"set_animation","target":"fixture.assembly","component":"right","clip":0}"#,
                )
                .unwrap();
        }
        {
            let mut runtime = world.get_resource_mut::<AssetRuntime>().unwrap();
            let right_leaf = runtime
                .assemblies
                .get_mut(&instance)
                .unwrap()
                .leaves
                .get_mut("right")
                .unwrap();
            right_leaf.clips = vec![weak_clip(9)];
        }
        world.run_system_once(apply_assembly_animations).unwrap();
        {
            let engine = shared.lock().unwrap();
            assert_eq!(engine.assembly_component_warning(&instance, "right"), None);
            // "left" was not re-commanded, so its warning remains visible.
            assert_eq!(
                engine.assembly_component_warning(&instance, "left"),
                Some(missing_player_message().as_str())
            );
        }
        let runtime = world.get_resource::<AssetRuntime>().unwrap();
        let right_leaf = runtime
            .assemblies
            .get(&instance)
            .unwrap()
            .leaves
            .get("right")
            .unwrap();
        assert_eq!(right_leaf.clip, Some(0));
        assert!(right_leaf.graph.is_some());
        assert!(right_leaf.node.is_some());

        // T39 finding 5/7e: a terminally failed leaf must not gain a warning on top
        // of its core error (the failure is the authoritative state).
        shared
            .lock()
            .unwrap()
            .animation_command_json(
                r#"{"action":"set_animation","target":"fixture.assembly","component":"right","clip":9}"#,
            )
            .unwrap();
        {
            let mut runtime = world.get_resource_mut::<AssetRuntime>().unwrap();
            runtime
                .assemblies
                .get_mut(&instance)
                .unwrap()
                .leaves
                .get_mut("right")
                .unwrap()
                .failed = true;
        }
        world.run_system_once(apply_assembly_animations).unwrap();
        assert_eq!(
            shared
                .lock()
                .unwrap()
                .assembly_component_warning(&instance, "right"),
            None
        );
    }
}
