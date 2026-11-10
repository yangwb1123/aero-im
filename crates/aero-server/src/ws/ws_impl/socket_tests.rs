use super::{retire_incomplete_replay, SERVER_SHUTDOWN_CLOSE_TIMEOUT};
use crate::ws::ws_impl::delivery::forward_live_frame;
use axum::extract::ws::Message;
use std::{sync::Arc, time::Duration};
use tokio::sync::{mpsc, Mutex};
use tokio_util::sync::CancellationToken;

#[tokio::test]
async fn incomplete_replay_flushes_close_after_partial_pages_without_a_ready_barrier() {
    let (tx, mut rx) = mpsc::channel(2);
    let partial_page = r#"{"type":"message","delivery_ordinal":42}"#;
    tx.send(Message::Text(partial_page.into())).await.unwrap();
    let close = CancellationToken::new();
    let retiring = tokio::spawn({
        let tx = tx.clone();
        let close = close.clone();
        async move { retire_incomplete_replay(&tx, &close).await }
    });
    assert!(matches!(rx.recv().await, Some(Message::Text(text)) if text == partial_page));
    let frame = tokio::time::timeout(Duration::from_secs(2), rx.recv())
        .await
        .unwrap()
        .unwrap();
    assert!(matches!(frame, Message::Close(Some(frame)) if frame.code == 1011));
    assert!(
        !close.is_cancelled(),
        "the writer must be allowed to flush Close before cancellation"
    );
    assert!(
        rx.try_recv().is_err(),
        "no success barrier may follow Close"
    );
    // The outgoing writer signals cancellation only after its Close send ends.
    close.cancel();
    retiring.await.unwrap();
    assert!(forward_live_frame(
        &tx,
        Message::Text("must not release live delivery".into()),
        &Arc::new(Mutex::new(())),
        &close,
    )
    .await
    .is_err());
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn incomplete_replay_retires_even_when_the_output_queue_stays_full() {
    let (tx, mut rx) = mpsc::channel(1);
    tx.send(Message::Text("partial replay".into()))
        .await
        .unwrap();
    let close = CancellationToken::new();
    tokio::time::timeout(
        SERVER_SHUTDOWN_CLOSE_TIMEOUT + Duration::from_secs(1),
        retire_incomplete_replay(&tx, &close),
    )
    .await
    .expect("a stalled reader must not keep the failed socket OPEN");
    assert!(close.is_cancelled());
    assert!(matches!(rx.try_recv(), Ok(Message::Text(text)) if text == "partial replay"));
    assert!(rx.try_recv().is_err());
}

#[tokio::test]
async fn incomplete_replay_retires_when_writer_drops_or_never_finishes_close() {
    let (tx, rx) = mpsc::channel(1);
    let close = CancellationToken::new();
    drop(rx);
    tokio::time::timeout(
        Duration::from_secs(1),
        retire_incomplete_replay(&tx, &close),
    )
    .await
    .expect("a failed writer needs no flush wait");
    assert!(close.is_cancelled());

    let (tx, mut rx) = mpsc::channel(1);
    let close = CancellationToken::new();
    tokio::time::timeout(
        SERVER_SHUTDOWN_CLOSE_TIMEOUT + Duration::from_secs(1),
        retire_incomplete_replay(&tx, &close),
    )
    .await
    .expect("queued Close must not wait forever for a stalled sink");
    assert!(close.is_cancelled());
    assert!(matches!(rx.try_recv(), Ok(Message::Close(Some(frame))) if frame.code == 1011));
}

#[tokio::test]
async fn incomplete_replay_does_not_enqueue_after_an_existing_retirement() {
    let (tx, mut rx) = mpsc::channel(1);
    let close = CancellationToken::new();
    close.cancel();
    retire_incomplete_replay(&tx, &close).await;
    assert!(rx.try_recv().is_err());
}
