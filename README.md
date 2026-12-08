<div align="center">

<img src="docs/assets/app-icon.png" alt="夸克网盘极简版图标" width="96" height="96" />

# 夸克网盘极简版 · Quark Drive Lite

**极致轻量、高速直连、干净克制的夸克网盘跨平台客户端**  
基于 **Tauri 2 + Rust** 原生内核 · Windows / macOS / Linux 桌面 + Linux 无桌面 Web 端

[![Release](https://img.shields.io/github/v/release/xiaodianshiuwu/quark-drive-lite?style=flat-square&color=2F66F6&label=v1.4.1%20%E6%AD%A3%E5%BC%8F%E7%89%88)](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest)
[![Platform](https://img.shields.io/badge/支持平台-Win%20x64%20%7C%20macOS%20arm64%2Fx64%20%7C%20Linux%20%26%20Web-0ea5e9?style=flat-square)](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest)
[![Stack](https://img.shields.io/badge/架构-Tauri%202%20%2B%20Rust-f97316?style=flat-square)](#%EF%B8%8F-核心架构与隐私承诺)
[![Privacy](https://img.shields.io/badge/默认隐私-严格零外传-10b981?style=flat-square)](#%EF%B8%8F-核心架构与隐私承诺)
[![QQ Group](https://img.shields.io/badge/QQ交流群-1054152586-12B7F5?style=flat-square)](#-交流群与反馈)
[![License](https://img.shields.io/badge/License-AGPL--3.0--only-2563eb?style=flat-square)](LICENSE)

[**立即下载官方完整版**](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest) · [**v1.4.1 核心亮点**](#-v141-核心亮点) · [**30 秒上手**](#-30-秒快速上手) · [**界面预览**](#-界面预览) · [**开源与授权说明**](#-开源范围核心引擎申请与许可说明) · [**更新日志**](CHANGELOG.md)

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

## 🌟 v1.4.1 核心亮点

告别臃肿客户端、广告弹窗与后台驻留进程。**v1.4.1** 在 `v1.4.0`「外链导入 / 免转存高速直下」基础上进一步结合大规模生产实测打磨性能与稳定性：新增**小文件快车道并发、批量取链缓存与 0 字节秒出、千级任务队列节流渲染、HTTP Range 断点续传更新器**与全平台一致性优化：

| 核心能力 | 说明与实际体验 |
|---|---|
| **🌐 顶栏外链导入 & 免转存直接下载** | 顶部工具栏一键打开「**导入外链**」（快捷键 `⌘⇧V` / `Ctrl+Shift+V`），支持粘贴分享文本或口令自动拆解 `pan.quark.cn/s/...` 与提取码、查看分享者头像/昵称、面包屑钻取子目录与批量勾选；同时提供**「保存到网盘…」**与**「直接下载到本地」**（免转存、不占个人网盘容量，直接调用高速分片直下与整目录递归保留层级；若资源受限还支持一键回落转存）。 |
| **📋 本地剪贴板自动识别** | **默认开启（纯本地检测，绝不上传剪贴板原文）**：切回客户端窗口时自动探测剪贴板中的夸克分享链接与提取码，在右下角弹出轻量动作卡片一键直达导入，同一链接关闭或忽略后绝不重复打扰；可在 `设置` 中随时关闭。 |
| **⚡ 整文件夹直传 & 超大文件自适应引擎**<sub>（官方完整版内置）</sub> | 支持**整文件夹一键上传与拖拽**（取消万级硬上限，同层并发建树 + 逐层流式开传）、**64 KiB–256 MiB 动态分片 + 单遍全盘哈希 + 自适应 900s PUT 超时**、**`>20 GiB` 超大文件 32 MiB 分片下载**；内置**`< 2 MiB` 小文件最高 8 并发快车道、批量取链缓存、0 字节本地直出、累计卡顿强制换线**、暂停/取消优先中断后台写入与普通用户防限流保护。 |
| **👤 账号资料 · 88VIP · 空间占用明细** | 准确获取昵称、HTTPS 内联头像与 **88VIP / SVIP** 会员等级；点击左下角空间卡片即时查看各类来源占用占比明细；支持在线**压缩包云解压**、历史版本恢复、**独立回收站**与目录操作云端最终一致性自动校对刷新。 |
| **🖥️ 跨平台原生桌面 + Linux 无桌面 Web** | 覆盖 Windows（NSIS 安装版 / UTF-8 便携版）、macOS（Apple Silicon / Intel）、Linux（`.deb` / AppImage），并随版本发布 **Linux x64 / ARM64 无头 `quark-web`** 服务（同样完整支持外链导入、直接下载与高速引擎）；三端桌面支持 **Ed25519 + SHA-256** 双重验签一键原位升级。 |

---

## 📸 界面预览

### 浅色 / 深色双主题 · 文件夹真实大小统计 + 详情侧栏 + 实时传输胶囊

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
      <div align="center"><sub>压缩包云解压 · 支持在线目录浏览、密码解锁与可选独立悬浮窗</sub></div>
    </td>
    <td width="50%">
      <img src="docs/assets/storage-breakdown.png" alt="云盘空间占用分类明细" />
      <div align="center"><sub>空间占用明细 · 点击左下角空间卡片查看各来源分类占比</sub></div>
    </td>
  </tr>
  <tr>
    <td width="50%">
      <img src="docs/assets/recycle-bin.png" alt="轻量回收站视图" />
      <div align="center"><sub>轻量回收站 · 原路径与保留天数一目了然，删除后自动同步</sub></div>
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

前往 [**GitHub Releases（最新版 v1.4.1）**](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest) 选择对应系统安装包：

| 平台 | 安装包文件 | 说明 |
|---|---|---|
| **Windows 10 / 11 (x64)** | `QuarkDriveLite-1.4.1-Windows-x64-Setup.exe` | **安装版**（NSIS LZMA 轻量安装，支持简中/英文、免管理员、干净卸载与一键升级） |
| **Windows 10 / 11 (x64)** | `QuarkDriveLite-1.4.1-Windows-x64-Portable.zip` | **便携版**（UTF-8 编码兼容，解压即运行） |
| **macOS Apple Silicon (arm64)** | `QuarkDriveLite-1.4.1-macOS-arm64.dmg` / `.zip` | M 系列 Mac，安装或解压拖入「应用程序」，支持应用内原位升级 |
| **macOS Intel (x64)** | `QuarkDriveLite-1.4.1-macOS-x64.zip` | Intel 芯片 Mac，解压后拖入「应用程序」即可使用 |
| **Linux x64（Debian / Ubuntu）** | `QuarkDriveLite-1.4.1-Linux-x64.deb` | 运行 `sudo apt install ./QuarkDriveLite-1.4.1-Linux-x64.deb` 安装 |
| **Linux x64（通用便携版）** | `QuarkDriveLite-1.4.1-Linux-x64.AppImage` | `chmod +x` 赋权后直接运行，支持应用内原位升级 |
| **Linux x64（无桌面 Web 端）** | `QuarkDriveLite-1.4.1-Linux-x64-Web.tar.gz` | 适用于服务器/NAS：`tar -xzf ... && ./quark-web`，浏览器凭访问密钥访问 |
| **Linux ARM64（无桌面 Web 端）** | `QuarkDriveLite-1.4.1-Linux-arm64-Web.tar.gz` | 适用于树莓派/ARM 服务器：`tar -xzf ... && ./quark-web` |

> 💡 **安装与校验说明**：
> - **完整性校验**：全部发行包随附 `SHA256SUMS.txt`；应用内一键升级内置 **Ed25519 数字签名 + SHA-256** 双重校验。
> - **跨平台原位升级**：已开启更新服务的 `v1.3.7+` 客户端可直接应用内一键更新并清理旧包；从更早版本手动替换安装前请完全退出旧进程（macOS 按 `⌘Q`、Windows/Linux 从托盘菜单退出）。
> - **macOS 首次启动提示**：未签名预编译包若提示「无法验证开发者」，拖入「应用程序」目录后执行一次即可：
>   ```sh
>   xattr -dr com.apple.quarantine "/Applications/QuarkDriveLite.app"
>   ```
> - Linux 桌面与无头运行依赖详见 [平台支持文档](docs/PLATFORM_SUPPORT.md)。

### 2. 日常高效操作

1. **扫码登录**：点击右上角「登录」，在独立原生窗口完成登录；顶栏自动显示昵称、头像、88VIP/SVIP 标识，侧栏实时显示剩余空间与分类占比入口。
2. **外链极速保存或直接下载**：
   - 浏览器/微信复制夸克分享口令后切回窗口，右下角**自动识别弹出「立即导入」卡片**；或直接点击顶栏「**导入外链**」（`⌘⇧V` / `Ctrl+Shift+V`）；
   - 选好文件或文件夹后，既可「**保存到网盘…**」，也可选择「**直接下载到本地**」免转存直连高速下载！
3. **传文件、云解压与实验室**：
   - **双击**文件夹进入、**双击**文件高速下载；**整文件夹**支持一键选取或直接拖入窗口递归上传；
   - 选中任意 `.zip/.rar/.7z` 等压缩包，底部操作条即可使用「**云解压**」；
   - 设置中可自由切换深浅主题、资料目录迁移、传输悬浮球/云解压悬浮窗，以及按需开启「连接作者服务器」或「AI 实验室（Beta）」。

---

## ⌨️ 常用快捷键

| 快捷键 | 功能 |
|---|---|
| `Ctrl + Shift + V`（macOS: `⌘ + ⇧ + V`） | 打开「导入外链」窗口 |
| `Ctrl + F`（macOS: `⌘ + F`） | 聚焦全盘文件搜索 |
| `Ctrl + Shift + N`（macOS: `⌘ + ⇧ + N`） | 在当前目录新建文件夹 |
| `Ctrl + I`（macOS: `⌘ + I`） | 开关右侧文件详情抽屉 |
| `Alt + ↑` / `Backspace` | 返回上一级目录（或退出搜索返回原目录） |
| `Alt + ←` / `Alt + →` / 鼠标侧键 | 目录浏览历史后退 / 前进 |
| `F2` / `Enter` | 重命名选中项 / 打开文件夹或下载文件 |
| `Ctrl + A`（macOS: `⌘ + A`） | 全选当前目录（自动拉取全部分页） |
| `Delete`（macOS: `⌘ + Backspace`） | 删除选中项目至回收站 |
| `F5` / `Ctrl + R`（`⌘ + R`） | 刷新当前目录、账号资料与空间状态 |

---

## 🛡️ 核心架构与隐私承诺

- **本地加密、直连夸克官方接口**：Cookie、会话与外链直下临时凭据通过 **QCK2 AES-256-GCM** 加密保存在本机独立资料目录（不暴露给前端页面），全部网盘请求均由 Rust 内核直连夸克官方 HTTPS 接口；外链下载任务完成后立即清除本地分享凭据。
- **剪贴板严格本地只读**：剪贴板分享链接自动检测完全在本地完成（截断至 4 KiB），绝不上报剪贴板原文；可随时在设置中关闭。
- **作者服务器与脱敏诊断（正式版默认关闭）**：桌面端与 Web 端统一由单一「连接作者服务器」开关控制（官方正式版默认关闭；仅官方 Beta 为质量验证固定开启遥测）。所有统计均严格排除文件内容、文件名、本地路径、文件 ID、直链、Cookie、Token、提取码、账号标识与客户端 IP。
- **纯公开源码构建零远端耦合**：从本公开仓库直接源码编译时完全不含任何私有服务器地址或连服代码，默认即为纯粹本地离线模式。
- **AI 实验室（Beta · 默认关闭）**：内置对话与 MCP / Agent 本地网关默认隐藏且不启动，需在 `设置 → AI 实验室` 手动开启，默认只读且严格受目录白名单约束。

---

## 💬 交流群与反馈

- **夸克网盘项目交流群（QQ 群）**：**`1054152586`**（完全自愿加入，欢迎反馈问题、讨论传输体验、建议新功能，或咨询专有核心引擎源码授权）
- **应用内反馈**：`设置 → 反馈`（开启「连接作者服务器」后支持提交与接收作者双端回复）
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
> - 从本公开仓库直接编译**无需作者服务器或闭源源码**，可完整运行登录、外链浏览与保存到网盘、本地目录管理、云工具、AI 实验室 / MCP、悬浮窗、队列持久化与全套公开自动化测试。
> - 专有高速传输引擎不在本公开仓库内，公开构建默认使用 `crates/quark-transfer/src/engine_public.rs` 公开引擎适配器（`engineKind: "public-stub"`），触发下载/上传时会提示需要专有引擎或自行接入实现。普通用户请直接下载 [GitHub Releases 官方完整版](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest)。

常用开发与验证命令：

```sh
npm run check                 # JS 语法 / JSON 配置 + Rust workspace 静态检查
npm run test:rust             # Rust 公开工作区单测
npm test                      # 前端契约、外链 UI 与无头 Chrome 全量 DOM 回归
node test/web-headless.test.js # Linux / 无桌面 quark-web 服务与访问隔离实测
npm run verify:native         # 原生 WebView 端到端冒烟验证
npm run verify:all            # 一键执行公开仓库标准全链路验证
npm run build                 # 构建当前平台公开源码版应用包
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
- **专有核心自研引擎**：高速下载/上传核心实现、动态并发调度与自愈调优采用独立专有许可闭源保留；有实际学习、研究、审计或二次开发需求的开发者欢迎通过 [GitHub Issues](https://github.com/xiaodianshiuwu/quark-drive-lite/issues) 或 QQ 群 **`1054152586`** 联系作者申请源码访问（人工审核并单独授权，不自动涵盖原有私有服务器与安全防护组件）。
- **官方预编译完整发行版**：由作者基于单一/双重授权合法组合公开主体、专有核心引擎与官方私有组件编译发布，遵循 [`docs/OFFICIAL_RELEASE_EULA.md`](docs/OFFICIAL_RELEASE_EULA.md)，**不作为纯开源软件分发**。
- **历史版本说明**：`v1.3.6` 及之前历史版本已授予的 MIT 许可不可追溯撤销，旧版 Release 仅供查阅历史变更记录。

如果觉得顺手轻量，欢迎点一个 **Star ⭐** 支持（也感谢 `@HuskeyDev` 等社区贡献者的提交）！
