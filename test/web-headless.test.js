'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http');
const { mkdtemp, readFile, writeFile, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { target, smokeEnv } = require('../scripts/build-env');

const wait = async (ready) => {
  for (let i = 0; i < 200; i++) {
    const value = await ready();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  throw new Error('Headless fixture timed out');
};

test('Web server serves the desktop renderer and protects its headless RPC', { timeout: 45000 }, async (t) => {
  const profile = await mkdtemp(join(tmpdir(), 'qdl-web-test-'));
  const uploadSource = join(profile, 'source.bin');
  await writeFile(uploadSource, 'source fixture');
  await writeFile(join(profile, 'transfer-tasks.json'), JSON.stringify([{
    id:'paused-fixture', kind:'upload', name:'source.bin', status:'paused', size:14, transferred:0,
    createdAt:1, updatedAt:1, attempts:0, localPath:uploadSource, checkpoint:{}
  }]));
  const executable = process.env.QDL_WEB_BIN || join(target, 'debug', 'quark-web');
  const env = { ...smokeEnv(process.env), DISPLAY: '', WAYLAND_DISPLAY: '', QK_PROFILE_DIR: profile, QDL_WEB_PORT: '0' };
  const web = spawn(executable, [], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let address;
  let startupError;
  web.once('error', error => { startupError = error; });
  web.stdout.setEncoding('utf8');
  let stdout = '';
  web.stdout.on('data', data => {
    stdout += data;
    address = stdout.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
  });
  t.after(async () => {
    if (web.pid && web.exitCode == null && web.signalCode == null) {
      const stopped = once(web, 'close');
      web.kill('SIGTERM');
      await stopped;
    }
    await rm(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const base = await wait(() => {
    if (startupError) throw startupError;
    assert.equal(web.exitCode, null, 'Web server must stay running');
    return address;
  });
  const key = (await readFile(join(profile, 'web-access.key'), 'utf8')).trim();
  const post = (route, body, headers = {}) => fetch(base + route, {
    method: 'POST', headers: { Origin: base, 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
  assert.match(await (await fetch(base)).text(), /web-bridge\.js.*tauri-bridge\.js/);
  const wrongHost = await new Promise((resolve, reject) => {
    http.get(base, { headers: { Host: 'external.invalid' } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).on('error', reject);
  });
  assert.equal(wrongHost, 403);
  assert.equal((await post('/api/rpc', { method: 'app.info' })).status, 401);
  assert.equal((await post('/api/access', { key: 'invalid' })).status, 401);
  assert.equal((await post('/api/access', { key }, { Origin: 'http://localhost:1234' })).status, 403);
  const login = await post('/api/access', { key });
  assert.equal(login.status, 200);
  const cookieHeader = login.headers.get('Set-Cookie');
  assert.ok(cookieHeader?.includes('HttpOnly') && cookieHeader?.includes('SameSite=Strict'));
  const Cookie = cookieHeader.split(';')[0];
  const rpc = async (method, params = {}) => (await post('/api/rpc', { method, params }, { Cookie })).json();
  assert.equal((await rpc('app.info')).result.runtime, 'Web + Rust');
  assert.equal((await rpc('auth.status')).result.loggedIn, false);
  assert.equal((await fetch(base + '/api/preview/missing/play.m3u8')).status, 401);
  assert.equal((await fetch(base + '/api/preview/missing/play.m3u8', { headers: { Cookie } })).status, 404);
  assert.equal((await rpc('preview.open', { fid: 'test', name: 'test.mp4' })).error.code, 'FEATURE_DISABLED');
  assert.equal((await rpc('fs.library', { action: 'shares' })).error.code, 'FEATURE_DISABLED');
  assert.equal((await rpc('preview.open', { fid: 'file', name: 'file.docx' })).error.code, 'FEATURE_DISABLED');
  assert.equal((await rpc('fs.category', { cat: 'video' })).error.code, 'FEATURE_DISABLED');
  assert.equal((await rpc('auth.login', { cookie: '[]' })).error.code, 'INVALID_ARG');
  const initial = (await rpc('transfer.sync')).result;
  assert.equal(initial.full, true);
  assert.equal(initial.tasks[0].status, 'paused');
  assert.deepEqual((await rpc('transfer.sync', {after:initial.revision})).result, {revision:initial.revision});
  const eventPoll = await fetch(base+'/api/events?after=0&transfers=revision',{headers:{Cookie}}).then(r => r.json());
  assert.equal(eventPoll.transferRevision, initial.revision);
  assert.ok(!Object.hasOwn(eventPoll, 'transfers'), 'idle browser polls do not serialize the queue');
  assert.deepEqual((await rpc('transfer.remove', {ids:['paused-fixture']})).result,
    {removed:1,skipped:0,cleanupFailed:0});
  const changed = (await rpc('transfer.sync', {after:initial.revision})).result;
  assert.deepEqual(changed, {
    revision: changed.revision,
    full: true,
    summary: { total: 0, active: 0, running: 0, pending: 0, paused: 0, failed: 0, finished: 0, downSpeed: 0, upSpeed: 0 },
    tasks: [],
  });
  assert.notEqual(changed.revision, initial.revision);
  assert.equal(await readFile(uploadSource, 'utf8'), 'source fixture');
  assert.equal((await rpc('hub.recordEvent',{level:'warn',category:'performance',code:'BOOT_TIMING',
    durationMs:20,meta:{settingsMs:2,loggedIn:false}})).result.ok, true);
  assert.ok((await rpc('hub.logPreview')).result.logs.some(log => log.code === 'BOOT_TIMING'));
  assert.deepEqual((await rpc('transfer.list')).result, []);
  assert.equal((await rpc('settings.set', { theme: 'dark' })).result.theme, 'dark');
  assert.equal((await rpc('settings.get')).result.theme, 'dark');
  assert.equal((await rpc('settings.set', { telemetryOptIn: true })).error.code, 'INVALID_ARG');
  assert.equal((await post('/api/rpc', { method: 'settings.set', params: { theme: 'light' } },
    { Cookie, Origin: 'http://localhost:1234' })).status, 403);
  assert.equal((await fetch(base + '/api/upload', {
    method: 'POST', headers: { Cookie, Origin: base, 'x-qdl-filename': 'fixture.bin' }, body: 'fixture'
  })).status, 400);
  assert.equal((await fetch(base + '/api/upload', {
    method: 'POST',
    headers: {
      Cookie,
      Origin: base,
      'x-qdl-batch': '11111111-1111-4111-8111-111111111111',
      'x-qdl-relpath': encodeURIComponent('../escape.bin')
    },
    body: 'fixture'
  })).status, 400);
  assert.equal((await fetch(base + '/api/file?task=missing', { headers: { Cookie } })).status, 404);
  assert.ok(!stdout.includes(key), 'startup output must not include Web access key');

  const browserPath = process.env.QDL_WEB_BROWSER;
  if (!browserPath) {
    assert.notEqual(process.env.QDL_WEB_REQUIRE_BROWSER, '1', 'QDL_WEB_REQUIRE_BROWSER=1 requires QDL_WEB_BROWSER to be set');
    return;
  }
  const { existsSync } = require('node:fs');
  if (process.env.QDL_WEB_REQUIRE_BROWSER === '1') {
    assert.ok(existsSync(browserPath), 'QDL_WEB_BROWSER does not exist: ' + browserPath);
  }
  // Start a local mock OpenAI server to verify Web chat flow (W03/W04/W08) end-to-end
  let openaiRequests = 0;
  const mockAi = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      openaiRequests += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        id: 'chatcmpl-web-e2e',
        object: 'chat.completion',
        choices: [{
          index: 0,
          message: { role: 'assistant', content: '你好，这是 Web Chrome 端到端测试回复。' },
          finish_reason: 'stop'
        }]
      }));
    });
  });
  await new Promise(resolve => mockAi.listen(0, '127.0.0.1', resolve));
  const aiAddr = mockAi.address();
  const mockAiUrl = `http://127.0.0.1:${aiAddr.port}/v1`;
  t.after(() => mockAi.close());

  const browserProfile = await mkdtemp(join(tmpdir(), 'qdl-web-chrome-'));
  const browser = spawn(browserPath, ['--headless', '--disable-gpu', '--no-proxy-server', '--disable-extensions', '--use-mock-keychain', '--no-first-run', '--no-default-browser-check',
    '--remote-debugging-port=0', '--user-data-dir=' + browserProfile, 'about:blank'], { stdio: 'ignore' });
  t.after(async () => {
    if (browser.pid && browser.exitCode == null && browser.signalCode == null) {
      const stopped = once(browser, 'close');
      browser.kill('SIGTERM');
      await stopped;
    }
    await rm(browserProfile, { recursive: true, force: true, maxRetries: 10, retryDelay: 150 }).catch((err) => {
      if (err?.code !== 'ENOTEMPTY' && err?.code !== 'EBUSY') throw err;
    });
  });
  const port = await wait(() => readFile(join(browserProfile, 'DevToolsActivePort'), 'utf8')
    .then(data => data.split('\n')[0]).catch(() => null));
  const page = await wait(() => fetch('http://127.0.0.1:' + port + '/json/list')
    .then(response => response.json()).then(list => list.find(entry => entry.type === 'page' && entry.url === 'about:blank')));
  const socket = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.addEventListener('open', resolve, { once: true });
    socket.addEventListener('error', reject, { once: true });
  });
  t.after(() => socket.close());
  let requestId = 0;
  async function evaluate(expression) {
    const id = ++requestId;
    return new Promise((resolve, reject) => {
      const listener = (event) => {
        const message = JSON.parse(event.data);
        if (message.id !== id) return;
        socket.removeEventListener('message', listener);
        const error = message.error || message.result.exceptionDetails;
        if (error) reject(new Error(error.exception?.description || JSON.stringify(error.exception?.value) || error.text || error.message));
        else resolve(message.result.result.value);
      };
      socket.addEventListener('message', listener);
      socket.send(JSON.stringify({ id, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
    });
  }
  await new Promise((resolve, reject) => {
    const id = ++requestId;
    const navigated = event => {
      const reply = JSON.parse(event.data);
      if (reply.id !== id) return;
      socket.removeEventListener('message', navigated);
      const failure = reply.error?.message || reply.result?.errorText;
      if (failure) reject(new Error(failure));
      else resolve();
    };
    socket.addEventListener('message', navigated);
    socket.send(JSON.stringify({ id, method: 'Page.navigate', params: { url: base } }));
  });
  await wait(() => evaluate('!!document.querySelector("dialog[open] input[type=password]")'));
  await evaluate(`(() => {
    const modal = document.querySelector('dialog[open]');
    modal.querySelector('input').value = ${JSON.stringify(key)};
    modal.querySelector('.btn-primary').click();
  })()`);
  await wait(() => evaluate('!document.querySelector("dialog[open]") && window.qk?.runtime === "web" && !!window.QKUI'));
  assert.equal(await evaluate('window.qk.app.info().then(info => info.runtime)'), 'Web + Rust');
  // W08: profileInfo.active exposed and desktop float settings hidden in Web runtime
  const activeProfile = await evaluate('window.qk.app.profileInfo().then(p => p.active)');
  assert.equal(activeProfile, profile);
  assert.equal(await evaluate('QKUI.state.settings.featurePreset'), 'minimal');
  assert.equal(await evaluate('!!window.QDLFeatureFactories.ai'), false);
  await wait(() => evaluate('!!document.getElementById("tut-btn-skip")'));
  await evaluate('document.getElementById("tut-btn-skip").click()');
  const hub = (await rpc('hub.config')).result;
  const optOutButton = '!!document.getElementById("optin-btn-decline")';
  if (hub.available && !hub.telemetryRequired) {
    await wait(() => evaluate(optOutButton));
    await evaluate('document.getElementById("optin-btn-decline").click()');
    await wait(async () => (await rpc('hub.config')).result.prompted);
    assert.equal((await rpc('hub.config')).result.optIn, false);
  } else if (hub.available) {
    // Official Beta uses a notice instead of the stable build's consent dialog.
    assert.equal(hub.telemetryRequired, true);
    assert.equal(hub.prompted, true);
    assert.equal(hub.optIn, true);
    assert.equal(hub.telemetryOptIn, true);
    await wait(() => evaluate('QKUI.state.hub.config?.telemetryRequired === true'));
    assert.equal(await evaluate(optOutButton), false);
    assert.equal((await rpc('hub.setOptIn', { optIn: false })).error.code, 'BETA_TELEMETRY_REQUIRED');
  } else {
    assert.equal(hub.available, false);
    assert.equal(hub.optIn, false);
    assert.equal(await evaluate(optOutButton), false);
  }
  await wait(() => evaluate('document.getElementById("feature-welcome").hidden === false'));
  await evaluate("document.querySelector('[data-feature-welcome=standard]').click()");
  await wait(() => evaluate('QKUI.state.settings.featurePreset === "standard"'));
  assert.equal(await evaluate('QKUI.state.settings.cloudArchiveEnabled && QKUI.state.settings.shareLinksEnabled'), true);
  assert.equal(await evaluate('window.QDLFeatureFactories.archive === undefined'), true);
  assert.equal(await evaluate('!!window.Hls || !!window.QDLFeatureFactories.preview'), false);
  assert.equal(await evaluate('QKUI.state.settings.mediaPlayback && QKUI.state.settings.globalCategories'), true);
  assert.equal(await evaluate('QKUI.state.settings.folderLayout && QKUI.state.settings.documentPreview && !QKUI.state.settings.myShares'), true);
  assert.equal(await evaluate('!!QDLFeatureFactories.library'), false);
  assert.equal(await evaluate('typeof QKAPI.fs.library === "function" && typeof QKAPI.auth.qrStart === "function"'), true);
  await evaluate('QKUI.setView("settings")');
  assert.equal(await evaluate('QKUI.state.view'), 'settings');
  assert.equal(await evaluate('Boolean(document.getElementById("btn-hub-check"))'), true);
  assert.equal(await evaluate('document.getElementById("set-float-ball").closest(".setrow").hidden'), true);
  assert.equal(await evaluate('document.getElementById("set-float-unarchive").closest(".setrow").hidden'), true);

  // W03: aiBetaEnabled=false keeps gateway suspended/disabled
  await evaluate('QKUI.setView("features")');
  const agentDisabled = await evaluate('window.qk.agent.status().then(() => false, () => true)');
  assert.equal(agentDisabled, true);
  assert.equal((await rpc('agent.status')).error.code, 'FEATURE_DISABLED');

  // W04: Enable AI Beta, save mock OpenAI config, send message -> exactly 1 assistant bubble, then clear
  await evaluate('document.getElementById("set-ai-beta").click()');
  await wait(() => evaluate('document.querySelector("[data-view=\\"chat\\"]") && !document.querySelector("[data-view=\\"chat\\"]").hidden'));
  await evaluate('QKUI.setView("settings")');
  await wait(() => evaluate('QKUI.state.settings.aiBetaEnabled && !!document.getElementById("agent-status-text")'));
  await evaluate('QKUI.setView("chat")');
  await wait(() => evaluate('QKUI.state.view === "chat" && !!document.getElementById("chat-base-url")'));
  await evaluate(`(() => {
    document.getElementById('chat-base-url').value = ${JSON.stringify(mockAiUrl)};
    document.getElementById('chat-api-key').value = 'sk-web-e2e-test';
    document.getElementById('chat-model').value = 'gpt-4o-mini';
    document.getElementById('chat-btn-save').click();
  })()`);
  await wait(() => evaluate('!document.getElementById("chat-btn-send").disabled && document.getElementById("chat-config-form").hidden'));
  await evaluate(`(() => {
    const inp = document.getElementById('chat-input');
    inp.value = '你好';
    document.getElementById('chat-btn-send').click();
  })()`);
  await wait(() => evaluate('document.querySelectorAll("#chat-messages .chat-msg-assistant").length === 1 && document.getElementById("chat-messages").textContent.includes("Web Chrome 端到端测试回复")'));
  assert.equal(openaiRequests, 1);
  assert.equal(await evaluate('document.querySelectorAll("#chat-messages .chat-msg-assistant").length'), 1);
  await evaluate('document.getElementById("chat-btn-clear").click()');
  await wait(() => evaluate('document.getElementById("chat-messages").textContent.includes("暂无对话") && !QKUI.state.chat?.sending'));
  // Apply from a second client and let the browser receive the change through its normal poll.
  await rpc('features.applyPreset', { mode: 'minimal' });
  await wait(() => evaluate('!QKUI.state.settings.aiBetaEnabled && !document.getElementById("chat-input")'));
  // A preset that turns off the active assistant returns to its switch in Feature Management.
  assert.equal(await evaluate('document.getElementById("set-ai-beta").checked'), false);
  assert.equal(await evaluate('QKUI.state.view'), 'features');
  assert.equal((await rpc('agent.status')).error.code, 'FEATURE_DISABLED');

  // A stale write must fail even before the next poll.
  const old = (await rpc('auth.status')).result.sessionGeneration;
  // Another client ends the session while this tab remains open.
  const generation = (await rpc('auth.status')).result.sessionGeneration;
  assert.equal(await evaluate('QKUI.state.account.sessionGeneration'), generation);
  assert.equal((await rpc('auth.logout')).result, null);
  const next = (await rpc('auth.status')).result.sessionGeneration;
  assert.notEqual(next, generation);
  assert.equal((await rpc('fs.mkdir', { _expectedSessionGeneration: old })).error.code, 'ABORTED');
  const afterLogout = await fetch(base+'/api/events?after=0&transfers=revision',{headers:{Cookie}}).then(r => r.json());
  assert.equal(afterLogout.sessionGeneration, next, 'web events must expose session changes');
  await wait(() => evaluate('QKUI.state.account.sessionGeneration === ' + next));
  assert.equal(await evaluate('QKUI.state.account.loggedIn'), false);
});
