//! Exact socket-watch leases for the public live viewer, isolated from V1.

use aero_common::ParticipantId;
use fred::prelude::{ClientLike, RedisClient};
use fred::types::CustomCommand;
use futures::future::try_join_all;
use std::time::Duration;
use ulid::Ulid;
use uuid::Uuid;

pub const PUBLIC_VIEW_LEASE: Duration = Duration::from_secs(30);
const SHARDS: u8 = 32;
const SAMPLE_TTL_MS: u64 = 3_000;
const SAMPLE_CLAIM_MS: u64 = 4_000;

// Each account stores the deadline of its latest surviving watch. Both keys
// share one cluster slot. A delayed renewal of a removed watch cannot add it.
const UPDATE_LEASE: &str = r"
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local op, actor, watch = ARGV[1], ARGV[2], ARGV[3]
local lease = tonumber(ARGV[4])
redis.call('ZREMRANGEBYSCORE', KEYS[2], '-inf', now)
local applied = 0
if op == 'join' then
  redis.call('ZADD', KEYS[2], now + lease, watch)
  applied = 1
elseif op == 'renew' then
  if redis.call('ZSCORE', KEYS[2], watch) then
    redis.call('ZADD', KEYS[2], 'GT', now + lease, watch)
    applied = 1
  end
else
  applied = redis.call('ZREM', KEYS[2], watch)
end
local top = redis.call('ZREVRANGE', KEYS[2], 0, 0, 'WITHSCORES')
if #top == 0 then
  redis.call('ZREM', KEYS[1], actor)
else
  local latest = tonumber(top[2])
  redis.call('ZADD', KEYS[1], latest, actor)
  redis.call('PEXPIRE', KEYS[1], lease * 2)
  redis.call('PEXPIREAT', KEYS[2], latest)
end
return applied
";

// Check liveness by scores even when a shard has many expired accounts. Each
// sample also prunes a bounded batch so an active shard can shed old entries.
const COUNT_SHARD: &str = r"
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local stale = redis.call('ZRANGEBYSCORE', KEYS[1], '-inf', now, 'LIMIT', 0, 128)
if #stale > 0 then redis.call('ZREM', KEYS[1], unpack(stale)) end
return redis.call('ZCOUNT', KEYS[1], '(' .. now, '+inf')
";

const SAMPLE_CLAIM: &str = r"
local cached = redis.call('GET', KEYS[1])
if cached then return tonumber(cached) end
if redis.call('SET', KEYS[2], ARGV[1], 'NX', 'PX', ARGV[2]) then return -2 end
return -1
";

const SAMPLE_PUBLISH: &str = r"
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'PX', ARGV[3])
redis.call('DEL', KEYS[2])
return 1
";

#[derive(Clone)]
pub struct PublicViewerStore {
    client: RedisClient,
    lease: Duration,
}

#[derive(Clone, Copy)]
pub struct PublicWatch {
    pub stream: Ulid,
    pub actor: ParticipantId,
    pub watch_id: Uuid,
}

impl PublicViewerStore {
    pub(super) fn new(client: RedisClient) -> Self {
        Self {
            client,
            lease: PUBLIC_VIEW_LEASE,
        }
    }

    pub async fn join(&self, watch: PublicWatch) -> anyhow::Result<()> {
        self.update("join", watch).await.map(|_| ())
    }

    pub async fn renew(&self, watch: PublicWatch) -> anyhow::Result<bool> {
        self.update("renew", watch).await
    }

    pub async fn leave(&self, watch: PublicWatch) -> anyhow::Result<()> {
        self.update("leave", watch).await.map(|_| ())
    }

    async fn update(&self, operation: &str, watch: PublicWatch) -> anyhow::Result<bool> {
        let shard = watch.actor.to_uuid().as_bytes()[15] % SHARDS;
        let accounts = accounts_key(watch.stream, shard);
        let holders = format!(
            "live:public-view:v2:{{{}:{shard}}}:actor:{}",
            watch.stream, watch.actor
        );
        let args = [
            operation.to_owned(),
            watch.actor.to_string(),
            watch.watch_id.to_string(),
            self.lease.as_millis().to_string(),
        ];
        Ok(self.eval(UPDATE_LEASE, &[accounts, holders], &args).await? == 1)
    }

    /// Sample unique active accounts at most once per cache window/stream
    /// across all gateways. A missing shard produces no sample.
    pub async fn sampled_count(&self, stream: Ulid) -> anyhow::Result<Option<u64>> {
        let keys = [
            format!("live:public-view:v2:{{{stream}}}:sample"),
            format!("live:public-view:v2:{{{stream}}}:sample-claim"),
        ];
        let token = Uuid::new_v4().to_string();
        match self
            .eval(
                SAMPLE_CLAIM,
                &keys,
                &[token.clone(), SAMPLE_CLAIM_MS.to_string()],
            )
            .await?
        {
            -2 => {}
            -1 => return Ok(None),
            value => return Ok(Some(u64::try_from(value)?)),
        }
        let counts = try_join_all((0..SHARDS).map(|shard| async move {
            self.eval(COUNT_SHARD, &[accounts_key(stream, shard)], &[])
                .await
        }))
        .await?;
        let total = counts
            .into_iter()
            .map(u64::try_from)
            .sum::<Result<u64, _>>()?;
        let stored = self
            .eval(
                SAMPLE_PUBLISH,
                &keys,
                &[token, total.to_string(), SAMPLE_TTL_MS.to_string()],
            )
            .await?
            == 1;
        Ok(stored.then_some(total))
    }

    async fn eval(
        &self,
        script: &'static str,
        keys: &[String],
        values: &[String],
    ) -> anyhow::Result<i64> {
        let command = CustomCommand::new_static("EVAL", keys[0].as_str(), false);
        let mut args = Vec::with_capacity(2 + keys.len() + values.len());
        args.push(script.to_owned());
        args.push(keys.len().to_string());
        args.extend_from_slice(keys);
        args.extend_from_slice(values);
        Ok(self.client.custom(command, args).await?)
    }
}

fn accounts_key(stream: Ulid, shard: u8) -> String {
    format!("live:public-view:v2:{{{stream}:{shard}}}:accounts")
}

#[cfg(test)]
mod tests;
