//! Actual REST query choke point -> adapter -> service -> asymmetric provider.
//! No PG connection, remote provider, or browser transport is mocked as passed.

use std::sync::atomic::{AtomicUsize, Ordering};

use aero_ai::embed::{Embedder, EMBED_DIM};
use aero_ai::transcribe::StubTranscriber;
use aero_ai::usage::UsageContext;
use aero_storage::{AiJobRepo, MessageRepo, RoomRepo};

use super::*;

#[derive(Default)]
struct RoleCalls {
    documents: AtomicUsize,
    queries: AtomicUsize,
}

struct AsymmetricEmbedder(Arc<RoleCalls>);

#[async_trait]
impl Embedder for AsymmetricEmbedder {
    async fn embed_one(&self, _: &str) -> aero_ai::error::Result<Vec<f32>> {
        self.0.documents.fetch_add(1, Ordering::Relaxed);
        Ok(vec![0.25; EMBED_DIM])
    }

    async fn embed_query(&self, _: &str) -> aero_ai::error::Result<Vec<f32>> {
        self.0.queries.fetch_add(1, Ordering::Relaxed);
        Ok(vec![0.75; EMBED_DIM])
    }

    fn dim(&self) -> usize {
        EMBED_DIM
    }

    fn model_id(&self) -> &'static str {
        "asymmetric-test-v1"
    }
}

fn adapter() -> (AiServiceAdapter, Arc<RoleCalls>) {
    let calls = Arc::new(RoleCalls::default());
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_lazy("postgres://unused:unused@127.0.0.1:9/unused")
        .expect("valid lazy URL; embedding must not connect");
    let service = AiService::new(
        None,
        Arc::new(AsymmetricEmbedder(calls.clone())),
        Arc::new(StubTranscriber),
        AiJobRepo::new(pool.clone()),
        MessageRepo::new(pool.clone()),
        RoomRepo::new(pool),
        None,
    );
    (AiServiceAdapter::new(Arc::new(service)), calls)
}

#[tokio::test]
async fn rest_vector_and_hybrid_choke_point_uses_query_not_document() {
    let (adapter, calls) = adapter();
    let context = UsageContext::for_job(ulid::Ulid::new(), None);
    for (index, operation) in ["voyage_room_search_vector", "voyage_room_search_hybrid"]
        .into_iter()
        .enumerate()
    {
        let values =
            crate::routes::search::embed_search_query(&adapter, "search probe", context, operation)
                .await
                .unwrap();
        assert_eq!(
            calls.queries.load(Ordering::Relaxed),
            index + 1,
            "search must embed a query, not a document"
        );
        assert_eq!(values.values(), vec![0.75; EMBED_DIM]);
        assert_eq!(
            values.space().as_str(),
            AsymmetricEmbedder(calls.clone()).space_id()
        );
        assert_eq!(calls.documents.load(Ordering::Relaxed), 0);
    }
}

#[tokio::test]
async fn document_api_keeps_document_role() {
    let (adapter, calls) = adapter();
    let values = adapter
        .embed_text_with_usage_context(
            "document probe",
            UsageContext::for_job(ulid::Ulid::new(), None),
            "document",
        )
        .await
        .unwrap();
    assert_eq!(values, vec![0.25; EMBED_DIM]);
    assert_eq!(calls.documents.load(Ordering::Relaxed), 1);
    assert_eq!(calls.queries.load(Ordering::Relaxed), 0);
}
