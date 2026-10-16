//! Internal retrieval contracts. Dimension equality never establishes a space.
use crate::{Error, Result};

/// Fixed pgvector schema dimension; changing this requires a data migration.
pub const EMBED_DIM: usize = 1024;
pub const MAX_EMBEDDING_SPACE_BYTES: usize = 1024;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EmbeddingSpace(String);

impl EmbeddingSpace {
    pub fn new(value: impl Into<String>) -> Result<Self> {
        let value = value.into();
        if value.trim().is_empty()
            || value.len() > MAX_EMBEDDING_SPACE_BYTES
            || value.chars().any(char::is_control)
        {
            return Err(Error::Invalid("invalid embedding space identity".into()));
        }
        Ok(Self(value))
    }
    #[must_use]
    pub fn as_str(&self) -> &str {
        &self.0
    }
}

/// A query vector cannot reach storage without its declared model space.
#[derive(Debug, Clone, PartialEq)]
pub struct QueryEmbedding {
    space: EmbeddingSpace,
    values: Vec<f32>,
}
impl QueryEmbedding {
    pub fn new(space: EmbeddingSpace, values: Vec<f32>) -> Result<Self> {
        if values.len() != EMBED_DIM || !values.iter().all(|v| v.is_finite()) {
            return Err(Error::Invalid(
                "invalid query embedding dimension or values".into(),
            ));
        }
        Ok(Self { space, values })
    }
    #[must_use]
    pub fn space(&self) -> &EmbeddingSpace {
        &self.space
    }
    #[must_use]
    pub fn values(&self) -> &[f32] {
        &self.values
    }
    #[must_use]
    pub fn into_parts(self) -> (EmbeddingSpace, Vec<f32>) {
        (self.space, self.values)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn query_requires_bounded_identity_and_finite_schema_dimension() {
        for bad in [
            String::new(),
            " ".to_owned(),
            "x\ny".to_owned(),
            "x".repeat(MAX_EMBEDDING_SPACE_BYTES + 1),
        ] {
            assert!(EmbeddingSpace::new(bad).is_err());
        }
        let space = EmbeddingSpace::new("provider:model:pipeline-v1:1024").unwrap();
        assert!(QueryEmbedding::new(space.clone(), vec![0.5; EMBED_DIM - 1]).is_err());
        assert!(QueryEmbedding::new(space.clone(), vec![f32::NAN; EMBED_DIM]).is_err());
        assert!(QueryEmbedding::new(space, vec![0.5; EMBED_DIM]).is_ok());
    }
}
