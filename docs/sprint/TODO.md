# Aero IM — 当前交付清单

> 这里记录当前交付阻塞及尚需外部环境或运维授权的验收，不保存会漂移的迁移序号、
> 功能数量、测试数量或源码行号。产品能力以
> [`README.md`](../../README.md) 的功能矩阵为准，架构与工程约束以
> [`AGENTS.md`](../../AGENTS.md) 为准，实施状态以
> [`ROADMAP.md`](../ROADMAP.md) 和当前源码为准。

## 当前源码状态

服务端安全、核心业务、持久投递、媒体生产生命周期、资源约束和可靠性链路
已进入当前工作树及自动门禁；这不等于完整当前 Solid 入口或全部规划交付。
S0–S5、设备级游标/修改流和索引正确性仍按
[`FRONTEND_DELIVERY.md`](FRONTEND_DELIVERY.md) 推进。首次动态入房 scoped 游标及登录 session
独立 floor/正常轮换/撤销清理已完成首批本机回归；当前 Web 不继承其他登录进度。
已登记 session 房间的资格 ABA 另由 0255 不可变证书/旧 socket 关闭、原路径完整回放
完成首批本机回归。当前 Web 又已接同 session 内独立易失 cache 凭据/floor、
丢失 fencing 和显式新实例初始化；真实 PG/WS/同 JWT 双 profile Chrome 首批通过。
cycle-003 仅续补台账存储失败后的同 cache 显式单次重连：先冻结/关闭、停自动循环，
保留正文/原凭据/队列 UUID，完整回放与新屏障后恢复；不以新缓存/latest50 代替恢复。
新增真实 Chrome 存储故障及原回归已实跑。cycle-005 按独立审查 finding 修复非法客户端
1011/1012关闭：先冻结整条原连接，再合法4002关闭；原真实close/自动续接保同cache，
新屏障及完整跨页应用/持久化后才ACK/释放原UUID。真实Chrome red→green及原PG/WS/
前端/Rust回归已本机通过；随后整体独立审查为 **FAIL**。后续产品化已修两项本地恢复缺陷的源码，真实故障分支验收仍待完成，见下方清单；源码落库不覆盖该结论。
仍不是硬件设备认证、持久正文或完整修改流；session-only 兼容客户端仍共享 floor。
混合旧 gateway 不保证这些边界；真实部署仍需授权维护窗/drain，见
[会话游标](../runbooks/session-delivery-cursors.md) / [资格代际](../runbooks/delivery-eligibility-epochs.md) /
[易失缓存](../runbooks/cache-delivery-cursors.md) runbook。
索引内容快照 CAS 与 embedding 付费重放输入/声明模型空间/角色绑定也已有首批本机回归；
REST vector/hybrid query role 已由共用 query API 接通；
0253 已补逐行模型/输入 provenance、同空间检索与显式受预算 reindex 的本机回归；
未知历史 source 重建后才可认证，原作业/付费锚不换身份。完整历史重建、旧不兼容账本/
空源核对、召回质量与部署/完整分区切换演练仍待；旧无过滤 reader 不可混跑，
不能把同维度当成兼容空间或把本机通过写成生产完成。
以下曾经的 backlog 已不再成立：

- fresh-deploy 迁移链、ignored PostgreSQL 集成测试和 CI 服务依赖已有自动门；
- `NotifyBatch` 使用确定性 delivery id，外发消费者另有持久 receipt/outbox；
- 跨房 AI 画像已有 workspace-scoped、默认关闭的 opt-in 实现；
- `messages_partitioned` shadow、增量 backfill、cutover 与 rollback runbook 已就绪；
- HTTP/WS 租户指标通过 handler 写入的有界 workspace marker 按需启用；
- room-scoped Agent/Bot 由 `create_service_identity_authorized` 在 manager 复检下原子
  创建 participant 与 workspace/room 成员边并发送 `MemberAdded`；workspace-scoped
  Bot 由 `create_authorized_with_token` 原子创建 participant、普通 workspace
  membership、registry 与 token；
  `migrations/*_bot_workspace_membership_backfill.sql` 已修复存量 live scoped
  Bot 且不降级已有更高角色；
- Webhook、Bot、推送和媒体会话均有容量边界、代际围栏与 shutdown 收口。
- 当前 generation-fenced 二进制已在一次性库通过真实 Chrome 本机双 gateway
  late-subscriber 双向 RTP，以及同参与者跨 gateway 重连、旧连接延迟清理和
  替代媒体持续增长验收；真实旧 v3 / 当前 v4 二进制也已通过双向音视频和
  wire-version 降级验收。
- Chrome WHEP、Firefox SFU、本机 coturn 强制 relay-only、真实 OBS Studio
  RTMP，以及 ffmpeg RTMP/WHIP/加密 SRT（含服务端 SEK 周期轮换）均已通过。

若这些事实发生变化，应修改对应源码、测试和权威文档，不要在这里复制计数。

## 当前本地恢复验收阻塞

- [ ] 初始/重连回放查询失败：源码已在未成功排入完整屏障时有界关闭 1011，并走统一清理；新增 Rust 回归及 `im_cache_cursor_browser.py --initial-replay-only`。仍须完成精确取消初始 resume 页查询的 fresh PG/真实 Chrome 验收，证明同 cache 完整回放后才 ACK/发送原 UUID。未执行的浏览器脚本不能当通过。
- [ ] 显式单次存储恢复遇 `delivery_cache_rejected`：源码已在清理重试标志前保留禁止自动续接策略，Node 回归通过，原 red 保留。`im_cache_rejection_browser.py` 已准备真实存储失败与 PG 凭据拒绝场景；仍待执行并验证无额外连接、原 UUID/草稿/floor 保留。

范围、失败证据与当前工作树集成检查见 [BATCH_INTEGRATION.md](BATCH_INTEGRATION.md)。不通过跳过门禁、改弱断言或把源码 finding 写成已实跑来关闭这两项。

## 仍需真实环境验收

- [ ] 在物理设备、Safari、跨主机/公网 NAT/公网 TURN、长时弱网下完成
  摄像头/麦克风权限、渲染、重连及更广多人通话验收；本机 LAN coturn
  强制 relay-only 和虚拟媒体通过记录不能替代这些项目。
- [ ] 两个跨主机真实节点完成 advertised address、Redis route、UDP/NAT/防火墙
  以及双向 RTP/RTCP 验收；本机两个独立 gateway 的通过记录不能替代此项。
- [ ] 使用部署方真实供应商凭据完成外部 S3/KMS、FCM/APNs、SMTP、OIDC、
  OTLP、AI provider 与 GIPHY 网络往返；校准账单/质量，并人工确认 GIPHY
  attribution 在目标浏览器和 CSP 下可见。本机 MinIO/Mailpit/mock
  OIDC/Jaeger/ClamAV/OTel 的通过记录不能替代供应商验收。
- [ ] 在 staging 验证 Prometheus 告警、仪表盘、备份恢复和容量/SLO。仓库内
  `make docker-smoke` 已在隔离 PostgreSQL 自动完成 custom-format 备份、一次性恢复及
  业务标记/迁移账本指纹比对，并验证 bearer-gated Prometheus scrape、SLO/运维规则加载、
  Alertmanager 健康和 Grafana provisioning；这只能证明本地流程，不能替代 staging 告警
  送达、真实流量阈值、数据规模、加密存储、保留策略、RPO/RTO 与故障切换演练。

这些项目需要真实对端、网络、凭据或人工观察；hermetic CI 不能替代，也不能在
未执行时写成“已完成”。

## 仍需运维授权

- [ ] 生产 `messages` 分区切换：维护窗、写入门、备份恢复演练、全量 parity、
  DBA 执行 checked-in cutover/rollback 脚本及 soak 后清理。
- [ ] SAML 生产启用：当前实验路径已有严格结构/算法预检、条件校验和一次性请求
  消费，但仍须接入经过审计的 XML-DSig verifier 并完成安全评审。默认 ACS
  继续 fail-closed；实验 verifier 不构成生产验收。
- [ ] 活跃跨节点通话的生产混合版本发布：本机真实 v3↔v4 双向媒体兼容已经
  验收；生产 rollout 仍需按变更窗观测。发布链若仍含无绑定 v2，按 runbook
  drain/reconnect，不能把单向 v2 兼容宣称为无损滚动升级。

## 已确定的产品边界

- 用户 block 的既定语义是阻止新 DM、1:1 通话和通知；共享房间内容不做全局
  隐身/删除。若产品要改为 full cloak，必须单独定义兼容与审核策略。
- SCIM 仅入站供给；VOD 复用现有 HLS；OpenAPI 是示意性文档。
- MLS 客户端密码学、联邦和原生移动 SDK 是明确非目标。

## 每次交付的证据门

迁移变更必须先重新构建，再在全新一次性 PostgreSQL 数据库迁移。随后运行：

```bash
cargo check --workspace --all-targets --locked
cargo test --workspace --lib --locked
cargo clippy --workspace --all-targets --locked
cargo test -p aero-server --test authz_lint --locked
scripts/truth-check.sh
scripts/file-size-check.sh
scripts/web-check.sh
```

ignored DB/Redis/NATS 测试与 REST/WS smoke 必须使用隔离数据库；服务停止后删除
该数据库。CI 配置位于 `.github/workflows/ci.yml`，其动态比较迁移源文件与
ledger，不在文档中硬编码数量。
