import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const licenseDocPath = path.join(root, 'THIRD_PARTY_LICENSES.md');
const cargoLockPath = path.join(root, 'Cargo.lock');
const pkgLockPath = path.join(root, 'package-lock.json');

function compareNames(a, b) {
  return a.name.localeCompare(b.name, 'en') || a.version.localeCompare(b.version, 'en');
}

function escapeCell(value) {
  return String(value || '-').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
}

function parseCargoLockExternal() {
  const text = fs.readFileSync(cargoLockPath, 'utf8');
  const blocks = text.split(/\r?\n\[\[package\]\]\r?\n/);
  const list = [];
  for (let i = 1; i < blocks.length; i++) {
    const block = blocks[i];
    const nameMatch = block.match(/^name\s*=\s*"([^"]+)"/m);
    const verMatch = block.match(/^version\s*=\s*"([^"]+)"/m);
    const srcMatch = block.match(/^source\s*=\s*"([^"]+)"/m);
    if (nameMatch && verMatch && srcMatch) {
      list.push({ name: nameMatch[1], version: verMatch[1] });
    }
  }
  return list.sort(compareNames);
}

function readPackageLockExternal() {
  const pkgLock = JSON.parse(fs.readFileSync(pkgLockPath, 'utf8'));
  const pkgs = pkgLock.packages || {};
  const list = [];
  for (const [key, info] of Object.entries(pkgs)) {
    if (!key) continue;
    const idx = key.lastIndexOf('node_modules/');
    const name = idx >= 0 ? key.slice(idx + 'node_modules/'.length) : key;
    list.push({
      name,
      version: String(info.version || ''),
      license: String(info.license || 'UNKNOWN'),
      kind: info.dev ? 'devDependency' : 'dependency',
    });
  }
  return list.sort(compareNames);
}

function parseSectionTable(doc, headingPrefix) {
  const startIdx = doc.indexOf(headingPrefix);
  if (startIdx < 0) return null;
  const rest = doc.slice(startIdx);
  const nextSectionMatch = rest.slice(headingPrefix.length).search(/\n## /);
  const sectionText = nextSectionMatch >= 0
    ? rest.slice(0, headingPrefix.length + nextSectionMatch)
    : rest;
  const rows = [];
  for (const line of sectionText.split(/\r?\n/)) {
    const m = line.match(/^\|\s*`([^`]+)`\s*\|\s*`([^`]+)`\s*\|/);
    if (m) rows.push({ name: m[1], version: m[2] });
  }
  return { sectionText, rows };
}

function formatPermissiveChoice(expr) {
  const parts = String(expr || '')
    .split(/\s+OR\s+/)
    .map((s) => s.trim())
    .filter((s) => s && !/(LGPL|BSL|GPL|MPL)/i.test(s));
  return parts.length ? parts.join(' / ') : expr;
}

function generate() {
  const rawMeta = execFileSync('cargo', ['metadata', '--format-version', '1', '--locked'], {
    cwd: root,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  const meta = JSON.parse(rawMeta);
  const rustCrates = meta.packages
    .filter((p) => p.source != null)
    .map((p) => ({
      name: String(p.name),
      version: String(p.version),
      license: String(p.license || 'UNKNOWN'),
      repo: String(p.repository || p.homepage || '-'),
    }))
    .sort(compareNames);

  const nodePkgs = readPackageLockExternal();

  let headerAndSec1 = '';
  if (fs.existsSync(licenseDocPath)) {
    const existing = fs.readFileSync(licenseDocPath, 'utf8');
    const sec2Idx = existing.indexOf('## 2.');
    if (sec2Idx > 0) headerAndSec1 = existing.slice(0, sec2Idx);
  }
  if (!headerAndSec1) {
    headerAndSec1 = [
      '# 第三方开源组件与许可声明 · Third-Party Licenses',
      '',
      'Quark Drive Lite 使用并依赖下列第三方开源软件与对照材料。所有第三方代码与依赖均保留其原始版权声明与许可证条款，不受本项目自有代码的许可调整影响。',
      '',
    ].join('\n');
  }

  const mplCrates = rustCrates.filter((c) => /\bMPL-2\.0\b/i.test(c.license) && !/\bOR\b/.test(c.license));
  const orCrates = rustCrates.filter((c) => /\bOR\b/.test(c.license) && /(LGPL|BSL|GPL|MPL)/i.test(c.license));
  const hasStrongCopyleft = rustCrates.some((c) => /\b(AGPL|GPL|SSPL)\b/i.test(c.license) && !/\bLGPL\b/i.test(c.license) && !/\bOR\b/.test(c.license));
  const strongNote = hasStrongCopyleft
    ? '包含强 Copyleft 外部依赖，请检查下方清单：'
    : '**不包含任何 GPL / AGPL / SSPL 强传染性第三方依赖**。';

  const lines = [
    headerAndSec1.trimEnd(),
    '',
    '## 2. 弱文件级 Copyleft（MPL-2.0）与多许可选择说明',
    '',
    `本项目 Rust 依赖树（共 ${rustCrates.length} 个锁定外部 Crate）中${strongNote}以下 ${mplCrates.length} 个未修改的 \`MPL-2.0\` Crate 通过上游官方源码库原样链接，并依据 MPL-2.0 第 3.2 条附完整源码地址：`,
    '',
    '| Crate | 版本 | 许可证 | 上游源码仓库 |',
    '|---|---|---|---|',
    ...mplCrates.map((c) => `| \`${escapeCell(c.name)}\` | \`${escapeCell(c.version)}\` | \`${escapeCell(c.license)}\` | ${escapeCell(c.repo)} |`),
    '',
    '以下多许可（`OR`）Crate 在本项目公开发行与官方完整发行版中均选择宽松许可条款：',
    '',
    '| Crate | 版本 | 原始 SPDX 表达式 | 本项目选用许可 | 上游源码仓库 |',
    '|---|---|---|---|---|',
    ...orCrates.map((c) => `| \`${escapeCell(c.name)}\` | \`${escapeCell(c.version)}\` | \`${escapeCell(c.license)}\` | \`${escapeCell(formatPermissiveChoice(c.license))}\` | ${escapeCell(c.repo)} |`),
    '',
    '## 3. Node.js 开发期构建依赖（`package-lock.json`，不随桌面客户端分发）',
    '',
    `共 ${nodePkgs.length} 个锁定包（均为开发/打包期 CLI 工具）：`,
    '',
    '| 包名 | 版本 | 许可证 | 类型 |',
    '|---|---|---|---|',
    ...nodePkgs.map((p) => `| \`${escapeCell(p.name)}\` | \`${escapeCell(p.version)}\` | \`${escapeCell(p.license)}\` | ${escapeCell(p.kind)} |`),
    '',
    `## 4. 全部锁定 Rust 外部依赖清单（共 ${rustCrates.length} 项）`,
    '',
    '由 `node scripts/sync-third-party-licenses.mjs` 基于 `cargo metadata --format-version 1 --locked` 与 `package-lock.json` 自动生成：',
    '',
    '| Crate | 版本 | 许可证 | 仓库 / 主页 |',
    '|---|---|---|---|',
    ...rustCrates.map((c) => `| \`${escapeCell(c.name)}\` | \`${escapeCell(c.version)}\` | \`${escapeCell(c.license)}\` | ${escapeCell(c.repo)} |`),
    '',
  ];

  fs.writeFileSync(licenseDocPath, lines.join('\n'), 'utf8');
  console.log(`已同步 THIRD_PARTY_LICENSES.md：${rustCrates.length} 个外部 Rust Crate，${nodePkgs.length} 个 Node 开发依赖。`);
}

function diffSets(expected, actual, label) {
  const expSet = new Set(expected.map((x) => `${x.name}@${x.version}`));
  const actSet = new Set(actual.map((x) => `${x.name}@${x.version}`));
  const missing = [...expSet].filter((k) => !actSet.has(k));
  const extra = [...actSet].filter((k) => !expSet.has(k));
  if (missing.length || extra.length || expected.length !== actual.length) {
    console.error(`[THIRD_PARTY_LICENSES] ${label} 与锁文件不一致：期望 ${expected.length} 项，文档 ${actual.length} 项`);
    if (missing.length) console.error('  文档缺失:', missing.slice(0, 15).join(', ') + (missing.length > 15 ? ` ... (+${missing.length - 15})` : ''));
    if (extra.length) console.error('  文档多余:', extra.slice(0, 15).join(', ') + (extra.length > 15 ? ` ... (+${extra.length - 15})` : ''));
    return false;
  }
  return true;
}

function check() {
  const doc = fs.readFileSync(licenseDocPath, 'utf8');
  const cargoCrates = parseCargoLockExternal();
  const nodePkgs = readPackageLockExternal();
  const sec2 = parseSectionTable(doc, '## 2.');
  const sec3 = parseSectionTable(doc, '## 3.');
  const sec4 = parseSectionTable(doc, '## 4.');
  if (!sec2 || !sec3 || !sec4) {
    console.error('[THIRD_PARTY_LICENSES] 缺少第 2/3/4 节，请运行 node scripts/sync-third-party-licenses.mjs 重新生成。');
    process.exit(1);
  }
  let ok = true;
  if (!sec2.sectionText.includes(`共 ${cargoCrates.length} 个锁定外部 Crate`)) {
    console.error(`[THIRD_PARTY_LICENSES] 第 2 节 Crate 计数不匹配（期望 ${cargoCrates.length}）`);
    ok = false;
  }
  if (!sec4.sectionText.includes(`共 ${cargoCrates.length} 项`)) {
    console.error(`[THIRD_PARTY_LICENSES] 第 4 节标题 Crate 计数不匹配（期望 ${cargoCrates.length}）`);
    ok = false;
  }
  if (!diffSets(nodePkgs, sec3.rows, '第 3 节 Node 开发依赖')) ok = false;
  if (!diffSets(cargoCrates, sec4.rows, '第 4 节 Rust 外部 Crate')) ok = false;
  if (!ok) {
    console.error('请运行：node scripts/sync-third-party-licenses.mjs');
    process.exit(1);
  }
  console.log(`第三方许可证清单校验通过：${cargoCrates.length} 个 Rust Crate、${nodePkgs.length} 个 Node 包与锁文件完全一致。`);
}

if (process.argv.includes('--check')) {
  check();
} else {
  generate();
}
