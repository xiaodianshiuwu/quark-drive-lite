<div align="center">

<img src="docs/assets/app-icon.png" alt="夸克网盘极简版图标" width="96" height="96" />

# 夸克网盘极简版 · Quark Drive Lite

**轻巧、纯粹、高速的夸克网盘桌面客户端（Open Core · 公开主体 AGPL-3.0-only）**
基于 **Tauri 2 + Rust** 原生内核打造 · **极致轻量体积** · 零广告 · 零后台常驻 · 隐私优先

[![Release](https://img.shields.io/github/v/release/xiaodianshiuwu/quark-drive-lite?style=flat-square&color=2F66F6&label=最新版本)](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest)
[![Platform](https://img.shields.io/badge/平台-Windows%20x64%20%7C%20macOS%20arm64%20%2F%20x64%20%7C%20Linux%20x64-0ea5e9?style=flat-square)](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest)
[![Stack](https://img.shields.io/badge/架构-Tauri%202%20%2B%20Rust-f97316?style=flat-square)](#核心架构与隐私承诺)
[![Privacy](https://img.shields.io/badge/默认隐私-严格零外传-10b981?style=flat-square)](#核心架构与隐私承诺)
[![QQ Group](https://img.shields.io/badge/QQ交流群-1054152586-12B7F5?style=flat-square)](#-交流群与反馈)
[![License](https://img.shields.io/badge/License-AGPL--3.0--only-2563eb?style=flat-square)](LICENSE)

[**立即下载官方完整版**](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest) · [**30 秒上手**](#-30-秒快速上手) · [**界面预览**](#-界面预览) · [**开闭源与许可说明**](#-开源范围核心引擎申请与许可说明) · [**交流群**](#-交流群与反馈) · [**完整更新日志**](CHANGELOG.md)

</div>

---

> ### 📄 授权与源码说明 / Licensing & Source Access
>
> **项目核心自研引擎采用独立专有授权，不在公开仓库中直接提供源码。如有实际学习、研究或开发需求，欢迎联系项目作者申请源码访问。除核心自研引擎及原有私有组件外，其余项目自有代码均采用 AGPL-3.0-only 公开。**
>
> **The project's in-house core engines are proprietary and are not directly included in the public source repository. Developers with genuine learning, research, or development needs are welcome to contact the author to request source access. All other project-owned code, except existing proprietary components, is publicly licensed under AGPL-3.0-only.**
>
> 完整组件边界、官方预编译完整发行版授权及第三方依赖清单请参阅：[**`LICENSING.md`**](LICENSING.md) · [**`LICENSE`**](LICENSE) · [**`THIRD_PARTY_LICENSES.md`**](THIRD_PARTY_LICENSES.md)

---

## ✨ 核心特性一览

官方客户端体积庞大、常驻多进程与广告推广；**夸克网盘极简版**用原生 Rust 内核专注做好文件浏览、传输管理与高频云工具：

| 维度 | 夸克网盘极简版 |
|---|---|
| **极致轻量与低占用** | **Tauri 2 + Rust** 原生编译（Fat LTO + `panic = "abort"` + 原生 TLS + NSIS LZMA），全平台安装包仅 **~3–5 MB**，复用系统 WebView，启动快、低内存、退出即彻底释放无后台驻留 |
| **自研高速传输引擎**<sub>（官方完整版内置）</sub> | 官方完整版集成自研高速并发下载/上传引擎：HTTP/1.1 独立下载通道、智能自适应并发爬坡与全局连接预算、卡死自愈重启与慢节点自动切换、小文件快车道、大缓冲流式分片上传与断点续传；公开源码仓库内置标准传输任务调度框架、持久化队列与公开引擎适配层（见下方构建说明） |
| **可选桌面置顶悬浮窗** | 设置中可按需开启（**默认关闭、零额外内存**）：① **极简传输悬浮球**（实时显示上传/下载速率与任务数，点击一键回到传输页）；② **云解压悬浮窗**（独立置顶追踪在线解压进度） |
| **丝滑文件工作台** | **大目录跨分页一键全量全选**、底部零跳动悬浮批量操作胶囊（选行 0px 位移，单选压缩包一键直达「云解压」）、深层目录面包屑（`···` 跳级 + 滚轮/侧键前进后退）、文件夹真实大小自动回填、深浅双主题高对比度图标、列表/网格双视图虚拟滚动 |
| **五大极简云工具** | **压缩包云解压与在线浏览**（支持目录钻取 / 密码解锁 / 勾选部分解压 / 同名覆盖确认 / 可选独立悬浮窗）、**增强文件详情 & 历史版本恢复**、**云盘空间占用分类明细**、**轻量回收站**、**顶栏与侧栏剩余空间实时直显** |
| **清晰中文提示与安全边界** | 前端报错全面转为通俗易懂的中文原因与建议，底层日志保留完整结构化错误码与状态码；严格 CSP、最小权限窗口白名单、本地 AES-256-GCM 加密凭据、无任何报毒风险加壳手段 |

---

## 💬 交流群与反馈

- **夸克网盘项目交流群（QQ 群）**：**`1054152586`**（完全自愿加入，欢迎反馈使用问题、交流传输体验、提出新功能想法，或咨询核心引擎源码访问申请）
- **GitHub Issues**：[提交 Bug 或功能建议](https://github.com/xiaodianshiuwu/quark-drive-lite/issues)
- **客户端快捷复制**：应用内 `设置 → 社区与交流` 可一键复制群号。

---

## 📸 界面预览

### 浅色 / 深色双主题 · 文件夹真实大小自动统计 + 详情侧栏 + 实时传输胶囊

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/workspace-light.png" alt="浅色模式文件工作台与文件夹真实大小" />
      <div align="center"><sub>浅色工作台 · 文件夹真实大小自动回填 & 右侧增强详情</sub></div>
    </td>
    <td width="50%">
      <img src="docs/assets/workspace-dark.png" alt="深色模式文件工作台" />
      <div align="center"><sub>深色工作台 · 高对比度文件夹图标 & 实时传输胶囊</sub></div>
    </td>
  </tr>
</table>

### 极简云工具 · 云解压 / 空间占用明细 / 回收站 / 新手引导

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/cloud-archive.png" alt="压缩包云解压与在线目录预览" />
      <div align="center"><sub>压缩包云解压 · 支持底部悬浮栏一键打开与可选独立悬浮窗</sub></div>
    </td>
    <td width="50%">
      <img src="docs/assets/storage-breakdown.png" alt="云盘空间占用分类明细" />
      <div align="center"><sub>空间占用明细 · 点击左下角空间卡片一键查看分类占比</sub></div>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/recycle-bin.png" alt="轻量回收站视图" />
      <div align="center"><sub>轻量回收站 · 原路径与剩余保留天数一目了然</sub></div>
    </td>
    <td width="50%">
      <img src="docs/assets/onboarding-tutorial.png" alt="首次使用引导教程" />
      <div align="center"><sub>新手引导教程 · 4 步快速上手，支持随时「全部跳过」</sub></div>
    </td>
  </tr>
</table>

---

## 🚀 30 秒快速上手

### 1. 下载官方预编译完整版（推荐普通用户）

前往 [**GitHub Releases（最新版）**](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest) 选择对应系统安装包：

| 平台 | 安装包文件 | 说明 |
|---|---|---|
| **Windows 10 / 11 (x64)** | `QuarkDriveLite-<ver>-Windows-x64-Setup.exe` | **安装版**（NSIS LZMA 轻量压缩，支持简中/英文、当前用户免管理员安装、干净卸载） |
| **Windows 10 / 11 (x64)** | `QuarkDriveLite-<ver>-Windows-x64-Portable.zip` | **便携版**（UTF-8 编码兼容，解压即运行） |
| **macOS Apple Silicon (arm64)** | `QuarkDriveLite-<ver>-macOS-arm64.dmg` / `.zip` | M 系列 Mac，安装或解压拖入「应用程序」即可使用 |
| **macOS Intel (x64)** | `QuarkDriveLite-<ver>-macOS-x64.zip` | Intel 芯片 Mac，解压后拖入「应用程序」即可使用 |
| **Linux x64（Debian / Ubuntu）** | `QuarkDriveLite-<ver>-Linux-x64.deb` | 运行 `sudo apt install ./QuarkDriveLite-<ver>-Linux-x64.deb` 安装 |
| **Linux x64（通用便携版）** | `QuarkDriveLite-<ver>-Linux-x64.AppImage` | 运行 `chmod +x QuarkDriveLite-<ver>-Linux-x64.AppImage` 后直接运行 |

> 💡 **安装与版本说明**：
> - **官方完整版 vs 公开源码构建**：GitHub Releases 发布的官方预编译安装包为**完整功能版**（内置专有自研高速传输引擎及可选官方在线更新/反馈通道），遵循 [`docs/OFFICIAL_RELEASE_EULA.md`](docs/OFFICIAL_RELEASE_EULA.md)，并非纯开源软件。
> - **版本建议**：历史版本在 GitHub Releases 按版本展示当时的变更说明，仅供查阅，不附安装包；**强烈推荐所有用户直接下载并使用最新正式版**。
> - **完整性校验**：所有发行包均附带 `SHA256SUMS.txt` 供核验；官方正式版内建的可选在线更新支持 Ed25519 数字签名 + SHA-256 双重校验。
> - **Linux 依赖**：详见 [平台支持文档](docs/PLATFORM_SUPPORT.md)。
> - **macOS 首次启动提示**：未签名预编译构建若提示「无法验证开发者」，请先将应用拖入「应用程序」目录，然后在终端执行一次：
>   ```sh
>   xattr -dr com.apple.quarantine "/Applications/QuarkDriveLite.app"
>   ```

### 2. 日常高效使用

1. **登录夸克账号**：点击右上角「登录」，在独立原生窗口完成扫码或账号登录（凭证通过 AES-256-GCM 加密保存在本机独立资料目录）。
2. **文件与目录操作**：
   - **双击**文件夹秒进、**双击**文件直接下载；大目录点击表头「全选」或 `Ctrl/⌘ + A` 会自动拉取未加载分页并选中全部项目；
   - **单选压缩包**后底部悬浮栏直接出现「**云解压**」按钮，右键同样支持「下载到指定位置…」「下载文件夹」「云解压 / 浏览内容…」；
   - **拖拽**本地文件到窗口即可直接上传至当前目录。
3. **按需开启桌面悬浮窗**：在 `设置 → 界面与悬浮窗` 中可独立开关「极简下载/上传悬浮球」和「云解压悬浮窗」（均默认关闭）。

---

## ⌨️ 常用快捷键

| 快捷键 | 功能 |
|---|---|
| `Alt + ↑` / `Backspace` | 返回上一级目录（或退出搜索返回原目录） |
| `Alt + ←` / `Alt + →` / 鼠标侧键 | 目录浏览历史后退 / 前进 |
| `Ctrl + F`（macOS: `⌘ + F`） | 聚焦全盘文件搜索 |
| `Ctrl + I`（macOS: `⌘ + I`） | 开关右侧文件详情抽屉 |
| `Ctrl + Shift + N`（macOS: `⌘ + ⇧ + N`） | 在当前目录新建文件夹 |
| `F2` | 重命名当前选中文件/文件夹 |
| `Enter` | 打开选中文件夹 / 下载选中文件 |
| `Ctrl + A`（macOS: `⌘ + A`） | 全选当前目录（大目录自动加载全部分页） |
| `Esc` | 取消当前选中 / 关闭弹窗 |
| `Delete`（macOS: `⌘ + Backspace`） | 删除选中项目至回收站 |
| `F5` / `Ctrl + R`（`⌘ + R`） | 刷新当前目录与剩余空间 |

---

## 🛡️ 核心架构与隐私承诺

- **本地加密、直连夸克官方接口**：登录 Cookie 使用 **QCK2 AES-256-GCM** 加密保存于本机独立资料目录（不注入前端页面），所有网盘文件操作均由 Rust 内核直连夸克官方 HTTPS 接口，无中转代理、不绕过官方权益规则。
- **作者服务器和脱敏诊断**。官方正式版默认关闭连接，启用后可在线更新、接收公告、提交反馈和发送诊断。自 v1.3.8-beta.12 起，官方 Beta 强制启用脱敏遥测且无法关闭。遥测包含运行状态、错误码和上传下载性能，排除文件内容、文件名、本地路径、文件 ID、直链、Cookie、Token、账号标识及客户端 IP 字段。
- **纯公开源码构建零远端耦合**：从本公开仓库直接编译的版本不含任何作者私有服务器地址或连服逻辑，为纯粹本地离线模式。
- **AI 实验室（Beta · 默认关闭）**：内置对话与 MCP / Agent 本地网关默认隐藏且不启动，需在 `设置 → AI 实验室` 手动开启，默认只读且严格受目录白名单约束。
- **独立资料目录**：
  - macOS：`~/Library/Application Support/cn.quarkdrive.lite.tauri`
  - Windows：`%APPDATA%\cn.quarkdrive.lite.tauri`
  - Linux：`$XDG_DATA_HOME/cn.quarkdrive.lite.tauri`（默认 `~/.local/share/cn.quarkdrive.lite.tauri`）

---

## 🛠️ 从公开源码构建与自动化验证

环境要求：**Rust stable**、**Node.js ≥ 24** 及对应平台的 [Tauri 2 构建依赖](https://v2.tauri.app/start/prerequisites/)：

```sh
git clone https://github.com/xiaodianshiuwu/quark-drive-lite.git
cd quark-drive-lite
npm ci --ignore-scripts
npm start
```

> ⚠️ **公开源码构建功能边界说明**：
> - 直接从本公开仓库构建**无需作者服务器及任何闭源源码**，可完整运行登录、文件浏览、搜索、管理、云工具、AI 实验室 / MCP、悬浮窗、任务队列持久化及全套公开自动化测试。
> - 由于核心自研高速传输引擎不在本公开仓库中，公开源码默认使用 `crates/quark-transfer/src/engine_public.rs` 公开引擎适配器（`engineKind: "public-stub"`），实际触发下载/上传执行时会明确提示需要专有引擎（或由开发者按适配接口自行接入第三方/自定义传输实现）。如需开箱即用的完整高速传输体验，请下载 [GitHub Releases 官方完整版](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest)。

常用开发与验证命令：

```sh
npm run check          # JS 语法 / JSON 配置 + Rust workspace 静态检查
npm run test:rust      # Rust 公开工作区单测（146+ 项）
npm test               # 前端契约、AI 门控与无头 Chrome 全量 DOM 回归（67 项）
npm run verify:native  # 原生 WebView 端到端冒烟验证（29 项）
npm run verify:all     # 一键执行公开仓库全链路验证
npm run build          # 构建当前平台公开源码版应用包
```

---

## 📚 进阶文档

- [开闭源授权架构与边界说明（LICENSING.md）](LICENSING.md)
- [官方预编译完整发行版使用许可（docs/OFFICIAL_RELEASE_EULA.md）](docs/OFFICIAL_RELEASE_EULA.md)
- [第三方开源组件与许可清单（THIRD_PARTY_LICENSES.md）](THIRD_PARTY_LICENSES.md)
- [参与贡献指南（CONTRIBUTING.md）](CONTRIBUTING.md) · [贡献者许可协议（CLA.md）](CLA.md)
- [完整更新日志（CHANGELOG.md）](CHANGELOG.md)
- [平台支持与 Linux 运行指南（docs/PLATFORM_SUPPORT.md）](docs/PLATFORM_SUPPORT.md)
- [夸克接口取证与实测笔记（docs/API_NOTES.md）](docs/API_NOTES.md)
- [Tauri 2 + Rust 架构说明（docs/TAURI_ARCHITECTURE.md）](docs/TAURI_ARCHITECTURE.md)
- [渲染层桥接契约（docs/IPC_CONTRACT.md）](docs/IPC_CONTRACT.md)
- [Windows 实机验收清单（docs/WINDOWS_QA_CHECKLIST.md）](docs/WINDOWS_QA_CHECKLIST.md)

---

## 📄 开源范围、核心引擎申请与许可说明

- **公开仓库代码**：除专有核心自研引擎、原有私有组件及第三方独立授权依赖外，本公开仓库全部项目自有代码统一遵循 **[GNU AGPL-3.0-only](LICENSE)** 许可证（不附带额外非商业限制，亦不将接口/SDK 拆分为其他协议）。
- **专有核心自研引擎**：高速下载/上传核心实现、动态并发调度与自愈调优采用独立专有许可闭源保留；有实际学习、研究、审计或二次开发需求的开发者欢迎通过 [GitHub Issues](https://github.com/xiaodianshiuwu/quark-drive-lite/issues) 或 QQ 群 **`1054152586`** 联系作者申请源码访问（人工审核并单独授权，不自动涵盖原有私有服务器与安全防护组件）。
- **官方预编译完整发行版**：由作者基于单一/双重授权合法组合公开主体、专有核心引擎与官方私有组件编译发布，遵循 [`docs/OFFICIAL_RELEASE_EULA.md`](docs/OFFICIAL_RELEASE_EULA.md)，**不作为纯开源软件分发**。
- **历史版本说明**：`v1.3.6` 及之前历史版本已授予的 MIT 许可不可追溯撤销，旧版 Release 分版本保留当时的公开变更说明。

如果觉得轻量顺手，欢迎点一个 **Star ⭐** 支持，也欢迎加入 QQ 群 **`1054152586`** 一起交流反馈！
