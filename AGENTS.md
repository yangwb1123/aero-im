# AGENTS.md — Aero IM

> 编码 agent 与常驻 bots/workers 的操作约束。这里只保留导航、不变量和交付边界，不复制完整功能矩阵、参数默认值或验收日志。
> **源码与实际接线优先**；迁移序号、功能/测试数量、行号现场获取。历史分析和扩展建议不等于当前缺口，也不构成实施授权。

## §1 系统骨架与导航

Rust AI-Native IM + 互动直播平台：PostgreSQL 持久化业务状态与 outbox，NATS JetStream 跨实例传播事件，Redis 保存集群临时状态，`Hub` 只扇出本进程 WebSocket。

### 从哪里开始

- **能力与状态**：`README.md` 功能矩阵；`docs/sprint/CURRENT_SPRINT.md`、`docs/sprint/TODO.md`；验收证据查 `docs/SESSION_HANDOFF.md`。架构背景见 `docs/specs/2026-05-22-aero-im-design.md`，历史范围须与当前源码复核。
- **服务端入口**：`crates/aero-server/src/routes/routes.rs::build` 装 REST；`crates/aero-server/src/ws/ws_impl/` 定义/处理 WS；`crates/aero-server/src/bin/main.rs` 与 `bin/boot/` 装配服务和后台任务。
- **当前 Web**：`web/index.html` → `web/src/main.tsx` → `App.tsx` → `ChatShell.tsx`，SolidJS/Vite/Iris UI；构建与本地 `../iris-ui` 依赖见 `web/README.md`。保留的 `web/*.js` 是迁移参考，文件存在不代表当前页面已加载。

### crate 地图

代码位于 `crates/<crate>/src/`；依赖自下而上、禁止成环，`aero-common` 是叶子，其他 crate 不得反向依赖 `aero-server`。

| 领域 | crate / 职责 |
|---|---|
| 基础 | `aero-common` 类型/ID/事件；`aero-bus` JetStream/seq；`aero-storage` PG 仓储、BlobStore、Redis 分片与读副本路由 |
| 身份/信令 | `aero-auth` JWT/PAT/OIDC/TOTP/登录限流；`aero-signaling` SDP/ICE/roster 类型 |
| IM/AI | `aero-im-core` 业务编排；`aero-im-call` 通话编排；`aero-ai` provider/RAG/Agent/AiWorker；`aero-push` FCM/APNs 服务端网关 |
| 媒体 | `aero-live-core` 摄入抽象；`aero-live-rtmp`/`aero-live-srt` 摄入；`aero-live-hls` MPEG-TS；`aero-live-whip` WHIP/WHEP；`aero-live-webrtc` SFU/call-bridge |
| 审计/组合 | `aero-audit-connector` 租约式审计 relay；`aero-server` Axum gateway、Hub 与生产装配 |
| 工程 | `aero-eng` 工程检查框架；`aero-cli` 轻量工程 CLI；完整 `aero-cli` 二进制在 `aero-server` |

### 实时与媒体不变量

- **消息事务**：创建/编辑/删除/撤回与聚合版本 `event_outbox` 同事务提交，通知/AI 后置工作通过持久队列接续；relay 按聚合版本发布。其他房间事件可走 `ImService::publish_room_event`。不要用提交后的裸 spawn 替代持久工作。
- **房间总线**：`im.room.*` → `run_bus_listener` → 当前授权成员/定向接收人 → Hub → WS。每实例独立 durable；生产 `AERO_INSTANCE_ID` 必须唯一且重启稳定，不能让多个 gateway 共享 consumer 分摊房间事件。
- **解码与 ACK**：先从 raw JSON 保留 `seq`，再 typed 解码；`NotifyBatch` 拆成逐接收人帧。投递前重查 PG 当前权限，不能用成员缓存替代。确定性坏 payload **ACK-drop + 指标**；临时 DB 故障留未 ACK 等待重投，避免 NACK 热循环。普通消息已在 `send_message` 计数，listener 不重复累加 `MESSAGES_SENT_TOTAL`。锚点：`crates/aero-server/src/ws/ws_impl/bus.rs`。
- **直播总线**：`live.stream.*` → 每实例 ephemeral listener → 本地 `stream_watchers`；`golive_bot` 则用集群 queue-group durable，不能混用两种语义。
- **状态与恢复**：presence/viewer/call roster 和路由 TTL 走 Redis；Hub 的连接/订阅是本地视图。有界队列与慢客户端 resync 已存在；投递游标与已读游标分离，不互换 `delivery_ordinal`、bus seq 和聚合版本。会话跨节点吊销走 `session_control`。
- **通话媒体**：`SfuMediaSession` → `SfuForwarder` → 本地订阅者 + `CallEgress`/UDP bridge；DTLS-SRTP 仅在客户端腿，bridge 是明文 RTP。`sfu_media.rs`、`call_bridge_supervisor.rs` 已接生产 lifecycle；保留 generation/revision 围栏、PULL/PUSH 与 secret-gated subscribe/feedback。进程内 `SfuRouter` 的 `Arc<RwLock<HashMap>>`、Hub mesh roster 与 Redis roster 不是同一对象。

## §2 常驻任务

装配以 `crates/aero-server/src/bin/main.rs`、`bin/boot/` 为准；下表模块在 `crates/aero-server/src/`。未注明 gate 的 bot 默认装配；开关、容量、频率与重试上限查读取点，不推断所有 `0` 都表示禁用。

| bot / gate | 行为与必须保留的守卫 |
|---|---|
| `agent_bot` | @Bot/Agent 的交互问答，非 `ai_jobs`；检查身份、房间成员、非空问题与非自回，线程回复；无独立逐事件 admission 预算，receipt 不等于新请求限流 |
| `ooo_bot` | 仅真 1:1 DM；按 `(ooo_user,sender)` 幂等，发送成功后记账，失败可在后续消息重试 |
| `unfurl_bot` / `AERO_UNFURL` | 原地追加 preview Card；仅有效 metadata 成卡，已有 preview 跳过，防自产 Edited 循环 |
| `transcribe_bot` | 仅处理 `Voice.transcript.is_none()`；转写后原地编辑，provider 缺凭据时的占位不能算真实语音验收 |
| `golive_bot` | WHIP/RTMP/SRT 标 live 同时写 `stream_go_live_outbox`，stable event id 发布；follower 通知按 `(participant,stream)` 唯一；stream.live webhook 先物化 durable delivery，再完成 outbox |
| `push_bot` / `state.push.any_enabled()` | Notify/NotifyBatch → 设备推送；拒绝 token 回收；保留 recipient 权限复检与稳定去重标识 |
| `moderation_bot` / `AERO_AI_MODERATION` + AI 服务 | 有界队列，先工作区后全局预算；命中软删与审计同事务。Fail-open 筛查，容量/预算不足可 skip，不能改成消息投递门 |
| `bot_dispatch` / webhook dispatcher | 受范围约束的外发；保留 consumer receipt、持久 delivery、退避与 DLQ，不能退回裸 HTTP fire-and-forget |

**外发幂等**：`ConsumerEventReceiptRepo` 以 `(consumer,event_id)` 领取租约、完成 receipt、失败释放、过期 fencing 重领；各 consumer 的完成边界以实现为准。它能阻止已完成事件重放，但不能消除“外部成功、本地未记账”的不确定窗口，不承诺 exactly-once。

**作业与清扫**：

- `AiWorker` 轮询 PG `ai_jobs`，`SKIP LOCKED` claim、有界并发、工作区与全局加权预算；超额 defer 不耗 retry，失败达上限进入 dead。不要把它与交互 `agent_bot` 混为一条预算路径。
- 消息 event/side-effect、stream-live、AI usage、审计 relay，以及 scheduled/recurring/digest/export/saved-search monitor 均已有生产接线；细节查 `bin/boot/` 和对应模块，不能因 builder 零调用就认定整条能力缺失。
- retention 跳过法务保全；retention/ephemeral 删除与 tombstone outbox 同事务，ban/points 按过期语义清扫。rate/spam/slow-mode/login 空闲清扫遵守安全 idle floor，不能驱逐仍有约束的桶。路由心跳续 Redis TTL；embedding backfill 只 enqueue_unique，下游预算照常生效。
- Blob GC：普通清理先查 live reference，有引用则 cancel；GDPR/失效 reservation 的 force-delete 不可取消；**delete 成功才 ACK**，失败留行重试。保留附件 attach/enqueue/delete 锁围栏。integration receipt sweep 不删活跃 lease，ledger 随 blob 真删除释放。
- gauge sampler 只读，失败保留旧值并暴露采样错误，不能伪造零；PII backfill 为 report-only。通知聚合 builder 与 flusher 必须同 gate。新增循环纳入 `TaskTracker`/共享取消与 shutdown drain，定时任务按既有模式使用 `MissedTickBehavior::Skip`。

## §3 交付与验证

**完成 = 实现 + 鉴权/输入 + 事务/幂等 + 实时或后台接线 + 当前 Web 消费面（若属于交付范围）+ 测试。** 编译通过、接口存在、旧 JS UI 或 mock 通过，都不能单独证明用户可用。

开始先看 `git status` 和目标调用链；优先修正文档漂移与真实缺陷，新增能力须有明确授权。报告区分“源码已实现”“本机/自动验收”“仍待 staging”，列明实际执行与未执行的检查。

代码交付的基础门禁（配置与细项以 `.github/workflows/ci.yml`、`Makefile` 为准）：

```bash
cargo check --workspace --all-targets --locked
cargo test --workspace --lib --locked
cargo clippy --workspace --all-targets --locked
cargo test -p aero-server --test authz_lint --locked
bash scripts/truth-check.sh
bash scripts/file-size-check.sh
bash scripts/web-check.sh
```

- PG/Redis/NATS 门控测试与 REST/WS smoke 用隔离服务和已完整迁移的一次性数据库；PG ignored 测试需要 `DATABASE_URL` 与 `-- --ignored`。**check 不能替代 test**。
- Web 改动按 `web/README.md` 执行 typecheck/test/lint/build；`web-check.sh` 只验证保留 JS 和入口引用，不替代 SolidJS 类型检查、生产构建或浏览器验收。
- Rust 格式和迁移历史分别由 `scripts/fmt-check.sh`、`scripts/migration-immutability-check.sh` 守门；依赖方向查 `scripts/dependency-check.sh`。纯文档修改至少检查差异、引用与事实，不能冒称已重跑代码测试。

## §4 工程规则与边界

### 4.1 改动配方

参考 `crates/aero-storage/src/saved_search/` 与 `crates/aero-server/src/saved_searches.rs`：

1. **迁移/类型**：现场确定下一序号，SQL 幂等，必要时在 `aero-common/src/ids.rs` 加 ID。历史迁移不可改删；新增修复迁移。迁移由 `aero-storage/src/db.rs` 的 `sqlx::migrate!` 编译嵌入：**先重建实际迁移二进制，再 migrate**，例如 `cargo build -p aero-server --bin aero-cli` → `cargo run -p aero-server --bin aero-cli -- migrate`。
2. **仓储**：`XRepo` 封装 PgPool，读写 owner/room/workspace-scoped，事务承接提交点守卫；在 `lib.rs` 声明模块，DB 测试按既有 `#[ignore]`/环境门控模式。
3. **路由**：`Router<AppState>`、`AuthUser`，按 §4.2 鉴权；仓储按既有 handler 内联构造，扩展 `.merge(crate::<mod>::routes())` 到唯一 build 入口。
4. **接线**：新增事件同时更新 `RoomEvent`/`StreamEvent`、WS 帧与当前 SolidJS 消费路径，不是仅给旧 JS 加 `ws.on`；后台工作接 boot、持久队列与取消生命周期。
5. **验证**：create/edit 校验对齐，覆盖越权、并发撤权、重复请求、故障重试和相应 UI 状态；实施范围及剩余真实环境验收写清楚。

### 4.2 不可破坏的规则

- **调用者鉴权**：房间数据先 `ImService::assert_room_access(participant, room)`，participant 在前；工作区管理用 `WorkspaceRepo::effective_member_role` + `can_administer`，含停用/删号/强制 2FA。裸 `is_member`/`member_role` 不替代 canonical guard，例外仅限 `authz_lint` 明列的目标检查；修改资源必须验证所有权/管理权，绑定 `_auth` 不算鉴权。
- **提交点围栏**：入口预检不替代事务内对 actor、租户/房间/stream 归属、生命周期与配额的复检；按规范化顺序取锁。活跃工作区不得失去有效 Owner，不能绕过数据库守卫。
- **输入与资源上限**：文本 trim、拒空、长度上限对齐 sibling；批量 Vec、分页、队列与外部工具调用有界，不能一请求无限 DB/provider 往返。
- **可靠状态机**：付费/外发/计费使用稳定幂等键与 fencing；临时失败回到可重试态，永久失败明确终态/DLQ，不能滞留 processing。outbox 有重试上限与 dead 状态，不能承诺“永远必达”。
- **AI 计费**：先 reserve 再出网；成功按实际用量 finalize 并存最小可重放结果，确定失败 cancel，不明结果保留 reservation/保守结算。重试不能二次调用已完成或结果不明的付费操作。锚点：`aero-ai/src/service/accounting.rs`、`aero-storage/src/ai_usage.rs`。
- **缓存/副本**：participant 写路径失效 `participant_cache`，热读用 `get_or_fetch`；AI 检索和缓存保持租户/房间隔离。授权、安全状态、跨房查询、重连收敛与 read-after-write 用 `QueryConsistency::Strong`，只将已鉴权且容忍陈旧的读路由副本。
- **AI 退化**：缺 Voyage/Anthropic key 走 HashEmbedder/启发式 completion，合法请求仍走正常业务路径；维度以 `EMBED_DIM` 与数据库为准。无凭据不等于未实现，也不等于真实 provider 已验收。
- **序列化/导出**：`tag="kind"` 的 enum variant 不能再序列化同名字段，使用 `call_kind`/`notify_kind` 等 rename。storage root 仅导出 webhook 的 `generate_token`/`hash_token`，scim/invitation/revoked_token 同名 helper 走各自模块路径。
- **代码与依赖**：`unsafe_code = "forbid"`，不得新增 clippy 警告，不背无关存量债；依赖只改所属 crate。str0m 业务依赖仅在 `aero-live-whip`/`aero-live-webrtc`，不加 root workspace dependency；保留 MSRV 与 vendor 快照。
- **结构/Git**：crate 是 feature-first 单位，模块用目录 + `mod.rs` 收口；根目录 allowlist 见 `skills/project-reorganization.md`，脚本归 `scripts/`。尺寸阈值只认 `scripts/file-size-check.sh`，超限先拆受影响文件，不引第二套数字。保留在途修改，禁止叠加未完成结构迁移；并行用独立 worktree/不相交单元，从确认的基线创建，**不得擅自 reset --hard 或覆盖他人改动**；共享入口/导出/事件 match 集成后重跑门禁。

### 4.3 本地运行

- figment 配置是 `AERO__SECTION__KEY`；限流、provider、bridge、proxy、recall、outbox payload 等另有 plain env，查 `.env.example` 与读取点。不要机械统一前缀或开关语义。
- 仅 transport peer 命中 `AERO_TRUSTED_PROXY_CIDRS` 才解析代理链；直连伪造 `X-Forwarded-For` 不参与 IP 授权/限流。`AERO_OUTBOX_MAX_PAYLOAD_BYTES` 应匹配 broker `max_payload`。
- 核对落地配置、smoke 的 `AERO_HOST` 和 Vite 代理端口：示例 HTTP 8080，Web 开发代理 3030，RTMP 1935。容器 root 创建的 `data/` 可能不可写，可覆盖 `AERO__SERVER__BLOB_DIR=/tmp/aero/blobs`、`AERO__SERVER__HLS_DIR=/tmp/aero/hls`。
- `AERO_BLOB_BACKEND` 支持 local/s3/vault；显式远端配置不全/非法必须 fail-loud，不能静默回落本地。锚点：`aero-storage/src/s3_blob_store.rs::blob_store_from_env_checked`。
- harness 可能回收后台长驻进程；服务优先前台，必要时 `setsid` 配合短命 smoke，日志写文件，结束只清理本次启动的 PID 并等待 drain。**活验证用全新一次性库**，停止服务后删除；不碰共享 dev/生产库，不手改 `_sqlx_migrations`。fresh-deploy 用 `make migrate-smoke`。

### 4.4 产品语义与非目标

- **撤回 ≠ 删除 ≠ 彻底擦除**：作者撤回按发送时间计窗，编辑不重置；作者即管理员仍受限，独立审核管理员豁免；窗口过期 409 不自动重试。历史证据与字节清理契约见 `docs/recall-window.md`。GDPR tombstone 不触发 cascade，新增 participant-keyed PII 表须进入 `ParticipantRepo::delete_participant` 清理列表。
- 用户 block 阻止新 DM、1:1 通话和通知，不是共享房间 full cloak；Canvas 是有序操作日志与 reducer，不是通用 CRDT。不能无授权改变既定语义。
- MLS 仅不透明字节存储/中继，不补客户端密码学或状态机；联邦、原生移动 SDK 明确不做，`aero-push` 不是客户端 SDK。
- SCIM 仅入站，不补出站/完整 PATCH path-filter；VOD 复用 HLS，不另造转码管线；OpenAPI 是手写示意文档，非完整契约。已明确可选的零调用 builder 是 infra seam，不能为消警告强接，也不能据此否定已接线的 SFU/bridge。

### 4.5 真实环境与运维授权

仓库已有本机浏览器/媒体、双 gateway、ffmpeg/OBS、MinIO/Mailpit/mock OIDC/OTel、恢复与监控验收记录；细节查 Sprint/TODO 与 handoff，**不能外推为生产完成**。

- **仍待 staging**：物理设备/Safari、跨主机公网 NAT/TURN/UDP、长时弱网与规模；bridge 要用可路由的 `AERO_{SFU,BRIDGE}_ADVERTISE_HOST`。WHIP/WHEP 音频能力查实际媒体路径，不能从 RTMP/SRT 验收推断。
- **仍待供应商/运维验收**：真实外部凭据网络往返、AI 账单/质量、告警送达、容量/SLO、备份恢复/RPO/RTO 与故障切换；本地 mock/流程测试不能替代。
- **SAML**：ACS 默认 fail-closed；`AERO_SAML_EXPERIMENTAL_VERIFY=1` 是未审计实验路径，生产须接经审计 XML-DSig verifier 并安全评审，不能用“只差凭据”描述。
- **生产变更须授权**：消息分区 shadow/backfill/runbook 已就绪，cutover 仍需维护窗、写入闸门、备份/parity、DBA 与回滚；跨节点媒体混合版本 rollout 按 runbook drain/观测，不擅自执行或宣称无损。
