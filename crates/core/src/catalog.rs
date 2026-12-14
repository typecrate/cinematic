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
use crate::schema::parse_model_json;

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
    pub fn add(&mut self, model: GeneratedModel) -> Result<&GeneratedModel, ModelError> {
        if self.index.contains_key(&model.id) {
            return Err(ModelError::DuplicateModelId {
                id: model.id.clone(),
            });
        }
        let index = self.models.len();
        self.index.insert(model.id.clone(), index);
        self.models.push(model);
        // The index is valid and the Vec cannot reallocate during this borrow.
        Ok(&self.models[index])
    }

    /// Parse + generate + insert in one step. This is exactly the path
    /// cinematic-wasm's load_model_json uses, so tests exercise the same contract.
    pub fn load_json(&mut self, json: &str) -> Result<&GeneratedModel, ModelError> {
        let file = parse_model_json(json)?;
        let model = generate_model(&file)?;
        self.add(model)
    }
}
