//! Existing embedding-erasure/legal-hold drills; preserve the real index writer.
use super::*;

/// GDPR right-to-erasure must null the pgvector `embedding` alongside
/// `blocks/searchable_text` — a retained semantic vector is re-identifiable.
/// Guards the participant.rs erasure UPDATE against dropping `embedding = NULL`.
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn erasure_nulls_message_embedding() {
    let p = pool();
    let messages = MessageRepo::new(p.clone());
    let participants = ParticipantRepo::new(p.clone());
    let sender = participant(&p).await;
    let r = room(&p, sender).await;
    let msg = messages
        .insert(NewMessage {
            room_id: r,
            sender_id: sender,
            blocks: vec![Block::text("a private secret to be erased")],
            reply_to: None,
            metadata: serde_json::json!({}),
            expires_at: None,
        })
        .await
        .expect("insert message");
    let snapshot = messages.get_index_snapshot(msg.id).await.unwrap().unwrap();
    let ns = aero_common::EmbeddingSpace::new("erasure:test").unwrap();
    let jobs = crate::AiJobRepo::new(p.clone());
    let job = jobs
        .enqueue(
            crate::AiJobKind::Embed,
            Some(msg.id.to_uuid()),
            None,
            serde_json::json!({}),
        )
        .await
        .unwrap();
    assert!(jobs
        .bind_embedding_intent(job, &snapshot, &ns)
        .await
        .unwrap());
    assert!(jobs
        .prepare_embedding_source(job, &snapshot, &ns)
        .await
        .unwrap());
    assert!(
        messages
            .update_embedding_for_space(&snapshot, vec![0.25_f32; 1024], &ns)
            .await
            .expect("set embedding"),
        "embedding should be set before erasure"
    );
    assert!(participants
        .delete_participant(sender)
        .await
        .expect("erase"));
    let (searchable, embedding_is_null): (String, bool) =
        sqlx::query_as("SELECT searchable_text, embedding IS NULL FROM messages WHERE id = $1")
            .bind(msg.id.to_uuid())
            .fetch_one(&p)
            .await
            .expect("reload erased message");
    assert_eq!(searchable, "", "searchable_text cleared by erasure");
    assert!(
        embedding_is_null,
        "embedding must be nulled by erasure (re-identifiable)"
    );
    let clean: bool=sqlx::query_scalar("SELECT embedding_key IS NULL AND NOT(payload ? 'embedding_body_sha256') AND NOT(payload ? 'embedding_source_sha256') FROM ai_jobs WHERE id=$1")
        .bind(uuid::Uuid::from_u128(job.0)).fetch_optional(&p).await.unwrap().unwrap_or(true);
    assert!(clean, "new body/input bindings must not survive erasure");
    assert!(!messages
        .update_embedding_for_space(&snapshot, vec![0.5; 1024], &ns)
        .await
        .unwrap());
    assert!(!jobs
        .prepare_embedding_source(job, &snapshot, &ns)
        .await
        .unwrap());
}

/// A message in a room under an active legal hold survives GDPR erasure
/// (Art. 17(3)(e)); a message in an unheld room is erased. Guards the erasure
/// UPDATE's legal-hold exemption (mirrors the retention sweep).
#[tokio::test]
#[ignore = "requires live Postgres"]
async fn erasure_exempts_legal_held_messages() {
    let p = pool();
    let messages = MessageRepo::new(p.clone());
    let participants = ParticipantRepo::new(p.clone());
    let sender = participant(&p).await;
    let held_room = room(&p, sender).await;
    let free_room = room(&p, sender).await;
    let held = messages
        .insert(NewMessage {
            room_id: held_room,
            sender_id: sender,
            blocks: vec![Block::text("preserved under legal hold")],
            reply_to: None,
            metadata: serde_json::json!({}),
            expires_at: None,
        })
        .await
        .expect("held msg");
    let free = messages
        .insert(NewMessage {
            room_id: free_room,
            sender_id: sender,
            blocks: vec![Block::text("erase me")],
            reply_to: None,
            metadata: serde_json::json!({}),
            expires_at: None,
        })
        .await
        .expect("free msg");
    sqlx::query(
        "INSERT INTO legal_holds (id, workspace_id, room_id, reason, created_by) \
             VALUES ($1, $2, $3, 'eDiscovery', $4)",
    )
    .bind(uuid::Uuid::new_v4())
    .bind(WorkspaceId(ulid::Ulid(0)).to_uuid())
    .bind(held_room.to_uuid())
    .bind(sender.to_uuid())
    .execute(&p)
    .await
    .expect("place hold");
    let ns = aero_common::EmbeddingSpace::new("erasure:test").unwrap();
    let jobs = crate::AiJobRepo::new(p.clone());
    let mut bindings = Vec::new();
    for id in [held.id, free.id] {
        let snapshot = messages.get_index_snapshot(id).await.unwrap().unwrap();
        assert!(messages
            .update_embedding_for_space(&snapshot, vec![0.25; 1024], &ns)
            .await
            .unwrap());
        let job = jobs
            .enqueue(
                crate::AiJobKind::Embed,
                Some(id.to_uuid()),
                None,
                serde_json::json!({}),
            )
            .await
            .unwrap();
        assert!(jobs
            .bind_embedding_intent(job, &snapshot, &ns)
            .await
            .unwrap());
        assert!(jobs
            .prepare_embedding_source(job, &snapshot, &ns)
            .await
            .unwrap());
        bindings.push(job);
    }
    assert!(participants
        .delete_participant(sender)
        .await
        .expect("erase"));
    let held_text: String =
        sqlx::query_scalar("SELECT searchable_text FROM messages WHERE id = $1")
            .bind(held.id.to_uuid())
            .fetch_one(&p)
            .await
            .expect("reload held");
    let free_text: String =
        sqlx::query_scalar("SELECT searchable_text FROM messages WHERE id = $1")
            .bind(free.id.to_uuid())
            .fetch_one(&p)
            .await
            .expect("reload free");
    assert_eq!(
        held_text, "preserved under legal hold",
        "held message must NOT be erased"
    );
    assert_eq!(free_text, "", "unheld message must be erased");
    assert!(messages
        .get_index_snapshot(held.id)
        .await
        .unwrap()
        .unwrap()
        .has_embedding_for_space(&ns));
    let erased = messages.get_index_snapshot(free.id).await.unwrap().unwrap();
    assert!(erased.indexed_text().is_empty());
    assert!(!erased.has_embedding_for_space(&ns));
    assert!(jobs.embedding_source(bindings[0]).await.unwrap().is_some());
    assert!(jobs.embedding_source(bindings[1]).await.unwrap().is_none());
}
