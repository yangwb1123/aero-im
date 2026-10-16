# 登录会话独立投递游标（0254）

## 范围与不变量

session 兼容协议按 **participant + 登录 session + room** 保存 delivery LKG。
当前 Solid 已在此基础上显式选用 [0256 易失缓存实例协议](cache-delivery-cursors.md)，
增加同 session 内的独立 cache 凭据/floor；本页保留 session-only 语义。
不同登录不继承彼此或旧 participant/room 游标；正常 refresh-in-place 保留 session。
`delivery_ordinal` 是累计创建回放 floor，bus seq 仅诊断，业务已读仍独立。
浏览器台账只保存有界 ID/ordinal，不是持久消息正文缓存。

**这不是完整设备同步**：同一个 JWT/session 被多个标签页或浏览器复用时仍共享服务端
floor；当前 Cache 协议已解决易失应用缓存的独立续接/丢失初始化，但不是独立设备
认证、持久正文或完整编辑/撤回/删除修改流。
已登记 session 房间的资格 ABA 现由 [0255 资格证书/保守重连](delivery-eligibility-epochs.md)
围栏，不在同 socket 换证，也不修复迁移前已污染的 floor。无 cursor 的首次种子仍只取最新 50 条，旧历史
走 REST；当前页 head 复检不是完整同步。没有承诺跨节点逐事件即时撤销。

## Wire 与当前 Web

- session-only 客户端请求 `cursors=1&cursor_scope=session`；当前 `ChatShell` 请求
  `cursor_scope=cache`，缺 Cache capability 不降级。原 `WsClient` 的 session 默认值
  仅为兼容调用者保留，不代表当前 Solid 选择。
- 服务端只从**已验证 access claims** 绑定 participant/session/过期时间；不接受客户端
  选择 scope id。PAT/sid-less token 仍不进入 WS，未知 scope query 统一脱敏 400。
- `welcome` 宣告 `delivery_session_cursor_v1`，随后在任何 replay 之前发送
  `delivery_scope { session_id }`。scope 只选择台账，**不授予房间 ACK 权限**。
- 原 `delivery_ready` 和动态 `delivery_room_ready_v1` 的 replay→barrier→live gate 保留。
  session 模式 ACK 还要求该 socket 的房间屏障已成功排队，其他连接不能代为登记。
  0255 将该登记绑定到回放开始时的连续资格证书，变化后旧 socket 关闭/原路径重连。
- 应用成功→本地持久化→ACK；仅服务器 scope 应用成功后打开
  `aero_session_delivery_cursors_v1:<participant>:<session>`，不迁入旧台账。
  同 session 重连不清 seq/since；确认切到另一个 session 才清旧候选/seq/since。
  缺失、畸形、重复或未声明 scope、控制帧应用失败均关闭且不认证后续前缀；写存储失败
  不 ACK，也不回落旧账户台账。候选/持久 room 集合有界，异常超大存储记录拒绝恢复。
- 旧客户端省略 `cursor_scope` 仍使用原 participant/room 表；session 兼容调用者连旧
  gateway 时只能按旧 capability 使用旧协议（当前 Cache Web 则 fail-closed）。**混合旧 gateway 或降级不能宣称会话隔离**，
  不把 session pending cursor 导出到旧台账。

## 存储、提交点与清理

`session_delivery_cursor/` 复用 primary PG、原消息 ordinal，不新建传输/outbox。
`session_delivery_cursors` 通过 composite FK 约束 session 的真实 owner，房间和 session
硬删除 cascade。ACK 事务按 workspace/有效成员/账户→room/成员→session→cursor 取锁，
复检停用/删号/mandatory 2FA、会话归属/吊销/当前 token hash blacklist，并验证真实
message/room/ordinal 对应。取 session 锁后及 cursor 写等待后分别用 DB 实际时间复检
已验证 token 的截止时间；过期写回滚。没有外部 I/O 持锁。

每 session 最多 512 行，session 锁串行化新行配额；上限拒绝新增但允许原房间继续推进，
其他登录独立。临时写失败沿用 best-effort：保留旧 server floor，可能额外回放，
不是“客户端写 socket 就证明服务端已持久化”。监控 ACK 日志、表行数、锁等待/死锁及
P95/P99；新增事务围栏不能当成规模/容量验收。

会话 `revoked_at` 更新与该 session cursor 清理同事务，迟到 ACK 不能重建；正常原位
轮换不清台账。`ParticipantRepo::delete_participant` 显式清新 PII 表，room clear 同时清
新旧投影。账户模块仅等价拆出 `participant/profile.rs` 以保持文件尺寸，不改资料语义。
未 logout/撤销的旧 session 元数据及其 cursor **没有另加按年龄 GC**；不能从 access
TTL 猜 refresh 到期时间。需要监测累积并按既有会话治理撤销，额外保留策略须另行定义。

## 部署与回滚边界

1. 获运维授权、备份与维护窗后才操作真实部署。本批仅一次性本机环境。
2. 重建实际迁移 CLI，再执行完整迁移。0254 additive，**不复制旧 floor**；新增
   auth-session composite index/FK、表和 trigger 会取锁/扫描，不承诺无停顿。
   已在本机复现重跑 DDL 与活跃 ACK 并发的表锁死锁；**必须 drain 写入**，幂等检查
   在独立无并发写入库执行，不声称迁移支持 live-writer 混跑。
3. 要提供会话隔离，应让相关 gateway 与当前 Web 都支持新协议，drain 旧连接并核查
   scope/ACK 实际落新表；只检查 capability 或表存在不足以证明接线。
4. 回滚优先保留 additive schema/独立 floor；不要把新表合并回 participant floor，
   不批量补写 ACK。退回旧 gateway 只有旧协议能力，可能需要重新加载历史，不是无损同步。
   完整部署/恢复/容量演练与消息分区 table exchange 仍待，不能外推本机协议结果。

## 锁等待/过期证明的测试阶段

cycle-004 捕获到一次自然 fixture 失败：2 秒 scope 在 canonical 上游治理锁队列中
耗尽，真实 `advance()` 提前返回 `InactiveSession`，旧观察器却仍等 INSERT。
该次 floor 未动，不能拿它证明“cursor 写等待后回滚”；无锁图的历史失败不推定同因。

当前 public `advance()` 与 phase fixture 使用同一个 private owning-transaction 实现，
原 canonical、不可变资格证书、session→cursor、配额与锁后/写后 DB 时间检查均保留。
fixture 仅在同一 candidate 事务预取得待测阶段之前的真实锁，然后才创建原 DB+2 秒
scope；生产请求的 verified scope 不改期，不新增运行时开关或旁路持久化。

观察绑定 candidate PID、目标 SQL、Lock 状态及有界递归 blocker 图，提前完成时报告
真实结果/SQL 错误并拒绝认证目标等待。session/cursor 过期用例分别要求到期前及 DB
实际到期后仍在目标锁上等待，释放未改行的 locker 后必须 `InactiveSession`；cursor
的 message/ordinal/seq/updated_at 全量不变，随后有效 public scope 可正常推进。
新增 direct、真实 tuple/transaction 间接队列、提前 SQL 错误，以及 public 入口受控
上游过期→`CompletedBeforeTarget` 回归，都由原 session runner 的 db_tests filter
自动执行，无需另开测试开关。成功日志可用 `--show-output` 保留准确状态行和锁图：

```bash
# DATABASE_URL 只能指向本次 owned、全新完整迁移的一次性库
cargo test -p aero-storage --lib --locked session_delivery_cursor::db_tests:: \
  -- --ignored --show-output
# 换另一全新库再跑串行，不将复跑计作新用例
cargo test -p aero-storage --lib --locked session_delivery_cursor::db_tests:: \
  -- --ignored --show-output --test-threads=1
```

本机多 fresh 库证据见 [交付台账](../sprint/FRONTEND_DELIVERY.md)；这是测试证明修复，
不是业务 TTL、治理范围、在线 DDL、容量/延迟或 cycle-002/003 独立验收结论。

## 可复跑验收

```bash
export RUSTUP_TOOLCHAIN=1.93.0 CARGO_BUILD_JOBS=8
cargo build -p aero-server --bin aero-server --bin aero-cli --locked
pnpm --dir web build
python3 scripts/session_cursor_pg_smoke.py \
  --pg-image aero-notification-prefs-pg16:local --toolchain 1.93.0 --jobs 8
python3 scripts/ws_session_cursor_smoke.py \
  --pg-image aero-notification-prefs-pg16:local --redis-image aero-notification-prefs-redis:local
python3 scripts/ws_room_cursor_smoke.py \
  --pg-image aero-notification-prefs-pg16:local --redis-image aero-notification-prefs-redis:local
python3 scripts/im_browser_smoke.py --isolated \
  --pg-image aero-notification-prefs-pg16:local --redis-image aero-notification-prefs-redis:local
```

每组全新完整迁移 PG，脚本只清自己记录的容器/目录/PID，不继承供应商凭据。
PG runner 要求实际执行 ignored、拒绝零用例并按名称去重；legacy filter 的子串复跑不累计。
真实双登录 WS 检查与原双 profile Chrome UI 旅程分开记证据，不冒称已做同账户多物理设备
或供应商/生产验收。实测版本与日志见 [交付台账](../sprint/FRONTEND_DELIVERY.md)。
