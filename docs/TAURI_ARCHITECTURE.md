# Tauri 2 + Rust Open Core 架构说明

Quark Drive Lite 采用 **Open Core（混合授权）** 模块化架构，在保持现有 4-crate Rust Workspace 与无侧车（zero-sidecar）原生桌面结构不变的前提下，精确隔离公开主体（`AGPL-3.0-only`）与专有核心引擎 / 官方连服组件：

- `src/renderer`（**AGPL-3.0-only**）：打包内置桌面前端、虚拟列表、文件工作台、云工具、悬浮窗与 `window.qk` 适配层。渲染层不包含任何账号凭据或直连网络代码。
- `src-tauri`（**AGPL-3.0-only**）：原生窗口管理、最小权限 IPC 白名单（`qk_call` 仅对受信任主窗口开放，悬浮窗仅限只读/置顶子集，远端登录窗口零本地权限）、登录 Cookie 采集、系统对话框、单实例锁温和退出（无崩溃弹窗）及跨平台更新安装器协调。
- `crates/quark-core`（**AGPL-3.0-only**，官方构建注入私有 `hub.rs` 覆盖层）：与桌面壳解耦的夸克官方 HTTP/API 客户端、Cookie 轮换、QCK2 AES-256-GCM 加密会话/设置存储（含跨平台原子写入重试）、云工具接口及公开通用调优参数载体（`tuning.rs`）。
  - 公开源码构建内置离线 `hub.rs` 空桩（零远端服务器地址与外连）；
  - 官方预编译完整版通过 Release CI 注入私有 `hub.rs`（Ed25519 清单验签 + SHA-256 更新下载 + X25519/AES-256-GCM 加密零 PII 诊断与反馈，默认关闭、拒绝即零外传）。
- `crates/quark-transfer`（**调度壳与接口 AGPL-3.0-only** / **专有核心引擎闭源**）：
  - **公开部分**：`lib.rs`、`manager.rs`（持久化队列、任务生命周期、批量重排与状态事件分发）、`protocol.rs`（跨平台文件名/路径清洗与 Content-Range 校验）、`engine_public.rs`（公开引擎适配空桩，`engineKind = "public-stub"`）及 `build.rs`（强制防护构建脚本）。
  - **专有核心引擎**（独立私有仓库，静态特性 `proprietary-engine` 启用，位于构建期注入路径 `src/engine_private/`，`.gitignore` 强制忽略）：自研高速并发下载/上传引擎、HTTP/1.1 独立下载池、全局连接与缓冲预算、自适应并发爬坡、卡死检测自愈、慢节点切换、OSS 协议扩展、增量 SHA-1 前缀算法与私有动态调优策略。
  - **防静默回退**：官方发布构建强制开启 `QDL_REQUIRE_PROPRIETARY_ENGINE=1` + `--features proprietary-engine`，若缺失私有引擎源码，`build.rs` 在编译阶段立即报错中断，绝不静默回退至公开空桩。
- `crates/quark-agent`（**AGPL-3.0-only**）：目录白名单策略、20 个网盘与传输工具（通过 `TransferManager::call` 公开契约调用，与专有引擎实现完全解耦）、内容绑定计划、加密配置、审计日志、内置对话及本地鉴权 MCP 网关（Unix socket / Windows named pipe，默认关闭）。

## 运行时安全与生命周期不变量

- 无 Electron、无 Node 运行时侧车，桌面产物完全由 Rust 原生二进制与系统 WebView 构成。
- 单实例资料锁（`app.lock`）防止多进程并发破坏会话与任务存储；冲突时友好提示并正常退出（退出码 0），不触发系统崩溃报告。
- 优雅退出先通知执行器暂停并落盘检查点；异常中断重启后任务默认保持暂停态，不自动修改云端数据。

更多产品需求见 [`PRODUCT.md`](PRODUCT.md)，完整开闭源与许可边界见 [`../LICENSING.md`](../LICENSING.md)。
