<div align="center">

<img src="docs/assets/app-icon.png" alt="夸克网盘极简版图标" width="96" height="96" />

# 夸克网盘极简版 · Quark Drive Lite

**极致轻量、高速直连、干净克制的夸克网盘跨平台客户端**  
基于 **Tauri 2 + Rust** 原生内核 · Windows / macOS / Linux 桌面 + Linux 无桌面 Web 端

[![Stable](https://img.shields.io/badge/正式版-v1.4.1-2F66F6?style=flat-square)](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest)
[![Beta](https://img.shields.io/badge/公测版-v1.5.0--beta.3%20全量审计加固-f59e0b?style=flat-square)](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/tag/v1.5.0-beta.3)
[![Platform](https://img.shields.io/badge/支持平台-Win%20x64%20%7C%20macOS%20arm64%2Fx64%20%7C%20Linux%20%26%20Web-0ea5e9?style=flat-square)](https://github.com/xiaodianshiuwu/quark-drive-lite/releases)
[![Stack](https://img.shields.io/badge/架构-Tauri%202%20%2B%20Rust-f97316?style=flat-square)](#%EF%B8%8F-核心架构与隐私承诺)
[![Privacy](https://img.shields.io/badge/正式版默认-严格零外传-10b981?style=flat-square)](#%EF%B8%8F-核心架构与隐私承诺)
[![QQ Group](https://img.shields.io/badge/QQ交流群-1054152586-12B7F5?style=flat-square)](#-交流群与反馈)
[![License](https://img.shields.io/badge/License-AGPL--3.0--only-2563eb?style=flat-square)](LICENSE)

[**下载正式版 (v1.4.1)**](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest) · [**抢先体验公测版 (v1.5.0-beta.3)**](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/tag/v1.5.0-beta.3) · [**版本通道怎么选**](#-版本通道怎么选) · [**界面预览**](#-界面预览) · [**30 秒上手**](#-30-秒快速上手) · [**更新日志**](CHANGELOG.md)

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

## 🚦 版本通道怎么选

| 通道 | 当前版本 | 适用人群 | 下载渠道与核心差异 |
|---|---|---|---|
| **🚀 正式版（Stable）** | **`v1.4.1`** | 追求长期稳定、纯本地可控隐私的日常用户 | 默认**完全关闭作者服务器连接**（零后台遥测）；内置外链导入、免转存直连、整文件夹无上限直传与 `<2 MiB` 小文件 8× 并发快车道。[**前往 Latest**](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest) |
| **⚡ 公测版（Public Beta）** | **`v1.5.0-beta.3`** | 想抢先测试**快传通道**、真机扫码登录修复与全量审计加固的用户 | 已修复旧版 `v1.5.0-beta.1` / `beta.2` **真机扫码不消窗、快传登录态缺失及原有会话被覆盖**等问题；全会员档位默认优先开启快传下载通道（VIP 支持一键切回普通通道）、30s 极速体验券提醒、全链路百余项审计修复与零 PII 遥测（`beta.1`/`beta.2` 请尽快升级至 `beta.3` 或回退 `v1.4.1`）。[**前往 Beta**](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/tag/v1.5.0-beta.3) |

---

## 🌟 核心能力全景

告别臃肿客户端、广告弹窗与后台驻留进程。基于 **Tauri 2 + Rust** 原生内核打造的极简高效云盘工作台：

| 核心模块 | 能力与实际体验 |
|---|---|
| **⚡ 快传公测通道 & 一键自由切换**<sub>（`v1.5.0-beta.3` 公测）</sub> | 全会员档位默认优先调度快传下载链路，传输列表实时展示任务通道徽章（`快传` / `已回退普通` / `普通`）；不可用或遇限流时自动无感回退至普通下载通道，VIP 用户如偏好普通下载亦可随时一键切回。 |
| **📱 离线原生 SVG 扫码 & 30s 极速体验券**<sub>（`v1.5.0-beta.3`）</sub> | 纯 Rust 本地生成高对比度矢量二维码并修复真机扫码状态确认与原有登录态隔离（不依赖第三方图床，桌面端与 `quark-web` 通用），扫码直通快传凭据与 60 秒后台保活；下载 `≥ 50 MiB` 大文件时仅提示可用极速体验券，由用户主动点击激活。 |
| **🛡️ 下载引擎 & 全栈 100+ 项全量审计加固**<sub>（`v1.5.0-beta.3`）</sub> | 单流下载支持 `Range` + `If-Range` 真断点续传不再清零重下；通道切换重探并对齐 `ETag`；修复分片超时取消竞态、`Content-MD5` 校验与 `O_NOFOLLOW` 临时文件安全；升级更新器、Agent/Web 权限边界、AI 对话与回收站分页体验。 |
| **🌐 顶栏外链导入 · 剪贴板识别 · 免转存直下** | 顶部一键「**导入外链**」（`⌘⇧V` / `Ctrl+Shift+V`），剪贴板本地安全识别夸克口令（绝不上传原文）；支持面包屑钻取子目录、**保存到网盘**或**免转存直接下载整目录**（自动保留多级文件夹层级）。 |
| **🚀 整文件夹直传 & 海量小文件优化** | 支持数万级文件整文件夹选取或拖入递归直传（同层并发建树、逐层流式开传、独立轻量断点）；内置 `<2 MiB` 小文件 8× 独立并发快车道、批量取链短效缓存、`0 字节` 本地直出及千级队列节流流畅渲染。 |
| **👤 88VIP 精准识别 · 云工具 · 无桌面 Web** | 精准渲染昵称、HTTPS 内联头像与 `88VIP` / `SVIP` 会员标识；内置**压缩包云解压**、**网盘空间分类明细**、**历史版本恢复**与**独立回收站**；同步提供 Windows / macOS / Linux 桌面安装包及 Linux x64/ARM64 无桌面 `quark-web` 服务。 |

---

## 📸 界面预览

### 浅色 / 深色双工作台 · 文件夹真实大小 + 增强详情侧栏 + 实时传输胶囊

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/workspace-light.png" alt="浅色模式文件工作台与详情侧栏" />
      <div align="center"><sub>浅色工作台 · 顶栏「导入外链」、88VIP 资料卡、文件夹自动统计 & 详情抽屉</sub></div>
    </td>
    <td width="50%">
      <img src="docs/assets/workspace-dark.png" alt="深色模式文件工作台" />
      <div align="center"><sub>深色工作台 · 高对比度图标、实时传输胶囊与浮动批量操作条</sub></div>
    </td>
  </tr>
</table>

### 快传公测通道 · 外链免转存直下 · 离线 SVG 扫码 · 通道设置（v1.5 Beta）

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/fast-transfer.png" alt="快传通道与传输队列" />
      <div align="center"><sub>快传公测队列 · 逐任务展示「快传 / 已回退普通 / 普通」徽章，支持 VIP 一键切换</sub></div>
    </td>
    <td width="50%">
      <img src="docs/assets/share-import.png" alt="顶栏外链导入与免转存直连下载" />
      <div align="center"><sub>顶栏外链导入 · 自动解析分享链接与提取码，支持保存到网盘或免转存直下</sub></div>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/qr-login.png" alt="本地离线 SVG 扫码登录" />
      <div align="center"><sub>离线原生 SVG 扫码登录 · 纯本地矢量二维码（ISO 18004），扫码即就绪快传凭据</sub></div>
    </td>
    <td width="50%">
      <img src="docs/assets/settings-channel.png" alt="下载通道与并发设置" />
      <div align="center"><sub>传输设置页 · 快传优先 / 普通通道自由切换，并发与刷新策略灵活可调</sub></div>
    </td>
  </tr>
</table>

### 极简云工具 · 云解压 · 空间占用明细 · 轻量回收站

<table>
  <tr>
    <td width="50%">
      <img src="docs/assets/cloud-archive.png" alt="压缩包云解压与目录浏览" />
      <div align="center"><sub>压缩包云解压 · 支持在线多层目录浏览、密码解锁与可选独立悬浮窗</sub></div>
    </td>
    <td width="50%">
      <img src="docs/assets/storage-breakdown.png" alt="云盘空间占用分类明细" />
      <div align="center"><sub>空间占用明细 · 点击左下角空间卡片即时查看各分类容量与一键清理入口</sub></div>
    </td>
  </tr>
</table>

---

## 🚀 30 秒快速上手

### 1. 选择并下载官方预编译完整版

- 追求稳定首选：[**正式版 `v1.4.1`（Latest）**](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest)
- 体验快传通道与全面审计修复：[**公测版 `v1.5.0-beta.3`（Pre-release）**](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/tag/v1.5.0-beta.3)

| 平台 | 正式版 (`v1.4.1`) / 公测版 (`v1.5.0-beta.3`) 文件名模式 | 说明 |
|---|---|---|
| **Windows 10 / 11 (x64)** | `QuarkDriveLite-<ver>-Windows-x64-Setup.exe` | **安装版**（NSIS 轻量安装，支持中文向导、免管理员、干净卸载与一键升级） |
| **Windows 10 / 11 (x64)** | `QuarkDriveLite-<ver>-Windows-x64-Portable.zip` | **便携版**（UTF-8 编码兼容，解压即运行） |
| **macOS Apple Silicon (arm64)** | `QuarkDriveLite-<ver>-macOS-arm64.dmg` / `.zip` | M 系列 Mac，拖入「应用程序」即可使用，支持应用内一键原位升级 |
| **macOS Intel (x64)** | `QuarkDriveLite-<ver>-macOS-x64.zip` | Intel 芯片 Mac，解压后拖入「应用程序」即可使用 |
| **Linux x64（Debian / Ubuntu）** | `QuarkDriveLite-<ver>-Linux-x64.deb` | 运行 `sudo apt install ./QuarkDriveLite-<ver>-Linux-x64.deb` 安装 |
| **Linux x64（通用便携版）** | `QuarkDriveLite-<ver>-Linux-x64.AppImage` | `chmod +x` 赋权后直接运行 |
| **Linux x64（无桌面 Web 端）** | `QuarkDriveLite-<ver>-Linux-x64-Web.tar.gz` | 适用于服务器 / NAS：`tar -xzf ... && ./quark-web` 浏览器访问 |
| **Linux ARM64（无桌面 Web 端）** | `QuarkDriveLite-<ver>-Linux-arm64-Web.tar.gz` | 适用于树莓派 / ARM 服务器：`tar -xzf ... && ./quark-web` |

> 💡 **安装与校验说明**：
> - **完整性校验**：全部发行包随附 `SHA256SUMS.txt`；应用内一键升级内置 **Ed25519 数字签名 + SHA-256** 双重校验。
> - **应用内无感升级**：已开启更新服务的 `v1.3.7+` 客户端支持直接一键升级并自动清理旧包；从更早版本手动覆盖前请完全退出旧进程（macOS 按 `⌘Q`、Windows/Linux 从托盘菜单退出）。
> - **macOS 首次启动提示**：未签名预编译包若提示「无法验证开发者」，拖入「应用程序」后在终端执行一次即可：
>   ```sh
>   xattr -dr com.apple.quarantine "/Applications/QuarkDriveLite.app"
>   ```
> - Linux 桌面与无头运行依赖详见 [平台支持文档](docs/PLATFORM_SUPPORT.md)。

### 2. 日常高效操作

1. **扫码登录**：点击右上角「登录」（或设置页「扫码登录」），用手机夸克 App 扫描纯本地生成的矢量二维码即可完成登录并自动激活快传凭据；顶栏同步显示昵称、头像、88VIP/SVIP 等级与剩余空间入口。
2. **外链保存或免转存直接下载**：
   - 复制夸克分享口令后切回客户端，右下角**自动识别弹出「立即导入」**；或按 `⌘⇧V` / `Ctrl+Shift+V` 打开顶栏「导入外链」；
   - 选择所需文件或目录后，支持「**保存到网盘…**」或「**直接下载到本地**」。
3. **快传 / 普通通道随心切换**：
   - 在公测版中，所有任务默认尝试快传通道并自动兜底回退；若 VIP 账号觉普通通道更佳，在传输列表顶栏点击「**VIP 感觉慢？切回普通通道**」即可即时切换。
4. **整文件夹直传 & 云工具**：支持一键选取或拖拽整文件夹递归直传；选中压缩包可在线「**云解压**」；设置页可切换深浅主题、迁移资料目录、开启传输悬浮球或体验 AI 实验室。

---

## ⌨️ 常用快捷键

| 快捷键 | 功能 |
|---|---|
| `Ctrl + Shift + V`（macOS: `⌘ + ⇧ + V`） | 打开「导入外链」窗口 |
| `Ctrl + F`（macOS: `⌘ + F`） | 聚焦全盘文件搜索 |
| `Ctrl + Shift + N`（macOS: `⌘ + ⇧ + N`） | 在当前目录新建文件夹 |
| `Ctrl + I`（macOS: `⌘ + I`） | 开关右侧文件详情侧栏 |
| `Alt + ↑` / `Backspace` | 返回上一级目录（或退出搜索返回原目录） |
| `Alt + ←` / `Alt + →` / 鼠标侧键 | 目录浏览历史后退 / 前进 |
| `F2` / `Enter` | 重命名选中项 / 打开文件夹或下载文件 |
| `Ctrl + A`（macOS: `⌘ + A`） | 全选当前目录（自动加载全部分页） |
| `Delete`（macOS: `⌘ + Backspace`） | 删除选中项目至回收站 |
| `F5` / `Ctrl + R`（`⌘ + R`） | 刷新当前目录、账号资料与空间状态 |

---

## 🛡️ 核心架构与隐私承诺

- **本地加密、直连夸克官方接口**：Cookie、会话与外链临时凭据采用 **QCK2 AES-256-GCM** 加密保存于本机独立资料目录（不暴露给前端页面），全部网盘操作均由 Rust 内核直连官方 HTTPS 接口；外链直下完成后立即擦除临时分享凭据。
- **剪贴板严格本地只读**：剪贴板分享链接自动探测完全在本机内存完成（截断至 4 KiB），绝不上报剪贴板原文，可随时关闭。
- **作者服务器与零 PII 遥测（正式版默认关闭）**：由单一「连接作者服务器」开关控制——官方正式版默认完全关闭；官方 Beta 公测版为精准优化传输引擎质量固定启用零 PII 匿名诊断，严格排除文件名、目录路径、文件内容、文件 ID、直链、Cookie、Token、提取码、账号标识与客户端 IP。
- **公开源码零远端耦合**：从本公开仓库直接源码编译完全不含私有服务器地址或连服逻辑，默认纯本地运行。
- **AI 实验室（Beta · 默认关闭）**：内置对话与 MCP / Agent 本地网关默认隐藏且不启动，开启后默认只读并严格受授权目录白名单约束。

---

## 💬 交流群与反馈

- **夸克网盘项目交流群（QQ 群）**：**`1054152586`**（完全自愿加入，欢迎反馈使用体验、排查高速通道问题，或咨询专有核心引擎源码授权）
- **应用内反馈**：`设置 → 反馈`（支持提交与接收作者双端回复）
- **GitHub Issues**：[提交 Bug 或功能建议](https://github.com/xiaodianshiuwu/quark-drive-lite/issues)

---

## 🛠️ 从公开源码构建与自动化验证

环境要求：**Rust stable**、**Node.js ≥ 24** 及对应平台的 [Tauri 2 构建依赖](https://v2.tauri.app/start/prerequisites/)：

```sh
git clone https://github.com/xiaodianshiuwu/quark-drive-lite.git
cd quark-drive-lite
npm ci --ignore-scripts
npm start
```

> ⚠️ **公开源码构建边界说明**：
> - 从本公开仓库直接编译**无需作者服务器或闭源源码**，可完整运行登录、外链浏览与保存到网盘、目录管理、云工具、AI 实验室 / MCP、悬浮窗、队列持久化与全部公开自动化测试。
> - 专有高速与快传核心引擎不在本公开仓库内，公开构建默认使用 `crates/quark-transfer/src/engine_public.rs` 公开引擎适配器（`engineKind: "public-stub"`），触发传输时会提示需要专有引擎或自行接入实现。普通用户请直接下载 [**GitHub Releases 官方预编译完整版**](https://github.com/xiaodianshiuwu/quark-drive-lite/releases)。

常用开发与验证命令：

```sh
npm run check                  # JS 语法 / JSON 配置 + Rust workspace 静态检查
npm run test:rust              # Rust 公开工作区单元测试
npm test                       # 前端契约、外链/Beta UI 与无头 Chrome 全量 DOM 回归
node test/web-headless.test.js # Linux / 无桌面 quark-web 服务与访问隔离实测
npm run verify:native          # 原生 WebView 端到端冒烟验证
npm run verify:all             # 一键执行公开仓库标准全链路验证
npm run build                  # 构建当前平台公开源码版应用包
```

---

## 📚 进阶文档

- [开闭源授权架构与边界说明（LICENSING.md）](LICENSING.md)
- [官方预编译完整发行版使用许可（docs/OFFICIAL_RELEASE_EULA.md）](docs/OFFICIAL_RELEASE_EULA.md)
- [第三方开源组件与许可清单（THIRD_PARTY_LICENSES.md）](THIRD_PARTY_LICENSES.md)
- [参与贡献指南（CONTRIBUTING.md）](CONTRIBUTING.md) · [贡献者许可协议（CLA.md）](CLA.md)
- [完整更新日志（CHANGELOG.md）](CHANGELOG.md)
- [平台支持与 Linux / Web 运行指南（docs/PLATFORM_SUPPORT.md）](docs/PLATFORM_SUPPORT.md)
- [夸克接口取证与实测笔记（docs/API_NOTES.md）](docs/API_NOTES.md)
- [Tauri 2 + Rust 架构说明（docs/TAURI_ARCHITECTURE.md）](docs/TAURI_ARCHITECTURE.md)
- [渲染层桥接契约（docs/IPC_CONTRACT.md）](docs/IPC_CONTRACT.md)
- [Windows 实机验收清单（docs/WINDOWS_QA_CHECKLIST.md）](docs/WINDOWS_QA_CHECKLIST.md)

---

## 📄 开源范围、核心引擎申请与许可说明

- **公开仓库代码**：除专有核心自研引擎、原有私有组件及第三方独立授权依赖外，本公开仓库全部项目自有代码统一遵循 **[GNU AGPL-3.0-only](LICENSE)** 许可证。
- **专有核心自研引擎**：高速与快传下载/上传核心实现、动态并发调度与自愈调优采用独立专有许可闭源保留；有实际学习、研究、审计或二次开发需求的开发者欢迎通过 [GitHub Issues](https://github.com/xiaodianshiuwu/quark-drive-lite/issues) 或 QQ 群 **`1054152586`** 联系作者申请源码访问（人工审核并单独授权，不自动涵盖原有私有服务器与安全防护组件）。
- **官方预编译完整发行版**：由作者基于单一/双重授权合法组合公开主体、专有核心引擎与官方私有组件编译发布，遵循 [`docs/OFFICIAL_RELEASE_EULA.md`](docs/OFFICIAL_RELEASE_EULA.md)，**不作为纯开源软件分发**。
- **历史版本说明**：`v1.3.6` 及之前历史版本已授予的 MIT 许可不可追溯撤销，旧版 Release 仅供查阅历史变更记录。

如果觉得顺手轻量，欢迎点一个 **Star ⭐** 支持（也感谢 `@HuskeyDev` 等社区贡献者的提交）！
