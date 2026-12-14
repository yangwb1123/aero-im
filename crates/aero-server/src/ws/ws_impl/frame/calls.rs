//! Call/SFU dispatch moved without changing lifecycle, generation or authorization guards.

use super::super::sfu::{self, SocketLeg};
use super::super::{
    active_call_for_frame, same_lang, AppState, CallEvent, CallId, CallMode, ClientFrame, Message,
    ParticipantId, RoomId, ServerFrame,
};
use std::collections::HashMap;
use tokio::sync::mpsc;
use tracing::warn;

mod group;
pub(in crate::ws::ws_impl) use group::GroupSocket;

pub(super) async fn handle_call(
    frame: ClientFrame,
    state: &AppState,
    pid: ParticipantId,
    tx: &mpsc::Sender<Message>,
    socket: &mut GroupSocket,
) -> anyhow::Result<()> {
    let call_generations = &mut socket.generations;
    match frame {
        ClientFrame::CallInvite {
            room_id,
            kind,
            mode,
            sdp,
        } => {
            // Validate the SDP offer before it is relayed to peers. An unchecked
            // blob could be megabytes of junk (DoS amplification) or not an SDP
            // at all; reject malformed payloads back to the sender, never relay.
            if let Err(e) = aero_signaling::validate_sdp(&sdp) {
                let _ = tx.try_send(Message::Text(
                    serde_json::to_string(&ServerFrame::Error {
                        code: "invalid_call",
                        msg: e.to_string(),
                    })
                    .unwrap_or_default(),
                ));
                return Ok(());
            }
            state
                .im
                .start_call(pid, room_id, kind, mode.unwrap_or(CallMode::P2p), sdp)
                .await?;
        }
        ClientFrame::CallAnswer {
            call_id,
            room_id,
            to,
            sdp,
        } => {
            // Validate the SDP answer before relaying (size cap + `v=0` shape).
            if let Err(e) = aero_signaling::validate_sdp(&sdp) {
                let _ = tx.try_send(Message::Text(
                    serde_json::to_string(&ServerFrame::Error {
                        code: "invalid_call",
                        msg: e.to_string(),
                    })
                    .unwrap_or_default(),
                ));
                return Ok(());
            }
            if active_call_for_frame(state, pid, call_id, room_id, None, tx)
                .await
                .is_none()
            {
                return Ok(());
            }
            state
                .im
                .relay_call_event(
                    pid,
                    room_id,
                    CallEvent::Answer {
                        call_id,
                        from: pid,
                        to,
                        sdp,
                    },
                )
                .await?;
        }
        ClientFrame::CallIce {
            call_id,
            room_id,
            to,
            candidate,
        } => {
            // Validate the ICE candidate (size cap + `candidate:` prefix + mid
            // typing) before relaying, so garbage never reaches a peer's
            // `new RTCIceCandidate(init)` constructor.
            if let Err(e) = aero_signaling::validate_ice_candidate(&candidate) {
                let _ = tx.try_send(Message::Text(
                    serde_json::to_string(&ServerFrame::Error {
                        code: "invalid_call",
                        msg: e.to_string(),
                    })
                    .unwrap_or_default(),
                ));
                return Ok(());
            }
            if active_call_for_frame(state, pid, call_id, room_id, None, tx)
                .await
                .is_none()
            {
                return Ok(());
            }
            state
                .im
                .relay_call_event(
                    pid,
                    room_id,
                    CallEvent::Ice {
                        call_id,
                        from: pid,
                        to,
                        candidate,
                    },
                )
                .await?;
        }
        ClientFrame::CallEnd {
            call_id,
            room_id,
            reason,
        } => {
            let reason = reason.unwrap_or_else(|| "ended".into());
            // Serialize the authoritative End transition with CallJoin,
            // server-media offer commit, and spontaneous owner-task cleanup.
            // If an offer commits first, this cleanup sees and removes it; if
            // End commits first, the offer's active-call fence rejects it.
            let lifecycle_guard = state.call_supervisor.lock_sfu_lifecycle(call_id).await;
            if active_call_for_frame(state, pid, call_id, room_id, None, tx)
                .await
                .is_none()
            {
                return Ok(());
            }
            state
                .im
                .relay_call_event(
                    pid,
                    room_id,
                    CallEvent::End {
                        call_id,
                        room_id,
                        by: pid,
                        reason: reason.clone(),
                    },
                )
                .await?;
            // End owns the whole SFU lifecycle, not just signaling: cancel all
            // browser media tasks, both local/cluster rosters, the shared call
            // egress, and bridge pulls. The relay above atomically committed the
            // durable End transition; none of this cleanup runs when that write
            // fails or loses a concurrent End race.
            state.hub.call_end(call_id);
            if let Err(error) = state.call_roster.clear(call_id).await {
                warn!(%call_id, ?error, "Redis call roster clear failed on end");
            }
            state.call_supervisor.cancel_call(call_id);
            state.call_orchestrator.cleanup_ended_call(call_id).await;
            call_generations.remove(&call_id);
            drop(lifecycle_guard);
            // Missed-call: if the call ended while never answered, drop a durable
            // "call_missed" notice into each callee's activity feed (Wave 21).
            // Out-of-band + best-effort — never fails the call-end relay.
            match state.calls.unanswered_callees(call_id).await {
                Ok(Some((initiator, callees))) => {
                    let feed = aero_storage::ActivityFeedRepo::new(state.pg.clone());
                    // Resolve the caller's name once for the mobile push title;
                    // only needed when a push gateway is actually configured.
                    let push_enabled = state.push.any_enabled();
                    let _initiator_name = if push_enabled {
                        // ROADMAP6 方向四: resolve the caller's profile through the
                        // per-process TTL cache instead of a raw repo.get — this
                        // display-name read repeats across every missed-call push
                        // and is exactly the round-trip the cache exists to absorb.
                        state
                            .participant_cache
                            .get_or_fetch(initiator, &state.participants)
                            .await
                            .ok()
                            .flatten()
                            .map_or_else(|| "Someone".to_string(), |p| p.display_name.clone())
                    } else {
                        String::new()
                    };
                    for callee in callees {
                        if callee == initiator {
                            continue;
                        }
                        if let Err(e) = feed
                            .insert(
                                callee,
                                "call_missed",
                                Some(initiator),
                                Some(call_id.0),
                                "Missed call",
                            )
                            .await
                        {
                            tracing::warn!(error = ?e, %callee, "missed-call activity insert failed");
                        }
                        // Best-effort mobile push so an offline callee still sees the
                        // missed call. No DND/snooze gate here (a missed call during
                        // DND is still worth surfacing); out-of-band + best-effort, so
                        // it can never fail the call-end relay.
                        if push_enabled {
                            let payload = aero_push::PushPayload {
                                title: String::new(),
                                body: String::new(),
                                room_id: Some(room_id.to_string()),
                                message_id: None,
                                badge: None,
                                collapse_key: None,
                            };
                            crate::push_bot::push_to_participant(state, callee, &payload).await;
                        }
                    }
                }
                Ok(None) => {}
                Err(e) => tracing::warn!(error = ?e, %call_id, "unanswered_callees lookup failed"),
            }
            // Post-call AI recap (Wave 23): if the call left a transcript and an
            // AI backend is wired, summarize what was said and store it onto the
            // call session. Out-of-band + best-effort — never fails the call-end
            // relay; degrades to a heuristic digest when no LLM key is configured.
            if let Some(ai) = &state.ai {
                let transcripts = aero_storage::CallTranscriptRepo::new(state.pg.clone());
                match transcripts.lines(call_id).await {
                    Ok(lines) if !lines.is_empty() => {
                        let joined = lines
                            .iter()
                            .map(|l| format!("{}: {}", l.speaker_id, l.text))
                            .collect::<Vec<_>>()
                            .join("\n");
                        match super::super::ai_usage::summarize(
                            state,
                            ai.as_ref(),
                            room_id,
                            &joined,
                        )
                        .await
                        {
                            Ok(recap) if !recap.trim().is_empty() => {
                                if let Err(e) = transcripts.set_recap(call_id, &recap).await {
                                    tracing::warn!(error = ?e, %call_id, "call recap store failed");
                                }
                            }
                            Ok(_) => {}
                            Err(e) => {
                                tracing::warn!(error = %e, %call_id, "call recap summarize failed");
                            }
                        }
                    }
                    Ok(_) => {}
                    Err(e) => {
                        tracing::warn!(error = ?e, %call_id, "call transcript lines lookup failed");
                    }
                }
            }
        }
        ClientFrame::CallCaption {
            call_id,
            room_id,
            text,
            lang,
            target_lang,
            is_final,
        } => {
            let text = text.trim().to_string();
            if text.is_empty() {
                return Ok(());
            }
            // Resolve the call's canonical room BEFORE persisting a transcript:
            // room membership against only the client-supplied room would let a
            // member of room A append captions to a call in room B.
            if active_call_for_frame(state, pid, call_id, room_id, None, tx)
                .await
                .is_none()
            {
                return Ok(());
            }
            // Translate only *final* lines, only when a distinct target language
            // is set and an AI backend is available. Interim lines relay verbatim
            // to keep latency low.
            let (translated, translated_lang) = match (is_final, target_lang.as_deref(), &state.ai)
            {
                (true, Some(target), Some(ai))
                    if lang.as_deref().map_or(true, |l| !same_lang(l, target)) =>
                {
                    match super::super::ai_usage::translate(
                        state,
                        ai.as_ref(),
                        room_id,
                        &text,
                        target,
                    )
                    .await
                    {
                        Ok(t) if !t.trim().is_empty() => (Some(t), Some(target.to_string())),
                        Ok(_) => (None, None),
                        Err(error) => {
                            tracing::warn!(%error, %call_id, "call caption translation failed");
                            (None, None)
                        }
                    }
                }
                _ => (None, None),
            };
            // Translation can await an external model. Revalidate after that
            // latency before either transcript persistence or signaling.
            if active_call_for_frame(state, pid, call_id, room_id, None, tx)
                .await
                .is_none()
            {
                return Ok(());
            }
            // Persist final caption lines as a durable call transcript (the
            // post-call AI recap is generated on CallEnd from these). Store the
            // translated text when one was produced, else the original. Best-effort
            // — never blocks or fails the low-latency caption relay.
            if is_final {
                let line = translated.as_deref().unwrap_or(text.as_str());
                if let Err(e) = aero_storage::CallTranscriptRepo::new(state.pg.clone())
                    .append_authorized(call_id, pid, room_id, line)
                    .await
                {
                    tracing::warn!(error = ?e, %call_id, "call transcript append failed");
                }
            }
            state
                .im
                .relay_call_event(
                    pid,
                    room_id,
                    CallEvent::Caption {
                        call_id,
                        room_id,
                        from: pid,
                        text,
                        lang,
                        translated,
                        translated_lang,
                        is_final,
                    },
                )
                .await?;
        }
        ClientFrame::CallJoin {
            room_id,
            kind,
            call_id,
        } => {
            group::join_legacy(state, pid, tx, call_generations, room_id, kind, call_id).await;
        }
        ClientFrame::CallLeave { call_id, room_id } => {
            group::leave_legacy(state, pid, tx, call_generations, call_id, room_id).await?;
        }
        ClientFrame::CallOffer {
            call_id,
            room_id,
            to,
            sdp,
        } => {
            // Validate the per-pair mesh SDP offer before relaying.
            if let Err(e) = aero_signaling::validate_sdp(&sdp) {
                let _ = tx.try_send(Message::Text(
                    serde_json::to_string(&ServerFrame::Error {
                        code: "invalid_call",
                        msg: e.to_string(),
                    })
                    .unwrap_or_default(),
                ));
                return Ok(());
            }
            if active_call_for_frame(state, pid, call_id, room_id, None, tx)
                .await
                .is_none()
            {
                return Ok(());
            }
            state
                .im
                .relay_call_event(
                    pid,
                    room_id,
                    CallEvent::Offer {
                        call_id,
                        from: pid,
                        to,
                        sdp,
                    },
                )
                .await?;
        }
        ClientFrame::CallSfuOffer {
            call_id,
            room_id,
            sdp,
        } => {
            let Some(leg) = socket_sfu_leg(call_generations, call_id, room_id, tx) else {
                return Ok(());
            };
            sfu::handle_offer(state, pid, leg, socket.owner_socket(leg), sdp, tx).await?;
        }
        ClientFrame::CallSfuIce {
            call_id,
            room_id,
            session_generation,
            candidate,
        } => {
            let Some(leg) = socket_sfu_leg(call_generations, call_id, room_id, tx) else {
                return Ok(());
            };
            super::super::sfu::handle_ice(state, pid, leg, session_generation, candidate, tx)
                .await?;
        }
        ClientFrame::CallSfuSubscribe {
            call_id,
            room_id,
            session_generation,
            revision,
            tracks,
        } => {
            let Some(leg) = socket_sfu_leg(call_generations, call_id, room_id, tx) else {
                return Ok(());
            };
            super::super::sfu::handle_subscribe(
                state,
                pid,
                super::super::sfu::SubscribeRequest {
                    leg,
                    session_generation,
                    revision,
                    tracks,
                },
                tx,
            )
            .await?;
        }
        _ => anyhow::bail!("not a call frame"),
    }
    Ok(())
}

fn socket_sfu_leg(
    generations: &HashMap<CallId, i64>,
    call_id: CallId,
    room_id: RoomId,
    tx: &mpsc::Sender<Message>,
) -> Option<SocketLeg> {
    let Some(&generation) = generations.get(&call_id) else {
        sfu::missing_socket_leg(tx);
        return None;
    };
    Some(SocketLeg {
        call_id,
        room_id,
        generation,
    })
}
