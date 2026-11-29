# 内容热更的两条前缀（0.3.45）

> 本文是 `dsh-mobile/AGENTS.md` 的下沉正文；改细节改这里，入口只留摘要与链接。

## 14. 内容热更的两条前缀（0.3.45）——「不重装 APK 也能改手机界面」的家侧落点

App 侧（`dsh-mobile-flutter`）已经把设备端两半做完（Dart 侧 `RemoteAssets` 取页面资源、引擎侧 libupdater 经 App 的**回环中继**取 Dart 补丁），缺的就是家侧这两个前缀。六条硬约束：

- **不新增服务、不新增端口**：读的是发布脚本写下的普通目录（`hotUpdateDir` / `codePushDir`，默认 `<accountDir>/{hotupdate,codepush}`，于是三服共用同一份热更内容），四条分发挂在**已有网关**上，与 `/app/*` 分发包同口径**先校账号 token 再读盘**。

- **补丁协议是冻的**：设备端 updater 编在 `libflutter.so` 里（`shorebirdtech/updater` 的 `network.rs`），只认「`POST check` → `PatchCheckResponse`、`POST events`、`GET download/<file>`」。家侧的权威同形实现是 App 仓库的 `scripts/codepush/publish_patch.py` + `patch_server.py`，**改 `src/hot-update.ts` 必须与它逐条对齐**；`codePushCheckResponse` 的 `rolled_back_patch_numbers` **在没有新补丁时也必须下发**（只回 `patch_available:false` 会让设备继续从被回滚的补丁启动）。

- **404 而不是 5xx**：内容目录是**可选**的（没发布过就没有），App 侧的设计是「任何失败都回落内置」；把「还没发布」变成 5xx 只会在 App 日志里多一堆吓人的错误。名字一律先过白名单再 resolve 出目录包含校验（白名单正则与 App 侧 `remote_assets.dart` 的 `_safeNameRe` **逐字同源**，不一致会出现「发布出去的包自己带着被客户端静默跳过的条目」）。

- **验收口径（免凭据即可）**：网关对**路径不存在**的 `/mobile-access/x` 回 **404 `{"error":"not_found"}`**、对**路径存在但要鉴权**的回 **401 `authentication_failed`** —— 所以「匿名打新前缀得到 401 而不是 404」本身就是「路由真的存在且被入口放行」的判据，**不需要为验证造一枚生产凭据**。配合 `GET /mobile-access/metadata` 的 `pluginVersion` 就是三入口探针（脚本在 App 仓库 `scripts/codepush/probe_entries.sh`；落在 `~/.dsh/mobile-access/hotupdate` 的是 `publish_assets.py` 发布的 `manifest.json` + 文件树）。⚠️ 0.3.45 上线时，仍加载旧插件的进程会照旧 404；现行配置走父仓库准则 10 的 GUI 热配置入口，正式服重启按父仓库准则 10（这正是「新路由没生效」与「入口拦了」的区分点）。

- **发布内容**（2026-10-13 首版）：`~/.dsh/mobile-access/hotupdate/` 是 **revision 1 的「与内置一致」基线**（15 个文件、2,169,266 B，`viewer.html` 与 APK 内置副本 sha256 同为 `482027c8…`）——热更链路通着但界面不变；`~/.dsh/mobile-access/codepush/index.json` 是空清单 `{"releases":{}}`（**没有发布任何补丁**，所以设备端只会得到 `patch_available:false`，不会去改主色/标题）。要看「热更真的改界面」的实证，见 App 仓库 `.tmp/codepush/` 的演示内容（**不要把那套演示资源发到这个目录**）。

- **⚠️ 这条链路对旧 App 完全无用（2026-10-13 实测）**：手机真机在跑 **build 142**（ES `logstash-mobile` 里 `build=2142` = `1000*2+142`、`app_version=0.5.1`），而热更客户端是 **build 144** 才进的——查 `logstash-mobile` 全量：`远程资源`/`remote-assets`/`codepush`/`热更` 四个词**一条都没有**，只有 `[update-ui]`/`[flutter-error]`/`[mperf-native]` 那些老 tag。**所以服务端就绪 ≠ 能用**：真机装上带热更客户端的 build 后，才该去看 App 日志里 `assets: 远程资源生效 revision=1 files=15` 这类行（模拟器 E2E 里就是这么判的）。在那之前，往生产目录发什么都不影响手机。
