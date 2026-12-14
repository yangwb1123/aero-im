use super::*;
use fred::prelude::KeysInterface;

async fn client() -> RedisClient {
    let url = std::env::var("REDIS_URL").expect("owned isolated REDIS_URL");
    let client = RedisClient::new(
        fred::types::RedisConfig::from_url(&url).unwrap(),
        None,
        None,
        None,
    );
    client.connect();
    client.wait_for_connect().await.unwrap();
    client
}

fn new_watch(stream: Ulid, actor: ParticipantId) -> PublicWatch {
    PublicWatch {
        stream,
        actor,
        watch_id: Uuid::new_v4(),
    }
}

async fn current_count(store: &PublicViewerStore, stream: Ulid, actor: ParticipantId) -> i64 {
    let shard = actor.to_uuid().as_bytes()[15] % SHARDS;
    store
        .eval(COUNT_SHARD, &[accounts_key(stream, shard)], &[])
        .await
        .unwrap()
}

#[tokio::test]
#[ignore = "requires owned isolated Redis"]
async fn public_viewers_deduplicate_two_gateways_and_release_only_the_exact_nonce() {
    let first = PublicViewerStore::new(client().await);
    let other = PublicViewerStore::new(client().await);
    let stream = Ulid::new();
    let actor = ParticipantId::new();
    let sibling = ParticipantId::new();
    let first_watch = new_watch(stream, actor);
    let second_watch = new_watch(stream, actor);
    let another_actor = new_watch(stream, sibling);
    let (one, two) = tokio::join!(first.join(first_watch), other.join(second_watch));
    one.unwrap();
    two.unwrap();
    assert_eq!(current_count(&first, stream, actor).await, 1);
    other.join(another_actor).await.unwrap();
    assert_eq!(other.sampled_count(stream).await.unwrap(), Some(2));
    first.leave(first_watch).await.unwrap();
    assert!(!first.renew(first_watch).await.unwrap());
    assert!(other.renew(second_watch).await.unwrap());
    first.leave(first_watch).await.unwrap();
    let shard_also_has_sibling =
        actor.to_uuid().as_bytes()[15] % SHARDS == sibling.to_uuid().as_bytes()[15] % SHARDS;
    let remaining_in_shard = 1 + i64::from(shard_also_has_sibling);
    assert_eq!(
        current_count(&first, stream, actor).await,
        remaining_in_shard
    );
    other.leave(second_watch).await.unwrap();
    assert!(!other.renew(second_watch).await.unwrap());
    assert_eq!(
        current_count(&first, stream, actor).await,
        i64::from(shard_also_has_sibling)
    );
    other.leave(another_actor).await.unwrap();
    assert_eq!(current_count(&first, stream, sibling).await, 0);
}

#[tokio::test]
#[ignore = "requires owned isolated Redis"]
async fn public_viewer_expiry_and_unavailable_samples_do_not_invent_an_account() {
    let client = client().await;
    let store = PublicViewerStore {
        client: client.clone(),
        lease: Duration::from_millis(180),
    };
    let stream = Ulid::new();
    let actor = ParticipantId::new();
    let watch = new_watch(stream, actor);
    store.join(watch).await.unwrap();
    assert_eq!(current_count(&store, stream, actor).await, 1);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(!store.renew(watch).await.unwrap());
    assert_eq!(current_count(&store, stream, actor).await, 0);

    let failed_stream = Ulid::new();
    let key = accounts_key(failed_stream, 0);
    let _: () = client
        .set(&key, "incompatible key", None, None, false)
        .await
        .unwrap();
    assert!(store.sampled_count(failed_stream).await.is_err());
    let _: () = client.del(&key).await.unwrap();
    assert_eq!(store.sampled_count(failed_stream).await.unwrap(), None);
}
