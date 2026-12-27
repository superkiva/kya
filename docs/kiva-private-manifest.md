# KivaYulor 私有化基线（Phase 0）

## 产品红线

- **必须保留开放成员注册、成员邀请、成员管理与资源权限授权**，支持未来向他人开放使用。
- 普通成员在直连和共享/集群会话均可使用非管理专属功能。纯治理、基础设施、额度/计费及主机登录控制可限管理员。
- LMC 通用能力须覆盖 Claude Code 与 Codex，并按 Agent 能力提供入口。
- 下表标记为「必保」的私有功能须在瘦身后保留。

## 私有定制

| 定制 | 范围与代码入口 | 要求 |
| --- | --- | --- |
| 个人工作台 SSO 外链 | 侧栏入口、登录预热与续接、登出联动。见 `auth/personalDesk.ts`、`auth/AuthContext.tsx`、`SidebarView.tsx`。 | 必保 |
| KivaYulor 品牌 | 应用标题、Web 页面及 PWA 名称。见 `brand.ts`、`app.config.js`、`public/index.html`、`public/yulor.webmanifest`、`app/+html.tsx`。 | 必保 |
| Codex 默认模型 | 会话默认模型、账户模型校验、App Server 请求与会话配置。见 `sessionConfiguration.ts`、`runCodex.ts`、`accountModelGuard.ts`、`codexAppServerClient.ts`。 | 必保 |
| 额度显示与引擎切换 | 账户额度卡、机器额度快照、并发计数与额度耗尽时的引擎切换。见 `AccountQuotaCards.tsx`、`useAccountQuota.ts`、`quotaSwitchState.ts`、`machineConcurrencyCounts.ts`、`accountQuota.ts`。 | 必保 |
| 定时任务增强 | 定时任务面板、服务端 KV、Windows 外部任务来源展示、Cron/时区、Agent 执行与状态回写、失败重试和额度快照发布。见 `ScheduledRoutinesDialog.tsx`、`scheduledRoutines*.ts`、`routineRunner.ts`、`modules/yulor/routines.ts`。 | 必保 |
| Socket.IO 轮询回退 | `1c6f17d1`，`packages/lmc-app/sources/sync/apiSocket.ts` 使用 `transports: ['websocket', 'polling']` 与 `tryAllTransports: true`。 | 必保 |
| 私有界面开关 | `703d6211`，由 `privateUiFeatures.ts` 控制社区、积分商城和装饰入口的隐藏。 | 现有定制 |
| 本机运行适配 | Windows Agent 启动路径、原生传输与清理、会话启动保护。见 `10e10f2c`、`fd144b1b`、`100cf55b`。 | 现有定制 |

私有合并基线为 `3e08aed8`，主要定制快照为 `de8b2264`。
