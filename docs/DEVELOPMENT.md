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

需要 Node.js 24、Rust stable 和平台原生 Tauri 构建依赖。`package-lock.json` 与 `Cargo.lock` 均需保留。npm 脚本按副本路径隔离构建缓存，`CARGO_TARGET_DIR` 可覆盖。

macOS 默认构建 `.app`，Linux 默认构建 `.deb` 与 `.AppImage`，Windows 生成 NSIS 安装包。macOS Intel 正式包在 x64 runner 上原生构建。源码运行与打包产物都使用系统 WebView，不包含 Node.js/Electron。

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
