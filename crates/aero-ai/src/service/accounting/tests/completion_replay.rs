use super::super::completion::{
    CompletionInput, MAX_COMPLETION_INPUT_BYTES, MAX_COMPLETION_MESSAGES,
};
use super::completion_fixture::*;
use super::*;

fn input(request: &CompletionRequest) -> CompletionInput {
    CompletionInput::new(
        request.model.unwrap_or("default-model"),
        &request.system,
        &request.messages,
        request.max_tokens,
    )
    .unwrap()
}

#[test]
fn completion_fingerprint_has_versioned_unambiguous_known_encoding() {
    let base = CompletionRequest::default();
    let binding = input(&base);
    // Independent big-endian length-prefixed SHA-256 reference, not JSON text.
    assert_eq!(
        serde_json::to_value(&binding).unwrap(),
        serde_json::json!({
            "version": 1,
            "sha256": "b715cdf629cf793d2c97ec34eee02fbc87e8672aee766fd9d8b7c9bd23957ea7"
        })
    );
    for (_, changed) in changed_inputs() {
        assert_ne!(input(&changed), binding);
    }
    let mut explicit_default = base.clone();
    explicit_default.model = Some("default-model");
    assert_eq!(input(&explicit_default), binding);
    let mut left = base.clone();
    left.system = "a\0b".into();
    left.messages[0].role = "c".into();
    let mut right = left.clone();
    right.system = "a".into();
    right.messages[0].role = "b\0c".into();
    assert_ne!(
        input(&left),
        input(&right),
        "field boundaries are significant"
    );
    left.messages[0].content = "é".into();
    right = left.clone();
    right.messages[0].content = "e\u{301}".into();
    assert_ne!(input(&left), input(&right), "never normalize Unicode");
}

#[test]
fn completion_fingerprint_enforces_exact_encoding_and_message_limits() {
    let mut request = CompletionRequest {
        messages: vec![ChatMsg::user("")],
        ..CompletionRequest::default()
    };
    // Domain + u32 token limit + u64 count + four u64 string lengths.
    let overhead = b"aero.ai.completion.input.v1\0".len()
        + 4
        + 8
        + 4 * 8
        + "default-model".len()
        + request.system.len()
        + "user".len();
    request.messages[0].content = "x".repeat(MAX_COMPLETION_INPUT_BYTES - overhead);
    assert!(CompletionInput::new("default-model", &request.system, &request.messages, 200).is_ok());
    request.messages[0].content.push('x');
    assert!(
        CompletionInput::new("default-model", &request.system, &request.messages, 200).is_err()
    );
    request.messages = vec![ChatMsg::user(""); MAX_COMPLETION_MESSAGES];
    assert!(CompletionInput::new("default-model", &request.system, &request.messages, 200).is_ok());
    request.messages.push(ChatMsg::user(""));
    assert!(
        CompletionInput::new("default-model", &request.system, &request.messages, 200).is_err()
    );
    assert!(CompletionInput::new("default-model", "", &[], 200).is_err());
}

#[tokio::test]
async fn invalid_completion_input_is_rejected_before_reservation_or_network() {
    let provider = CompletionProvider::start(ResponseMode::Success, false).await;
    let client = provider.client("default-model");
    let sink = Arc::new(CaptureSink::default());
    let service = service_with_anthropic(client.clone()).with_usage_sink(sink.clone());
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    let mut request = CompletionRequest::default();
    request.messages.clear();
    assert!(matches!(
        request.call(&service, &client, context).await,
        Err(AiError::Invalid(_))
    ));
    request.messages = vec![ChatMsg::user(""); MAX_COMPLETION_MESSAGES + 1];
    assert!(matches!(
        request.call(&service, &client, context).await,
        Err(AiError::Invalid(_))
    ));
    request.messages = vec![ChatMsg::user("x".repeat(MAX_COMPLETION_INPUT_BYTES))];
    assert!(matches!(
        request.call(&service, &client, context).await,
        Err(AiError::Invalid(_))
    ));
    request.messages = vec![ChatMsg::user("small")];
    request.system = "x".repeat(MAX_COMPLETION_INPUT_BYTES);
    assert!(matches!(
        request.call(&service, &client, context).await,
        Err(AiError::Invalid(_))
    ));
    request.system.clear();
    let oversized_model = "x".repeat(MAX_COMPLETION_INPUT_BYTES);
    let client = provider.client(&oversized_model);
    assert!(matches!(
        request.call(&service, &client, context).await,
        Err(AiError::Invalid(_))
    ));
    assert!(sink.events.lock().unwrap().is_empty());
    assert_eq!(provider.count(), 0);
}

#[tokio::test]
async fn completion_reserve_failure_and_missing_sink_never_contact_provider() {
    let provider = CompletionProvider::start(ResponseMode::Success, false).await;
    let client = provider.client("default-model");
    let service = service_with_anthropic(client.clone());
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    let request = CompletionRequest::default();
    assert!(request
        .call(&service, &client, context)
        .await
        .unwrap_err()
        .to_string()
        .contains("sink is not configured"));
    let service = service.with_usage_sink(Arc::new(RejectSink));
    assert!(request
        .call(&service, &client, context)
        .await
        .unwrap_err()
        .to_string()
        .contains("ledger unavailable"));
    assert_eq!(provider.count(), 0);
}

pub(super) fn invalid_bindings() -> Vec<(&'static str, serde_json::Value)> {
    let valid = serde_json::to_value(input(&CompletionRequest::default())).unwrap();
    let mut unknown_version = valid.clone();
    unknown_version["version"] = serde_json::json!(2);
    let mut bad_digest = valid.clone();
    bad_digest["sha256"] = serde_json::json!("not-a-digest");
    let mut changed_digest = valid.clone();
    changed_digest["sha256"] = serde_json::json!("0".repeat(64));
    let mut unknown_field = valid.clone();
    unknown_field["unexpected"] = serde_json::json!(true);
    vec![
        ("null", serde_json::Value::Null),
        ("empty", serde_json::json!({})),
        ("missing_digest", serde_json::json!({"version":1})),
        (
            "missing_version",
            serde_json::json!({"sha256":valid["sha256"]}),
        ),
        (
            "bad_digest_type",
            serde_json::json!({"version":1,"sha256":[]}),
        ),
        ("unknown_version", unknown_version),
        ("bad_digest", bad_digest),
        ("changed_digest", changed_digest),
        ("unknown_field", unknown_field),
    ]
}

#[tokio::test]
async fn completion_bound_outcome_is_minimal_and_all_malformed_bindings_fail_closed() {
    let provider = CompletionProvider::start(ResponseMode::Success, false).await;
    let client = provider.client("default-model");
    let sink = Arc::new(ReplaySink::default());
    let service = service_with_anthropic(client.clone()).with_usage_sink(sink.clone());
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    let request = CompletionRequest::default();
    request.call(&service, &client, context).await.unwrap();
    let id = context.operation_id(OPERATION);
    let original = sink.outcomes.lock().unwrap().get(&id).unwrap().clone();
    assert_eq!(original.payload["input"].as_object().unwrap().len(), 2);
    for sensitive in [
        "synthetic system",
        "synthetic question",
        "prior",
        "default-model",
        "synthetic-local-key",
    ] {
        assert!(
            !original.payload.to_string().contains(sensitive),
            "binding stores no input or credentials"
        );
    }
    let mut cases = invalid_bindings();
    cases.push(("missing_binding", serde_json::Value::Null));
    for (factor, binding) in cases {
        let mut outcome = original.clone();
        if factor == "missing_binding" {
            outcome.payload.as_object_mut().unwrap().remove("input");
        } else {
            outcome.payload["input"] = binding;
        }
        sink.outcomes.lock().unwrap().insert(id, outcome);
        assert!(
            request.call(&service, &client, context).await.is_err(),
            "must reject {factor}"
        );
        assert_eq!(provider.count(), 1);
    }
}
