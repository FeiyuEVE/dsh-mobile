# dsh-mobile 约定与准则 1–12

> 本文是 `dsh-mobile/AGENTS.md` 的下沉正文；改细节改这里，入口只留摘要与链接。

## 1. 客户端 bundle id 必须等于 npm 包名

`__ModuleLoader__.load({id})` 由 `tsdown.config.ts` 从 package.json 派生；`mobile-layout.js` 那份**故意**注册 `@deepseek-ai/dsh-client-ui-layout`（覆盖官方模块）。不一致会让**整棵客户端插件图**崩成 `Failed to load plugins`。

## 2. HTTP 级验证不算数

页面 200 + bundle 200 + `--dump-config` 全挂载仍可能一个都渲染不出。改 Client 半边必须真浏览器跑 `../scratch-release/e2e/`（`conversation.cjs` 桌面、`mobile.cjs`/`mobile-drawer.cjs` 手机、`run-in-netns.sh` 进容器 netns）。

## 3. 两处独立的 dsh 版本门必须同步增补

`package.json` peerDependencies 显式列表 + 运行时 `src/compatibility.ts` 的 `SUPPORTED_DSH_VERSIONS`（现 28 项，末项 `0.3.0-rc.2-local.1`）；后者缺 `-local.N` 会把插件 quarantine，整棵插件树 boot 失败。

## 4. 依赖必须走工作区源码

`pnpm-workspace.yaml` overrides 与 devDependencies 的 `link:../deepseek-harness/...`；`@deepseek-ai/cordis` 必须指 `../deepseek-harness/vendor/cordis`（双份 cordis → 类型增强失效、服务身份割裂）。安装一律用 `pnpm install`：npm 不支持 devDeps 的 `link:` 协议（EUNSUPPORTEDPROTOCOL），`package-lock.json` 也未随 `package.json` 同步；`README`/`CONTRIBUTING`/CI 里写的 `npm ci` 照抄会失败。

## 5. 发版先查号段

`git log` + `npm view @feiyueve/dsh-mobile versions`，避免同分支多会话撞号。`.github/workflows/release.yml` 是上游链路（`registry.npmjs.org` + 无 scope 包名 `dsh-mobile`），与本 fork 的私源 `@feiyueve/dsh-mobile` 不匹配。

## 6. 替换官方 `ui-layout` 模块要承接其全部职责

（`provideRoot({hooks:{panelInfo}})`、槽 children、`reflect.provide('layout')`）；每次同步 dsh 都 diff 官方 `packages/client/ui-layout/src/client/index.ts`，漏掉会让抽屉会话列表为空。

## 7. WebView 兼容垫片归 App 独占

服务端不再注入这些垫片，`tests/mobile-layout.test.ts` 的反向断言是哨兵，**禁止加回**。

## 8. 管理面与网关访问

`/api/mobile-access/*` 全部经 `assertLocalAdminTrust`（仅 loopback + 同源 + Host 回环）；经 docker 端口映射从宿主访问时源 IP 是网桥网关 → 403，容器里须 `run-in-netns.sh`。网关 18443/18452 对非移动/**未登录**（或凭据不认）请求返回 401/403。

## 9. `check:mobile-release` 覆盖

funnel `go.mod`（go 1.26.6 / tailscale v1.102.3）+ `bin/*.exe` MZ 头且 <40MiB、npm `files` 清单（含 `THIRD_PARTY_NOTICES.md`）、以及「插件 UI 不得落独立 locale」哨兵（`dsh-mobile-control-locale` 不得回流）——动这些会红。原先的品牌图标 PNG / Android manifest / Kotlin / 各语言 string 断言已随壳 App 退役删除（2026-10-11）。

## 10. 凭据不入库

不提交签名密钥/凭据/令牌（`CONTRIBUTING.md`）。每个拒绝路径要有负向测试。

## 11. 文档口径陷阱

本仓库 `README.md` 顶部与兼容性表停在 **0.3.2**（上游口径，勿当现状）；`CHANGELOG.md` 本地事实从 0.3.26 起，且有 0.3.23/0.3.24 顺序颠倒、0.3.14 重复、中段陈旧 `## Unreleased`。

## 12. APK 分发链路

工作区 `~/dsh-apk-dl/` 当前 manifest 指向 **dsh-mobile-flutter-next** APK；父仓库 `dsh-apk-dl/` 只是服务源码。
