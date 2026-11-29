# 参与贡献指南 · Contributing to Quark Drive Lite

欢迎参与 **Quark Drive Lite** 的改进与共建！无论是修复 Bug、完善前端体验、扩展云工具 / AI / MCP 能力，还是补充文档与测试用例，我们都非常欢迎。

## 1. 开闭源架构与贡献范围

本项目采用 **Open Core** 架构（详见 [`LICENSING.md`](LICENSING.md)）：

- **本公开仓库（`AGPL-3.0-only`）**包含：完整前端 UI（`src/renderer`）、Tauri 桌面壳与 IPC 桥接（`src-tauri`）、网盘核心与云工具（`crates/quark-core`）、传输任务队列与公开引擎适配层（`crates/quark-transfer`）、AI 实验室与 MCP / Agent 子系统（`crates/quark-agent`）、测试及脚本。
- **专有核心自研引擎**（高速下载/上传核心算法、调度调优）与**原有官方私有组件**（官方服务器接入、私有安全防护、VPS 服务端与管理后台）不在本公开仓库中维护。
- 如您因深度参与核心传输引擎优化、学习研究或安全审计而需要访问核心引擎源码，请按 [`LICENSING.md`](LICENSING.md#4-核心自研引擎源码申请机制) 联系作者 `xiaodianshiuwu` 申请。

## 2. 贡献者许可协议（CLA）

为确保公开仓库的 `AGPL-3.0-only` 开源发布与官方完整发行版的双重授权合法兼容，所有提交至本仓库的 Pull Request 均需同意 [`CLA.md`](CLA.md)（您保留原创版权，同时授予作者用于公开 AGPL 仓库与官方完整发行版的非独占许可）。

## 3. 开发环境与本地验证

环境要求：**Rust stable**、**Node.js ≥ 24** 及对应平台的 [Tauri 2 构建依赖](https://v2.tauri.app/start/prerequisites/)。

```sh
git clone https://github.com/xiaodianshiuwu/quark-drive-lite.git
cd quark-drive-lite
npm ci --ignore-scripts
```

提交 PR 前请至少在本地通过公开仓库全套检查：

```sh
npm run check          # JS 语法 / JSON 配置 + Rust workspace 静态检查
npm run test:rust      # Rust 公开工作区全量单测
npm test               # 前端契约、AI 门控与无头 Chrome DOM 回归
npm run verify:native  # 原生 WebView 端到端冒烟验证（可选，需桌面环境）
```

> 说明：公开源码构建默认使用 `engine_public.rs` 公开引擎适配器与离线 `hub.rs` 空桩，**无需任何私有源码或作者服务器**即可完成完整编译、界面调试与自动化测试。

## 4. 提交规范与安全红线

- **切勿提交敏感信息**：禁止提交本机资料目录、Cookie、签名直链、账号凭据、任何私有服务器地址或闭源组件文件。
- **尊重跨平台兼容**：涉及路径、文件锁、弹窗、托盘或系统调用的改动，请兼顾 Windows / macOS / Linux 三端行为。
- **新增第三方依赖须先核验许可**：禁止向公开依赖树引入与 `AGPL-3.0-only` 或官方双重授权不兼容的依赖；若新增依赖，请同步更新 `Cargo.lock` / `package-lock.json` 与 `THIRD_PARTY_LICENSES.md`。
- **保持错误提示友好**：前端面向用户的错误提示应简洁易懂，底层诊断与日志保留结构化错误码便于排查。

## 5. 交流与反馈

- **GitHub Issues**：[报告问题或提交功能建议](https://github.com/xiaodianshiuwu/quark-drive-lite/issues)
- **项目交流 QQ 群**：**`1054152586`**（自愿加入）
