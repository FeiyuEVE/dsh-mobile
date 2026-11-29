# 日志面：凭据模型与三条上报路由

> 本文是 `dsh-mobile/AGENTS.md` 的下沉正文；改细节改这里，入口只留摘要与链接。

## 13. 日志面已收紧（0.3.41，2026-10-11）——改这块前先读这条

原先写在源码里的两枚静态令牌（`LOG_QUERY_TOKEN` / `LOG_INGEST_TOKENS` 的「部署令牌」）**都不在了**，谁拿到 APK / 仓库就能读日志、写 ES 的存量洞已堵上。现在的凭据模型：

- **查询（读）** `GET /api/mobile-logs`：**账号会话**（Bearer / `dsh_ma_session` cookie），未登录/被踢/过期 → **401**。网关反代到 3080 时注入**进程内随机键**请求头 `x-log-query`（`LOG_QUERY_KEY = randomBytes(32)`，`gateway.ts` 导出），3080 侧插件路由比对同一值——两半同进程，所以键不落盘、不进客户端、**无需轮换**；客户端自带的同名头已在 `sanitizeRequestHeaders` 里移出放行列表，唯一写入点是 `proxyHttp(request, response, authorization, extraUpstreamHeaders)`（写在 sanitize 之后）。代理会话的 `expiresAt` 必须夹到 1 小时：30 天 token 的真实值超出 `setTimeout` 的 32 位毫秒上限，会被 Node 截断成 1ms 直接断连。

- **分页与检索（0.3.49）**：`GET /api/mobile-logs` 支持 `offset`（ES `from`，`offset + limit ≤ 10000`，越界 400）、`q`（`message` 的 `match_phrase`，≤200 字符），与 `since` / `level` 按 AND 组合；响应 `total` 改为 ES **真实命中总数**（`hits.total.value`），本页条数改名 `count`；非法参数（负 offset / 非数字或 >200 的 limit / 非法 since / 超长 q）一律 **400 + 可读 `message`**，**不静默回空页**。参数表、`offset` 与 `match_phrase` 的取舍、兼容口径见 `docs/logs-query-api.md`。

- **页面守护上报（写）** `POST /log-ingest`：**只认页面令牌** `dshm-page-ingest-…`（部署经 profile 的 `ingestPageToken` 注入为 `__DSH_INGEST_TOKEN__`，只有登录后的页面拿得到）。常量是 `gateway.ts` 的 `LOG_INGEST_PAGE_TOKEN`。

- **App 原生上报（写）** `POST /mobile-access/log-report`（0.3.41 新增）：凭账号会话、`text/plain`、≤1 MiB（413）、未登录 401，转发到本机 logstash `127.0.0.1:30080`。`dsh-mobile-flutter` 的 `AppLog` 打的就是这条（未登录停发但保留 ≤60 条队列）。

- **轮换只需一处**：页面令牌 = profile `ingestPageToken` + frps nginx `dsh-mobile.conf` **三处**白名单（`= /log-ingest`、`/log-ingest/`、`= /rescue-intake/report`）+ supervisor `/usr/local/sbin/dsh-web-supervisor` 的 `PAGE_LOG_TOKEN`。

- **不要退回静态令牌**：每条拒绝路径都有负向测试（`tests/gateway.test.ts` 的「App 上报只认账号会话」「`/log-ingest` 只认页面令牌」「查询路由要会话 + 只有进程内键能进 3080」）。**旧 App（≤ build 117）** 内置的是已退役的部署令牌 ⇒ 它的 ES 上报与 App 内日志页会失败（本地日志文件不受影响），修法随 build 118 出。
