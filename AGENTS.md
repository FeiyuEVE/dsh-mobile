# AGENTS.md — dsh-mobile

DSH 社区插件 `@feiyueve/dsh-mobile`（fork 自上游 `saya-ch/dsh-mobile`，`package.json` 的 repository 字段仍指上游）：把 DSH Web UI 以移动形态服务给手机浏览器与 Android App，不改 dsh 源码。Host 半边是认证 LAN 网关（单账号账密登录 + 30 天 token，回环代理 3080），Client 半边是专用移动布局（替换官方 `ui-layout` 模块）。本文件只留入口与必守判据，正文全在同目录 `docs/`。

## 文档地图

| 主题 | 家 |
|---|---|
| 定位、仓库状态、发布与安装口径、装载、目录结构、常用命令 | [docs/repo-state.md](docs/repo-state.md) |
| 约定与准则 1–12 | [docs/conventions.md](docs/conventions.md) |
| 日志面凭据模型与三条上报路由（准则 13） | [docs/logging-surface.md](docs/logging-surface.md) |
| 内容热更两条前缀（准则 14） | [docs/hot-update.md](docs/hot-update.md) |
| 会话列表切片（准则 15） | [docs/session-list-paging.md](docs/session-list-paging.md) |
| 工单平台只读代注入（准则 16） | [docs/task-platform-proxy.md](docs/task-platform-proxy.md) |
| 日志查询参数 | [docs/logs-query-api.md](docs/logs-query-api.md) |

## 必守判据

以下是看漏会出事的几条，细则与判据原文都在上表指向的文档里。

- 客户端 bundle id 必须等于 npm 包名；`mobile-layout.js` 那份故意注册官方 `@deepseek-ai/dsh-client-ui-layout` 覆盖它。不一致会让整棵客户端插件图崩成 `Failed to load plugins`。
- HTTP 级验证不算数：页面 200 + bundle 200 + `--dump-config` 全挂载仍可能一个都渲染不出；改 Client 半边必须真浏览器跑 `../scratch-release/e2e/`。
- 两处 dsh 版本门必须同步增补：`package.json` peerDependencies + `src/compatibility.ts` 的 `SUPPORTED_DSH_VERSIONS`；后者缺 `-local.N` 会把插件 quarantine。
- 装依赖与装插件一律 `pnpm install`（`npm install` / `npm ci` 必失败）；改完先跑 `npm run verify`。
- 服务端禁止加回 WebView 兼容垫片：它归 App 独占，`tests/mobile-layout.test.ts` 的反向断言是哨兵。
- `/api/mobile-access/*` 经 `assertLocalAdminTrust`（仅 loopback + 同源 + Host 回环）；容器内经端口映射访问源 IP 是网桥网关 → 403，须 `run-in-netns.sh`。
- 发版先查号段：`git log` + `npm view @feiyueve/dsh-mobile versions`，避免同分支多会话撞号。
- 凭据不入库；每个拒绝路径要有负向测试。
- 本仓库 `README.md` 顶部与兼容性表停在 0.3.2（上游口径，勿当现状）；`CHANGELOG.md` 本地事实从 0.3.26 起且中段有陈旧 `## Unreleased`。
- APK 分发链路：工作区 `~/dsh-apk-dl/` 的 manifest 指向 `dsh-mobile-flutter-next`；父仓库 `dsh-apk-dl/` 只是服务源码。

## 相关文档

- 本目录：`README.md`/`README.en.md`、`CHANGELOG.md`、`SECURITY.md`、`CONTRIBUTING.md`、`design-system/dsh-mobile/MASTER.md`、`docs/backstop-design.md`。
- 父仓库：`../PLUGINS.md`（登记 + 兼容矩阵）、`../CHANGES.md`（dsh 核心改造登记）、`../RESOURCES.md`（18443/18452、frp 隧道、`~/dsh-apk-dl/`）、`../PLUGIN-DEV.md`、`../AGENTS.md`。
