// Insertion-ordered model catalog.
//
// Vec + id->index map: snapshots must be deterministic (load order is the scene
// order), and lookups are O(1). Duplicate model ids are rejected here rather than
// silently replacing the previous model, because entities and part paths are keyed
// by model id.
use std::collections::HashMap;

use crate::error::ModelError;
use crate::generate::generate_model;
use crate::mesh::GeneratedModel;
use crate::schema::{Cutscene, parse_model_json};

#[derive(Debug, Clone, Default)]
pub struct ModelCatalog {
    models: Vec<GeneratedModel>,
    index: HashMap<String, usize>,
}

impl ModelCatalog {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn len(&self) -> usize {
        self.models.len()
    }

    pub fn is_empty(&self) -> bool {
        self.models.is_empty()
    }

    pub fn models(&self) -> &[GeneratedModel] {
        &self.models
    }

    pub fn get(&self, id: &str) -> Option<&GeneratedModel> {
        self.index.get(id).and_then(|index| self.models.get(*index))
    }

    pub fn contains(&self, id: &str) -> bool {
        self.index.contains_key(id)
    }

    /// Append a generated model. Duplicate ids keep the existing model untouched.
    /// Cutscene ids share one flat registry across loaded models, so a duplicate
    /// cutscene id is rejected before any catalog mutation; unloading the source
    /// model later removes the definition with it.
    pub fn add(&mut self, model: GeneratedModel) -> Result<&GeneratedModel, ModelError> {
        if self.index.contains_key(&model.id) {
            return Err(ModelError::DuplicateModelId {
                id: model.id.clone(),
            });
        }
        if let Some(cutscene) = &model.cutscene
            && let Some(source) = self
                .models
                .iter()
                .find(|existing| {
                    existing
                        .cutscene
                        .as_ref()
                        .is_some_and(|existing| existing.id == cutscene.id)
                })
                .map(|existing| existing.id.clone())
        {
            return Err(ModelError::DuplicateCutsceneId {
                id: cutscene.id.clone(),
                registered_by: source,
            });
        }
        let index = self.models.len();
        self.index.insert(model.id.clone(), index);
        self.models.push(model);
        // The index is valid and the Vec cannot reallocate during this borrow.
        Ok(&self.models[index])
    }

    /// Find a registered cutscene by cutscene id, returning its source model and
    /// definition. Scan is deliberate: the catalog is small (dashboard scene),
    /// and owning definitions inside models makes unload cleanup automatic.
    pub fn cutscene(&self, cutscene_id: &str) -> Option<(&GeneratedModel, &Cutscene)> {
        self.models.iter().find_map(|model| {
            model
                .cutscene
                .as_ref()
                .filter(|cutscene| cutscene.id == cutscene_id)
                .map(|cutscene| (model, cutscene))
        })
    }

    /// Source model id for a registered cutscene id.
    pub fn cutscene_source(&self, cutscene_id: &str) -> Option<&str> {
        self.cutscene(cutscene_id)
            .map(|(model, _)| model.id.as_str())
    }

    /// Remove a model by id, returning the removed model when present.
    ///
    /// `Vec::remove` (not `swap_remove`) keeps the remaining catalog in insertion
    /// order, which is the scene/snapshot order. Every model after the removed slot
    /// shifts down one position, so the id -> index map MUST be rewritten for that
    /// tail; otherwise a later `get`/`contains`/`remove` would resolve to a stale
    /// slot (e.g. removing the first of three models). Removing an unknown id is a
    /// no-op that returns None, leaving catalog state untouched.
    pub fn remove(&mut self, id: &str) -> Option<GeneratedModel> {
        let index = self.index.remove(id)?;
        let model = self.models.remove(index);
        // Only entries at or after the removed index moved; entries before it keep
        // their original index. Rebuild from the Vec itself to stay robust if the
        // map ever gains another bookkeeping field.
        for (offset, remaining) in self.models[index..].iter().enumerate() {
            self.index.insert(remaining.id.clone(), index + offset);
        }
        Some(model)
    }

    /// Parse + generate + insert in one step. This is exactly the path
    /// cinematic-wasm's load_model_json uses, so tests exercise the same contract.
    pub fn load_json(&mut self, json: &str) -> Result<&GeneratedModel, ModelError> {
        let file = parse_model_json(json)?;
        let model = generate_model(&file)?;
        self.add(model)
    }
}
