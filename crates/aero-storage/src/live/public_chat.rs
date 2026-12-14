//! Primary read and commit boundaries for public live chat.

use super::{ChatRow, LiveRepo};
use crate::stream_chat_settings::MAX_SLOW_MODE_SECS;
use aero_common::{Error, ParticipantId, Result, StreamChatLine};
use serde::Serialize;
use sqlx::{Postgres, Transaction};
use time::{Duration, OffsetDateTime};
use ulid::Ulid;
use uuid::Uuid;

const MAX_CHAT_BYTES: usize = 500;
pub const MAX_PUBLIC_CHAT_PAGE: i64 = 50;
const PUBLIC_CHAT_BURST: u8 = 5;
const PUBLIC_CHAT_WINDOW: Duration = Duration::seconds(10);

pub fn normalized_chat_body(body: &str) -> Result<&str> {
    let body = body.trim();
    if body.is_empty() {
        return Err(Error::Invalid("empty chat".into()));
    }
    if body.contains('\0') {
        return Err(Error::Invalid("chat contains a NUL character".into()));
    }
    if body.len() > MAX_CHAT_BYTES {
        return Err(Error::Invalid(format!(
            "chat exceeds {MAX_CHAT_BYTES} bytes"
        )));
    }
    Ok(body)
}

#[derive(Serialize)]
pub struct PublicStreamChatLine {
    /// Use a string so a browser never rounds the database's keyset cursor.
    pub ordinal: String,
    #[serde(flatten)]
    pub line: StreamChatLine,
}

#[derive(Serialize)]
pub struct PublicStreamChatPage {
    pub stream_id: Ulid,
    pub status: String,
    pub lines: Vec<PublicStreamChatLine>,
    pub next_after: Option<String>,
}

#[derive(Serialize)]
pub struct PublicStreamChatHistory {
    pub stream_id: Ulid,
    pub lines: Vec<PublicStreamChatLine>,
    pub next_before: Option<String>,
}

#[derive(Serialize)]
pub struct PublicStreamChatReceipt {
    pub stream_id: Ulid,
    pub status: String,
    pub line: PublicStreamChatLine,
}

/// A failed public chat post, with a dedicated slow-mode refusal.
#[derive(Debug, thiserror::Error)]
pub enum PublicChatPostError {
    #[error(transparent)]
    Other(#[from] Error),
    #[error("forbidden: slow mode: wait {interval_secs}s between messages")]
    SlowMode {
        interval_secs: i32,
        retry_after_secs: i64,
    },
}

impl From<sqlx::Error> for PublicChatPostError {
    fn from(error: sqlx::Error) -> Self {
        Self::Other(error.into())
    }
}

#[derive(sqlx::FromRow)]
struct PublicChatRow {
    #[sqlx(flatten)]
    line: ChatRow,
    public_ordinal: i64,
}

impl From<PublicChatRow> for PublicStreamChatLine {
    fn from(row: PublicChatRow) -> Self {
        Self {
            ordinal: row.public_ordinal.to_string(),
            line: row.line.into(),
        }
    }
}

struct PublicChatScope {
    owner_id: Uuid,
    status: String,
    sender_name: String,
}

#[derive(Clone, Copy)]
enum ChatAccess {
    Read,
    Write,
}

const CHAT_PROJECTION: &str =
    "SELECT c.id, c.stream_id, c.sender_id, p.display_name AS sender_name,
          c.body, c.is_subscriber, c.created_at, c.public_ordinal
     FROM stream_chat c JOIN participants p ON p.id = c.sender_id";

impl LiveRepo {
    pub async fn public_stream_status(
        &self,
        stream_id: Ulid,
        actor: ParticipantId,
    ) -> Result<String> {
        let mut tx = self.pool.begin().await?;
        let scope = lock_public_chat_scope(
            &mut tx,
            Uuid::from_u128(stream_id.0),
            actor,
            ChatAccess::Read,
        )
        .await?;
        tx.commit().await?;
        Ok(scope.status)
    }

    pub async fn public_chat_page(
        &self,
        stream_id: Ulid,
        actor: ParticipantId,
        after: Option<i64>,
        limit: i64,
    ) -> Result<PublicStreamChatPage> {
        let stream = Uuid::from_u128(stream_id.0);
        let mut tx = self.pool.begin().await?;
        let scope = lock_public_chat_scope(&mut tx, stream, actor, ChatAccess::Read).await?;
        let limit = limit.clamp(1, MAX_PUBLIC_CHAT_PAGE);
        let rows = if let Some(after) = after {
            sqlx::query_as::<_, PublicChatRow>(&format!(
                "{CHAT_PROJECTION} WHERE c.stream_id = $1 AND c.public_ordinal > $2
                 ORDER BY c.public_ordinal ASC LIMIT $3"
            ))
            .bind(stream)
            .bind(after)
            .bind(limit)
            .fetch_all(&mut *tx)
            .await?
        } else {
            let mut tail = sqlx::query_as::<_, PublicChatRow>(&format!(
                "{CHAT_PROJECTION} WHERE c.stream_id = $1 AND c.public_ordinal IS NOT NULL
                 ORDER BY c.public_ordinal DESC LIMIT $2"
            ))
            .bind(stream)
            .bind(limit)
            .fetch_all(&mut *tx)
            .await?;
            tail.reverse();
            tail
        };
        tx.commit().await?;
        let next_after = rows
            .last()
            .map(|row| row.public_ordinal)
            .or(after)
            .map(|value| value.to_string());
        Ok(PublicStreamChatPage {
            stream_id,
            status: scope.status,
            lines: rows.into_iter().map(PublicStreamChatLine::from).collect(),
            next_after,
        })
    }

    pub async fn public_chat_history(
        &self,
        stream_id: Ulid,
        actor: ParticipantId,
        before: i64,
        limit: i64,
    ) -> Result<PublicStreamChatHistory> {
        let stream = Uuid::from_u128(stream_id.0);
        let mut tx = self.pool.begin().await?;
        lock_public_chat_scope(&mut tx, stream, actor, ChatAccess::Read).await?;
        let limit = limit.clamp(1, MAX_PUBLIC_CHAT_PAGE);
        let mut rows = sqlx::query_as::<_, PublicChatRow>(&format!(
            "{CHAT_PROJECTION} WHERE c.stream_id = $1 AND c.public_ordinal < $2
             ORDER BY c.public_ordinal DESC LIMIT $3"
        ))
        .bind(stream)
        .bind(before)
        .bind(limit + 1)
        .fetch_all(&mut *tx)
        .await?;
        tx.commit().await?;

        let limit = usize::try_from(limit).expect("the bounded chat page limit fits in usize");
        let has_older = rows.len() > limit;
        rows.truncate(limit);
        rows.reverse();
        let next_before = if has_older {
            rows.first().map(|row| row.public_ordinal.to_string())
        } else {
            None
        };
        Ok(PublicStreamChatHistory {
            stream_id,
            lines: rows.into_iter().map(PublicStreamChatLine::from).collect(),
            next_before,
        })
    }

    pub async fn post_public_chat(
        &self,
        stream_id: Ulid,
        actor: ParticipantId,
        request_id: Uuid,
        body: &str,
        content_check: Result<()>,
    ) -> Result<PublicStreamChatReceipt, PublicChatPostError> {
        let body = normalized_chat_body(body)?;
        let stream = Uuid::from_u128(stream_id.0);
        let mut tx = self.pool.begin().await?;
        let scope = lock_public_chat_scope(&mut tx, stream, actor, ChatAccess::Write).await?;
        let existing = sqlx::query_as::<_, PublicChatRow>(&format!(
            "{CHAT_PROJECTION} WHERE c.stream_id = $1 AND c.sender_id = $2 AND c.public_request_id = $3"
        ))
        .bind(stream).bind(actor.to_uuid()).bind(request_id).fetch_optional(&mut *tx).await?;
        if let Some(existing) = existing {
            if existing.line.body != body {
                return Err(Error::Conflict(
                    "chat request already used with different text".into(),
                )
                .into());
            }
            tx.commit().await?;
            return Ok(PublicStreamChatReceipt {
                stream_id,
                status: scope.status,
                line: existing.into(),
            });
        }
        if scope.status != "live" {
            return Err(Error::Conflict("stream is not live".into()).into());
        }
        content_check?;
        let (is_subscriber, created_at) =
            authorize_public_post(&mut tx, stream, actor, scope.owner_id).await?;
        let ordinal: i64 = sqlx::query_scalar(
            "UPDATE streams SET last_public_chat_ordinal = last_public_chat_ordinal + 1
             WHERE id = $1 RETURNING last_public_chat_ordinal",
        )
        .bind(stream)
        .fetch_one(&mut *tx)
        .await?;
        let id = Ulid::new();
        sqlx::query("INSERT INTO stream_chat
                       (id,stream_id,sender_id,body,is_subscriber,created_at,public_ordinal,public_request_id)
                      VALUES ($1,$2,$3,$4,$5,$6,$7,$8)")
            .bind(Uuid::from_u128(id.0)).bind(stream).bind(actor.to_uuid()).bind(body)
            .bind(is_subscriber).bind(created_at).bind(ordinal).bind(request_id).execute(&mut *tx).await?;
        tx.commit().await?;
        Ok(PublicStreamChatReceipt {
            stream_id,
            status: scope.status,
            line: PublicStreamChatLine {
                ordinal: ordinal.to_string(),
                line: StreamChatLine {
                    id,
                    stream_id,
                    sender_id: actor,
                    sender_name: scope.sender_name,
                    body: body.to_owned(),
                    is_subscriber,
                    created_at,
                },
            },
        })
    }
}

async fn lock_public_chat_scope(
    tx: &mut Transaction<'_, Postgres>,
    stream: Uuid,
    actor: ParticipantId,
    access: ChatAccess,
) -> Result<PublicChatScope> {
    // Unbound stream operations take the actor identity fence before the
    // canonical stream row. Filter bound streams in the locking query itself.
    let sender_name = sqlx::query_scalar::<_, String>(
        "SELECT display_name FROM participants WHERE id = $1 AND deleted_at IS NULL FOR SHARE",
    )
    .bind(actor.to_uuid())
    .fetch_optional(&mut **tx)
    .await?
    .ok_or_else(|| Error::Forbidden("stream viewer identity is inactive".into()))?;
    let query = match access {
        ChatAccess::Read => {
            "SELECT owner_id,status FROM streams WHERE id = $1 AND room_id IS NULL FOR SHARE"
        }
        ChatAccess::Write => {
            "SELECT owner_id,status FROM streams WHERE id = $1 AND room_id IS NULL FOR UPDATE"
        }
    };
    let (owner_id, status) = sqlx::query_as::<_, (Uuid, String)>(query)
        .bind(stream)
        .fetch_optional(&mut **tx)
        .await?
        .ok_or_else(|| Error::NotFound("public live stream".into()))?;
    Ok(PublicChatScope {
        owner_id,
        status,
        sender_name,
    })
}

#[derive(sqlx::FromRow)]
struct ChatPolicy {
    banned: bool,
    follower_only: bool,
    subscriber_only: bool,
    slow_mode_secs: i32,
}

async fn authorize_public_post(
    tx: &mut Transaction<'_, Postgres>,
    stream: Uuid,
    actor: ParticipantId,
    owner: Uuid,
) -> Result<(bool, OffsetDateTime), PublicChatPostError> {
    let actor = actor.to_uuid();
    // Official bans and settings writes serialize on the canonical stream
    // row. Expiring bans use the current database clock, even after lock wait.
    let policy = sqlx::query_as::<_, ChatPolicy>(
        "SELECT EXISTS(SELECT 1 FROM stream_bans b WHERE b.stream_id = s.id AND b.participant_id = $2
                           AND (b.until IS NULL OR b.until > clock_timestamp())) AS banned,
                COALESCE(settings.follower_only, false) AS follower_only,
                COALESCE(settings.subscriber_only, false) AS subscriber_only,
                COALESCE(settings.slow_mode_secs, 0) AS slow_mode_secs
           FROM streams s LEFT JOIN stream_chat_settings settings ON settings.stream_id = s.id
          WHERE s.id = $1",
    )
    .bind(stream).bind(actor).fetch_one(&mut **tx).await?;
    if policy.banned {
        return Err(Error::Forbidden("banned from this stream's chat".into()).into());
    }
    let is_subscriber = if actor == owner {
        false
    } else {
        if policy.follower_only {
            let follows = sqlx::query_scalar::<_, bool>(
                "SELECT true FROM stream_follows WHERE follower_id = $1 AND streamer_id = $2 FOR SHARE",
            )
            .bind(actor).bind(owner).fetch_optional(&mut **tx).await?.is_some();
            if !follows {
                return Err(
                    Error::Forbidden("followers only: follow the creator to chat".into()).into(),
                );
            }
        }
        let subscribed = sqlx::query_scalar::<_, bool>(
            "SELECT true FROM creator_subscriptions
              WHERE creator_id = $1 AND subscriber_id = $2 AND active = true FOR SHARE",
        )
        .bind(owner)
        .bind(actor)
        .fetch_optional(&mut **tx)
        .await?
        .is_some();
        if policy.subscriber_only && !subscribed {
            return Err(Error::Forbidden(
                "subscribers only: subscribe to the creator to chat".into(),
            )
            .into());
        }
        subscribed
    };
    let now: OffsetDateTime = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&mut **tx)
        .await?;
    let latest = sqlx::query_scalar::<_, OffsetDateTime>(
        "SELECT created_at FROM stream_chat WHERE stream_id = $1 AND sender_id = $2
          ORDER BY created_at DESC LIMIT $3",
    )
    .bind(stream)
    .bind(actor)
    .bind(i64::from(PUBLIC_CHAT_BURST))
    .fetch_all(&mut **tx)
    .await?;
    if actor != owner {
        if let Some(retry_after_secs) =
            slow_mode_wait_secs(latest.first().copied(), now, policy.slow_mode_secs)
        {
            return Err(PublicChatPostError::SlowMode {
                interval_secs: policy.slow_mode_secs,
                retry_after_secs,
            });
        }
    }
    if latest
        .get(usize::from(PUBLIC_CHAT_BURST) - 1)
        .is_some_and(|oldest| *oldest > now - PUBLIC_CHAT_WINDOW)
    {
        return Err(Error::RateLimited.into());
    }
    Ok((is_subscriber, now))
}

fn slow_mode_wait_secs(
    latest: Option<OffsetDateTime>,
    now: OffsetDateTime,
    interval_secs: i32,
) -> Option<i64> {
    let remaining = Duration::seconds(i64::from(interval_secs)) - (now - latest?);
    if interval_secs <= 0 || remaining <= Duration::ZERO {
        return None;
    }
    let seconds = remaining.whole_seconds() + i64::from(remaining.subsec_nanoseconds() != 0);
    Some(seconds.min(i64::from(interval_secs.min(MAX_SLOW_MODE_SECS))))
}

#[cfg(test)]
mod tests;
