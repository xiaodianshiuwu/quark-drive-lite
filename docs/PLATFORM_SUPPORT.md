# 当前 Tauri 平台与构建状态

本页记录 Tauri 2 / Rust 客户端的平台支持。历史验收记录保留在各节，具体版本的验证范围以该版本的发布记录为准。

| 平台 | 产品目标 | 本轮证据 |
|---|---|---|
| macOS Apple Silicon (arm64) | 原生桌面、系统 WebView、应用包 | 以本轮独立审计报告为准：自动化、隐藏原生 WebView 与受控云端测试分别记录 |
| Windows 10/11 x64 | 原生桌面、WebView2、高速并发传输、本机 Agent 命名管道 | 已在真实 Windows 11 家庭版 24H2（Build 26100，x64，WebView2 `157.0.4341.60`）完成实机验证：154/154 原生 Rust 测试（含 Windows `seek_write` 并发传输、`\\.\pipe\...` 命名管道网关与跨语言 Hub E2E）、65/65 Chrome/Node 前端测试、27/27 Edge WebView2 原生冒烟、SHA256 核验、中文空格路径便携版启动/单实例锁/真机截图/零残留退出，以及 NSIS 当前用户静默安装/启动/卸载清理；真机真实账号扫码登录与云端大文件传输入库见 [WINDOWS_QA_CHECKLIST.md](WINDOWS_QA_CHECKLIST.md) |
| Linux x64 | DEB、RPM、AppImage、WebKitGTK 4.1 与 Unix socket | Ubuntu 22.04 x64 原生构建。Rust 159 项、前端 66 项。X11 原生桌面 36 项检查通过，覆盖文件与目录选择、确认框、Thunar 文件选中、原生拖拽及关闭登录窗口。Weston 无头 Wayland 的 WebKitGTK 冒烟 30 项通过，另在隔离 Weston 桌面上实测选目录并写入下载设置。 |
| macOS Intel x64 | 应用 ZIP、WKWebView 与 Unix socket | macOS 15 Intel 原生构建。Rust 159 项、前端 66 项、WKWebView 冒烟 29 项全部通过。ZIP 解包、x86_64 架构、本地签名和启动通过。 |
| Windows ARM64 | | 未验证 |

M1、M2、M3、M4、M5、M6 等 Apple Silicon Mac 使用同一个 arm64 安装包。 英文文件名的 ZIP 已在 M5 上验证解包、签名与启动。

`src-tauri/tauri.conf.json` 配置的 macOS 最低版本为 11.0；这是一项构建配置，不代表已在该版本实测。现有 CI 配置见 `.github/workflows/p0-compatibility.yml`；配置文件存在不能证明当前代码的 CI 已运行。

[Linux 桌面补充验收和打包记录](https://github.com/xiaodianshiuwu/quark-drive-lite/actions/runs/45178218642) · [首次补包记录](https://github.com/xiaodianshiuwu/quark-drive-lite/actions/runs/45166907866)。

## 原生组件语言

文件选择器、确认框、启动提示和原生菜单按系统的首选显示语言。系统提供的按钮、侧栏与文件管理器使用所在系统的翻译。应用自己写的原生提示和标题提供简体中文、繁体中文、英语、日语、韩语、法语、德语和西班牙语，按系统语言顺序选用已有译文，最后回退到英语。第三方网页和文件管理器自身的语言设置由其运行环境决定。

## Linux 安装包与最低运行库要求

所有 Linux 正式发行包均由 `scripts/verify-linux-compat.mjs` 在发布前执行阻断式 ABI/符号/闭环审计，并在容器矩阵中以非 root 用户、中文空格路径实测启动；任何产物未达声明基线将阻止发布。

| 发行包 | 目标架构 | 最低内核 / 运行库要求 | 依赖说明与适用系统 |
|---|---|---|---|
| `QuarkDriveLite-<ver>-Linux-x64-Web.tar.gz` | `x86_64` | Linux 内核 ≥ 3.15（支持 `renameat2`）；**零 glibc / libstdc++ / GTK 依赖** | `musl` 全静态链接（`PT_INTERP: none`、`DT_NEEDED: 0`），内嵌 `webpki-roots` + 系统 `native-roots` 双 TLS 根证书；已在 Alpine、Ubuntu、Debian、Rocky、AlmaLinux、Fedora 容器中验证启动 |
| `QuarkDriveLite-<ver>-Linux-arm64-Web.tar.gz` | `aarch64` | Linux 内核 ≥ 3.15（支持 `renameat2`）；**零 glibc / libstdc++ / GTK 依赖** | `musl` 全静态链接（`PT_INTERP: none`、`DT_NEEDED: 0`），内嵌 `webpki-roots` + 系统 `native-roots` 双 TLS 根证书；可在 ARM64 Linux 服务器上使用，设备适配情况仍需实机确认 |
| `QuarkDriveLite-<ver>-Linux-x64.AppImage` | `x86_64` | Linux 内核 ≥ 3.2；**`glibc ≥ 2.28`**（无需系统 `libwebkit2gtk-4.1` 或 `GLIBCXX_3.4.30`） | **通用双模式智能加载器**（约 123.8 MiB）：现代系统（`glibc ≥ 2.35`、`GLIBCXX_3.4.30` 且具备 `libwayland-client.so.0`）走原生 GPU 加速；旧系统自动切换内置隔离兼容运行时（Ubuntu 22.04 `libc`/`libstdc++`、Mesa `llvmpipe`/`swrast` 软件渲染、并保留 `bwrap` WebKitGTK 沙箱），银河麒麟 V10 SP1 与统信 UOS 20 的结果仅来自同代 glibc 环境，仍待真机复核 |
| `QuarkDriveLite-<ver>-Linux-x64.deb` | `x86_64` | **`glibc ≥ 2.34`**；`libwebkit2gtk-4.1-0`、`libgtk-3-0` | 仅声明真实 ABI 依赖（无 `GLIBCXX` 依赖）；适用于 Ubuntu 22.04+、Debian 12/13。旧系统（Ubuntu 20.04 / Debian 10–11 / 麒麟 V10 SP1 / UOS 20）请使用通用 AppImage 或静态 musl Web |
| `QuarkDriveLite-<ver>-Linux-x64.rpm` | `x86_64` | **`glibc ≥ 2.34`**；`webkit2gtk4.1`、`gtk3` | 仅声明真实 ABI 依赖（无 `GLIBCXX` 依赖）；适用于 Fedora 36+/41。**Rocky Linux / AlmaLinux / RHEL 8–9 官方及 CRB+EPEL 均未提供 `webkit2gtk4.1`（仅有 4.0），请改用通用 AppImage 或静态 musl Web** |

### 常用安装与排障参数

- DEB：`sudo apt install ./QuarkDriveLite-<ver>-Linux-x64.deb`（旧版覆盖可加 `--reinstall`）。
- RPM：`sudo dnf install ./QuarkDriveLite-<ver>-Linux-x64.rpm`。
- AppImage：`chmod +x ./QuarkDriveLite-<ver>-Linux-x64.AppImage` 后直接运行；缺少 FUSE 2 时可追加 `--appimage-extract-and-run`；需要强制启用内置隔离兼容运行时排查显卡/渲染问题时可设置 `QDL_FORCE_COMPAT_LOADER=1`。
- AppImage 启动外部浏览器、文件管理器、`notify-send` 或更新脚本时会自动剥离所有 `APPDIR` / `LD_LIBRARY_PATH` / `GTK_*` / `GIO_*` / `MESA` / `WEBKIT_*` 兼容环境变量，避免污染宿主进程。
- 原生 Wayland 与 X11 由 GTK 自动选择；如遇特殊驱动问题可使用 `--linux-software-rendering` 或 `--linux-x11` 参数。
- 文件、目录选择和确认均使用 GTK 原生对话框，桌面可使用 XDG 门户；支持 `org.freedesktop.FileManager1` 的文件管理器会选中文件，其他桌面会打开所在目录。
- 构建与阻断式验收命令见[兼容性工作流](../.github/workflows/p0-compatibility.yml)与[正式发布工作流](../.github/workflows/release.yml)（均基于仍受维护的 `ubuntu-22.04` / `ubuntu-22.04-arm` 构建器，不使用已退役的 `ubuntu-20.04` 托管运行器）。

### 兼容性测试矩阵

下表汇总各阶段验收结果。v1.5.1 正式引擎的 Web x64 和 ARM64 构建均在表中 12 个发行版容器内用非 root 用户和中文空格路径完成 HTTP 200 检查。此项仅确认服务启动，真机扫码与云端传输另行验证。

以下矩阵严格区分**容器实测通过**、**同基线 ABI 模拟验证**与**待真实物理机复核**，未经真实物理机验证的平台不标记为物理机完全兼容：

| 平台 / 发行版（基线） | 验证类别 | Web x64 (musl) | Web ARM64 (musl) | AppImage x64 (双模式) | DEB x64 | RPM x64 | 备注 |
|---|---|---|---|---|---|---|---|
| Ubuntu 20.04 (`glibc 2.31`) | 容器实测 | 通过 | 通过 | 通过（兼容模式） | 不适用（缺 `webkit2gtk-4.1`） | — | 非 root + 中文空格路径 |
| Ubuntu 22.04 (`glibc 2.35`) | 容器实测 | 通过 | — | 通过（原生 + `force_compat=1`） | 通过 | — | Chrome E2E 2/2 通过 |
| Ubuntu 24.04 (`glibc 2.39`) | 容器实测 | 通过 | — | 通过（原生模式） | 通过 | — | 构建与启动回归 |
| Debian 10 (`glibc 2.28`) | 容器实测 | 通过 | — | 通过（兼容模式） | 不适用（缺 `webkit2gtk-4.1`） | — | 最低 glibc 2.28 基线 |
| Debian 11 (`glibc 2.31`) | 容器实测 | 通过 | 通过 | 通过（兼容模式） | 不适用（缺 `webkit2gtk-4.1`） | — | 非 root + 中文空格路径 |
| Debian 12 (`glibc 2.36`) | 容器实测 | 通过 | 通过 | — | 通过 | — | 非 root + 中文空格路径 |
| Debian 13 trixie (`glibc 2.41`) | 容器实测 | 通过 | — | — | 通过 | — | 前向兼容验证 |
| Rocky Linux 8 (`glibc 2.28`) | 容器实测 | 通过 | — | 通过（兼容模式） | — | 不适用（无 `webkit2gtk4.1`） | 建议 AppImage / Web |
| Rocky Linux 9 (`glibc 2.34`) | 容器实测 | 通过 | 通过 | 通过（兼容模式） | — | 不适用（CRB+EPEL 仅 4.0） | 建议 AppImage / Web |
| AlmaLinux 9 (`glibc 2.34`) | 容器实测 | 通过 | — | 通过（兼容模式） | — | 不适用（无 `webkit2gtk4.1`） | 建议 AppImage / Web |
| Fedora 41 (`glibc 2.40`) | 容器实测 | 通过 | — | 通过 | — | 通过 | DNF 安装/启动/卸载 |
| Alpine 3.20 (`musl`) | 容器实测 | 通过（裸 TLS） | 通过（裸 TLS） | — | — | — | 删除系统 CA 后验证 `webpki-roots` |
| 银河麒麟 V10 SP1 2503（海光 C86-3G、`glibc 2.31`） | 同基线 ABI 模拟 / 待真实物理机复核 | 模拟通过 / **待真机** | — | 模拟通过（基于 `ubuntu:20.04` / `debian:11`）/ **待真机** | 不适用（缺 `libwebkit2gtk-4.1-0`） | — | 推荐使用通用 AppImage 或静态 Web |
| 统信 UOS 20（`glibc 2.28`） | 同基线 ABI 模拟 / 待真实物理机复核 | 模拟通过 / **待真机** | 模拟通过（ARM64 基线）/ **待真机** | 模拟通过（基于 `debian:10` / `rockylinux:8`）/ **待真机** | 不适用（缺 `libwebkit2gtk-4.1-0`） | — | 推荐使用通用 AppImage 或静态 Web |

### Flatpak 隔离运行时评估

仓库已在 [`packaging/flatpak/cn.quarkdrive.lite.tauri.yml`](../packaging/flatpak/cn.quarkdrive.lite.tauri.yml) 保留 Flatpak 参考清单（基于 `org.gnome.Platform//47`），仅作隔离运行时评估参考，**暂不纳入正式发布流水线**：其桌面沙箱隔离最彻底，但要求目标机预装 Flatpak 并可访问 Flathub 或大容量离线 `.flatpak` 镜像（在政企离线麒麟/UOS 环境常见不可用），且无法复用现有 AppImage 原位 Ed25519 自更新链路。因此当前以**通用双模式 AppImage** 作为便携桌面主方案，以**全静态 `musl` Web 版**作为零桌面依赖回退方案。

## Linux 真实账号验收（历史记录）

在隔离 Ubuntu 22.04 x64 会话中实际完成扫码登录，通过生产接口验证了沙盒测试目录中的 32 MiB 上传、改名、复制、移动、搜索、下载暂停和恢复，上传前与下载后的 SHA-256 一致。测试目录随后移入回收站，客户端确认它已离开原位置。

## 开发与构建

安装 README 所述原生构建依赖及 Node.js 24，执行：

```sh
npm ci
cargo test --workspace --locked
npm test
npm run verify:native
npm run build
```

`npm test` 在检测到 Chrome 时启动独立无头会话，退出后清理；无浏览器时会明确跳过浏览器套件。可用 `QCK_BROWSER_PATH` 指定浏览器可执行文件。

`verify:native` 使用隔离临时 profile 和隐藏窗口，验证真实 Tauri IPC；不读取用户登录资料。GUI 文件选择、真实扫码或 Windows 真机操作不能由此替代。

macOS 构建默认只生成 `.app`，脚本验证完整 bundle 的本地签名，必要时进行 ad-hoc 签名；不代表 Developer ID 签名或 Apple 公证。构建不会自动发布。`scripts/build-env.js` 默认把产物放到按工作区哈希区分的用户缓存中，也可显式设置 `CARGO_TARGET_DIR`。

桌面应用本身不需要 Node。外部 MCP 客户端使用 `node` 运行应用内置并安装到 `<profile>/agent/adapters/<内容哈希>/` 的脚本，需能找到 Node.js；不再依赖源码树当前目录。

系统默认资料目录分别是 macOS `~/Library/Application Support/cn.quarkdrive.lite.tauri`、Windows `%APPDATA%\cn.quarkdrive.lite.tauri`、Linux `$XDG_DATA_HOME/cn.quarkdrive.lite.tauri` 或 `~/.local/share/cn.quarkdrive.lite.tauri`。设置中的「应用资料目录」显示实际位置，允许打开目录、选择空目录并安排迁移。下载位置由独立的下载设置管理，系统 WebView 使用平台管理的缓存位置。启动时设置 `QK_PROFILE_DIR` 会接管资料路径，该次运行可查看实际路径。

会话、Agent 和对话配置均含敏感资料，不能放入代码或交付包。配置损坏时写入会拒绝覆盖原文件；对话配置可通过明确的清除操作重设。Windows 实机验收见 [WINDOWS_QA_CHECKLIST.md](WINDOWS_QA_CHECKLIST.md)。

Windows x64安装版、免安装版和可复现命令见 [Windows构建交付（2026-10-20）](WINDOWS_BUILD_2026-10-20.md)。交叉编译和解包校验不等于Windows真机验收。


## 一键更新与兼容性防回退

- macOS（Apple Silicon、Intel）在可写的 `.app` 原位更新。若仍从 DMG 打开，首次将应用复制到「应用程序」后再使用。
- Windows 安装版使用 NSIS，保留 Windows 要求的授权提示。便携版替换原位置的 EXE，新版启动失败时尝试换回旧 EXE。
- Linux AppImage 在当前可写文件的位置替换，通过 Hub 的 Ed25519 签名清单选择下载地址并核验 SHA-256。`linux_appimage_update.sh` 在拉起新版前会剥离全部 AppImage 与兼容运行时环境变量，并在新版启动失败时自动回滚至旧版。
- Linux DEB 与 RPM 通过 PackageKit 安装并在成功后重启，无 PackageKit 时回退至系统安装入口，依赖解析始终遵循真实 ABI 声明（不强行覆盖系统 glibc/libstdc++）。
- **兼容版防错误替换保障**：正式发布流水线对每个版本的 `AppImage`、`DEB`、`RPM` 与 `Web` 均执行阻断式 `scripts/verify-linux-compat.mjs` 与旧版容器启动回归；未携带隔离兼容运行时或超出符号版本基线的产物无法发布到更新通道，确保后续自动更新不会把兼容版 AppImage 替换为仅支持新系统的产物。


## 无桌面 Linux

Web 服务使用 Rust 核心和随程序内嵌的同一套桌面界面。运行端无需 X11、Wayland、GTK、WebKitGTK 或 Node.js。默认数据保存在 `$XDG_DATA_HOME/quark-drive-lite-web` 或 `~/.local/share/quark-drive-lite-web`。可用 `QK_PROFILE_DIR` 指定绝对资料路径。默认端口为 8787，可用 `QDL_WEB_PORT` 修改。

```sh
cargo build --locked --release -p quark-web
./target/release/quark-web
```

> ⚠️ **公开源码构建提示**：直接从公开仓库执行上述命令会编入公开传输空桩（`engineKind: "public-stub"`），上传与下载请求将返回 `ENGINE_UNAVAILABLE`（不影响登录、浏览、外链解析与保存到网盘、AI 实验室等能力）；如需完整高速/快传引擎，请直接下载 GitHub Releases 官方预编译包 `QuarkDriveLite-<ver>-Linux-<arch>-Web.tar.gz`，或联系作者申请专有引擎源码访问。

另一台设备可使用 `ssh -N -L 8787:127.0.0.1:8787 user@linux-host`，打开 `http://127.0.0.1:8787/`，输入服务启动时列出的 `web-access.key` 文件中的密钥。登录夸克后，浏览器选择或拖拽文件可以上传。下载完成后可从传输列表把文件保存到当前浏览器。升级 Web 服务时替换程序文件并重启，保留资料目录。
