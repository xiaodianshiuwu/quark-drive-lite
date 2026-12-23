<div align="center">

<img src="docs/assets/app-icon.png" alt="夸克网盘极简版图标" width="96" height="96" />

# 夸克网盘极简版 · Quark Drive Lite

**简体中文** · [**English**](README.en.md)

**极致轻量、高速直连、干净克制的夸克网盘跨平台客户端**  
**Tauri 2 + Rust** 原生内核 · 安装包仅 **3–6 MB** · 覆盖 **Windows / macOS / Linux (DEB · RPM · AppImage) / Linux 无桌面 Web 端**

[![Stable](https://img.shields.io/badge/正式版-v1.5.1-2F66F6?style=flat-square)](https://github.com/xiaodianshiuwu/QuarkDriveLite/releases/latest)
[![CI](https://github.com/xiaodianshiuwu/QuarkDriveLite/actions/workflows/p0-compatibility.yml/badge.svg)](https://github.com/xiaodianshiuwu/QuarkDriveLite/actions/workflows/p0-compatibility.yml)
[![Stars](https://img.shields.io/github/stars/xiaodianshiuwu/QuarkDriveLite?style=flat-square&color=eab308)](https://github.com/xiaodianshiuwu/QuarkDriveLite/stargazers)
[![Downloads](https://img.shields.io/github/downloads/xiaodianshiuwu/QuarkDriveLite/total?style=flat-square&color=0ea5e9)](https://github.com/xiaodianshiuwu/QuarkDriveLite/releases)
[![Stack](https://img.shields.io/badge/内核-Tauri%202%20%2B%20Rust-f97316?style=flat-square)](#%EF%B8%8F-核心架构与隐私承诺)
[![Privacy](https://img.shields.io/badge/正式版默认-严格零外传-10b981?style=flat-square)](#%EF%B8%8F-核心架构与隐私承诺)
[![QQ Group](https://img.shields.io/badge/QQ交流群-1054152586-12B7F5?style=flat-square)](#-交流群与反馈)
[![License](https://img.shields.io/badge/License-AGPL--3.0--only%20(Open%20Core)-2563eb?style=flat-square)](LICENSING.md)

[**下载正式版 (v1.5.1)**](https://github.com/xiaodianshiuwu/QuarkDriveLite/releases/latest) · [**核心亮点**](#-核心能力一览) · [**界面预览**](#-界面预览) · [**快速上手**](#-30-秒快速上手) · [**参与贡献**](CONTRIBUTING.md) · [**更新日志**](CHANGELOG.md)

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

## ✨ 为什么选择 Quark Drive Lite

告别臃肿 Electron 客户端、开屏广告与后台驻留进程。基于 **Tauri 2 + Rust** 打造的极简高响应夸克网盘工作台：

- **🪶 默认极简，23 项能力按需开启**：首次打开仅保留核心文件管理与传输；侧栏「功能管理」提供 **极简 / 标准 / 高级 / 自定义** 预设与扩展名检索，需要什么开什么。
- **🎬 全格式在线预览**：双击即按需启用音视频、图片、文本、PDF 与 Office 预览；视频支持清晰度权益自适应、记忆进度、同目录连播、倍速与 SRT/VTT 外挂字幕，长时直链过期自动续期。
- **⚡ 一步扫码登录 & 可选快传加速**：离线矢量二维码一次手机扫码即可同时打通网盘与快传授权；免费用户可在「功能管理」开启「快传优先」显著提速，`≤ 2 MiB` 小文件自动直连普通通道不刷屏自发记录，不可用时无缝回退普通下载。
- **🔗 顶栏外链导入 & 免转存直下**：`Ctrl+Shift+V`（macOS: `⌘⇧V`）或剪贴板本地安全识别夸克分享口令，支持子目录浏览、保存到网盘或免转存直接下载整目录；遇 `41020/41060` 直下限制可一键转存。
- **🚀 自研高可靠传输引擎**：真断点续传、大文件分片并发与弱网自适应调度、整文件夹数万级文件流式直传、`88VIP / SVIP` 精准识别、压缩包云解压与空间占用明细。
- **🛡️ 正式版默认严格零外传**：默认完全关闭作者服务器连接，本地凭据采用 **QCK2 AES-256-GCM** 加密存储，全部网盘请求由 Rust 内核直连官方 HTTPS 接口。

---

## 🌟 核心能力一览

| 模块 | 能力与实际体验 |
|---|---|
| **功能管理与在线预览** | 23 个模块化开关；支持视频 / 音频 / 图片 / UTF-8 文本 / PDF / Office 按需在线预览、全屏沉浸播放与外挂字幕。 |
| **高速下载与可选快传** | 默认走普通高速通道；可在「功能管理」开启「快传优先」（新下载发给自己提速，`≤ 2 MiB` 小文件直走普通通道）；单流真断点续传、校验失败保护与批量暂停/恢复/重试。 |
| **外链导入与免转存直下** | 顶栏一键导入与本地剪贴板探测（绝不上传原文）；支持面包屑钻取子目录、保存到网盘或免转存直下整目录，失败任务跨重启保留一键转存入口。 |
| **整文件夹直传与小文件优化** | 支持选择或拖入整文件夹递归直传（同层并发建树、逐层流式开传）；`<2 MiB` 小文件独立并发快车道、`0 字节` 本地直出与千级队列流畅虚拟滚动。 |
| **云端实用工具** | `88VIP / SVIP` 账号卡、文件夹真实大小统计、压缩包云解压（支持密码解锁与后台进度通知）、空间分类明细、历史版本恢复、独立回收站与可选 AI 实验室（MCP / 对话，默认关闭）。 |
| **全平台覆盖与无头 Web** | Windows（安装版 / 便携版）、macOS（Apple Silicon / Intel）、Linux（Debian/Ubuntu `.deb`、**Fedora/RHEL `.rpm`**、`.AppImage`）及 Linux x64/ARM64 无桌面 `quark-web` 服务。 |

---

## 📸 界面预览

### 功能管理与按需预览

| 在「功能管理」中按需开启能力 | 双击文件按需启用在线预览 |
|---|---|
| ![快传优先开关](docs/assets/modules-fast.png) | ![双击预览提示](docs/assets/modules-preview.png) |

### 浅色 / 深色双工作台 · 文件夹大小统计 · 详情侧栏

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/workspace-light.png" alt="浅色模式文件工作台与详情侧栏" />
      <div align="center"><sub>浅色工作台 · 顶栏「导入外链」、88VIP 资料卡、文件夹统计与详情抽屉</sub></div>
    </td>
    <td width="50%">
      <img src="docs/assets/workspace-dark.png" alt="深色模式文件工作台" />
      <div align="center"><sub>深色工作台 · 高对比度图标、实时传输胶囊与浮动批量操作条</sub></div>
    </td>
  </tr>
</table>

### 传输通道 · 外链免转存直下 · 离线 SVG 扫码 · 通道设置

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/fast-transfer.png" alt="传输队列与通道徽章" />
      <div align="center"><sub>传输队列 · 逐任务展示「快传 / 已回退普通 / 普通」徽章，随时一键切换</sub></div>
    </td>
    <td width="50%">
      <img src="docs/assets/share-import.png" alt="顶栏外链导入与免转存直连下载" />
      <div align="center"><sub>外链导入 · 自动解析分享链接与提取码，支持保存到网盘或免转存直下</sub></div>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/qr-login.png" alt="本地离线 SVG 扫码登录" />
      <div align="center"><sub>离线原生 SVG 扫码登录 · 纯本地矢量二维码，一次扫码打通网盘与快传</sub></div>
    </td>
    <td width="50%">
      <img src="docs/assets/settings-channel.png" alt="下载通道与并发设置" />
      <div align="center"><sub>传输设置 · 快传优先 / 普通通道自由切换，并发与刷新策略灵活可调</sub></div>
    </td>
  </tr>
</table>

### 云解压与空间占用明细

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/cloud-archive.png" alt="压缩包云解压与目录浏览" />
      <div align="center"><sub>压缩包云解压 · 在线多层目录浏览、密码解锁与后台进度通知</sub></div>
    </td>
    <td width="50%">
      <img src="docs/assets/storage-breakdown.png" alt="云盘空间占用分类明细" />
      <div align="center"><sub>空间占用明细 · 点击左下角空间卡片即时查看分类容量与清理入口</sub></div>
    </td>
  </tr>
</table>

<sub>注：截图使用演示数据，实际入口以当前最新正式版为准。</sub>

---

## 🚀 30 秒快速上手

### 1. 下载官方预编译完整版

前往 [**GitHub Releases 最新正式版 (`v1.5.1`)**](https://github.com/xiaodianshiuwu/QuarkDriveLite/releases/latest) 选择对应系统安装包：

| 平台 | 文件名 | 安装与运行方式 |
|---|---|---|
| **Windows 10 / 11 (x64)** | `QuarkDriveLite-<ver>-Windows-x64-Setup.exe` | **安装版**（NSIS 轻量中文向导、免管理员、支持应用内一键升级） |
| **Windows 10 / 11 (x64)** | `QuarkDriveLite-<ver>-Windows-x64-Portable.zip` | **便携版**（解压即运行，配置独立） |
| **macOS Apple Silicon (arm64)** | `QuarkDriveLite-<ver>-macOS-arm64.dmg` / `.zip` | 拖入「应用程序」使用，支持应用内原位升级 |
| **macOS Intel (x64)** | `QuarkDriveLite-<ver>-macOS-x64.zip` | 解压后拖入「应用程序」使用 |
| **Linux x64（Ubuntu 22.04+ / Debian 12+）** | `QuarkDriveLite-<ver>-Linux-x64.deb` | 需系统 `libwebkit2gtk-4.1-0`、`libgtk-3-0`（`glibc ≥ 2.34`）；`sudo apt install ./QuarkDriveLite-<ver>-Linux-x64.deb` |
| **Linux x64（Fedora 36+ 等）** | `QuarkDriveLite-<ver>-Linux-x64.rpm` | 需系统 `webkit2gtk4.1`、`gtk3`（`glibc ≥ 2.34`）；Rocky/Alma 8–9 无 4.1 库，请改用通用 AppImage 或静态 Web 版 |
| **Linux x64（通用智能便携版）** | `QuarkDriveLite-<ver>-Linux-x64.AppImage` | 双模式加载器（`glibc ≥ 2.28`）：现代系统原生 GPU 加速，麒麟 V10 SP1 / UOS / Ubuntu 20.04 / Debian 10–11 / Rocky 8–9 自动切换隔离兼容运行时；`chmod +x` 后运行 |
| **Linux x64（静态 Web · 任意发行版）** | `QuarkDriveLite-<ver>-Linux-x64-Web.tar.gz` | `musl` 全静态链接，零 glibc/GTK 依赖，兼容 Alpine / 麒麟 / UOS / Debian 10+ / Rocky 8+：`tar -xzf ... && ./quark-web` |
| **Linux ARM64（静态 Web · 任意发行版）** | `QuarkDriveLite-<ver>-Linux-arm64-Web.tar.gz` | `musl` 全静态链接，零 glibc/GTK 依赖，兼容树莓派 / ARM 服务器 / Alpine：`tar -xzf ... && ./quark-web` |

> 💡 **安装与校验提示**：
> - **完整性校验**：全部发行包随附 `SHA256SUMS.txt`；应用内在线更新内置 **Ed25519 数字签名 + SHA-256** 双重校验（支持 Windows / macOS / Linux `.deb`、`.rpm` 与 `.AppImage`）。
> - **macOS 首次启动提示**：未签名预编译包如提示「无法验证开发者」，拖入「应用程序」后在终端执行一次即可：
>   ```sh
>   xattr -dr com.apple.quarantine "/Applications/QuarkDriveLite.app"
>   ```
> - **旧版 Linux / 国产桌面选包提示**：银河麒麟 V10 SP1（`glibc 2.31`）、统信 UOS 20（`glibc 2.28`）、Ubuntu 20.04、Debian 10–11 及 Rocky/Alma 8–9 请优先下载 **通用智能便携版 `AppImage`**（`glibc ≥ 2.28`，自动切换内置隔离运行时）或 **静态 `musl` Web 版**（零运行库依赖）；完整矩阵与排障说明详见 [平台支持文档](docs/PLATFORM_SUPPORT.md)。

### 2. 日常高效使用

1. **一次扫码登录**：点击右上角「登录」，手机扫码确认即可同时打通网盘与快传（保留「网页 / 短信登录」与手动 Cookie 兜底）。
2. **按需开启功能**：打开侧栏「功能管理」，按需开启「在线预览」「分享外链导入」「快传优先」「云解压」或「AI 实验室」。
3. **快速切换下载通道**：免费用户可在「功能管理」开启「快传优先」尝试提速，VIP 用户或无需留存自发记录时可在传输页顶部一键切回普通通道。

<details>
<summary>⌨️ 展开查看常用快捷键（10 项）</summary>

| 快捷键 | 功能 |
|---|---|
| `Ctrl + Shift + V`（macOS: `⌘ + ⇧ + V`） | 打开「导入外链」窗口 |
| `Ctrl + F`（macOS: `⌘ + F`） | 聚焦全盘文件搜索 |
| `Ctrl + Shift + N`（macOS: `⌘ + ⇧ + N`） | 在当前目录新建文件夹 |
| `Ctrl + I`（macOS: `⌘ + I`） | 开关右侧文件详情侧栏 |
| `Alt + ↑` / `Backspace` | 返回上一级目录（或退出搜索返回原目录） |
| `Alt + ←` / `Alt + →` / 鼠标侧键 | 目录浏览历史后退 / 前进 |
| `F2` / `Enter` | 重命名选中项 / 打开文件夹或预览、下载文件 |
| `Ctrl + A`（macOS: `⌘ + A`） | 全选当前目录（自动加载全部分页） |
| `Delete`（macOS: `⌘ + Backspace`） | 删除选中项目至回收站 |
| `F5` / `Ctrl + R`（`⌘ + R`） | 刷新当前目录、账号资料与空间状态 |

</details>

---

## 🛡️ 核心架构与隐私承诺

- **本地加密、直连夸克官方接口**：Cookie、会话与外链临时凭据采用 **QCK2 AES-256-GCM** 加密保存于本机独立资料目录（不暴露给前端页面），全部网盘操作均由 Rust 内核直连官方 HTTPS 接口；外链直下完成后立即擦除临时分享凭据。
- **剪贴板严格本地只读**：剪贴板分享链接探测完全在本机内存完成（截断至 4 KiB），绝不上报剪贴板原文，可随时关闭。
- **作者服务器与零 PII 遥测（正式版默认关闭）**：由单一「连接作者服务器」开关控制——官方正式版默认完全关闭；手动开启后仅用于验签更新、公告、双向反馈与严格脱敏诊断（排除文件名、路径、内容、文件 ID、直链、Cookie、Token、提取码、账号标识与客户端 IP）。
- **公开源码零远端耦合**：从本公开仓库直接源码编译完全不含私有服务器地址或连服逻辑，默认纯本地运行。
- **AI 实验室（Beta · 默认关闭）**：内置对话与 MCP / Agent 本地网关默认隐藏且不启动，开启后默认只读并严格受授权目录白名单约束。

---

## 🧭 适用人群、真实进展与维护方向

- **解决什么问题**：官方云盘客户端普遍体积臃肿、常驻后台、缺少原生 Linux 桌面及无头服务器支持；本项目用原生 **Tauri 2 + Rust** 重构全端工作台，将 Windows/macOS/Linux 原生安装包控制在 **3–6 MB**，并提供零桌面依赖的 `quark-web` 服务端模式。
- **适用人群**：
  - 追求轻量、无广告、跨平台一致体验的 Windows / macOS / Linux 日常夸克网盘用户；
  - 需要在 NAS、Linux 服务器或树莓派上通过 SSH 隧道远程管理网盘的开发者与运维用户；
  - 希望以只读可控方式将网盘接入本地 MCP / AI 工作流的开发者（AI 实验室默认关闭，按需启用）。
- **持续维护与社区进展**：项目自 2026 年 10 月起持续迭代，最新稳定版 **`v1.5.1`**（累计发布 28 个 Releases、下载量见顶部徽章），公开仓库问题反馈均已闭环修复，并合入了社区贡献的 Fedora/RHEL 原生 RPM 支持（PR `#8`）与本地开发启动修复（PR `#6`）。
- **长期演进方向**：
  - **更广泛的 Linux 向后兼容**：`v1.5.1` 已落地静态 `musl` Web 版与双模式通用 AppImage（`glibc ≥ 2.28`），后续持续覆盖更多桌面与国产发行版实测验证；
  - **国际化与社区协作**：完善英文文档、多语言界面支持与标准贡献模板，降低全球开发者参与门槛；
  - **可靠性与生态工具**：围绕断点续传稳健性、按需预览体验、可访问性与受控 MCP/Agent 工具集持续打磨。

---

## 💬 交流群与反馈

- **QQ 交流群**：**`1054152586`**（自愿加入，欢迎反馈体验、排查通道问题或咨询专有核心引擎源码授权）
- **应用内反馈**：`设置 → 反馈`（支持提交并接收作者回复）
- **GitHub Issues**：[提交 Bug 或功能建议](https://github.com/xiaodianshiuwu/QuarkDriveLite/issues)
- **安全漏洞上报**：请参阅 [安全策略 (SECURITY.md)](SECURITY.md)，切勿在公开 Issue 中披露未修复漏洞或账号凭据

---

## 🛠️ 从公开源码构建与开发验证

环境要求：**Rust stable**、**Node.js ≥ 24** 及对应平台的 [Tauri 2 构建依赖](https://v2.tauri.app/start/prerequisites/)：

```sh
git clone https://github.com/xiaodianshiuwu/QuarkDriveLite.git
cd QuarkDriveLite
npm ci --ignore-scripts
npm start
```

> ⚠️ **公开源码构建边界说明**：从本公开仓库直接编译**无需作者服务器或闭源源码**，可完整运行登录、外链浏览与转存、目录管理、在线预览、云工具、AI 实验室 / MCP、队列持久化与全部公开自动化测试；专有高速与快传传输引擎不在本公开仓库内（默认使用 `crates/quark-transfer/src/engine_public.rs` 适配器）。日常使用请直接下载 [**GitHub Releases 官方预编译完整版**](https://github.com/xiaodianshiuwu/QuarkDriveLite/releases/latest)。

<details>
<summary>展开查看常用开发与验证命令</summary>

```sh
npm run check                  # JS 语法 / JSON 配置 + Rust workspace 静态检查
npm run test:rust              # Rust 公开工作区单元测试
npm test                       # 前端契约、UI 与无头 Chrome 全量 DOM 回归
node test/web-headless.test.js # Linux / 无桌面 quark-web 服务与访问隔离实测
npm run verify:native          # 原生 WebView 端到端冒烟验证
npm run verify:all             # 一键执行公开仓库标准全链路验证
npm run build                  # 构建当前平台公开源码版应用包
```

</details>

---

## 📚 文档与许可

- **文档导航**：[English README](README.en.md) · [产品说明](docs/PRODUCT.md) · [更新日志](CHANGELOG.md) · [平台支持与 Web 部署](docs/PLATFORM_SUPPORT.md) · [Tauri + Rust 架构](docs/TAURI_ARCHITECTURE.md) · [开发说明](docs/DEVELOPMENT.md) · [IPC 桥接契约](docs/IPC_CONTRACT.md) · [接口实测笔记](docs/API_NOTES.md) · [参与贡献](CONTRIBUTING.md) · [安全策略](SECURITY.md) · [行为准则](CODE_OF_CONDUCT.md) · [CLA](CLA.md)
- **开源范围与许可**：
  - 公开仓库自有代码统一遵循 **[GNU AGPL-3.0-only](LICENSE)**；组件边界与核心引擎源码申请见 [**`LICENSING.md`**](LICENSING.md) 与 [**`THIRD_PARTY_LICENSES.md`**](THIRD_PARTY_LICENSES.md)。
  - 官方预编译完整发行版遵循 [**`docs/OFFICIAL_RELEASE_EULA.md`**](docs/OFFICIAL_RELEASE_EULA.md)（非纯开源软件）；`v1.3.6` 及之前历史版本已授予的 MIT 许可不可追溯撤销。

如果觉得顺手轻量，欢迎点一个 **Star ⭐** 支持！感谢 `@JingYu520626`、`@HuskeyDev` 等社区贡献者的提交与建议。
