//! Group-call admission and generation-owned routing.

use aero_common::{CallId, CallKind, CallMode, CallSession, ParticipantId, RoomId};
use aero_live_webrtc::{CallTopology, PeerRole};
use tracing::{instrument, warn};

use super::{max_mesh_participants, CallOrchestrator, GroupJoin, OrchestratorError, Result};

impl CallOrchestrator {
    /// Join a group call (SFU mode). Returns the participants already in the
    /// call on this node (for mesh-offer setup, excluding the joiner) plus the
    /// cross-node bridge intent (see [`GroupJoin`]).
    ///
    /// Registers the participant as a bidirectional SFU peer if an
    /// [`SfuRouter`] is attached, and in the cluster registry if a
    /// [`CallRouteStore`] is attached (best-effort: a registry failure
    /// degrades to [`CallTopology::ServeLocal`] rather than failing the join).
    ///
    /// ## Full-mesh capacity guard (P1-4)
    ///
    /// This is the single authoritative admission point for the mesh. Before
    /// the joiner is added to the SFU roster, the call's current member count
    /// is checked against [`max_mesh_participants`]. A member already on the
    /// roster (a *reconnect* — same [`ParticipantId`]) is **always** re-admitted
    /// (idempotent, never counted twice). A genuinely new member is rejected
    /// with [`OrchestratorError::CallFull`] when the roster is already at the
    /// cap, so the N+1ᵗʰ peer never enters the mesh and never drags the call
    /// down for everyone already in it.
    ///
    /// # Errors
    ///
    /// - [`OrchestratorError::CallFull`] if admitting this *new* participant
    ///   would exceed [`max_mesh_participants`].
    /// - [`OrchestratorError::Db`] if the DB session creation fails.
    #[instrument(skip(self))]
    pub async fn join_group_call(
        &self,
        call_id: CallId,
        room: RoomId,
        participant: ParticipantId,
        kind: CallKind,
    ) -> Result<GroupJoin> {
        self.join_group_call_scoped(
            call_id,
            room,
            participant,
            kind,
            aero_storage::call::GroupJoinScope::Legacy,
        )
        .await
    }

    pub async fn join_group_call_scoped(
        &self,
        call_id: CallId,
        room: RoomId,
        participant: ParticipantId,
        kind: CallKind,
        scope: aero_storage::call::GroupJoinScope,
    ) -> Result<GroupJoin> {
        use aero_storage::call::GroupJoinScope;
        // Resolve the canonical row before touching any live topology. If two
        // creators race on the same id, only a conflict that can be re-read as
        // the same active SFU call is accepted; a blanket 23505 success would
        // let a caller attach an arbitrary room to somebody else's call id.
        let (call, initial_generation) = match (self.calls.get(call_id).await?, scope) {
            (Some(_), GroupJoinScope::New(_)) => {
                return Err(OrchestratorError::Conflict(
                    "group call id already exists".into(),
                ))
            }
            (Some(call), _) => (call, None),
            (None, GroupJoinScope::Existing(_)) => {
                return Err(OrchestratorError::NotFound(format!("call {call_id}")))
            }
            (None, GroupJoinScope::New(socket)) => {
                let (call, generation) = self
                    .calls
                    .start_room_sfu_authorized(participant, room, call_id, kind, socket)
                    .await?;
                (call, Some(generation))
            }
            (None, GroupJoinScope::Legacy) => (
                self.calls
                    .start_group_authorized(call_id, room, participant, kind)
                    .await?,
                None,
            ),
        };
        validate_group_call(&call, room, kind)?;

        // Full-mesh admission control: reject a *new* member that would push the
        // call past the mesh-saturation ceiling, but never reject a reconnect of
        // a member already on the roster (dedup by ParticipantId). Only the SFU
        // roster gives a per-call member count; with no SFU attached there is no
        // mesh to saturate here, so the guard is a no-op (server-side roster
        // owns admission in that configuration).
        let existing_peers = if let Some(sfu) = &self.sfu {
            let roster = sfu.participants(call_id);
            if Self::cap_rejects(&roster, &participant) {
                warn!(
                    %call_id,
                    current = roster.len(),
                    cap = max_mesh_participants(),
                    "rejecting group-call join: full-mesh participant ceiling reached"
                );
                return Err(OrchestratorError::CallFull(max_mesh_participants()));
            }
            roster.into_iter().filter(|p| *p != participant).collect()
        } else {
            Vec::new()
        };

        // Persist the active leg before exposing it through any live topology.
        // The conditional upsert refuses an already-ended call; a canonical
        // re-read disambiguates that case from an idempotent reconnect.
        let leg_generation = if let Some(generation) = initial_generation {
            generation
        } else {
            let (before_mutation, generation) = self
                .calls
                .join_participant_authorized_generation_scoped(
                    call_id,
                    participant,
                    room,
                    kind,
                    scope,
                )
                .await?;
            validate_group_call(&before_mutation, room, kind)?;
            generation
        };

        let topology = match self
            .register_and_decide(call_id, participant, leg_generation)
            .await
        {
            Ok(topology) => topology,
            Err(error) => {
                if let Err(rollback) = self
                    .calls
                    .retire_group_leg(call_id, participant, leg_generation)
                    .await
                {
                    warn!(?rollback, %call_id, %participant, "failed to retire group call leg after route conflict");
                }
                return Err(error);
            }
        };
        self.local_leg_generations
            .write()
            .await
            .insert((call_id, participant), leg_generation);

        // Capacity check passed — add to the SFU router (idempotent for a
        // reconnect: re-inserting the same key just refreshes the role).
        if let Some(sfu) = &self.sfu {
            sfu.add_peer(call_id, participant, PeerRole::Bidirectional);
        }

        // `end_call` can race the awaits above (including from another node).
        // Re-read after every live mutation. If the canonical row changed or
        // ended, reliably remove the local peer and best-effort unregister its
        // cross-node route before the server is allowed to touch Hub/Redis.
        let post_mutation = self.calls.get(call_id).await;
        let post_error = match post_mutation {
            Ok(Some(call)) => validate_group_call(&call, room, kind).err(),
            Ok(None) => Some(OrchestratorError::NotFound(format!("call {call_id}"))),
            Err(error) => Some(OrchestratorError::Db(error)),
        };
        if let Some(error) = post_error {
            if let Err(rollback_error) = self.leave_group_call(call_id, participant).await {
                warn!(
                    ?rollback_error,
                    %call_id,
                    %participant,
                    "failed to persist group-call join rollback"
                );
            }
            return Err(error);
        }

        Ok(GroupJoin {
            existing_peers,
            topology,
            leg_generation,
        })
    }

    /// Register `participant` in the cross-node registry and decide this
    /// node's bridge intent. Best-effort: with no registry attached, or on any
    /// registry error, the answer is [`CallTopology::ServeLocal`] — the call
    /// still works exactly as single-node.
    pub(super) async fn register_and_decide(
        &self,
        call_id: CallId,
        participant: ParticipantId,
        leg_generation: i64,
    ) -> Result<CallTopology> {
        let Some(routes) = &self.routes else {
            return Ok(CallTopology::ServeLocal);
        };
        match routes
            .store
            .register_participant_generation(call_id, participant, &routes.node_url, leg_generation)
            .await
        {
            Ok(true) => {}
            Ok(false) => {
                return Err(OrchestratorError::Conflict(
                    "a newer call participant incarnation is already routed".into(),
                ));
            }
            Err(e) => {
                warn!(error = ?e, %call_id, "call-route registration failed; serving locally");
                return Ok(CallTopology::ServeLocal);
            }
        }
        Ok(self
            .current_topology(call_id)
            .await
            .unwrap_or(CallTopology::ServeLocal))
    }
}

pub(super) fn validate_group_call(call: &CallSession, room: RoomId, kind: CallKind) -> Result<()> {
    if call.room_id != room {
        return Err(OrchestratorError::Forbidden(
            "call does not belong to the claimed room".into(),
        ));
    }
    if call.mode != CallMode::Sfu {
        return Err(OrchestratorError::Forbidden(
            "group join requires an SFU call".into(),
        ));
    }
    if call.kind != kind {
        return Err(OrchestratorError::Forbidden(
            "call kind does not match the canonical call".into(),
        ));
    }
    if call.ended_at.is_some() {
        return Err(OrchestratorError::Forbidden(
            "cannot join an ended call".into(),
        ));
    }
    Ok(())
}
