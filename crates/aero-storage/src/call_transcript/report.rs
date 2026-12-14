use super::CallTranscriptRepo;
use crate::collaboration_history::{encode_cursor, parse_cursor};
use aero_common::{CallId, Error, ParticipantId, RoomId};
use serde::Serialize;
use sqlx::{Postgres, QueryBuilder};
use time::OffsetDateTime;
use ulid::Ulid;
use uuid::Uuid;

const REPORT_PAGE_SIZE: u16 = 40;
const LINE_CHARS: i32 = 1024;
const RECAP_CHARS: i32 = 8192;

#[derive(Debug, Serialize)]
pub struct CallReport {
    pub room_id: RoomId,
    pub call_id: CallId,
    pub lines: Vec<ReportLine>,
    pub recap: Option<String>,
    pub recap_truncated: bool,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct ReportLine {
    pub id: Ulid,
    pub speaker_id: ParticipantId,
    pub text: String,
    pub text_truncated: bool,
    #[serde(with = "time::serde::rfc3339")]
    pub created_at: OffsetDateTime,
}

#[derive(sqlx::FromRow)]
struct ReportRow {
    id: Uuid,
    speaker_id: Uuid,
    text: String,
    text_truncated: bool,
    created_at: OffsetDateTime,
}

impl From<ReportRow> for ReportLine {
    fn from(row: ReportRow) -> Self {
        Self {
            id: Ulid(row.id.as_u128()),
            speaker_id: ParticipantId::from_uuid(row.speaker_id),
            text: row.text,
            text_truncated: row.text_truncated,
            created_at: row.created_at,
        }
    }
}

impl CallTranscriptRepo {
    /// Read one chronological report page from an ended call. Lock current
    /// room eligibility before checking the exact call/room pair on primary.
    pub async fn report_authorized(
        &self,
        actor: ParticipantId,
        room: RoomId,
        call: CallId,
        after: Option<&str>,
    ) -> aero_common::Result<CallReport> {
        let after = after.map(parse_cursor).transpose()?;
        let mut tx = self.pool.begin().await?;
        crate::draft::lock_effective_room_access_in_tx(&mut tx, actor, room).await?;
        let (ended, recap, recap_truncated) = sqlx::query_as::<_, (bool, Option<String>, bool)>(
            "SELECT ended_at IS NOT NULL, left(recap, $3), COALESCE(char_length(recap) > $3, FALSE)
               FROM call_sessions WHERE room_id = $1 AND id = $2 FOR SHARE",
        )
        .bind(room.to_uuid())
        .bind(call.to_uuid())
        .bind(RECAP_CHARS)
        .fetch_optional(&mut *tx)
        .await?
        .ok_or_else(|| Error::NotFound("call in this room".into()))?;
        if !ended {
            return Err(Error::Conflict("call is still active".into()));
        }

        let mut query = QueryBuilder::<Postgres>::new("SELECT id, speaker_id, left(text, ");
        query
            .push_bind(LINE_CHARS)
            .push(") AS text, char_length(text) > ")
            .push_bind(LINE_CHARS)
            .push(" AS text_truncated, created_at FROM call_transcripts WHERE call_id = ")
            .push_bind(call.to_uuid());
        if let Some((date, id)) = after {
            query
                .push(" AND (created_at, id) > (")
                .push_bind(date)
                .push(", ")
                .push_bind(id)
                .push(")");
        }
        query
            .push(" ORDER BY created_at, id LIMIT ")
            .push_bind(i64::from(REPORT_PAGE_SIZE) + 1);
        let mut lines: Vec<_> = query
            .build_query_as::<ReportRow>()
            .fetch_all(&mut *tx)
            .await?
            .into_iter()
            .map(ReportLine::from)
            .collect();
        let page_size = usize::from(REPORT_PAGE_SIZE);
        let has_next = lines.len() > page_size;
        lines.truncate(page_size);
        let next_cursor = if has_next {
            lines
                .last()
                .map(|line| encode_cursor((line.created_at, line.id)))
                .transpose()?
        } else {
            None
        };
        tx.commit().await?;
        Ok(CallReport {
            room_id: room,
            call_id: call,
            lines,
            recap,
            recap_truncated,
            next_cursor,
        })
    }
}
