# Security Policy · 安全策略

## Supported Versions · 支持的安全维护版本

Only the latest stable release series receives security fixes and verified updates.

仅最新稳定发布分支持续接收安全修复与验签更新。

| Version / 版本 | Supported / 安全维护 |
|---|---|
| `1.5.x` (latest stable) | Yes / 支持 |
| `< 1.5.0` | No — please upgrade to the latest release / 不再维护，请升级至最新正式版 |

---

## Reporting a Vulnerability · 报告安全漏洞

**Please do not report security vulnerabilities through public GitHub Issues or Pull Requests.**

**请勿通过公开 GitHub Issue 或 Pull Request 披露尚未修复的安全漏洞，也切勿在公开讨论中粘贴任何账号 Cookie、Token、下载直链或分享提取码。**

1. **Preferred channel (GitHub Private Vulnerability Reporting)**:
   - Open the repository's **Security** tab → **Advisories** → **Report a vulnerability**:  
     <https://github.com/xiaodianshiuwu/QuarkDriveLite/security/advisories/new>
2. **What to include**:
   - Affected version and package type (e.g., Windows Setup/Portable, macOS arm64/x64, Linux DEB/RPM/AppImage/Web, or public source build).
   - Clear reproduction steps or a minimal proof of concept.
   - Impact assessment (e.g., IPC boundary bypass, credential disclosure, updater signature bypass, path traversal, or Web RPC auth/origin bypass).
   - Any suggested mitigation or patch (optional).

### Response Targets · 响应预期

- **Initial acknowledgment**: Within **3 business days** (best effort by maintainer).
- **Triage & confirmation**: Within **7 days**, including severity assessment and fix plan.
- **Coordinated disclosure**: Please allow reasonable time to ship a verified fix before public disclosure. Reporters who wish to be credited will be acknowledged in the release notes / advisory.

---

## Security Scope · 安全边界说明

### In Scope · 属于本项目安全范围

- **Desktop IPC & Origin Isolation (`src-tauri`)**: Unauthorized access to `qk_call` from remote login windows or untrusted origins; floating widget allowlist bypasses.
- **Local Credential & Profile Protection (`crates/quark-core`)**: Weaknesses in QCK2 AES-256-GCM encryption, session/cookie leakage to renderer DOM, stdout, or logs, or failure to wipe temporary share credentials.
- **Updater Integrity (`src-tauri`)**: Bypassing Ed25519 manifest signature verification, SHA-256 package checks, or unsafe rollback/staging paths.
- **Headless Web Service (`crates/quark-web`)**: Authentication bypass, `Host`/`Origin` CSRF guard bypass, access-key leakage, or unintended non-loopback exposure.
- **Opt-in AI Lab & MCP Gateway (`crates/quark-agent`)**: Directory allowlist bypasses, unexpected write operations when read-only is enabled, or socket/pipe privilege issues.
- **File Transfer Path & Checksum Safety (`crates/quark-transfer`)**: Path traversal via remote filenames, symlink overwrite (`O_NOFOLLOW` / `RENAME_NOREPLACE`), or silent corruption past integrity checks.

### Out of Scope · 不属于本项目控制范围

- Server-side vulnerabilities in upstream Quark Cloud Drive APIs (report those directly to Quark / Alibaba Security).
- Issues caused by unofficial third-party modified binaries or users manually disabling OS security mechanisms.
- Local compromise by another process already running under the same OS user account with full read access to the user's profile directory (as documented in [`docs/DEVELOPMENT.md`](docs/DEVELOPMENT.md)).

---

## Privacy & Release Integrity · 隐私与发行完整性

- Official stable releases disable author-server connections by default (**zero background telemetry**). Public source builds compile an offline `hub.rs` stub with no remote server endpoints.
- Every official release publishes `SHA256SUMS.txt` and `BUILD_INPUTS.sha256` for artifact verification.
- See [`LICENSING.md`](LICENSING.md) for the exact boundary between the public `AGPL-3.0-only` codebase and proprietary components.
