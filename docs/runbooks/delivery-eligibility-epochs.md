# Session 投递资格代际围栏（0255）

## 有界交付，不是完整同步

Session/Cache 模式下，已登记房间发生 leave→rejoin、工作区停用→恢复等资格 ABA，
旧 socket 的屏障不得再授权累计 ACK。旧 floor 保留；发现旧证书时关闭整个旧
socket，由原唯一 `WsClient` 重连，从原 session/room floor 完整向前分页回放。
**不在同一 socket 换证**，不清 floor 退成最新 50，不增加客户端 ACK 字段或第二传输。

发现点是 ACK 提交、已登记房间重复 join，以及回放/最终屏障复检；不是逐事件即时
断开保证，也不承诺通话无中断。Legacy participant/no-cursor 模式仍保留，**没有获得
本轮 session 连续资格保证**。

## 持久 stamp 与事务

0255 只在既有父/成员行增加不透明 UUID；不新建 participant-keyed PII 表。

| 行 | 字段 | 实际变化时旋转 |
|---|---|---|
| `room_members` | `delivery_incarnation` | 每次真正插入（显式带旧 UUID 也重新生成）；删除/重加不能复用 |
| `workspace_members` | `delivery_access_epoch` | 真正插入、工作区停用/恢复 |
| `workspaces` | `delivery_policy_epoch` | `require_2fa` 真变化 |
| `participants` | `delivery_security_epoch` | kind/删除状态真变化、TOTP 有效激活状态真变化 |

仅比较相等，不把 UUID、时间戳、`xmin` 当单调时钟。重复 join/重复停用、未激活
TOTP、通知偏好、普通角色和显示资料更新不无故旋转；事务回滚同时回滚 stamp。
DB trigger 覆盖旧 writer/直接 SQL；停用不遍历全部房间。TOTP INSERT 与停用
INSERT/DELETE 的 additive statement fence 在子行锁之前进入既有治理锁序。

授权 policy writer 在治理行锁前声明 `workspaces` 的 ROW EXCLUSIVE 表写意图，再
`lock_membership_governance`，避免持有 root 行锁后才等待 identity/TOTP 的 SHARE
表锁。多语句 SQL 若会修改 workspace root，也必须先声明关系写意图、再进入治理
围栏，不能先锁子行再补父锁。这里不是对所有存量业务锁序的审计或零死锁承诺。

`delivery_eligibility/` 证书绑定 participant/room，字段私有、不序列化、不从客户端取值。
回放开始捕获一次；每页前后、预留最终有界输出容量后都比较**同一份证书**。初始
多房间屏障还复检较早完成的房间。仅成功排队屏障后，connection-local map 才登记。
无网络/provider I/O 持业务行锁。

ACK 在原 canonical `aero_effective_room_access` 事务锁**实际取得之后**另语句读取
stamp，再取 session→cursor 锁（0256 Cache 模式为 session→cache→cursor）；原消息/ordinal 归属、当前会话、512 行配额、锁后及
阻塞写后的 DB 实际过期检查不变。区分 Advanced/NoChange/StaleEligibility/
AccessDenied/InactiveSession；临时 DB 错误不冒充代际变化，不推进候选。

GDPR tombstone 旋转父行 security stamp；原 session cursor 显式清理继续生效。
没有新增年龄 GC，不从 access TTL 推断 refresh 保留期。

## 当前 Web 与恢复

实际入口 `index.html → src/main.tsx → App.tsx → ChatShell.tsx` 继续复用 `web/ws.js`。
服务端 `delivery_resync_required` 只是 best-effort 提示：服务端自己取消/关闭连接，
不依赖提示送达或客户端配合。客户端若收到提示，在回调前冻结 ACK/候选，保留
同 session 的 durable ledger/seq/since，走原重连/共享 refresh；迟到旧 socket 事件
和 pause 回调仍受原 generation 围栏。

恢复屏障之前不恢复 ACK；先应用→持久化→ACK。新增回归发现 replay 存储写失败时，
旧 durable 高水位仍可能被恢复发送；现在区分 stale ledger no-op 与真实写失败，后者
隔离该房间直到另一连接回放，不能借旧 ledger 认证失败的候选。

0255 本身不提供独立 cache 身份；后续 [0256 易失缓存协议](cache-delivery-cursors.md)
已补同 JWT/session 的独立凭据/floor 与显式丢失初始化，仍复用这些资格证书。
session-only 多缓存仍共享 server floor；硬件设备认证、持久正文、完整编辑/撤回/删除
修改流与历史已污染 floor 的修复均未交付。
cursorless 最新 50、REST 旧历史、每页 200 的完整 server-floor 创建回放语义不变。

## 发布/降级硬边界

- 必须经授权的维护窗、备份、drain 写入并重建实际 CLI 后完整迁移。
  0255 additive，但四张表的默认值/约束/trigger DDL 会取锁；幂等只在无并发写入的
  一次性库演练。**未修复或承诺 0254/0255 在线 DDL 安全**。
- 旧 session 客户端连接新 gateway 无需改 ACK 字段，也受服务端围栏；缺点是保守
  重连。旧客户端若仍选 participant 协议，不可称获得本保证。
- **旧 gateway 不比较证书，混跑/降级不安全**。要提供本保证必须统一 gateway 并
  drain 旧连接；不能从 schema 已存在或旧 writer 会旋转 stamp 推断旧 ACK 安全。
- 回滚保留 additive schema/原 floor，不合并游标、不批量认证 ACK、不宣称无损发布。
  本轮未做 staging/生产部署、容量/P95/P99、供应商或完整分区 cutover。

## 可复跑的本机证明

```bash
cargo build -p aero-server --bin aero-cli --bin aero-server --locked
python3 scripts/membership_epoch_pg_smoke.py \
  --pg-image aero-notification-prefs-pg16:local --toolchain 1.93.0 --jobs 8
python3 scripts/ws_membership_epoch_smoke.py \
  --pg-image aero-notification-prefs-pg16:local --redis-image aero-notification-prefs-redis:local
pnpm --dir web build
pnpm --dir web test
python3 scripts/im_browser_smoke.py --isolated --membership-epochs-only \
  --pg-image aero-notification-prefs-pg16:local --redis-image aero-notification-prefs-redis:local
```

全 Chrome 原旅程不带 `--membership-epochs-only`，也串接上述新旅程。
`--evidence-dir <新目录>` 仅配 `--isolated`，保留本次私有日志/profile（目录 0700，
须尚不存在），服务仍正常 drain/销毁；不带该项则沿用临时目录清理。新旅程增加第二
房间后，原旅程最终撤权 fixture 通过可见 UI 等待就绪并明确选回原房间，原断言保留。
PG runner 每组
fresh 完整迁移库，DDL 与 active ACK 分开；确实执行 ignored、拒绝零用例、按全名去重。
WS 覆盖已登记房间两类 ABA×是否重复 join、其他 socket 不代授、跨 200 页恢复、等待页
期间 ABA，以及临时查询取消不授 session ACK/原未登记 socket 可重试。Chrome 用实际
Solid 页面显示早于 head100/latest50 的缺口消息，核对同 session、最多一个 OPEN socket
和原可靠队列 UUID 的真实 PG receipt。历史 fixture/只读观察仅使用本次 owned PG。

本轮实际通过/失败、命令、版本和日志见 [交付台账](../sprint/FRONTEND_DELIVERY.md)；
原 [session runbook](session-delivery-cursors.md) 的独立登录/轮换/撤销语义继续保留。
