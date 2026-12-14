//! Shared keyset for task and poll history.

use aero_common::{Error, RoomId};
use serde::Serialize;
use sqlx::{Postgres, QueryBuilder};
use time::{format_description::well_known::Rfc3339, OffsetDateTime};
use ulid::Ulid;

const DEFAULT_PAGE_SIZE: u32 = 50;
const MAX_PAGE_SIZE: u32 = 100;
const MAX_CURSOR_BYTES: usize = 100;

pub struct RoomHistoryRequest {
    limit: u32,
    before: Option<(OffsetDateTime, uuid::Uuid)>,
}

#[derive(Debug, Serialize)]
pub struct RoomHistoryPage<T> {
    pub room_id: RoomId,
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

impl RoomHistoryRequest {
    /// Parse an optional exclusive keyset while keeping the database's full
    /// timestamp precision. Clients should pass the returned cursor unchanged.
    pub fn parse(limit: Option<u32>, before: Option<&str>) -> aero_common::Result<Self> {
        let limit = limit.unwrap_or(DEFAULT_PAGE_SIZE);
        if !(1..=MAX_PAGE_SIZE).contains(&limit) {
            return Err(Error::Invalid(format!("limit must be 1–{MAX_PAGE_SIZE}")));
        }
        let before = before.map(parse_cursor).transpose()?;
        Ok(Self { limit, before })
    }

    pub(crate) fn append_keyset(&self, query: &mut QueryBuilder<'_, Postgres>) {
        if let Some((timestamp, id)) = self.before {
            query
                .push(" AND (created_at, id) < (")
                .push_bind(timestamp)
                .push(", ")
                .push_bind(id)
                .push(")");
        }
        query
            .push(" ORDER BY created_at DESC, id DESC LIMIT ")
            .push_bind(i64::from(self.limit) + 1);
    }

    pub(crate) fn finish<T>(
        &self,
        room_id: RoomId,
        mut items: Vec<T>,
        key: impl FnOnce(&T) -> (OffsetDateTime, Ulid),
    ) -> aero_common::Result<RoomHistoryPage<T>> {
        let limit = self.limit as usize;
        let has_more = items.len() > limit;
        items.truncate(limit);
        let next_cursor = if has_more {
            items.last().map(key).map(encode_cursor).transpose()?
        } else {
            None
        };
        Ok(RoomHistoryPage {
            room_id,
            items,
            next_cursor,
        })
    }
}

pub(crate) fn parse_cursor(raw: &str) -> aero_common::Result<(OffsetDateTime, uuid::Uuid)> {
    let invalid = || Error::Invalid("invalid room history cursor".into());
    if raw.len() > MAX_CURSOR_BYTES {
        return Err(invalid());
    }
    let (date, raw_id) = raw.split_once('|').ok_or_else(invalid)?;
    let timestamp = OffsetDateTime::parse(date, &Rfc3339).map_err(|_| invalid())?;
    let id: Ulid = raw_id.parse().map_err(|_| invalid())?;
    if id.to_string() != raw_id {
        return Err(invalid());
    }
    Ok((timestamp, uuid::Uuid::from_u128(id.0)))
}

pub(crate) fn encode_cursor(
    (timestamp, id): (OffsetDateTime, Ulid),
) -> aero_common::Result<String> {
    let date = timestamp.format(&Rfc3339).map_err(anyhow::Error::from)?;
    Ok(format!("{date}|{id}"))
}

#[cfg(test)]
mod tests;
