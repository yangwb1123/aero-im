# 易失应用缓存独立投递游标（0256）

> **当前验收为 FAIL，代码已集成但不发布放行。** 以下为设计/已实现及首批本机路径，不代表所有失败状态已闭环：初始/resume 查询失败仍可留下 OPEN 连接；显式单次存储恢复遇协商拒绝仍可转入自动续接。后者已有生产 JS + 真实 timer 的 Node red，前者仍需精确故障复现。见[集成交接与待修项](../sprint/BATCH_INTEGRATION.md)。

## 交付与非目标

当前 Solid 入口的正文只在应用内存；ID/ordinal 台账不证明正文仍存在。
同一 verified login session 中，每个缓存实例现在用独立凭据和独立 floor，
空页面/重载不再借用另一个缓存或旧 session/participant 的进度。
**不是硬件设备认证、持久正文缓存、完整历史或编辑/撤回/删除修改流同步**。
原 [session 协议](session-delivery-cursors.md) 和 [0255 资格证书](delivery-eligibility-epochs.md)
保留；新 Cache 模式同样要求原资格证书和本 socket 成功屏障。

## 原 socket 内协商

当前 `ChatShell` 显式选 `cursors=1&cursor_scope=cache`，不增加 WS、刷新协调器或队列。

1. 服务端验证原 access claims，发送 `welcome`（含 `delivery_cache_cursor_v1`）及
   `delivery_scope { session_id }`。客户端 token hint 不是权威 session。
2. 在同一 socket 发 `delivery_cache_register { operation_id, credential }`，或
   `delivery_cache_resume { cache_id, credential }`。凭据是浏览器 CSPRNG 生成的
   32 字节随机数、编码为 64 位 hex；服务端只存 SHA-256。
3. 服务端返回 `delivery_cache_scope { cache_id, session_id, initialization }`，其中
   `initialization = "latest50_or_own_floor_not_full_sync"`。cache ID 由服务端生成；
   ID/operation UUID 本身不授权。客户端成功应用后发 `delivery_cache_accept { cache_id }`，
   服务端才选择该 cache 的 floor 并开始回放。
4. 沿用原 replay→初始/动态 room barrier→live gate；回放成功、页面应用及台账写入
   成功后才 ACK。`accepted_ready` 才恢复原可靠发送队列，原 UUID 不更换。

控制帧严格形状、文本最多 1024 字节、整个协商最多 10 秒；凭据不进入 URL、Debug、
日志或反射错误。相同注册 operation/凭据重试返回原 ID，包括注册响应不明；
改凭据冲突，不能遇到超时就造新注册。缺/错凭据、错 session、坏 scope、回调失败
均不回落 session floor 或静默 seed。控制协商拒绝时先排错误及 Close，再结束输出。

## 本地 owner 与丢失恢复

- 凭据、注册意图和正文只在同一应用 owner 内存。正常断线/原位 refresh 保留
  cache、seq/since 和已应用内存台账；不同登录不能续接。
- `aero_cache_delivery_cursors_v1:<participant>:<session>:<cache>` 仅存有界 ID/ordinal。
  **新页面绝不从磁盘台账恢复 Cache floor**，即使旧记录形状合法；没有导入旧投影。
  同 owner 重连恢复 ACK 前还会重写当前台账，存储故障不借旧高水位继续确认。
- 唯一全局 WS 的授权消息不能因为未选中该房间而被跳过应用；当前正文按 room 保留。
  切工作区、失权清理等会破坏该缓存时，先 fence generation/ACK/迟到回调并关闭原连接，
  再丢弃凭据/候选及正文。不会删除其他缓存或修改旧 server floor。
- 用户通过可见的“初始化新消息缓存”建立新实例；提示始终说明“最近 50 条起步、
  旧历史可翻页、并非完整恢复”。新实例没有 floor 的房间只 seed 最新 50；
  有自己 floor 的实例仍按每页 200 **完整向前**回放，不增加总截断。
- 回调或存储失败不认证该失败前缀；旧 socket 事件、REST pause 回调受原 generation
  围栏。资格 ABA 不在同 socket 换证，而由原关闭/重连路径恢复。

### 应用/资格失败：原 socket 合法退休与自动续接（cycle-005）

应用回调拒绝/抛错（含无 room 的帧）、资格 resync、协商拒绝或 catch-up 失败，先冻结
整条原连接的 accepted-ready、ACK/候选、pause release 与业务发送，取消 ACK/ping，再
发布非 connected 状态并调用浏览器合法 application close **4002**。不伪造 close 事件，
保留原 socket 引用到真实关闭，由原 close handler/退避/共享 refresh 续接；OPEN、
CONNECTING、CLOSING 期间不能手动替换。关闭调用异常仍 fail-closed，不能冒称 CLOSED。
浏览器 JS 不能调用 1011/1012；服务端发来的这两种 close 事件仍合法、原样处理。

普通应用/资格恢复保留同一 cache/session/凭据/operation、最后成功台账、seq/since、正文和
可靠队列 UUID，拒绝帧的 seq 不消费。只有原回放全部应用、持久化、新屏障后才能恢复
ACK/发送；不是新注册/latest50、REST head100 或另一 socket 的进度。畸形认证 scope 仍
执行更严格的清候选策略。关闭前/close/ready/status 回调中的失权、账户切换和卸载优先，
旧回调不能复活 owner；不提前递增 generation 而吃掉原 socket 必需的真实 close handler。

配额 `limit` 仍停止自动重试，不驱逐；下面的 `storage_blocked` 仍用4001及**显式单次**
恢复，不能与普通自动重连混用。这是本机故障恢复修复，不改变服务端权限/资格证书/
锁序/预算，也不是完整设备或修改流同步。整个 cache/recovery slice 仍需独立审查。

### 台账写失败：保留同一缓存，显式单次重连（cycle-003）

`storage_blocked` 与网关协商 `blocked`、配额 `limit`、正文丢失 `lost` 分开。
live、初始/动态屏障或空回放 checkpoint 写失败时，先冻结 ACK/业务发送、generation
及迟到 pause/refresh 回调，再关闭原 socket（浏览器允许的 application close 4001），
取消原 ACK/ping/重连定时器并停止自动重连。不清正文、凭据、注册 operation、verified
session、最后成功台账或 seq/since；**不能用初始化新缓存/latest50 掩盖存储失败**。

当前 Solid 显示“本地存储阻塞”，普通“立即重连”不绕过守卫。恢复存储空间/权限后，
用户通过“存储恢复后重连”执行一次原共享 refresh/open 路径；旧 socket 未 CLOSED、
刷新或连接在途时重复点击不另建连接。仍写失败或该次连接失败则再次阻塞，不自动循环。
同一 cache 恢复完整回放、应用、台账持久化和新屏障后，才由原 `accepted_ready` 释放
可靠队列的原 UUID。存储故障期间正文丢失、失权清理、账户切换或卸载的原围栏优先，
不能再恢复旧 cache；刷新页面也不保留这份易失正文/凭据。

## 提交点、配额与清理

`delivery_cache/` 返回字段私有的可信 context，ACK 的 sid/cache 字段不能选归属。
两张 additive 表通过 composite FK 固定真实 session owner 和 cache owner；
新协议不双写旧 `session_delivery_cursors` 或 participant 投影。

ACK 锁序：canonical 有效访问 → 比较原资格证书 → session → cache → cursor。
保留停用/删号/mandatory 2FA、消息/房间/ordinal 归属、吊销/当前 hash blacklist；
实际取得 session/cache 锁后及阻塞 cursor 写后用 DB `clock_timestamp()` 复检 access
截止时间，过期回滚。无持业务锁等待网络/provider 的新路径。

session 锁串行化配额：每 session **最多 512 次注册、累计最多 512 行 cache cursor**，
不是每 cache 再给 512 行。新增超限明确拒绝，不自动驱逐；已有 cursor 仍可推进。
UI 在 quota 错误后停止续接，需新登录或另行获批的治理策略。

`revoked_at` 更新同事务清该 session 两表，硬删 session cascade；正常 refresh 不清。
`ParticipantRepo::delete_participant` 显式清两张新 PII 表，room clear 清所有投影。
只插 blacklist 不等于执行物理清理，但读/提交点会拒绝该当前 hash。
没有年龄 GC、污染 floor 修复或无限保留承诺；监测累计注册/行数、锁等待与失败，
不从 access TTL 推断 refresh 生命周期。规模、P95/P99/SLO 未在本批验收。

## 部署/回滚硬边界

- **真实环境 BLOCKED：需授权维护窗、备份、drain 写入/旧连接，再重建实际 CLI 并完整迁移。**
  0254–0256 的 additive/幂等不等于在线 DDL 安全；DDL 重跑只在无并发 writer 的独占库测。
- 要提供 Cache 和资格保证，相关 gateway 必须统一支持新协议；旧 gateway 混跑/降级
  不安全。当前 Web 缺新 capability 会 fail-closed，不自动降级。旧 session/legacy
  客户端仍可使用其兼容协议，但不获得同 session 独立缓存保证。
- 回滚保留 additive schema/独立 floor，不合并进旧表、不批量认证 ACK，不承诺无损发布。
  未做 staging/生产、真实业务供应商、公网/物理设备或完整分区 cutover。

## 可复跑本机验收

```bash
cargo build -p aero-server --bin aero-cli --bin aero-server --locked
pnpm --dir web typecheck
pnpm --dir web test
pnpm --dir web lint
pnpm --dir web build
python3 scripts/cache_cursor_pg_smoke.py \
  --pg-image aero-notification-prefs-pg16:local --toolchain 1.93.0 --jobs 8
python3 scripts/ws_cache_cursor_smoke.py \
  --pg-image aero-notification-prefs-pg16:local --redis-image aero-notification-prefs-redis:local
python3 scripts/im_cache_cursor_browser.py \
  --pg-image aero-notification-prefs-pg16:local --redis-image aero-notification-prefs-redis:local
python3 scripts/im_browser_smoke.py --isolated \
  --pg-image aero-notification-prefs-pg16:local --redis-image aero-notification-prefs-redis:local
```

脚本始终 fresh 完整迁移、仅清本次服务；PG 实际执行 ignored、拒绝零用例并按全名去重，
DDL 与 ACK 分库。`--evidence-dir <尚不存在的新目录>` 保留脱敏日志、本次测试配置/RSA
及 profile，服务仍清理；目录保持私有（0700，测试私钥/配置0600），profile 含本次一次性
登录状态。不要公开该目录或导出真实/全局凭据。

修前同 JWT A floor=55、空 B 应 seed 50 实得 0 的 red，修后同 session 双缓存、
跨 200 页早期缺口的当前 Solid Chrome 真应用、重载拒绝污染台账、显式初始化、
原 UUID/真实 PG receipt 和每 profile 最多一个 OPEN socket 的证据，见
[交付台账](../sprint/FRONTEND_DELIVERY.md)。cycle-003 的同一脚本另注入**仅本 profile
准确 cache 台账 key** 的 `Storage.setItem` 失败：修前恢复动作缺失 red；修后保持同一
session/cache/注册数，从 floor 207 完整补 207 条跨页缺口，先证明早期正文不在真实
REST head100，再核对完整回放/屏障后 ACK 与原 UUID 的 PG receipt、草稿和 B floor。
持续故障单次重试、无自动循环、每 profile 最多一个 OPEN socket 也实际验证。
SQL 有界历史 fixture 使用递增 ULID 形状 ID，避免随机 UUID 误入 ID 排序的 REST head；
这仍不是完整设备/修改流同步。原 session/legacy/资格回归需独立保留。

cycle-005 的同一 Chrome runner 又加入 `im_cache_application_recovery.py`：在健康在线服务
中，对一个真实合法 native 消息对象注入一次应用拒绝，native close 4002、真实旧连接
关闭及原自动续接都必须发生。仅本次 PG 的短期页读锁使屏障前区间可观测；不人工关闭
socket、不注入 offline、不改线上帧/发送/ACK。有界205行历史＋真实触发消息共206条跨页
回放，早期正文不在真实100条REST head，旧floor/本地台账在新屏障前不推进；同cache/
session/注册数、原UUID真实PG receipt、草稿及最多一个OPEN均验证。Node/Solid mock
同步遵守浏览器关闭码与异步 CLOSING→实际close→CLOSED，不用 mock 替代 native 证据。
本轮命令/失败与本机结果见[交付台账](../sprint/FRONTEND_DELIVERY.md)，独立review另行进行。
