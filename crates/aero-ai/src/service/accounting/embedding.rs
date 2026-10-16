//! Replayable embeddings bind exact input bytes, provider/model space and role.
//! Never derive a NEW reservation key from changed input: a completed/ambiguous
//! paid operation must not be silently invoked again under its original intent.

use aero_common::{EmbeddingSpace, QueryEmbedding, EMBED_DIM};
use serde::{Deserialize, Serialize};

use super::{AiService, CostModel, ProviderReservation, UsageContext};
use crate::embed::Embedder;
use crate::error::{AiError, Result};

const EMBEDDING_OUTCOME: &str = "embedding_f32_v2";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
enum InputRole {
    Document,
    Query,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
struct EmbeddingInput {
    text_sha256: String,
    space: String,
    dim: usize,
    role: InputRole,
}

impl EmbeddingInput {
    fn new(text: &str, embedder: &dyn Embedder, role: InputRole) -> Self {
        Self {
            text_sha256: aero_storage::message::index::text_fingerprint(text),
            space: embedder.space_id(),
            dim: embedder.dim(),
            role,
        }
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct EmbeddingOutcome {
    input: EmbeddingInput,
    values: Vec<f32>,
}

fn validate_values(values: &[f32], dim: usize) -> Result<()> {
    if dim == 0 || values.len() != dim || !values.iter().all(|value| value.is_finite()) {
        return Err(AiError::Storage(
            "AI usage accounting: embedding result has invalid dimension or values".into(),
        ));
    }
    Ok(())
}

impl AiService {
    /// Declared storage-compatible space, not a credential/provider handle.
    pub fn embedding_space(&self) -> Result<EmbeddingSpace> {
        if self.embedder.dim() != EMBED_DIM {
            return Err(AiError::Invalid(
                "embedding dimension does not match storage schema".into(),
            ));
        }
        EmbeddingSpace::new(self.embedder.space_id())
            .map_err(|error| AiError::Invalid(error.to_string()))
    }

    pub async fn embed_text_with_context(
        &self,
        text: &str,
        context: UsageContext,
        operation: &str,
    ) -> Result<Vec<f32>> {
        self.embed_accounted(text, context, operation, InputRole::Document)
            .await
    }

    pub async fn embed_query_with_context(
        &self,
        text: &str,
        context: UsageContext,
        operation: &str,
    ) -> Result<QueryEmbedding> {
        let space = self.embedding_space()?;
        let values = self
            .embed_accounted(text, context, operation, InputRole::Query)
            .await?;
        QueryEmbedding::new(space, values).map_err(|error| AiError::Invalid(error.to_string()))
    }

    async fn embed_accounted(
        &self,
        text: &str,
        context: UsageContext,
        operation: &str,
        role: InputRole,
    ) -> Result<Vec<f32>> {
        let input = EmbeddingInput::new(text, self.embedder.as_ref(), role);
        let kind = match role {
            InputRole::Document => "embed",
            InputRole::Query => "embed_query",
        };
        let micros = CostModel::default().embed_micros;
        let reservation = if self.embedder.is_paid_provider() {
            match self
                .reserve_provider_micros(context, operation, kind, micros, EMBEDDING_OUTCOME)
                .await?
            {
                ProviderReservation::Acquired(reservation) => Some(reservation),
                ProviderReservation::Replayed(outcome) => {
                    let saved: EmbeddingOutcome =
                        Self::decode_provider_outcome(outcome, EMBEDDING_OUTCOME)?;
                    if saved.input != input {
                        return Err(AiError::Storage(
                            "AI usage accounting: embedding input changed; refusing paid replay"
                                .into(),
                        ));
                    }
                    validate_values(&saved.values, input.dim)?;
                    return Ok(saved.values);
                }
            }
        } else {
            None
        };
        let result = match role {
            InputRole::Document => self.embedder.embed_one(text).await,
            InputRole::Query => self.embedder.embed_query(text).await,
        };
        let embedding = match result {
            Ok(values) => values,
            Err(error) => {
                return Err(match reservation {
                    Some(reservation) => self.settle_provider_error(reservation, error).await,
                    None => error,
                })
            }
        };
        // A successful but malformed provider response may still be charged.
        // Validation/serialization failure retains the reservation conservatively.
        validate_values(&embedding, input.dim)?;
        if let Some(reservation) = reservation {
            let outcome = Self::encode_provider_outcome(
                EMBEDDING_OUTCOME,
                &EmbeddingOutcome {
                    input,
                    values: embedding.clone(),
                },
            )?;
            self.finalize_provider_micros(reservation, context, kind, micros, outcome)
                .await?;
        }
        Ok(embedding)
    }
}
