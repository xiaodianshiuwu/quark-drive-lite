## Summary · 变更摘要

<!-- Briefly explain what this PR changes and why. / 简明说明本 PR 的改动内容与原因。 -->

- Related issue (if any): Closes #

## Type of Change · 变更类型

- [ ] Bug fix / 缺陷修复
- [ ] New feature / 新功能（含可选模块开关）
- [ ] Packaging / Platform compatibility / 打包与跨平台兼容
- [ ] Documentation / Internationalization / 文档与国际化
- [ ] Tests / CI / Tooling / 测试与工程化

## Verification · 本地验证

Please check the tests you ran locally (see [`CONTRIBUTING.md`](https://github.com/xiaodianshiuwu/QuarkDriveLite/blob/main/CONTRIBUTING.md)):

- [ ] `npm run check` (JS syntax, JSON configs, `THIRD_PARTY_LICENSES.md` check, `cargo check`)
- [ ] `npm run test:rust` (`cargo test --workspace --locked`)
- [ ] `npm test` (contract, AI gating & headless Chrome DOM tests)
- [ ] `node test/web-headless.test.js` (if touching `quark-web` / shared Web layer)
- [ ] `npm run verify:native` (if touching native Tauri / WebView behavior)
- [ ] Documentation / Markdown links verified (for docs-only changes)

## Security, Privacy & Licensing Checklist · 安全与许可核对

- [ ] No sensitive data committed (no cookies, tokens, local profiles, `.work/` artifacts, private endpoints, or proprietary engine files). / 未提交任何敏感信息、私有配置或闭源组件。
- [ ] If dependencies changed, `Cargo.lock` / `package-lock.json` and `THIRD_PARTY_LICENSES.md` are updated and license-compatible. / 如变更依赖，已同步锁文件与第三方许可证清单。
- [ ] **CLA Agreement**: I have read and agree to the Contributor License Agreement in [`CLA.md`](https://github.com/xiaodianshiuwu/QuarkDriveLite/blob/main/CLA.md). / 我已阅读并同意遵守 [`CLA.md`](https://github.com/xiaodianshiuwu/QuarkDriveLite/blob/main/CLA.md)。
