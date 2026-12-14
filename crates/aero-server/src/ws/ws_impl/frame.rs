//! Per-frame WebSocket handlers: the `ClientFrame` dispatch (`handle_text`)
//! and the shared structured/Markdown send dispatch (`send_blocks_frame`).
use super::{
    debug, mpsc, stream_viewer_count, truncation_cursor, warn, AppState, Block, CallId,
    ClientFrame, Message, MessageId, ParticipantId, RoomId, ServerFrame, StreamEvent, Ulid,
};
mod call_lifecycle;
mod calls;
pub(super) use calls::GroupSocket;
mod message_policy;
#[cfg(test)]
use message_policy::postgres_code_retryable;
use message_policy::{message_expiration, message_request_hash, send_error_retryable};

pub(super) async fn handle_text(
    text: &str,
    state: &AppState,
    pid: ParticipantId,
    tx: &mpsc::Sender<Message>,
    controls: ConnectionControls<'_>,
    delivery: &mut super::delivery::ConnectionDelivery,
) -> anyhow::Result<()> {
    let ConnectionControls {
        group,
        direct_call,
        public_live,
    } = controls;
    let frame: ClientFrame = serde_json::from_str(text)?;
    match frame {
        ClientFrame::Ping => {
            let _ = tx.try_send(Message::Text(
                serde_json::to_string(&ServerFrame::Pong).unwrap_or_default(),
            ));
            if let Err(error) = group.revalidate(state, pid, tx).await {
                warn!(%pid, ?error, "group call heartbeat could not retire stale ownership");
            }
            // Treat the client heartbeat as a presence keep-alive: re-stamp every
            // room this connection has joined so an idle-but-connected member does
            // not age out of the cluster-wide presence set. Best-effort.
            for room in state.hub.rooms_of(pid) {
                if let Err(e) = state.presence.heartbeat(room, pid).await {
                    warn!(error = ?e, %room, %pid, "redis room-presence heartbeat failed");
                }
            }
            for (&call_id, &leg_generation) in &group.generations {
                match state
                    .call_roster
                    .heartbeat_generation(call_id, pid, leg_generation)
                    .await
                {
                    Ok(true) => {}
                    Ok(false) => {
                        debug!(
                            %call_id,
                            %pid,
                            leg_generation,
                            "stale call-roster heartbeat rejected"
                        );
                    }
                    Err(e) => {
                        warn!(
                            error = ?e,
                            %call_id,
                            %pid,
                            "redis call-roster heartbeat failed"
                        );
                    }
                }
            }
        }
        ClientFrame::JoinRoom { room_id } => {
            if state.im.assert_room_access(pid, room_id).await.is_err() {
                let _ = tx.try_send(Message::Text(
                    serde_json::to_string(&ServerFrame::Error {
                        code: "forbidden",
                        msg: "room access denied".into(),
                    })
                    .unwrap_or_default(),
                ));
                return Ok(());
            }
            // Replay only an unregistered room. An enrolled session room must
            // retain its original eligibility certificate; ABA retires this
            // socket rather than re-labeling delayed ACKs on a repeated join.
            delivery.enroll_room(state, pid, room_id, tx).await?;
            state.hub.join_room(room_id, pid);
            // Cluster-wide presence (ROADMAP 方向一): stamp this participant into
            // the room's Redis presence set so other nodes count them. Best-effort
            // — a Redis miss only degrades the roster to node-local.
            if let Err(e) = state.presence.join(room_id, pid).await {
                warn!(error = ?e, %room_id, %pid, "redis room-presence join failed");
            }
            // Prefer the cluster-wide roster for the Presence frame; fall back to
            // this node's local view if Redis is unreachable / empty.
            let online = match state.presence.members(room_id).await {
                Ok(members) if !members.is_empty() => members,
                _ => state.hub.room_members_online(room_id),
            };
            let _ = tx.try_send(Message::Text(
                serde_json::to_string(&ServerFrame::Presence { room_id, online })
                    .unwrap_or_default(),
            ));
            debug!(%pid, %room_id, "joined room");
        }
        ClientFrame::SendMessage {
            room_id,
            blocks,
            client_message_id,
            reply_to,
            expires_after_secs,
        } => {
            // Structured-blocks send. Delegates to the shared dispatch so this
            // path's behaviour is unchanged: see `send_blocks_frame`.
            complete_send_frame(
                state,
                pid,
                room_id,
                blocks,
                reply_to,
                expires_after_secs,
                client_message_id,
                tx,
            )
            .await?;
        }
        ClientFrame::SendMarkdown {
            room_id,
            markdown,
            client_message_id,
            reply_to,
            expires_after_secs,
        } => {
            // Markdown edge entry (ROADMAP6 方向三): parse the Markdown body into
            // the same `Vec<Block>` the structured `SendMessage` path carries, then
            // run the *identical* dispatch (access / rate / slowmode / TTL / send).
            let blocks = aero_common::markdown::parse_markdown_to_blocks(&markdown);
            complete_send_frame(
                state,
                pid,
                room_id,
                blocks,
                reply_to,
                expires_after_secs,
                client_message_id,
                tx,
            )
            .await?;
        }
        ClientFrame::EditMessage {
            id,
            blocks,
            expected_version,
        } => {
            let room = state.im.assert_message_edit_preflight(pid, id).await?;
            aero_im_core::validate_blocks(&blocks)?;
            crate::ws_rate::check_ws_rate_room(state, room).await?;
            let slowmode = crate::message_send_policy::reserve_slowmode(state, pid, room).await?;
            let result = state
                .im
                .edit_message(pid, id, blocks, expected_version)
                .await;
            slowmode.finish(result).await?;
        }
        ClientFrame::DeleteMessage { id } => {
            state.im.delete_message(pid, id).await?;
        }
        ClientFrame::RecallMessage { id } => {
            // Tenant fairness (ROADMAP3 方向五): recall is a DB-heavy mutation
            // (~8-10 queries incl. row locks), so it is charged against the
            // room's workspace budget — after the access-checking preflight
            // (non-members cannot drain a victim's budget), surfacing as a WS
            // `error` frame when over. Same gate shape as EditMessage above.
            let room = state.im.assert_message_recall_preflight(pid, id).await?;
            crate::ws_rate::check_ws_rate_room(state, room).await?;
            state.im.recall_message(pid, id).await?;
        }
        ClientFrame::React { message_id, emoji } => {
            state.im.toggle_reaction(pid, message_id, &emoji).await?;
        }
        ClientFrame::MarkRead {
            room_id,
            last_message_id,
        } => {
            state.im.mark_read(pid, room_id, last_message_id).await?;
        }
        ClientFrame::DeliveryAck {
            room_id,
            message_id,
            delivery_ordinal,
            seq,
        } => {
            super::delivery::handle_ack(
                state,
                pid,
                tx,
                delivery,
                super::delivery::DeliveryAck {
                    room: room_id,
                    message: message_id,
                    ordinal: delivery_ordinal,
                    seq,
                },
            )
            .await?;
        }
        ClientFrame::Typing { room_id, on } => {
            state.im.typing(pid, room_id, on).await?;
        }
        frame @ (ClientFrame::DirectCallStart { .. }
        | ClientFrame::DirectCallAccept { .. }
        | ClientFrame::DirectCallIce { .. }
        | ClientFrame::DirectCallEnd { .. }) => {
            direct_call.handle(frame, state, tx).await;
        }
        frame @ (ClientFrame::GroupCallJoin { .. } | ClientFrame::GroupCallLeave { .. }) => {
            group.handle(frame, state, pid, tx).await;
        }
        frame @ (ClientFrame::CallInvite { .. }
        | ClientFrame::CallAnswer { .. }
        | ClientFrame::CallIce { .. }
        | ClientFrame::CallEnd { .. }
        | ClientFrame::CallCaption { .. }
        | ClientFrame::CallJoin { .. }
        | ClientFrame::CallLeave { .. }
        | ClientFrame::CallOffer { .. }
        | ClientFrame::CallSfuOffer { .. }
        | ClientFrame::CallSfuIce { .. }
        | ClientFrame::CallSfuSubscribe { .. }) => {
            calls::handle_call(frame, state, pid, tx, group).await?;
        }
        frame @ (ClientFrame::WatchPublicLive { .. } | ClientFrame::UnwatchPublicLive { .. }) => {
            public_live.handle(frame, state, tx).await;
        }
        ClientFrame::WatchStream { stream_id, since } => {
            // Local Hub still tracks watchers for per-process event fan-out...
            state.hub.watch_stream(stream_id, pid);
            // ...while Redis is the cluster-wide source of the viewer COUNT
            // (ROADMAP 方向二). `join` also (re)stamps the heartbeat, so a
            // re-watch keeps the entry alive without a separate keep-alive.
            if let Err(e) = state.stream_viewers.join(stream_id, pid).await {
                warn!(error = ?e, %stream_id, "redis stream-viewer join failed");
            }
            // Replay danmaku so the new watcher has context. With a `since` cursor
            // (re-watch / late join) replay everything strictly newer up to a
            // bounded window; without it, just a small recent tail.
            let since_cursor = since
                .as_deref()
                .and_then(|c| Ulid::from_string(c.trim()).ok());
            let replay_limit = if since_cursor.is_some() { 200 } else { 30 };
            if let Ok(lines) = state
                .live
                .recent_chat_since(stream_id, since_cursor, replay_limit)
                .await
            {
                let replayed = lines.len();
                let last_id = lines.last().map(|l| l.id);
                for line in lines {
                    let frame = ServerFrame::StreamEvent {
                        event: StreamEvent::Chat(line),
                    };
                    let _ = tx.try_send(Message::Text(
                        serde_json::to_string(&frame).unwrap_or_default(),
                    ));
                }
                // Truncation signal (ROADMAP 第三版 方向一), cursor catch-up
                // only (the no-cursor tail is deliberately bounded context, not
                // a complete replay): a capped catch-up tells the client to
                // continue via REST `GET /api/streams/:id/chat?since=`.
                if since_cursor.is_some() {
                    if let Some(next_since) = truncation_cursor(replayed, replay_limit, last_id) {
                        let frame = serde_json::json!({
                            "type": "backfill",
                            "stream_id": stream_id,
                            "truncated": true,
                            "next_since": next_since,
                        });
                        let _ = tx.try_send(Message::Text(frame.to_string()));
                    }
                }
            }
            // Also replay a small recent-gift tail so a late joiner has gift
            // context too (no cursor: gifts have their own id space, and the
            // `since` cursor above is danmaku-only).
            if let Ok(gifts) = state.live.recent_gifts(stream_id, 10).await {
                for gift in gifts {
                    let frame = ServerFrame::StreamEvent {
                        event: StreamEvent::Gift(gift),
                    };
                    let _ = tx.try_send(Message::Text(
                        serde_json::to_string(&frame).unwrap_or_default(),
                    ));
                }
            }
            let count = stream_viewer_count(state, stream_id).await;
            state.live.publish_viewers(stream_id, count).await;
        }
        ClientFrame::UnwatchStream { stream_id } => {
            state.hub.unwatch_stream(stream_id, pid);
            if let Err(e) = state.stream_viewers.leave(stream_id, pid).await {
                warn!(error = ?e, %stream_id, "redis stream-viewer leave failed");
            }
            let count = stream_viewer_count(state, stream_id).await;
            state.live.publish_viewers(stream_id, count).await;
        }
        ClientFrame::StreamChat { stream_id, body } => {
            // REST and WebSocket deliberately share one authoritative posting
            // gate so bans and configurable modes cannot drift by transport.
            crate::stream_chat_modes::enforce_chat_post(state, stream_id, pid).await?;
            // Subscriber-badge flag (migration 0082): mirrors the REST guard.
            let is_sub = state.live.subscriber_flag(stream_id, pid).await;
            state.live.post_chat(pid, stream_id, body, is_sub).await?;
        }
        ClientFrame::StreamGift {
            stream_id,
            gift_id,
            qty,
            nonce,
        } => {
            let qty = qty.unwrap_or(1);
            let (_, inserted) = state
                .live
                .send_gift(pid, stream_id, &gift_id, qty, nonce.as_deref())
                .await?;
            // Feed the gift into the hype train (mirrors the REST gift handler);
            // best-effort, never fails the send. Skip on an idempotent retry so a
            // resend can't double-count the train.
            if inserted {
                crate::hype_train::on_gift(state, stream_id, pid, qty).await;
            }
        }
    }
    Ok(())
}

pub(super) struct ConnectionControls<'a> {
    pub(super) group: &'a mut GroupSocket,
    pub(super) direct_call: &'a mut super::direct_call::SocketCall,
    pub(super) public_live: &'a mut super::public_live::SocketWatch,
}

#[allow(clippy::too_many_arguments)]
async fn complete_send_frame(
    state: &AppState,
    pid: ParticipantId,
    room_id: RoomId,
    blocks: Vec<Block>,
    reply_to: Option<MessageId>,
    expires_after_secs: Option<u64>,
    client_message_id: Option<uuid::Uuid>,
    tx: &mpsc::Sender<Message>,
) -> anyhow::Result<()> {
    let result = send_blocks_frame(
        state,
        pid,
        room_id,
        blocks,
        reply_to,
        expires_after_secs,
        client_message_id,
    )
    .await;
    match (client_message_id, result) {
        (Some(client_message_id), Ok(outcome)) => {
            let payload = serde_json::to_string(&ServerFrame::MessageAck {
                client_message_id,
                message: outcome.message,
                deduplicated: outcome.deduplicated,
            })?;
            if let Err(error) = tx.try_send(Message::Text(payload)) {
                warn!(?error, %client_message_id, "message ACK queue full or closed");
            }
            Ok(())
        }
        (Some(client_message_id), Err(error)) => {
            let payload = serde_json::to_string(&ServerFrame::MessageNack {
                client_message_id,
                code: error.code(),
                msg: error.to_string(),
                retryable: send_error_retryable(&error),
            })?;
            if let Err(queue_error) = tx.try_send(Message::Text(payload)) {
                warn!(
                    ?queue_error,
                    %client_message_id,
                    "message NACK queue full or closed"
                );
            }
            Ok(())
        }
        (None, Ok(_)) => Ok(()),
        (None, Err(error)) => Err(error.into()),
    }
}

/// Shared send dispatch for both the structured (`SendMessage`) and Markdown
/// (`SendMarkdown`) edge frames: workspace/room access guard → canonical body
/// and TTL validation → tenant rate budget → token-owned slowmode reservation →
/// `ImService::send_message`.
///
/// Factored out so the Markdown entry can reuse the *exact* validation/limit
/// path without duplicating it, and so `SendMessage`'s behaviour is preserved
/// verbatim — the only difference between the two frames is how `blocks` is
/// produced (carried structurally vs. parsed from Markdown at the edge).
pub(crate) async fn send_blocks_frame(
    state: &AppState,
    pid: ParticipantId,
    room_id: RoomId,
    blocks: Vec<Block>,
    reply_to: Option<MessageId>,
    expires_after_secs: Option<u64>,
    client_message_id: Option<uuid::Uuid>,
) -> aero_common::Result<aero_im_core::SendMessageOutcome> {
    // Tenant guard: the sender must belong to BOTH the room's workspace and
    // the room before a message is accepted. `ImService::send_message`
    // re-checks room membership (a distinct, retained check); this adds the
    // workspace-membership dimension. Maps to the WS `error` frame on denial.
    state.im.assert_room_access(pid, room_id).await?;
    let request_hash = client_message_id
        .map(|_| message_request_hash(room_id, &blocks, reply_to, expires_after_secs))
        .transpose()?;
    if let (Some(client_message_id), Some(request_hash)) = (client_message_id, request_hash) {
        if let Some(message) = state
            .messages
            .find_by_client_message_id(pid, client_message_id, &request_hash)
            .await?
        {
            // A process may have committed the canonical message and crashed
            // before its post-commit fast publish. Retrying the sender key should
            // also nudge that durable outbox row instead of merely ACKing it.
            let outbox = aero_storage::EventOutboxRepo::new(state.pg.clone());
            match outbox.pending_for_message(message.id).await {
                Ok(Some(row)) => {
                    if let Err(error) = state.im.dispatch_event_outbox_id(row.id).await {
                        warn!(
                            ?error,
                            message_id = %message.id,
                            "idempotent send outbox retry failed"
                        );
                    }
                }
                Ok(None) => {}
                Err(error) => {
                    warn!(
                        ?error,
                        message_id = %message.id,
                        "idempotent send outbox lookup failed"
                    );
                }
            }
            if let Err(error) = state.im.dispatch_message_side_effects_for(message.id).await {
                warn!(
                    ?error,
                    message_id = %message.id,
                    "idempotent send side-effect retry failed"
                );
            }
            return Ok(aero_im_core::SendMessageOutcome {
                message,
                deduplicated: true,
            });
        }
    }
    // Pure canonical validation and TTL resolution happen before the Redis
    // slow-mode reservation. A malformed body must not consume a window even
    // though the service repeats these checks at its trust boundary.
    aero_im_core::validate_blocks(&blocks)?;
    let expires_at = message_expiration(expires_after_secs, time::OffsetDateTime::now_utc())?;
    // Tenant fairness (ROADMAP3 方向五): sends are the highest-volume
    // write path, so they are charged against the room's workspace
    // budget — after the access check (so non-members cannot drain a
    // victim's budget), surfacing as a WS `error` frame when over.
    crate::ws_rate::check_ws_rate_room(state, room_id).await?;
    // Slowmode enforcement (migration 0107): if the room has a slowmode
    // interval, reject the send unless enough time has elapsed since the
    // sender's last message. Checked AFTER access/rate/body guards so only a
    // valid write attempt reserves the interval; definitive service failures
    // compare-and-delete this request's random token.
    let slowmode = crate::message_send_policy::reserve_slowmode(state, pid, room_id).await?;
    let result = match (client_message_id, request_hash) {
        (Some(client_message_id), Some(request_hash)) => {
            state
                .im
                .send_message_idempotent(
                    pid,
                    room_id,
                    blocks,
                    reply_to,
                    expires_at,
                    client_message_id,
                    request_hash,
                )
                .await
        }
        _ => state
            .im
            .send_message(pid, room_id, blocks, reply_to, expires_at)
            .await
            .map(|message| aero_im_core::SendMessageOutcome {
                message,
                deduplicated: false,
            }),
    };
    slowmode.finish(result).await
}

#[cfg(test)]
mod tests;
