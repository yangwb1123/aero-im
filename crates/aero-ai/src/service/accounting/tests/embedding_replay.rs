use super::*;

#[tokio::test]
async fn completed_embedding_refuses_changed_text_without_second_paid_call() {
    let calls = Arc::new(AtomicUsize::new(0));
    let sink = Arc::new(ReplaySink::default());
    let svc = service(
        Arc::new(PaidEmbedder(calls.clone())),
        Arc::new(StubTranscriber),
    )
    .with_usage_sink(sink.clone());
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    svc.embed_text_with_context("before edit", context, "document")
        .await
        .unwrap();
    let error = svc
        .embed_text_with_context("after edit", context, "document")
        .await
        .expect_err("old vector is not a result for new text");
    assert!(error.to_string().contains("embedding input changed"));
    assert_eq!(calls.load(Ordering::Relaxed), 1);
    let outcomes = sink.outcomes.lock().unwrap();
    let saved = outcomes.values().next().unwrap();
    assert_eq!(saved.kind, "embedding_f32_v2");
    assert!(
        !saved.payload.to_string().contains("before edit"),
        "no raw PII in replay binding"
    );
}

struct NamedPaidEmbedder {
    calls: Arc<AtomicUsize>,
    model: &'static str,
    dim: usize,
}

#[async_trait::async_trait]
impl Embedder for NamedPaidEmbedder {
    async fn embed_one(&self, _text: &str) -> Result<Vec<f32>> {
        self.calls.fetch_add(1, Ordering::Relaxed);
        Ok(vec![0.5; self.dim])
    }
    fn dim(&self) -> usize {
        self.dim
    }
    fn model_id(&self) -> &str {
        self.model
    }
    fn is_paid_provider(&self) -> bool {
        true
    }
}

struct OtherNamedProvider(Arc<AtomicUsize>);

#[async_trait::async_trait]
impl Embedder for OtherNamedProvider {
    async fn embed_one(&self, _: &str) -> Result<Vec<f32>> {
        self.0.fetch_add(1, Ordering::Relaxed);
        Ok(vec![0.5; EMBED_DIM])
    }
    fn dim(&self) -> usize {
        EMBED_DIM
    }
    fn model_id(&self) -> &'static str {
        "model-a"
    }
    fn is_paid_provider(&self) -> bool {
        true
    }
}

#[tokio::test]
async fn completed_embedding_refuses_model_dimension_and_provider_changes() {
    for (model, dim, other_provider) in [
        ("model-b", EMBED_DIM, false),
        ("model-a", 16, false),
        ("model-a", EMBED_DIM, true),
    ] {
        let calls = Arc::new(AtomicUsize::new(0));
        let sink = Arc::new(ReplaySink::default());
        let first = service(
            Arc::new(NamedPaidEmbedder {
                calls: calls.clone(),
                model: "model-a",
                dim: EMBED_DIM,
            }),
            Arc::new(StubTranscriber),
        )
        .with_usage_sink(sink.clone());
        let context = UsageContext::for_job(ulid::Ulid::new(), None);
        first
            .embed_text_with_context("input", context, "document")
            .await
            .unwrap();
        let embedder: Arc<dyn Embedder + Send + Sync> = if other_provider {
            Arc::new(OtherNamedProvider(calls.clone()))
        } else {
            Arc::new(NamedPaidEmbedder {
                calls: calls.clone(),
                model,
                dim,
            })
        };
        let changed = service(embedder, Arc::new(StubTranscriber)).with_usage_sink(sink);
        let error = changed
            .embed_text_with_context("input", context, "document")
            .await
            .unwrap_err();
        assert!(error.to_string().contains("embedding input changed"));
        assert_eq!(calls.load(Ordering::Relaxed), 1);
    }
}

#[tokio::test]
async fn completed_embedding_refuses_document_query_role_switch() {
    let calls = Arc::new(AtomicUsize::new(0));
    let svc = service(
        Arc::new(PaidEmbedder(calls.clone())),
        Arc::new(StubTranscriber),
    )
    .with_usage_sink(Arc::new(ReplaySink::default()));
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    svc.embed_text_with_context("input", context, "same_operation")
        .await
        .unwrap();
    let error = svc
        .embed_query_with_context("input", context, "same_operation")
        .await
        .unwrap_err();
    assert!(error.to_string().contains("embedding input changed"));
    assert_eq!(calls.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn exact_query_retry_replays_once_and_whitespace_change_is_not_equivalent() {
    let calls = Arc::new(AtomicUsize::new(0));
    let svc = service(
        Arc::new(PaidEmbedder(calls.clone())),
        Arc::new(StubTranscriber),
    )
    .with_usage_sink(Arc::new(ReplaySink::default()));
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    let first = svc
        .embed_query_with_context("input", context, "query")
        .await
        .unwrap();
    assert_eq!(
        first,
        svc.embed_query_with_context("input", context, "query")
            .await
            .unwrap()
    );
    assert!(svc
        .embed_query_with_context("input ", context, "query")
        .await
        .is_err());
    assert_eq!(calls.load(Ordering::Relaxed), 1);
}

#[tokio::test]
async fn old_unbound_embedding_outcome_is_not_upgraded_by_repaying() {
    let calls = Arc::new(AtomicUsize::new(0));
    let sink = Arc::new(ReplaySink::default());
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    sink.outcomes.lock().unwrap().insert(
        context.operation_id("document"),
        UsageOutcome {
            kind: "embedding_f32_v1".into(),
            payload: serde_json::json!({"values": vec![0.5; EMBED_DIM]}),
        },
    );
    let svc = service(
        Arc::new(PaidEmbedder(calls.clone())),
        Arc::new(StubTranscriber),
    )
    .with_usage_sink(sink);
    let error = svc
        .embed_text_with_context("input", context, "document")
        .await
        .unwrap_err();
    assert!(error.to_string().contains("replay schema mismatch"));
    assert_eq!(calls.load(Ordering::Relaxed), 0);
}

#[tokio::test]
async fn malformed_completed_vector_is_not_returned_or_replaced_by_paid_call() {
    let calls = Arc::new(AtomicUsize::new(0));
    let sink = Arc::new(ReplaySink::default());
    let svc = service(
        Arc::new(PaidEmbedder(calls.clone())),
        Arc::new(StubTranscriber),
    )
    .with_usage_sink(sink.clone());
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    svc.embed_text_with_context("input", context, "document")
        .await
        .unwrap();
    sink.outcomes
        .lock()
        .unwrap()
        .get_mut(&context.operation_id("document"))
        .unwrap()
        .payload["values"] = serde_json::json!([0.5]);
    let error = svc
        .embed_text_with_context("input", context, "document")
        .await
        .unwrap_err();
    assert!(error.to_string().contains("invalid dimension"));
    assert_eq!(calls.load(Ordering::Relaxed), 1);
}

struct ActiveSink;
#[async_trait::async_trait]
impl UsageSink for ActiveSink {
    async fn reserve(
        &self,
        _event: UsageEvent,
    ) -> std::result::Result<UsageReserveOutcome, String> {
        Ok(UsageReserveOutcome::InFlight)
    }
    async fn finalize(
        &self,
        _: UsageReservation,
        _: u64,
        _: Option<UsageOutcome>,
    ) -> std::result::Result<UsagePersistOutcome, String> {
        unreachable!()
    }
    async fn cancel(&self, _: UsageReservation) -> std::result::Result<bool, String> {
        unreachable!()
    }
}

#[tokio::test]
async fn active_or_ambiguous_embedding_reservation_never_reinvokes_provider() {
    let calls = Arc::new(AtomicUsize::new(0));
    let svc = service(
        Arc::new(PaidEmbedder(calls.clone())),
        Arc::new(StubTranscriber),
    )
    .with_usage_sink(Arc::new(ActiveSink));
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    for text in ["original", "changed"] {
        let error = svc
            .embed_text_with_context(text, context, "document")
            .await
            .unwrap_err();
        assert!(error.to_string().contains("reservation is already active"));
    }
    assert_eq!(calls.load(Ordering::Relaxed), 0);
}

struct InvalidPaidEmbedder;
#[async_trait::async_trait]
impl Embedder for InvalidPaidEmbedder {
    async fn embed_one(&self, _: &str) -> Result<Vec<f32>> {
        Ok(vec![f32::NAN; EMBED_DIM])
    }
    fn dim(&self) -> usize {
        EMBED_DIM
    }
    fn model_id(&self) -> &'static str {
        "invalid-provider-result"
    }
    fn is_paid_provider(&self) -> bool {
        true
    }
}

#[tokio::test]
async fn successful_but_invalid_paid_vector_retains_conservative_reservation() {
    let sink = Arc::new(CaptureSink::default());
    let svc = service(Arc::new(InvalidPaidEmbedder), Arc::new(StubTranscriber))
        .with_usage_sink(sink.clone());
    assert!(svc.embed_text("input").await.is_err());
    assert_eq!(sink.events.lock().unwrap().len(), 1);
    assert_eq!(sink.finalized.load(Ordering::Relaxed), 0);
    assert_eq!(
        sink.cancelled.load(Ordering::Relaxed),
        0,
        "paid success is not known to be free"
    );
}
