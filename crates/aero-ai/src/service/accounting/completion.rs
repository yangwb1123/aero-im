//! Non-streaming paid replay is bound to exact provider input, not a new usage ID.
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use super::{
    AiService, AnthropicClient, ChatMsg, ProviderReservation, Usage, UsageContext,
    COMPLETION_OUTCOME,
};
use crate::error::{AiError, Result};

// Internal safety ceilings, not normalization/truncation: reject before reserve.
// Hash the length-prefixed encoding incrementally; never copy the entire prompt.
pub(super) const MAX_COMPLETION_MESSAGES: usize = 1_024;
pub(super) const MAX_COMPLETION_INPUT_BYTES: usize = 16 * 1_024 * 1_024;
const INPUT_DOMAIN: &[u8] = b"aero.ai.completion.input.v1\0";

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct CompletionInput {
    version: u8,
    sha256: String,
}

impl CompletionInput {
    pub(super) fn new(
        effective_model: &str,
        system: &str,
        messages: &[ChatMsg],
        max_tokens: u32,
    ) -> Result<Self> {
        if messages.is_empty() || messages.len() > MAX_COMPLETION_MESSAGES {
            return Err(AiError::Invalid(
                "completion message count is out of bounds".into(),
            ));
        }
        // Version/domain, u32 token limit, u64 message count, and every string's
        // u64 byte length are included in the bounded, unambiguous encoding.
        let fields = || {
            std::iter::once(effective_model)
                .chain(std::iter::once(system))
                .chain(
                    messages
                        .iter()
                        .flat_map(|message| [message.role.as_str(), message.content.as_str()]),
                )
        };
        let mut encoded_bytes = INPUT_DOMAIN.len() + 4 + 8;
        for field in fields() {
            encoded_bytes = encoded_bytes
                .checked_add(8)
                .and_then(|size| size.checked_add(field.len()))
                .filter(|size| *size <= MAX_COMPLETION_INPUT_BYTES)
                .ok_or_else(|| {
                    AiError::Invalid("completion input encoding exceeds byte limit".into())
                })?;
            u64::try_from(field.len())
                .map_err(|_| AiError::Invalid("completion field length exceeds encoding".into()))?;
        }
        let count = u64::try_from(messages.len())
            .map_err(|_| AiError::Invalid("completion message count exceeds encoding".into()))?;
        let mut hash = Sha256::new();
        hash.update(INPUT_DOMAIN);
        hash.update(max_tokens.to_be_bytes());
        hash.update(count.to_be_bytes());
        for field in fields() {
            // Preflight above checked every length before hashing any input.
            let length = u64::try_from(field.len())
                .map_err(|_| AiError::Invalid("completion field length exceeds encoding".into()))?;
            hash.update(length.to_be_bytes());
            hash.update(field.as_bytes());
        }
        Ok(Self {
            version: 1,
            sha256: format!("{:x}", hash.finalize()),
        })
    }
}

#[derive(Debug, Serialize, Deserialize)]
struct CompletionOutcome {
    // Required: legacy unbound results cannot be upgraded by another paid call.
    input: CompletionInput,
    text: String,
    usage: Usage,
}

impl AiService {
    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn complete_accounted(
        &self,
        client: &AnthropicClient,
        context: UsageContext,
        operation: &str,
        kind: &str,
        fallback_micros: u64,
        system: &str,
        messages: &[ChatMsg],
        max_tokens: u32,
    ) -> Result<(String, Usage)> {
        self.complete_model_accounted(
            client,
            context,
            operation,
            kind,
            fallback_micros,
            None,
            system,
            messages,
            max_tokens,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    pub(crate) async fn complete_model_accounted(
        &self,
        client: &AnthropicClient,
        context: UsageContext,
        operation: &str,
        kind: &str,
        fallback_micros: u64,
        model: Option<&str>,
        system: &str,
        messages: &[ChatMsg],
        max_tokens: u32,
    ) -> Result<(String, Usage)> {
        let effective_model = model.unwrap_or_else(|| client.model());
        let input = CompletionInput::new(effective_model, system, messages, max_tokens)?;
        let reservation = match self
            .reserve_provider_micros(
                context,
                operation,
                kind,
                fallback_micros,
                COMPLETION_OUTCOME,
            )
            .await?
        {
            ProviderReservation::Acquired(reservation) => reservation,
            ProviderReservation::Replayed(outcome) => {
                let saved: CompletionOutcome =
                    Self::decode_provider_outcome(outcome, COMPLETION_OUTCOME)?;
                if saved.input != input {
                    return Err(AiError::Storage(
                        "AI usage accounting: completion input changed or binding invalid; refusing paid replay".into(),
                    ));
                }
                return Ok((saved.text, saved.usage));
            }
        };
        let (text, tokens) = match client
            .complete_with_usage_model(Some(effective_model), system, messages, max_tokens)
            .await
        {
            Ok(response) => response,
            Err(error) => return Err(self.settle_provider_error(reservation, error).await),
        };
        let micros = Self::anthropic_micros(tokens, fallback_micros);
        let outcome = Self::encode_provider_outcome(
            COMPLETION_OUTCOME,
            &CompletionOutcome {
                input,
                text: text.clone(),
                usage: tokens,
            },
        )?;
        self.finalize_provider_micros(reservation, context, kind, micros, outcome)
            .await?;
        Ok((text, tokens))
    }
}
