#!/usr/bin/env node
/**
 * Release-blocking Linux binary & package compatibility auditor.
 *
 * Modes:
 *   node scripts/verify-linux-compat.mjs --mode web --arch <x64|arm64> --archive <path.tar.gz>
 *   node scripts/verify-linux-compat.mjs --mode deb --package <path.deb> [--max-glibc 2.34] [--max-glibcxx none]
 *   node scripts/verify-linux-compat.mjs --mode rpm --package <path.rpm> [--max-glibc 2.34] [--max-glibcxx none]
 *   node scripts/verify-linux-compat.mjs --mode appimage --package <path.AppImage> [--max-outer-glibc 2.28]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const VER_RE = /\b(GLIBC|GLIBCXX|CXXABI)_([0-9]+(?:\.[0-9]+)*)\b/g;

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i++) {
    if (!argv[i].startsWith('--')) continue;
    const key = argv[i].slice(2);
    const val = argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[++i] : 'true';
    args[key] = val;
  }
  return args;
}

function verTuple(v) {
  return String(v).split('.').map((n) => parseInt(n, 10) || 0);
}

function verCmp(a, b) {
  const ta = verTuple(a);
  const tb = verTuple(b);
  const len = Math.max(ta.length, tb.length);
  for (let i = 0; i < len; i++) {
    const da = ta[i] || 0;
    const db = tb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, ...opts });
}

function isElf(filePath) {
  let fd;
  try {
    const st = fs.lstatSync(filePath);
    if (!st.isFile() || st.isSymbolicLink() || st.size < 4) return false;
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(4);
    fs.readSync(fd, buf, 0, 4, 0);
    return buf[0] === 0x7f && buf[1] === 0x45 && buf[2] === 0x4c && buf[3] === 0x46;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function inspectElf(filePath) {
  const headers = run('readelf', ['-hW', filePath]);
  const phdrs = run('readelf', ['-lW', filePath]);
  const dyn = run('readelf', ['-dW', filePath]);
  const sections = run('readelf', ['-SW', filePath]);
  let vers = '';
  try {
    vers = run('readelf', ['-V', filePath]);
  } catch {
    vers = '';
  }
  const machine = headers.match(/Machine:\s+(.+)/)?.[1]?.trim() || 'UNKNOWN';
  const type = headers.match(/Type:\s+(.+)/)?.[1]?.trim() || 'UNKNOWN';
  const hasInterp = /^\s*INTERP\b/m.test(phdrs);
  const needed = [...dyn.matchAll(/\(NEEDED\).*?\[([^\]]+)\]/g)].map((m) => m[1]);
  const hasDebugOrSymtab = /\.(?:debug_\w+|zdebug_\w+|symtab)\s/.test(sections);
  const maxVersions = {};
  for (const m of vers.matchAll(VER_RE)) {
    const fam = m[1];
    const ver = m[2];
    if (!maxVersions[fam] || verCmp(ver, maxVersions[fam]) > 0) {
      maxVersions[fam] = ver;
    }
  }
  return {
    file: filePath,
    size: fs.statSync(filePath).size,
    machine,
    type,
    hasInterp,
    needed,
    hasDebugOrSymtab,
    hasDynsym: sections.includes('.dynsym'),
    maxVersions,
  };
}

function assertNoPrivateLeaks(filePath) {
  const raw = fs.readFileSync(filePath);
  for (const marker of ['_qdl_private_engine_stage', 'src/engine_private/', 'src\\engine_private\\']) {
    if (raw.includes(Buffer.from(marker)) || raw.includes(Buffer.from(marker, 'utf16le'))) {
      throw new Error(`Private source path marker leaked in ${filePath}: ${marker}`);
    }
  }
}

function assertSymbolCaps(info, label, caps) {
  for (const [fam, maxAllowed] of Object.entries(caps)) {
    if (!maxAllowed) continue;
    const actual = info.maxVersions[fam];
    if (!actual) continue;
    if (maxAllowed === 'none') {
      throw new Error(`${label}: unexpected ${fam}_${actual} symbol requirement (expected none)`);
    }
    if (verCmp(actual, maxAllowed) > 0) {
      throw new Error(`${label}: ${fam}_${actual} exceeds baseline cap ${fam}_${maxAllowed}`);
    }
  }
}

function walkFiles(root) {
  const out = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) stack.push(full);
      else if (entry.isFile()) out.push(full);
    }
  }
  return out;
}

function expectedMachine(arch) {
  if (arch === 'x64') return 'Advanced Micro Devices X86-64';
  if (arch === 'arm64') return 'AArch64';
  throw new Error(`Unsupported arch: ${arch}`);
}

function verifyWeb(args) {
  const arch = args.arch;
  const archive = path.resolve(args.archive || '');
  if (!arch || !fs.existsSync(archive)) {
    throw new Error('Usage: --mode web --arch <x64|arm64> --archive <tar.gz>');
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qdl-compat-web-'));
  try {
    run('tar', ['-xzf', archive, '-C', tmp]);
    const bin = path.join(tmp, 'quark-web');
    if (!fs.existsSync(bin)) throw new Error('Archive missing quark-web binary');
    const info = inspectElf(bin);
    const want = expectedMachine(arch);
    if (info.machine !== want) {
      throw new Error(`Web ${arch}: machine mismatch ${info.machine} (expected ${want})`);
    }
    if (info.hasInterp) {
      throw new Error(`Web ${arch}: expected static musl binary without PT_INTERP`);
    }
    if (info.needed.length > 0) {
      throw new Error(`Web ${arch}: expected zero DT_NEEDED entries, found: ${info.needed.join(', ')}`);
    }
    if (Object.keys(info.maxVersions).length > 0) {
      throw new Error(`Web ${arch}: unexpected dynamic symbol versions: ${JSON.stringify(info.maxVersions)}`);
    }
    if (info.hasDebugOrSymtab) {
      throw new Error(`Web ${arch}: binary retains debug sections or .symtab`);
    }
    assertNoPrivateLeaks(bin);
    console.log(JSON.stringify({
      ok: true,
      mode: 'web',
      arch,
      archive: path.basename(archive),
      archiveBytes: fs.statSync(archive).size,
      binaryBytes: info.size,
      machine: info.machine,
      staticMusl: true,
      needed: [],
      maxVersions: {},
    }, null, 2));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function verifyDeb(args) {
  const pkg = path.resolve(args.package || '');
  const maxGlibc = args['max-glibc'] || '2.34';
  const maxGlibcxx = args['max-glibcxx'] || 'none';
  if (!fs.existsSync(pkg)) throw new Error('Missing DEB package');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qdl-compat-deb-'));
  try {
    const arch = run('dpkg-deb', ['-f', pkg, 'Architecture']).trim();
    const depends = run('dpkg-deb', ['-f', pkg, 'Depends']).trim();
    if (arch !== 'amd64') throw new Error(`DEB: unexpected architecture ${arch}`);
    if (!/libwebkit2gtk-4\.1-0/.test(depends) || !/libgtk-3-0/.test(depends)) {
      throw new Error(`DEB: Depends must honestly declare libwebkit2gtk-4.1-0 and libgtk-3-0 (got: ${depends})`);
    }
    run('dpkg-deb', ['-x', pkg, tmp]);
    const elfs = walkFiles(tmp).filter(isElf);
    if (elfs.length === 0) throw new Error('DEB contains no ELF binaries');
    const summary = {};
    for (const elf of elfs) {
      const info = inspectElf(elf);
      const rel = path.relative(tmp, elf);
      if (info.machine !== expectedMachine('x64')) {
        throw new Error(`DEB ${rel}: unexpected arch ${info.machine}`);
      }
      assertSymbolCaps(info, `DEB ${rel}`, { GLIBC: maxGlibc, GLIBCXX: maxGlibcxx });
      if (rel === 'usr/bin/quark-drive-lite-tauri') {
        if (info.hasDebugOrSymtab) throw new Error(`DEB ${rel}: retains debug sections or .symtab`);
        assertNoPrivateLeaks(elf);
      }
      for (const [fam, ver] of Object.entries(info.maxVersions)) {
        if (!summary[fam] || verCmp(ver, summary[fam]) > 0) summary[fam] = ver;
      }
    }
    console.log(JSON.stringify({
      ok: true,
      mode: 'deb',
      package: path.basename(pkg),
      sizeBytes: fs.statSync(pkg).size,
      depends,
      elfCount: elfs.length,
      maxVersions: summary,
    }, null, 2));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function verifyRpm(args) {
  const pkg = path.resolve(args.package || '');
  const maxGlibc = args['max-glibc'] || '2.34';
  const maxGlibcxx = args['max-glibcxx'] || 'none';
  if (!fs.existsSync(pkg)) throw new Error('Missing RPM package');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qdl-compat-rpm-'));
  try {
    const arch = run('rpm', ['-qp', '--qf', '%{ARCH}', pkg]).trim();
    const requires = run('rpm', ['-qp', '--requires', pkg]).trim().split('\n').filter(Boolean);
    if (arch !== 'x86_64') throw new Error(`RPM: unexpected arch ${arch}`);
    if (!requires.includes('libwebkit2gtk-4.1.so.0()(64bit)') || !requires.includes('libgtk-3.so.0()(64bit)')) {
      throw new Error(`RPM: Requires must honestly declare libwebkit2gtk-4.1 and libgtk-3 (got: ${requires.join(', ')})`);
    }
    execFileSync('sh', ['-c', 'rpm2cpio "$1" | (cd "$2" && cpio -idm --quiet)', 'sh', pkg, tmp]);
    const elfs = walkFiles(tmp).filter(isElf);
    if (elfs.length === 0) throw new Error('RPM contains no ELF binaries');
    const summary = {};
    for (const elf of elfs) {
      const info = inspectElf(elf);
      const rel = path.relative(tmp, elf);
      if (info.machine !== expectedMachine('x64')) {
        throw new Error(`RPM ${rel}: unexpected arch ${info.machine}`);
      }
      assertSymbolCaps(info, `RPM ${rel}`, { GLIBC: maxGlibc, GLIBCXX: maxGlibcxx });
      if (rel === 'usr/bin/quark-drive-lite-tauri') {
        if (info.hasDebugOrSymtab) throw new Error(`RPM ${rel}: retains debug sections or .symtab`);
        assertNoPrivateLeaks(elf);
      }
      for (const [fam, ver] of Object.entries(info.maxVersions)) {
        if (!summary[fam] || verCmp(ver, summary[fam]) > 0) summary[fam] = ver;
      }
    }
    console.log(JSON.stringify({
      ok: true,
      mode: 'rpm',
      package: path.basename(pkg),
      sizeBytes: fs.statSync(pkg).size,
      requires,
      elfCount: elfs.length,
      maxVersions: summary,
    }, null, 2));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

function verifyAppImage(args) {
  const pkg = path.resolve(args.package || '');
  if (!fs.existsSync(pkg)) throw new Error('Missing AppImage package');
  const outer = inspectElf(pkg);
  if (outer.machine !== expectedMachine('x64')) {
    throw new Error(`AppImage outer runtime: unexpected arch ${outer.machine}`);
  }
  if (outer.hasInterp || outer.needed.length > 0) {
    throw new Error(`AppImage outer runtime must be statically linked (interp=${outer.hasInterp}, needed=${outer.needed.join(',')})`);
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'qdl-compat-appimage-'));
  try {
    const copy = path.join(tmp, 'app.AppImage');
    fs.copyFileSync(pkg, copy);
    fs.chmodSync(copy, 0o755);
    run(copy, ['--appimage-extract'], { cwd: tmp, stdio: 'ignore' });
    const sq = path.join(tmp, 'squashfs-root');
    const appRun = path.join(sq, 'AppRun');
    const appRunNative = path.join(sq, 'AppRun.native');
    if (!fs.existsSync(appRun) || !fs.existsSync(appRunNative)) {
      throw new Error('AppImage missing dual-mode AppRun / AppRun.native');
    }
    run('sh', ['-n', appRun]);
    const compatLib = path.join(sq, 'usr/lib-compat');
    const compatExec = path.join(sq, 'usr/libexec-compat/webkit2gtk-4.1');
    for (const req of ['ld-linux-x86-64.so.2', 'libc.so.6', 'libm.so.6', 'libstdc++.so.6', 'libgcc_s.so.1']) {
      if (!fs.existsSync(path.join(compatLib, req))) {
        throw new Error(`AppImage missing private compat library: usr/lib-compat/${req}`);
      }
    }
    const wrappers = fs.readdirSync(compatExec);
    if (!wrappers.includes('WebKitWebProcess') || !wrappers.includes('WebKitNetworkProcess')) {
      throw new Error(`AppImage missing WebKit subprocess wrappers: ${wrappers.join(', ')}`);
    }
    for (const w of wrappers) {
      const wp = path.join(compatExec, w);
      run('sh', ['-n', wp]);
    }
    // Check that exported LD_LIBRARY_PATH in AppRun never contains lib-compat.
    const appRunBody = fs.readFileSync(appRun, 'utf8');
    if (/export\s+LD_LIBRARY_PATH=.*lib-compat/.test(appRunBody)) {
      throw new Error('AppRun must not export usr/lib-compat into LD_LIBRARY_PATH');
    }

    // Build lookup set of all bundled shared libraries inside usr/lib & usr/lib-compat.
    const allFiles = walkFiles(sq);
    const bundledNames = new Set();
    const usrLib = path.join(sq, 'usr/lib');
    for (const root of [usrLib, compatLib]) {
      if (!fs.existsSync(root)) continue;
      for (const dp of [root]) {
        const stack = [dp];
        while (stack.length) {
          const cur = stack.pop();
          for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
            const p = path.join(cur, ent.name);
            if (ent.isDirectory() && !ent.isSymbolicLink()) stack.push(p);
            else bundledNames.add(ent.name);
          }
        }
      }
    }

    const elfs = allFiles.filter(isElf);
    const missingDeps = [];
    const internalMax = {};
    for (const elf of elfs) {
      const rel = path.relative(sq, elf);
      const info = inspectElf(elf);
      if (info.machine !== expectedMachine('x64')) {
        throw new Error(`AppImage ${rel}: unexpected arch ${info.machine}`);
      }
      if (rel === 'usr/bin/quark-drive-lite-tauri') {
        if (info.hasDebugOrSymtab) throw new Error(`AppImage ${rel}: retains debug sections or .symtab`);
        assertNoPrivateLeaks(elf);
      }
      for (const [fam, ver] of Object.entries(info.maxVersions)) {
        if (!internalMax[fam] || verCmp(ver, internalMax[fam]) > 0) internalMax[fam] = ver;
      }
      // Verify complete DT_NEEDED closure for main bin, usr/lib/*, usr/lib-compat/*
      if (rel.startsWith('usr/bin/') || rel.startsWith('usr/lib/') || rel.startsWith('usr/lib-compat/')) {
        for (const dep of info.needed) {
          if (dep.startsWith('ld-linux')) continue;
          if (!bundledNames.has(dep)) {
            missingDeps.push(`${rel} -> ${dep}`);
          }
        }
      }
    }
    if (missingDeps.length > 0) {
      throw new Error(`AppImage has unresolved DT_NEEDED entries in private compat closure:\n  ${missingDeps.slice(0, 30).join('\n  ')}`);
    }
    console.log(JSON.stringify({
      ok: true,
      mode: 'appimage',
      package: path.basename(pkg),
      sizeBytes: fs.statSync(pkg).size,
      outerStatic: true,
      elfCount: elfs.length,
      compatWrappers: wrappers,
      bundledLibraryClosureComplete: true,
      internalMaxVersions: internalMax,
      hostBaselineWithCompatLoader: 'Linux x86_64 glibc >= 2.28 (kernel >= 3.2)',
    }, null, 2));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

const args = parseArgs(process.argv.slice(2));
try {
  if (args.mode === 'web') verifyWeb(args);
  else if (args.mode === 'deb') verifyDeb(args);
  else if (args.mode === 'rpm') verifyRpm(args);
  else if (args.mode === 'appimage') verifyAppImage(args);
  else throw new Error('Expected --mode web|deb|rpm|appimage');
} catch (err) {
  console.error(`[verify-linux-compat] FAIL: ${err.message}`);
  process.exit(1);
}
