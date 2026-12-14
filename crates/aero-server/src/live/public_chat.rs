use super::{normalized_chat_body, LiveService, ParticipantId, Result, Ulid};
use aero_storage::live::public_chat::{
    PublicChatPostError, PublicStreamChatHistory, PublicStreamChatPage, PublicStreamChatReceipt,
};
use uuid::Uuid;

impl LiveService {
    pub(crate) async fn public_stream_status(
        &self,
        stream: Ulid,
        actor: ParticipantId,
    ) -> Result<String> {
        self.live.public_stream_status(stream, actor).await
    }

    pub(crate) async fn public_chat_page(
        &self,
        stream: Ulid,
        actor: ParticipantId,
        after: Option<i64>,
        limit: i64,
    ) -> Result<PublicStreamChatPage> {
        self.live
            .public_chat_page(stream, actor, after, limit)
            .await
    }

    pub(crate) async fn public_chat_history(
        &self,
        stream: Ulid,
        actor: ParticipantId,
        before: i64,
        limit: i64,
    ) -> Result<PublicStreamChatHistory> {
        self.live
            .public_chat_history(stream, actor, before, limit)
            .await
    }

    pub(crate) async fn post_public_chat(
        &self,
        stream: Ulid,
        actor: ParticipantId,
        request: Uuid,
        body: &str,
    ) -> Result<PublicStreamChatReceipt, PublicChatPostError> {
        let body = normalized_chat_body(body)?;
        self.live
            .post_public_chat(stream, actor, request, body, self.check_chat_content(body))
            .await
    }
}
