// Modular assembly manifests (`cinematic.assembly/v1`).
//
// SCOPE — renderer-neutral by construction, exactly like `cinematic.asset/v1`:
//   * This module only *describes* and *resolves* assemblies. It never fetches a
//     URI, never parses bytes, and links no Bevy/glTF crate.
//   * An assembly is a tree of components. Each component references either a
//     registered asset library definition (`cinematic.asset/v1` by its stable id)
//     or another registered assembly library definition. The same library id may
//     appear in several components (e.g. four wheels from one wheel source); the
//     renderer adapter instantiates the already-loaded GLB scene once per leaf.
//   * Library definitions are registered explicitly and have NO catalog row and
//     NO I/O. They persist across assembly unload/reload, which is what lets the
//     renderer reuse one source handle for every instance.
//
// WHY A SEPARATE FORMAT: `cinematic.asset/v1` describes exactly one imported GLB
// root; `cinematic.model/v1` promises generated parts. An assembly has no
// geometry of its own — its bounds are DERIVED from component transforms and the
// referenced assets' declared local bounds — so it gets its own discriminator and
// its own validation, keeping the existing formats' invariants untouched.
//
// PLACEMENT SEMANTICS (also documented in assets/README.md):
//   scene_bounds = AABB(top_root * component_chain * asset_root * declared AABB)
//   leaf render transform chain = component tiles in depth-first order, then the
//   asset definition's own root. The TOP-LEVEL definition's root is applied once
//   by the renderer as the assembly placement entity (mirrored in
//   `AssemblyDescriptor::root`), exactly like an asset manifest root.
//   A NESTED assembly's `root` is deliberately IGNORED when it is used as a
//   component: the referencing component's transform replaces it, so a sub-model
//   cannot secretly shift all of its consumers. This is pinned by tests.
//
// ANIMATION: each library asset may declare a default animation (the asset
// format). An assembly component may REPLACE that default with `animation`, or it
// may join a named `animationGroup`; grouped leaves ignore leaf overrides because
// the group owns their state. A group is a shared desired playback state
// (clip/play/repeat/speed/time) so a person assembled from body/head/armour GLBs
// with the same clip layout can start, pause, seek and change clip together. The
// clip index is interpreted per source GLB; synchronized groups are only
// meaningful when the sources share the clip order. Group declarations from
// nested definitions merge into the instance; conflicting declarations of the
// same group name are rejected at load, and the 64-group cap is enforced on the
// RESOLVED instance (not just each authored map). A command may address a group
// directly or a grouped leaf by `component`; the latter is an alias for the
// group, so shared state is never forked per leaf. The RENDERER keeps group
// members phase-locked against a measured player clock (see asset_runtime.rs).
//
// RUNTIME STATUS lives in EngineState (see engine.rs), never in the immutable
// descriptor: every leaf is `pending` after registration, the adapter reports
// `ready`/`failed` per leaf, and the whole instance aggregates those. `failed` is
// terminal for that registration, matching the accepted asset lifecycle; a fresh
// registration (unload + reload, even in one JS tick) re-arms it and re-requests
// a failed source. A non-terminal adapter `warning` (e.g. a command-time clip the
// leaf's source cannot play) is snapshot state, not readiness.
use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::asset::{
    AssetAnimation, AssetFile, AssetLocalBounds, AssetRoot, AssetRootTransform,
    MAX_ASSET_ANIMATION_CLIP, parse_asset_json, validate_asset,
};
use crate::error::{AssemblyError, AssetError, ModelError};
use crate::math::{Mat4, from_trs, identity, multiply, transform_point};
use crate::mesh::{Bounds, GeneratedModel};
use crate::schema::{Transform, is_valid_identifier, is_valid_part_name, validate_transform};

/// Root schema discriminator for assembly library manifests.
pub const ASSEMBLY_SCHEMA: &str = "cinematic.assembly/v1";
/// Maximum direct components in one assembly definition.
pub const MAX_ASSEMBLY_COMPONENTS: usize = 256;
/// Maximum assembly definitions in one resolution chain, counting the top-level
/// definition (depth 8 = at most seven nested levels).
pub const MAX_ASSEMBLY_DEPTH: usize = 8;
/// Maximum resolved asset leaves in one assembly instance. Duplicate references
/// each count, because each is a real rendered instance.
pub const MAX_ASSEMBLY_LEAVES: usize = 512;
/// Maximum distinct animation groups in one resolved instance.
pub const MAX_ASSEMBLY_GROUPS: usize = 64;
/// Maximum playback speed multiplier accepted for authored/commanded animation.
pub const MAX_ASSEMBLY_SPEED: f32 = 16.0;
/// Maximum authored/commanded seek time in seconds (one hour).
pub const MAX_ASSEMBLY_TIME: f64 = 3_600.0;
/// Library asset ids are ordinary identifiers (same rule as model/asset ids).
pub const MAX_LIBRARY_ID_LEN: usize = 128;
/// Component-name length cap; component names are path segments.
pub const MAX_COMPONENT_NAME_LEN: usize = 64;

/// One authored `cinematic.assembly/v1` library document.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct AssemblyFile {
    pub schema: String,
    pub id: String,
    pub name: String,
    /// Source group used for catalog display. Defaults to the id prefix before
    /// the first '.', the same convention as procedural/asset records.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub group: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub description: Option<String>,
    /// Top-level placement applied once to the whole instance. When this assembly
    /// is used as a component of another assembly this root is ignored.
    #[serde(default)]
    pub root: AssetRoot,
    /// Named shared playback states. Each leaf may reference one by name; a group
    /// must be declared consistently by every definition in the resolved tree
    /// (identical declarations merge, conflicting ones are rejected at load).
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub animation_groups: BTreeMap<String, AssemblyAnimationState>,
    /// Ordered components. Order is preserved in resolution/snapshots.
    pub components: Vec<AssemblyComponent>,
}

/// One component of an assembly. Exactly one of `asset`/`assembly` must be set.
#[derive(Debug, Clone, Deserialize, Serialize, PartialEq)]
#[serde(deny_unknown_fields)]
pub struct AssemblyComponent {
    /// Unique within the definition; becomes a path segment of the leaf key.
    pub name: String,
    /// Library asset definition id (`cinematic.asset/v1`).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub asset: Option<String>,
    /// Nested library assembly definition id.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assembly: Option<String>,
    /// Component-local placement, composed outermost-first down the chain.
    #[serde(default)]
    pub transform: Transform,
    /// Shared animation group this leaf belongs to. A leaf may not also set its
    /// own `animation` override: group state owns the leaf.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub animation_group: Option<String>,
    /// Leaf-only animation override. Only valid on asset refs (nested assembly
    /// components cannot carry one), and mutually exclusive with a group.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub animation: Option<AssemblyAnimationState>,
}

/// Desired playback state exposed to the adapter and snapshots. `clip` is a glTF
/// animation index inside the leaf's source GLB; `None` means "no clip selected"
/// (a static leaf, or a lean on the asset manifest's authored default during
/// resolution). `time` is the last commanded seek target in seconds, never a
/// fabricated live player clock.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct AssemblyAnimationState {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub clip: Option<u32>,
    pub play: bool,
    pub repeat: bool,
    pub speed: f32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub time: Option<f64>,
}

impl Default for AssemblyAnimationState {
    fn default() -> Self {
        // Neutral state: no clip selected, playback enabled once a clip exists,
        // looping, normal speed, no seek. Resolution replaces this with the asset
        // manifest's default animation for uncontrolled leaves.
        Self {
            clip: None,
            play: true,
            repeat: true,
            speed: 1.0,
            time: None,
        }
    }
}

impl AssemblyAnimationState {
    /// Initial state for an uncontrolled leaf from its asset's authored default
    /// animation. `speed`/`time` have no asset-manifest equivalent.
    pub(crate) fn from_asset_animation(animation: &AssetAnimation) -> Self {
        Self {
            clip: Some(animation.clip),
            play: animation.autoplay,
            repeat: animation.repeat,
            speed: 1.0,
            time: None,
        }
    }

    fn validate(&self, path: &str, field: &'static str) -> Result<(), AssemblyError> {
        if let Some(clip) = self.clip
            && clip > MAX_ASSET_ANIMATION_CLIP
        {
            return Err(AssemblyError::InvalidValue {
                path: path.to_owned(),
                field,
                reason: format!("clip must be <= {MAX_ASSET_ANIMATION_CLIP} (got {clip})"),
            });
        }
        if !self.speed.is_finite() || self.speed < 0.0 || self.speed > MAX_ASSEMBLY_SPEED {
            return Err(AssemblyError::InvalidValue {
                path: path.to_owned(),
                field,
                reason: format!(
                    "speed must be finite and within 0..={MAX_ASSEMBLY_SPEED} (got {})",
                    self.speed
                ),
            });
        }
        if let Some(time) = self.time
            && (!time.is_finite() || time < 0.0 || time > MAX_ASSEMBLY_TIME)
        {
            return Err(AssemblyError::InvalidValue {
                path: path.to_owned(),
                field,
                reason: format!(
                    "time must be finite and within 0..={MAX_ASSEMBLY_TIME} seconds (got {time})"
                ),
            });
        }
        Ok(())
    }
}

/// Renderer-facing resolved leaf. The adapter spawns one world instance per leaf
/// under the assembly root; `transforms` is composed with the same T*Ry*Rx*Rz*S
/// order core uses, outermost frame first, ending with the asset definition root.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssemblyLeaf {
    /// Stable expanded component path ("body", "left-hand/torch", ...). Unique in
    /// the resolved instance; status and animation state are keyed by it.
    pub key: String,
    /// Library asset definition id this leaf instantiates.
    pub asset_id: String,
    /// GLB URI from the asset definition (never fetched by core).
    pub uri: String,
    /// glTF scene index from the asset definition.
    pub scene: u32,
    /// Authored placement frames, outermost component first, asset root last.
    pub transforms: Vec<AssetRootTransform>,
    /// Asset-declared local AABB (pre asset root transform).
    pub local_bounds: AssetLocalBounds,
    /// Shared animation group, when assigned.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub animation_group: Option<String>,
    /// Leaf override; only present on asset refs and only when not grouped.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub animation: Option<AssemblyAnimationState>,
    /// Asset manifest default animation, used to seed an uncontrolled leaf.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub default_animation: Option<AssetAnimation>,
}

/// Renderer-neutral resolved descriptor stored on `GeneratedModel::assembly`.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssemblyDescriptor {
    /// Library definition id the instance was created from.
    pub definition_id: String,
    /// Per-registration counter. A reload with the same definition id gets a new
    /// generation, which is how the adapter detects that it must respawn leaves
    /// even when the model id and catalog revision gate did not change.
    pub generation: u64,
    /// Top-level placement TRS. Ignored for nested use (see module header).
    pub root: AssetRootTransform,
    /// Resolved asset leaves in deterministic depth-first component order.
    pub leaves: Vec<AssemblyLeaf>,
    /// Initial desired group states (only groups referenced by a leaf).
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub groups: BTreeMap<String, AssemblyAnimationState>,
}

/// Result of resolving a definition against the registered libraries.
#[derive(Debug, Clone, PartialEq)]
pub struct ResolvedAssembly {
    pub descriptor: AssemblyDescriptor,
    pub bounds: Bounds,
}

/// In-memory library registry: stable ids -> validated definitions. No I/O, no
/// catalog rows, and definitions persist when instances unload. Registration is
/// idempotent for an identical document; a conflicting redefinition is rejected.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct AssemblyLibrary {
    assets: BTreeMap<String, AssetFile>,
    assemblies: BTreeMap<String, AssemblyFile>,
}

impl AssemblyLibrary {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn asset(&self, id: &str) -> Option<&AssetFile> {
        self.assets.get(id)
    }

    pub fn assembly(&self, id: &str) -> Option<&AssemblyFile> {
        self.assemblies.get(id)
    }

    pub fn has_asset(&self, id: &str) -> bool {
        self.assets.contains_key(id)
    }

    pub fn has_assembly(&self, id: &str) -> bool {
        self.assemblies.contains_key(id)
    }

    pub fn asset_count(&self) -> usize {
        self.assets.len()
    }

    pub fn assembly_count(&self) -> usize {
        self.assemblies.len()
    }

    /// Every registered asset URI, in deterministic id order. The renderer keeps
    /// a source alive while any registered definition needs it, which is what
    /// makes unload/reload fetch-free for library-driven assemblies.
    pub fn asset_uris(&self) -> impl Iterator<Item = &str> {
        self.assets.values().map(|asset| asset.source.uri.as_str())
    }

    /// Register a validated asset definition. The caller normally parses with
    /// `parse_asset_json`, but validation runs again so direct construction cannot
    /// bypass it.
    pub fn register_asset(&mut self, file: AssetFile) -> Result<(), AssemblyError> {
        validate_asset(&file).map_err(map_asset_error)?;
        match self.assets.get(&file.id) {
            Some(existing) if existing == &file => Ok(()),
            Some(_) => Err(AssemblyError::LibraryConflict {
                kind: "asset",
                id: file.id,
            }),
            None => {
                self.assets.insert(file.id.clone(), file);
                Ok(())
            }
        }
    }

    /// Register a validated assembly definition. Structurally validated here;
    /// references to other definitions are resolved (and cycle-checked) at load,
    /// so registration order does not matter.
    pub fn register_assembly(&mut self, file: AssemblyFile) -> Result<(), AssemblyError> {
        validate_assembly(&file)?;
        match self.assemblies.get(&file.id) {
            Some(existing) if existing == &file => Ok(()),
            Some(_) => Err(AssemblyError::LibraryConflict {
                kind: "assembly",
                id: file.id,
            }),
            None => {
                self.assemblies.insert(file.id.clone(), file);
                Ok(())
            }
        }
    }
}

fn map_asset_error(error: AssetError) -> AssemblyError {
    // Asset library registration reuses the asset validator; keep its precise
    // path/field/reason text while exposing it through the assembly error surface.
    match error {
        AssetError::Json { message } => AssemblyError::Json { message },
        AssetError::WrongSchema { expected, actual } => {
            AssemblyError::WrongAssetSchema { expected, actual }
        }
        AssetError::InvalidAssetId { id } => AssemblyError::InvalidAssetId { id },
        AssetError::InvalidAssetName { name } => AssemblyError::InvalidAssetName { name },
        AssetError::InvalidAssetGroup { group } => AssemblyError::InvalidAssetGroup { group },
        AssetError::InvalidValue {
            path,
            field,
            reason,
        } => AssemblyError::InvalidValue {
            path,
            field,
            reason,
        },
    }
}

/// Parse and validate a `cinematic.assembly/v1` document.
pub fn parse_assembly_json(json: &str) -> Result<AssemblyFile, AssemblyError> {
    let file: AssemblyFile = serde_json::from_str(json).map_err(|err| AssemblyError::Json {
        message: err.to_string(),
    })?;
    validate_assembly(&file)?;
    Ok(file)
}

/// Structural validation (no cross-definition resolution). Called by the parser,
/// by library registration, and by load.
pub fn validate_assembly(file: &AssemblyFile) -> Result<(), AssemblyError> {
    if file.schema != ASSEMBLY_SCHEMA {
        return Err(AssemblyError::WrongSchema {
            expected: ASSEMBLY_SCHEMA,
            actual: file.schema.clone(),
        });
    }
    if !is_valid_identifier(&file.id) {
        return Err(AssemblyError::InvalidAssemblyId {
            id: file.id.clone(),
        });
    }
    let name = file.name.trim();
    if name.is_empty() || file.name.chars().count() > 128 {
        return Err(AssemblyError::InvalidAssemblyName {
            name: file.name.clone(),
        });
    }
    if let Some(group) = &file.group
        && (!is_valid_identifier(group) || group.len() > 64)
    {
        return Err(AssemblyError::InvalidAssemblyGroup {
            group: group.clone(),
        });
    }
    if let Some(description) = &file.description
        && description.chars().count() > 1_000
    {
        return Err(AssemblyError::InvalidValue {
            path: file.id.clone(),
            field: "description",
            reason: "must be at most 1000 characters".to_owned(),
        });
    }
    validate_root(&file.root, &file.id)?;

    if file.components.is_empty() {
        return Err(AssemblyError::EmptyComponents {
            id: file.id.clone(),
        });
    }
    if file.components.len() > MAX_ASSEMBLY_COMPONENTS {
        return Err(AssemblyError::TooManyComponents {
            id: file.id.clone(),
            count: file.components.len(),
            max: MAX_ASSEMBLY_COMPONENTS,
        });
    }
    if file.animation_groups.len() > MAX_ASSEMBLY_GROUPS {
        return Err(AssemblyError::TooManyGroups {
            id: file.id.clone(),
            count: file.animation_groups.len(),
            max: MAX_ASSEMBLY_GROUPS,
        });
    }
    for (group, state) in &file.animation_groups {
        validate_group_name(group, &file.id)?;
        state.validate(&file.id, "animation_groups")?;
    }

    let mut names = BTreeSet::new();
    for component in &file.components {
        let path = format!("{}/{}", file.id, component.name);
        if !is_valid_part_name(&component.name) {
            return Err(AssemblyError::InvalidValue {
                path: path.clone(),
                field: "components.name",
                reason: format!(
                    "must match [A-Za-z0-9][A-Za-z0-9._-]{{0,{MAX_COMPONENT_NAME_LEN}}}"
                ),
            });
        }
        if !names.insert(component.name.clone()) {
            return Err(AssemblyError::DuplicateComponentName {
                id: file.id.clone(),
                name: component.name.clone(),
            });
        }
        match (&component.asset, &component.assembly) {
            (Some(_), Some(_)) => {
                return Err(AssemblyError::InvalidValue {
                    path,
                    field: "components",
                    reason: "specify exactly one of asset or assembly".to_owned(),
                });
            }
            (None, None) => {
                return Err(AssemblyError::InvalidValue {
                    path,
                    field: "components",
                    reason: "specify exactly one of asset or assembly".to_owned(),
                });
            }
            (Some(asset), None) => {
                if asset.len() > MAX_LIBRARY_ID_LEN || !is_valid_identifier(asset) {
                    return Err(AssemblyError::InvalidValue {
                        path,
                        field: "components.asset",
                        reason: format!(
                            "asset library id must match [A-Za-z0-9][A-Za-z0-9._-]{{0,{MAX_LIBRARY_ID_LEN}}}"
                        ),
                    });
                }
                // The renderer applies one leaf transform chain; a nested-assembly
                // override would silently do nothing, so reject it here.
                if let Some(group) = &component.animation_group {
                    validate_group_name(group, &path)?;
                    if component.animation.is_some() {
                        return Err(AssemblyError::InvalidValue {
                            path,
                            field: "components.animation",
                            reason: "animation and animation_group are mutually exclusive"
                                .to_owned(),
                        });
                    }
                }
                if let Some(animation) = &component.animation {
                    animation.validate(&path, "components.animation")?;
                }
            }
            (None, Some(assembly)) => {
                if assembly.len() > MAX_LIBRARY_ID_LEN || !is_valid_identifier(assembly) {
                    return Err(AssemblyError::InvalidValue {
                        path,
                        field: "components.assembly",
                        reason: format!(
                            "assembly library id must match [A-Za-z0-9][A-Za-z0-9._-]{{0,{MAX_LIBRARY_ID_LEN}}}"
                        ),
                    });
                }
                // Direct self-reference is a cycle; deeper cycles need the resolved
                // graph and are caught at load.
                if assembly == &file.id {
                    return Err(AssemblyError::Cycle {
                        chain: format!("{} -> {}", file.id, assembly),
                    });
                }
                // Animation overrides live only on leaf asset refs; a nested
                // assembly component carrying either would be ambiguous.
                if component.animation.is_some() || component.animation_group.is_some() {
                    return Err(AssemblyError::InvalidValue {
                        path,
                        field: "components",
                        reason: "animation overrides/groups are only allowed on asset refs"
                            .to_owned(),
                    });
                }
            }
        }
        validate_component_transform(&component.transform, &path)?;
    }
    Ok(())
}

fn validate_group_name(group: &str, path: &str) -> Result<(), AssemblyError> {
    if !is_valid_identifier(group) || group.len() > 64 {
        return Err(AssemblyError::InvalidValue {
            path: path.to_owned(),
            field: "components.animation_group",
            reason: "animation group must match [A-Za-z0-9][A-Za-z0-9._-]{0,63}".to_owned(),
        });
    }
    Ok(())
}

/// Reuse the procedural/asset transform validator so scale/translation/Euler
/// limits and error wording stay identical across every authored format.
fn validate_component_transform(transform: &Transform, path: &str) -> Result<(), AssemblyError> {
    match validate_transform(transform, path) {
        Ok(()) => Ok(()),
        Err(ModelError::InvalidValue {
            path,
            field,
            reason,
        }) => Err(AssemblyError::InvalidValue {
            path,
            field,
            reason,
        }),
        Err(other) => Err(AssemblyError::InvalidValue {
            path: path.to_owned(),
            field: "components.transform",
            reason: other.to_string(),
        }),
    }
}

fn validate_root(root: &AssetRoot, path: &str) -> Result<(), AssemblyError> {
    match validate_transform(&root.transform, path) {
        Ok(()) => Ok(()),
        Err(ModelError::InvalidValue {
            path,
            field,
            reason,
        }) => Err(AssemblyError::InvalidValue {
            path,
            field,
            reason,
        }),
        Err(other) => Err(AssemblyError::InvalidValue {
            path: path.to_owned(),
            field: "root.transform",
            reason: other.to_string(),
        }),
    }
}

/// Resolve a definition against the registered libraries: expand nested
/// assemblies, detect cycles/depth/leaf overflows, merge animation groups, and
/// derive scene bounds from component chains and asset-declared local bounds.
pub fn resolve_assembly(
    library: &AssemblyLibrary,
    file: &AssemblyFile,
) -> Result<ResolvedAssembly, AssemblyError> {
    validate_assembly(file)?;
    let root = root_transform(&file.root);
    let (root_translation, root_rotation, root_scale) = file.root.transform.as_f32();
    let mut resolver = Resolver {
        library,
        leaf_count: 0,
        leaves: Vec::new(),
        declarations: BTreeMap::new(),
        used_groups: BTreeSet::new(),
        stack: Vec::new(),
        bounds: None,
        root_matrix: from_trs(root_translation, root_rotation, root_scale),
    };
    let mut chain = Vec::new();
    let mut path = Vec::new();
    resolver.visit(file, identity(), &mut chain, &mut path)?;

    // Every leaf that references a group must have a materialized state (declared
    // or the neutral default); unreferenced declarations are dropped so the
    // descriptor only describes this instance.
    let mut groups = BTreeMap::new();
    for name in &resolver.used_groups {
        let state = resolver
            .declarations
            .get(name)
            .and_then(|declared| *declared)
            .unwrap_or_default();
        groups.insert(name.clone(), state);
    }
    // Per-definition validation caps each authored map; nested definitions merge
    // their referenced groups into one instance. Enforce the cap on the RESOLVED
    // set too, otherwise depth-8 nesting could smuggle unbounded group state into
    // snapshots and adapter maps.
    if groups.len() > MAX_ASSEMBLY_GROUPS {
        return Err(AssemblyError::TooManyGroups {
            id: file.id.clone(),
            count: groups.len(),
            max: MAX_ASSEMBLY_GROUPS,
        });
    }

    let descriptor = AssemblyDescriptor {
        definition_id: file.id.clone(),
        // EngineState stamps the real per-registration generation; the pure
        // resolver has no runtime identity to assign.
        generation: 0,
        root,
        leaves: resolver.leaves,
        groups,
    };
    let bounds = resolver
        .bounds
        .ok_or_else(|| AssemblyError::EmptyComponents {
            id: file.id.clone(),
        })?;
    // The renderer-facing contract is f32; reject a composition that only exists
    // in f64 (mirrors the asset bounds rule) instead of shipping an invisible root.
    if bounds
        .size()
        .iter()
        .any(|extent| !extent.is_finite() || *extent <= 0.0)
    {
        return Err(AssemblyError::InvalidValue {
            path: file.id.clone(),
            field: "components",
            reason: "resolved bounds collapse below f32 resolution (scene bounds need a positive extent on every axis)"
                .to_owned(),
        });
    }
    Ok(ResolvedAssembly { descriptor, bounds })
}

/// Convert a resolved definition into the shared catalog record. Parts stay empty
/// and measured counts stay 0: core has no mesh to measure (the adapter reports
/// measured source metrics later, never fabricated here). The descriptor is what
/// tells the renderer which GLB to instantiate per leaf and with which transform.
pub fn generate_assembly_model(
    library: &AssemblyLibrary,
    file: &AssemblyFile,
) -> Result<GeneratedModel, AssemblyError> {
    let resolved = resolve_assembly(library, file)?;
    Ok(model_from_resolved(file, resolved))
}

fn model_from_resolved(file: &AssemblyFile, resolved: ResolvedAssembly) -> GeneratedModel {
    let group = file
        .group
        .clone()
        .unwrap_or_else(|| file.id.split('.').next().unwrap_or("assemblies").to_owned());
    GeneratedModel {
        id: file.id.clone(),
        name: file.name.clone(),
        group,
        description: file.description.clone(),
        controllable: file.root.controllable,
        parts: Vec::new(),
        bounds: resolved.bounds,
        vertex_count: 0,
        triangle_count: 0,
        // EngineState stamps the per-registration generation after generation.
        registration: 0,
        cutscene: None,
        asset: None,
        assembly: Some(resolved.descriptor),
    }
}

fn root_transform(root: &AssetRoot) -> AssetRootTransform {
    let (translation, rotation_deg, scale) = root.transform.as_f32();
    AssetRootTransform {
        translation,
        rotation_deg,
        scale,
        controllable: root.controllable,
    }
}

fn frame_transform(transform: &Transform) -> AssetRootTransform {
    let (translation, rotation_deg, scale) = transform.as_f32();
    AssetRootTransform {
        translation,
        rotation_deg,
        scale,
        controllable: true,
    }
}

fn frame_matrix(frame: &AssetRootTransform) -> Mat4 {
    from_trs(frame.translation, frame.rotation_deg, frame.scale)
}

struct Resolver<'a> {
    library: &'a AssemblyLibrary,
    leaf_count: usize,
    leaves: Vec<AssemblyLeaf>,
    /// `Some(state)` = declared by at least one definition; `None` = a leaf
    /// referenced the group before any declaration was visited (the neutral
    /// default materializes at the end). Two differing declarations conflict.
    declarations: BTreeMap<String, Option<AssemblyAnimationState>>,
    used_groups: BTreeSet<String>,
    /// Definitions on the current descent, used for cycle detection/reporting.
    stack: Vec<String>,
    bounds: Option<Bounds>,
    root_matrix: Mat4,
}

impl Resolver<'_> {
    fn visit(
        &mut self,
        file: &AssemblyFile,
        parent_matrix: Mat4,
        chain: &mut Vec<AssetRootTransform>,
        path: &mut Vec<String>,
    ) -> Result<(), AssemblyError> {
        // Push/pop around the whole descent so cycle reporting is exact and every
        // error path leaves the stack balanced (the engine may reuse the library).
        self.stack.push(file.id.clone());
        let result = self.visit_inner(file, parent_matrix, chain, path);
        self.stack.pop();
        result
    }

    fn visit_inner(
        &mut self,
        file: &AssemblyFile,
        parent_matrix: Mat4,
        chain: &mut Vec<AssetRootTransform>,
        path: &mut Vec<String>,
    ) -> Result<(), AssemblyError> {
        // Merge this definition's group declarations before visiting components:
        // identical declarations from nested definitions merge; differing ones are
        // an author error (the sync would otherwise be ambiguous).
        for (group, state) in &file.animation_groups {
            match self.declarations.get_mut(group) {
                Some(Some(existing)) if existing != state => {
                    return Err(AssemblyError::AnimationGroupConflict {
                        name: group.clone(),
                    });
                }
                Some(slot) => {
                    if slot.is_none() {
                        *slot = Some(*state);
                    }
                }
                None => {
                    self.declarations.insert(group.clone(), Some(*state));
                }
            }
        }

        for component in &file.components {
            path.push(component.name.clone());
            let result = self.visit_component(file, component, parent_matrix, chain, path);
            path.pop();
            result?;
        }
        Ok(())
    }

    fn visit_component(
        &mut self,
        file: &AssemblyFile,
        component: &AssemblyComponent,
        parent_matrix: Mat4,
        chain: &mut Vec<AssetRootTransform>,
        path: &mut Vec<String>,
    ) -> Result<(), AssemblyError> {
        let authored_path = format!("{}/{}", file.id, component.name);
        if let Some(asset_id) = &component.asset {
            let asset =
                self.library
                    .asset(asset_id)
                    .ok_or_else(|| AssemblyError::UnknownLibraryAsset {
                        id: asset_id.clone(),
                        path: authored_path.clone(),
                    })?;
            let component_frame = frame_transform(&component.transform);
            let component_matrix = multiply(parent_matrix, frame_matrix(&component_frame));
            let asset_frame = root_transform(&asset.root);
            let leaf_matrix = multiply(component_matrix, frame_matrix(&asset_frame));

            // Derive bounds from the eight transformed declared corners; the asset
            // format guarantees min<max on every axis.
            let corners = transformed_corners(self.root_matrix, leaf_matrix, &asset.bounds)?;
            let bounds =
                Bounds::from_points(&corners).ok_or_else(|| AssemblyError::InvalidValue {
                    path: authored_path.clone(),
                    field: "components.transform",
                    reason: "component placement produced non-finite bounds".to_owned(),
                })?;
            self.bounds = Some(match self.bounds {
                Some(existing) => Bounds::union(existing, bounds),
                None => bounds,
            });

            self.leaf_count += 1;
            if self.leaf_count > MAX_ASSEMBLY_LEAVES {
                return Err(AssemblyError::TooManyLeaves {
                    id: file.id.clone(),
                    count: self.leaf_count,
                    max: MAX_ASSEMBLY_LEAVES,
                });
            }

            if let Some(group) = &component.animation_group {
                self.used_groups.insert(group.clone());
                self.declarations.entry(group.clone()).or_insert(None);
            }
            chain.push(component_frame);
            chain.push(asset_frame);
            self.leaves.push(AssemblyLeaf {
                key: path.join("/"),
                asset_id: asset_id.clone(),
                uri: asset.source.uri.clone(),
                scene: asset.source.scene,
                transforms: chain.clone(),
                local_bounds: AssetLocalBounds {
                    min: [
                        asset.bounds.min[0] as f32,
                        asset.bounds.min[1] as f32,
                        asset.bounds.min[2] as f32,
                    ],
                    max: [
                        asset.bounds.max[0] as f32,
                        asset.bounds.max[1] as f32,
                        asset.bounds.max[2] as f32,
                    ],
                },
                animation_group: component.animation_group.clone(),
                animation: component.animation,
                default_animation: asset.source.animation.clone(),
            });
            chain.truncate(chain.len() - 2);
        } else if let Some(assembly_id) = &component.assembly {
            if self.stack.iter().any(|active| active == assembly_id) {
                // Include the offending repeat so the JS error names the exact loop.
                let chain_text = format!("{} -> {}", self.stack.join(" -> "), assembly_id);
                return Err(AssemblyError::Cycle { chain: chain_text });
            }
            if self.stack.len() >= MAX_ASSEMBLY_DEPTH {
                return Err(AssemblyError::TooDeep {
                    id: file.id.clone(),
                    max: MAX_ASSEMBLY_DEPTH,
                });
            }
            let nested = self.library.assembly(assembly_id).ok_or_else(|| {
                AssemblyError::UnknownLibraryAssembly {
                    id: assembly_id.clone(),
                    path: authored_path,
                }
            })?;
            let component_frame = frame_transform(&component.transform);
            let component_matrix = multiply(parent_matrix, frame_matrix(&component_frame));
            chain.push(component_frame);
            // Nested definition roots are deliberately not applied; the component
            // transform is the only placement a consumer controls.
            let result = self.visit(nested, component_matrix, chain, path);
            chain.pop();
            result?;
        }
        Ok(())
    }
}

fn transformed_corners(
    root_matrix: Mat4,
    leaf_matrix: Mat4,
    bounds: &crate::asset::AssetBounds,
) -> Result<[[f32; 3]; 8], AssemblyError> {
    let min = [
        bounds.min[0] as f32,
        bounds.min[1] as f32,
        bounds.min[2] as f32,
    ];
    let max = [
        bounds.max[0] as f32,
        bounds.max[1] as f32,
        bounds.max[2] as f32,
    ];
    let matrix = multiply(root_matrix, leaf_matrix);
    let mut corners = [[0.0_f32; 3]; 8];
    let mut corner = 0;
    for x in [min[0], max[0]] {
        for y in [min[1], max[1]] {
            for z in [min[2], max[2]] {
                corners[corner] = transform_point(matrix, [x, y, z]);
                corner += 1;
            }
        }
    }
    for point in &corners {
        if !point.iter().all(|value| value.is_finite()) {
            return Err(AssemblyError::InvalidValue {
                path: "components".to_owned(),
                field: "transform",
                reason: "component placement produced non-finite bounds".to_owned(),
            });
        }
    }
    Ok(corners)
}

/// Animation command accepted by `animation_command_json`. Kept here (not in
/// engine.rs) so the JSON shape and validation share one documented home.
#[derive(Debug, Clone, Deserialize, PartialEq)]
#[serde(tag = "action", rename_all = "snake_case")]
pub enum AnimationCommand {
    /// Partial desired-state update. Target the whole instance by `target`; then
    /// address exactly one `group` or one `component` path. Omitted fields keep
    /// their current value; `time` is a seek request at the moment of the command.
    SetAnimation {
        target: String,
        #[serde(default)]
        group: Option<String>,
        #[serde(default)]
        component: Option<String>,
        #[serde(default)]
        clip: Option<u32>,
        #[serde(default)]
        play: Option<bool>,
        #[serde(default)]
        repeat: Option<bool>,
        #[serde(default)]
        speed: Option<f32>,
        #[serde(default)]
        time: Option<f64>,
    },
}

impl AnimationCommand {
    /// Parse and reject unknown top-level fields. `serde`'s internally tagged enums
    /// cannot use `deny_unknown_fields` directly, so a typo like `"timee"` would
    /// otherwise be silently ignored (the command would look like an intentional
    /// partial update). Keep the allowed set in sync with the `SetAnimation` fields.
    pub fn parse(json: &str) -> Result<Self, serde_json::Error> {
        use serde::de::Error as _;
        let value: serde_json::Value = serde_json::from_str(json)?;
        if let Some(object) = value.as_object() {
            const ALLOWED: [&str; 9] = [
                "action",
                "target",
                "group",
                "component",
                "clip",
                "play",
                "repeat",
                "speed",
                "time",
            ];
            for key in object.keys() {
                if !ALLOWED.contains(&key.as_str()) {
                    return Err(serde_json::Error::custom(format!(
                        "unknown animation command field \"{key}\""
                    )));
                }
            }
        }
        serde_json::from_value(value)
    }
}

/// Parse a `cinematic.asset/v1` document for library registration, mapping the
/// asset error surface into the assembly one (the engine exposes both to JS).
pub fn parse_library_asset_json(json: &str) -> Result<AssetFile, AssemblyError> {
    parse_asset_json(json).map_err(map_asset_error)
}
