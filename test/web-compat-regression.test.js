'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { copyFile, chmod, mkdtemp, mkdir, readFile, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { target, smokeEnv } = require('../scripts/build-env');

const wait = async (ready) => {
  for (let i = 0; i < 200; i++) {
    const value = await ready();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error('Timed out waiting for quark-web');
};

test('Web server supports Chinese/space binary and profile paths plus resume state persistence', { timeout: 45000 }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'qdl-compat-'));
  const binDir = join(root, '夸克 测试', '运行 目录');
  const profileDir = join(root, '夸克 测试', '资料 目录');
  await mkdir(binDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });

  const sourceBin = process.env.QDL_WEB_BIN || join(target, 'debug', 'quark-web');
  const placedBin = join(binDir, 'quark-web');
  await copyFile(sourceBin, placedBin);
  await chmod(placedBin, 0o755);

  const fixtureFile = join(profileDir, '断点 测试.bin');
  await writeFile(fixtureFile, 'resume-payload-0123456789');
  await writeFile(join(profileDir, 'transfer-tasks.json'), JSON.stringify([
    {
      id: 'upload-resume-1',
      kind: 'upload',
      name: '断点 测试.bin',
      status: 'paused',
      size: 25,
      transferred: 8,
      createdAt: 100,
      updatedAt: 200,
      attempts: 1,
      localPath: fixtureFile,
      checkpoint: { partNumber: 1 },
    },
    {
      id: 'download-resume-1',
      kind: 'download',
      name: '下载 续传.bin',
      status: 'paused',
      size: 1024,
      transferred: 256,
      createdAt: 101,
      updatedAt: 201,
      attempts: 1,
      localPath: join(profileDir, '下载 续传.bin'),
      checkpoint: { etag: 'fixture-etag' },
    },
  ]));

  const env = { ...smokeEnv(process.env), DISPLAY: '', WAYLAND_DISPLAY: '', QK_PROFILE_DIR: profileDir, QDL_WEB_PORT: '0' };
  const startServer = async () => {
    const proc = spawn(placedBin, [], { cwd: binDir, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => { stdout += chunk; });
    proc.stderr.on('data', (chunk) => { stderr += chunk; });
    const base = await wait(() => {
      if (proc.exitCode !== null) throw new Error(`quark-web exited early (${proc.exitCode}): ${stderr}`);
      return stdout.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    });
    return { proc, base, getStdout: () => stdout };
  };

  let current = await startServer();
  t.after(async () => {
    if (current?.proc?.pid && current.proc.exitCode == null && current.proc.signalCode == null) {
      const closed = once(current.proc, 'close');
      current.proc.kill('SIGTERM');
      await closed;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const key = (await readFile(join(profileDir, 'web-access.key'), 'utf8')).trim();
  assert.ok(!current.getStdout().includes(key), 'access key must not appear in stdout');

  const authenticate = async (base) => {
    const res = await fetch(base + '/api/access', {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json' },
      body: JSON.stringify({ key }),
    });
    assert.equal(res.status, 200);
    return res.headers.get('Set-Cookie').split(';')[0];
  };
  const callRpc = async (base, Cookie, method, params = {}) => {
    const res = await fetch(base + '/api/rpc', {
      method: 'POST',
      headers: { Origin: base, 'Content-Type': 'application/json', Cookie },
      body: JSON.stringify({ method, params }),
    });
    assert.equal(res.status, 200);
    return res.json();
  };

  let cookie = await authenticate(current.base);
  const info = (await callRpc(current.base, cookie, 'app.info')).result;
  assert.equal(info.runtime, 'Web + Rust');
  if (process.env.QDL_REQUIRE_PROPRIETARY_ENGINE === '1') {
    assert.notEqual(info.engineKind, 'public-stub');
  }
  const profileInfo = (await callRpc(current.base, cookie, 'app.profileInfo')).result;
  assert.equal(profileInfo.active, profileDir);

  // Verify paused upload & download checkpoint state survives cleanly
  const sync1 = (await callRpc(current.base, cookie, 'transfer.sync')).result;
  const upTask = sync1.tasks.find((x) => x.id === 'upload-resume-1');
  const dlTask = sync1.tasks.find((x) => x.id === 'download-resume-1');
  assert.ok(upTask && upTask.status === 'paused' && upTask.transferred === 8, 'upload checkpoint must be preserved');
  assert.ok(dlTask && dlTask.status === 'paused' && dlTask.transferred === 256, 'download checkpoint must be preserved');

  // Verify settings write & persistence across restart
  assert.equal((await callRpc(current.base, cookie, 'settings.set', { theme: 'dark' })).result.theme, 'dark');
  const stopped = once(current.proc, 'close');
  current.proc.kill('SIGTERM');
  await stopped;

  current = await startServer();
  cookie = await authenticate(current.base);
  assert.equal((await callRpc(current.base, cookie, 'settings.get')).result.theme, 'dark');
  const sync2 = (await callRpc(current.base, cookie, 'transfer.sync')).result;
  assert.equal(sync2.tasks.length, 2, 'both transfer tasks must survive restart');
  assert.equal(sync2.tasks.find((x) => x.id === 'upload-resume-1').transferred, 8);
  assert.equal(sync2.tasks.find((x) => x.id === 'download-resume-1').transferred, 256);
});
