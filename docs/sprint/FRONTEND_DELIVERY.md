# Aero IM 分阶段交付台账

用户已授权逐步实施此前 S0–S5 规划。本文件记录实际交付，不把接口存在、mock 测试或本机结果写成生产验收。保留在途 `AGENTS.md`；不执行生产切换或覆盖其他修改。

## 顺序与退出条件

| 阶段 | 范围 | 退出条件 | 当前状态 |
|---|---|---|---|
| S0 | 当前入口契约、渐进拆分、桌面/移动异常态、测试底座 | 既有发送/冲突/会话/Canvas 不回退；实际加载新模块 | 实施中 |
| S1 | 工作区、邀请、目录/DM、历史、附件、未读、个人安全 | 两名新用户无需 curl 完成加入、协作、文件收发与安全设置 | 基础及线程/通知/资料/偏好首批扩展本机通过；完整体验仍实施中 |
| S2 | 搜索、AI 引用、行动项、任务、投票 | 引用可定位、写操作确认、重试不重复创建 | 首批协作闭环本机验收通过；扩展项待完善 |
| S3 | 角色、审计、Webhook、治理 | 有效角色与提交点鉴权；真实页面操作可验收 | 邀请、成员角色/移除、审计筛选/当前页 CSV 与房间 Webhook 首批本机通过；其余治理/完整导出待实施 |
| S4 | 设备、1:1/群通话、字幕/复盘 | 状态机与代际隔离；浏览器媒体及真实网络独立验收 | 待实施 |
| S5 | 创作者、观看页、直播互动、音频及恢复 | 音频/音画/重连可测；不以视频通路推断音频通路 | 待实施 |
| 正确性流 | 多设备同步、版本化向量索引 | 先复现，再回归、迁移与修复 | 待实施 |
| 运行验收流 | 容量、供应商、公网媒体、RPO/RTO | 有环境/凭据/运维授权与实测证据 | 待环境 |

## 本轮契约核对

- 实际入口是 `web/src/App.tsx` → `web/src/ChatShell.tsx`，不是旧 DOM 页面。
- `GET /api/workspaces` 只返回当前有效可访问工作区。
- 房间列表支持 `?workspace_id=`；创建必须带当前工作区，不能切换后仍写默认工作区。
- 工作区目录：`GET /api/workspaces/:id/directory?q=&limit=&offset=`，返回 `participant_id/display_name/kind/title/pronouns/timezone`，**无邮箱**。
- 本人工作区角色来自 caller-private `/api/workspaces/:id/membership` 的当前有效成员边，独立于成员分页；`created_by` 不等于当前 Owner。UI 可见性不是授权；服务器仍复检权限。
- 邀请明文 token 只在创建时返回；接受是持久幂等，必须检查 `membership_active`，不能将重复兑换误当作恢复被移除成员。
- `/api/dm/:participant_id` 的私聊属于**默认工作区**。目录来自其他工作区不改变这一语义；UI 必须明示并切换到返回房间的工作区，不伪造跨租户私聊。
- 历史：`before` 向前翻页，`since` 向后补齐，两者互斥；分页应保留滚动锚点、归并当前版本、不混入临时发送 ID。
- 当前 API 令牌轮换和可靠发送保持原实现；不重新建设 outbox、幂等或第二个 WebSocket。
- 真实浏览器发现 `Room` DTO 缺 `workspace_id`，已在 common 模型及所有仓储投影补齐；跨工作区列表从实际 DB 列读取，定域查询从已绑定的 SQL 条件取得。前端仍拒绝缺失/不匹配归属，不从创建者或当前界面推断。
- 邀请有效期是 `expires_in_secs`，**不是** `expires_in_hours`。创建响应新增 canonical RFC3339 `expires_at`；未知请求字段返回错误，避免拼错有效期变成永不过期。
- 2FA 以当前验证码执行启用/禁用/恢复码；密钥及恢复码仅临时展示，关闭清除。即使面板关闭，已确认的安全变更仍刷新工作区有效访问列表；失权不允许以“保留草稿”取消缓存清理。
- 业务已读使用 `/api/rooms/:id/read` 的 `last_message_id`，与 delivery ACK/ordinal 分离。本轮仅显式标记当前已加载的最新服务器消息，不把收包或乐观 ID 当成阅读。
- 搜索/AI 仅当前房间，模式/条数有界；原消息定位重新 GET 并复检房间和生命周期。付费操作使用稳定 UUID，原请求重试保留相同问题/模式/键；UI 不将模型输出渲染为 HTML，也不把引用当成可信保证。
- 行动项提取使用 `persist=false`，只生成文本预览及引用。用户可编辑最多 20 个标题；确认调用 `/api/rooms/:id/tasks/batch`，不再次调用 provider，不自动分配负责人或绑定来源。确认列表每项不超过 512 UTF-8 字节。
- 任务/投票创建新增可选 `client_create_id`，旧客户端仍兼容；新 UI 必须使用 UUID。迁移 `0251_collaboration_create_receipts.sql` 使资源与创建凭据同事务提交，按当前 actor/room/kind 隔离，复检当前访问，拒绝同键改输入，删除资源后也不重新创建。participant tombstone 显式清除新凭据表。
- 用户确认的批次复用现有 `task_action_item_batches`，新增请求 fingerprint 拒绝同键改标题；旧 AI `persist=true` 保持原 first-result replay 语义。
- 原操作先写入账户/房间绑定的本地意图，再发出请求；存储失败不出网。不明结果保留输入和键，关闭/重载不自动发送，可刷新对账并显式重试。放弃本地记录不等于撤销服务端操作。
- **投票真实语义**：单选替换，多选幂等追加、不能撤销。UI 不改变后端语义；详情新增当前调用者的 `my_option_idxs`，匿名投票仍不暴露其他人的身份。多选总选择数不是投票人数。
- 协作列表为最近 100 条，打开且可见时每 15 秒重新鉴权读取；仅请求选中投票详情，共享 WS 的 `msg:poll`/重连触发有界刷新。任务暂不承诺逐事件实时同步。
- 线程沿 `reply_to` 最多解析 16 层到 canonical root；按服务端**直接回复**语义读取，每页 50 条、独占 `after` 游标、只保留当前页显示窗口。关注状态新增 caller-private GET，复用已有仓储当前权限围栏；通知级别为 `all/mentions/none`，不解除独立静音或 DND。回复复用原可靠发送/UUID/持久队列，文本预检 8192 UTF-8 字节。
- **线程全部已读**遵守现有服务端“处理时刻”语义：明确确认包含未加载的历史回复；结果不明后重试需再确认可能包含新回复。不开线程自动已读，不将它与当前房间消息已读或 delivery ACK 混用。
- 通知收件箱仅当前接收人，50 条 `before` 游标分页；显式标记单条/这一页的原 ID，打开消息不自动已读。共享 `msg:notify`/重连与可见时 30 秒采样更新计数，不另建 WS。
- 跨工作区定位**复用现有** `/api/messages/:id/context?window=1&consistency=strong`；保留 `target/messages/has_more`，从真实房间新增 `workspace_id`。再走已鉴权房间列表切换及 fresh GET 定位；不凭通知推断租户，关闭/切换后的迟到 lookup 不导航。
- 个人资料 PUT 明确替换五项字段、空白清除；单独 PATCH 状态只改文字/表情/有效期，期限从服务端处理时刻计算，结果不明先刷新，不承诺相对期限重复写入严格幂等。昵称最多 64 UTF-8 字节，资料字段最多 128 Unicode 字符；关闭清理，不将 PII 写浏览器存储或自动加载远程头像。
- 工作区/房间选择按账户保存有界 ID 偏好，恢复仍核对当前有效工作区及房间列表；偏好不授予权限，存储不可用不影响当前会话。下拉 option 显式受当前选择控制，避免刷新列表后浏览器显示另一工作区。
- 邀请列表新增默认 50/最多 100 的独占 ULID 游标分页，保持数组响应；生产仓储读取有界并保留有效管理员事务围栏。撤销复用自然 ID、当前归属/角色及事务审计；不移除已加入成员，已撤销邀请的当前明文展示清除。列表拒绝其他租户和泄露 token/hash 的响应。
- 成员列表新增默认 50/最多 100 的独占 participant-ID `after` 游标；数组响应保留，并增加姓名/kind/有效访问快照。原仓储完整导出读取不变。本人身份独立查询；读取事务复检账户/成员/停用/2FA，页面不能从当前批次推断完整 Owner 数。
- 当前 UI 可由 Owner/Admin 修改普通成员角色、移除成员及非 Owner 自行离开；Admin 不能管理或授予 Owner，Guest 角色调整仍走专用治理。所有操作明确确认，写入保留自然目标 ID 和原 `expected_role`；旧客户端该字段可省略，冲突 409 要刷新并重新确认，不自动重试或复活成员。
- 成员角色变更及移除的审计由原提交后补写改为 `AuditRepo::append_in_tx` 同事务；保留全域治理锁序、最后有效 Owner 和频道 Owner 数据库守卫。结果不明仅保留内存中的原输入供手动重试，不声称 exactly-once；关闭/放弃不撤销服务器操作。
- 可见时每 15 秒有界复检工作区有效列表；成员面板同时复检本人身份和当前页。后台检查不积累并发；失权强制清理租户缓存/草稿，不可被普通切换确认取消，不承诺跨节点逐事件即时同步。
- 审计 JSON/CSV 共用 AND 筛选及严格倒序 `before`，修复原有“加筛选后忽略游标”。HTTP 缺省 200、合法 1–200，当前 UI 固定 50；action/actor/target 精确匹配，after/until 为 RFC3339 包含端点，表单草稿不改变已应用查询/导出。两条路由均在 primary 事务内复检当前有效 Owner/Admin、停用/删号/mandatory 2FA，不复用入口权限快照。
- 审计仅保留当前一页内存，JSON/CSV 服务端及客户端成功响应均限 2 MiB，后者在流读取时执行预算；响应 `private, no-store`/`nosniff`。详情只转义文本、最多显示 4096 字符，目标不自动导航，关闭/切租户/失权清理，打开且可见时 30 秒/visibilitychange 有界复检。CSV 是重新查询的当前筛选/游标最多 50 条，**不是全量或严格显示快照**；明确确认敏感下载、复用共享 Blob URL lease 并释放，设备已保存文件不受页面清理控制。公式/控制前缀按文本转义，原始 DB/JSON 证据不改；可选 HMAC 仍覆盖实际 CSV 字节，UI 不宣称已校验签名。

- 房间 Webhook 维持既有共享权限：当前有效房间成员可创建/撤销，不限创建者；只有当前有效工作区 Owner/Admin 可读投递日志/DLQ 和单条重排。读取/写入分别在 primary 事务复检租户、成员、账户/停用/2FA；Incoming 仍拒绝 Direct/标记群 DM，撤销清专用 Bot 成员边而不删历史消息。UI 不推断角色，降权只清管理员详情，确认整房失权才强制清房。
- 新增递增迁移 `0252_webhook_operation_receipts.sql`，扩展原事务回执表的 Hook 创建/重排 kind，**不另建 outbox/lease**。创建可选 `client_create_id`、重排可选 `client_requeue_id`，旧调用仍兼容；新 UI 固定 actor/room/kind/目标/输入/UUID。匹配创建重放只返回原 ID，不更换或再次暴露 token/HMAC；同键改输入 409，重排重放不会再次推进后来失败的新代际。当前权限及活跃 Hook 围栏仍先于重排回执；审计与首次创建/撤销/重排同事务，GDPR 复用已有显式回执清理。
- Hook 列表两个方向独立倒序 `before`、服务端各最多 100；日志服务端最多 200，UI 均固定 50 且只留当前页。列表不取 token/hash/HMAC，日志 SQL 不取原 body/headers/claim token，错误截取 2048 字符；两端成功 JSON 预算 1 MiB、响应 `private, no-store`/`nosniff`，超限拒绝而非截断。出站 URL 向房间成员可见，应避免在路径/查询参数放凭据；不是创建者私有配置。
- Hook 原写意图仅面板内存保留，不自动发送；刷新核对后人工确认原键重试，关闭/放弃不是服务端撤销。生成凭据只首次临时显示，5 分钟/隐藏/关闭/切房/卸载清除，隐藏时返回的迟到凭据不入 DOM，也不写浏览器存储。打开且可见时 15 秒有界复检，迟到/错租户隔离，不新建 WS。真实外发仍用既有 DNS/SSRF 地址钉扎、HMAC、持久投递、claim fencing、退避及 DLQ；不承诺外部 exactly-once，撤销不能召回已开始的 HTTP。

## 验证记录

- 开始时类型检查因相邻 `../iris-ui` 未安装、未构建失败。
- 已按冻结 lockfile 安装并构建 Iris 的既有依赖；未改 Iris 源码或依赖版本。
- 修改代码前：`pnpm run typecheck` 通过；`pnpm run test:solid` 通过。
- 当前前端：typecheck、完整 `pnpm test`、lint、生产 build 通过。最新 S3 Webhook 现场结果为 **Node 192 + Solid 210 = 402 tests**，Solid 21 files；此前审计为 Node 189/Solid 193，成员为 Node 186/Solid 180，S1 扩展/S3 邀请为 Node 185/Solid 164，S2 为 Node 181/Solid 127。仅记录现场快照，不写入操作规范当固定计数。Node 的 localStorage ExperimentalWarning 为环境警告。
- S2 新增契约/页面测试覆盖预览不写入、编辑后确认、UTF-8 上限、取消、原 UUID 提取重试、写入前持久化、重载恢复、不明响应、存储失败、跨房间结果隔离、撤权清理、订阅释放和单/多选真实语义。
- S2 的 workspace check、Clippy、lib 测试及 `authz_lint` 均已运行并通过。lib 第一次运行在既有 `aero-ai::worker::tests::run_loop_sets_queue_depth_gauge_during_a_batch` 失败，单独复跑及完整原命令复跑通过；记录为指标测试抖动，不宣称已经修复。Clippy 有存量 warning，受影响新增代码没有新增 warning；尾部某 crate 的 passed 数不是工作区总数。
- S2 在全新、完整迁移的一次性 PostgreSQL 中实际运行 ignored 测试：新创建凭据/确认批次 5 个、原任务 1 个、投票 11 个、原行动项批次 6 个，各组均已通过。覆盖并发同键、改输入冲突、编辑/删除后的 replay、失败回滚、当前权限复检、匿名语义和 GDPR 清理；不是全部 PG 集成测试验收。增加 actor/room 隔离及本人选项断言后的新 5 个测试再次通过；后续原组/额外 erasure 组的同次重跑因工具超时中断，不记为通过。已核对临时 cwd/PID 并 drain，仅清理该次命名容器和临时目录。
- S2 当批格式、truth-check、file-size-check、web-check、migration-immutability、dependency-check、`git diff --check` 通过；零调用 builder 与存量尺寸 warning 未强接/重构。该批迁移仅新增 0251，未改历史 SQL；已重建实际 server/CLI 后在全新库 migrate。
- `scripts/im_browser_smoke.py --isolated` 已运行：真实构建产物 + 两个独立 Chrome profile（其中一个移动 viewport）+ 全新 PG/Redis/NATS + 临时 gateway/RSA/随机本机端口。通过 UI 注册、工作区创建、邀请接受、目录授予房间、刷新房间、跨用户实时消息、房间附件单独发送/下载字节、显式已读、目录 DM、历史分页、IME、真实 TOTP/恢复码，以及真实 FTS/定位和无 provider 的摘要/问答。
- S2 扩展 smoke 已通过：任务创建成功响应丢失 → 重载 → 原键重试不重复，状态更新及授权源定位；真实退化 AI 预览 → 编辑确认 → 批次响应丢失/重试恰好两条；双用户投票实时 tally、本人已选项、多选追加/响应丢失重试、单选替换及创建者关闭/远端禁投。通过当前 UI 和真实服务端；只在浏览器测试 profile 注入响应丢失，不 mock 持久化。
- S1 扩展/S3 邀请的完整双 profile Chrome smoke 已通过：线程关注/级别/可靠回复/显式全部已读，caller-private 通知独立已读及跨工作区 fresh 定位，工作区/房间恢复，昵称/资料/状态期限保存；邀请已用状态、未用链接撤销、明文清除及另一 profile 兑换拒绝。此前 S1/S2 旅程一并复跑通过。
- 真实启动初次暴露重复 context 路由，已删除新增实现并扩展既有接口；随后浏览器发现刷新 option 后选择显示错位，已修复并补回归。定位标记改为房间绑定状态，在 REST/WS 对象替换后保留；新测试覆盖同 ID 新版本归并。失败阶段不记作验收通过。
- 本批 workspace check、Clippy、lib、鉴权 lint 8 项及工程门禁已通过；Clippy 保留存量 warning，受影响代码无新增 warning。长 Rust 命令链曾达到工具时限，后续单独完整 lib/鉴权复跑通过，不将中断当作成功。邀请仓储在尺寸守卫范围内拆到 `invitation/mod.rs`/`listing.rs`/`tests.rs`，公开路径不变。
- 全新、完整迁移的一次性 PG 实跑 **10 项邀请 ignored 测试**，包括新增分页上限/租户隔离/撤权及原创建、到期、撤销、并发兑换、重放和事务审计；不是全部 ignored 测试验收。未新增本批迁移，历史 SQL 保持不变。
- S3 成员本批 workspace check、Clippy、完整 lib、鉴权 lint 8 项与工程守卫通过；受影响代码无新增 Clippy warning。全新完整迁移 PG 实跑成员组 11 项，覆盖新增分页/独立身份/旧角色冲突/原子审计/失败回滚/等待撤权/并行同 actor 读取/自离，以及原有效访问与 Owner 守卫。首次并行有 4 项死锁，定位到新增等待撤权 fixture 在全域治理入口前锁目标工作区；已使 fixture 遵守生产相同锁序，不简化生产围栏。随后该组完整并行及 CI 的 `--ignored --test-threads=1` 串行均 11 项通过；保留首次失败日志，不外推所有 ignored/治理并发均已验收。
- 扩展后的真实双 profile smoke 通过末位 Owner 降权拒绝、Owner 授予 Admin、Admin 不管理/授予 Owner、本人降权后管理面清除、移除成员，以及另一 profile 有未发送草稿且原生确认返回 false 时强制清理租户。前述 S1/S2/邀请旅程一并复跑；仍仅 localhost/disposable。
- smoke 新段最初有 CDP 全局 `const` 重声明，已改块级隔离。后续跨租户定位出现目标已显示而收件箱未关闭：补上有界等待连接的消息 DOM、关闭/切换的持续取消检查，并阻止导航中刷新列表和后台刷新抹去操作错误；单元回归及无诊断代码的完整浏览器重跑通过。失败阶段不记通过。
- S3 审计本批 workspace check、完整 lib、Clippy、鉴权 lint 8 项、前端 typecheck/test/lint/build 及格式/truth/尺寸/web/迁移不可变/依赖/差异门禁均通过；Clippy 仍有存量 warning，受影响审计代码无新增 warning。本批未新增迁移，最终实际 server/CLI 及 Web 构建后再跑隔离验收，本次服务/容器/profile/临时目录已清理。
- S3 审计新增生产 API 图测试及 Solid 契约/页面回归，覆盖 JSON/CSV 共享筛选游标、成功响应字节预算/流取消、UTF-8/控制/时间/ID 输入、错租户/重复游标/筛选失配、表单草稿与已应用查询隔离、当前页分页、转义/截断、失权/迟到响应清理、下载重鉴权及 URL/timer 释放。存储审计拆到 `audit/mod.rs`/`query.rs`/`csv.rs`，HTTP 到 `workspaces/audit_log.rs`，公开路径及事务追加/法务保全/分区维护不变。
- 全新完整迁移的一次性 PG 实跑审计新增 3 项（默认并行）及完整审计 12 项（串行），均通过：AND/游标/时间/租户边界、有界读取、等待降权后拒绝、停用/删号/强制 2FA，以及原事务审计失败回滚/审核/法务保全/分区维护。不是全部 PG ignored 验收。真实双 profile 完整 smoke 通过 Owner/Admin 审计读取、精确组合筛选、改变草稿后下载仍用已应用筛选的 CSV 字节、本人降权清私有数据及 JSON/CSV 均 403；原 S1/S2/成员旅程一并复跑，仍仅 localhost/disposable。
- S3 Webhook 本批 workspace check/Clippy/完整 lib/鉴权 lint 8 项、前端 typecheck/test/lint/build 及工程守卫通过，受影响代码无新增 Clippy warning。HTTP 管理/事件映射及仓储/投递 DB 测试渐进拆分，公开路径与生产 dispatcher/retry/shutdown 接线保留；已重建实际 server/CLI 并在全新库完整迁移 0252，未改历史 SQL。
- 全新 PG 实跑新增 Hook 5 项默认并行、完整 Hook 19 项默认并行及串行、投递 17 项串行，均通过（5 项是 19 项子集，不额外累加）：actor/room/kind 隔离、并发同键、不恢复/旋转凭据、分页/无敏感字段、撤权后重放拒绝、GDPR、创建与两种撤销的审计失败回滚，以及原租户/锁序/claim/revoke/退避/幂等。重排新增回执测试确保同键不重排后来的 dead 代际、同键改目标冲突；不是全部 PG ignored 验收。
- Webhook 真实双 profile 完整 smoke 通过当前 UI 入站创建、202 Bot 消息进入当前时间线、关闭/重开无明文、已提交创建响应丢失后原键重放不增资源/补发凭据、撤销后旧 URL 404、出站私网 URL 注册拒绝、普通成员共享管理及日志/DLQ/重排 HTTP 403、移动水平溢出检查。Owner 基于一次性 PG DLQ fixture 的日志/重排也通过：204 响应丢失后原 UUID 重试只有一次事务审计；保留原投递链，**不代表真实外部接收者/HMAC 网络验收**。
- Webhook 首次页面单测将 fieldset 继承禁用误当 button 自身属性，已改为 `:disabled` 验证；浏览器新增段先因 fixture 超过真实投递尝试上限、首个列表选择器和静态 dead 文案误判加载就绪失败，已修 fixture/等待条件，不放松生产约束。隐藏期间迟到凭据不得重新进入 DOM 的边界已补实现与回归；失败和首次未完成 smoke 不记通过。
- 历史分页数据通过已鉴权 API 注入 fixture；Webhook DLQ 仅在本次隔离 PG 写入 fixture，接收地址为保留 `.invalid` 域、不绕过 SSRF 或声称外部 HTTP 已送达。其他正常加入/协作/文件/安全/线程/资料/治理旅程通过当前 UI 完成。移动校验包含水平溢出，但不是完整触摸、软键盘、屏幕阅读器或物理设备验收。
- 本机 smoke 只清理本次 PID/容器/匿名卷；未变更现存部署。未执行生产切换，未验真实 AI、供应商、公网媒体、容量/SLO 或 RPO/RTO。

## 已接入单元与下一步

- API/DTO/共享刷新按 `core/api` 与 `features/*/api.ts` 拆分，兼容 facade 保持原控制器。会话、编辑、历史、上传/下载、对象 URL、安全块渲染及 `ConversationHeader` 已拆分并接实际入口。投票仓储按 `poll/mod.rs`、`create.rs`、`db_tests.rs` 收口，公开模块路径不变。
- 工作区/成员/邀请/DM、房间创建与强归属检查、文本草稿、分页锚点、附件预算、显式未读/已读、2FA/恢复码及主题切换已接 UI。
- 跨标签页账户切换先卸载旧账户/socket/cache；REST 请求阻止身份错配和旧账户迟到结果，包括 JWT/PID 暂时不一致。账户边界不是多设备完整同步协议。
- S0/S1 新增并实际接入 `MessageComposer`、`threads/`、`notifications/` 与 `ProfilePanel`；线程/通知/资料/选择偏好首批扩展本机通过。仍待 ChatShell 继续拆分、身份详情/更完整线程操作与通知偏好、移动抽屉/焦点/软键盘、离线及更全面异常旅程，不把首批扩展写成全部体验完成。
- S2 首批已接入 `features/collaboration/`：行动项预览/编辑确认、任务创建（可选本人/成员 ID、来源和日期）/状态/删除、单/多选与匿名投票/关闭，稳定写入恢复及真实浏览器验收。仍待任务标题/负责人/日期的完整编辑、人员选择器、历史任务/投票分页、流式 AI 与真实 provider 质量/账单验收；不把首批闭环扩写为全部完成。
- 正确性并行流仍待：设备级 cursor/修改流复现及修复，embedding 内容/模型版本与 CAS/付费 replay 绑定；本轮仅账户边界收口，不能宣称解决了多设备同步或索引竞态。
- S3 邀请列表/撤销、成员角色/移除已接当前 UI 并完成首批本机验证；`workspaces/members.rs`/`mute.rs` 与仓储 `members/governance.rs`/`query.rs` 渐进拆分，公开仓储路径保持。审计筛选/游标/当前页 CSV 与房间 Webhook 创建/撤销/元数据日志/DLQ 重排已接 `features/governance/` 并完成首批本机验证；全量导出体验、其余治理/Guest 异常旅程、通知偏好/静音，以及 S4–S5 继续按阶段推进。真实 staging、供应商与生产操作维持待环境/授权状态。所有规划**尚未完成**。
