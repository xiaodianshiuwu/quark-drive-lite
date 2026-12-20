# 开发说明（Tauri 2 + Rust Open Core 主线）

本项目主线为 Tauri 2 + Rust 原生桌面架构，采用 Open Core 混合授权模式（公开仓库项目自有代码采用 `AGPL-3.0-only`，详见 [`../LICENSING.md`](../LICENSING.md)）。

## 常用命令（公开源码构建，零私有依赖）

```sh
npm ci --ignore-scripts
npm start
npm run check
npm run test:rust
npm test
npm run verify:native
npm run verify:all
npm run build
```

> `npm start` 通过 `scripts/tauri.js dev --no-dev-server` 直接从内置本地静态资源加载前端，匹配 `src-tauri/src/main.rs` 的严格本机 origin 校验（PR #6 `@HuskeyDev`）。

需要 Node.js 24、Rust stable 和平台原生 Tauri 构建依赖。`package-lock.json` 与 `Cargo.lock` 均需保留。npm 脚本按副本路径隔离构建缓存，`CARGO_TARGET_DIR` 可覆盖。

macOS 默认构建 `.app`，Linux 默认构建 `.deb`、`.rpm` 与 `.AppImage`，Windows 生成 NSIS 安装包。macOS Intel 正式包在 x64 runner 上原生构建。源码运行与打包产物都使用系统 WebView，不包含 Node.js/Electron。

## 公开模块与专有边界

- `crates/quark-core`（AGPL-3.0-only）：独立账号会话、API、文件操作、云工具、设置、加密存储与离线 `hub.rs` 诊断空桩。
- `crates/quark-transfer`（公开框架 AGPL-3.0-only；核心引擎闭源）：
  - 公开源码包含持久化任务队列与状态管理（`manager.rs`）、跨平台路径与 Range 清洗（`protocol.rs`）及公开引擎适配器（`engine_public.rs`）；
  - 官方完整构建通过 `--features proprietary-engine` 与 `QDL_REQUIRE_PROPRIETARY_ENGINE=1` 静态链接受控私有仓库中的 `src/engine_private/` 核心高速传输引擎；公开构建无需任何私有源码即可完成完整编译与测试。
- `crates/quark-agent`（AGPL-3.0-only）：Agent 工具层（20 个工具，含 `delete_entries`）、本机 MCP 网关、内置对话与脱敏审计日志。
- `src-tauri`（AGPL-3.0-only）：原生窗口、登录、系统对话框、受限 IPC 命令与生命周期。
- `src/renderer`（AGPL-3.0-only）：桌面前端界面、Tauri bridge、虚拟列表与悬浮窗。

`core` / `transfer` 不依赖 Tauri。登录窗口的远端页面没有本地系统命令权限；仅打包主界面允许调用完整桥接，悬浮窗仅限最小只读/控制白名单。Cookie 只保存在本机加密资料目录，禁止提交资料目录、签名链接、凭据或任何私有源码覆盖文件。

登录绑定在换号或重新扫码时改变、普通 Cookie 轮换时保留；中断任务重启后为暂停，不自动访问云端。退出先保存暂停状态，最长等待 8 秒；提交中断的不确定阶段保留待核对记录，不自动重复创建上传。

## 验证边界

- `npm test` 使用受控 Chrome fixture；`verify:native` 使用系统 WebView 并走 Rust IPC。在没有桌面会话的 Linux 环境，可运行 `dbus-run-session -- xvfb-run -a npm run verify:native`。
- 公开仓库 CI（`p0-compatibility.yml`）验证纯公开 AGPL 构建；官方发版流水线（`release.yml`）强制集成私有引擎仓库与官方私有 Hub 覆盖层并执行 `QDL_REQUIRE_PROPRIETARY_ENGINE=1` 编译与全量单测，缺失任一私有组件时硬失败中断。
- 用户资料采用本机随机密钥加密，不调用系统钥匙串或要求系统密码；同目录密钥不能防御拥有相同文件权限的进程。备份需同时保管密文与密钥。

## 官方构建与提交核对

- 维护者在提交前运行 `npm run check:git-identity`。命令使用当前 GitHub CLI 的认证账号核对实际 Git Author 和 Committer。提交后可运行 `npm run check:git-identity -- --ref HEAD` 核对已写入对象。已发布的旧对象按原哈希保留。
- 发布工作流要求标签指向使用仓库所有者 GitHub noreply 地址创建的提交。第三方 Actions 固定到完整 SHA。更新固定版本时应单独审查与运行跨平台兼容检查。
- 受保护的 `official-build` 环境提供现有私有引擎和 Hub 覆盖层凭据。 `QDL_PRIVATE_ENGINE_REF` 使用完整提交 SHA， `QDL_PRIVATE_OVERLAY_SHA256` 使用解压后覆盖文件的 SHA-256。构建检查实际 checkout 和覆盖文件后才复制。
- `official-release` 环境承载 Hub 部署凭据。仓库管理者应配置这两个环境的版本标签规则，并将对应 Secrets 从仓库范围迁入环境范围，再恢复在线发布。GitHub 环境的审批与规则由仓库所有者设置。


## 本地性能验收

- 下载并发对照使用回环服务，分别模拟全连接共享总速率与每条连接独立速率。比较时固定源文件、分片、连接上限和校验口径。官方测试用例还实际通过引擎跑两个模型并校验所有下载字节。
- 本地原生冒烟报告记录 WebView 导航到界面就绪的耗时 `uiReadyMs`。使用新的资料目录重复运行可比较冷启动，同一批结果使用中位数。这个数值以 WebView 导航为起点。
- Release 构建在 LTO 和符号剥离外重映射私有引擎的编译诊断路径。构建检查剥离后的二进制源码路径、符号和平台格式。原路径仍可在调试构建查阅。

## Beta 与正式版

- 例如 `v1.3.8-beta.1` 为 Beta，同一版本的后续候选依次用 `-beta.2` 等。Beta 可按天提供，GitHub 标记为预发行，Hub 仅向主动选择 Beta 的客户端提供。无法满足直链更新的安装形式可打开对应 GitHub 发布页。
- Beta 标签触发构建、各平台安装包验收和统一 SHA-256 审计。确认该轮通过且 Hub 已支持双通道后，按标签手动运行发布工作流并明确勾选 publish。当轮仍会复跑验收，发布作业只接受同一次运行审核过的安装包。正式版通常每 3–7 天发布。手动发布工作流时传入正式标签及同主版本号的已验收 Beta 标签，例如 `v1.3.8` 与 `v1.3.8-beta.1`。工作流核对公开源码、依赖锁和四个构建环境的私有输入摘要，允许版本字段与 CHANGELOG 在提升时更新。每次发布生成 `BUILD_INPUTS.sha256`，可用于比较候选使用的私有引擎和 Hub 覆盖层。
- 在 Beta 启用 Hub 直链前，需要先更新 Hub 到支持独立发布通道的版本。保持原有正式版为活动版本并检查两种签名清单，确认旧客户端默认收到正式版。两个通道分别更新，切换后不会自动降级。所有计划均按验收进度执行。
