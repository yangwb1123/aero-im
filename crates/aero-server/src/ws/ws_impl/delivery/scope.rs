//! Scope selected from verified claims plus proven cache credentials, never ACK fields.
use crate::state::AppState;
use aero_common::{MessageId, ParticipantId, RoomId, SessionId};
use aero_storage::{
    DeliveryAdvance, DeliveryCacheContext, DeliveryCacheRepo, DeliveryCursor,
    DeliveryEligibilityCertificate, SessionDeliveryCursorRepo, SessionDeliveryScope,
};
use serde::Deserialize;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(in super::super) enum CursorScopeParam {
    Session,
    Cache,
}

#[derive(Debug, Clone, Copy)]
pub(in super::super) enum DeliveryScope {
    Participant,
    Session(SessionDeliveryScope),
    CachePending(SessionDeliveryScope),
    Cache(DeliveryCacheContext),
}
impl DeliveryScope {
    pub(in super::super) fn requires_certificate(self) -> bool {
        !matches!(self, Self::Participant)
    }
    pub(in super::super) fn session(self) -> Option<SessionDeliveryScope> {
        match self {
            Self::Session(s) | Self::CachePending(s) => Some(s),
            Self::Participant | Self::Cache(_) => None, // only pending/session needs the initial wire scope
        }
    }
    fn check_participant(self, participant: ParticipantId) -> Result<(), sqlx::Error> {
        let actor = match self {
            Self::Participant => participant,
            Self::Session(s) | Self::CachePending(s) => s.participant_id,
            Self::Cache(c) => c.participant(),
        };
        if actor != participant {
            return Err(sqlx::Error::Protocol(
                "delivery scope participant mismatch".into(),
            ));
        }
        Ok(())
    }
    pub(in super::super) fn authenticated(
        participant_id: ParticipantId,
        session_id: Option<SessionId>,
        access_exp: u64,
    ) -> aero_common::Result<Self> {
        let session_id = session_id.ok_or_else(|| {
            aero_common::Error::Unauthorized("session cursor requires a login session".into())
        })?;
        let access_expires_at = i64::try_from(access_exp)
            .ok()
            .and_then(|exp| time::OffsetDateTime::from_unix_timestamp(exp).ok())
            .ok_or_else(|| aero_common::Error::Unauthorized("invalid access expiry".into()))?;
        Ok(Self::Session(SessionDeliveryScope {
            participant_id,
            session_id,
            access_expires_at,
        }))
    }
    pub(in super::super) async fn cursors_for(
        self,
        state: &AppState,
        participant: ParticipantId,
    ) -> Result<Vec<DeliveryCursor>, sqlx::Error> {
        self.check_participant(participant)?;
        match self {
            Self::Participant => state.delivery_cursors.cursors_for(participant).await,
            Self::Session(scope) => {
                SessionDeliveryCursorRepo::new(state.pg.clone())
                    .cursors_for(scope)
                    .await
            }
            Self::Cache(context) => {
                DeliveryCacheRepo::new(state.pg.clone())
                    .cursors_for(context)
                    .await
            }
            Self::CachePending(_) => {
                Err(sqlx::Error::Protocol("cache negotiation required".into()))
            }
        }
    }
    pub(in super::super) async fn get(
        self,
        state: &AppState,
        participant: ParticipantId,
        room: RoomId,
    ) -> Result<Option<DeliveryCursor>, sqlx::Error> {
        self.check_participant(participant)?;
        match self {
            Self::Participant => state.delivery_cursors.get(participant, room).await,
            Self::Session(scope) => {
                SessionDeliveryCursorRepo::new(state.pg.clone())
                    .get(scope, room)
                    .await
            }
            Self::Cache(context) => {
                DeliveryCacheRepo::new(state.pg.clone())
                    .get(context, room)
                    .await
            }
            Self::CachePending(_) => {
                Err(sqlx::Error::Protocol("cache negotiation required".into()))
            }
        }
    }
    pub(in super::super) async fn advance(
        self,
        state: &AppState,
        participant: ParticipantId,
        ack: super::DeliveryAck,
        ordinal: i64,
        certificate: Option<&DeliveryEligibilityCertificate>,
    ) -> Result<DeliveryAdvance, sqlx::Error> {
        self.check_participant(participant)?;
        if let Self::Participant = self {
            return state
                .delivery_cursors
                .advance(participant, ack.room, ack.message, ordinal, ack.seq)
                .await
                .map(|advanced| {
                    if advanced {
                        DeliveryAdvance::Advanced
                    } else {
                        DeliveryAdvance::NoChange
                    }
                });
        }
        let certificate = certificate.ok_or_else(|| {
            sqlx::Error::Protocol("scoped ACK requires replay certificate".into())
        })?;
        match self {
            Self::Session(scope) => {
                SessionDeliveryCursorRepo::new(state.pg.clone())
                    .advance(scope, certificate, ack.room, ack.message, ordinal, ack.seq)
                    .await
            }
            Self::Cache(context) => {
                DeliveryCacheRepo::new(state.pg.clone())
                    .advance(
                        context,
                        certificate,
                        ack.room,
                        ack.message,
                        ordinal,
                        ack.seq,
                    )
                    .await
            }
            _ => Err(sqlx::Error::Protocol("cache negotiation required".into())),
        }
    }
}
#[derive(Clone, Copy)]
pub(in super::super) struct DeliveryAck {
    pub room: RoomId,
    pub message: MessageId,
    pub ordinal: Option<i64>,
    pub seq: i64,
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn session_scope_requires_verified_binding_and_rejects_cross_actor_reuse() {
        let actor = ParticipantId::new();
        let session = SessionId::new();
        assert!(DeliveryScope::authenticated(actor, None, 100).is_err());
        assert!(DeliveryScope::authenticated(actor, Some(session), u64::MAX).is_err());
        let scope = DeliveryScope::authenticated(actor, Some(session), 100).unwrap();
        assert!(scope.check_participant(actor).is_ok());
        assert!(scope.check_participant(ParticipantId::new()).is_err());
        let DeliveryScope::Session(bound) = scope else {
            panic!("session binding")
        };
        assert_eq!(bound.session_id, session);
        assert_eq!(bound.participant_id, actor);
        assert!(scope.requires_certificate());
        assert!(DeliveryScope::CachePending(bound).requires_certificate());
    }
}
