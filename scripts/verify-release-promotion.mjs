import { execFileSync } from 'node:child_process';

const [beta, stable] = process.argv.slice(2);
if (!/^[0-9a-f]{40}$/.test(beta ?? '') || !/^[0-9a-f]{40}$/.test(stable ?? '')) {
  throw new Error('Both release sources must be exact commit SHAs.');
}
const files = [
  'package.json', 'package-lock.json', 'Cargo.lock',
  'crates/quark-core/Cargo.toml', 'crates/quark-web/Cargo.toml', 'src-tauri/Cargo.toml', 'src-tauri/tauri.conf.json',
  'src/renderer/app.js',
];
const read = (ref, path) => execFileSync('git', ['show', ref + ':' + path], { encoding: 'utf8' });
function normalize(path, raw) {
  if (path.endsWith('.json')) {
    const data = JSON.parse(raw);
    delete data.version;
    if (path === 'package-lock.json' && data.packages?.['']) delete data.packages[''].version;
    return JSON.stringify(data);
  }
  if (path === 'Cargo.lock') {
    return raw.replace(/^name = "(quark-core|quark-web|quark-drive-lite-tauri)"\nversion = "[^"\n]+"$/gm, 'name = "$1"\nversion = "<release>"');
  }
  if (path === 'src/renderer/app.js') {
    return raw.replace(/^(\s*version:\s*')[^'\n]+(')$/m, '$1<release>$2');
  }
  return raw.replace(/^(\[package\]\n[^[]*?)^version = "[^"\n]+"$/m, '$1version = "<release>"');
}

execFileSync('git', ['diff', '--quiet', beta, stable, '--', '.', ':!CHANGELOG.md',
  ...files.map(path => ':!' + path)]);
for (const path of files) {
  if (normalize(path, read(beta, path)) !== normalize(path, read(stable, path))) {
    throw new Error(path + ' differs beyond release version fields.');
  }
}
