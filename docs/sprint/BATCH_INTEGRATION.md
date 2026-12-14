# 批处理增量集成交接 — 2026-10-16

## 状态：代码已集成，缓存恢复仍未通过整体验收

> 后续状态（2026-12-09）：两项恢复缺陷的真实故障专项已通过。历史独立审查结论保留，
> 随后的本机独立复审已通过所述缓存恢复范围。部署放行另行验证。见文末专项记录。
> 下文保留 2026-10-16 集成时的事实与失败证据，不代表两处源码仍未修改。

用户明确授权“先合并”。本次将独立 worktree 相对**批处理启动时完整 dirty 快照**的73个增量文件合入 `/home/u1/aero-im` 当前 `main` 工作树；不是按旧 HEAD 复制整棵源码，不覆盖原有在途修改，不创建 Git 提交/merge commit，不发布/部署，也不迁移共享开发库或生产库。

- 两个工作树 HEAD 均为 `e57ed94c096bfc532be5a19c1013e0c6827ccb29`，独立 worktree 本身未提交。
- 集成前原工作树2770个 tracked/未忽略文件与批处理起始快照无漂移；73个增量路径无冲突。`git apply --check` 后应用，逐文件核对与来源一致，原非增量文件与暂存区保持不变，`AGENTS.md` 未改。
- 来源：`~/.abr/projects/aero-im-24h-20261015T070322Z/worktrees/aero-im`。本次完整源码/暂存状态备份及精确增量位于同运行根的 `integration-20261016T083111Z/`（私有目录），`integration.json` 记录保全核对。
- 新增0255资格代际、0256缓存实例迁移；0001–0254历史文件不变。本次仅重建当前迁移二进制并在一次性库验证，不将 additive/幂等称为在线 DDL 安全。
- 原批处理任务与对应写入者均已停止；不操作其他交互会话/部署进程，不删除独立 worktree 或证据。

集成后只补文档以保留最新 FAIL 结论，并去除 `web/ws_cursor_compat.test.js` 一处多余 EOF 空行；不顺带修复以下业务缺口，不修改门禁、预算或断言。

## 纳入的实现

1. Session 资格代际证书：旧房间/工作区资格不能跨 ABA 复用 ACK 屏障，保守关闭后原唯一 WS 完整向前回放。
2. 同 verified session 内独立易失 cache 身份/凭据/floor、原 socket register/resume/accept、配额、撤销/GDPR/room clear。
3. 当前 Solid 的丢缓存显式初始化、台账故障同 cache 恢复、原队列 UUID 与草稿保全、屏障前禁止 ACK/业务发送。
4. 浏览器合法4002退休、全局失败围栏与原 close/退避/共享 refresh 续接；服务端 incoming1011/1012不改。
5. PG锁等待/过期证明的阶段同步与精确PID/递归阻塞图、提前完成诊断；原 DB+2秒和生产守卫/写后过期检查不变。

以上不是硬件设备认证、持久正文或完整编辑/撤回/删除修改流。

## 两项保留的本地阻塞（不因用户授权集成而转 PASS）

### 初始/resume回放查询失败恢复

`ws_impl/backfill.rs` 查询失败返回 `None`，`ws_impl/socket.rs` 未排成功屏障仍继续运行；当前 cache 客户端等不到 `accepted_ready`，但 OPEN socket 又不能被替换，可能停在不可恢复状态。

目前是独立源码审查 finding，**尚未完成该分支的 fresh PG/Chrome red→green**。已有动态 join 查询取消或阻塞后成功释放不能替代。后续须精确取消一次初始 resume 页查询，退休原连接、不排部分屏障，并证明同 cache 跨页回放/新屏障后才 ACK、发送原 UUID。

### 显式单次存储恢复遇协商拒绝

`web/ws_delivery_cache.js::reject` 清除 `storageBlocked/storageRetrying`，显式恢复留下 `closedByUser=false`；异步 close 随后可走普通自动重连，突破单次尝试。

cycle-006 已有加载实际生产 JS、受控 storage/frame/transport、真实异步 close 与1秒退避 timer 的 Node red：第3个 socket 被创建，断言 `3 != 2`、exit1。**不是 Chrome/PG 验收，不是修复通过**。该轮模型任务163秒超时，无有效完整交接产物；controller保留了原始脚本/日志与源码未变证明。后续保留错误/配额分类、owner/凭据与单次恢复策略，补正式回归和真实浏览器证明。

## 证据与验证分层

历史独立 worktree 的 cycle-005 controller 21＋5检查、Node311＋Solid311、57个去重真实PG用例及WS/Chrome记录均保留；独立审查最终为 **FAIL**。PG证明和合法关闭的有效成果不能覆盖上述两项缺口。cycle-004的真实锁图已定位一次上游排队使短scope提前过期，未据此宣称所有历史失败同因。

本次当前工作树基础/既有回归已重跑；**这不是对两个剩余失败状态的验收放行**。实际日志/完整argv/退出码见私有集成目录的 `*-results.json`、`verification-summary.json` 及逐命令 `.log`：

- Rust `cargo check --workspace --all-targets --locked`、`cargo test --workspace --lib --locked`、`cargo clippy --workspace --all-targets --locked`、`cargo test -p aero-server --test authz_lint --locked` 全部通过。默认lib合计2359通过/908 ignored，ignored不能当集成通过；受影响Rust代码无新增Clippy诊断，原无关warnings保留。
- `pnpm --dir web install --frozen-lockfile`、typecheck/test/lint/build全部通过；Node311＋Solid311＝622，Solid28文件。未改/重建相邻Iris源码或依赖版本。
- 六工程门、14个相关Python文件语法及`git diff --check`通过；最终另核对46条文档相对链接和包含untracked文件的精确快照增量差异。原UNWIRED/尺寸warnings未放宽或强接。
- 当前源路径的实际server/CLI已重建，随后在**全新完整迁移的一次性PG**运行session、eligibility、cache三个runner。按全名去重57项通过，分别30/30/14项包含复跑/重叠，不是74个不同用例。
- session双登录、动态入房、资格ABA、cache真实WS回归全部通过；同JWT双profile/cache故障恢复Chrome、原完整当前Solid Chrome旅程最终通过。使用本机cached PG16/Redis8/NATS2.10镜像、Rust1.93.0/jobs8；不是MSRV/默认镜像/供应商或staging证明。
- 第一次cache Chrome在CDP就绪前以-6退出，原因是集成日志长路径下的AF_UNIX `SingletonSocket` 超限；该次未运行页面断言，`live-results.json` 的失败不改写。仅把本次验证TMPDIR改为短的自有私有目录，两套浏览器都在新目录/新服务重跑通过，记录为 `browser-retry-results.json`。未通过改生产代码/放宽断言处理该环境失败。
- 合入后的实际生产JS另重跑上述Node负例，仍exit1、`3 != 2`，`known-storage-rejection-red.json`明确标记“预期未修复失败，不是通过测试”。初始resume取消缺口仍未新增故障实跑。
- 本次owner容器与引用本次路径的服务进程最终为空，短临时目录已按所有权记录清理；失败日志、一次性测试profile/配置/RSA等私有证据保留，不公开/提交这些运行材料。

完整全局ignored、真实供应商、Safari/物理设备、公网/跨主机、容量/SLO、部署与完整分区cutover均不因本次集成获得验收。生产仍需独立授权维护窗、备份、drain与统一 gateway；旧 gateway 混跑/降级不安全。

## main 本地 Git 落库 — 2026-10-16

用户新增明确授权 `merge to main branch and make commits`。执行时当前分支已是 `main`，上述73个批处理增量也已集成，无需额外合并分支；未合并其他历史分支，也不制造空 merge commit。

- 代码提交：`d87112c`（`feat: integrate scoped delivery, embedding provenance, and Solid recovery`）。包含原有在途实现与已集成批处理代码、迁移和测试，不将整份代码提交误算为24小时任务新增成果；验收/部署边界随本文件所在的文档提交一起落库。
- 上文“两个 HEAD 相同／未创建 Git 提交／暂存区未变”是**先前工作树集成时的历史事实**；本节记录后续新增的本地提交操作。没有 push、发布、生产部署或共享数据库迁移。
- 提交前2806个源文件逐一 SHA256 核对与先前集成最终快照一致，原暂存区为空；完整源码、暂存状态和改动备份保留在私有运行目录 `commit-main-20261016T221405Z/`。仅显式暂存本任务已有191个变更路径，按180个代码路径／11个文档路径分组，不扫入运行材料或其他历史分支。
- 本轮重新执行 workspace all-target check、默认 lib（2359 passed／908 ignored，不计集成通过）、Clippy、authz 8、前端 typecheck/test/lint/build（Node311＋Solid311＝622）、六工程门和差异检查，均通过；未禁用有效 pre-commit hook，代码提交时 hook 的 cargo check 实际通过。
- 新增文件进入暂存区后，`git diff --cached --check` 额外发现 `web/ws_seq.js` 的一个文件尾空行，提交先中止；仅删除该一个空行，无业务变化，随后前端四项检查和暂存差异检查再次通过。未修改门禁、预算或断言。
- 本轮再次运行合入后生产 JS 的单次恢复／协商拒绝 Node 负例，仍 exit1、`3 != 2`；这是**预期未修复失败，不是通过测试**。上述两个本地恢复阻塞和整体 **FAIL** 结论继续保留，提交不代表功能验收或生产放行。
- 本次 Git 操作没有重跑 fresh PG／WS／Chrome，沿用相同业务源码在先前集成时的明确实跑记录；不得将其改写为本轮新测试。原始命令、退出码、负例和格式清理记录见该私有目录的 `validation-summary.json`、`known-red.json` 与逐命令日志。

## Web 产品化后续修复 — 2026-11-23

用户后续要求将 Web 完善为可用产品。当前源码已包含下列改进；本节不覆盖上文历史 FAIL，也不代表发布或部署授权。

- 当前 Solid 会话导航新增授权房间列表内搜索、频道/群聊/私聊分组、全部/未读筛选、无结果/无未读提示和被筛选隐藏的当前房间返回入口；筛选不切换房间，切工作区清筛选，仍只有原 WS 与持久工作区控制器。
- 无会话时提供团队创建/邀请/房间引导，区分房间加载失败；登录与应用标题改为产品说明。缓存正常时隐藏技术说明，保留异常恢复入口与状态 DOM。Welcome 事件回调的 Solid owner 警告已修；房间分组后测试改为按可见名称定位，不依赖旧数组下标。
- `socket.rs` 只有完整初始回放及末次资格复检成功才排入成功屏障。失败时通过原 writer 有界发送服务端 Close1011、等待关闭后取消，并保留统一 Hub/presence/task 清理；不提前启动 live forwarding。Rust 回归覆盖部分页队列顺序、满队列、writer 退出/不响应与已取消分支。
- `ws_delivery_cache.js::reject` 在清除 `storageRetrying` 前保留禁止自动续接标志；四类协商拒绝不突破显式单次恢复，正常成功后的重连保持原行为。新增 Node 回归已通过，修复前真实 timer Node red 仍保留在 `/tmp/aero-cache-rejection-baseline-red-detailed.log`；不是浏览器 baseline red。

验证分层：

- 已执行：workspace all-target check、Clippy、authz 8 项、socket 定向 4 项，以及 truth/file-size/web/dependency、相对 `f6857f2` 的 Rust 格式与迁移不可变检查。两个 Rust 变更文件无新增 Clippy 诊断；仓库原有警告保留。实际 server/CLI 已重建，工具链 Rust 1.99.0，不冒称 MSRV 验证。
- 前端 typecheck/test/lint/build 已通过；最终数量与最新修正记录见 `FRONTEND_DELIVERY.md` 当前批次及 `/tmp/aero-product-final-web-*.log`（早期完整记录为 `/tmp/aero-product-web-*.log`）。已有 identity poll 的 Solid owner 警告能在本轮前 `f6857f2` 的相同调用链找到，未作为本轮新缺陷修复；不宣称全仓零警告。
- 全量 workspace lib 测试已尝试，但 `aero-ai` 的 13 项本地 HTTP stub 测试因沙箱禁止监听而失败，后续 crate 未完整执行；日志 `/tmp/aero-product-rust-test.log`。这次不能记为全量通过。沙箱外重跑请求随服务重启中断，未获得成功结果。
- `im_cache_cursor_browser.py --initial-replay-only` 已准备真实首个 resume 页取消、1011 关闭、同 cache 205 条完整回放、真实 REST head100 排除早期正文、原 UUID 的 PG receipt/页面 ID 对账及草稿保留；它不声称已验证收到 200 条后的第二页取消。
- `im_cache_rejection_browser.py` 已准备两个同 JWT 的真实 Chrome profile、准确台账 key 写失败、仅本次 PG 单条凭据 hash 失效导致真实协商拒绝、超过退避周期无额外连接、无 ACK/发送和另一 profile 正常工作的检查。
- 上述两个新浏览器故障专项、当前完整 UI smoke 和本轮桌面/移动视觉检查**尚未执行成功**。Docker 首次运行被沙箱拒绝，后续权限请求被服务重启中断，不能将脚本存在或语法通过记为浏览器验收；没有因此连接共享开发/生产服务替代验证。

后续执行顺序：在允许启动本机隔离测试服务后，先重建最终 server/CLI 与 Web，运行两个故障专项和完整 `im_browser_smoke.py --isolated`；检查真实页面及全部断言，再更新独立验收结论。仍保留物理设备、Safari、供应商、公网媒体、容量/SLO 和生产部署的独立边界。

## 本机恢复故障专项验收 — 2026-12-09

源码基线 `30a0f4e`。以 Rust 1.99.0 检查 server 与迁移 CLI 构建，再构建 Solid Web。
每项使用各自全新迁移的 PostgreSQL 17.10/pgvector、Redis 7、NATS 2.10 和真实 Chrome 156。

- `python3 scripts/im_cache_cursor_browser.py --initial-replay-only` 通过。精确取消本次隔离库的首个 resume 页查询，原 socket 以 1011 关闭，未发 ready、ACK 或待发消息。以原 cache 完整回放 205 条后才继续 ACK 和发送。早期正文超过真实 head100，原 UUID 与 PG 回执、页面消息 ID 一致，草稿保留，每个 profile 最多一个 OPEN socket。
- `python3 scripts/im_cache_rejection_browser.py` 通过。准确的台账写入故障叠加真实 PG 凭据拒绝，只发生一次用户触发的恢复尝试。超过原重试周期后仍无额外 socket、ACK 或业务发送；草稿、原 UUID、旧进度与注册数保留，另一 profile 继续投递。

首个专项覆盖首个 resume 页取消。专项通过说明两个修复场景已取得当前本机实测证据。

后续集成构建又通过 `im_cache_cursor_browser.py` 完整专项和
`im_browser_smoke.py --isolated` 双用户专项。资格变化专项分别断开后重新入房与停用后恢复。
每次覆盖 205 条只能从数据库回放取得的消息、触发变化的实时消息和原队列回执。
历史查找选择器改用当前「私聊」分组。线程已读动作等待控件可用并验证设置回执。

当前 Web 增量在各自隔离的 PostgreSQL/Redis/NATS 与真实 Chrome 上验证通过。

| 场景 | 本机证据 |
|---|---|
| 频道发布、发现和申请 | 管理员在当前页面公开频道，普通成员从目录直接加入。私有频道按已知 ID 提交、从拒绝后显式重申、核对丢响应，批准后开放访问。将公开频道设为私有后从目录消失，已有成员继续可访问。 |
| 旧消息复检 | 离线期间实际发布旧消息的编辑、撤回和删除，同时覆盖过期的消息详情。两页之外的已加载旧正文按有界响应收敛，原草稿及投递进度保留。 |
| 任务与投票 | 从已确认消息预填来源，再显式确认创建。真实提交响应丢失及重载后以原键重试，任务状态、来源定位、重指派、清空期限和并发冲突通过。任务和投票各 52 条同时间戳记录按独立页正确推进。 |
| 结构化提及 | 当前编辑器选择真正房间成员。离线入队再重连，用原 UUID 确认结构化提及并收到已安装 Agent 对原消息的线程回复。 |

按 `web/README.md` 的隔离命令，可分别运行频道、旧消息、任务和投票分页、Agent 提及专项。
任务和投票分页的迁移索引已用新 CLI 在一次性 PostgreSQL 上验证，真实执行计划使用房间与复合游标。
完整 Rust workspace library、all-targets 检查、Clippy 和鉴权 lint 已通过该批。
这些证据来自本机隔离环境。真实 provider、生产容量与发布仍需独立验收。

## 缓存恢复本机独立复审 — 2026-12-09

两项历史阻塞在独立的真实 Chrome、一次性 PostgreSQL、Redis 和 NATS 中复跑通过。
同 JWT 双 profile 完整专项也通过，包括同缓存恢复、浏览器 4002 退休、污染台账隔离和原 UUID。

独立复审发现 WebSocket 打开时就重置缓存连接的失败计数。连续三次实际取消首个
resume 查询时，下一次连接都在约 1 秒后开始。修复后，缓存模式在完整应用成功屏障后重置计数。
同一真实故障专项中，前置断开使用首个退避间隔，三个失败后的连接间隔约为 2、4、8 秒。
各失败连接均为 1011 关闭，且未发 ready、ACK 或待发消息。同一缓存随后完整回放 205 条，
保留原 UUID 和草稿，每个 profile 最多一条 OPEN 连接。默认 session 与显式单次存储恢复
有独立回归。此结论适用于本地所测缓存恢复流程；历史 FAIL 继续保留为当时的结论。
