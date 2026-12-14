# Aero IM — SolidJS Web Frontend

Aero IM 的 Web 前端已直接切换为 SolidJS + Vite，并使用本地
`~/iris-ui` 的 `@iris-ui-kit/solid` 组件适配器。

## 构建

```bash
cd /home/u1/aero-im/web
pnpm install --frozen-lockfile

# ~/iris-ui 源码或其组件发生变化时执行
pnpm run build:iris

pnpm run build
```

产物位于 `web/dist/`。`pnpm run build` 会先执行 TypeScript 类型检查，再执行
Vite 生产构建。

开发模式：

```bash
cd web
pnpm run dev
```

开发服务器地址为 `http://127.0.0.1:5177`，并将 `/api`、`/ws`、`/hls` 代理到
本地 Rust gateway 的 `3030` 端口。

让 Rust gateway 托管构建产物：

```bash
AERO__SERVER__WEB_DIR=./web/dist cargo run --bin aero-server
```

## 目录

- `index.html` — Vite/SolidJS 页面入口。
- `src/main.tsx` — Solid 根挂载。
- `src/App.tsx` — Iris Provider、会话恢复、登录注册和认证门。
- `src/ChatShell.tsx` — 房间、消息历史、Presence 和唯一 WebSocket 实时消息；逐步拆出领域视图。
- `src/api.ts` — 兼容 API facade；DTO/共享刷新在 `src/core/api/`，领域适配器在 `src/features/*/api.ts`。
- `src/features/` — 工作区/目录/邀请管理、历史/附件/安全消息块、会话/2FA/个人资料、当前房间搜索/AI，以及 `collaboration/` 行动项/任务/投票。
- `src/features/workspace/WorkspaceSidebar.tsx`、`src/core/ui/createNavigationDrawer.ts` — 桌面侧栏/≤620px 持久移动导航，共用一个 `WorkspacePanel` DOM/owner，关闭仍运行原失权复检，不另建 WS/刷新。复用 Iris focus trap/body lock；背景 inert、子 Iris modal 接管、断点/RAF/监听清理、动态视口/safe-area、创建校验在导航内可见；不声称完整屏幕阅读器/物理软键盘验收。
- `src/features/workspace/MemberPanel.tsx` — 独立有效身份、成员游标分页、旧角色冲突确认、角色/移除/非 Owner 自离；后台复检强制清理失权租户，不推断分页外 Owner 数。
- `src/features/governance/AuditPanel.tsx` — 有效 Owner/Admin 审计组合筛选、50 条游标分页及重新鉴权的当前页 CSV（非全量/严格快照）；2 MiB 响应预算、转义/截断、关闭/失权清理，不存浏览器 PII，不自动导航目标或校验可选 HMAC 签名。
- `src/features/governance/WebhookPanel.tsx`、`createWebhooks.ts` — 当前房间共享 Hook 创建/撤销，Owner/Admin 元数据日志/DLQ/稳定 UUID 单条重排；两个方向独立 50 条窗口、1 MiB 成功响应预算，原操作仅面板内存保留，人工重试。生成凭据首次显示、5 分钟/隐藏/关闭/切房后清除，不存浏览器；出站地址会向成员展示，不能在 URL 放秘密。真实外发复用既有 SSRF/HMAC/持久投递，不承诺 exactly-once。
- `src/features/threads/`、`notifications/` — canonical 线程直接回复分页/关注/独立静音/通知级别/显式全部已读，接收人绑定收件箱及重新授权的跨工作区定位；复用原 WS 和可靠发送。
- `NotificationPreferencesPanel.tsx`、`RoomNotificationPanel.tsx`、`WorkspaceNotificationPanel.tsx`、`createPreferenceEditor.ts` — caller-private UTC 每日 DND/一次性暂停、房间级别/工作区和房间独立静音，8 KiB 客户端成功响应预算、可见打开时 15 秒有界复检、草稿/代际隔离。`all` 只保留既有通知候选，非每条消息通知；改级别不解除静音，静音不隐藏消息。原操作只内存保留、核对后人工重试；暂停固定绝对期限不延时，关闭/放弃不撤销服务端。
- `src/features/identity/` — 消息发送者/工作区目录统一只读身份卡，复用认证/刷新；最小 `GET /api/participants/:id/card` 保留已有登录后目录公开语义，primary 复检活 caller/target，不取登录邮箱/头像。两端成功 JSON 8 KiB，文本转义、不跟踪/自动联系人链接/存浏览器；打开可见时 30 秒有界复检，scope/关闭/卸载清 PII，过期状态不冒充 presence。目录不叠两个 dialog，native Enter/Tab/Escape/焦点返回首批本机通过，完整可访问性仍待。
- `src/core/cache/scope_preference.ts` — 账户绑定、有界 ID 选择偏好；恢复必须复检当前有效工作区/房间，不保存资料 PII。
- `src/features/messaging/ConversationHeader.tsx`、`MessageComposer.tsx` — 房间研究/Webhook/协作/已读入口与 IME 安全消息输入，不另建 WebSocket。
- `src/features/calls/` — 当前 Solid 私聊的浏览器语音/视频与房间通话记录。仅原连接具备 `direct_call_v1` 时显示呼叫；接听前不读取被叫设备。原连接丢失后释放媒体，发起新通话需要用户操作。房间记录读取最近 50 条。`AERO_DIRECT_CALLS=1` 默认关闭，启用前先迁移并完成全部 gateway 更新。
- `GroupCallPanel.tsx` 与 `createGroupCall.ts` — 当前频道和群聊使用原 WS 加入、退出及显式重入 SFU 通话。与一对一共享设备占用，群呼初次和重入均静音。`AERO_GROUP_CALLS=1` 默认关闭。群专项已验证本机两 gateway 的双向 RTP 和撤权后媒体停止。
- `CallReportPanel.tsx` — 在已结束通话内读取现存复盘和每页 40 条字幕。分页、关闭和撤权会清除相应当前内容。
- `src/features/live/` — 当前公开直播目录、创作者和观看。目录显示当前未绑定房间的在播流，创作者取得外部推流地址及显式轮换。RTMP/SRT 用同源 HLS，WHIP 默认 HLS，支持切换 WHEP 视频。hls.js 按需加载自托管构建，CSP 用 `media-src 'self' blob:` 允许 MSE 播放。[hls.js 浏览器集成](https://github.com/video-dev/hls.js)
- `MessageTimeline.tsx`、`createMessageActions.ts` — 独立消息记录/操作控制器，保留版本、冲突草稿、锚点、身份/线程入口；账户/租户 epoch 隔离反馈/迟到结果，未知删除/反应先 fresh 核对，不盲目再写。删除对账保留服务端终态版本与时间。
- `src/core/realtime/createConnectionState.ts`、`ConnectionBanner.tsx` — 原连接只读投影、浏览器网络提示、当前房间队列/存储警告、显式登录恢复。原 `WsClient.retryConnection()` 加速既有退避/共享轮换且不并发建连，不重置游标/seq；入队或 socket 写入不算发送确认。恢复及“刷新当前消息”复用历史读取器的有界最新页/失权清理，不叠加并发、不丢草稿/已翻页游标；不是全历史/修改流同步。首次读失败不冒充空房，有缓存时标明未同步；断线时保留但标明陈旧的 presence 名单，不伪造当前在线。
- `ws_delivery_scope.js` / `ws_delivery_cache.js` — 当前 `ChatShell` 显式请求 cache 模式：原唯一 `WsClient` 先接已验证 `delivery_scope`，用仅应用内存的凭据 register/resume，再应用服务器 `delivery_cache_scope`/accept 后回放。正常重连/共享 refresh 保留，重载不从磁盘恢复旧 cache floor，不双写旧 session 表；缺 capability/坏 scope/回调失败不降级。session 默认值仅保留兼容调用者。[部署/恢复与仍待边界](../docs/runbooks/cache-delivery-cursors.md)。
- `DeliveryCacheBanner.tsx` — 易失缓存被破坏性清理前 fencing ACK/generation/迟到回调并关闭原连接，显式初始化新实例；准确提示最近 50 起步/旧历史可翻页/非完整恢复，以及 session 注册或累计 cursor 配额拒绝。台账写失败另为 `storage_blocked`：保留同 cache/正文/seq/since/原队列 UUID，停自动重连；存储恢复后通过可见动作执行一次原连接/共享 refresh，完整回放和新屏障后才恢复 ACK/发送，不初始化新 cache。不是设备认证或持久正文。
- `ws_delivery_barrier.js`/`ws_seq.js` — 原 `WsClient` 的屏障/ACK 与 seq gate 拆分，保留 facade。`delivery_room_ready_v1` 的 scoped 屏障在同一连接追加首次加入房间，先完整回放/应用再本地持久化/ACK，不重置其他房间；候选最多 512，能力/初始屏障/形状/回调/存储失败均 fail-closed。不是 device 级 cursor 或完整修改流。
- `src/style.css` — 使用 Iris CSS tokens 的页面布局样式。
- `vite.config.ts` — Vite、`vite-plugin-solid`、开发代理和 `dist` 配置。

旧版原生 JS 文件暂时保留为迁移参考，但不再被 `index.html` 加载；新的
SolidJS 应用是唯一的前端入口。

## Iris UI 本地依赖

`web/package.json` 通过 pnpm `link:` 依赖相邻目录中的 Iris UI：

```text
../../iris-ui/packages/solid
../../iris-ui/packages/core
../../iris-ui/packages/theme
../../iris-ui/packages/tokens
```

因此当前工作区布局需要满足：

```text
/home/u1/iris-ui
/home/u1/aero-im
```

`pnpm run build:iris` 实际执行 `~/iris-ui` 工作区中 Solid 适配器及其依赖的构建。

## 后端通信

前端使用同源相对路径：

- REST：`/api/*`
- WebSocket：`/ws?token=...`
- HLS：`/hls/*`

生产环境建议由 Rust gateway 或反向代理同时提供静态文件、REST 和 WebSocket，
避免跨源认证和 WebSocket 配置问题。

## 校验

```bash
cd web
pnpm run typecheck
pnpm test
pnpm lint
bash ../scripts/web-check.sh
```

本机真实双用户 UI 验收（含真实 native socket/CDP 离线、原 UUID 队列与确认、未发送草稿保留、重连新消息/当前页编辑复检、可见手动重连/历史刷新、既有游标连续性/单 socket、离线期间撤权后的强制清理；持久移动导航 native Enter/Tab/Escape/子 modal 焦点协调/断点不重建/动态视口/无弹窗时水平边界/关闭仍失权清理，线程/通知跨工作区定位、资料与选择恢复、邀请撤销、Owner 保护/管理员边界/降权/成员移除后的强制缓存清理、审计精确筛选/当前页 CSV/降权读取导出拒绝、入站 Hook 创建/投递/撤销/原键重试和共享成员/管理员边界，UTC DND/工作区及房间和线程独立静音/真实通知抑制（消息仍送达）/暂停丢响应后固定绝对期限重试/工作区静音原布尔重试、统一身份详情与 native 键盘和焦点、scope PII 清理，以及任务/批次已提交但响应丢失、重载恢复、投票语义；仅创建/清理本次一次性服务，镜像需已缓存）：

```bash
# 仓库根目录执行
cargo build -p aero-server --bin aero-server --bin aero-cli --locked
pnpm --dir web build
python3 scripts/im_browser_smoke.py --isolated
```

当前 Web 的独立真实浏览器场景复用相同的隔离服务和构建产物。

```bash
python3 scripts/im_browser_smoke.py --isolated --channel-discovery-only
python3 scripts/im_browser_smoke.py --isolated --loaded-history-only
python3 scripts/im_browser_smoke.py --isolated --collaboration-history-only
python3 scripts/im_browser_smoke.py --isolated --agent-mention-only
```

需要 Docker、Google Chrome、Python `websockets`。仅使用已缓存镜像；可通过 `--pg-image`/`--redis-image` 显式选择其他真实依赖版本（PG 必须含真实 pgvector，不用 stub），报告注明实测版本。本批本机使用 PostgreSQL 16/pgvector 0.8.7、Redis 8.0.2 与 NATS 2.10；Rust 使用已安装的 `RUSTUP_TOOLCHAIN=1.93.0`，不等于重跑 MSRV。脚本隔离 PG/Redis/NATS、数据目录、
RSA 与 Chrome profile，宿主端口随机分配；不读取现存部署配置或付费 provider。
`im_ui_backend.py`/`im_ui_controls.py` 保留原隔离服务和可见 UI 控件，`im_connection_smoke.py` 只观察最多八个真实 native socket，不 mock server/发送/ACK。原 UUID 在本次隔离 PG **只读**发送回执核对；历史 DTO 本身不含 UUID。当前 smoke 要求新加入房间不在启动快照、原 native socket 收到 scoped barrier、本地和本次 PG 的真实 cache cursor 已登记（session/cache scope 均来自服务器，普通重连不变），**不再主动重连 bootstrap**，之后才测断线连续性；不伪造游标。控制离线不等于物理设备/长时弱网。
通知抑制检查等待仅本次隔离 PG 的持久通知 job 完成并读取接收人投影，不用短时未出现通知推断通过。Webhook DLQ/重排使用仅本次隔离 PG 的元数据 fixture，地址为保留 `.invalid` 域；不是外部接收者/HMAC 网络验收。历史分页另用已鉴权 API fixture，其他旅程走当前 UI。
这验证当前 UI 与本机后端流程，不代替真实 AI/供应商/公网媒体或完整移动可访问性验收。
独立动态入房协议回归（无需 Chrome，仍始终全新隔离服务，先重建上述 server/CLI）：

```bash
python3 scripts/ws_room_cursor_smoke.py \
  --pg-image aero-notification-prefs-pg16:local \
  --redis-image aero-notification-prefs-redis:local
```

覆盖超过 200 的完整 server-floor 回放/live 顺序、cursor-less 最新 50、真实 ACK、未授权/停用等待/临时查询取消后原连接重试与 legacy。历史/floor fixture、暂时读取锁/取消及观察只访问本次 recorded PG，不放宽授权、伪造 bus/ACK 或连接已有部署。当前登录 session 独立游标另有真实双登录回归：

```bash
python3 scripts/ws_session_cursor_smoke.py \
  --pg-image aero-notification-prefs-pg16:local \
  --redis-image aero-notification-prefs-redis:local
```

同账户不同登录不共享 floor、实际 refresh 后原进度、caller sid 不选择 ACK 归属、动态入房不读 legacy floor、其他 socket 不代授屏障，以及撤销清理均在一次性后端实跑。该 session-only 专项不提供同 session 独立 cache；当前 Web 的易失缓存协商另见下文，硬件设备认证/持久正文/完整修改流仍待；已登记 session 房间的资格 ABA 现由 [0255 不可变证书/保守重连](../docs/runbooks/delivery-eligibility-epochs.md) 围栏，旧 gateway 混跑/降级不保证安全。当前 `WsClient` 的应用拒绝/抛错、失败 catch-up、resync 或协商失败，在回调/异步关闭前冻结整条连接的 ACK/候选/accepted-ready/发送并停止 ACK/ping，使用浏览器合法4002关闭；保留原 socket 到实际close，再由原退避/共享refresh续接，不伪造close或替换OPEN/CONNECTING/CLOSING。普通同 owner 恢复保留 session/cache ledger/seq/since、凭据和原UUID，新屏障前不放行；畸形认证scope仍严格清候选。incoming服务端1011/1012不改。session-only 存储写失败仍隔离该房间，不借旧台账恢复 ACK；当前 cache 模式则关闭并阻塞整条原连接，保留同 cache 供显式恢复。阶段状态、剩余项与证据见 `docs/sprint/FRONTEND_DELIVERY.md`。

新增真实资格 ABA 回归（同样先 build 当前 server/CLI 与 Web）：

```bash
python3 scripts/ws_membership_epoch_smoke.py \
  --pg-image aero-notification-prefs-pg16:local --redis-image aero-notification-prefs-redis:local
python3 scripts/im_browser_smoke.py --isolated --membership-epochs-only \
  --pg-image aero-notification-prefs-pg16:local --redis-image aero-notification-prefs-redis:local
```

完整 `im_browser_smoke.py --isolated` 也包含新旅程：当前 Solid 应用早于 head100/latest50 的缺口、同 session/最多一个 OPEN socket、原可靠队列 UUID 的真实 PG receipt。破坏性缓存清理后通过可见 UI 显式初始化；不是持久设备缓存或全历史修改流。

同一实际 JWT/session 的独立易失缓存专项（先 build 当前 server/CLI/Web）：

```bash
python3 scripts/cache_cursor_pg_smoke.py \
  --pg-image aero-notification-prefs-pg16:local --toolchain 1.93.0 --jobs 8
python3 scripts/ws_cache_cursor_smoke.py \
  --pg-image aero-notification-prefs-pg16:local --redis-image aero-notification-prefs-redis:local
python3 scripts/im_cache_cursor_browser.py \
  --pg-image aero-notification-prefs-pg16:local --redis-image aero-notification-prefs-redis:local
```

两个隔离 Chrome profile 复用同一真实 session，核对独立 cache floor、A 的跨 200 页早期缺口真应用、重载拒绝污染旧台账、显式新 cache 提示、原 UUID/PG receipt 与每 profile 最多一个 OPEN socket。cycle-003 同脚本新增准确 cache 台账 key 写失败注入（不破坏发送队列存储、不主动离线/重载替代故障），持续失败单次尝试/不自动循环、同 cache/session/注册数不变、超过 200 缺口完整回放后 ACK/原 UUID 确认、B floor 独立及草稿保留。早期消息另确认不在真实 REST head100；有界 SQL fixture 使用递增 ULID 形状 ID，而不是随机 UUID 的伪时间顺序。cycle-005 同一脚本又实际拒绝一次真实合法 native 消息的应用回调：健康在线服务、无人工关socket/offline，原socket合法4002关闭、原自动重连保同cache，206条跨页回放/页面应用/持久化及新屏障后才ACK与发送原UUID；旧floor不动、真实head100无早期正文、PG receipt/草稿/注册数/最多一个OPEN均核对。仅本机 fresh PG/Redis/NATS；原 session/legacy/资格专项不删除，整个cache/recovery待独立审查，完整同步、真实设备、容量和部署仍待。
