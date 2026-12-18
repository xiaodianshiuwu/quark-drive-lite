'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { tmpdir } = require('node:os');
const { spawn } = require('node:child_process');
const { root, env, smokeEnv } = require('./build-env');
fs.mkdirSync(path.join(root, '.work'), { recursive: true });
const profile = fs.mkdtempSync(path.join(tmpdir(), 'qck-native-smoke-'));
const report = path.join(root, '.work', 'native-smoke.json');
const source=path.join(profile,'source');fs.mkdirSync(path.join(source,'空目录'),{recursive:true});fs.writeFileSync(path.join(source,'测试.txt'),'native smoke');
fs.rmSync(report, { force: true });
const child = spawn('cargo', ['run', '-p', 'quark-drive-lite-tauri', '--locked'], {
  cwd: root, stdio: 'inherit', detached: process.platform !== 'win32',
  // WebKitGTK does not allocate a viewport for a hidden window under Xvfb.
  env: { ...env, QDL_HUB_URL: smokeEnv(env).QDL_HUB_URL, QDL_HUB_ALLOW_INSECURE_LOCALHOST: '1', ...(process.platform === 'linux' ? { QK_SMOKE_VISIBLE: '1' } : {}), QK_PROFILE_DIR: profile, QK_SMOKE_REPORT: report, QK_SMOKE_EXIT: '1', QK_SMOKE_SOURCE:source }
});
const stop = () => { try { process.platform === 'win32' ? child.kill() : process.kill(-child.pid, 'SIGTERM'); } catch (_) {} };
const timer = setTimeout(() => { process.stderr.write('Native smoke timed out\n'); stop(); }, 180000);
child.on('error', error => { process.stderr.write(error.message + '\n'); process.exitCode = 1; });
child.on('exit', (code) => {
  clearTimeout(timer);
  try {
    const result = JSON.parse(fs.readFileSync(report, 'utf8'));
    const passed = result.checks.filter(c => c.ok).length;
    console.log(`Native WebView: ${passed}/${result.checks.length}. Report: ${report}`);
    if (passed < result.checks.length) {
      console.error('Failed checks:', JSON.stringify(result.checks.filter(c => !c.ok)));
    }
    process.exitCode = code === 0 && result.passed && result.checks.length >= 12 ? 0 : 1;
  } catch (error) { process.stderr.write(error.message + '\n'); process.exitCode = 1; }
  fs.rmSync(profile, { recursive: true, force: true });
});
for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, stop);
