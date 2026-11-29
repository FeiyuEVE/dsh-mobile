# dsh-mobile 仓库事实：定位、状态、目录、命令

> 本文是 `dsh-mobile/AGENTS.md` 的下沉正文；改细节改这里，入口只留摘要与链接。

## 项目定位

DSH 社区插件 `@feiyueve/dsh-mobile`（fork 自上游 `saya-ch/dsh-mobile`，`package.json` 的 repository 字段仍指上游）：把电脑里的 DSH Web UI 以移动形态服务给手机浏览器与 Android App，不改 dsh 源码。

- **Host 半边**：认证 LAN 网关——**单账号账密登录 + 一个月 token**（`src/account.ts` 是唯一凭据来源；同一枚 token 两种形态：原生 API 走 `Authorization: Bearer`，WebView 走同名 cookie `dsh_ma_session`，变更请求再带 `dsh_ma_csrf`/`x-dsh-mobile-csrf`）、回环代理到 3080、移动 index 重写（viewport/去上游 preload/boot 批次）、CSP/缓存/Service Worker。**配对模式已整体删除**：`AccessController`（配对窗/设备表/短会话/续期）、`src/storage.ts`、`PAIR_PAGE`/`PAIR_SCRIPT`、`auth/pair`·`auth/renew`·`mobile-access/pair(.js)`、管理面 `pairing/open`·`devices*` 全没了，`src/access.ts` 只剩被账号链路复用的 `AccessError`/`SessionAuthorization`/`BoundedRateLimiter`（`src/access.ts:14/21/33`）；`/mobile-access/login` 现在是**账密表单页**。**401/WS 失败不再续期重放**——SPA bootstrap 改成「401 → 导到账密登录页（带 `return` 回跳）」（`src/gateway.ts:150-160` 的实现说明）。
- **Client 半边**：专用移动布局（**替换**官方 `@deepseek-ai/dsh-client-ui-layout` 模块）+ native surface + 设计系统。
- 生态：dsh 核心 `../deepseek-harness/`；Flutter 重写版 App `../dsh-mobile-flutter-next/`（独立仓库，工作区 APK 链路当前分发的是它）。`docs/backstop-design.md` 的「后盾」是 **App 原生层**（监控/自救）设计、P1 未开工，与 `native/funnel-host` 无关。

## 仓库与状态

| 项 | 事实 |
|---|---|
| git | 唯一 remote `origin=git@github.com:FeiyuEVE/dsh-mobile.git`（无 upstream；`origin/HEAD→origin/main`）；本地检出 `feat/msg-hub-proxy`（`a81ba63`，与本地 `origin/main` 指针相同）；无 tag |
| 包 | `@feiyueve/dsh-mobile@0.3.53`，Apache-2.0，`private:false`，Node `^22.19.0 \|\| >=24.0.0` |
| Android | **已退役（2026-10-11）**：原 Kotlin WebView 壳 App（`apps/mobile/`，`io.github.sayach.dshmobile`）已随账密登录改造整体删除——它的 `NativeAuthClient.pair/renew` 打的是已下线的配对端点（实测 404），且工作区不再分发它。Android 客户端见 `../dsh-mobile-flutter-next/`（Flutter 版，独立仓库） |

### 发布与安装口径

- 私源：`~/.npmrc` 里 `@feiyueve` → `http://npm.192.168.0.240.nip.io/`；本 fork 只发私源。当前 `dist-tags.latest = 0.3.53`、`next = 0.3.48`。
- 历史版本 `0.3.45` **已发私源**（2026-10-13 `npm publish` → `dist-tags.latest = 0.3.45`、`next = 0.3.38`；tarball `/-/dsh-mobile-0.3.45.tgz`，sha256 `18afa97faad44a1ca170182baacae77bfea75a1f9f8d4c66dbd84e42819ce335`，12.8 MB）。
- **0.3.45 = 内容热更两条只读前缀**（`src/hot-update.ts` 新增；细节见准则 14 与 `docs/hot-update.md`）：`GET /mobile-access/app-assets/<逻辑名>` 供 App 的 Dart 侧 `RemoteAssets` 取页面资源树，`POST /mobile-access/codepush/{check,events}` + `GET /mobile-access/codepush/download/<file>` 供设备里的 libupdater（经 App 回环中继）取 Dart 补丁；**不新增服务、不新增端口**，读 `hotUpdateDir`/`codePushDir`（默认 `<accountDir>/{hotupdate,codepush}`），与 18443/18452 同一条账号 token 鉴权面。
- 0.3.45 的判据：`npm run verify` 退出 0、**282 例**（`tests/gateway.test.ts` 新增 11 例）；容器测试台（dsh `0.2.1-alpha.1-local.1` + 本插件）**20/20 探针全过**、安装物与私源 tarball `diff -r` 逐文件一致。
- **0.3.44 = 共享账号表下的写回竞态修复 + 撤销接口 fail-closed**（关闭路径锁内强制重读盘、指纹计入 ino、陈旧锁删不掉时按 deadline 收口；`/auth/tokens/revoke` 只认 `id`/`all`/`self`，拼错的键不再静默撤销调用方自己——时间戳级取证与修法见 `CHANGELOG.md`）——**这条修的是三服共用 `tokens.json` 时「撤销被别服关闭时的整表写回抹掉 / 调用方把自己踢下线」**。
- **0.3.43 = 账号表可跨 uid 共用**（`accountFileMode` + 读方 chmod 容忍 EPERM，见 `CHANGELOG.md`）：自助服跑 root、正式服/测试服跑 feiyueve，读同一份 `~/.dsh/mobile-access/{account,tokens}.json`。
- **安装口径（2026-10-11 用户拍板后改）**：**先发私源 → 再从私源装**，装在 profile 里用 **`pnpm install`**（profile 是 pnpm 布局、`link:` 是 pnpm 语法，`npm install` 必然 EUNSUPPORTEDPROTOCOL），装完与私源产物 `diff -r` 对账。
- **旧的 `npm pack` + `tar -xzf` 手工解包口径已废**——它绕过包管理器，会让 `pnpm-lock.yaml` 与实际安装漂移（修前两台 profile 的 lockfile 还停在 `0.3.38`，实际装的已是 `0.3.42`；修后两份 lockfile 都记 `@feiyueve/dsh-mobile@0.3.42`）。
- 备份：旧版备份 `/home/feiyueve/tmp/dsh-mobile-installed-backup/`，整棵 profile 备份 `/home/feiyueve/tmp/dsh-profile-backup-*/`。

### 装载（web 18443 / staging 18452）

- 端口：web 网关 18443（upstream 3080）、staging 18452（upstream 3081），端口在各自 profile 的 `cordis.patch.yml`（仓库内该文件默认 `127.0.0.1:3443`）。
- 安装值 vs 加载值：profile 依赖按各自节奏升级——安装值以 `~/.dsh/profiles/*/package.json` 为准，进程加载值读 `GET /mobile-access/metadata`（本机实测 web `0.3.53`、staging `0.3.48`）。
- **0.3.45 快照（2026-10-13）：web / staging 已 pin 并装 `0.3.45`**——两服**都已重启生效**，**各三个真实入口、各 9 项免凭据探针全过**（web 用 `192.168.0.240:18443` / 公网 v4 `139.199.186.70:18443` / IPv6 直连 `[2409:8a4c:d18:a4f0:6e0b:84ff:fe81:d392]:18443`，staging 用同三入口的 `18452`；两服 `metadata.pluginVersion` 均 0.3.45；判据见准则 14）。
- **web 重启前**探针实测是 `0.3.44` + 两条新前缀 404（2026-10-13 09:33:35 重启，MainPID `227647 → 2032246`、`NRestarts=0`，日志里只有既有的 bonjour `Service name is already in use` 噪音、无插件报错/quarantine）。
- ⚠️ 想「脱离本回合去重启 `dsh-web`、自己再接着打探针」是**行不通**的：`setsid` 换不了 cgroup，重启会把那个脚本一起杀掉（2026-10-13 实测踩到；成因与两条逃生路径见 `../RESOURCES.md` 的「生效方式」条）。
- rescue 当时记录为 `0.3.44`（root 红线，升级需人工）。
- 三服共用一份账号表：`accountDir` 指 `~/.dsh/mobile-access`（**rescue 用绝对路径**——`dshHomePath` 在 rescue 下是 `/root/.dsh`）、`accountFileMode: 0o640`、目录 setgid 到共享组 `dsh-shared`，网关/CA 私钥仍 0600。
- **0.3.42 = 三服统一鉴权**：账号与令牌表可跨 profile 共享（配置项 `accountDir`，staging 的 `cordis.patch.yml` 配成 `!!js dshHomePath('mobile-access')` 与 web 同一份），并带跨进程读改写锁 + 「改密 = 标记全部撤销」——**任服登录，两服都认**（实测：web 登录的 token 打 staging 200/22 条，staging 登录的 token 打 web 200/995 条）。
- **别拿 `~/.dsh/mobile-access/tokens.json` 当只读缓存**：老版本插件（<0.3.42）会用自己那份陈旧内存表整表覆盖，把别服刚签发的 token 抹掉。

## 目录结构

| 路径 | 职责 |
|---|---|
| `src/plugin.ts` | Cordis 入口（`name=dsh-mobile`，`inject=[webServer,commands,connection]`）、`/api/mobile-access/*` 管理面、`/mobile` 命令 |
| `src/gateway.ts` | 网关核心：`/mobile-access/*` 路由（**账密登录页 `/login` + `/login.js`**、`auth/login`·`auth/session`·`auth/tokens`·`auth/tokens/revoke`·`auth/logout`、公开的 `metadata`（回 `accountConfigured`）与 `discovery`（回 `instanceId`）、**需账号 token 的 App 分发 `/app/{manifest.json,*.apk}`**、设备/token 列表）、index 重写（viewport/preload/boot 批次）、CSP、SSE/WS 代理 |
| `src/hot-update.ts` | **内容热更的两条只读前缀**（0.3.45；见准则 14）：`APP_ASSETS_PREFIX` = `/mobile-access/app-assets`（页面资源树，`manifest.json` + 逻辑名镜像，读 `hotUpdateDir`）、`CODE_PUSH_PREFIX` = `/mobile-access/codepush`（`check`/`events` 两个 POST + `/download/<file>` 静态字节，读 `codePushDir/index.json`）。名字白名单与 App 侧 `remote_assets.dart` 的 `_safeNameRe` 同源；目录不存在/名字非法/文件缺失一律 **404（不是 5xx）** |
| `src/task-platform.ts` | **工单平台只读代注入**（0.3.51；见准则 16）：`GET|HEAD /api/task-platform/*` → `<taskPlatformOrigin>/api/*`，只读方法注入 `x-service-token`；路径前缀剥掉、其余原样、query 透传；客户端身份头一律剔除 |
| `src/client.ts`·`mobile-layout.ts`·`native-mobile.ts` | Client 半边：移动布局、消息、native surface CSS/同步 |
| `src/config.ts`·`account.ts`·`access.ts`·`control.ts`·`network.ts`·`http-security.ts` | 配置校验与资源上限、**账号与 token 表（`account.ts`，唯一凭据来源；快照上限 `tokenSnapshotLimit(maxTokens) = maxTokens + 64`）**、会话授权原语（`access.ts` 只剩 `AccessError`/`SessionAuthorization`/`BoundedRateLimiter`；**`storage.ts` 已删**）、CIDR、CSRF 与 loopback 信任策略 |
| `src/funnel.ts`·`cpolar*.ts`·`remote.ts`·`diagnostics.ts`·`extensions.ts` | 远程通道、诊断、扩展注册表 |
| `src/cli.ts` | `dsh-mobile` bin：`setup [--address\|--port 3443\|--dsh-port 3080\|--no-firewall]`、`purge --yes`、`extension create <id>` |
| `tests/` | vitest（`vitest.config.ts` include 仅 `tests/**/*.test.ts`）；`tests/*.test.js`·`.d.ts`·`.map` 是陈旧 tsc 副产物（多数已跟踪），勿改 |
| `apps/mobile/` | **已删除（2026-10-11）**：原 Kotlin WebView 壳 App（Gradle 工程）；Android 客户端先迁到 `../dsh-mobile-flutter/`，现由 `../dsh-mobile-flutter-next/` 发布 |
| `native/funnel-host` | Go/tsnet 的 Tailscale Funnel 托管宿主（Windows x64；产物在根 `bin/`，`.exe`≈22MB） |
| `scripts/*.mjs` | `check-release-version`、`check-mobile-release`、`check-dsh-compatibility`、`build-funnel-host`、`clean` |
| `cordis.patch.yml` | bundle patch：插入移动网关 host 行 + 目录选择器 host/client 行 |

## 常用命令

```sh
pnpm install              # 唯一可用的安装路径：devDeps 用 pnpm 的 link: + pnpm-workspace.yaml overrides
npm run verify            # check:version + check:mobile-release + typecheck + test + build + npm pack --dry-run
npm run typecheck         # = tsc --noEmit（lint 同命令）
npm run test              # vitest run --pool=threads --maxWorkers=1（串行；仅 tests/**/*.test.ts）
npm run build             # tsdown → lib/{index.mjs,cli.js,client.js,mobile-layout.js}
node scripts/check-dsh-compatibility.mjs ../deepseek-harness   # 亦认 DSH_SOURCE_ROOT；--contract-only 跳过「已声明」门
npm run build:funnel-host # 需 Go 1.26.6，产出 bin/dsh-mobile-funnel-win32-x64.exe
```
