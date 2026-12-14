# Aero IM 分阶段交付台账

用户已授权逐步实施此前 S0–S5 规划。本文件记录实际交付，不把接口存在、mock 测试或本机结果写成生产验收。保留在途 `AGENTS.md`；不执行生产切换或覆盖其他修改。

## 当前集成与验收边界

独立批处理增量已集成当前工作树；这是代码集成，不是验收放行。cycle-004 的 PG 证明修复和 cycle-005 的浏览器合法关闭修复已获独立审查认可，随后**整个 cache/recovery 的独立审查结论为 FAIL**。后续 Web 产品化已修初始/resume 查询失败后未退休连接、显式单次存储恢复遭协商拒绝后自动续接两处源码；新增回归与真实浏览器专项，两项均已使用全新 PG 与真实 Chrome 验收通过。整体独立审查的历史结论保留。cycle-006 的 Node red 和此前失败历史继续保留。完整范围与验证分层见 [BATCH_INTEGRATION.md](BATCH_INTEGRATION.md)。

## Web 产品化当前批次与后续顺序

用户要求将 Web 完善为日常可用产品。本轮先收口团队沟通与协作：沿用当前 Solid 入口和已有业务能力，逐段完成用户旅程；S4 通话与 S5 直播继续独立交付，不因服务端已有能力而标记前台完成。

| 批次 | 用户可见结果 | 验收与当前边界 |
|---|---|---|
| 当前：会话入口与恢复 | 工作区内房间搜索、频道/群聊/私聊分类、全部/未读筛选；筛选不改变正在查看的房间，提供返回入口。新团队有创建/加入指引，加载失败提供重试；正常连接隐藏技术缓存提示 | 源码与前端自动测试已通过；两处恢复修复的真实故障专项已通过。桌面/移动完整旅程另记录验收结果 |
| 首次加入到日常协作 | 当前页面可发布公开频道、按名称发现及直接加入。用已知频道 ID 提交申请、查本人状态，管理者在房间审批。联同注册、邀请、私聊、附件、线程与通知定位验证 | 双浏览器验收覆盖公开目录、私有频道申请、响应丢失后的核对以及审批授权；完整日常旅程在集成 smoke 记录 |
| 任务与 AI 日常使用 | 已接负责人修改或清除、截止日期清空、并发编辑版本检查、消息转任务、任务和投票独立分页，以及成员选择后的结构化 `@提及` | Chrome 已验任务原键重试及版本冲突、相同时间戳的任务和投票分页、离线提及与原消息的 Agent 回复。真实 provider 质量及账单另验 |
| 通话 | 当前 Solid 已接一对一设备预检、呼入/呼出/挂断及记录。频道和群聊可发现、加入、离开及在重连后手动重入 SFU 通话 | 双 gateway Chrome 已验一对一音视频、权限拒绝和网关故障收敛。群通话另通过真实音视频和撤权停止 RTP；Safari、物理设备和公网待验 |

首个可交付版本的标准是新用户能自主加入团队、完成沟通与协作，并在断网、存储失败和失权时知道发生了什么、可以如何恢复。自动测试、当前真实页面旅程和部署验收都须有对应证据；本轮尚未达到全部标准。

## 顺序与退出条件

| 阶段 | 范围 | 退出条件 | 当前状态 |
|---|---|---|---|
| S0 | 当前入口契约、渐进拆分、桌面/移动异常态、测试底座 | 既有发送/冲突/会话/Canvas 不回退；实际加载新模块 | 侧栏/消息区拆分、移动导航、离线/重连首批本机通过；其余异常/可访问性实施中 |
| S1 | 工作区、邀请、目录/DM、历史、附件、未读、个人安全 | 两名新用户无需 curl 完成加入、协作、文件收发与安全设置 | 基础及线程/收件箱/资料/选择偏好、各级独立静音/DND、消息/目录身份详情首批扩展本机通过；完整体验仍实施中 |
| S2 | 搜索、AI 引用、行动项、任务、投票 | 引用可定位、写操作确认、重试不重复创建 | 首批协作闭环本机验收通过；扩展项待完善 |
| S3 | 角色、审计、Webhook、治理 | 有效角色与提交点鉴权；真实页面操作可验收 | 邀请、成员角色/移除、审计筛选/当前页 CSV 与房间 Webhook 首批本机通过；其余治理/完整导出待实施 |
| S4 | 设备、1:1/群通话、字幕/复盘 | 状态机与代际隔离；浏览器媒体及真实网络独立验收 | 一对一、群通话及房间通话历史通过首批本机验证。已保存字幕和复盘的读取通过。实时采集及群通话终态收敛继续实施 |
| S5 | 创作者、观看页、直播互动、音频及恢复 | 音频/音画/重连可测；不以视频通路推断音频通路 | 公开创作者和观看首批本机通过。互动、生产网络与设备验收进行中 |
| 正确性流 | 多设备同步、动态加入房间游标、版本化向量索引 | 先复现，再回归、必要迁移与修复 | 首次动态入房、登录 session/易失 cache 独立游标、资格 ABA 证书/保守重连、索引内容 CAS/付费绑定及逐行空间/受控 reindex 首批本机通过；独立设备/完整修改流/历史重建与部署演练仍待 |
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

- S1 通知偏好接当前入口：顶栏账户 DND/一次性暂停、房间通知级别/独立静音、线程独立静音。新增 caller-private `GET /api/notifications/prefs/dnd` 为固定大小快照，不取旧 `/prefs` 的完整静音房间列表；`GET /api/threads/:root/mute` 只读本人，保留旧 `/mutes` 兼容接口但当前 UI 不调用。账户偏好事务锁活账户行，删号后不能重建 PII；房间/线程复用当前有效访问围栏，canonical 线程根同时拒绝删除和撤回。本批没有新增迁移。
- 每日 DND 按 **UTC**，start 0–1439、end 0–1440（24:00），两项同时 null 清除、跨午夜合法、相同端点为空窗口；与绝对 `snooze_until` 分别更新，互不清除。一次性暂停 UI 限 1–1440 分钟，先固定绝对到期时间再请求，重试不延时，原时间已过期则拒绝。自然目标设置可能覆盖另一设备后来变更，不宣称 exactly-once/CAS；不明结果仅内存保留原输入、刷新核对/人工重试，关闭/放弃不撤销可能已执行的写入。
- 修复真实 PG 复现的“房间级别已保存但 dispatcher 未使用”缺陷：复用现有候选、仓储及通知持久工作，批量查级别/静音/DND/snooze，不增加逐接收人 DB 往返。`all` **仅保留现有通知候选，不为每条普通消息新建通知**；`mentions` 按既有服务器 Mention 分类（含广播/群/关键词分类）筛选，`none` 抑制候选。工作区/房间/线程静音及 DND 仍独立抑制，临时偏好读取失败沿用 fail-open；不影响消息时间线/收件箱已有记录/已读或 delivery ACK，不另建 outbox。
- 新偏好 API 返回当前 subject/room/root 归属；当前客户端成功响应限 8 KiB，账户快照固定大小，新读写响应 `private, no-store`/`nosniff`。共享 `createPreferenceEditor` 保留草稿、隔离请求代际/账户/房间、abort 迟到结果；打开且可见时 15 秒有界刷新，关闭/切房/失权清理。静音不取消线程关注，改级别不自动解除静音或 DND。

- 工作区通知入口接 `WorkspacePanel`：复用现有 POST/DELETE `/api/workspaces/:id/mute` 与 GET `/muted`，不加第二套设置或通知链。静音写入新增事务内规范治理锁序及 canonical 有效成员复检，避免入口预检后撤权仍插入偏好；取消/状态继续 caller-private，活账户离开后仍可清理自身旧偏好，状态不证明成员资格。工作区/房间/线程静音与 DND 不互相清除，已有通知/未读/消息/ACK 不变；自然目标/布尔值仅内存保留并人工重试，不用“切换当前状态”重发。
- 新最小 `GET /api/participants/:id/card` 与 `ParticipantCardRepo` 保持原 participant/profile 的**已登录目录公开**语义，不新建租户 ACL、不把身份 kind 当工作区角色。primary 事务按 ID 顺序锁住活 caller/target，删除等待后复检；单条投影不取登录邮箱/头像 URL/凭据，无资料时返回 nullable 字段，过期状态只在读投影隐藏、不改原证据。成功 JSON 两端限 8 KiB，服务端序列化后检查，private/no-store/nosniff；不是 DB 全链流式内存预算。本批无迁移或新 PII 表，沿用原 GDPR 清理。
- 统一只读身份卡接消息发送者和工作区目录；目录先关闭管理面，不叠两个 modal，关闭回到仍存活的管理 trigger。只按明确选择请求、打开可见时 30 秒有界复检，scope/账户/房间变更及关闭/卸载 abort 和清 PII；自填资料转义文本，电话不自动链接，不加载远程头像或存浏览器。状态到期有单个可释放计时器，不冒充在线状态；保留 Iris Tab/Escape/focus trap，并对目录的存活入口补 scope-bound 返回焦点。

- S0 侧栏渐进拆到 `WorkspaceSidebar.tsx`，新建房间表单 owned、工作区变化清理、迟到确认不清新作用域表单；保留原 API/权限/草稿确认/可靠队列/单一 WS。只接受当前实际可访问列表中的房间 ID，拒绝切换不关闭抽屉，确认选房/DM 才关闭；创建错误留在可见导航内，不仅显示到 inert 背景，128 UTF-8 校验一致。创建仍是原接口，结果不明先刷新核对，不承诺新幂等/回执。
- `core/ui/createNavigationDrawer.ts` 与 `navigation.css` 为 ≤620px 的持久导航表面：**不把 `WorkspacePanel` 放进关闭即卸载的 DrawerContent**，始终一个 DOM/owner，原 15 秒失权复检在关闭时仍运行。复用 Iris 公共 focus trap/引用计数 body lock；背景 inert，Enter/Tab/Escape/关闭/遮罩可操作，已打开子 Iris modal 时只观察 body 直属 portal 增删，暂停导航的 trap/ARIA/inert，子层关闭恢复，不观察消息子树或新增轮询。断点切换释放导航锁/trap/观察器并返回存活焦点，media 监听在卸载时释放，单个有界 RAF；`100vh`/`100dvh` 与 safe-area 控制表面高度，未声称物理键盘/屏幕阅读器完成。

- S0 消息区拆到 `MessageTimeline.tsx`，撤回/删除/反应及其结果核对拆到 `createMessageActions.ts`；保留原版本归并、编辑冲突草稿、线程/身份入口、Canvas、附件与唯一 WS。操作反馈/反应缓存按账户/工作区 epoch 清理，旧 scope/卸载后的响应不能写入新 scope。删除不明结果的 fresh GET 保留服务器终态版本/时间，不用旧缓存及客户端时间覆盖；撤回窗口 409 不自动重试。
- `core/realtime/createConnectionState.ts` 只投影现有连接状态及浏览器网络提示，**不拥有 socket、计时器、轮换或自动重试策略**。`ConnectionBanner` 分开初连/重连/登录恢复、等待连接/待确认/失败或不明结果，以及本地存储失败。入队、写入 socket、网络 online 或连接恢复都不算发送成功；原队列仍最多 50 条/24 小时、固定 UUID、原确认超时/有界重试。auth 失效不继续提交，显式重新登录不把待发消息当成功。
- “立即重连”调用原 `WsClient.retryConnection()`，复用原退避/共享轮换；不替换 OPEN/CONNECTING/CLOSING socket，不并发 refresh、不重置 participant/seq/游标。已取消的旧定时器不能擦除新定时器；fresh 账户接入先取消旧账户重连定时器，迟到轮换仍受 generation 围栏。
- 实际重连及“刷新当前消息”复用原历史读取器，primary 最新一页最多 100，已有初读/分页/刷新在途时不叠加读。刷新保留消息 DOM/锚点、已翻页向前游标和未保存草稿；401/403/404 走原不可取消失权清理。**仅当前页复检，不是完整修改流/全历史同步**，不修改业务已读或 delivery ACK。首次读取失败不显示“暂无消息”当成空房证据；有缓存时显示读取失败/陈旧提示。断线/浏览器离线提示时保留上一份 presence 名单但标明可能过期，不假称当前在线或伪造零。
- 前批真实浏览器复现：`delivery_ready` 仅覆盖启动快照，会话中新加入房间可收到 live 消息，但下一次屏障前不能建立客户端持久游标。当时连续性验收先经真实重连建立屏障，没有伪造游标；**后续动态游标批已修该首次入房路径**，当前 smoke 不再 bootstrap。
- 新 capability `delivery_room_ready_v1` / `delivery_room_ready` 是独立房间屏障：cursor 连接初始屏障成功排队后，首次 join 未登记房间，复用原 server cursor/回放器和有界 socket 队列。该连接的 live forwarder 与 replay 共用 gate，回放完成且预留输出容量后再 primary 复检权限，成功才排 scoped barrier/登记房间。分页查询前后复检当前访问，DB 读取期间停用后不发送已等待的页；失败/取消不记完成，可在原 socket 明确再 join。既有房间重复 join 仍预检但不重复回放，legacy no-cursor 行为不变；没有第二 listener/socket/outbox。
- `web/ws_delivery_barrier.js` 在所有应用回调成功后、初始屏障形状有效且 capability 匹配时，只追加 scoped 房间，不替换其他授权集合/游标/seq。未登记房间最多暂存 512 个已应用高水位候选，不能凭 live/Presence/UI 选择获得权限；屏障后仍先本地持久化再 ACK，存储失败不推进 server LKG。服务器新增登记在已登记集合达到 512 时拒绝继续增长，初始房间语义保留。`ws_seq.js`/`socket.rs`/`frame/calls.rs` 为等价搬移，保留回退 facade 与通话 generation/lifecycle 守卫。

### 索引正确性第一批：内容快照与付费重放

- 真实 PG 先复现旧向量/旧附件文本覆盖编辑后的索引。新 `message/index.rs::MessageIndexSnapshot` 一次 primary 读取消息版本、原始 JSONB blocks、持久 FTS source 与 vector presence；两条派生索引写同时比较版本/body/source 和当前生命周期。只比较聚合版本不足以覆盖旧转写路径及附件折叠的同版本输入变化。行锁等待后仍复检，过期用实际写时 `clock_timestamp()`，不依赖事务开始时冻结的 `now()`；索引写不推进消息聚合版本/outbox。
- 附件文本折叠 CAS 返回写后快照，并在 source 真变化时同语句清旧向量；相同 source 保留原向量。提取失败仍 fail-open，复用已持久折叠文本而非只 embed 文件名；DB 写失败走原 durable retry，不继续付费，已过时的折叠停止后续调用。provider 成功后即使失去内容 CAS，仍按原 embedding 估算成本 finalize，不把未安装向量当成未付费，也不声称已校准真实账单。
- 原 side-effect 原子 AI 子作业与 backfill payload 带 `message_version`，旧版本在 provider 前 no-op；legacy 无该字段仍由内容 CAS/重放绑定保护。job 的已知 workspace 必须匹配真实目标房间；未知租户的 legacy 作业保留原 global 计费/预算桶。并发、工作区/全局预算、退避、dead、原稳定 usage ID、取消/未知结果结算与 shutdown 不另建一套。
- `accounting/embedding.rs` 的 `embedding_f32_v2` 只保存向量和 exact UTF-8 SHA-256/provider-model-space/dimension/query-document role 绑定，不保存原输入。相同逻辑键只重放匹配结果；换输入/声明的空间/维度/角色、恶形向量或旧无绑定 v1 结果均 fail-closed，**不换键补发付费请求**。active/不明 reservation 继续拒绝再次调用，成功但坏形结果保守保留 reservation；算法改变须由实现更新空间标识。不是通用 completion/tool prompt 重放绑定已收口。
- REST vector/hybrid 原先经 `AiBackend` 的 document API 计算查询向量，实际绕过已有非对称 query 路径。新增共用 query choke point 的真实 adapter/service→受控非对称 embedder 回归先失败（query calls=0），修后通过；现在显式走 query API，未声明支持的 backend 默认拒绝，不静默换成 document。保持原 usage context/operation，不通过换键重付兼容旧角色结果；已有 role replay guard 仍 fail-closed。这里的两个新增普通测试不是实际供应商 HTTP/质量验收。
- **第一批验收时的边界**：当时尚无逐行空间/输入 provenance、同空间过滤与受控历史重建，presence 不能证明兼容；该批无新迁移/依赖。第二批实现如下，仍不等于全部历史数据或生产完成。

### 索引正确性第二批：逐行空间与受控重建

- 真实 PG 先复现未标记历史向量仍能进入语义候选。新增 common `EmbeddingSpace`/`QueryEmbedding`，构造时验证空间/1024 维/finite；REST、adapter、AI service、room/workspace vector/hybrid/RAG 均传递声明空间，不再只传裸向量。SQL 按空间、当前版本、exact source digest、生命周期和非零范数过滤，原有效成员/租户边界不变；hybrid 的 FTS 候选不被冒称同空间向量。
- 新增 **0253**（历史迁移不改）：live/shadow 镜像空间、输入版本/SHA-256 与 UUID write fence，legacy 向量仍 unknown，不猜模型、不自动出网。内容/source/版本与终态变化失效向量/声明，legacy vector-only 写不能继承新标签；旧空间晚到结果不能覆盖新发布。补测发现未改 tuple 的 locker 回滚后 WHERE 时钟未必重检，canonical BEFORE hook 在实际取锁后拒绝过期派生安装，binding 在行锁/advisory 等待后再查实际 DB 时间。相同 1024 维不是兼容证明。
- Hash 改用有版本的 SHA-256/Unicode-table 空间，Voyage 声明非对称 pipeline；声明身份不是远端模型/alias 真实性保证。`aero-ai` 仅新增既有版本 `sha2` 依赖及对应 lockfile 成员条目，无依赖升级。
- `ai_jobs.embedding_key` 原子领取同 message/version/原始 JSONB body digest/space 的首个 job；已完成、结果不明、dead/失败上限不授权另造 usage ID。回填复用原 job 与原 tenant/global 预算桶，准备完的 source digest 在付费前冻结；v1/空间/角色/输入不兼容仍 fail-closed，开关不绕过账本。terminal sweep 保最小锚，正常保留期后每次最多压缩 500 个旧 payload/result/error，不无限保留任意旧明文；撤回/删除/GDPR 清新绑定，legal hold 保原例外。
- 未证明来源的历史 FTS 会先从当前 blocks/新提取重建；提取失败降为当前正文/文件名，不把旧正文 source 认证给当前版本。已准备或有 provenance 的 fold 在暂时提取失败时保留。源变更、DB/CAS 失败在付费前停止；成功但丢失安装槽仍按原估算成本结算、原作业可重放，不声称真实账单已校准。
- 默认 `AERO_AI_REINDEX_LEGACY=0` 仅修已有绑定意图；显式 1 授权新的历史/模型迁移工作，沿用原 300s/200 条循环、队列/并发/工作区与全局预算，busy/dead/exhausted 在 LIMIT 前过滤。无旧锚的新历史工作可能收费；完整重建、空源/不兼容账本核对及容量/召回/费用验收仍待。配置、维护窗/回滚边界见 [空间 runbook](../runbooks/embedding-spaces.md)。
- shadow/backfill、最终同步的 recall/provenance 全列与两遍内容→向量同步、完整行/键集合 parity 同步更新。一次性 PG 只执行精确最终同步/parity 片段并验证 0253 幂等，不执行完整 FK 重写/表交换/rollback。旧无过滤 reader **不可混跑**；旧 writer 失效测试不是滚动发布证明，完整部署/分区切换仍 hard-STOP。

### 投递正确性第二批：登录 session 独立 floor

以下第二、三批按当时交付保留；当前同 session 易失 cache 的增量见第四批，旧 session-only 协议仍共享其 floor。

- 先用实际新登录/WS/PG 复现同账户第二个 session 继承前一个 floor：应取最新 50 条，实际 0 条。0254 新建 session cursor 表及 owner composite FK，不迁入 legacy/shared 进度；旧客户端仍可用原 participant/room 协议。当前 Web 唯一 WS 显式请求新 scope，服务器仅从已验证 claims 绑定 session/截止时间，初始及动态回放均使用它，客户端提交的 sid 不选择归属。
- `delivery_session_cursor_v1` + 回放前 `delivery_scope` 只选择台账，不授权房间；session ACK 要求该 socket 的成功屏障，其他 socket/当前 membership 不代授。客户端从已应用的 server scope 打开 participant/session namespace，沿用 apply→persist→ACK；scope 缺失/畸形/重复/回调失败全局 fail-closed，写存储失败不借 legacy floor。正常轮换/重连保留原 floor/seq/since，确认换 session 才清旧候选；不另建连接或刷新协调器。
- ACK 事务复用 canonical 有效房间守卫和 workspace→room→session→cursor 锁序，复检活账户/停用/2FA、session owner/吊销/当前 hash blacklist/真实 message-ordinal，session 锁串行化每登录最多 512 行。实际取 session 锁后、cursor 写等待后再检查 DB 时钟；过期候选回滚。撤销与新 cursor 删除同事务、迟到 ACK 不重建，GDPR 显式清新表，room clear 同时清两种投影。`participant/profile.rs` 仅等价搬出目录/资料/徽章方法以满足尺寸守卫。
- 这是**登录 session** 隔离，不是独立设备标识/本地缓存丢失协商；复用同一 session 的标签页仍共享 server floor，已登记房间 revoke→rejoin epoch/缺口、完整修改流仍待。旧 gateway/降级只有旧协议能力，不保证会话隔离；未撤销旧 session 未新增年龄 GC，容量/保留策略与部署恢复仍待。具体配置/验证与发布边界见 [会话游标 runbook](../runbooks/session-delivery-cursors.md)。

### 投递正确性第三批：连续资格证书与保守重连（cycle-001）

- 在本次隔离 worktree 的真实基线上先复现四种 ABA：leave/rejoin、deactivate/reactivate，各含旧 socket 不再 join 与重复 join。无资格期间写入 205 条有界历史，恢复后真实 REST→outbox/NATS live 消息触发旧 ACK；四种均实际把 PG floor 从 1 错推到 207。不是 mock epoch，也不把此前 session/shared-floor 修复算本批新增。
- additive **0255** 在既有 room/workspace member、workspace、participant 行增加 UUID incarnation/access/policy/security stamp，DB trigger 覆盖直接 SQL/旧 writer。重复操作/普通角色/通知偏好不旋转，回滚同时回滚；停用不遍历房间，无新 PII 表。policy writer 补关系写意图→治理锁→行锁顺序，保留 Owner/有效访问守卫。
- `delivery_eligibility/` 只提供绑定 actor/room 的不可变内部证书。初始与动态回放开始捕获同一份证书、分页前后及预留最终输出容量后比较，成功屏障排队才登记；ACK 在 canonical 实际取锁后比较，再走原 session→cursor/消息归属/512 配额/锁后和阻塞写后 DB 时钟检查。当前权限不是旧屏障连续性的替代品，其他 socket 的新屏障也不代授。
- stale 单独返回，不与 duplicate/权限拒绝/临时 DB 错误混淆。旧 socket 被服务端关闭，**不原位换证**；原 `WsClient`/共享刷新重连保留同 session ledger/seq/since，从原 PG floor 跨 200 页边界完整补齐。可选 resync 错误在客户端回调前冻结 ACK，安全不依赖提示送达；没有第二传输/协调器。新回归还修复 replay 真存储写失败借旧 ledger 恢复 ACK：该房间隔离到另一连接回放，普通 stale ledger no-op 不误判写失败。
- 当前 Solid Chrome 新旅程实测 leave/rejoin 与停用/恢复，实际显示早于 head100/latest50 的缺口消息，session 不变/最多一个 OPEN socket；旧连接关闭期间通过原 composer 入队，原 UUID 与真实 PG receipt/当前消息 ID 对账。不是仅看控制帧或最新页刷新。
- legacy participant/no-cursor 没有获得本保证；旧 session 客户端选 session 模式连新 gateway 无需新增 ACK 字段。**旧 gateway 不比较证书，混跑/降级不安全**，仍需维护窗/drain/统一 gateway；0254/0255 DDL 幂等不等于在线写入安全。本批不做独立 device/cache 身份、同 session 缓存丢失协商、完整修改流、迁移前污染 floor 修复、年龄 GC、容量/延迟或供应商/生产。
- 本轮证据与实际命令/退出码集中在 `/home/u1/.abr/projects/aero-im-24h-20261015T070322Z/cycle-001/agent-evidence/`（`commands.jsonl` 索引）；此路径是本次证据，原 `/tmp` 历史记录不算本轮重跑。[资格 runbook](../runbooks/delivery-eligibility-epochs.md) 列明实现、锁序、恢复与发布边界。

### 投递正确性第四批：同 session 独立易失应用缓存（cycle-002）

- 修前用**同一实际 JWT/session**复现：A ACK 到 55，空 B 应得 latest50、实际为 0。不是用两个登录替代复现，也不把既有 session/0255 修复计作本轮新增。
- additive **0256** 新增 `delivery_cache_instances` / `cache_delivery_cursors`，server-generated cache ID、内存 CSPRNG 凭据仅存 SHA-256、owner composite FK；注册 operation 只作幂等键，同键/同凭据重放原 ID，改凭据拒绝。session 锁串行化最多 512 注册及**所有 cache 累计 512 cursor 行**，不乘成每 cache 512、不驱逐；不导入/双写旧 floor。撤销同事务清理、硬删 cascade、GDPR 显式清两表、room clear 清全部投影。
- 原 WS 严格选 `cursor_scope=cache`：verified `delivery_scope` → 有界 register/resume → server `delivery_cache_scope` → 应用成功后 accept → 原回放/barrier/live。控制帧 1024 字节/10 秒，凭据不入 URL/日志；坏协商没有页/屏障/ACK 或 session 降级。ACK context 字段私有，不从 caller sid/cache 字段选归属，保留 canonical→原资格证书→session→cache→cursor 和实际锁后/阻塞写后 DB 时钟围栏。`wire.rs` 为等价类型拆出，不造新传输。
- 当前 `ChatShell` 显式 opt-in，原 `WsClient` 的默认 session 仅兼容旧调用者。正文/凭据/注册意图只在应用 owner 内存；新页绝不导入磁盘旧 ledger，普通 reconnect/共享 refresh 保留同 cache。全局授权回放不再因未选房间而静默跳过；破坏性清理先 fencing generation/ACK/迟到 pause 回调并关闭原连接，再废弃凭据。可见按钮显式初始化新 cache，准确说明 latest50/REST 旧历史/非完整恢复；存储失败或回调拒绝不认证前缀，空 replay 重连也先 checkpoint 台账。
- 协商/完整屏障就绪前不发业务帧，`accepted_ready` 才恢复原可靠发送队列/UUID；没有第二队列、连接或刷新协调器。旧 session/legacy 协议专项保留但不获得 cache 保证。旧 gateway 混跑/降级不安全，0254–0256 幂等不代表在线 DDL；真实环境仍需授权维护窗/drain。设备认证、持久正文、完整修改流、污染 floor 修复、年龄 GC、容量/SLO、供应商及生产明确不做。
- 范围、恢复、锁序、配额、发布与可复跑命令见 [易失缓存 runbook](../runbooks/cache-delivery-cursors.md)。本轮日志在 `/home/u1/.abr/projects/aero-im-24h-20261015T070322Z/cycle-002/agent-evidence/`；后续 controller/独立审查结果不冒充本实现者已执行。

### 投递正确性第五批：存储失败后的同 cache 恢复（cycle-003）

- 仅续完 cycle-002 的恢复缺口，不把其 0256/独立 floor 或此前 session/资格/动态屏障重复算新增。上轮机械检查已通过，但 acceptance 因 `fetch failed`/exit 1 中断、未产生独立结论；本轮实现者结果也不能替代独立审查。
- 真实 Chrome 先仅使 A 的准确 cache 台账 key 写失败，B 仍经原服务/outbox/NATS 发送：A 已应用正文但 PG floor 不动，原 socket 仍 OPEN、`blocked` 无同 cache 可见恢复入口，解除存储故障后的恢复断言实际 red。
- `ws_delivery_cache.js` 集中处理 `storage_blocked`，区分协商/配额/正文丢失；live、初始/动态屏障与空回放 checkpoint 两类入口共用。先冻结 ACK/业务发送、generation/迟到 pause/refresh，再以浏览器合法 close 4001 关闭原 socket，停止原定时器/自动重连；不清最后成功台账/seq/since/正文/凭据/operation/session 或队列 UUID。原 socket 未 CLOSED、连接/共享 refresh 在途时重复操作拒绝；每次显式恢复最多一次原路径尝试，持续故障不循环。新屏障前不释放原队列，失权/正文丢失/账户切换/卸载仍优先。
- 当前 `DeliveryCacheBanner`/连接投影准确显示本地存储阻塞、“存储恢复后重连”；普通重连不绕过，恢复动作不重置消息/历史或初始化新 cache。没有 Rust、迁移、协议、依赖、第二 WS/队列/协调器改动；原鉴权/提交点/0255/锁序与资源预算保持。仅本机恢复闭环，不是设备认证、持久正文或完整修改流。

### 投递正确性第六批：浏览器合法退休/关闭前围栏（cycle-005）

- cycle-004 独立审查仍为 FAIL：客户端 JS close(1011/1012) 非法、异常被吞，导致 OPEN 冻结且原重连无法接续；failed catch-up 还可能借后续 live ACK 部分前缀。本轮只读准入已在未改源码的真实 Chrome 健康服务中复现，另有浏览器约束 Node 4项 red；不把前轮 PG 证明修复或0255/0256注册计为本轮新增。
- `ws_delivery_retirement.js` 只收口原 WsClient 的应用/资格/协商/catch-up 失败：先冻结整条连接的 ACK/候选/accepted-ready/业务与迟到 pause，停 ACK/ping，发布非connected状态，再合法4002关闭。保留原socket引用和close归属到真实关闭，不伪造close，不新增传输/队列/协调器；原退避/共享refresh续接同cache/session。拒绝帧seq不消费，成功台账/seq/since/正文/凭据/operation/原UUID保留；新屏障及完整应用/持久化后释放。status/close/ready中同步失权、账户切换和卸载优先；迟到close不为新owner排重连。
- 4001存储阻塞的显式单次/停自动循环、limit停止续接、畸形scope严格清候选、服务端incoming1011/1012均保留；无Rust/迁移/协议/依赖/有效期/权限/预算改动。原超长 `ws.test.js` 先等价拆为基础/游标兼容/应用兼容三文件并纳入原测试命令；受影响Node/Solid mock都强化为合法码且close只到CLOSING，实际close事件才到CLOSED。不是放松失败断言，roomless失败后连候选也不再保留。
- 原cache Chrome runner新增 `im_cache_application_recovery.py`：一次指定真实合法native message对象应用拒绝，健康在线服务、无人工关闭/离线；仅本次PG页读锁使新屏障前区间可观测。实际4002调用进入CLOSING、旧socket真实关闭、原自动重连保同cache/session/注册数，206条跨页回放并真实显示早期/被拒正文后才ACK/发送原UUID；早期正文不在真实100条REST head，本地及PG旧floor不动、原UUID receipt/草稿/最多一个OPEN均核对。不是设备认证、持久正文/完整修改流或生产验收；整个cache/recovery仍须独立审查。

### 通话第一批：一对一与房间记录

- 当前 Solid 通过原 WebSocket 的 `direct_call=1` 请求已配置的能力。呼叫前取设备，接听前不读取被叫设备。还原至同一账户的其他窗口在选定连接后停止响铃，且不会取得媒体。关闭、撤权和本地保守超时均释放设备。PG 保存端侧所有权及其租约，结束状态和 outbox 同事务落库。旧客户端保留原协议。
- `scripts/im_direct_call_browser.py` 配合 `scripts/im_browser_smoke.py --direct-call-only` 使用新迁移的一次性 PG、Redis、NATS、两个 gateway 和三个独立 Chrome profile。通过设备拒绝无邀请、拒接、请求原连接确认、未选择窗口断开、原连接断开、重拨、主动挂断、持有 gateway 被终止后的跨节点结束，以及房间历史显示。双方 WebRTC 统计证实实际音频和视频收包增长。单 gateway 又运行了旧 SFU 浏览器回归，证实旧信令仍有实际音视频。
- 当前验证使用 Chrome 虚拟设备与同宿主网关。Safari、实体设备、跨主机公网 NAT/TURN、长时弱网、规模、字幕和复盘仍待相应验收。生产启用 `AERO_DIRECT_CALLS` 需先更新迁移及全部 gateway。

### 通话第二批：当前页面群通话

- 以 `AERO_GROUP_CALLS=1` 和原 WS `group_call=1` 协商新控制能力。频道和群聊读取最多 20 条有有效通话腿的活动会话。加入与退出只确认发起操作的连接及代际。SFU 媒体复用原 `call_sfu_v2` 和跨实例桥接。直呼和群呼共享设备占用，群通话首次加入及重入时麦克风静音。
- `scripts/im_browser_smoke.py --isolated --group-call-only` 使用两个 gateway 和实际 Chrome 虚拟音视频。发现动作未取设备。两端收到实际 RTP，离开保留另一端，断网释放本机媒体，手动重入获得更高代际。取消成员权限后，即使测试保留被撤权者的原生接收器，输入 RTP 仍停止增长，授权发布者继续发送。真实首轮曾发现 SDP 多个媒体段重复 ICE 候选会耗尽队列，按当前媒体会话的候选内容去重后通过。
- 受管群通话已按持久标记与旧控制分流。最新真实群专项确认旧同账号连接发送的结束和字幕命令不能写受管通话。最后一条有效腿退出时历史进入持久终态。另有隔离网关实测覆盖尚未开始媒体时的撤权和正常 SIGTERM。
- 受管群通话原连接续租，进程被终止后由另一实例按确切腿代际清理。每次清理和最后一腿的结束通知与主库状态同事务。`scripts/im_browser_smoke.py --isolated --group-crash sole` 和 `--group-crash with-survivor` 通过真实 SIGKILL，分别验证结束落库以及仍有成员时媒体继续。启用新版写入前先排空旧 gateway，并升级处理通话 outbox 的所有实例。

### 通话第三批：查看已保存的字幕与复盘

- 已结束记录可在原通话记录弹窗打开「字幕与复盘」。按当前房间和通话核对主库权限，字幕每页 40 条，按完整时间戳与 ID 继续。长行和长复盘的预览会明确标注截断。返回记录时恢复入口焦点。
- 新迁移的隔离 PG 通过同时间戳分页、跨房拒绝、活动会话拒绝、有界预览和并发撤权。`scripts/im_browser_smoke.py --isolated --call-report-only` 使用 42 条持久样本，验证两页、复盘、纯文本展示、焦点恢复以及实际撤权后清除内容。此旅程验证既有产物的读取。

### 通话设备

- 拨号、接听和群通话加入前可选麦克风和摄像头。设备由当前页面显式读取，选择只存在会话内存中。通话发起时绑定选中的输入，设备缺失或权限拒绝可重新选择，语音呼叫只取得麦克风。
- 双 gateway Chrome 使用实际可枚举的虚拟设备，核对 `getUserMedia` 的确切设备约束、实际轨道设置、权限拒绝时的单次采集、直呼和群呼的双向音视频。设备验证使用浏览器与同宿主服务；实体设备仍待验收。

### 直播第一批：公开创作者与观看

- 当前 Solid 目录只列当前未绑定房间且在播的最新 50 条。创作者可创建、查看本人最近 50 条及明确轮换密钥。首次创建响应返回推流凭据，丢失后按同 UUID 和内容核对只恢复直播 ID 与状态。凭据随窗口或账户切换清理。分类响应投影不携带推流密钥，HTTP trace 和未匹配路由指标清除媒体路径中的凭据。
- `scripts/im_public_live_browser.py` 使用新迁移的隔离服务、两份当前 Chrome 和真实 FFmpeg。页面创建、真提交响应丢失、核对与显式轮换、退流后目录及本人状态收敛已验证。RTMP 和 SRT 的 HLS 分别通过实际视频帧和可辨 AAC 测试音，WHIP HLS 通过实际视频。浏览器使用同源 CSP，HLS.js 随应用本地构建。
- `--local-whep` 增加同宿主低延迟 H.264 视频与真实资源删除验收。它关闭 Chrome 的本机 mDNS 地址隐藏以验证回环 ICE。默认 WHIP 播放经 HLS，当前 WHIP 两条播放路径均提供视频。公网 WHEP、跨主机与 Safari 仍需真实环境验收。
- WHEP 在分配媒体资源前限定 SDP 大小，未完成握手按发布代际限额和绝对期限清理。一次性网关用大量未连接请求实测限额、到期后 UDP 可重绑，以及发布结束回收。当前 Chrome 建立连接后继续收取并解码视频，同时未连接配额仍可用。

### 直播第二批：聊天与选中观看人数

- 当前选中面板按数据库精确序号读取公开聊天。提交时用稳定 UUID 和正文核对，消息回执独立于增量读取进度。两份 Chrome 已验正写丢响应、同键核对、同时写入、断网后补齐、退流自动释放播放器和已结束的只读聊天。`scripts/im_public_live_browser.py --chat` 可运行该路径。
- 公开观看人数聚合当前已登记的独立账号。当前 Web 使用原连接的 `public_live_view_v1`，按具体观看手续取消；Redis 租约独立于旧统计。双 gateway 原生 WS 验证了实际续租、断开和延迟退出，当前 Chrome 面板另验 1→2、同账号不同 gateway 去重、返回只释放当前订阅、迟到退出和最后收敛为 0。可运行 `scripts/im_public_viewers_browser.py`。
- 创作者可设置自己公开直播的聊天慢速。主库在当前归属和原值检查内单独更新慢速，保留其他聊天门槛。`scripts/im_public_live_browser.py --chat --slow-mode` 使用两个真实 Chrome，验证丢回执时只读回核对、并发值冲突、非本人拒绝，以及观众的过快发送没有落库。

### 频道设置增量：主题

- 频道管理者可在「频道设置」修改或清空主题。主库按用户读取到的原主题比较，并原子写入新主题、历史和审计。回执不明时重新读取，冲突后保留草稿。频道成员收到原连接的刷新提示后按当前访问权重读主题。
- `scripts/im_browser_smoke.py --isolated --channel-discovery-only` 的双 Chrome 验证同屏跨浏览器更新、提交回执丢失只产生一条历史、冲突保留草稿、清空主题，以及成员只能读取主题。隔离 PostgreSQL 验证同基线竞争、房间撤权与审计事务。

### 登录入口：按需加载工作区

- 工作区模块在登录通过后加载。一次本机构建中，初始 JS 从 671 kB 降到 197 kB，独立工作区模块为 483 kB。`scripts/im_shell_boot_browser.py` 在隔离 Chrome 阻断真实模块请求，验证故障提示、显式重载后保留登录，以及正常进入后仅创建一条 gateway WebSocket。

### 搜索增量：保存查询与监控状态

- 当前房间搜索可复用保存文本，范围以所选房间为准。本人保存列表使用主库有效工作区事务读取监控状态。启用事务写入时间基线，暂停后重新启用取得新基线。
- `scripts/im_browser_smoke.py --isolated --saved-search-only` 通过真实启用丢响应后的状态核对、重开列表、当前房间查询、实际通知定位与暂停期间的抑制。隔离 PostgreSQL 另验证撤权等待与旧记录迁移。

### 搜索增量：工作区查找和摘要范围

- 工作区搜索在服务端过滤已过期、撤回及当前无权读取的结果。选择结果会走实际消息定位，用户取消切换时保留原编辑且不写点击。成功定位后提交当前结果的短期凭证。`scripts/im_browser_smoke.py --isolated --workspace-search-only` 通过真实 Chrome，核对尚未清扫的过期行、另一工作区的房间和点击落库。
- 当前房间的摘要可选择请求最近 20、50 或 100 条，空结果明确显示。隔离 Chrome 使用真实消息和本地退化实现，验证空结果、提交丢回执后保持同一房间、范围和 UUID。供应商的质量和账单待真实环境验收。

## 验证记录

- 2026-10-16（cycle-005，仅原唯一WS浏览器关闭/围栏修复，本次隔离环境）：
  - 证据根 `/home/u1/.abr/projects/aero-im-24h-20261015T070322Z/cycle-005/agent-evidence/`。准入报告 `DIAGNOSTIC_ADMISSION_REPORT.md`、`007-native-chrome-app-rejection-red.log` / `native-attempt3/native-app-rejection-red.json` 保存未改源码真实red：1012/1011均 `InvalidAccessError`，旧socket OPEN、UI connected。实施子目录 `implementation/002-browser-conforming-red.log` 另实跑原4项Node red；原失败不改写。
  - `implementation/045-cache-chrome-final-code.log`（保留此前 `011`/`023`/`032` 同场景完整通过）保存最终 native green：A floor415在故障/新屏障前不动，4002合法关闭、原自动续接、完整206条回放，原UUID真实PG receipt后到622；同cache/session/注册数、草稿与maxOPEN=1。原cache独立floor、重载拒绝污染台账、显式初始化和cycle-003存储持续失败单次恢复（207条回放）断言全部保留；`046-full-chrome-final-code.log` 原完整S0–S3/资格/离线/UUID旅程通过（此前 `024` 也保留）。当前构建、真正PG/Redis/NATS/native Chrome与Node/Solid mock证据分开。
  - 最终 `041-web-typecheck-final`、`042-web-test-final`（Node **311**＋Solid **311**，28 files，共622；本轮新增Node45，Solid仅强化既有场景，拆文件不计新用例）、`043-web-lint-final`、`044-web-build-final` 通过。`031-original-diagnostic-green.log` 同一准入Node4项由4败变4过；不只断言无ACK，同时证明异步实际关闭/恢复、部分前缀及迟到回调/同步owner重入不能复活。补充重入5项red保留于 `039-lifecycle-reentry-node-red`（原40过/新5败）：wait回调改变owner后旧路径仍装timer，auth回调改变owner后仍发旧auth_expired；只补原generation/owner在回调后的复检，`040`及完整最终前端回归通过。源码改动没有新PG ignored。
  - 当前server/CLI重建后，`015-session-pg` 原8组、`016-cache-pg` 原3组、`017-epoch-pg` 原5组均真实完整迁移fresh库实跑：按全名合并 **57** 个既有ignored，含原13＋cycle-004新增4的并/串行、cache锁/写等待/资格ABA和独占drained DDL。`030-exact-pg-clock-proof.log` 另在fresh库精确1项：PID108→107真实INSERT等待，原DB+2秒scope到期后仍受锁，释放后 `InactiveSession`，message/ordinal/seq/updated_at全量旧floor不变；非本轮PG修复，重复不累计。原 session/dynamic/cache/epoch WS 四脚本 `018`–`021` 全部通过。
  - `025-workspace-check`、`026-workspace-lib`（18 crates，2359 passed/908 ignored）、`027-workspace-clippy`、`028-authz` 通过；ignored默认跳过不当PG实跑。六工程门 `033-*` 全部通过（原3 UNWIRED、67尺寸warnings，原长测试拆分减少1项；未放宽），`git diff --check` 首次 `034` 因拆分后EOF空行exit2，去掉该空行后 `037` 通过，最终代码/文档再次复跑；该失败保留。差异/保全/清理最终命令、退出码与日志见本轮 `commands.jsonl` 及实施报告；没有放宽既有守卫。实测PG16.15/pgvector0.8.7、Redis8.0.2、NATS2.10.29、Chrome154/Rust1.93.0，不作MSRV/供应商/staging/容量或生产证明。
  - 实施者只提交代码/本机证据，不替代controller独立21项检查或cycle-002＋003＋004＋本修复的整体只读审查。未扩设备/完整修改流/GC/媒体/生产；本轮已创建服务正常清理，基线0001–0256与Rust等在途源码保留。完整命令、已知失败和剩余项见 `implementation/IMPLEMENTATION_REPORT.md`。


- 2026-10-16（cycle-004，仅 PG 锁等待/过期证明修复，本次隔离环境）：
  - 证据根 `/home/u1/.abr/projects/aero-im-24h-20261015T070322Z/cycle-004/agent-evidence/`。先前诊断角色已在同一基线的临时加日志副本自然复现：目标 ACK 138 → canonical 治理队列 126→136→121，非 cursor locker 113；scope 上游耗尽后返回 `Ok(InactiveSession)`，floor 仍 1。原 red、真实图/时钟/任务结果见 `DIAGNOSTIC_ADMISSION_REPORT.md`、`diagnostic-copy-parallel.log`、`confirmed-failure-summary.json`；不能断言没有图的 resume/cycle-002 历史失败全部同因。实施前 `implementation/002-preserve-red.log` 机械确认全部项目文件与该诊断基线相同，原失败未改写。
  - public `advance()` 仅等价抽取 private owning-transaction 实现；原 SQL/守卫至 commit 的正文逐字比较相同。fixture 在**同一 candidate 事务**按 canonical/资格证书→session 顺序预取待测阶段之前的锁，再创建原 DB+2 秒 scope；没有增 TTL/观察预算、改串行逃避竞争或绕过任何原守卫。观察绑定 PID/目标 SQL/递归锁图/实际任务结果，要求到期前及 DB 过期后仍等待受控 session/INSERT 锁，释放后精确 `InactiveSession`；旧 floor 的 message/ordinal/seq/updated_at 全量不变，并有有效 public scope 推进对照。
  - 新增 **4 个 ignored**：直接锁的 PID/SQL 精确性、真实 tuple/transaction 间接排队、提前 SQL 错误，以及 public 入口上游 canonical 排队过期必须 `CompletedBeforeTarget`/旧 floor 不变。均由原 session runner 既有 filter 自动选择，未改 runner/门禁。`implementation/007-target-fresh.log` 精确原目标 1 项；`010-parallel-serial-three-fresh-show-output.log` 在 **6 个不同 fresh 完整迁移库**执行原13＋新4，默认并行及串行各3组，每组17过且逐名检查原13齐全。
  - `implementation/011-original-session-cache-epoch-runners.log` 完整原 session 8组（30个不同用例）、cache 3组（14）、epoch 5组（30）实跑通过，含原 session 锁过期、cache 锁/写等待、资格 ABA/治理锁序及独占 drained DDL。合并按全名 **57 个**（原53＋新4），重复/子串匹配不累加，默认 lib 的 skipped ignored 不当实跑。各库 PG16.15/pgvector0.8.7，重建当前 server/CLI 后完整256迁移；无新迁移/依赖/供应商出网，256个现场基线迁移 hash 均不变。
  - 本实现者已跑 workspace all-target check、lib（18 crates，2359 passed / 908 ignored）、Clippy、authz，以及 storage lib/Clippy；六工程门（fmt/truth/file-size/web/migration-immutability/dependency）和 `git diff --check` 均通过，原 UNWIRED/尺寸 warnings 未放宽。实际命令/退出码/日志见 `commands.jsonl` 中 `implementation/` 记录，fresh 子命令和清理检查另存 `implementation/fresh-*/commands.json`。这不是 controller 独立检查或 cache/recovery 独立审查；本 slice 没改或重跑 Web 类型/页面测试、构建、WS/Chrome，旧浏览器 close(1011/1012) 路径继续交后续只读审查，不顺手修复。
  - 失败保留：`implementation/008-parallel-serial-three-fresh.log` 内真实 PG 并/串行均17过，但临时证据脚本因 `--nocapture` 串行日志插入状态行而解析失败、exit1；v1脚本/输出原样保留，改用 `--show-output` 后按预定6库完整检查，未放松零/部分执行或测试断言。首轮 Clippy 新 doc-markdown 警告仅补 backticks，最终 storage Clippy 无警告；不是生产过期逻辑缺陷修复。源码与测试证据已交付，cycle-002 cache＋cycle-003恢复及本轮仍须 controller/独立审查，不外推在线DDL、容量/SLO或生产。

- 2026-10-15（cycle-003，仅存储阻塞恢复，本次隔离环境）：
  - 证据根为 `/home/u1/.abr/projects/aero-im-24h-20261015T070322Z/cycle-003/agent-evidence/`，实际命令/UTC/退出码/日志索引 `commands.jsonl`。`chrome-storage-red.log` 为预期 exit 1：准确台账写失败、`blocked`/OPEN=1、恢复动作缺失；不是旧 session 漏洞重放。
  - `chrome-storage-ordered.log` 实际通过：同 JWT 双 profile，A 保持同 cache/session/注册数；floor 207 不动期间新增 205 行有界缺口，真实 REST head100 不含早期正文；恢复完整应用 ordinal 208..414 共 207 条后才发 ACK/原队列，原 UUID 与 PG receipt/页面 canonical ID 对账，再到 floor 415。持续失败显式双击只一次尝试、无自动循环、B floor 独立、未提交草稿保留、max OPEN/profile=1；原重载拒绝污染台账/新初始化旅程断言也保留。
  - `cache-node-fenced.log` 32 项（新增 18）；`web-test-second.log` Node **266** + Solid **311**（28 files，新增 7 Solid）全部通过；live/初始/动态/空 checkpoint、持续失败、重复点击、迟到 ACK/pause/refresh、同步失权回调优先，以及协商/配额不误入恢复均有回归。`web-typecheck-first`/`web-lint-first`/`web-build-final` 通过。Node/Solid mock 与上述真实服务/浏览器证据分开。
  - `cache-pg-first` 实跑原 14、`session-pg` 原 26、`epoch-pg` 原 26 个 ignored，按全名总共 **53 个**；保并/串行及独占 drained DDL、不计重复/默认 ignored。本 slice 无新增 PG ignored。原 `cache-ws-first`、`session-ws-final`、`dynamic-ws-final`、`epoch-ws-final` 与 `chrome-full-final` 完整原旅程通过；原 session 锁等待失败本轮未复现，不宣称根因已修。
  - `workspace-check`、`workspace-lib`（18 crates，**2359 passed / 904 ignored**）、`workspace-clippy`、`authz` 通过，Rust 无本轮改动且存量 warnings 未改。`service-versions.log` 从本次 fresh 服务核对 PG16.15/pgvector0.8.7、Redis8.0.2、NATS2.10.29、完整 256 迁移；Chrome154.0.8037.97/Rust1.93.0/jobs8/Node26.11.1/pnpm10.34.5，不作 MSRV/默认镜像或生产证明。
  - 六工程门 `fmt-check`/`truth-check`/`file-size-check`/`web-check`/`migration-immutability-check`/`dependency-check` 及 `diff-check` 均 exit 0；原 3 UNWIRED/68 尺寸 warnings 未放宽或强接。无新迁移/依赖，256 个现场基线迁移保持原样；完整基线差异、命令、版本与自有服务清理另存本轮报告，不用 `git diff HEAD` 归功此前 dirty 实现。
  - 失败保留：`chrome-storage-first` 暴露新增 close 1011 被浏览器拒绝，已改合法 4001 并补 Node 浏览器约束；`web-test-first` 暴露原历史归并 fixture 缺可用 storage，改每用例隔离内存 store，原断言未放松；`chrome-storage-final` 新恢复段通过但原重载断言失败，源码确认 REST 按 ID 排序，随机 UUID 历史 fixture 不能代表发送时序。已改递增 ULID 形状 fixture，并额外断言真实 head100 不含早期正文，原断言全部保留；`chrome-storage-ordered` 完整通过。具体仍待项/清理与独立审查交接见同目录 `IMPLEMENTATION_REPORT.md`。

- 2026-10-15（cycle-002，同 session 易失 cache，本次隔离环境）：
  - `same-jwt-baseline-red.log` 为预期 exit 1（A=55、空 B 应 50 实 0）。`cache-pg-final.log` 实跑 **14 个不同 ignored**（13 个 ACK/凭据/并发/清理/ABA/真实锁后时钟用例并、串行；独占无 writer DDL 1）。原 `session-pg-rechecked.log` 26 与 `epoch-pg-final.log` 26 也通过，三组按全名合计 **53 个**，不把重复/默认 ignored 当实跑；名称索引 `pg-distinct-final.json`。
  - `cache-ws-final.log`：同 JWT A/B 独立 floor、B latest50、A 从自身 floor 完整补 205 跨 200 页、refresh、真实 outbox/NATS live ACK、其他 socket 不代授、实际取消查询不认证部分前缀且原连接可重试、注册丢响应原键续接、六种坏协商、两类 cache ABA 各补 206 条、显式双配额及不双写旧表通过。原 `session-ws-final`、`room-ws-final`、`epoch-ws-final` 协议回归另通过，非 mock/双登录替代 cache 验收。
  - `chrome-cache-final.log`：**两个隔离 Chrome profile 复用同一实际 JWT/session**，各自 cache floor；A 早于 head100/latest50 的缺口真显示、补 206 条、普通重连保留 cache、重载拒绝污染旧台账、显式初始化提示与原 UUID/真实 PG receipt、每 profile max OPEN=1。`chrome-full-final.log` 原完整 S0–S3/离线/资格旅程通过，观察器按 server-confirmed cache 表核对并保留旧 session/legacy 分支；破坏性 scope 清理后通过可见 UI 初始化，原撤权/异常断言未删。
  - `check-first`、`workspace-tests-first`（**2359 passed / 904 ignored**）、`clippy-second`、`authz-first` 通过；新增 Clippy 警告已修，不修改无关存量警告。`web-test-fourth` 为 Node **248** + Solid **304**（28 files），新增 Node 14/Solid 4；`web-typecheck-second`、`web-lint-second`、`web-build-third` 通过。六工程门通过（含原 3 UNWIRED/尺寸 warning，不强接或放宽）。实际命令、时间/退出码/日志索引为 `commands.jsonl`。
  - `service-versions-final.log` 从本轮 fresh 服务实测 **PG16.15/pgvector0.8.7、Redis8.0.2、NATS2.10.29、Chrome154.0.8037.97、Rust1.93.0/jobs8、Node26.11.1/pnpm10.34.5**，实际 CLI 成功完整迁移 **256** 项；不是 MSRV/默认镜像/供应商或生产证明。代码/本机真实服务/浏览器证据与 mock/单元测试分开，不宣称 staging 完成。
  - 失败保留：首次 wire 可见性/PG 临时借用编译错、早期 ACK-ready 顺序 Node red、Chrome helper 参数和原 full 旅程切 DM 后未显式初始化，修代码或 fixture 后上述最终组通过。`cargo fmt --all` 因 vendor 缺失源文件失败，未修 vendor；已恢复其两处无关 import 改动，仓库 `fmt-check.sh` 通过。`session-pg-final.log` 首次原并行 cursor-expiry 测试未观察到受控 INSERT 锁，**未改原代码/断言、根因未确定**；先单用例隔离通过，再原完整八组与 epoch 并/串行均通过，不冒称修复该调度敏感性。
  - `snapshot-delta.json` 按 cycle 开始真实 dirty hash 对比，**0001–0255 的 255 个基线迁移不变，无基线文件丢失**；本轮仅新增 0256。完整实现/剩余边界、失败与清理交接见同目录 `IMPLEMENTATION_REPORT.md`。

- 2026-10-15（cycle-001，资格代际最小闭环，本次隔离环境）：
  - Rust **1.93.0 / jobs=8**；实际服务版本 PG **16.15**、Redis **8.0.2**、NATS **2.10.29**，Chrome **154.0.8037.97**。私有 target、完整 0255 迁移、无真实业务供应商凭据；只称本机真实服务/浏览器，不称 staging/生产。
  - `baseline-aba-repro.log`：修复前四种真实 WS ABA 均把 floor **1→207** 错推；预期 exit 1。修复后 `epoch-ws-final.log` 六场景通过：四种旧 socket floor 不动/关闭、其他 socket 不代授、新连接完整回放 **2..207（206 条）** 并新 ACK；另有等待页期间 ABA 不释放页/屏障，以及实际取消 session 查询不授 ACK/原未登记 socket 完整重试。
  - `epoch-pg-final.log`：五组、**26 个全名去重 ignored 用例**实际执行（含本轮 12 个资格/锁序与 1 个 drained DDL 新用例，以及 13 个原 session 用例并行/串行）。`totp-pg-final`/`room-governance-pg-final`/`workspace-owner-pg-final` 再执行 4/13/9 个既有治理回归；`original-session-pg-final.log` 原八组 26 个既有用例也通过。合并以上按全名只算 **65 个**，不把重复运行当新增，不声称跑完全部 PG ignored。
  - `chrome-full-settled.log`：完整原 Chrome 旅程连同新资格旅程通过，最终租户撤权/缓存清理断言保留；两次资格恢复均 early gap 真应用、同 session、max OPEN=1、原可靠 UUID 与 PG receipt 对账、补 206 条。`chrome-focused-final.log` 独立再跑新旅程/浏览器异常守卫通过；保留各自私有 artifacts。旧 participant 与 session WS smoke 分别见 `legacy-ws-final.log`、`session-ws-final.log`，均通过。
  - `workspace-check-final`、`workspace-lib-final`（**2359 passed / 890 ignored**）、`clippy-final`、`authz` 通过；Clippy 保留既有无关警告，本轮新增警告已修。Web `web-typecheck`、`web-test-final`（Node **234** + Solid **300**）、`web-lint-final`、`web-build-final` 通过；本轮新增 Node 4、Rust 普通 1、PG ignored 13 个用例，其他数目不是本轮新增。
  - 失败如实保留：私有 channel 初始 fixture；预期漏洞/Node red；PG fixture role 缺失与真实 policy/identity 表锁次序冲突（`policy-lock-before` red 后修 writer）；首次 Web test 在 build 前缺 `dist`；完整 Chrome 首次错误 CLI 参数、随后新加第二房间暴露旧旅程“默认选首房间”的 fixture 假设、再暴露刷新按钮尚 disabled 的同步错误。修复为**通过可见 UI 等待就绪并显式选择原 fixture 房间**，原目标/撤权/溢出/异常断言未删除或放宽。无未知付费副作用重放；每次新建并销毁自己的服务。早期版本采集未找到宿主 NATS/另一次采集晚于清理，不算应用失败，`service-versions-final.log` 已从本次容器实测。
  - 命令、时间、退出码完整索引为本节前述 `agent-evidence/commands.jsonl`；静态门禁/快照保全、清理与完整 handoff 见同目录最终 `IMPLEMENTATION_REPORT.md`。`snapshot-delta.json` 对比真实 dirty snapshot，不以 `git diff HEAD` 归功既有 scoped barrier/session/embedding；**0001–0254 的 254 个基线迁移 hash 全部不变，无基线文件丢失**。

- 开始时类型检查因相邻 `../iris-ui` 未安装、未构建失败。
- 已按冻结 lockfile 安装并构建 Iris 的既有依赖；未改 Iris 源码或依赖版本。
- 修改代码前：`pnpm run typecheck` 通过；`pnpm run test:solid` 通过。
- 历史前端快照（本轮最新结果见上文 cycle-002）：typecheck、完整 `pnpm test`、lint、生产 build 当时通过。登录 session 游标批现场结果为 **Node 230 + Solid 300 = 530 tests**，Solid 28 files；此前动态首次入房为 Node 216/Solid 300（516 tests）；此前 S0 消息区/离线重连为 Node 208/Solid 300（508 tests）；此前持久移动导航为 Node 199/Solid 266（25 files）；此前工作区静音/身份卡为 Node 199/Solid 249（24 files）；此前通知偏好为 Node 195/Solid 227（22 files）；此前 S3 Webhook 为 Node 192/Solid 210（21 files）；此前审计为 Node 189/Solid 193，成员为 Node 186/Solid 180，S1 扩展/S3 邀请为 Node 185/Solid 164，S2 为 Node 181/Solid 127。仅记录现场快照，不写入操作规范当固定计数。Node 的 localStorage ExperimentalWarning 为环境警告。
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
- S1 通知偏好本批 workspace all-target check/Clippy、完整 lib、鉴权 lint 8 项、前端 typecheck/test/lint/build 与工程守卫通过；受影响代码无新增 Clippy warning。新增 Solid 15 项、线程 2 项、真实生产模块图 Node 3 项，覆盖 UTC/空窗/跨午夜/全日、8 KiB 预算、错 subject/归属、原固定输入/绝对期限重试、存储不持久化、失权/关闭/迟到/隐藏、轮询不积累并发及静音与关注/级别独立。
- 全新完整迁移 PG 实跑账户新 3 项默认并行、偏好 11 项串行（含新 3 项及线程级别 3 项）、线程静音 1 项、原私有状态安全 4 项，真实 core 通知派发 22 项串行（含新增房间级别 1 项，配置本次隔离 Redis 实跑 presence 子路径），全部通过；子集不重复累计，不外推其余 ignored。覆盖删号等待/不重建偏好、独立 DND/snooze、固定期限重放、私有快照、失房间权限及回复/撤回根拒绝；新增派发回归先确认修复前 `none` 仍生成通知失败，再确认修复后通过。
- S1 双 profile 完整隔离 Chrome smoke 通过：UI 保存 none/all 与独立房间/线程静音、caller-private 全日 UTC DND、暂停 PUT 已提交响应丢失后原绝对期限重试不延时、清除后恢复正常提及通知、移动水平溢出。仅在本次隔离 PG **读取** durable notification job 的完成状态及接收人投影，确认抑制后通知为零但真实消息/线程帧仍到达；不是通过暂时查不到通知或隐藏按钮推断。原 S1/S2/S3 旅程一并通过；一次性容器/profile/临时目录已清理，无生产操作。
- 本批默认 stable 工具链下载及默认依赖镜像获取曾失败，不记通过；补跑 Redis 组先因容器未 ready 失败，改 readiness 等待，后续与 Rust 工程门并行争用 artifact 锁使命令链超时。确认本次容器/目录并精确清理后串行完整重跑通过，超时日志不记成功。最终使用已安装 Rust 1.93.0，并在缓存 PostgreSQL 16 上安装真实 pgvector 0.8.7、缓存系统包构建真实 Redis 8.0.2 本机隔离镜像，与缓存 NATS 2.10 运行。脚本允许显式 `--pg-image`/`--redis-image`，DB-only harness 不启动 gateway；不使用 stub，不外推本批已验证 PG 17/Redis 7、MSRV、生产或供应商兼容性，依赖镜像留在本机缓存。
- 工作区静音/身份卡本批 workspace all-target check/Clippy、完整 lib 重跑、鉴权 lint 8 项、前端 typecheck/test/lint/build 与工程守卫通过；受影响新增代码无 Clippy warning。新增工作区 Solid 9 项、身份卡 13 项（含焦点返回）、生产模块图 Node 4 项，覆盖私有归属/预算、固定布尔重试、关闭/切 scope/迟到/失权、字段/日期/额外账户数据拒绝、转义/不跟踪/不持久化、expiry、只可见轮询与 timer/abort 清理。
- 本批全新完整迁移 PG：新工作区权限 3 项与身份卡 3 项默认并行、完整工作区静音 5 项及身份卡 3 项串行、profile 匹配组 4 项（含原普通资料 1 项与 AI profile 3 项）、真实 core 通知 22 项串行均通过，配置本次隔离 Redis 实跑 presence；子集不重复计数，不外推所有 ignored。覆盖撤权等待后拒绝、停用/mandatory 2FA、离开后自身偏好清理、删号不重建、活 caller/target 等待删除及无资料/到期状态/不改证据/最小字段。
- 本批真实双 profile 完整 Chrome smoke 通过工作区静音 POST 已提交响应丢失→核对→原 true 重试、他人私有状态隔离、消息仍到达但持久通知被抑制、取消后提及通知恢复；消息/目录统一身份卡、无资料可用、资料修改后最新昵称/电话/状态、scope 变化清 PII。实际 native Enter/Tab/Escape 与焦点返回、移动水平边界通过，原 S1/S2/S3 全旅程一并重跑；不是完整屏幕阅读器/软键盘/物理设备验收。
- 本批保留失败证据：页面首次断言期待只在 confirm 内的“不隐藏消息”说明，已补常驻文案；PG fixture 错把 credentials 的 email 放 participants，修 fixture 未改 SQL 历史；Clippy 新 needless borrow 已修。完整 Rust lib 首次有既有 SRT 两项限时测试失败，单独组串行及原 workspace 默认命令完整复跑通过，未改 SRT、不声称已修根因。Chrome 首次 CDP 启动超时，补登录前有界启动诊断；键盘段随后因 CDP Enter 只有 key/code 不生成 native keypress default action失败，改完整 Enter 字符事件/明确前台及真实焦点等待后全旅程通过，失败阶段不计验收。
- S0 持久移动导航新增 Solid 17 项：侧栏 12、ChatShell 3（单 socket/关闭时远端失权/两类可见创建错误）、身份卡 2（返回导航内 source、不抢另一 modal）。覆盖 DOM/owner 不重建、Tab/Shift+Tab、composition Escape、遮罩/草稿、拒绝切换、scope 迟到、断点/锁/观察器/监听清理、子 Iris focus/Escape 接管、关闭时复检及强制清理；完整 typecheck/test/lint/build、workspace all-target check/Clippy、完整 lib 和 authz lint 8 项均复跑通过。初次 typecheck 将只读 unread Map 写成可变 Map、两个 jsdom 断言误依赖 inert 属性反射，改正确类型/标准属性断言后通过，未删隔离断言或放松生产逻辑。
- S0 完整双 profile Chrome smoke 连续通过新增 native 导航 Enter/Tab/Escape、子管理 modal 抢占与返回、390px↔1100px 同一 DOM/select、844↔480px 动态视口、**无任何 modal** 时的移动水平边界及导航内创建校验；自动 helper 先实际打开隐藏导航，拒绝 hidden/inert/无布局按钮，不用编程点击隐藏按钮冒充可操作。所有原 S1/S2/S3 旅程重跑，最后确认 B 抽屉关闭、即使拒绝草稿确认，远端成员移除仍清租户缓存/草稿。新批无 Rust/迁移/依赖改动，无新增 PG ignored；真实 smoke 用新鲜完整迁移隔离 PG/Redis/NATS，既有 PG 集成证据不冒充本批重跑。本机结果仍 `production_acceptance=false`。
- S0 消息区/离线重连新增 Node 9、Solid 34：连接状态/提示/清理 10、操作 epoch/对账 8、当前入口连接/队列/草稿/失权/读失败及陈旧提示 11、历史刷新 5；原消息/编辑/线程/Canvas 与导航回归完整重跑。typecheck/完整 test/lint/build、workspace all-target check/Clippy、完整 lib、authz lint 8 及工程门通过。本批无 Rust 源码/迁移/依赖改动、未新增或补跑 PG ignored；当前 lib 的 ignored 仍为跳过，不把编译或历史证据计为实跑。
- 完整双 profile 隔离 Chrome 通过真实 native socket 断开 + CDP 离线、原 UUID 本地入队与存储、恢复后实际服务端确认且只有一条当前消息、未提交草稿保留、离线期间新消息回放及编辑后的最新页复检、可见“立即重连”/手动历史刷新、既有游标连续性与最多一个同时 OPEN 的 gateway socket。原 UUID 通过**本次隔离 PG 只读 `message_send_keys` → canonical message**核对，不假定历史 DTO 含 UUID。关闭导航且断线期间被远端移除，恢复后的 fresh denial 强制清私有历史/草稿，仍不可被确认取消。原 S1/S2/S3 全旅程一并通过，仍 `production_acceptance=false`；controlled outage 不是长时弱网/物理设备验收。
- 本批保留失败边界：此前 Cargo 冷缓存/下载/包锁构建超时、离线构建缺 `aws-lc-sys` 不计通过；当前环境重新用 Rust 1.93.0 完整构建实际 server/CLI（含迁移）后才 migrate/smoke。初次测试误用不存在的私有 WS 字段，修为实际 ledger/seq gate；新 lint 的 Node Buffer 改显式导入。删除 fresh 对账回归先暴露旧缓存覆盖服务器终态时间/版本，修逻辑而非放松断言。Chrome 先因历史 DTO 不含 client UUID、再因新加入房间没有初始游标失败；修验收取证/建立真实屏障，未改服务器契约或伪造游标，也未将这些失败记通过。早期 `/tmp` 日志在环境刷新后不可用；本次 Rust 成功日志为 `/tmp/aero-s0-reconnect-current-rust-*`，最终前端/工程门及浏览器日志为 `/tmp/aero-s0-reconnect-final-*`；首次通过建立屏障的完整 smoke 为 `current-browser-barrier.log`，失败 Chrome 日志一并保留。
- 动态游标批新增 Node 8（屏障前不持久化/ACK、不重置其他房间/seq、不重连、空房首条、初始屏障/能力/形状校验、回调失败、存储错误、512 候选上限），新 Rust 5（连接隔离/初始成功/重复及容量、实际 poll 的 live gate 等待/FIFO/满队列与取消释放），扩充既有 wire serde 断言。完整前端 typecheck/test/lint/build、workspace all-target check/Clippy、默认 lib、authz 8、工程门通过；聚焦 `ws::` filter 42 项包含原项/名称子串匹配，不当新增数。本批修改 Rust/WS，无新迁移/依赖，不把默认 skipped ignored 计实跑。
- 当前完整双 profile Chrome 不再为新房间主动断线建立屏障：先确认房间不在初始快照、原 native socket 收到 scoped barrier、本地及本次 PG ledger 均已有游标，之后再做离线/原 UUID/草稿/消息与编辑恢复/远端撤权。证据 `cursor_bootstrap_required=false`、`dynamic_scoped_barrier_original_socket=true`、`new_room_server_cursor_verified=true`、最多同时 OPEN 1；原 S1/S2/S3 旅程完整重跑。
- 新 `scripts/ws_room_cursor_smoke.py` 始终独占一次性 gateway/完整迁移 PG/Redis/NATS。9 个真实协议检查通过：非房间成员无页/屏障；已有 server floor 回放 204 条跨 200 页边界；真实 NATS Typing 排在 scoped barrier 后；实际 ACK 落 PG；重复 join 幂等；无 cursor 只发最新 50/正序；页读取受阻期间 canonical 停用后拒绝页/屏障/游标；仅本次 PG 取消唯一 reader 后无屏障、原 socket 再 join 成功；legacy 兼容。历史/floor 是仅本次 PG 的有界 fixture，不冒充 UI 发送或完整设备同步，guard/bus/回放/ACK/停用 API 不 mock。
- 动态批失败保留：新增 Node 先真实复现两项不登记游标/首条不 ACK，修生产链；Clippy 新 doc-backticks 已修。并发 fixture 起初锁整个 messages 表再 DELETE member，0214 的个人线程清理本来就要访问 messages，导致 DELETE 自身 timeout/500，未计通过、未放松断言/SQL/锁序；改为同样 primary 有效访问撤销的 canonical 工作区停用，在锁释放前已提交，再检验等待页及屏障均拒绝。成员移除仍由完整 Chrome 的离线撤权旅程覆盖，不混称同一受阻 SQL 场景。当前日志 `/tmp/aero-dynamic-room-*`，仍是 Rust 1.93.0/PG16-pgvector0.8.7/Redis8.0.2/NATS2.10 本机证据、`production_acceptance=false`。
- 索引第一批新增 Rust：存储 9 个 ignored 内容/lifecycle CAS、worker 4 个 ignored、付费重放 8 个普通测试、exact SHA-256 1 个普通测试、REST query/document dispatch 2 个普通测试。默认 workspace all-target check/Clippy、完整 lib、authz 8 与完整前端 typecheck/test/lint/build 通过；前端仍 Node 216/Solid 300（516），没有新增 UI 用例。受影响代码新 Clippy doc/literal 警告已修，保留无关存量 warning；默认 skipped ignored 不计 PG 实跑。
- `scripts/embedding_index_smoke.py` 每组用全新完整迁移的一次性 PG，不继承 provider/部署配置。存储新 9 默认并行/串行、原 recall fence 4、presence 1、erasure/legal-hold 2、worker 新 4、原 usage 8、扩充的 core side-effect 1 全部通过；**29 个不同测试，9 项复跑不重复累计**。实际 SQL/row wait/queue claim/usage reserve-finalize/replay 生效；worker 的 provider/blob 为有界受控测试 seam，不是外部供应商验收。覆盖旧结果实际计费但不落索引、取消唯一已阻塞索引 UPDATE 后原 job 重放不二次付费、过时提取不出网、租户错配，以及持久子作业版本绑定。
- 索引第一批保留失败：原两项 PG 和 paid replay 单测真实失败；新子模块路径/cleanup 私有 helper 的编译错误、fixture 误认为 rooms→workspace 为 cascade 的 FK 失败、新 Clippy warning 已修。首个等待断言只查直接 blocker，改跟随实际 tuple-lock 等待图并仍要求两个 writer 确实等待；core queue-wide drill 曾被上一组保留的 side-effect fixture 污染，改为各组全新库，未放松原 claim=3 断言或生产锁序/SQL。最新 Chrome 曾在通知 rows 已显示、按钮尚不可操作时立即点击失败；新增有界 readiness/同一 probe 单次点击，继续拒绝 hidden/inert/禁用/无布局按钮，CDP 异常不重试可能已执行的操作，完整重跑通过。失败/中断不记通过。
- 最新实际 server/CLI 重建后，完整双 profile Chrome 原 S0–S3/离线/原 UUID/原 socket scoped 游标及 9 项真实 WS 协议回归通过；这只证明当前链路未回退，不等于真实 provider 质量/账单、staging 或完整模型空间隔离。日志 `/tmp/aero-embedding-*`；实际 Rust 1.93.0/PG16-pgvector0.8.7/Redis8.0.2/NATS2.10，不外推 MSRV/默认镜像。所有本次 owned 容器/目录/进程结束后清理。
- 索引第二批新增普通 Rust 2 项（强类型构造/稳定 Hash golden）、ignored 13 项（空间 8、精确 final-sync 片段/幂等 1、worker 3、自然过期未改 tuple 回滚 1），扩充原 erasure/legal-hold 与 paid/usage 回归。最终 workspace all-target check/Clippy、完整 lib、authz 8、前端 typecheck/test/lint/build 和六工程门通过；受影响源码无新增 Clippy 警告，前端仍 Node 216/Solid 300（516），不是 516 项新增。
- 当前 PG runner **12 组、45 个不同用例**通过：精确 artifact 1、原 job/DLQ 3、空间 8、内容/时间 CAS 10、recall 4、presence 1、erasure/legal-hold 2、worker 7、原 usage 8、core 1；空间 8/内容 10 各并串行复跑，18 次重复不累计。每组 fresh 完整迁移库，确实执行 ignored/拒绝零用例。受控 provider/blob 不冒充供应商；实际 SQL/锁等待/领取/settlement/replay 生效，原付费结果丢失安装后经回填仍 calls=1，新增派生 hash 随 GDPR 清理且 legal hold 保留。
- 第二批失败如实保留：旧未标记向量复现；跨 crate 私有 getter 编译错已改最小 public space descriptor；测试误将 GDPR tombstone 当删除改为验证空 source/无向量/无绑定；错误 filter 零用例被 runner 拒绝并修正。plain 表 `pg_partition_root` 返回 NULL 导致清理被跳过，真实 PG 诊断后用 COALESCE 修复，保留 `/tmp/aero-index-space-canonical-root-failed.log`/`pg-root-diagnostic.log`。自然过期/未改 tuple 回滚的旧 WHERE 实现确实失败（迟到 source），日志 `natural-expiry-repro.log`；新实际取锁后 fence 与原锁等待断言全部通过，不放松生产锁序或计费身份。
- 最终当前 server/CLI/253 与 web 产物下，完整双 profile Chrome 新增**可见真实 select/button** 的 vector/hybrid 搜索（服务端真实 Hash index worker），原 FTS/AI/S0–S3/离线/原 UUID/原 socket scoped 旅程与 9 项 WS 协议全部复跑通过；非物理键盘/真实模型质量或账单验收。最终日志 `/tmp/aero-index-space-final-*`；fmt 66/0 legacy、size 0 违规/69 warnings、migration 253 历史不变、dependency/web 0 违规，truth 原 3 UNWIRED 不强接。仅本机 Rust 1.93.0/PG16-pgvector0.8.7/Redis8.0.2/NATS2.10，未操作生产。
- 登录 session 游标批新增普通 Rust 1 项、ignored 14 项（13 个 scope/权限/轮换/撤销/配额/真实锁等待场景及独立 DDL 幂等 1 项），扩 wire/查询脱敏与原连接屏障断言；新增直接加载生产 WS/ledger 的 Node 14 项，无新增 Solid 页面测试。完整 workspace all-target check/Clippy、默认 lib、authz 8、前端 typecheck/test/lint/build 通过；当前 Node 230 + Solid 300 = 530，受影响代码无新增 Clippy 警告，不把存量 ignored 当实跑。
- `scripts/session_cursor_pg_smoke.py` 最终 **8 组、26 个不同 ignored 用例**通过：新 session 13 并/串行、独立 DDL 1、旧 delivery 3、原 auth session 5、索引 erasure/legal-hold 2、迁移后等价搬移的 badge 1/credentials 1。legacy filter 的名称子串也复跑新 13 项，均按名称去重；每组 fresh 完整迁移 PG。实际等待 session/cursor 行锁后用 DB 时间过期并 rollback 的候选不落 LKG，512 配额不阻原房间/其他登录；不是所有 PG ignored 验收。
- 新 `ws_session_cursor_smoke.py` 的真实同账户双登录检查 10 项通过：不继承旧登录或 legacy floor、scope 在回放前、caller sid 不选 ACK 归属、真实 refresh 保原 floor、session 独立推进/撤销独立清理，以及动态入房不读 legacy floor、其他 socket 不代授屏障、ACK 落当前 session PG。原 9 项动态入房/跨 200 页/live 顺序/受阻撤权/同 socket 重试/legacy 协议也完整重跑；HTTP/Auth/WS/PG 不 mock。
- 最终当前 server/CLI/254 与 web 产物下完整双 profile Chrome 原 S0–S3/搜索/离线/原 UUID/原 socket 旅程通过；只读观察真实 server scope 和 session 台账，`authenticated_session_cursor=true`、`session_scope_preserved_on_reconnect=true`、原 socket scoped 登记/PG 核对为 true、最多 OPEN 1。该 Chrome 仍是原双用户旅程，不冒称已做同账户多物理设备或完整设备同步；同账户双登录由上述独立协议脚本覆盖。日志 `/tmp/aero-session-cursor-final-*` 与前端 `/tmp/aero-session-cursor-web-*`；Rust 1.93.0/PG16-pgvector0.8.7/Redis8.0.2/NATS2.10，仅 localhost/disposable。
- 会话批六工程门最终通过：fmt 74/0 legacy、size 0 违规/68 warnings、migration 254 历史不变、dependency/web 0 违规，truth 0 ORPHAN/原 3 UNWIRED/0 CLAIM-GUARD；七个相关 Python `py_compile`、文档相对链接与 `git diff --check` 通过。最终 owned 容器、临时目录及引用本批路径的进程均空，未触碰其他在运行容器/部署；既有在途修改保留。
- 本批失败保留：修前第二登录应得 50 实际 0，见 `/tmp/aero-session-cursor-repro.log`；追加 DDL 幂等检查与活跃 ACK 并行时实际表锁死锁，见 `/tmp/aero-session-cursor-ddl-live-reapply-failed.log`。DDL 已拆为独立、无并发写入的串行库演练，13 个游标竞态仍并行验证；**没有声称修复在线 DDL 死锁或完成无损发布**，生产必须 drain/维护窗。未改历史迁移或生产授权/锁序来让 fixture 过关。
- 历史分页数据通过已鉴权 API 注入 fixture；Webhook DLQ 仅在本次隔离 PG 写入 fixture，接收地址为保留 `.invalid` 域、不绕过 SSRF 或声称外部 HTTP 已送达。其他正常加入/协作/文件/安全/线程/资料/治理旅程通过当前 UI 完成。移动校验包含水平溢出，但不是完整触摸、软键盘、屏幕阅读器或物理设备验收。
- 本机 smoke 只清理本次 PID/容器/匿名卷；未变更现存部署。未执行生产切换，未验真实 AI、供应商、公网媒体、容量/SLO 或 RPO/RTO。

## 已接入单元与下一步

- API/DTO/共享刷新按 `core/api` 与 `features/*/api.ts` 拆分，兼容 facade 保持原控制器。会话、编辑、历史、上传/下载、对象 URL、安全块渲染及 `ConversationHeader` 已拆分并接实际入口。投票仓储按 `poll/mod.rs`、`create.rs`、`db_tests.rs` 收口，公开模块路径不变。
- 工作区/成员/邀请/DM、房间创建与强归属检查、文本草稿、分页锚点、附件预算、显式未读/已读、2FA/恢复码及主题切换已接 UI。
- 跨标签页账户切换先卸载旧账户/socket/cache；REST 请求阻止身份错配和旧账户迟到结果，包括 JWT/PID 暂时不一致。账户边界不是多设备完整同步协议。
- S0/S1 新增并实际接入 `MessageComposer`、`threads/`、`notifications/` 与 `ProfilePanel`；线程/通知/资料/选择偏好首批扩展本机通过。通知级别/房间及线程独立静音/UTC DND/固定绝对暂停已接 `NotificationPreferencesPanel`、`RoomNotificationPanel` 与原线程面板。工作区静音与消息/目录的统一最小身份卡已接并完成首批本机验收。工作区侧栏拆分、持久移动导航/基本焦点与子弹窗协调已完成首批本机验收。消息区/操作控制器/连接状态已拆分，离线队列/重连复检首批本机通过。仍待其余领域与 WS 帧类型收口、更完整身份/线程入口及其余偏好、完整屏幕阅读器/焦点/物理软键盘、长时弱网及更全面异常旅程；不把首批扩展写成全部体验完成。
- S2 已接行动项预览与编辑确认、任务创建及编辑、单选与多选投票、匿名投票及关闭。任务编辑可改负责人、清空截止时间并按原版本保存，未知结果先刷新，版本变化后不再重发。从已确认消息创建任务会先复检该消息，再预填只读来源与可编辑标题。任务和投票可独立向旧页翻页、返回最新页，刷新保持原游标。流式 AI 与真实 provider 验收仍待。
- 消息编辑器从当前房间成员分页选择并生成结构化提及。草稿随原房间缓存恢复，发送沿用原可靠 UUID。Agent 在调用模型前复检有效房间访问。离线提及的真实 Agent 回复已在一次性本机服务通过，使用无外部凭据的退化路径。
- 当前 Web 的频道目录限制返回行数。Guest 目录仅显示已分配频道中公开且未归档的条目。申请与审批均按当前有效资格处理，迟到的相同提交不会因原请求已被拒变成新申请。频道显式公开或私有写入按原可见性检查冲突，同事务提交审计。已在房间的成员保留访问资格。
- 正确性并行流：首次新房间 scoped 游标、登录 session 独立 floor/轮换/撤销、内容 CAS/paid replay、0253 逐行空间隔离与受控 reindex 已完成首批本机回归。session 资格 ABA 已追加不可变证书/保守重连，同 session 独立易失 cache/丢失显式初始化也已本机闭环；仍待硬件设备认证/持久正文与完整修改流；索引还需完整历史重建/空源与旧账本核对、真实模型质量/费用、容量和部署/完整分区切换演练。不能把首次登记写成完整同步，也不能把空间声明/本机通过写成供应商或生产证明。
- 重连和手动刷新会分批复检当前房间已加载的旧消息。每批在主库当前房间权限下查已有 ID。响应范围或网络有误时保留未确认的批次以供重试，确定缺项清除旧正文并显示不可用。预算用完时可继续复检，消息历史翻页、业务已读与投递进度保持各自语义。双 Chrome 专项用真实已发布的离线编辑、撤回与删除复现早于 head100 的缓存偏差，并对账原草稿与投递进度。
- S3 邀请列表/撤销、成员角色/移除已接当前 UI 并完成首批本机验证；`workspaces/members.rs`/`mute.rs` 与仓储 `members/governance.rs`/`query.rs` 渐进拆分，公开仓储路径保持。审计筛选/游标/当前页 CSV 与房间 Webhook 创建/撤销/元数据日志/DLQ 重排已接 `features/governance/` 并完成首批本机验证；全量导出体验、其余治理/Guest 异常旅程、其余偏好，以及 S4–S5 继续按阶段推进。真实 staging、供应商与生产操作维持待环境/授权状态。所有规划**尚未完成**。
