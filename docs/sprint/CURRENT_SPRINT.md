# CURRENT_SPRINT.md — 当前实现收口看板

> 本文件只记录当前源码可证明的状态，不保存会漂移的迁移、测试或文件行数。
> 开始任务前先检查工作树、`README.md`、`docs/SESSION_HANDOFF.md` 和相关源码；
> 历史阶段名不能替代现场验证。

## 当前目标

- 状态：Web 产品化与功能验证。会话分类/搜索/未读筛选、空态引导及正常态缓存提示收起已接当前入口，前端自动检查通过。两处缓存恢复缺陷源码已修，真实故障分支验收仍待；**缓存恢复整体独立验收尚未通过**。实施与验证分层见 [FRONTEND_DELIVERY.md](FRONTEND_DELIVERY.md) 和 [BATCH_INTEGRATION.md](BATCH_INTEGRATION.md)。
- 优先级：先修复源码与文档不一致，再处理真实缺陷，最后补充明确授权的新能力。
- 完成标准：实现、鉴权、事务/幂等、实时或后台接线、Web 消费面和相应测试一起闭环。

## 已落地的当前能力

| 能力域 | 当前源码事实 | 主要复核锚点 |
|---|---|---|
| 消息可靠性 | 创建、编辑、删除以消息聚合版本写入事务 outbox；通知和 AI 后置工作与业务状态一起提交；REST/WS 发送共享校验与幂等语义；外部副作用 consumer 使用带租约和 fencing 的 durable receipt | `ImService`、`event_outbox`、`message_side_effect`、`ConsumerEventReceiptRepo` |
| 事务与资源围栏 | 定时/周期消息、MLS 不透明中继与关键词提醒、预测、置顶、直播治理、直播目标和预约直播均在数据库提交点复检 actor、租户/房间/stream 归属、生命周期与配额；活跃工作区在 participant、TOTP、成员角色或强制 2FA 跨行变更提交后仍须保有有效 Owner；应用层按规范化顺序取锁，raw SQL 不能绕过关键边界 | `scheduled`、`recurring`、`mls`、`keyword_alert`、`predictions`、`pin`、`stream_mod`、`raids`、`goals`、`scheduled_stream`、`aero_workspace_has_effective_owner` |
| AI 行动项持久化 | `POST /api/rooms/:id/action-items?persist=true` 要求 `Idempotency-Key`；同一 actor/room/idempotency-key digest 原子创建批次与任务，重放返回原任务 ID，空结果也有 durable receipt，并发重试不会拼接不同批次；账户擦除保留共享任务，仅解绑 batch key/index 并删除私有 receipt/digest | `action_items.rs`、`task/action_item_batch.rs`、`ParticipantRepo::delete_participant` |
| 搜索反馈 | 高级搜索由服务端保存短期 impression、完整规范化请求与有序结果快照；点击只提交 `impression_id` 与 `result_id`，仓储推导 query/rank、复检当前访问权并限制每个 impression 一次确定性点击 | `search_advanced.rs`、`search_feedback.rs` |
| 保存搜索监控 | Owner-scoped 保存搜索支持启停监控；首次启用以当前时间为基线，不回灌历史；后台 worker 用 `(created_at,message_id)` 复合游标、有界 keyset 分页和稳定通知 ID，在并发实例及崩溃重试下收敛 | `saved_searches.rs`、`saved_search_monitor.rs`、`saved_search/` |
| 直播治理与申诉 | moderator/ban/raid 等写路径在 stream 围栏下复检当前权限；ban revision 标识具体封禁代际。被封禁用户可 `POST /api/streams/:id/appeals`，主播/当前 moderator 可读取队列并通过 `POST /api/appeals/:id/review` 审核；旧申诉不能解除后续重新建立的封禁 | `stream_mod.rs`、`stream_moderators.rs`、`raids.rs`、`ban_appeals.rs` |
| Agent/Bot 租户安装 | `/api/agents` 必须显式给出 `room_id`，仅当前 room manager 可创建；participant、workspace membership 与 room membership 原子提交后发送 `MemberAdded`，direct/标记 group DM 零写拒绝。`/api/bots` 提供 `workspace_id` 时把 participant、普通 workspace membership、Bot registry 与 token hash 原子提交，省略时为个人/system Bot；workspace Bot membership backfill 修复存量 live scoped Bot 的成员边，同时保留已有更高角色 | `create_service_identity_authorized`、`create_authorized_with_token`、`migrations/*_bot_workspace_membership_backfill.sql` |
| 通知偏好当前入口 | Solid 已接房间级别/独立工作区及房间和线程静音、UTC 每日 DND/绝对暂停；真实 PG 修复并回归房间级别未被 dispatcher 使用，双用户本机验证静音不隐藏消息与丢响应重试不延时。`all` 保留既有候选、非全消息通知；工作区静音提交点复检和原布尔丢响应重试本机通过；其余偏好/异常旅程仍待 | `web/src/features/notifications/`、`threads/`、`aero-im-core/src/service/notification_preferences.rs`；范围/证据见交付台账 |
| 自适应导航当前入口 | Solid 工作区侧栏已渐进拆分，移动导航关闭/断点不卸载工作区权限控制器；复用 Iris focus/scroll lock，与子 modal 协调。native 键盘/焦点、动态视口及关闭时失权清理首批本机通过，仍待完整屏幕阅读器/物理软键盘/长时弱网 | `WorkspaceSidebar.tsx`、`core/ui/createNavigationDrawer.ts`；证据见交付台账 |
| 消息与连接当前入口 | Solid 消息记录/操作/连接投影已渐进拆分，原可靠队列与唯一 WS 保留；离线提示/队列/存储失败/手动重连/当前页复检及恢复后失权清理首批本机通过。连接或入队不算发送确认，当前页刷新不是完整修改流；首次动态加入房间已通过 scoped 屏障在原连接登记，设备级游标/完整修改流仍待正确性流 | `MessageTimeline.tsx`、`createMessageActions.ts`、`core/realtime/createConnectionState.ts`、`web/ws.js`；范围/证据见交付台账 |
| 动态首次入房游标 | 已修启动房间快照不含后加入房间的 ACK/LKG 缺口：共享 live gate → 原回放 → primary 复检 → scoped barrier，客户端持久化后 ACK，不重置其他房间。真实隔离 WS/PG 回放、停用等待、临时失败重试及完整双 profile Chrome 原 socket 登记通过；非完整设备/修改流同步 | `ws_impl/delivery.rs`、`backfill.rs`、`web/ws_delivery_barrier.js`；完整证据与仍待项见交付台账 |
| 登录会话独立游标 | 当前 WS/Web 按已验证 session 隔离 floor，初始与动态入房不继承其他登录/legacy 进度；正常轮换保留、撤销同事务清理，ACK 提交点复检有效访问/会话/实际锁后过期及有界配额。真实 PG/双登录 WS/当前 Chrome 首批本机通过；session-only 同 session 仍共享，当前 Web 的独立易失 cache 见下行；设备认证/持久正文/完整修改流仍待，混合旧 gateway 不安全 | `session_delivery_cursor/`、`ws_impl/delivery/scope.rs`、`web/ws_delivery_scope.js`；[范围/部署边界](../runbooks/session-delivery-cursors.md) |
| Session 资格代际围栏 | 已登记房间 leave/rejoin、工作区停用/恢复及安全策略 ABA 不能复用旧屏障 ACK；0255 父/成员 UUID stamp、原回放证书与提交点比较、关闭旧 socket 后原唯一 WS 重连补齐。真实 PG/WS/当前 Solid Chrome 首批本机通过；不是设备身份/原位跨代际换证或完整修改流，旧 gateway 混跑不安全 | `delivery_eligibility/`、`ws_impl/delivery/eligibility.rs`；[范围与发布边界](../runbooks/delivery-eligibility-epochs.md) |
| 易失应用缓存独立游标 | 同 verified session 内独立 cache 凭据/floor；原 WS 先 register/resume、应用 scope/accept 后回放，不迁旧进度；丢缓存先 fencing，再显式新实例/latest50。保留资格证书、原可靠 UUID/共享 refresh，注册和累计 cursor 配额有界。cycle-003 补台账写失败后的同 cache 显式单次重连/停自动循环；cycle-005 又补浏览器合法4002关闭前全局围栏、真实close后的原自动续接，不借新实例掩盖故障。真实隔离 PG/WS/同 JWT 双 profile 当前 Solid Chrome 本机回归通过；整个 cache/recovery 独立审查尚未通过，两项本地恢复缺陷源码已修、真实故障分支验收仍待；非设备认证/持久正文/完整同步，部署须 drain/授权 | `delivery_cache/`、`web/ws_delivery_cache.js`、`DeliveryCacheBanner.tsx`；[范围/恢复/发布边界](../runbooks/cache-delivery-cursors.md) |
| 索引内容与付费重放 | primary 内容快照对版本/原始 body/FTS source 做提交点 CAS，含同版本转写/折叠、行锁等待与实际写时过期；原作业版本/预算/稳定 usage ID 保留，embedding 重放绑定 exact-input/声明模型空间/维度/角色，REST vector/hybrid 显式接 query API，不换键补付费。0253 补逐行空间/输入 provenance、typed query 同空间过滤与显式受预算 reindex；保原 job/usage 锚、冻结 source、隔离旧向量。一次性 PG 与当前 Chrome 通过；完整历史重建/部署回滚演练仍待，旧无过滤 reader 不可混跑 | `message/index.rs`、`worker/embedding.rs`、`service/accounting/embedding.rs`；范围/证据见交付台账 |
| 身份详情当前入口 | 消息发送者与目录统一最小公开身份卡；保持已登录目录公开语义，primary 活 caller/target 删除围栏、不取登录邮箱/远程头像、scope 清 PII。native Enter/Tab/Escape/返回焦点和移动水平边界首批本机通过，非完整身份/可访问性/物理设备验收 | `participant_card/`、`participant_cards/`、`web/src/features/identity/`；证据见交付台账 |
| 企业 Web 前台 | 当前 SolidJS 入口已接会话/2FA、邀请、成员角色/移除、审计筛选/当前页 CSV、房间共享 Webhook 与管理员元数据日志/DLQ；首批本机通过，完整安全/合规/其余治理前台仍待实施。保留的三个旧 JS 管理面未被当前入口加载；UI 不替代当前有效权限与提交点鉴权 | `web/src/features/settings/`、`workspace/`、`governance/`；范围/证据见 `docs/sprint/FRONTEND_DELIVERY.md` |
| SFU 与跨节点媒体 | 浏览器 `call_sfu_v2` offer/ICE/subscription 已进入生产 WS lifecycle，并驱动 `SfuMediaRegistry` bind/run；持久 call-leg generation 经 PG/Redis CAS、WS/SFU 事件和精确清理围栏旧连接，legacy caller reconnect 兼容迁移仍对伪造 caller fail-closed。本地 RTP 进入 `SfuForwarder` 和 `CallEgress`；supervisor 已接 `ensure_bridges`/`ensure_egress`，内部 subscribe/feedback 端点以共享 secret 保护；真实旧 v3 / 当前 v4 二进制已通过双向媒体与协议降级验收 | `ws/ws_impl/sfu.rs`、`sfu_media.rs`、`call_bridge_supervisor.rs`、`call.rs`、`call_route.rs`、`live_presence.rs`、`web/sfu_calls.js` |

通知聚合、部分索引、富文本与搜索高亮、多级缓存、SMTP、安全响应头和
Bot 开放平台也已落地；需要细节时以对应模块和 `README.md` 功能矩阵为准。

## 明确尚未完成的环境验收

以下项目不能因结构测试、协议测试或 localhost 测试通过而标记为生产完成：

| 项目 | 仍需完成 |
|---|---|
| 浏览器 WebRTC | 首 offer 预留 7 对 recvonly 槽覆盖默认 8 人群规模；当前 generation-fenced 构建已通过本机真实 Chrome 双客户端、late-subscriber、跨 gateway 重连，真实 Firefox 双向音视频和本机 coturn 强制 relay-only；物理设备、Safari、跨主机/公网 NAT/公网 TURN、长时弱网与超出默认规模的 Firefox 实机扩容仍待 |
| 跨主机 call-bridge | 本机两个独立 gateway 的 generation-bound 双向 RTP 与旧连接清理围栏已通过；可路由 advertise 地址、UDP 可达性、NAT/防火墙、sticky route 与跨主机双向 RTP/RTCP 仍待 |
| 直播摄入/播放 | 真实 ffmpeg RTMP/WHIP/加密 SRT（含 post-handshake SEK 轮换）、真实 OBS Studio RTMP 与 Chrome WHEP 播放已通过；Safari 播放、真实推流设备与跨网部署仍待 |
| 外部服务 | 本机 MinIO/Mailpit/mock OIDC/Jaeger/ClamAV/OTel 已通过；真实外部 S3/KMS、FCM/APNs、SMTP/OIDC/OTLP 等供应商凭据网络往返仍待 |
| SAML | 默认 ACS 继续 fail-closed；生产启用前须接入并安全评审经审计的 XML-DSig verifier |
| 消息分区切换 | shadow、回填与 runbook 已准备；生产表交换仍需获批维护窗、写入闸门、备份/恢复演练、DBA 执行与回滚方案 |

MLS 客户端密码学、联邦和原生移动 SDK 是既定非目标，不应作为当前 Sprint
的待实现项。

## 验证纪律

迁移会编译进 `aero-cli`；任何迁移变化都必须先 build，再在全新一次性数据库
执行 migrate。不要修改共享开发库或手工改 `_sqlx_migrations`。

```bash
cargo build --workspace
cargo check --workspace
cargo test --workspace --lib
cargo clippy --workspace --all-targets
scripts/truth-check.sh
scripts/file-size-check.sh
scripts/web-check.sh
```

PG 门控测试使用指向已完整迁移的一次性数据库的 `DATABASE_URL`。运行时 REST/WS
smoke 也应使用同一隔离库，服务停止后再删除。

cycle-004 已修 session ACK 过期证明的 fixture 阶段同步/观察准确性：短 scope 在同一
真实事务取得上游锁后创建，原守卫/SQL 单一实现及锁后、写后 DB 时间检查不变；
必须观测指定 PID 的目标锁等待，提前结束不能冒充 INSERT。新增直接/间接锁图、
提前 SQL 错误及 public 入口上游过期回归，已在多个 fresh 库并/串行和原
session/cache/epoch runners 实跑；细节与失败保留见交付台账和
[会话游标 runbook](../runbooks/session-delivery-cursors.md)。不是生产逻辑/有效期调整，
也不替代 cycle-002 cache + cycle-003 恢复的独立审查。cycle-005 已按独立审查 finding
修原浏览器 close(1011/1012) 被拒绝、failed pause 后可推进部分前缀的问题：先全局围栏，
合法4002关闭，等真实close后由原路径重连。真实Chrome red→green、原UUID/跨页/屏障
与原PG/WS/前端/Rust回归已本机实跑；源码/证据见交付台账，整体独立审查仍为 FAIL，
该历史结论不因 Git 落库改变。后续产品化已补两处源码修复与自动回归，仍须执行
真实初始回放失败/单次恢复拒绝专项后重新验收；参见交付台账当前边界。

## Agent 决策流程

1. 读取本文件、`README.md`、`docs/SESSION_HANDOFF.md` 和当前 `git status`。
2. 用 `rg` 找到路由、仓储、迁移、boot/worker、WS/Web 消费面的真实调用链。
3. 若文档与源码不一致，先按源码修正文档；若源码有缺口，再实现最小完整闭环。
4. 执行与风险相称的目标测试和上述静态门禁。
5. 只有真实环境完成验收后，才能关闭对应 staging 项。
