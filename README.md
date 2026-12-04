<div align="center">

<img src="docs/assets/app-icon.png" alt="夸克网盘极简版图标" width="96" height="96" />

# 夸克网盘极简版 · Quark Drive Lite

**极致轻量、高速直连、无后台驻留的夸克网盘跨平台客户端**  
基于 **Tauri 2 + Rust** 原生内核 · Windows / macOS / Linux 桌面 + Linux 无桌面 Web 端

[![Release](https://img.shields.io/github/v/release/xiaodianshiuwu/quark-drive-lite?style=flat-square&color=2F66F6&label=正式版)](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest)
[![Platform](https://img.shields.io/badge/支持平台-Win%20x64%20%7C%20macOS%20arm64%2Fx64%20%7C%20Linux%20%26%20Web-0ea5e9?style=flat-square)](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest)
[![Stack](https://img.shields.io/badge/架构-Tauri%202%20%2B%20Rust-f97316?style=flat-square)](#核心架构与隐私承诺)
[![Privacy](https://img.shields.io/badge/默认隐私-严格零外传-10b981?style=flat-square)](#核心架构与隐私承诺)
[![QQ Group](https://img.shields.io/badge/QQ交流群-1054152586-12B7F5?style=flat-square)](#-交流群与反馈)
[![License](https://img.shields.io/badge/License-AGPL--3.0--only-2563eb?style=flat-square)](LICENSE)

[**立即下载官方完整版**](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest) · [**30 秒上手**](#-30-秒快速上手) · [**界面预览**](#-界面预览) · [**开源与授权说明**](#-开源范围核心引擎申请与许可说明) · [**交流反馈**](#-交流群与反馈) · [**更新日志**](CHANGELOG.md)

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

## ✨ 为什么选择夸克网盘极简版？

告别臃肿 Electron、广告弹窗与退出后仍常驻系统的多进程。**夸克网盘极简版**用原生 Rust + 系统 WebView 从零重构，专注把「浏览、高速大文件/海量目录传输、常用云工具」做到顺滑、克制、零打扰：

| 体验维度 | 夸克网盘极简版 |
|---|---|
| **极致轻量 · 退出即释** | **Tauri 2 + Rust** 原生编译（Fat LTO + 原生 TLS），桌面安装包仅 **~3–5 MB**，冷启动毫秒级；退出窗口即彻底释放全部进程，支持在设置中自由切换并迁移本机加密资料目录 |
| **大文件 & 海量目录引擎**<sub>（官方完整版内置）</sub> | 支持**整文件夹一键选取或拖入**（取消万级文件上限，同层目录并发建树 + 逐层流式开传）、**单文件放宽至 256 MiB 分片 + 单遍全盘哈希 + 自适应 900s PUT 超时**、**`>20 GiB` 超大文件 32 MiB 分片下载**；内置 HTTP/1.1 并发连接预算、慢节点单飞自动切换、重试尖峰实时 AIMD 降档、`<=4 MiB` 小文件内存断点与普通用户防风暴限流 |
| **全平台桌面 + Linux 无桌面 Web** | 覆盖 Windows（NSIS 安装 / UTF-8 便携 ZIP）、macOS（Apple Silicon / Intel）、Linux（`.deb` / AppImage），并提供原生 **Linux x64 / ARM64 无头 `quark-web`** 服务，NAS / VPS 上一行命令即可通过浏览器使用全套功能与完整高速引擎；桌面三端支持 **Ed25519 + SHA-256 双重验签一键更新** |
| **完整账号与文件工作台** | **准确识别昵称、HTTPS 内联头像与 88VIP / SVIP 会员等级**；支持列表/网格双视图虚拟滚动、跨分页一键全选（0px 无跳动悬浮操作胶囊）、深层面包屑导航、文件夹真实大小回填、**网盘空间占用分类明细**、**压缩包云解压与在线钻取浏览**、历史版本恢复，以及新建文件夹 / 回收站云端最终一致性自动校对刷新 |
| **可选悬浮窗 · 中文清晰报错** | 内置「极简传输悬浮球」与「云解压悬浮窗」（均**默认关闭、零额外内存**）；全链路云端与本地 IO 错误均准确映射为可操作的中文提示，远离晦涩报错 |

---

## 💬 交流群与反馈

- **夸克网盘项目交流群（QQ 群）**：**`1054152586`**（完全自愿加入，欢迎反馈使用问题、讨论传输体验、提出功能建议，或咨询专有核心引擎源码授权）
- **应用内反馈**：`设置 → 反馈`（或右上角联系入口）支持提交与接收作者双端回复
- **GitHub Issues**：[提交 Bug 或功能建议](https://github.com/xiaodianshiuwu/quark-drive-lite/issues)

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

前往 [**GitHub Releases（最新版）**](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest) 选择对应系统安装包：

| 平台 | 安装包文件 | 说明 |
|---|---|---|
| **Windows 10 / 11 (x64)** | `QuarkDriveLite-<ver>-Windows-x64-Setup.exe` | **安装版**（NSIS LZMA 轻量压缩，支持简中/英文、免管理员安装、干净卸载、应用内一键更新） |
| **Windows 10 / 11 (x64)** | `QuarkDriveLite-<ver>-Windows-x64-Portable.zip` | **便携版**（UTF-8 编码兼容，解压即运行） |
| **macOS Apple Silicon (arm64)** | `QuarkDriveLite-<ver>-macOS-arm64.dmg` / `.zip` | M 系列 Mac，安装或解压拖入「应用程序」，支持应用内原位更新 |
| **macOS Intel (x64)** | `QuarkDriveLite-<ver>-macOS-x64.zip` | Intel 芯片 Mac，解压后拖入「应用程序」即可使用 |
| **Linux x64（Debian / Ubuntu）** | `QuarkDriveLite-<ver>-Linux-x64.deb` | 运行 `sudo apt install ./QuarkDriveLite-<ver>-Linux-x64.deb` 安装 |
| **Linux x64（通用便携版）** | `QuarkDriveLite-<ver>-Linux-x64.AppImage` | `chmod +x` 后直接运行，支持应用内原位替换升级 |
| **Linux x64（无桌面 Web 端）** | `QuarkDriveLite-<ver>-Linux-x64-Web.tar.gz` | 适用于服务器/NAS：`tar -xzf ... && ./quark-web`，浏览器凭访问密钥访问 |
| **Linux ARM64（无桌面 Web 端）** | `QuarkDriveLite-<ver>-Linux-arm64-Web.tar.gz` | 适用于树莓派/ARM 服务器：`tar -xzf ... && ./quark-web` |

> 💡 **安装与校验说明**：
> - **官方完整版 vs 公开源码构建**：GitHub Releases 发布的预编译包为完整功能版（含专有高速传输引擎及可选在线更新/反馈服务），遵循 [`docs/OFFICIAL_RELEASE_EULA.md`](docs/OFFICIAL_RELEASE_EULA.md)，并非纯开源软件。
> - **跨平台原位升级**：`v1.3.7` 及之后版本内置平滑接替，升级重启更稳；如从更早版本手动替换安装，请先完全退出旧进程（macOS 按 `⌘Q`、Windows/Linux 从托盘菜单退出）。
> - **完整性校验**：全部发行包随附 `SHA256SUMS.txt`；应用内在线更新内置 **Ed25519 数字签名 + SHA-256** 双重校验。
> - **macOS 首次启动提示**：未签名预编译包若提示「无法验证开发者」，拖入「应用程序」目录后在终端执行一次即可：
>   ```sh
>   xattr -dr com.apple.quarantine "/Applications/QuarkDriveLite.app"
>   ```
> - Linux 桌面与无头运行依赖详见 [平台支持文档](docs/PLATFORM_SUPPORT.md)。

### 2. 日常高效操作

1. **登录夸克账号**：点击右上角「登录」，在独立原生窗口完成扫码或账号登录；顶栏与侧栏自动显示昵称、头像、88VIP/SVIP 会员标识与实时可用空间。
2. **文件与文件夹传输**：
   - **双击**文件夹秒进、**双击**文件直接下载；点击左下角空间卡片可随时查看**网盘空间占用分布**；
   - **整文件夹上传**：顶部「上传文件夹」按钮、空白处右键或**直接拖入整个/多个文件夹**即可自动递归建树并流式上传（支持数万级海量小文件与 3 GiB+ 单体大文件）；
   - **压缩包云解压**：单选任意压缩包，底部悬浮胶囊直接出现「**云解压**」，支持在线钻取目录、输密码与按需提取。
3. **按需开启扩展功能**：在 `设置` 中可分别开关「极简传输悬浮球」「云解压悬浮窗」「连接作者服务器（更新/公告/反馈/脱敏诊断）」「AI 实验室」或调整「资料保存位置」。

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
| `Ctrl + A`（macOS: `⌘ + A`） | 全选当前目录（大目录自动拉取全部分页） |
| `Esc` | 取消当前选中 / 关闭弹窗 |
| `Delete`（macOS: `⌘ + Backspace`） | 删除选中项目至回收站 |
| `F5` / `Ctrl + R`（`⌘ + R`） | 刷新当前目录与剩余空间 |

---

## 🛡️ 核心架构与隐私承诺

- **本地加密、直连夸克官方接口**：登录 Cookie 通过 **QCK2 AES-256-GCM** 加密保存在本机独立资料目录（不暴露给前端页面），全部网盘请求均由 Rust 内核直连夸克官方 HTTPS 接口，无中转代理、不绕过官方权益规则。
- **作者服务器与脱敏诊断（正式版默认关闭）**：桌面端与 Web 端统一由单一「连接作者服务器」开关控制（官方正式版默认关闭，需手动开启后才启用在线更新、公告、反馈及脱敏运行/性能/传输诊断；官方 Beta 固定启用脱敏遥测用于版本质量验证）。全部遥测**严格排除**文件内容、文件名、本地路径、文件 ID、下载直链、Cookie、Token、账号标识与客户端 IP。
- **纯公开源码构建零远端耦合**：从本公开仓库直接源码编译时完全不含任何私有服务器地址或连服代码，默认即为纯粹本地离线模式。
- **AI 实验室（Beta · 默认关闭）**：内置对话与 MCP / Agent 本地网关默认隐藏且不启动，需在 `设置 → AI 实验室` 手动开启，默认只读且严格受目录白名单约束。
- **独立资料目录**（支持在设置中平滑迁移）：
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

> ⚠️ **公开源码构建边界说明**：
> - 从本公开仓库直接编译**无需作者服务器或闭源源码**，可完整运行登录、文件浏览、搜索、管理、云工具、AI 实验室 / MCP、悬浮窗、队列持久化与全套公开自动化测试。
> - 专有高速传输引擎不在本公开仓库内，公开构建默认使用 `crates/quark-transfer/src/engine_public.rs` 公开引擎适配器（`engineKind: "public-stub"`），触发下载/上传时会提示需要专有引擎或自行接入实现。普通用户请直接下载 [GitHub Releases 官方完整版](https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest)。

常用开发与验证命令：

```sh
npm run check               # JS 语法 / JSON 配置 + Rust workspace 静态检查
npm run test:rust           # Rust 公开工作区单测（170+ 项）
npm test                    # 前端契约、AI 门控与无头 Chrome 全量 DOM 回归（74 项）
node test/web-headless.test.js # Linux / 无桌面 quark-web 服务与访问隔离实测
npm run verify:native       # 原生 WebView 端到端冒烟验证（32 项）
npm run verify:all          # 一键执行公开仓库标准全链路验证
npm run build               # 构建当前平台公开源码版应用包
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

- **公开仓库代码**：除专有核心自研引擎、原有私有组件及第三方独立授权依赖外，本公开仓库全部项目自有代码统一遵循 **[GNU AGPL-3.0-only](LICENSE)** 许可证（不附带额外非商业限制，亦不将接口/SDK 拆分为其他协议）。
- **专有核心自研引擎**：高速下载/上传核心实现、动态并发调度与自愈调优采用独立专有许可闭源保留；有实际学习、研究、审计或二次开发需求的开发者欢迎通过 [GitHub Issues](https://github.com/xiaodianshiuwu/quark-drive-lite/issues) 或 QQ 群 **`1054152586`** 联系作者申请源码访问（人工审核并单独授权，不自动涵盖原有私有服务器与安全防护组件）。
- **官方预编译完整发行版**：由作者基于单一/双重授权合法组合公开主体、专有核心引擎与官方私有组件编译发布，遵循 [`docs/OFFICIAL_RELEASE_EULA.md`](docs/OFFICIAL_RELEASE_EULA.md)，**不作为纯开源软件分发**。
- **历史版本说明**：`v1.3.6` 及之前历史版本已授予的 MIT 许可不可追溯撤销，旧版 Release 仅供查阅历史变更记录。

如果觉得顺手轻量，欢迎点一个 **Star ⭐** 支持，也欢迎加入 QQ 群 **`1054152586`** 一起交流反馈！
