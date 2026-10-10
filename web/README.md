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
- `src/ChatShell.tsx` — 房间、消息历史、Presence 和 WebSocket 实时消息。
- `src/api.ts` — 兼容 API facade；DTO/共享刷新在 `src/core/api/`，领域适配器在 `src/features/*/api.ts`。
- `src/features/` — 工作区/目录/邀请管理、历史/附件/安全消息块、会话/2FA/个人资料、当前房间搜索/AI，以及 `collaboration/` 行动项/任务/投票。
- `src/features/workspace/MemberPanel.tsx` — 独立有效身份、成员游标分页、旧角色冲突确认、角色/移除/非 Owner 自离；后台复检强制清理失权租户，不推断分页外 Owner 数。
- `src/features/governance/AuditPanel.tsx` — 有效 Owner/Admin 审计组合筛选、50 条游标分页及重新鉴权的当前页 CSV（非全量/严格快照）；2 MiB 响应预算、转义/截断、关闭/失权清理，不存浏览器 PII，不自动导航目标或校验可选 HMAC 签名。
- `src/features/governance/WebhookPanel.tsx`、`createWebhooks.ts` — 当前房间共享 Hook 创建/撤销，Owner/Admin 元数据日志/DLQ/稳定 UUID 单条重排；两个方向独立 50 条窗口、1 MiB 成功响应预算，原操作仅面板内存保留，人工重试。生成凭据首次显示、5 分钟/隐藏/关闭/切房后清除，不存浏览器；出站地址会向成员展示，不能在 URL 放秘密。真实外发复用既有 SSRF/HMAC/持久投递，不承诺 exactly-once。
- `src/features/threads/`、`notifications/` — canonical 线程直接回复分页/关注/通知级别/显式全部已读，接收人绑定收件箱及重新授权的跨工作区定位；复用原 WS 和可靠发送。
- `src/core/cache/scope_preference.ts` — 账户绑定、有界 ID 选择偏好；恢复必须复检当前有效工作区/房间，不保存资料 PII。
- `src/features/messaging/ConversationHeader.tsx`、`MessageComposer.tsx` — 房间研究/Webhook/协作/已读入口与 IME 安全消息输入，不另建 WebSocket。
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

本机真实双用户 UI 验收（含线程/通知跨工作区定位、资料与选择恢复、邀请撤销、Owner 保护/管理员边界/降权/成员移除后的强制缓存清理、审计精确筛选/当前页 CSV/降权读取导出拒绝、入站 Hook 创建/投递/撤销/原键重试和共享成员/管理员边界，以及任务/批次已提交但响应丢失、重载恢复、投票语义；仅创建/清理本次一次性服务，镜像需已缓存）：

```bash
# 仓库根目录执行
cargo build -p aero-server --bin aero-server --bin aero-cli --locked
pnpm --dir web build
python3 scripts/im_browser_smoke.py --isolated
```

需要 Docker、Google Chrome、Python `websockets`。脚本隔离 PG/Redis/NATS、数据目录、
RSA 与 Chrome profile，宿主端口随机分配；不读取现存部署配置或付费 provider。
Webhook DLQ/重排使用仅本次隔离 PG 的元数据 fixture，地址为保留 `.invalid` 域；不是外部接收者/HMAC 网络验收。历史分页另用已鉴权 API fixture，其他旅程走当前 UI。
这验证当前 UI 与本机后端流程，不代替真实 AI/供应商/公网媒体或完整移动可访问性验收。
阶段状态、剩余项与证据见 `docs/sprint/FRONTEND_DELIVERY.md`。
