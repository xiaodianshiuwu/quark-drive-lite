# Contributing to Quark Drive Lite · 参与贡献指南

Thank you for your interest in contributing to **Quark Drive Lite**! Bug fixes, UX improvements, Linux/macOS/Windows packaging improvements, cloud utilities, AI/MCP tooling, tests, and documentation/localization contributions are all welcome.

欢迎参与 **Quark Drive Lite** 的改进与共建！无论是修复 Bug、完善界面体验、优化多平台打包、扩展云工具 / AI / MCP 能力，还是补充文档、国际化与测试用例，我们都非常欢迎。

---

## 1. Open Core Architecture & Scope · 开闭源边界与贡献范围

Quark Drive Lite uses an **Open Core** model (see [`LICENSING.md`](LICENSING.md)):

- **Public repository (`AGPL-3.0-only`)**: Complete desktop/Web UI (`src/renderer`), Tauri 2 desktop shell & IPC bridge (`src-tauri`), Quark API client, encrypted local storage & cloud tools (`crates/quark-core`), persistent transfer queue & public engine adapter (`crates/quark-transfer`), AI Lab & local MCP gateway (`crates/quark-agent`), shared application lifecycle (`crates/quark-app`), headless Web server (`crates/quark-web`), automated tests, scripts, and documentation.
- **Proprietary components (outside this repository)**: The in-house high-speed transfer engine (`crates/quark-transfer/src/engine_private/`) and private official online-service components (Hub overlay, private anti-abuse, VPS backend).
- **Requesting proprietary engine source access**: If you have a genuine research, audit, or core-engine collaboration need, follow [`LICENSING.md`](LICENSING.md#4-核心自研引擎源码申请机制) to contact maintainer `xiaodianshiuwu`.

> Public source builds use `engine_public.rs` and the offline `hub.rs` stub — **no proprietary source code or private server credentials are needed** to compile, run, debug, and pass the full public test suite.

---

## 2. Repository Map · 代码目录导航

| Path | Responsibility |
|---|---|
| `src/renderer/` | Built-in frontend UI, virtualized file/transfer lists, feature modules (`feature-*.js`), and `window.qk` bridge |
| `src-tauri/` | Tauri 2 native shell, restricted IPC commands (`qk_call`), single-instance lock, native dialogs, and updater coordination |
| `crates/quark-core/` | Quark HTTP API client, session/cookie handling, QCK2 AES-256-GCM local storage, cloud tools, feature flags, offline `hub.rs` stub |
| `crates/quark-transfer/` | Persistent transfer queue (`manager.rs`), path/range sanitizers (`protocol.rs`), public engine adapter (`engine_public.rs`) |
| `crates/quark-agent/` | Opt-in AI Lab, 20 drive/transfer tools, directory allowlist, audit logs, and local MCP gateway |
| `crates/quark-app/` | Shared desktop/Web application orchestration and feature lifecycle |
| `crates/quark-web/` | Standalone headless Linux Web server (`quark-web`) embedding the same frontend & Rust core |
| `test/` & `scripts/` | Automated test suites (Node/Chrome/Web/native smoke), build scripts, and license/integrity checkers |

---

## 3. Development Environment Setup · 开发环境配置

### Prerequisites · 环境要求

- **Rust**: `stable` toolchain (see `.github/workflows/p0-compatibility.yml` for the CI-pinned version)
- **Node.js**: `>= 24.18.0` (matches `package.json` `engines.node`)
- **Platform native dependencies**: Follow the [Tauri 2 prerequisites](https://v2.tauri.app/start/prerequisites/):
  - **Linux (Debian / Ubuntu)**: `libwebkit2gtk-4.1-dev`, `build-essential`, `curl`, `wget`, `file`, `libxdo-dev`, `libssl-dev`, `librsvg2-dev`, `libayatana-appindicator3-dev`
  - **macOS**: Xcode Command Line Tools
  - **Windows**: Visual Studio C++ Build Tools & WebView2 Runtime

### Clone & Run · 克隆与本地启动

```sh
git clone https://github.com/xiaodianshiuwu/QuarkDriveLite.git
cd QuarkDriveLite
npm ci --ignore-scripts
npm start
```

> `npm start` runs `node scripts/tauri.js dev --no-dev-server` so the Tauri shell loads the bundled local frontend assets directly, matching the strict local origin policy in `src-tauri/src/main.rs`.

---

## 4. Local Testing & Verification · 本地测试与验收

Before opening a Pull Request, run the public verification checks locally:

```sh
npm run check                  # JS syntax, JSON config, THIRD_PARTY_LICENSES lock check & cargo check
npm run test:rust              # Full public Rust workspace unit tests (cargo test --workspace --locked)
npm test                       # Frontend contract, AI gating & headless Chrome DOM tests
node test/web-headless.test.js # Headless quark-web HTTP/Auth/RPC & origin isolation tests
npm run verify:native          # Native WebView end-to-end smoke test (requires a desktop session)
```

- On headless Linux, run native smoke tests under Xvfb:
  ```sh
  dbus-run-session -- xvfb-run -a npm run verify:native
  ```
- If you add or update any Cargo or npm dependency, verify license compatibility and regenerate `THIRD_PARTY_LICENSES.md`:
  ```sh
  node scripts/sync-third-party-licenses.mjs
  npm run check:licenses
  ```
- For deeper architecture and verification notes, see [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md) and [`docs/TAURI_ARCHITECTURE.md`](docs/TAURI_ARCHITECTURE.md).

---

## 5. Good First Contribution Areas · 推荐外部贡献方向

- **Frontend UX & accessibility**: Keyboard navigation, dark/light contrast polish, error message clarity, and UI internationalization (`src/renderer/`).
- **Cross-platform packaging & desktop integration**: Linux distro packaging (`.deb` / `.rpm` / `.AppImage`), Wayland/X11 portal behavior, and macOS/Windows ergonomics (`src-tauri/`, `scripts/`).
- **Headless Web mode**: `quark-web` UX, mobile/responsive polish, and container deployment documentation (`crates/quark-web/`).
- **Opt-in AI Lab / MCP**: Safe read-only tools, adapter tests, and schema validation (`crates/quark-agent/`).
- **Tests & documentation**: Regression tests (`test/`), bilingual docs (`README.en.md`, `docs/`), and platform verification reports.

---

## 6. Pull Request Workflow & CLA · 提交规范与 CLA

1. **Fork & branch**: Fork the repository and create a focused branch from `main` (e.g., `fix/folder-back-nav` or `feat/linux-packaging`).
2. **Keep changes scoped**: Avoid mixing unrelated refactors with bug fixes or documentation updates; do not modify unrelated business code.
3. **Commit messages**: Prefer clear Conventional Commits (`feat(...)`, `fix(...)`, `docs(...)`, `test(...)`, `chore(...)`).
4. **Contributor License Agreement ([`CLA.md`](CLA.md))**: To keep the public `AGPL-3.0-only` repository and official dual-licensed full releases legally compatible, every PR must acknowledge [`CLA.md`](CLA.md) via the PR template checkbox. You retain copyright to your original contributions while granting a non-exclusive license for both the public AGPL repository and official releases.
5. **CI checks**: Ensure the `CI checks (Tauri 2 + Rust)` workflow passes across Linux, macOS, Windows, and headless Web jobs.

---

## 7. Security & Quality Red Lines · 安全与质量红线

- **Never commit secrets or user data**: Never commit local profile directories, cookies, signed download URLs, account credentials, `.work/` staging directories, private server endpoints, or proprietary engine files.
- **Respect cross-platform behavior**: Account for Windows, macOS, and Linux differences when touching file paths, locks, dialogs, trays, or subprocess spawning.
- **License hygiene**: Do not introduce third-party dependencies incompatible with `AGPL-3.0-only` or official dual licensing; keep `Cargo.lock`, `package-lock.json`, and `THIRD_PARTY_LICENSES.md` in sync.
- **User-friendly errors, structured diagnostics**: Keep user-facing errors concise and actionable while preserving structured error codes for troubleshooting.
- **Security vulnerabilities**: Never report unpatched vulnerabilities in public Issues or PRs — follow [`SECURITY.md`](SECURITY.md).

---

## 8. Community & Contact · 交流与反馈

- **GitHub Issues**: [Report a bug or propose a feature](https://github.com/xiaodianshiuwu/QuarkDriveLite/issues)
- **Code of Conduct**: Please follow [`CODE_OF_CONDUCT.md`](CODE_OF_CONDUCT.md) in all interactions
- **QQ Group**: **`1054152586`** (optional Chinese user & contributor community)
