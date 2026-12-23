'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const { range } = require('../src/renderer/virtual-list');
const source = fs.readFileSync(path.join(__dirname, '../src/renderer/tauri-bridge.js'), 'utf8');
const plain = value => JSON.parse(JSON.stringify(value));

test('smoke children isolate the Hub and override inherited proxies without mutating the parent', () => {
  const { smokeEnv } = require('../scripts/build-env');
  const parent = { QDL_HUB_URL: 'https://example.org', https_proxy: 'http://example.org', NO_PROXY: '*' };
  const child = smokeEnv(parent);
  assert.equal(child.QDL_HUB_URL, 'http://127.0.0.1:9');
  assert.equal(child.HTTPS_PROXY, child.https_proxy);
  assert.equal(child.HTTPS_PROXY, child.QDL_HUB_URL);
  assert.equal(child.NO_PROXY, 'localhost,127.0.0.1,::1');
  assert.equal(parent.NO_PROXY, '*');
  assert.equal(parent.QDL_HUB_URL, 'https://example.org');
});

function bridge(invoke, listen = async () => () => {}) {
  const window = { navigator: { platform: 'MacIntel' }, __TAURI__: { core: { invoke }, event: { listen } } };
  vm.runInNewContext(source, { window });
  return window.qk;
}

test('Tauri bridge preserves the renderer contract and named scalar parameters', async () => {
  const calls = [];
  const qk = bridge(async (command, input) => { calls.push([command, plain(input)]); return 'ok'; });
  await qk.fs.info('file-id');
  await qk.fs.crumbs('dir-id');
  await qk.transfer.pause('task-id');
  await qk.transfer.clear(['a', 'b']);
  await qk.settings.set({ downloadParallel: 6 });
  await qk.dialog.openPath('/fixture/file');
  await qk.dialog.saveDir('/fixture');
  await qk.auth.login();
  await qk.app.quit();
  assert.deepEqual(calls, [
    ['qk_call', { method: 'fs.info', params: { fid: 'file-id' } }],
    ['qk_call', { method: 'fs.crumbs', params: { fid: 'dir-id' } }],
    ['qk_call', { method: 'transfer.pause', params: { id: 'task-id' } }],
    ['qk_call', { method: 'transfer.clear', params: { ids: ['a', 'b'] } }],
    ['qk_call', { method: 'settings.set', params: { downloadParallel: 6 } }],
    ['qk_call', { method: 'dialog.openPath', params: { path: '/fixture/file' } }],
    ['qk_call', { method: 'dialog.saveDir', params: { defaultPath: '/fixture' } }],
    ['qk_call', { method: 'auth.login', params: {} }],
    ['qk_call', { method: 'app.quit', params: {} }]
  ]);
  assert.equal(qk.platform, 'darwin');
  assert.equal(qk.dialog.getPathForFile({ path: '/untrusted' }), '');
  // agent/chat 扩展契约：方法名与 crates/quark-agent 的 runtime.handle 分发一致
  await qk.agent.journal(20);
  await qk.agent.mcpConfig();
  await qk.agent.setScope({ writeMode: 'read-only' });
  await qk.chat.history(100);
  await qk.chat.send('你好');
  // journal 返回 { records } 包装时在桥层解包为数组
  const bridge2 = (invoke) => {
    const window = { navigator: { platform: 'MacIntel' }, __TAURI__: { core: { invoke }, event: { listen: async () => () => {} } } };
    vm.runInNewContext(source, { window });
    return window.qk;
  };
  const records = await bridge2(async () => ({ records: [{ seq: 1 }, { seq: 2 }] })).agent.journal(20);
  assert.equal(Array.isArray(records), true, 'journal 应解包 records 为数组');
  assert.equal(records.length, 2);
  assert.deepEqual(calls.slice(-5), [
    ['qk_call', { method: 'agent.journal', params: { limit: 20 } }],
    ['qk_call', { method: 'agent.mcpConfig', params: {} }],
    ['qk_call', { method: 'agent.updateScope', params: { writeMode: 'read-only' } }],
    ['qk_call', { method: 'chat.history', params: { limit: 100 } }],
    ['qk_call', { method: 'chat.send', params: { text: '你好' } }]
  ]);
  // chat.onEvent：Tauri 事件通道 qk:chat-event
  let chatHandler = null;
  const offChat = qk.chat.onEvent(() => {});
  assert.equal(typeof offChat, 'function', 'chat.onEvent 必须返回取消订阅函数');
  offChat();
});

test('Tauri rejects with NEED_LOGIN intact rather than losing its code', async () => {
  const qk = bridge(async () => { throw { code: 'NEED_LOGIN', message: '会话过期', httpStatus: 401 }; });
  await assert.rejects(qk.auth.verify(), error => error.code === 'NEED_LOGIN' && error.httpStatus === 401);
});

test('Tauri listener disposal before asynchronous registration closes the listener', async () => {
  let resolve;
  let stopped = 0;
  let handler;
  let received = 0;
  const qk = bridge(async () => {}, async (name, cb) => {
    assert.equal(name, 'qk:auth-changed');
    handler = cb;
    await new Promise(r => { resolve = r; });
    return () => { stopped++; };
  });
  const off = qk.auth.onChange(() => { received++; });
  off();
  handler({ payload: { loggedIn: true } });
  resolve();
  await new Promise(r => setImmediate(r));
  assert.equal(stopped, 1);
  assert.equal(received, 0);
});

test('virtual rows remain bounded across a million items and preserve complete scroll extent', () => {
  for (const count of [0, 1, 100, 5001, 1000000]) {
    for (const top of [0, 100, count * 23, count * 46, Number.MAX_SAFE_INTEGER]) {
      const r = range(count, top, 720, 46, 8);
      assert.ok(r.start >= 0 && r.end <= count && r.start <= r.end);
      assert.ok(r.end - r.start <= Math.ceil(720 / 46) + 17);
      assert.equal(r.before + (r.end - r.start) * 46 + r.after, count * 46);
    }
  }
  assert.equal(range(5001, 5001 * 46, 720, 46, 8).end, 5001);
});

// Launch only a fresh project-specific headless browser profile, never the user's browser session.
const browserPath=[process.env.QCK_BROWSER_PATH,process.env.CHROME_BIN,
  process.platform==='darwin'?'/Applications/Google Chrome.app/Contents/MacOS/Google Chrome':null,
  process.platform==='win32'?path.join(process.env.PROGRAMFILES||'C:/Program Files','Google/Chrome/Application/chrome.exe'):null,
  '/usr/bin/google-chrome','/usr/bin/chromium'].find(p=>p&&fs.existsSync(p));
test('renderer DOM: virtual paging, file operations, transfers, settings and account lifecycle', { skip: !browserPath, timeout: 100000 }, async t => {
  const os = require('node:os');
  const { spawn } = require('node:child_process');
  const { pathToFileURL } = require('node:url');
  const sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds));
  const failures = [];
  let browser;
  for (const startupMs of [35000, 25000]) {
    const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'qck-tauri-renderer-'));
    const child = spawn(browserPath, ['--headless', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
      '--disable-dev-shm-usage',
      '--remote-debugging-port=0', '--remote-debugging-address=127.0.0.1', '--window-size=1280,900',
      '--user-data-dir=' + profile, 'about:blank'], { stdio: ['ignore', 'ignore', 'pipe'] });
    let browserLog = '';
    let spawnError;
    child.on('error', error => { spawnError = error; });
    child.stderr.on('data', chunk => { browserLog = (browserLog + chunk).slice(-3000); });
    const stop = async () => {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        const exited = new Promise(resolve => child.once('exit', resolve));
        child.kill('SIGTERM');
        const killTimer = setTimeout(() => child.kill('SIGKILL'), 3000);
        try { await exited; } finally { clearTimeout(killTimer); }
      }
      fs.rmSync(profile, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    };
    const portFile = path.join(profile, 'DevToolsActivePort');
    const deadline = Date.now() + startupMs;
    while (!spawnError && child.exitCode === null && child.signalCode === null && Date.now() < deadline) {
      let port;
      try {
        // Chromium can hold this file open while writing the port on Windows.
        port = /^(\d+)\r?\n/.exec(fs.readFileSync(portFile, 'utf8'))?.[1];
      } catch (error) {
        if (!['ENOENT', 'EBUSY', 'EPERM'].includes(error.code)) {
          await stop();
          throw error;
        }
      }
      port ||= /DevTools listening on ws:\/\/127\.0\.0\.1:(\d+)\//.exec(browserLog)?.[1];
      if (port) {
        try {
          const targets = await (await fetch('http://127.0.0.1:' + port + '/json/list', {
            signal: AbortSignal.timeout(1000),
          })).json();
          const endpoint = targets.find(item => item.type === 'page')?.webSocketDebuggerUrl;
          if (endpoint) {
            browser = { endpoint, stop };
            break;
          }
        } catch { /* Chrome can announce the port before its first page is ready. */ }
      }
      await sleep(100);
    }
    if (browser) break;
    failures.push(spawnError?.message || browserLog.trim() ||
      (child.exitCode !== null || child.signalCode !== null
        ? 'browser exited before the first page was ready'
        : 'no project debug page became ready in ' + startupMs + ' ms'));
    await stop();
  }
  if (!browser) throw new Error('Headless browser startup failed: ' + failures.join(' | '));
  let socket;
  t.after(async () => {
    if (socket) socket.close();
    await browser.stop();
  });
  socket = new WebSocket(browser.endpoint);
  await new Promise((resolve, reject) => { socket.addEventListener('open', resolve, { once: true }); socket.addEventListener('error', reject, { once: true }); });
  const pending = new Map();
  let seq = 0;
  socket.addEventListener('message', event => {
    const message = JSON.parse(event.data);
    if (!message.id || !pending.has(message.id)) return;
    const { resolve, reject } = pending.get(message.id);
    pending.delete(message.id);
    if (message.error) reject(new Error(message.error.message)); else resolve(message.result);
  });
  function cdp(method, params = {}) {
    return new Promise((resolve, reject) => { const id = ++seq; pending.set(id, { resolve, reject }); socket.send(JSON.stringify({ id, method, params })); });
  }
  async function evaluate(expression) {
    const r = await cdp('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ': ' + (r.exceptionDetails.exception?.description || ''));
    return r.result.value;
  }
  async function until(expression, label) {
    const expires = Date.now() + 5000;
    while (!(await evaluate(expression))) {
      if (Date.now() >= expires) {
        const diag = await evaluate('(() => { const lw = document.getElementById("listwrap"); const row = document.querySelector(".row"); return { view: window.QKUI?.state?.view, items: window.QKUI?.state?.items?.length, scrollTop: lw?.scrollTop, scrollHeight: lw?.scrollHeight, clientHeight: lw?.clientHeight, firstFid: row?.dataset?.fid, rows: document.querySelectorAll(".row").length }; })()').catch(() => null);
        throw new Error('Renderer fixture timed out: ' + label + (diag ? ' ' + JSON.stringify(diag) : ''));
      }
      await new Promise(r => setTimeout(r, 25));
    }
  }
  async function click(selector) {
    await until('!!document.querySelector(' + JSON.stringify(selector) + ')', selector);
    await evaluate('document.querySelector(' + JSON.stringify(selector) + ').click()');
  }
  await cdp('Page.enable');
  await cdp('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await cdp('Page.addScriptToEvaluateOnNewDocument', { source: `
    window.__fixtureCalls = [];
    window.__fixtureListeners = {};
    const hubBeforeAuth = new URLSearchParams(location.search).has('hubBeforeAuth');
    const deltaTransfersOnBoot = new URLSearchParams(location.search).has('deltaTransfers');
    if (hubBeforeAuth) {
      window.__hubPollIntervals = new Map();
      const now = Date.now.bind(Date);
      window.__hubTestElapsed = 0;
      Date.now = () => now() + window.__hubTestElapsed;
      const startInterval = window.setInterval.bind(window);
      const clearInterval = window.clearInterval.bind(window);
      window.setInterval = (callback, delay, ...args) => {
        const id = startInterval(callback, delay, ...args);
        if (delay === 30 * 1000) __hubPollIntervals.set(id, callback);
        return id;
      };
      window.clearInterval = id => { __hubPollIntervals.delete(id); clearInterval(id); };
    }
    window.__fixtureEmit = (name, payload) => (window.__fixtureListeners[name] || []).forEach(cb => cb({payload:structuredClone(payload)}));
    window.__fixture = {
      account:{loggedIn:true,expired:false,nickname:'Fixture',userId:'fixture-user'},
      settings:{downloadDir:'/fixture',askDownloadDir:false,uploadConcurrency:2,downloadConcurrency:2,downloadParallel:16,downloadStrategy:'auto',downloadChannel:'standard',uploadPartConcurrency:3,theme:'light',aiBetaEnabled:false,serverOptIn:hubBeforeAuth,serverPrompted:true,tutorialSeen:true},
      tasks:[], names:{}, serial:0, customSaveDir:null, deltaTransfers: deltaTransfersOnBoot,
      hubLatest:{
        ok:true,hasUpdate:true,currentVersion:'1.0.0',latestVersion:'1.0.1',
        channel:'stable',releaseDate:'2026-11-23',
        changelog:'• 下载引擎提速 2x\\n• 修复深层面包屑鼠标导航',
        notice:'欢迎体验新版直链更新通道',
        recommendedAssetKey:'macos-arm64',
        recommendedAsset:{filename:'QuarkDriveLite-1.0.1.zip',size:8388608,sha256:'a'.repeat(64),url:'https://example.invalid/downloads/QuarkDriveLite-1.0.1.zip'},
        assets:{'macos-arm64':{filename:'QuarkDriveLite-1.0.1.zip',size:8388608,sha256:'a'.repeat(64),url:'https://example.invalid/downloads/QuarkDriveLite-1.0.1.zip'}},
        signatureVerified:true,serverRegion:'海外节点 · Tokyo (JP)'
      }
    };
    window.__TAURI__ = {
      event: { listen: async (name, cb) => {
        (window.__fixtureListeners[name] ||= []).push(cb);
        return () => { window.__fixtureListeners[name] = window.__fixtureListeners[name].filter(fn => fn !== cb); };
      } },
      core: { invoke: async (command, request) => {
        window.__fixtureCalls.push(request);
        const p = request.params;
        const fixture = window.__fixture;
        const item = n => ({fid:String(n), name:fixture.names[n] || 'fixture-'+n+'.txt', dir:false, size:n, updatedAt:1, ext:'txt'});
        const snapshot = value => structuredClone(value);
        const emitTasks = () => window.__fixtureEmit('qk:transfer-update', fixture.tasks);
        switch (request.method) {
          case 'auth.status':
            if (hubBeforeAuth) await new Promise(resolve => { window.__completeBootAuth = resolve; });
            return snapshot(fixture.account);
          case 'auth.verify': return snapshot(fixture.account);
          case 'auth.login':
            if (fixture.failLoginCode) throw {code:fixture.failLoginCode,message:'login timeout'};
            fixture.account={loggedIn:true,expired:false,nickname:'Fixture',userId:'fixture-user'};window.__fixtureEmit('qk:auth-changed',fixture.account);return snapshot(fixture.account);
          case 'auth.qrStart':
            if (fixture.holdQr) return new Promise(resolve => fixture.sendQr = resolve);
            return {token:'qr-tok-1',requestId:'qr-req-1',qrUrl:'https://su.quark.cn/4_test',qrSvg:'<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 21 21"><rect width="21" height="21" fill="#fff"/></svg>',expiresInSec:180};
          case 'auth.qrCancel':
            return { canceled: true };
          case 'auth.qrPoll': {
            const st = fixture.qrPollStatus || 'ok';
            if (st === 'ok') {
              fixture.account={loggedIn:true,expired:false,nickname:'FixtureQR',userId:'fixture-qr',fastCredReady:true};
              window.__fixtureEmit('qk:auth-changed',fixture.account);
            }
            return {state:st,account:st==='ok'?snapshot(fixture.account):null};
          }
          case 'auth.keepalive':
            return {ok:true,refreshed:false};
          case 'coupon.check':
            return fixture.couponCheck || {available:false,productId:'',durationSec:0,ratio:1};
          case 'coupon.consume':
            return fixture.couponReply || {consumed:true,effective:true,accelRatio:2,productId:p.productId||'c-30s',durationSec:p.durationSec||30,expiresAtMs:Date.now()+30000};
          case 'auth.logout': fixture.account={loggedIn:false,expired:false};window.__fixtureEmit('qk:auth-changed',fixture.account);return snapshot(fixture.account);
          case 'auth.quota':
            if (fixture.rejectQuota) throw new Error('Fixture quota unavailable');
            return snapshot(fixture.quota || {total:1000000, used:1, free:999999});
          case 'auth.getUserInfo':
            if (fixture.deferUserInfo) await new Promise(resolve => { window.__finishUserInfo = resolve; });
            return snapshot(fixture.account);
          case 'agent.status': return {enabled:false,running:false,writeMode:'read-only',remoteRoots:[],localReadRoots:[],localWriteRoots:[],connections:0};
          case 'agent.journal': return {records:[]};
          case 'agent.mcpConfig': return {mcpServers:{'quark-mini':{command:'node',args:['/fixture/agent/adapters/agent-mcp.js']}}};
          case 'chat.status': return {configured:false,hasKey:false,baseUrl:'',model:'',running:false};
          case 'chat.history': return [];
          case 'hub.config': return {available:true,optIn:!!fixture.settings.serverOptIn,prompted:!!fixture.settings.serverPrompted,telemetryOptIn:!!fixture.settings.telemetryOptIn,baseUrl:'https://example.invalid',region:'海外节点 · Tokyo (JP)',currentVersion:'1.0.0',recommendedAssetKey:'macos-arm64',cryptoSummary:'HTTPS TLS 1.3 + X25519/AES-256-GCM 端到端加密 + Ed25519 签名校验'};
          case 'hub.setOptIn': fixture.settings.serverOptIn=!!p.optIn;fixture.settings.serverPrompted=true;fixture.settings.telemetryOptIn=!!p.optIn&&(p.includeTelemetry===true||fixture.settings.telemetryOptIn===true);return {available:true,optIn:fixture.settings.serverOptIn,prompted:true,telemetryOptIn:!!fixture.settings.telemetryOptIn,baseUrl:'https://example.invalid',region:'海外节点 · Tokyo (JP)',currentVersion:'1.0.0',recommendedAssetKey:'macos-arm64',cryptoSummary:'HTTPS TLS 1.3 + X25519/AES-256-GCM 端到端加密 + Ed25519 签名校验'};
          case 'hub.checkUpdate': {
            if (!fixture.settings.serverOptIn) throw {code:'OPT_IN_REQUIRED',message:'未开启连接'};
            if (fixture.failUpdateCheck) throw {code:'NETWORK',message:'fixture network unavailable'};
            if (fixture.delayUpdateCheck) await new Promise(resolve => fixture.releaseUpdateCheck=resolve);
            return snapshot(fixture.hubLatest);
          }
          case 'hub.downloadUpdate': {
            if (!fixture.settings.serverOptIn) throw {code:'OPT_IN_REQUIRED',message:'未开启连接'};
            window.__fixtureEmit('qk:update-progress',{phase:'done',filename:'QuarkDriveLite-1.0.1.zip',downloaded:8388608,total:8388608,percent:100,verified:true});
            return {ok:true,path:'/fixture/QuarkDriveLite-1.0.1.zip',filename:'QuarkDriveLite-1.0.1.zip',size:8388608,sha256:'a'.repeat(64),verified:true};
          }
          case 'hub.sendTelemetry': {
            if (!fixture.settings.serverOptIn || !fixture.settings.telemetryOptIn) throw {code:'TELEMETRY_OPT_IN_REQUIRED',message:'未授权遥测'};
            return {ok:true,encrypted:true};
          }
          case 'hub.submitFeedback': {
            if (!fixture.settings.serverOptIn) throw {code:'OPT_IN_REQUIRED',message:'未开启连接'};
            const nextId = fixture.feedbackItems ? (fixture.feedbackItems.length + 42) : 42;
            const now = Date.now();
            const entry = {
              id: nextId,
              createdAt: now,
              updatedAt: now,
              status: 'open',
              appVersion: '1.0.0',
              category: p.category || 'other',
              message: String(p.message || ''),
              adminNote: null,
              hasAdminReply: false,
              lastSender: 'user',
              replyCount: 0,
              messages: []
            };
            fixture.feedbackItems = fixture.feedbackItems || [];
            fixture.feedbackItems.unshift(entry);
            return {ok:true,id:nextId,status:'open',createdAt:now,encrypted:true,includedLogs:!!p.includeLogs};
          }
          case 'hub.listFeedback': {
            if (!fixture.settings.serverOptIn) throw {code:'OPT_IN_REQUIRED',message:'未开启连接'};
            if (fixture.failFeedbackHistory) throw {code:'NETWORK',message:'fixture network unavailable'};
            return {ok:true,items:snapshot(fixture.feedbackItems || [])};
          }
          case 'hub.replyFeedback': {
            if (!fixture.settings.serverOptIn) throw {code:'OPT_IN_REQUIRED',message:'未开启连接'};
            const items = fixture.feedbackItems || [];
            const target = items.find(x => x.id === Number(p.feedbackId));
            if (!target) throw {code:'NOT_FOUND',message:'未找到该反馈'};
            const reply = {id: Date.now(), sender: 'user', message: String(p.message || '').trim(), createdAt: Date.now()};
            target.messages.push(reply);
            target.replyCount = target.messages.length;
            target.lastSender = 'user';
            target.updatedAt = reply.createdAt;
            return {ok:true,reply,updatedAt:reply.createdAt};
          }
          case 'hub.logPreview': return {calls:[{method:'fs.list',count:1,errorCount:1,slowCount:0,meanMs:27,maxMs:27},{method:'fs.search',count:1,successCount:1,errorCount:0,slowCount:0,meanMs:49,maxMs:49}],logs:[{ts:1763817600000,level:'info',category:'lifecycle',code:'APP_START',msg:'app started (darwin/aarch64)'}]};
          case 'hub.installUpdate': return {ok:true,mode:'installer_launched',restarting:false,path:p.path||'',message:'已启动一键升级'};
          case 'hub.openReleasePage': return {ok:true,url:'https://github.com/xiaodianshiuwu/quark-drive-lite/releases/latest'};
          case 'hub.runtimeStatus': return {ok:true,tuning:{version:0,dirDetailNegCacheMs:300000,dirDetailConcurrency:2},hotUi:{activeVersion:null}};
          case 'hub.applyUiHotfix': return {ok:true,applied:false,needsReload:false};
          case 'hub.reloadUi': return {ok:true,mode:'builtin'};
          case 'hub.uiReady': return {ok:true,activeVersion:null,tuning:{version:0,dirDetailNegCacheMs:300000,dirDetailConcurrency:2}};
          case 'hub.rollbackUi': return {ok:true,rolledBack:true};
          case 'hub.recordEvent': return {ok:true};
          case 'settings.get': return snapshot(fixture.settings);
          case 'settings.set':
            if(fixture.rejectModuleSave && p.textPreview) throw {code:'LOCAL_IO',message:'保存失败'};
            Object.assign(fixture.settings,p);return snapshot(fixture.settings);
          case 'preview.open':return {mime:'text/plain',text:'Preview fixture'};
          case 'preview.close':return {};
          case 'fs.library': {
            if (p.action==='shares') return {list:[{name:'Example',url:'https://pan.quark.cn/s/demo',status:1,visits:1}]};
            return {list:[]};
          }
          case 'fs.crumbs': {
            if (fixture.holdCrumbs && p.fid==='folder-A') return new Promise(resolve=>fixture.releaseCrumbs=resolve);
            if (fixture.crumbFailure) throw {code:'NETWORK',message:'路径服务暂不可用'};
            if (fixture.selfOnlyCrumbs && p.fid==='folder-deep') return [{fid:'folder-deep',name:'二级目录'}];
            if (fixture.ancestorCrumbs && p.fid==='folder-deep') return [{fid:'0',name:'全部文件'},{fid:'folder-A',name:'一级目录'}];
            if (p.fid==='folder-4') return [{fid:'0',name:'全部文件'},{fid:'folder-1',name:'新建文件夹'},{fid:'folder-2',name:'新建文件夹2'},{fid:'folder-3',name:'新建文件夹3'},{fid:'folder-4',name:'新建文件夹4'}];
            return [{fid:'0',name:'全部文件'}];
          }
          case 'fs.info': {
            if (p.fid==='folder-deep') return {fid:'folder-deep',name:'二级目录',dir:true,pdirFid:'folder-A',fullPath:'/全部文件/一级目录/二级目录'};
            if (p.fid==='folder-A') return {fid:'folder-A',name:'一级目录',dir:true,pdirFid:'0',fullPath:[{fid:'0',name:'全部文件'},{fid:'folder-A',name:'一级目录'}],includeItems:3};
            const fallbackName = fixture.names[p.fid] || (/^\\d+$/.test(String(p.fid)) ? ('fixture-' + p.fid + '.txt') : ('项目-' + p.fid));
            return {
              fid:p.fid, name:fallbackName, dir:false, pdirFid:'0',
              size: Number(p.fid) || 2048, formatType:'text/plain', source:'UPLOAD',
              fullPath:'/全部文件/' + fallbackName,
              md5:'d41d8cd98f00b204e9800998ecf8427e', sha1:'da39a3ee5e6b4b0d3255bfef95601890afd80709',
              duration: p.fid==='tool-video' ? 125 : 0, fps: p.fid==='tool-video' ? 60 : 0,
              operatedAt: 1763817600000, createdAt: 1763810000000, updatedAt: 1763817600000
            };
          }
          case 'fs.dirDetail': {
            if (fixture.detailOutage && !fixture.detailRecovered) throw {code:'SERVER',httpStatus:500,bizCode:15000,message:'fixture unavailable'};
            const sizes = { 'folder-A': { size: 190124525, items: 7 }, 'folder-B': { size: 41943040, items: 3 } };
            const hit = sizes[p.fid] || { size: 1048576, items: 2 };
            return { fid: p.fid, finished: true, size: hit.size, items: hit.items };
          }
          case 'fs.revisions': {
            if (p.page === 2) return { hasMore: false, list: [{version:2},{version:1,fid:p.fid,size:32}] };
            return {
              hasMore: true,
              list: [
                { version: 3, fid: p.fid, name: 'doc.txt', size: 8192, updatedAt: 1763817600000, current: true },
                { version: 2, fid: p.fid, name: 'doc.txt', size: 6144, updatedAt: 1763731200000, current: false }
              ]
            };
          }
          case 'fs.revertRevision': return { ok: true, fid: p.fid, version: p.version };
          case 'fs.storageDetail': {
            return {
              total: 2000000000,
              items: [
                { key: 'UPLOAD', label: '本地上传', size: 1200000000, count: 42 },
                { key: 'SAVE_AS_ALL', label: '分享转存', size: 600000000, count: 19 },
                { key: 'UNARCHIVE', label: '在线解压', size: 200000000, count: 8 }
              ]
            };
          }
          case 'archive.rightTimes': return { baseEnough: true, extendLeft: 3 };
          case 'archive.targetDir': return { dirFid: 'folder-A', dirName: '一级目录', exists: true };
          case 'archive.preview': {
            if (fixture.archivePwdRequired && p.pwd !== 'secret123') {
              throw { code: p.pwd ? 'ARCHIVE_PWD_ERROR' : 'ARCHIVE_NEED_PWD', message: p.pwd ? '解压密码错误' : '压缩包需要密码' };
            }
            if (p.pathNo === '1') {
              return { finish: true, totalFileCount: 3, page: 1, size: 100, count: 1, tqGap: 500, list: [{ name: 'inside.md', isFolder: false, path: 'docs/inside.md', pathNo: '1/1', size: 2048, updatedAt: 1763817600000 }] };
            }
            if (p.page === 2) {
              await new Promise(resolve => setTimeout(resolve, 100));
              if (fixture.archivePageFailsOnce) {
                fixture.archivePageFailsOnce = false;
                throw { code: 'NETWORK', message: '下一页暂时无法取得' };
              }
              return { finish: true, totalFileCount: 3, page: 2, size: 100, count: 3, tqGap: 500,
                list: [{ name: 'notes.txt', isFolder: false, path: 'notes.txt', pathNo: '3', size: 12 }] };
            }
            return {
              finish: true, totalFileCount: 3, page: 1, size: 100, count: 3, tqGap: 500,
              list: [
                { name: 'docs', isFolder: true, path: 'docs', pathNo: '1', size: 0, updatedAt: 1763817600000 },
                { name: 'readme.txt', isFolder: false, path: 'readme.txt', pathNo: '2', size: 1024, updatedAt: 1763817600000 }
              ]
            };
          }
          case 'archive.unarchive': {
            if (fixture.archiveConflictOnce && (p.conflictMode || 1) === 1) {
              fixture.archiveConflictOnce = false;
              throw { code: 'CONFLICT', bizCode: 23008, message: '目标目录已存在同名文件' };
            }
            return { taskId: 'unzip-task-1', finish: false, status: 'running' };
          }
          case 'archive.queryTask': {
            return { taskId: p.taskId, status: 'finish', statusCode: 2, progress: 100, done: true, failed: false, message: '' };
          }
          case 'recycle.list': {
            const rlist = fixture.recycleItems || [
              { recordId: 'rec-1', fid: 'rf-1', name: '旧报告.pdf', dir: false, ext: 'pdf', size: 524288, pdirFid: '0', pdirName: '全部文件', deletedAt: 1763817600000, remainMs: 7 * 86400000 },
              { recordId: 'rec-2', fid: 'rf-2', name: '草稿目录', dir: true, ext: '', size: 0, pdirFid: 'folder-A', pdirName: '一级目录', deletedAt: 1763817600000, remainMs: 2 * 86400000 }
            ];
            return { list: snapshot(rlist), total: rlist.length, page: 1, size: 50, hasMore: false };
          }
          case 'clipboard.readText':
            return { text: String(fixture.clipboardText || '') };
          case 'share.parse':
            return { items: [] };
          case 'share.token': {
            const id = String(p.pwdId || '');
            if (!id) throw { code: 'INVALID_ARG', message: '缺少 pwdId' };
            if (fixture.shareRequirePwd && p.passcode !== fixture.shareRequirePwd) {
              throw {
                code: p.passcode ? 'SHARE_BAD_PASSCODE' : 'SHARE_NEED_PASSCODE',
                message: p.passcode ? '提取码不正确，请重新输入' : '该分享已加密，请输入提取码'
              };
            }
            return {
              pwdId: id,
              url: 'https://pan.quark.cn/s/' + id,
              stoken: 'tok_' + id,
              title: fixture.shareTitle || '测试外链合集',
              fileNum: 2,
              expiredType: 1,
              expiredAt: 1900000000000,
              isOwner: false,
              author: { nickname: '分享测试者', avatar: '' }
            };
          }
          case 'share.detail': {
            const pdir = String(p.pdirFid || '0');
            if (pdir === 'share-dir-1') {
              return {
                items: [
                  { fid: 'share-sub-1', name: '手册.md', dir: false, size: 1200, updatedAt: 1763817600000, createdAt: 1763817600000, category: 3, ext: 'md', pdirFid: pdir, shareFidToken: 'sft_sub_1' }
                ],
                total: 1, page: 1, size: 100, hasMore: false, pdirFid: pdir, isOwner: false
              };
            }
            return {
              items: [
                { fid: 'share-dir-1', name: '教程资料', dir: true, size: 0, updatedAt: 1763817600000, createdAt: 1763817600000, category: 0, ext: '', pdirFid: '0', shareFidToken: 'sft_dir_1' },
                { fid: 'share-file-1', name: '安装包.zip', dir: false, size: 4096, updatedAt: 1763817600000, createdAt: 1763817600000, category: 5, ext: 'zip', pdirFid: '0', shareFidToken: 'sft_file_1' }
              ],
              total: 2, page: 1, size: 100, hasMore: false, pdirFid: '0', isOwner: false
            };
          }
          case 'share.save':
            return { taskId: 'share-save-task-1', done: true, tqGap: 300 };
          case 'recycle.recover': {
            const ids = new Set(p.recordIds || []);
            if (fixture.recycleItems) fixture.recycleItems = fixture.recycleItems.filter(x => !ids.has(x.recordId));
            return { taskId: '', done: true };
          }
          case 'recycle.remove': {
            if (p.clearAll) {
              fixture.recycleItems = [];
            } else {
              const ids = new Set(p.recordIds || []);
              if (fixture.recycleItems) fixture.recycleItems = fixture.recycleItems.filter(x => !ids.has(x.recordId));
            }
            return { taskId: '', done: true };
          }
          case 'fs.list': {
            if (fixture.detailOutage) return {list:Array.from({length:12},(_,i)=>({
              fid:'outage-'+i,name:'test-'+i,dir:true,size:0
            })),total:12,hasMore:false};
            if (fixture.holdPage) return new Promise(resolve => fixture.releasePage=resolve);
            if (!fixture.account.loggedIn) throw {code:'NEED_LOGIN',message:'请先登录'};
            if (fixture.folderOpsMode) {
              const tree = fixture.folderTree || {};
              if (fixture.scanProbe && String(p.pdirFid).startsWith('stress-')) {
                fixture.scanProbe.active++;
                fixture.scanProbe.peak = Math.max(fixture.scanProbe.active, fixture.scanProbe.peak);
                await new Promise(resolve => setTimeout(resolve, 4));
                fixture.scanProbe.active--;
              }
              const rawList = tree[p.pdirFid] || [];
              const deleted = fixture.deletedFids || new Set();
              const filtered = rawList.filter(it => !deleted.has(it.fid));
              const size = Number(p.size) || 100;
              const page = Number(p.page) || 1;
              const start = (page - 1) * size;
              const slice = filtered.slice(start, start + size);
              return {list:slice,total:filtered.length,page,size,hasMore:start+size<filtered.length};
            }
            if (fixture.cloudToolsMode) {
              const list = [
                {fid:'folder-A',name:'一级目录',dir:true,size:0,updatedAt:1763817600000,pdirFid:'0'},
                {fid:'folder-B',name:'素材归档',dir:true,size:0,updatedAt:1763817600000,pdirFid:'0'},
                {fid:'tool-zip',name:'工程源码包.zip',dir:false,size:15728640,updatedAt:1763817600000,ext:'zip',category:5,pdirFid:'0'},
                {fid:'tool-video',name:'演示录屏.mp4',dir:false,size:52428800,updatedAt:1763817600000,ext:'mp4',category:1,pdirFid:'0'}
              ];
              return {list,total:list.length,page:1,size:p.size,hasMore:false};
            }
            if (fixture.deepMode) {
              const map = {
                '0': [{fid:'folder-1',name:'新建文件夹',dir:true,pdirFid:'0'}],
                'folder-1': [{fid:'folder-2',name:'新建文件夹2',dir:true,pdirFid:'folder-1'}],
                'folder-2': [{fid:'folder-3',name:'新建文件夹3',dir:true,pdirFid:'folder-2'}],
                'folder-3': [{fid:'folder-4',name:'新建文件夹4',dir:true,pdirFid:'folder-3'}],
                'folder-4': [{fid:'deep-file',name:'深层文档.pdf',dir:false,size:4096,updatedAt:2,ext:'pdf',pdirFid:'folder-4'}]
              };
              const list = map[p.pdirFid] || [];
              return {list,total:list.length,page:1,size:p.size,hasMore:false};
            }
            if (fixture.navigationMode) {
              const list=p.pdirFid==='0'?[{fid:'folder-A',name:'一级目录',dir:true,pdirFid:''}]:p.pdirFid==='folder-A'?[{fid:'folder-deep',name:'二级目录',dir:true,pdirFid:'folder-A'}]:[{fid:'inside-file',name:'子目录内容.txt',dir:false,pdirFid:'folder-deep'}];
              return {list,total:list.length,page:1,size:p.size,hasMore:false};
            }
            if (fixture.directoryMode) return {list:[{fid:'folder-A',name:'Target A',dir:true},{fid:'folder-B',name:'Target B',dir:true}],total:2,page:1,size:p.size,hasMore:false};
            const start=(p.page-1)*p.size;
            return {list:Array.from({length:Math.min(p.size,5100-start)},(_,i)=>item(start+i+1)),total:5100,page:p.page,size:p.size,hasMore:start+p.size<5100};
          }
          case 'fs.category': return {
            list:Array.from({length:p.size},(_,i)=>item(10000+(p.page-1)*p.size+i)),
            total:p.size*2,page:p.page,size:p.size,hasMore:p.page===1
          };
          case 'fs.search': return {list:fixture.searchFolder?[{fid:'folder-deep',name:'二级目录',dir:true,pdirFid:'folder-A'}]:[item(7000)],total:1,page:1,size:p.size,hasMore:false};
          case 'fs.mkdir': case 'fs.move': case 'fs.copy': return {done:true};
          case 'fs.remove': {
            if (fixture.asyncDeleteMode) {
              fixture.deletedFids = fixture.deletedFids || new Set();
              (p.fids || []).forEach(id => fixture.deletedFids.add(String(id)));
              fixture.asyncTaskPolls = 0;
              return {done:false, taskId:'del-task-1'};
            }
            return {done:true};
          }
          case 'fs.taskStatus': {
            fixture.asyncTaskPolls = (fixture.asyncTaskPolls || 0) + 1;
            const targetPolls = fixture.asyncTaskDoneAfter || 1;
            const done = fixture.asyncTaskPolls >= targetPolls;
            if (done && Array.isArray(fixture.recycleAddedOnTaskDone) && fixture.recycleAddedOnTaskDone.length) {
              fixture.recycleItems = (fixture.recycleAddedOnTaskDone.splice(0)).concat(fixture.recycleItems || []);
            }
            return (p.taskIds || []).map(id => ({taskId:id, status: done ? 2 : 1, done}));
          }
          case 'fs.rename': fixture.names[p.fid]=p.name;return {done:true};
          case 'transfer.sync': {
            if (!fixture.deltaTransfers) throw {code:'INVALID_ARG',message:'legacy transfer backend'};
            const revision = fixture.transferRevision || 1;
            if (p.after === revision) return fixture.transferSummary ? {revision,summary:snapshot(fixture.transferSummary)} : {revision};
            const res = {revision,full:p.after == null,tasks:snapshot(p.after == null ? fixture.tasks : fixture.changedTasks)};
            if (fixture.transferSummary) res.summary = snapshot(fixture.transferSummary);
            return res;
          }
          case 'transfer.activity': return fixture.activity || { running: 0, pending: 0, done: 0, total: 0, transferred: 0, downloadSpeed: 0, uploadSpeed: 0 };
          case 'transfer.list': {
            if (fixture.holdTransfers) return new Promise(resolve => fixture.releaseTransfers=resolve);
            return snapshot(fixture.tasks);
          }
          case 'transfer.upload': case 'transfer.download': {
            const upload=request.method==='transfer.upload';
            if (upload && typeof fixture.onUpload === 'function') {
              return fixture.onUpload(p, emitTasks);
            }
            const paths=upload?p.localPaths:p.fids;
            const ids=paths.map((value,i) => {
              const id='task-'+(++fixture.serial);
              fixture.tasks.push({id,kind:upload?'upload':'download',name:upload?value.split('/').pop():p.names[i],status:'running',size:100,transferred:25,speed:1,eta:75,localPath:upload?value:'/fixture/'+p.names[i],localDir:'/fixture'});
              return id;
            });
            emitTasks();
            if (upload && p.detailed) {
              return { taskIds: ids, createdDirs: 0, totalDirs: 0, fileCount: ids.length, skippedCount: 0 };
            }
            return ids;
          }
          case 'transfer.pause': case 'transfer.resume': case 'transfer.retry': case 'transfer.cancel': {
            fixture.tasks.find(task=>task.id===p.id).status=({'transfer.pause':'paused','transfer.resume':'running','transfer.retry':'running','transfer.cancel':'canceled'})[request.method];
            emitTasks();return null;
          }
          case 'transfer.clear': fixture.tasks=fixture.tasks.filter(task=>!p.ids.includes(task.id));emitTasks();return null;
          case 'transfer.remove': {
            const requested = new Set(p.ids);
            let removed = 0;
            fixture.tasks = fixture.tasks.filter(task => {
              if (!requested.has(task.id) || ['running','pending'].includes(task.status)) return true;
              removed++; return false;
            });
            emitTasks();
            return {removed, skipped:requested.size-removed,cleanupFailed:0};
          }
          case 'transfer.pauseAll': {
            let count=0;fixture.tasks.forEach(t=>{if(t.status==='running'||t.status==='queued'){t.status='paused';t.speed=0;count++;}});
            emitTasks();return {count};
          }
          case 'transfer.resumeAll': {
            let count=0;fixture.tasks.forEach(t=>{if(t.status==='paused'){t.status='running';t.speed=2048;count++;}});
            emitTasks();return {count};
          }
          case 'transfer.retryFailed': {
            let count=0;fixture.tasks.forEach(t=>{if(t.status==='error'){t.status='running';t.error='';t.speed=2048;count++;}});
            emitTasks();return {count};
          }
          case 'transfer.openItem': return null;
          case 'dialog.pickDirs': return ['/fixture/local-backup'];
          case 'dialog.pickFiles': return ['/fixture/local-upload.bin'];
          case 'dialog.saveDir': return fixture.customSaveDir || '/fixture';
          case 'app.profileInfo':
            return snapshot(fixture.profile ||= {active:'/fixture/profile',default:'/fixture/profile',pending:null,managed:true});
          case 'app.scheduleProfileMove':
            fixture.profile.pending=p.target;
            return snapshot(fixture.profile);
          case 'app.info': return {version:'1.0.0',runtime:'Tauri 2 + Rust (Fixture)',platform:'test',arch:'x64'};
          case 'dialog.openPath': case 'dialog.showInFolder': case 'app.quit': return null;
          default: throw {code:'FIXTURE_UNEXPECTED',message:request.method};
        }
      }}
    };` });
  const rendererUrl = pathToFileURL(path.join(__dirname, '../src/renderer/index.html'));
  const navigation = await cdp('Page.navigate', { url: rendererUrl.href });
  assert.ok(!navigation.errorText, navigation.errorText);
  const fixtureDeadline = Date.now() + 20000;
  while (!(await evaluate('!!(window.QKUI && QKUI.state.loadedOnce && !QKUI.state.loading)'))) {
    if (Date.now() > fixtureDeadline) {
      const state = await evaluate('({ready:document.readyState, bridge:!!window.qk, fixture:!!window.__fixture, app:!!window.QKUI})');
      throw new Error('Renderer did not finish initial fixture load: ' + JSON.stringify(state));
    }
    await new Promise(r => setTimeout(r, 30));
  }
  assert.ok(await evaluate('QKAPI.injected && QKAPI.bridgeInfo().missing.length === 0'));
  await until('__fixtureCalls.some(c=>c.method==="hub.recordEvent" && c.params.code==="BOOT_TIMING")', 'startup timing sent');
  const bootMeta = await evaluate('__fixtureCalls.find(c=>c.method==="hub.recordEvent" && c.params.code==="BOOT_TIMING").params.meta');
  assert.equal(bootMeta.loggedIn, true);
  for (const phase of ['navigationToBootMs', 'uiInitMs', 'settingsMs', 'authStatusMs', 'firstListMs', 'firstUsableMs']) {
    assert.ok(Number.isInteger(bootMeta[phase]) && bootMeta[phase] >= 0, phase);
  }
  await evaluate('(async () => { while (QKUI.state.hasMore) await QKUI.loadPage({}); })()');
  assert.equal(await evaluate('QKUI.state.items.length'), 5100);
  assert.ok(await evaluate('QKUI.getRowCount() <= 40 && document.querySelectorAll(".row").length <= 40'));
  await evaluate('document.querySelector(".row input").click()');
  assert.ok(await evaluate('QKUI.state.selected.has("1")'));
  await evaluate('(() => { const lw = document.getElementById("listwrap"); void lw.scrollHeight; lw.scrollTop = document.querySelector(".row").offsetHeight * 2500; lw.dispatchEvent(new Event("scroll")); })()');
  await until('(() => { const lw = document.getElementById("listwrap"); if (lw && lw.scrollTop < document.querySelector(".row").offsetHeight * 2450) { lw.scrollTop = document.querySelector(".row").offsetHeight * 2500; lw.dispatchEvent(new Event("scroll")); } const r = document.querySelector(".row"); return !!(r && Number(r.dataset.fid) > 2400); })()', 'virtual list middle rendered');
  assert.ok(await evaluate('Number(document.querySelector(".row").dataset.fid)>2400 && QKUI.getRowCount()<=40'));
  await evaluate('var lw=document.getElementById("listwrap");lw.scrollTop=lw.scrollHeight;lw.dispatchEvent(new Event("scroll"))');
  await until('!!document.querySelector(".row[data-fid=\\"5100\\"]")','virtual list final row rendered');
  assert.ok(await evaluate('QKUI.getRowCount()<=40'));
  await evaluate('var lw=document.getElementById("listwrap");lw.scrollTop=0;lw.dispatchEvent(new Event("scroll"))');
  await until('!!document.querySelector(".row[data-fid=\\"1\\"]")','virtual list first row restored');
  assert.ok(await evaluate('document.querySelector(".row[data-fid=\\"1\\"] input").checked'));
  await evaluate('document.getElementById("check-all").click()');
  assert.equal(await evaluate('QKUI.state.selected.size'), 5100);
  await evaluate('document.getElementById("search-input").value="fixture";document.getElementById("search-input").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))');
  await new Promise(r => setTimeout(r, 70));
  assert.equal(await evaluate('QKUI.state.items[0].fid'), '7000');
  assert.equal(await evaluate('QKUI.state.selected.size'), 0);
  assert.equal(await evaluate('QKUI.getRowCount()'), 1);

  await t.test('folder navigation keeps a usable parent with root-only, failed, ancestor-only and stale path responses', async () => {
    const root=async()=>{await evaluate('QKUI.navigate("0")');await until('QKUI.state.fid==="0" && !QKUI.state.loading','root directory');};
    const enter=async(fid)=>{
      await evaluate('document.querySelector('+JSON.stringify('.row[data-fid="'+fid+'"]')+').dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))');
      await until('QKUI.state.fid==='+JSON.stringify(fid)+' && QKUI.state.loadedOnce && !QKUI.state.loading','enter '+fid);
    };
    const crumbIds=()=>evaluate('QKUI.state.crumbs.map(c=>c.fid)');
    const up=async()=>{
      // Wait for the resized viewport to be painted before sending a browser-level click.
      await cdp('Page.captureScreenshot', {clip:{x:0,y:0,width:1,height:1,scale:1}});
      const rect=await evaluate('(()=>{const r=document.getElementById("btn-up").getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height}})()');
      assert.ok(rect.width>50 && rect.height>20 && rect.x>=0,'up button has a usable visible size');
      const point={x:rect.x+rect.width/2,y:rect.y+rect.height/2};
      assert.equal(await evaluate('document.elementFromPoint('+point.x+','+point.y+')?.closest("#btn-up")?.id'),'btn-up','up button is the mouse target');
      await cdp('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
      await cdp('Input.dispatchMouseEvent',{type:'mousePressed',...point,button:'left',clickCount:1});
      await cdp('Input.dispatchMouseEvent',{type:'mouseReleased',...point,button:'left',clickCount:1});
    };
    try {
      await evaluate('__fixture.navigationMode=true');await root();
      assert.equal(await evaluate('document.getElementById("btn-up").disabled'),true);
      await enter('folder-A');assert.deepEqual(await crumbIds(),['0','folder-A']);
      await evaluate('__fixture.crumbFailure=true');await enter('folder-deep');
      assert.deepEqual(await crumbIds(),['0','folder-A','folder-deep']);
      assert.equal(await evaluate('document.querySelector("#crumbs .crumb-item").disabled'),false);
      await cdp('Emulation.setDeviceMetricsOverride',{width:760,height:520,deviceScaleFactor:1,mobile:false});
      assert.equal(await evaluate('document.documentElement.scrollWidth<=760 && document.getElementById("btn-up").getBoundingClientRect().right<=760'),true);
      if(process.env.QCK_NAV_SCREENSHOTS){fs.mkdirSync(process.env.QCK_NAV_SCREENSHOTS,{recursive:true});await evaluate('document.querySelectorAll(".toast-close").forEach(b=>b.click())');await new Promise(r=>setTimeout(r,180));const shot=await cdp('Page.captureScreenshot',{format:'png'});fs.writeFileSync(path.join(process.env.QCK_NAV_SCREENSHOTS,'nested-760.png'),Buffer.from(shot.data,'base64'));}
      await up();await until('QKUI.state.fid==="folder-A" && QKUI.state.items[0]?.fid==="folder-deep"','parent contents restored');
      await evaluate('document.body.dispatchEvent(new KeyboardEvent("keydown",{key:"ArrowUp",altKey:true,bubbles:true}))');
      await until('QKUI.state.fid==="0" && QKUI.state.items[0]?.fid==="folder-A"','Alt+Up returns to root');
      assert.equal(await evaluate('document.getElementById("btn-up").disabled'),true);
      await evaluate('__fixture.crumbFailure=false;__fixture.ancestorCrumbs=true');
      await enter('folder-A');await enter('folder-deep');assert.deepEqual(await crumbIds(),['0','folder-A','folder-deep']);
      await click('#crumbs .crumb-item:nth-of-type(2)');await until('QKUI.state.fid==="folder-A" && !QKUI.state.loading','ancestor breadcrumb');
      await evaluate('document.getElementById("search-input").value="fixture";document.getElementById("search-input").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))');
      await until('QKUI.state.mode==="search" && !QKUI.state.loading','search within directory');
      assert.equal(await evaluate('document.getElementById("btn-up-label").textContent'),'返回目录');
      await up();await until('QKUI.state.mode==="browse" && QKUI.state.fid==="folder-A" && !QKUI.state.loading','return to pre-search directory');
      await root();await evaluate('__fixture.ancestorCrumbs=false;__fixture.searchFolder=true');
      await evaluate('document.getElementById("search-input").value="目录";document.getElementById("search-input").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))');
      await until('QKUI.state.mode==="search" && !QKUI.state.loading','folder search result');
      await enter('folder-deep');await up();await until('QKUI.state.fid==="folder-A" && !QKUI.state.loading','search result uses actual parent');
      await root();await evaluate('__fixture.holdCrumbs=true');await enter('folder-A');
      await until('typeof __fixture.releaseCrumbs==="function"','delayed path request');
      await up();await until('QKUI.state.fid==="0" && !QKUI.state.loading','return before path response');
      await evaluate('__fixture.holdCrumbs=false;__fixture.releaseCrumbs([{fid:"0",name:"全部文件"},{fid:"folder-A",name:"一级目录"}])');
      await new Promise(r=>setTimeout(r,30));assert.deepEqual(await crumbIds(),['0']);
    } finally {
      await cdp('Emulation.clearDeviceMetricsOverride');
      await evaluate('__fixture.navigationMode=false;__fixture.crumbFailure=false;__fixture.ancestorCrumbs=false;__fixture.searchFolder=false;__fixture.holdCrumbs=false;QKUI.navigate("0")');
      await until('QKUI.state.mode==="browse" && !QKUI.state.loading','restore directory fixture');
      await evaluate('document.getElementById("search-input").value="fixture";document.getElementById("search-input").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))');
      await until('QKUI.state.items[0]?.fid==="7000" && !QKUI.state.loading','restore file search');
    }
  });

  await t.test('classic sidebar, directory toolbar and feature settings remain reachable', async () => {
    assert.equal(await evaluate('!!document.querySelector(".app > .sidebar > #nav")'), true);
    assert.equal(await evaluate('!!document.querySelector(".main > .topbar #search-box")'), true);
    assert.equal(await evaluate('!!document.querySelector("#view-files #file-subbar #filter-pills")'), true);
    assert.equal(await evaluate('document.querySelectorAll("#category-scope").length'), 1);
    await click('[data-view="settings"]');
    await click('#btn-manage-features');
    assert.equal(await evaluate('QKUI.state.view'), 'features');
    assert.equal(await evaluate('document.activeElement.closest("#feature-preset")?.id'), 'feature-preset');
    assert.equal(await evaluate('document.querySelectorAll("#view-features input[role=switch]").length'), 23);
    assert.equal(await evaluate('document.getElementById("feature-management").getBoundingClientRect().top < innerHeight / 2'), true);
    await click('[data-view="files"]');
    try {
      for (const width of [320, 390, 550, 760, 1021, 1200, 1340]) {
        await cdp('Emulation.setDeviceMetricsOverride', {width, height:800, deviceScaleFactor:1, mobile:false});
        await until(
          'innerWidth === ' + width +
          ' && QKUI.state.view === "files"' +
          ' && (() => { const sb = document.querySelector(".sidebar")?.getBoundingClientRect().width || 0; return ' +
          (width <= 740 ? 'sb > 0 && sb <= 64' : 'sb > 100') + '; })()',
          'applied viewport ' + width
        );
        const layout = await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(() => {' +
          'const path = document.getElementById("crumbs").getBoundingClientRect();' +
          'resolve({width:innerWidth,scroll:document.body.scrollWidth,path:path.width,right:path.right,left:path.left});' +
        '})))');
        assert.ok(layout.scroll <= width, 'toolbar fits '+JSON.stringify(layout));
        assert.ok(layout.path >= 60 && layout.left >= 0 && layout.right <= width, 'visible path '+JSON.stringify(layout));
      }
    } finally {
      await cdp('Emulation.clearDeviceMetricsOverride');
    }
  });

  await t.test('directory service outages stop background prefetch and recover when online', async () => {
    const count = '__fixtureCalls.filter(c=>c.method==="fs.dirDetail" && c.params.fid.startsWith("outage-")).length';
    try {
      await evaluate('__fixture.detailOutage=true;QKUI.navigate("0","全部文件",undefined,{skipCache:true})');
      await until(count + '>=2 && !QKUI.state.loading', 'detail outage detected');
      await evaluate('new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(()=>resolve(true))))');
      const requests = await evaluate(count);
      assert.ok(requests <= 3, 'bounded failed requests: ' + requests);
      await evaluate('__fixture.detailRecovered=true;window.dispatchEvent(new Event("online"))');
      await until(count + '>' + requests, 'online resumes pending detail queries');
      await until('__fixtureCalls.filter(c=>c.method==="fs.dirDetail" && c.params.fid==="outage-0").length===2',
        'online rechecks the previously failed folder, including short listings');
    } finally {
      await evaluate('__fixture.detailOutage=false;__fixture.detailRecovered=false;window.dispatchEvent(new Event("online"));QKUI.navigate("0","全部文件",undefined,{skipCache:true})');
      await until('!QKUI.state.loading && !QKUI.state.silentLoading && !QKUI.state.items.some(it=>it.fid.startsWith("outage-"))', 'normal listing restored');
    }
  });

  await t.test('tools load on demand and revoke the open panel when disabled', async () => {
    assert.equal(await evaluate('document.getElementById("library-tools").hidden && !QDLFeatureFactories.library'),true);
    await click('#set-myShares');
    await until('!document.getElementById("library-tools").hidden', 'tool menu enabled');
    assert.equal(await evaluate('!!QDLFeatureFactories.library'),false);
    await click('#library-tools');
    await until('document.querySelector(".lib-info strong")?.textContent === "Example"', 'shares loaded');
    await click('#set-myShares');
    await until('document.getElementById("library-tools").hidden && !document.querySelector(".lib-panel")', 'tools detached');
  });
  await t.test('closing a pending QR cancels only its own late response', async () => {
    await evaluate('__fixture.holdQr=true;__fixtureCalls.length=0');
    await click('#btn-qr-login-2');
    await until('!!__fixture.sendQr', 'pending QR start');
    await click('.dlg-qr .dlg-foot .btn:last-child');
    await evaluate('__fixture.holdQr=false;__fixture.sendQr({token:"old-flow",flowId:39})');
    await until('__fixtureCalls.some(c=>c.method==="auth.qrCancel" && c.params.token==="old-flow" && c.params.flowId===39)', 'old flow revoked');
    assert.equal(await evaluate('__fixtureCalls.some(c=>c.method==="auth.login" || c.method==="auth.qrPoll")'), false);
    await until('!document.querySelector(".dlg-qr")', 'old QR removed');
  });

  await t.test('feature search, linked activation, rapid toggles and hot disable', async () => {
    await click('#nav-features');
    await evaluate('const modInput=document.getElementById("module-search");modInput.value="mp4";modInput.dispatchEvent(new Event("input"))');
    assert.equal(await evaluate('document.querySelectorAll(".module-row:not([hidden])").length'),1);
    await evaluate('modInput.value=".M4A";modInput.dispatchEvent(new Event("input"))');
    assert.equal(await evaluate('document.querySelector(".module-row:not([hidden])").dataset.feature'),'mediaPlayback');
    await evaluate('modInput.value="影音播放";modInput.dispatchEvent(new Event("input"))');
    assert.equal(await evaluate('document.querySelectorAll(".module-row:not([hidden])").length'),4);
    await evaluate('modInput.value="";modInput.dispatchEvent(new Event("input"))');
    await click('label[for=set-externalSubtitles]');
    await until('QKUI.state.settings.mediaPlayback && QKUI.state.settings.externalSubtitles', 'child enables its parent');
    await evaluate('for(let i=0;i<3;i++) document.getElementById("set-mediaPlayback").click()');
    await until('!QKUI.state.settings.mediaPlayback && document.getElementById("module-count").textContent.includes("/")', 'last toggle wins');
    assert.equal(await evaluate('document.getElementById("set-externalSubtitles").checked'),false);
    await click('[data-filter-enabled=enabled]');
    assert.equal(await evaluate('document.querySelectorAll(".module-row:not([hidden]) input:not(:checked)").length'),0);
    await click('[data-filter-enabled=all]');
    await click('[data-view=files]');
  });
  await t.test('double-click suggests preview, cancel is inert and failed opt-in never starts a download', async () => {
    await evaluate('QKUI.navigate("0","全部文件",undefined,{skipCache:true})');
    await until('!!document.querySelector(".row[data-fid=\\"1\\"]") && !QKUI.state.loading', 'preview fixture ready');
    const dbl = () => evaluate('document.querySelector(".row").dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))');
    await evaluate('__fixtureCalls.length=0;localStorage.removeItem("qdl-preview-hints-v1")');
    await dbl();
    await click('.preview-offer .btn-ghost');
    await until('!document.querySelector(".preview-offer")','preview canceled');
    assert.equal(await evaluate('__fixtureCalls.some(c=>["transfer.download","settings.set","preview.open"].includes(c.method))'),false);
    await evaluate('__fixture.rejectModuleSave=true');
    await dbl();
    await click('.preview-offer .btn-primary');
    await until('document.querySelector(".preview-offer .btn-primary")?.textContent==="重试开启"', 'retry option');
    assert.equal(await evaluate('__fixtureCalls.some(c=>["transfer.download","preview.open"].includes(c.method))'),false);
    await evaluate('__fixture.rejectModuleSave=false');
    await click('.preview-offer .btn-primary');
    await until('!!document.querySelector(".viewer-reader")','opens preview right away');
    assert.equal(await evaluate('__fixtureCalls.filter(c=>c.method==="preview.open").length'),1);
    assert.equal(await evaluate('__fixtureCalls.some(c=>c.method==="transfer.download")'),false);
    await click('#set-textPreview');
    await until('!document.querySelector(".viewer") && !QKUI.state.settings.textPreview','disabled viewer released');
  });

  await t.test('native document pages preserve the ticket separator, diagnose failures and close once', async () => {
    const result = await evaluate(`(async () => {
      const old = window.__TAURI__.core.convertFileSrc;
      const signal = new AbortController();
      const panel = document.createElement('div');
      const captured = [], released = [];
      const h = (tag, cls, text) => {
        const n = document.createElement(tag);
        if (cls) n.className = cls;
        if (text) n.textContent = text;
        return n;
      };
      let close;
      window.__TAURI__.core.convertFileSrc = id => 'qdl-media://localhost/' + encodeURIComponent(id);
      try {
        const viewer = QDLFeatureFactories.preview({
          h, icon:()=>h('span'), fmtSize:()=>'', state:{settings:{}},
          recordDiag:(_level,_cat,code,_msg,extra)=>captured.push([code,extra.meta]),
          openOverlay:fn=>fn({panel,setResolve:cb=>close=cb,close:()=>close()}),
          API:{runtime:'desktop',preview:{open:async()=>({ticket:'abc',pages:2}),
            close:async args=>released.push(args.ticket)}}
        }, signal.signal);
        viewer.open({fid:'fixture',name:'fixture.pdf'}, 'documentPreview');
        await Promise.resolve();
        const img = panel.querySelector('.viewer-doc img');
        const uri = img.getAttribute('src');
        img.onerror();
        close();
        return {uri,captured,released};
      } finally {
        window.__TAURI__.core.convertFileSrc = old;
        signal.abort();
      }
    })()`);
    assert.deepEqual(result, {uri:'qdl-media://localhost/abc/0', released:['abc'],
      captured:[['PREVIEW_OPEN_FAILED',{mediaType:'document',previewReason:'page',ticketIssued:true}]]});
  });

  await t.test('global category paging, sort, history, scope and hot disable', async () => {
    await evaluate('QKUI.navigate("0")');
    await until('!QKUI.state.loading && QKUI.state.mode==="browse"', 'category start');
    await click('#set-globalCategories');
    await until('!document.getElementById("category-scope").hidden', 'category module enabled');
    await click('#category-scope');
    await click('#filter-pills [data-filter=video]');
    await until('QKUI.state.category==="video" && !QKUI.state.loading', 'global videos');
    await evaluate('QKUI.loadPage({})');
    assert.equal(await evaluate('QKUI.state.page'), 2);
    assert.equal(await evaluate('QKUI.state.items.length === QKUI.state.total'), true);
    await click('[data-sort-col="size"]');
    await until('QKUI.state.page===1 && !QKUI.state.loading','sort reloads first page');
    assert.equal(await evaluate('__fixtureCalls.filter(c=>c.method==="fs.category").at(-1).params.sort'), 'file_type:asc,size:desc');
    await click('#btn-back');
    await until('QKUI.state.mode==="browse" && !QKUI.state.loading','history back to directory');
    assert.equal(await evaluate('document.getElementById("category-scope").getAttribute("aria-pressed")'), 'false');
    await click('#btn-forward');
    await until('QKUI.state.category==="video" && !QKUI.state.loading', 'history forward to category');
    assert.equal(await evaluate('document.getElementById("category-scope").getAttribute("aria-pressed")'), 'true');
    await click('#category-scope');
    await until('QKUI.state.mode==="browse" && QKUI.state.filter==="video" && !QKUI.state.loading', 'local videos');
    await click('#category-scope');
    await until('QKUI.state.category==="video" && !QKUI.state.loading', 'switch local to global');
    await click('#set-globalCategories');
    await until('!QKUI.state.settings.globalCategories && QKUI.state.mode==="browse" && !QKUI.state.loading', 'module cleanup');
    assert.equal(await evaluate('QKUI.state.history.some(e=>e.category)'), false);
    await evaluate('document.getElementById("search-input").value="fixture";document.getElementById("search-input").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))');
    await until('QKUI.state.mode==="search" && !QKUI.state.loading','search');
    await click('[data-sort-col="updated_at"]');
    await until('!QKUI.state.loading && QKUI.state.items[0]?.fid==="7000"', 'search reloaded');
    assert.equal(await evaluate('__fixtureCalls.filter(c=>c.method==="fs.search").at(-1).params.sort'), 'file_type:asc,updated_at:desc');
  });

  await t.test('settings persist upload PUT concurrency, download strategy, connection limit and theme', async () => {
    await click('[data-view="settings"]');
    assert.equal(await evaluate('document.getElementById("set-up-part").value'), '3');
    assert.equal(await evaluate('document.getElementById("set-down-strategy").value'), 'auto');
    assert.equal(await evaluate('document.getElementById("manual-download-parallel").hidden'), true);
    assert.equal(await evaluate('document.getElementById("set-metadata-timeout").value'), '10');
    for (const [id, value] of [['set-up-part', '5'], ['set-down-parallel', '12'], ['set-down-strategy', 'parallel'], ['set-metadata-timeout', '0']]) {
      await evaluate('document.getElementById(' + JSON.stringify(id) + ').value=' + JSON.stringify(value) + ';document.getElementById(' + JSON.stringify(id) + ').dispatchEvent(new Event("change",{bubbles:true}))');
    }
    await until('!document.getElementById("manual-download-parallel").hidden', 'manual limits only in parallel mode');
    await click('[data-theme="dark"].seg');
    await until('__fixture.settings.uploadPartConcurrency===5 && __fixture.settings.downloadParallel===12 && __fixture.settings.downloadStrategy==="parallel" && __fixture.settings.backgroundMetadataTimeoutSeconds===0 && document.documentElement.dataset.theme==="dark"', 'settings saved');
    await click('[data-view="files"]');
  });

  await t.test('profile settings expose the actual directory and stage or cancel a move', async () => {
    await click('[data-view="settings"]');
    await until('document.getElementById("profile-active").value==="/fixture/profile"', 'active profile shown');
    assert.match(await evaluate('document.getElementById("profile-default").textContent'), /系统默认.*profile/);
    await click('#btn-profile-open');
    await until('__fixtureCalls.some(c=>c.method==="dialog.openPath" && c.params.path==="/fixture/profile")', 'active profile revealed');
    await evaluate('__fixture.customSaveDir="/fixture/empty-profile"');
    await click('#btn-profile-pick');
    await until('document.getElementById("profile-pending").textContent.includes("/fixture/empty-profile")', 'migration staged');
    assert.equal(await evaluate('__fixtureCalls.some(c=>c.method==="dialog.saveDir" && c.params.purpose==="profile")'), true);
    assert.equal(await evaluate('document.getElementById("profile-active").value'), '/fixture/profile');
    await click('#btn-profile-cancel');
    await until('document.getElementById("profile-pending").hidden', 'migration cancelled');
    await click('#btn-profile-enter');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .dlg-input")', 'manual path form');
    await evaluate('document.querySelector(".overlay:not(.overlay-out) .dlg-input").value="/fixture/manual-profile"');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
    await until('document.getElementById("profile-pending").textContent.includes("/fixture/manual-profile")', 'typed migration staged');
    await click('#btn-profile-cancel');
    await until('document.getElementById("profile-pending").hidden', 'typed migration cancelled');
    await evaluate('__fixture.customSaveDir=null');
    await click('[data-view="files"]');
  });

  await t.test('rename, mkdir, move, copy and confirmed removal retain their native command parameters', async () => {
    // 改扩展名重命名时，item.ext 与图标类同步更新，随后再改回 renamed.txt 供后续断言复用
    await click('.row [data-op="rename"]');
    await evaluate('document.querySelector(".overlay:not(.overlay-out) .dlg-input").value="renamed.png"');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
    await until('QKUI.state.items[0].name==="renamed.png"', 'renamed ext row');
    assert.equal(await evaluate('QKUI.state.items[0].ext'), 'png');
    assert.ok(await evaluate('document.querySelector(".row .fileicon").classList.contains("cat-image")'));

    await click('.row [data-op="rename"]');
    await evaluate('document.querySelector(".overlay:not(.overlay-out) .dlg-input").value="renamed.txt"');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
    await until('QKUI.state.items[0].name==="renamed.txt"', 'renamed row');
    assert.equal(await evaluate('QKUI.state.items[0].ext'), 'txt');
    assert.deepEqual(await evaluate('__fixtureCalls.filter(call=>call.method==="fs.rename").at(-1).params'), { fid: '7000', name: 'renamed.txt' });

    await click('#search-clear');
    await until('QKUI.state.mode==="browse" && QKUI.state.loadedOnce && !QKUI.state.loading', 'browse after search');
    const beforeMkdir = await evaluate('__fixtureCalls.filter(call=>call.method==="fs.list").length');
    await click('#btn-mkdir');
    await evaluate('document.querySelector(".overlay:not(.overlay-out) .dlg-input").value="unique-test-dir"');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
    await until('__fixtureCalls.filter(call=>call.method==="fs.list").length>' + beforeMkdir + ' && !QKUI.state.loading', 'mkdir refreshed');
    assert.deepEqual(await evaluate('__fixtureCalls.find(call=>call.method==="fs.mkdir").params'), { pdirFid: '0', name: 'unique-test-dir' });

    await evaluate('__fixture.directoryMode=true;document.getElementById("search-input").value="fixture";document.getElementById("search-input").dispatchEvent(new KeyboardEvent("keydown",{key:"Enter",bubbles:true}))');
    await until('QKUI.state.items[0]?.fid==="7000" && !QKUI.state.loading', 'search to operate on file');
    // 搜索模式下当前浏览目录是根目录 '0'，但子目录文件（pdirFid='folder-A'）必须允许移动到根目录 '0'
    await evaluate('QKUI.state.items[0].pdirFid="folder-A"');
    await click('.row [data-op="move"]');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .dlg-confirm")', 'confirm move to root in search mode');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
    await until('__fixtureCalls.some(call=>call.method==="fs.move" && call.params.toFid==="0")', 'move to root submitted');
    await until('!document.querySelector(".overlay:not(.overlay-out)") && !QKUI.state.loading', 'search reloaded after move to root');
    // 文件移回根目录后，再移向 folder-A 与复制到 folder-B 均应正常提交
    await evaluate('QKUI.state.items[0].pdirFid="0"');

    for (const [kind, fid] of [['move', 'folder-A'], ['copy', 'folder-B']]) {
      await click('.row [data-op="' + kind + '"]');
      await click('.overlay:not(.overlay-out) .picker-row[data-fid="' + fid + '"]');
      await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
      await until('!!document.querySelector(".overlay:not(.overlay-out) .dlg-confirm")', 'confirm ' + kind);
      await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
      await until('__fixtureCalls.some(call=>call.method==="fs.' + kind + '" && call.params.toFid===' + JSON.stringify(fid) + ')', kind + ' submitted');
      assert.deepEqual(await evaluate('__fixtureCalls.filter(call=>call.method==="fs.' + kind + '").at(-1).params'), { fids: ['7000'], toFid: fid });
    }
    await click('.row [data-op="remove"]');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:first-child');
    assert.equal(await evaluate('__fixtureCalls.filter(call=>call.method==="fs.remove").length'), 0);
    await click('.row [data-op="remove"]');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
    await until('__fixtureCalls.some(call=>call.method==="fs.remove")', 'confirmed removal submitted');
    assert.deepEqual(await evaluate('__fixtureCalls.find(call=>call.method==="fs.remove").params'), { fids: ['7000'] });
  });

  await t.test('download progress, pause/resume/cancel/retry, file reveal and record cleanup', async () => {
    await click('.row [data-op="download"]');
    await until('QKUI.state.transfers.length===1', 'download task');
    assert.deepEqual(await evaluate('__fixtureCalls.find(call=>call.method==="transfer.download").params'), { fids: ['7000'], names: ['renamed.txt'], localDir: '/fixture', sizes: [7000] });
    await click('[data-view="transfers"]');
    await evaluate('__fixture.tasks[0].transferred=50;__fixtureEmit("qk:transfer-update",__fixture.tasks)');
    assert.equal(await evaluate('document.querySelector(".tbar>i").style.width'), '50%');
    for (const [action, status] of [['pause', 'paused'], ['resume', 'running'], ['cancel', 'canceled']]) {
      await click('.trow [data-tact="' + action + '"]');
      await until('document.querySelector(".trow").dataset.status===' + JSON.stringify(status), action);
    }
    // 已取消任务显示「重试」与「清除记录」，不误显示「打开所在文件夹」
    assert.equal(await evaluate('!!document.querySelector(".trow [data-tact=\\"retry\\"]")'), true);
    assert.equal(await evaluate('!!document.querySelector(".trow [data-tact=\\"open\\"]")'), false);
    await click('.trow [data-tact="clear"]');
    await until('!document.querySelector(".trow")', 'canceled record cleared');
    await evaluate('QKUI.setView("files")');
    await click('.row [data-op="download"]');
    await until('QKUI.state.transfers.length===1', 'second download');
    await evaluate('__fixture.tasks[0].status="error";__fixture.tasks[0].error="fixture error";__fixtureEmit("qk:transfer-update",__fixture.tasks);QKUI.setView("transfers")');
    await click('.trow [data-tact="retry"]');
    await until('QKUI.state.transfers[0].status==="running"', 'retry running');
    await evaluate('__fixture.tasks[0].status="done";__fixture.tasks[0].transferred=100;__fixtureEmit("qk:transfer-update",__fixture.tasks)');
    await click('.trow [data-tact="open"]');
    await until('__fixtureCalls.some(call=>call.method==="transfer.openItem")', 'native reveal');
    assert.equal(await evaluate('__fixtureCalls.filter(call=>call.method==="transfer.openItem").length'), 1);
    assert.equal(await evaluate('__fixtureCalls.filter(call=>call.method==="dialog.showInFolder").length'), 0);
    await click('#btn-clear-finished');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
    await until('QKUI.state.transfers.length===0', 'done record cleanup');
  });

  await t.test('native file picker and Tauri drag/drop queue uploads in the current directory', async () => {
    await evaluate('QKUI.setView("files");QKUI.navigate("0")');
    await until('QKUI.state.loadedOnce && !QKUI.state.loading', 'upload target loaded');
    await click('#btn-upload');
    await until('QKUI.state.transfers.length===1 && QKUI.state.view==="transfers"', 'picker upload task');
    assert.deepEqual(await evaluate('__fixtureCalls.find(call=>call.method==="transfer.upload").params'), { localPaths: ['/fixture/local-upload.bin'], pdirFid: '0', detailed: true });
    await evaluate('QKUI.setView("files");__fixtureEmit("tauri://drag-drop",{paths:["/fixture/dropped.bin"]})');
    await until('QKUI.state.transfers.length===2', 'native drop upload task');
    assert.deepEqual(await evaluate('__fixtureCalls.filter(call=>call.method==="transfer.upload")[1].params'), { localPaths: ['/fixture/dropped.bin'], pdirFid: '0', detailed: true });

    await evaluate('QKUI.setView("files");__fixture.onUpload=(p)=>({taskIds:["dir-task-1"],createdDirs:2,totalDirs:2,fileCount:1,skippedCount:0})');
    await click('#btn-upload-dir');
    await until('__fixtureCalls.some(call=>call.method==="dialog.pickDirs" && call.params?.purpose==="upload")', 'folder picker dialog');
    assert.deepEqual(await evaluate('__fixtureCalls.filter(call=>call.method==="transfer.upload")[2].params'), { localPaths: ['/fixture/local-backup'], pdirFid: '0', detailed: true });

    await evaluate('QKUI.setView("files");__fixture.onUpload=()=>({taskIds:[],createdDirs:1,totalDirs:1,fileCount:0,skippedCount:0});__fixtureEmit("tauri://drag-drop",{paths:["/fixture/empty-folder"]})');
    await until('Array.from(document.querySelectorAll(".toast-msg")).some(n=>n.textContent.includes("空文件夹"))', 'empty folder upload toast');
    assert.equal(await evaluate('QKUI.state.view'), 'files');

    // Verify slow multi-dir upload preparation displays live mkdir progress and dismisses cleanly when queued.
    await evaluate(`
      __fixture.activity = { running: 0, pending: 0, done: 0, total: 0, transferred: 0, downloadSpeed: 0, uploadSpeed: 0, uploadPrep: { active: true, phase: "mkdir", doneDirs: 2, totalDirs: 5, totalFiles: 40 } };
      __fixture.onUpload = () => new Promise(resolve => { __fixture.releaseSlowUpload = () => resolve({ taskIds: ["dir-task-2"], createdDirs: 5, totalDirs: 5, fileCount: 40, skippedCount: 0 }); });
      __fixtureEmit("tauri://drag-drop", { paths: ["/fixture/huge-folder"] });
    `);
    await until('Array.from(document.querySelectorAll(".toast-msg")).some(n=>n.textContent.includes("正在准备云端目录 2/5") && n.textContent.includes("40 个文件"))', 'live upload-prep progress toast');
    await evaluate('__fixture.releaseSlowUpload(); delete __fixture.releaseSlowUpload; delete __fixture.activity;');
    await until('Array.from(document.querySelectorAll(".toast-msg")).some(n=>n.textContent.includes("已加入上传队列：40 个文件"))', 'final queued upload toast after prep');
    await evaluate('delete __fixture.onUpload');

    // Verify scanning progress displays live discovered file/dir counts (>10,000 files supported).
    await evaluate(`
      QKUI.setView("files");
      __fixture.activity = { running: 0, pending: 0, done: 0, total: 0, transferred: 0, downloadSpeed: 0, uploadSpeed: 0, uploadPrep: { active: true, phase: "scanning", doneDirs: 0, totalDirs: 80, totalFiles: 12500 } };
      __fixture.onUpload = () => new Promise(resolve => { __fixture.releaseScanUpload = () => resolve({ taskIds: ["dir-task-scan"], createdDirs: 80, totalDirs: 80, fileCount: 12500, skippedCount: 0 }); });
      __fixtureEmit("tauri://drag-drop", { paths: ["/fixture/huge-12k-folder"] });
    `);
    await until('Array.from(document.querySelectorAll(".toast-msg")).some(n=>n.textContent.includes("已发现 12500 个文件") && n.textContent.includes("80 个文件夹"))', 'live local scan progress toast');
    await evaluate('__fixture.releaseScanUpload(); delete __fixture.releaseScanUpload; delete __fixture.activity; delete __fixture.onUpload;');
    await until('Array.from(document.querySelectorAll(".toast-msg")).some(n=>n.textContent.includes("已加入上传队列：12500 个文件"))', 'final queued 12500 upload toast');

    // Verify mkdir triggers silent eventual-consistency retry until delayed cloud folder appears without manual refresh.
    await evaluate('QKUI.setView("files"); QKUI.navigate("0", "全部文件");');
    await until('QKUI.state.view==="files" && QKUI.state.mode==="browse" && !QKUI.state.loading', 'back to browse files for delayed mkdir test');
    await evaluate(`
      let listAfterMkdir = 0;
      const origInvoke = window.__TAURI__.core.invoke;
      __fixture.delayedMkdirCleanup = () => { window.__TAURI__.core.invoke = origInvoke; };
      window.__TAURI__.core.invoke = async (channel, msg) => {
        if (channel === "qk_call" && msg.method === "fs.mkdir") {
          __fixtureCalls.push({ method: msg.method, params: msg.params });
          listAfterMkdir = 0;
          return { done: true, fid: "delayed-dir-1" };
        }
        if (channel === "qk_call" && msg.method === "fs.list" && msg.params?.pdirFid === "0" && listAfterMkdir >= 0) {
          listAfterMkdir += 1;
          const base = await origInvoke(channel, msg);
          if (listAfterMkdir >= 2 && !base.list.some(it => it.fid === "delayed-dir-1")) {
            base.list = [{ fid: "delayed-dir-1", pdirFid: "0", name: "delayed-folder", dir: true, size: 0, category: 0, updatedAt: Date.now() }, ...base.list];
            base.total = (base.total || base.list.length);
          }
          return base;
        }
        return origInvoke(channel, msg);
      };
    `);
    await click('#btn-mkdir');
    await evaluate('document.querySelector(".overlay:not(.overlay-out) .dlg-input").value="delayed-folder"');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
    await until('QKUI.state.items.some(it=>it.fid==="delayed-dir-1" && it.name==="delayed-folder")', 'delayed mkdir appears automatically without manual refresh');
    await evaluate('__fixture.delayedMkdirCleanup && __fixture.delayedMkdirCleanup(); delete __fixture.delayedMkdirCleanup;');
  });

  await t.test('a burst of uploads coalesces quota checks without polling the profile', async () => {
    await evaluate(`(async () => {
      const tasks = Array.from({ length: 12 }, (_, n) => ({id:"burst"+n, name:"item"+n, kind:"upload", status:"running", size:50, transferred:0}));
      await QKUI.silentRefreshAccountAndQuota({force:true});
      __fixtureCalls.length=0;
      const emit = () => __fixtureEmit("qk:transfer-update",JSON.parse(JSON.stringify(tasks)));
      emit();
      for (const task of tasks) {
        task.status = "done";
        task.transferred = 50;
        emit();
        await new Promise(resolve => setTimeout(resolve, 5));
      }
    })()`);
    await until('__fixtureCalls.some(c=>c.method==="auth.quota")','trailing capacity update');
    assert.equal(await evaluate('__fixtureCalls.filter(c=>c.method==="auth.quota").length'),1);
    assert.equal(await evaluate('__fixtureCalls.filter(c=>c.method==="auth.getUserInfo").length'),0);
    await evaluate('__fixtureEmit("qk:transfer-update",__fixture.tasks)');
  });

  await t.test('a pushed task snapshot wins over an older in-flight task listing', async () => {
    await evaluate('__fixture.holdTransfers=true;QKUI.setView("transfers")');
    await until('typeof __fixture.releaseTransfers==="function"', 'pending task snapshot');
    await evaluate('__fixture.tasks[0].status="paused";__fixtureEmit("qk:transfer-update",__fixture.tasks);__fixture.holdTransfers=false;__fixture.releaseTransfers([])');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(await evaluate('QKUI.state.transfers[0].status'), 'paused');
  });

  await t.test('selecting all paused tasks spans pages and preserves running transfers', async () => {
    await evaluate(`__fixture.olderTasks=__fixture.tasks;__fixture.tasks=Array.from({length:245},(_,i)=>({
      id:'bulk-'+i,kind:'download',name:'file-'+i,status:'paused',size:100,transferred:25,speed:0,eta:-1
    }));__fixture.tasks.push({id:'keep-running',kind:'download',name:'Running',status:'running',size:100,transferred:2});
    __fixtureEmit('qk:transfer-update',__fixture.tasks);QKUI.setView('transfers')`);
    await click('[data-tfilter="paused"]');
    assert.equal(await evaluate('document.querySelectorAll(".trow").length'), 120);
    await click('#transfer-select-all');
    await click('#btn-transfer-next');
    assert.equal(await evaluate('document.querySelectorAll(".trow .tselect:checked").length'), 120);
    await click('#btn-transfer-remove');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .dlg-confirm")', 'bulk removal confirmation');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
    await until('QKUI.state.transfers.length===1', 'queue waits for confirmed removal');
    assert.equal(await evaluate('QKUI.state.transfers[0].id'), 'keep-running');
    assert.equal(await evaluate('__fixtureCalls.filter(c=>c.method==="transfer.remove").at(-1).params.ids.length'), 245);
    await evaluate('__fixture.tasks=__fixture.olderTasks;__fixtureEmit("qk:transfer-update",__fixture.tasks)');
    await click('[data-tfilter="all"]');
  });

  await t.test('logout clears account files, selection, quota and invalidates an in-flight page; login reloads', async () => {
    await evaluate('QKUI.setView("files");__fixture.holdPage=true;QKUI.reload()');
    await until('typeof __fixture.releasePage==="function"', 'pending page');
    await click('#btn-logout-2');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
    await until('QKUI.state.account.loggedIn===false', 'logged out');
    assert.equal(await evaluate('QKUI.state.items.length'), 0);
    assert.equal(await evaluate('QKUI.state.selected.size'), 0);
    assert.equal(await evaluate('QKUI.state.quota'), null);
    await evaluate('__fixture.holdPage=false;__fixture.releasePage({list:[{fid:"stale",name:"old account",dir:false}],total:1,page:1,size:100,hasMore:false})');
    await new Promise(r => setTimeout(r, 30));
    assert.equal(await evaluate('QKUI.state.items.length'), 0);
    await click('#account .btn');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .dlg-qr img")', '默认登录显示本地二维码');
    assert.equal(await evaluate('__fixtureCalls.slice(__fixtureCalls.map(c=>c.method).lastIndexOf("auth.qrStart")).some(c=>c.method==="auth.login")'), false);
    await click('.overlay:not(.overlay-out) [data-qr-fallback]');
    await until('QKUI.state.account.loggedIn && QKUI.state.loadedOnce && !QKUI.state.loading && QKUI.state.items.length===2', 'login reload');
  });
  await t.test('file workspace upgrades: history, self-only crumbs, filters, sort, grid, inspector, additive checkbox, batch transfers and 760px layout', async () => {
    await cdp('Emulation.setDeviceMetricsOverride', { width: 1200, height: 780, deviceScaleFactor: 1, mobile: false });
    await evaluate('document.documentElement.setAttribute("data-theme","light");__fixture.navigationMode=true;__fixture.selfOnlyCrumbs=true;QKUI.setView("files");QKUI.navigate("0")');
    await until('QKUI.state.fid==="0" && !QKUI.state.loading', 'workspace root loaded');

    // 1. 自包含面包屑（仅返回 [cur]）绝不能冲掉父目录 folder-A；前进/后退历史可用
    await evaluate('document.querySelector(".row[data-fid=\\"folder-A\\"]").dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))');
    await until('QKUI.state.fid==="folder-A" && !QKUI.state.loading', 'enter folder-A');
    await evaluate('document.querySelector(".row[data-fid=\\"folder-deep\\"]").dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))');
    await until('QKUI.state.fid==="folder-deep" && !QKUI.state.loading', 'enter folder-deep');
    assert.deepEqual(await evaluate('QKUI.state.crumbs.map(c=>c.fid)'), ['0', 'folder-A', 'folder-deep'], 'self-only crumbs must preserve local ancestor chain');
    assert.equal(await evaluate('document.getElementById("btn-back").disabled'), false);
    await click('#btn-back');
    await until('QKUI.state.fid==="folder-A" && !QKUI.state.loading', 'history back to folder-A');
    assert.equal(await evaluate('document.getElementById("btn-forward").disabled'), false);
    await click('#btn-forward');
    await until('QKUI.state.fid==="folder-deep" && !QKUI.state.loading', 'history forward to folder-deep');

    // 2. 切回丰富多类型列表验证分类筛选、排序、视图模式、右侧详情与多选
    await evaluate('__fixture.navigationMode=false;__fixture.selfOnlyCrumbs=false;__fixture.directoryMode=false;QKUI.navigate("0","全部文件",undefined,{skipCache:true})');
    await until('QKUI.state.items.length>=100 && !QKUI.state.loading && !!document.querySelector(".row[data-fid=\\"1\\"] input[type=\\"checkbox\\"]")', 'rich root loaded');

    // 复选框多选为累加模式（点第 1 项再点第 2 项的 checkbox 应保留两项）
    await click('.row[data-fid="1"] input[type="checkbox"]');
    await click('.row[data-fid="2"] input[type="checkbox"]');
    assert.equal(await evaluate('QKUI.state.selected.size'), 2, 'checkbox clicks must be additive multi-select');

    // 右侧详情面板展示已选汇总 / 单选详情
    await click('#btn-inspector');
    assert.equal(await evaluate('document.getElementById("file-inspector").hidden'), false, 'inspector drawer opens');
    assert.ok((await evaluate('document.getElementById("inspector-body").textContent')).includes('已选中 2 个项目'));
    await click('.row[data-fid="1"]');
    assert.equal(await evaluate('QKUI.state.selected.size'), 1, 'plain row click selects single item');
    assert.ok((await evaluate('document.getElementById("inspector-body").textContent')).includes('fixture-1.txt'));

    // 网格模式与排序切换持久化到设置
    await click('#view-mode-seg [data-mode="grid"]');
    assert.ok(await evaluate('document.getElementById("list").classList.contains("view-grid")'));
    assert.equal(await evaluate('__fixture.settings.viewMode'), 'grid');
    await click('#view-mode-seg [data-mode="list"]');
    assert.equal(await evaluate('document.getElementById("list").classList.contains("view-grid")'), false);

    // 分类筛选（全部 → 文件夹 → 恢复全部）
    await click('#filter-pills [data-filter="dir"]');
    assert.equal(await evaluate('QKUI.state.filter'), 'dir');
    assert.ok((await evaluate('document.getElementById("statusbar-summary").textContent')).includes('筛选'));
    await click('#filter-pills [data-filter="all"]');
    assert.equal(await evaluate('QKUI.state.filter'), 'all');

    // 目录选择器：工具栏「上一级」与「新建文件夹」可用
    await evaluate('__fixture.navigationMode=true');
    await click('.row[data-fid="1"] [data-op="move"]');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .picker-row[data-fid=\\"folder-A\\"]")', 'picker opened');
    await evaluate('document.querySelector(".overlay:not(.overlay-out) .picker-row[data-fid=\\"folder-A\\"]").dispatchEvent(new MouseEvent("dblclick",{bubbles:true}))');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .picker-row[data-fid=\\"folder-deep\\"]")', 'picker drilled into folder-A');
    await click('.overlay:not(.overlay-out) .picker-toolbar .btn:first-child');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .picker-row[data-fid=\\"folder-A\\"]")', 'picker up button returned to root');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:first-child');
    await evaluate('__fixture.navigationMode=false;__fixture.directoryMode=true');

    // 传输中心筛选与批量暂停/继续
    await evaluate('__fixture.tasks=[{id:"bt1",kind:"download",name:"a.zip",status:"running",size:100,transferred:40,speed:1024,eta:10},{id:"bt2",kind:"download",name:"b.mp4",status:"error",size:200,transferred:20,speed:0,error:"超时",errorCode:"STALL_TIMEOUT"}];__fixtureEmit("qk:transfer-update",__fixture.tasks);QKUI.setView("transfers")');
    await until('document.querySelectorAll(".trow").length===2', 'two transfer rows');
    await click('#transfer-filters [data-tfilter="error"]');
    assert.equal(await evaluate('document.querySelectorAll(".trow").length'), 1, 'error filter narrows rows');
    assert.match(await evaluate('document.querySelector(".trow").textContent'), /点击重试可继续下载/);
    await click('#transfer-filters [data-tfilter="all"]');
    await click('#btn-pause-all');
    await until('QKUI.state.transfers.find(x=>x.id==="bt1").status==="paused"', 'pauseAll paused running task');
    await click('#btn-resume-all');
    await until('QKUI.state.transfers.find(x=>x.id==="bt1").status==="running"', 'resumeAll resumed paused task');
    await click('#btn-retry-failed');
    await until('QKUI.state.transfers.find(x=>x.id==="bt2").status==="running"', 'retryFailed retried errored task');

    // 760x520 最小窗口下全部视图零横向溢出
    await cdp('Emulation.setDeviceMetricsOverride', { width: 760, height: 520, deviceScaleFactor: 1, mobile: false });
    for (const v of ['files', 'recycle', 'transfers', 'settings', 'feedback']) {
      await evaluate('QKUI.setView(' + JSON.stringify(v) + ')');
      await new Promise(r => setTimeout(r, 30));
      assert.equal(await evaluate('document.documentElement.scrollWidth<=760'), true, v + ' must not overflow at 760px');
    }
    await evaluate('__fixture.tasks=[];__fixtureEmit("qk:transfer-update",[]);QKUI.setInspectorOpen(false);QKUI.setView("files");QKUI.navigate("0")');
    await until('QKUI.state.loadedOnce && !QKUI.state.loading', 'restored after workspace tests');
  });

  await t.test('deep breadcrumbs, live subbar pill, per-file download dir, relaxed limits, auto-refresh, optional server & feedback', async () => {
    const screenshots = process.env.QCK_AUDIT_SCREENSHOTS;
    async function capture(name) {
      if (!screenshots) return;
      await evaluate('document.querySelectorAll(".toast-close").forEach(b=>b.click())');
      await new Promise(r => setTimeout(r, 180));
      fs.mkdirSync(screenshots, { recursive: true });
      const shot = await cdp('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(screenshots, name + '.png'), Buffer.from(shot.data, 'base64'));
    }

    await cdp('Emulation.setDeviceMetricsOverride', { width: 1200, height: 780, deviceScaleFactor: 1, mobile: false });
    await new Promise(r => setTimeout(r, 60));
    await evaluate('document.documentElement.setAttribute("data-theme","light");__fixture.directoryMode=false;__fixture.deepMode=false;QKUI.setView("files");QKUI.navigate("0")');
    await until('QKUI.state.loadedOnce && !QKUI.state.loading', 'root files ready');

    // 1. 备份功能已彻底移除
    assert.equal(await evaluate('document.querySelector("[data-view=\\"backup\\"]")'), null, 'backup nav must be removed');
    assert.equal(await evaluate('document.getElementById("view-backup")'), null, 'backup view must be removed');

    // 2. 深层目录面包屑：全部文件常驻 + 「···」下拉菜单一键直达中间祖先
    await evaluate('__fixture.deepMode=true;QKUI.navigate("folder-4","新建文件夹4")');
    await until('QKUI.state.crumbs.length===5', '5-level deep crumbs loaded');
    assert.equal(await evaluate('document.querySelector("#crumbs .crumb-root").textContent'), '全部文件', 'root crumb must stay pinned');
    assert.ok(await evaluate('!!document.querySelector("#crumbs .crumb-ellipsis")'), 'ellipsis popover button rendered for 4+ levels');
    await click('#crumbs .crumb-ellipsis');
    await until('!document.getElementById("crumb-menu").hidden', 'crumb popover opened');
    assert.equal(await evaluate('document.querySelectorAll("#crumb-menu .ctx-item").length'), 3, 'collapsed ancestors listed in popover');
    await capture('deep-crumbs-popover');
    // 点击折叠菜单中的「新建文件夹2」直接跳回
    await click('#crumb-menu .ctx-item:nth-of-type(2)');
    await until('QKUI.state.fid==="folder-2"', 'jumped via collapsed crumb popover');
    assert.equal(await evaluate('document.getElementById("crumb-menu").hidden'), true, 'popover closes after jump');
    await evaluate('__fixture.deepMode=false;QKUI.navigate("0")');
    await until('QKUI.state.fid==="0" && !QKUI.state.loading', 'returned to root');

    // 3. 实时传输胶囊：压缩包与最新修改中间显示速度/进度/文件名，空闲时隐藏
    assert.equal(await evaluate('document.getElementById("subbar-transfer-live").hidden'), true, 'live pill hidden when idle');
    await evaluate('__fixture.tasks=[{id:"s1",kind:"download",name:"设计素材包_2026.zip",status:"running",size:524288000,transferred:286000000,speed:14200000,eta:16},{id:"s2",kind:"upload",name:"项目复盘视频.mp4",status:"paused",size:180000000,transferred:62000000,speed:0},{id:"s3",kind:"download",name:"季度报表.xlsx",status:"done",size:4200000,transferred:4200000,speed:0,localPath:"/fixture/季度报表.xlsx"}];__fixtureEmit("qk:transfer-update",__fixture.tasks)');
    await until('!document.getElementById("subbar-transfer-live").hidden', 'live subbar pill visible during active transfer');
    assert.ok((await evaluate('document.getElementById("stl-name").textContent')).includes('设计素材包_2026.zip'));
    assert.ok((await evaluate('document.getElementById("stl-meta").textContent')).includes('MB/s'));
    await capture('files-light-live-transfer');

    // 4. 自动刷新：<10 个任务完成时自动静默刷新当前目录；账号状态与剩余空间周期同步
    const listBefore = await evaluate('__fixtureCalls.filter(c=>c.method==="fs.list").length');
    await evaluate('__fixture.tasks[0].status="done";__fixture.tasks[0].transferred=__fixture.tasks[0].size;__fixture.tasks[0].speed=0;__fixtureEmit("qk:transfer-update",__fixture.tasks)');
    await until('__fixtureCalls.filter(c=>c.method==="fs.list").length > ' + listBefore, 'auto-refreshed after <10 transfer finished');
    assert.equal(await evaluate('document.getElementById("subbar-transfer-live").hidden'), true, 'live pill hides when no active tasks');
    const accountAvatar = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a3FEAAAAASUVORK5CYII=';
    assert.equal(await evaluate('document.querySelector(".acct-tag").textContent'), '会员等级暂不可用');
    await evaluate(`
      __fixture.quota={total:10*1024*1024*1024,used:2*1024*1024*1024,free:8*1024*1024*1024};
      Object.assign(__fixture.account, {nickname: '测试昵称', avatar: ${JSON.stringify(accountAvatar)}, memberLabel: '88VIP 会员'});
      __fixture.deferUserInfo=true;
      QKUI.silentRefreshAccountAndQuota({force:true,withAccount:true});
      void 0
    `);
    await until('document.getElementById("sidebar-quota-free").textContent.includes("8.00 GB")', 'quota remaining space refreshed in sidebar');
    assert.ok((await evaluate('document.getElementById("sidebar-quota-text").textContent')).includes('2.00 GB'), 'sidebar shows used/total');
    await until('typeof window.__finishUserInfo === "function"', 'pending profile did not delay quota');
    await evaluate('__fixture.deferUserInfo=false;window.__finishUserInfo()');
    await until('document.querySelector(".acct-tag").textContent === "88VIP 会员"', 'account status refreshed independently');
    assert.equal(await evaluate('document.querySelector(".acct-name").textContent'), '测试昵称');
    assert.equal(await evaluate('document.querySelector(".avatar img").getAttribute("src")'), accountAvatar);
    assert.ok((await evaluate('document.getElementById("account").textContent')).includes('8.00 GB'), 'topbar shows remaining space at 1200px default width');
    assert.notEqual(await evaluate('getComputedStyle(document.querySelector(".acct-quota-text")).display'), 'none', 'topbar remaining space must stay visible at 1200px');
    assert.ok((await evaluate('document.getElementById("set-account-hint").textContent')).includes('剩余可用 8.00 GB'), 'settings account hint includes remaining quota');

    // Returning to the app repeatedly after a timed-out background request must not retry each time.
    const quotaCalls = await evaluate(`(async () => {
      const originalNow = Date.now;
      const nextPoll = originalNow() + 90001;
      const requests = () => __fixtureCalls.filter(call => call.method === 'auth.quota');
      const start = requests().length;
      try {
        Date.now = () => nextPoll;
        __fixture.rejectQuota = true;
        await QKUI.silentRefreshAccountAndQuota({force:true});
        for (let i = 0; i < 3; i++) {
          document.dispatchEvent(new Event('visibilitychange'));
          await new Promise(resolve => setTimeout(resolve, 0));
        }
        await QKUI.silentRefreshAccountAndQuota({force:true,manual:true});
        return requests().slice(start).map(call => call.params?.background === true);
      } finally {
        Date.now = originalNow;
        __fixture.rejectQuota = false;
      }
    })()`);
    assert.deepEqual(quotaCalls, [true, false], 'background failure is coalesced while explicit refresh still works');
    assert.ok((await evaluate('document.getElementById("sidebar-quota-free").textContent')).includes('8.00 GB'), 'quota failure preserves the last successful value');

    // 5. 下载目录：设置「每次询问目录」后单次下载可指定独立路径，且不覆盖默认目录
    await evaluate('QKUI.setView("settings")');
    await click('#set-ask-dl-dir [data-ask-dl="on"]');
    await until('__fixture.settings.askDownloadDir===true', 'askDownloadDir persisted');
    await evaluate('__fixture.customSaveDir="/fixture/custom-one";QKUI.setView("files")');
    await evaluate('document.querySelector(".row[data-fid=\\"1\\"] .op[data-op=\\"download\\"]").click()');
    await until('__fixtureCalls.some(c=>c.method==="transfer.download" && c.params.localDir==="/fixture/custom-one")', 'downloaded to per-file custom directory');
    assert.equal(await evaluate('__fixture.settings.downloadDir'), '/fixture', 'default downloadDir preserved');

    // 6. 并发上限放宽 + 超过阈值显示提醒
    await evaluate('QKUI.setView("settings")');
    await evaluate('const inp=document.getElementById("set-down-parallel");inp.value="48";inp.dispatchEvent(new Event("input"));inp.dispatchEvent(new Event("change"))');
    await until('__fixture.settings.downloadParallel===48', 'uncapped downloadParallel saved');
    assert.equal(await evaluate('document.getElementById("set-perf-warn").hidden'), false, 'perf threshold warning shown');
    await capture('settings-relaxed-and-hub');

    // 7. 可选作者服务器：首次弹窗拒绝零外传 -> 开启后可验签检查更新 + 反馈提交
    await evaluate('__fixtureCalls.length=0;window.__optInRes=QKUI.showServerOptInModal();void 0');
    await until('!!document.getElementById("optin-btn-decline")', 'opt-in modal visible');
    await capture('server-optin-modal');
    await click('#optin-btn-decline');
    await until('__fixture.settings.serverOptIn===false', 'declined opt-in');
    assert.equal(await evaluate('__fixtureCalls.some(c=>c.method==="hub.checkUpdate"||c.method==="hub.sendTelemetry")'), false, 'zero server requests when declined');

    await evaluate('const select=document.getElementById("hub-update-channel");select.value="beta";select.dispatchEvent(new Event("change",{bubbles:true}));');
    await until('__fixture.settings.updateChannel==="beta"', 'update channel can be selected offline');
    assert.equal(await evaluate('__fixtureCalls.some(c=>c.method==="hub.checkUpdate")'), false);

    // 开启后检查更新并展示 Ed25519 验签通过的更新日志与直链下载按钮
    await click('#set-hub-optin [data-hub-optin="on"]');
    await until('!document.getElementById("hub-update-panel").hidden', 'update manifest loaded after opt-in');
    assert.equal(await evaluate('document.getElementById("hub-telemetry-optin")'), null);
    await until('__fixtureCalls.some(c=>c.method==="hub.sendTelemetry")', 'the connection switch enables telemetry');
    assert.equal(await evaluate('__fixture.settings.serverOptIn && __fixture.settings.telemetryOptIn'), true);
    assert.ok(await evaluate('document.getElementById("hub-privacy-note").textContent.includes("自动上报")'));
    await click('#set-hub-optin [data-hub-optin="off"]');
    await until('__fixture.settings.serverOptIn===false && __fixture.settings.telemetryOptIn===false && !document.querySelector("#set-hub-optin [data-hub-optin=on]").disabled', 'closing the connection stops reporting');
    assert.equal(await evaluate('__fixtureCalls.filter(c=>c.method==="hub.sendTelemetry").length'), 1);
    await click('#set-hub-optin [data-hub-optin="on"]');
    await until('__fixtureCalls.filter(c=>c.method==="hub.sendTelemetry").length===2 && !QKUI.state.hub.checking', 'the same switch enables reporting again');
    assert.ok((await evaluate('document.getElementById("hub-update-title").textContent')).includes('1.0.1'));
    assert.equal(await evaluate('document.getElementById("btn-hub-download").hidden'), false, 'direct download button visible');
    await evaluate(`document.getElementById('btn-hub-download').scrollIntoView = () => { window.__updateAnchor = 'download'; };
      __fixture.hubLatest.popup = {id:'update-anchor',enabled:true,title:'升级提醒',body:'打开更新',
        ctaLabel:'立即更新',ctaUrl:'https://github.com/xiaodianshiuwu/quark-drive-lite/releases/tag/v1.0.1'}`);
    await until('!document.getElementById("btn-hub-check").disabled', 'update check ready for popup fixture');
    await evaluate('QKUI.setView("files")');
    await evaluate('document.getElementById("btn-hub-check").click()');
    await until('!!document.querySelector(".announce-popup-body")','update popup');
    assert.equal(await evaluate('QKUI.state.view'), 'files');
    await evaluate('document.querySelector(".announce-popup-body").closest(".dlg").querySelector(".dlg-foot .btn-primary").click()');
    await until('window.__updateAnchor==="download"','popup scrolls to direct download');
    await until('document.activeElement.id==="btn-hub-download"','popup focuses direct download');

    await evaluate(`window.__updateAnchor = null; QKUI.setView('files');
      __fixture.hubLatest.popup = {id:'explicit-update-anchor',enabled:true,title:'定向升级',body:'打开设置',
        ctaLabel:'安装更新',ctaAction:'update',ctaUrl:'https://example.com/download'};`);
    await evaluate('document.getElementById("btn-hub-check").click()');
    await until('Array.from(document.querySelectorAll("button")).some(b=>b.textContent==="安装更新")','explicit update popup');
    await evaluate(`Array.from(document.querySelectorAll('button')).find(b=>b.textContent==='安装更新').click()`);
    await until('window.__updateAnchor==="download"','explicit update action scrolls to download');

    await click('#btn-hub-download');
    await until('!document.getElementById("btn-hub-reveal").hidden', 'direct update downloaded and verified');

    // 反馈视图：填写并附带脱敏日志提交
    await click('[data-view="feedback"]');
    await evaluate('document.getElementById("fb-message").value="新版本下载速度非常快，面包屑也很好用！"');
    await capture('feedback-view');
    await click('#fb-btn-submit');
    await until('document.getElementById("fb-status").textContent.includes("#42")', 'feedback submitted with ticket id');

    // 其余核心视图截图（深色 / 详情抽屉 / 网格 / 传输 / AI Beta / 760px 窄窗）
    await evaluate('QKUI.setView("files");QKUI.setInspectorOpen(true);document.querySelector(".row[data-fid=\\"1\\"]").click()');
    await capture('files-inspector');
    await evaluate('QKUI.applyViewMode("grid",false)');
    await capture('files-grid');
    await evaluate('QKUI.applyViewMode("list",false);QKUI.setInspectorOpen(false);document.documentElement.setAttribute("data-theme","dark")');
    await capture('files-dark');
    await evaluate('document.documentElement.setAttribute("data-theme","light");QKUI.setView("transfers")');
    await capture('transfers');
    await cdp('Emulation.setDeviceMetricsOverride', { width: 760, height: 520, deviceScaleFactor: 1, mobile: false });
    for (const v of ['files', 'recycle', 'transfers', 'settings', 'feedback']) {
      await evaluate('QKUI.setView(' + JSON.stringify(v) + ')');
      await new Promise(r => setTimeout(r, 40));
      assert.equal(await evaluate('document.documentElement.scrollWidth<=760'), true, v + ' must fit 760px');
    }
    await evaluate('QKUI.setView("files")');
    await capture('files-760');
  });

  await t.test('cloud tools: folder size, enriched details & revisions, cloud archive (pwd/conflict/progress), storage breakdown & recycle bin', async () => {
    const screenshots = process.env.QCK_AUDIT_SCREENSHOTS;
    async function capture(name) {
      if (!screenshots) return;
      await evaluate('document.querySelectorAll(".toast-close").forEach(b=>b.click())');
      await new Promise(r => setTimeout(r, 180));
      fs.mkdirSync(screenshots, { recursive: true });
      const shot = await cdp('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(screenshots, name + '.png'), Buffer.from(shot.data, 'base64'));
    }

    await cdp('Emulation.setDeviceMetricsOverride', { width: 1200, height: 780, deviceScaleFactor: 1, mobile: false });
    await evaluate('document.documentElement.setAttribute("data-theme","light");__fixture.cloudToolsMode=true;__fixture.directoryMode=false;__fixture.deepMode=false;__fixture.navigationMode=false;__fixture.archivePwdRequired=true;__fixture.archiveConflictOnce=true;__fixture.recycleItems=[{recordId:"rec-1",fid:"rf-1",name:"旧报告.pdf",dir:false,ext:"pdf",size:524288,pdirFid:"0",pdirName:"全部文件",deletedAt:1763817600000,remainMs:7*86400000},{recordId:"rec-2",fid:"rf-2",name:"草稿目录",dir:true,ext:"",size:0,pdirFid:"folder-A",pdirName:"一级目录",deletedAt:1763817600000,remainMs:2*86400000}];QKUI.setView("files");QKUI.navigate("0","全部文件",undefined,{skipCache:true})');
    await until('QKUI.state.items.length===4 && !QKUI.state.loading && !!document.querySelector(".row[data-fid=\\"folder-A\\"]")', 'cloud tools list loaded');

    // 1. 无需点开详情抽屉，主列表自动后台统计并直接显示文件夹真实大小；打开详情抽屉也正确格式化数组形式 fullPath
    await until('document.querySelector(".row[data-fid=\\"folder-A\\"] .col-size").textContent.includes("181 MB") && document.querySelector(".row[data-fid=\\"folder-B\\"] .col-size").textContent.includes("40.0 MB")', 'folder sizes auto-populated in main file list without opening inspector');
    await evaluate('QKUI.setInspectorOpen(true)');
    await click('.row[data-fid="folder-A"]');
    await until('document.getElementById("inspector-body").textContent.includes("181 MB") && document.getElementById("inspector-body").textContent.includes("7 项") && document.getElementById("inspector-body").textContent.includes("/全部文件/一级目录")', 'folder real size and formatted path displayed in inspector');
    await capture('cloud-folder-inspector');

    // 增量勾选第二个文件夹，触发多选总大小统计
    await click('.row[data-fid="folder-B"] input[type="checkbox"]');
    await until('!!document.getElementById("btn-inspector-calc-multi")', 'multi-select folder calc button visible');
    await click('#btn-inspector-calc-multi');
    await until('document.getElementById("inspector-body").textContent.includes("221 MB") && document.getElementById("inspector-body").textContent.includes("10 项")', 'multi-select folder total calculated');

    // 2. 文件详细信息增强（时长/fps/来源/路径/摘要）+ 历史版本查看与恢复
    await click('.row[data-fid="tool-video"]');
    await until('document.getElementById("inspector-body").textContent.includes("02:05") && document.getElementById("inspector-body").textContent.includes("60 fps") && document.getElementById("inspector-body").textContent.includes("手动上传")', 'enriched media details shown');
    await click('#btn-inspector-revisions');
    await until('document.querySelectorAll(".inspector-rev-item").length===2', 'file revisions loaded');
    await click('.inspector-rev-next');
    await until('document.querySelectorAll(".inspector-rev-item").length===3 && !document.querySelector(".inspector-rev-next")', 'revision pagination deduplicates the previous page');
    await click('.inspector-rev-item button');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .dlg-confirm")', 'revision revert confirm dialog opened');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
    await until('__fixtureCalls.some(c=>c.method==="fs.revertRevision" && c.params.fid==="tool-video" && c.params.version===2)', 'revision reverted');

    // 3. 云解压弹窗：密码拦截 -> 正确密码解锁 -> 目录钻取 -> 同名覆盖确认 -> 任务完成与跳转
    assert.equal(await evaluate('document.querySelector(".row[data-fid=\\"tool-zip\\"] .op[data-op=\\"unarchive\\"]").hidden'), false, 'archive row shows unarchive op button');
    assert.equal(await evaluate('document.querySelector(".row[data-fid=\\"tool-video\\"] .op[data-op=\\"unarchive\\"]").hidden'), true, 'non-archive row hides unarchive op button');
    await click('.row[data-fid="tool-zip"] .op[data-op="unarchive"]');
    await until('!!document.getElementById("archive-pwd-input") && !document.querySelector(".archive-pwd-bar").hidden', 'password prompt shown for encrypted archive');
    await evaluate('document.getElementById("archive-pwd-input").value="wrong"');
    await click('#archive-pwd-submit');
    await until('document.querySelector(".archive-pwd-msg").textContent.includes("不正确")', 'wrong password feedback shown');
    await evaluate('document.getElementById("archive-pwd-input").value="secret123"');
    await click('#archive-pwd-submit');
    await until('document.querySelectorAll(".archive-row").length===2', 'archive root unlocked and listed');
    await evaluate('__fixture.archivePageFailsOnce=true; const more=document.querySelector(".picker-more"); more.click(); more.click()');
    await until('document.querySelector(".picker-more")?.textContent==="重试加载更多"', 'failed next page can be retried');
    assert.equal(await evaluate('document.querySelectorAll(".archive-row").length'), 2, 'existing archive entries survive page failure');
    assert.equal(await evaluate('__fixtureCalls.filter(c=>c.method==="archive.preview" && c.params.page===2).length'), 1,
      'repeated next-page clicks share one request');
    await click('.picker-more');
    await until('document.querySelectorAll(".archive-row").length===3', 'archive next page appended once');
    await capture('cloud-archive-modal');
    // 钻取子目录 docs
    await click('.archive-row[data-path-no="1"] .picker-enter');
    await until('document.querySelector(".archive-row-name")?.textContent==="inside.md"', 'drilled into archive subfolder');
    // 勾选子文件并触发解压 -> 遭遇 CONFLICT 弹窗 -> 确认覆盖 -> 进度完成 -> 前往查看
    await click('.archive-row[data-path-no="1/1"] input[type="checkbox"]');
    await click('#archive-btn-extract-sel');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .dlg-confirm")', 'conflict overwrite confirm dialog shown');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn-danger');
    await until('!document.getElementById("archive-btn-goto").hidden', 'archive extraction finished with goto button');
    assert.ok(await evaluate('__fixtureCalls.some(c=>c.method==="archive.unarchive" && c.params.conflictMode===2)'), 'retried with overwrite conflictMode=2');
    await click('#archive-btn-goto');
    await until('QKUI.state.fid==="folder-A"', 'jumped to extracted target dir');

    // 4. 空间占用明细弹窗（点击侧边栏空间卡片打开）
    await click('#sidebar-quota');
    await until('document.querySelectorAll(".storage-row").length===3', 'storage breakdown modal loaded');
    assert.ok((await evaluate('document.querySelector(".dlg-storage").textContent')).includes('手动上传'), 'storage category label shown');
    await capture('cloud-storage-modal');
    await click('#storage-btn-recycle');

    // 5. 回收站视图：列表渲染 -> 单项还原 -> 彻底删除 -> 760px 零溢出
    await until('QKUI.state.view==="recycle" && document.querySelectorAll(".recycle-row").length===2', 'recycle view opened from storage modal');
    await capture('cloud-recycle-view');
    await click('.recycle-row[data-record-id="rec-1"] button[aria-label^="还原"]');
    await until('__fixtureCalls.some(c=>c.method==="recycle.recover" && c.params.recordIds[0]==="rec-1") && document.querySelectorAll(".recycle-row").length===1', 'recycled item recovered');
    await click('#btn-recycle-clear');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .dlg-confirm")', 'clear recycle confirm shown');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn-danger');
    await until('__fixtureCalls.some(c=>c.method==="recycle.remove" && c.params.clearAll===true) && document.querySelectorAll(".recycle-row").length===0', 'recycle bin cleared');

    // 6. 首次使用引导教程：支持分步浏览、一键「全部跳过」持久化 tutorialSeen，并可从设置页重新打开
    await evaluate('QKUI.setView("files");QKUI.state.settings.tutorialSeen=false;__fixture.settings.tutorialSeen=false;window.__tutRes=QKUI.showOnboardingTutorial();void 0');
    await until('!!document.getElementById("tut-btn-skip")', 'onboarding tutorial opened');
    assert.equal(await evaluate('document.querySelector(".tut-step-counter").textContent'), '1 / 4', 'tutorial starts at step 1/4');
    await capture('v1-onboarding-tutorial');
    await click('#tut-btn-next');
    assert.equal(await evaluate('document.querySelector(".tut-step-counter").textContent'), '2 / 4', 'next button advances to step 2/4');
    await click('#tut-btn-prev');
    assert.equal(await evaluate('document.querySelector(".tut-step-counter").textContent'), '1 / 4', 'prev button goes back to step 1/4');
    await click('#tut-btn-skip');
    await until('!document.querySelector(".dlg-tutorial") && __fixture.settings.tutorialSeen===true', 'skip all closes tutorial and persists tutorialSeen');
    await evaluate('QKUI.setView("settings")');
    await click('#btn-open-tutorial');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .dlg-tutorial")', 'reopened tutorial from settings');
    await click('.overlay:not(.overlay-out) #tut-btn-next');
    await click('.overlay:not(.overlay-out) #tut-btn-next');
    await click('.overlay:not(.overlay-out) #tut-btn-next');
    assert.equal(await evaluate('document.querySelector(".overlay:not(.overlay-out) .tut-step-counter").textContent'), '4 / 4', 'reached final step 4/4');
    await click('.overlay:not(.overlay-out) #tut-btn-next');
    await until('!document.querySelector(".overlay:not(.overlay-out) .dlg-tutorial")', 'completed tutorial closes cleanly');

    await evaluate('__fixture.cloudToolsMode=false;QKUI.setInspectorOpen(false);QKUI.setView("files")');
  });

  await t.test('folder delete auto-refreshes, recursive folder download preserves subdirs, and feedback history supports two-way replies', async (folderTests) => {
    // 1. 文件夹异步删除：提交后立即乐观移除 + 异步任务完成后自动刷新目录
    await evaluate(`
      __fixture.customSaveDir = '';
      __fixture.settings.askDownloadDir = false;
      QKUI.state.settings.askDownloadDir = false;
      QKUI.state.settings.downloadDir = '/fixture';
      __fixture.folderOpsMode = true;
      __fixture.asyncDeleteMode = true;
      __fixture.deletedFids = new Set();
      __fixture.folderTree = {
        '0': [
          {fid:'dir-del', name:'待删文件夹', dir:true, size:0, updatedAt:1763817600000, pdirFid:'0'},
          {fid:'dir-pack', name:'项目资料', dir:true, size:0, updatedAt:1763817600000, pdirFid:'0'},
          {fid:'dir-empty', name:'空目录', dir:true, size:0, updatedAt:1763817600000, pdirFid:'0'},
          {fid:'root-doc', name:'说明.md', dir:false, size:512, updatedAt:1763817600000, ext:'md', pdirFid:'0'}
        ],
        'dir-pack': [
          {fid:'sub-a', name:'子目录A', dir:true, size:0, updatedAt:1763817600000, pdirFid:'dir-pack'},
          {fid:'pack-f1', name:'首页.pdf', dir:false, size:2048, updatedAt:1763817600000, ext:'pdf', pdirFid:'dir-pack'}
        ],
        'sub-a': [
          {fid:'pack-f2', name:'报表.xlsx', dir:false, size:4096, updatedAt:1763817600000, ext:'xlsx', pdirFid:'sub-a'}
        ],
        'dir-empty': []
      };
      QKUI.setView('files');
      QKUI.navigate('0');
    `);
    await until('QKUI.state.items.length===4 && !QKUI.state.loading', 'folderOps root loaded');

    // 文件夹行上的下载按钮可见且文案为「下载文件夹」
    assert.equal(await evaluate('document.querySelector(".row[data-fid=\\"dir-pack\\"] .op[data-op=\\"download\\"]").hidden'), false, 'folder row shows download op button');
    assert.equal(await evaluate('document.querySelector(".row[data-fid=\\"dir-pack\\"] .op[data-op=\\"download\\"]").title'), '下载文件夹');

    // 删除文件夹（异步 taskId）：应立即从列表移除，且轮询完成后触发目录刷新
    const listBeforeDel = await evaluate('__fixtureCalls.filter(c=>c.method==="fs.list").length');
    await click('.row[data-fid="dir-del"] .op[data-op="remove"]');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .dlg-confirm")', 'confirm delete folder');
    await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
    await until('!document.querySelector(".row[data-fid=\\"dir-del\\"]")', 'deleted folder immediately removed from DOM');
    await until('__fixtureCalls.some(c=>c.method==="fs.taskStatus") && __fixtureCalls.filter(c=>c.method==="fs.list").length>' + listBeforeDel, 'async task polled and directory auto-refreshed');
    assert.equal(await evaluate('QKUI.state.items.some(i=>i.fid==="dir-del")'), false, 'deleted folder stays gone after refresh');

    // 2. 递归下载单个文件夹：自动扫描子目录并传 relDirs 保留层级结构
    const dlBefore = await evaluate('__fixtureCalls.filter(c=>c.method==="transfer.download").length');
    await click('.row[data-fid="dir-pack"] .op[data-op="download"]');
    await until('__fixtureCalls.filter(c=>c.method==="transfer.download").length>' + dlBefore, 'recursive folder download queued');
    const folderDlParams = await evaluate('__fixtureCalls.filter(c=>c.method==="transfer.download").at(-1).params');
    assert.deepEqual(folderDlParams.fids, ['pack-f1', 'pack-f2']);
    assert.deepEqual(folderDlParams.names, ['首页.pdf', '报表.xlsx']);
    assert.deepEqual(folderDlParams.relDirs, [['项目资料'], ['项目资料', '子目录A']]);
    assert.equal(folderDlParams.localDir, '/fixture');

    // 混合多选（文件夹 + 根目录文件）通过批量栏下载
    const dlBeforeMix = await evaluate('__fixtureCalls.filter(c=>c.method==="transfer.download").length');
    await click('.row[data-fid="dir-pack"] input[type="checkbox"]');
    await click('.row[data-fid="root-doc"] input[type="checkbox"]');
    await click('#bulkbar [data-bulk="download"]');
    await until('__fixtureCalls.filter(c=>c.method==="transfer.download").length>' + dlBeforeMix, 'mixed folder+file bulk download queued');
    const mixParams = await evaluate('__fixtureCalls.filter(c=>c.method==="transfer.download").at(-1).params');
    assert.deepEqual(mixParams.fids, ['root-doc', 'pack-f1', 'pack-f2']);
    assert.deepEqual(mixParams.relDirs, [[], ['项目资料'], ['项目资料', '子目录A']]);

    // 空目录下载不抛异常、不创建空任务，弹出友好提示
    const dlBeforeEmpty = await evaluate('__fixtureCalls.filter(c=>c.method==="transfer.download").length');
    await click('.row[data-fid="dir-empty"] .op[data-op="download"]');
    await until('document.getElementById("toasts").textContent.includes("没有可下载的文件")', 'empty folder friendly toast');
    assert.equal(await evaluate('__fixtureCalls.filter(c=>c.method==="transfer.download").length'), dlBeforeEmpty);

    await folderTests.test('one folder scans multiple branches at once, reaches 35 levels and downloads over 5,000 files', async () => {
      const before = await evaluate('__fixtureCalls.filter(c=>c.method==="transfer.download").length');
      await evaluate(`(() => {
        const tree = __fixture.folderTree;
        const folder = fid => ({fid,name:fid,dir:true,size:0,pdirFid:'0'});
        tree['0'].push(folder('stress-root'));
        tree['stress-root'] = [folder('stress-d0'),folder('stress-bulk'),folder('stress-empty1'),folder('stress-empty2')];
        for (let i=0;i<34;i++) tree['stress-d'+i]=[folder('stress-d'+(i+1))];
        tree['stress-d34'] = [{fid:'deep-leaf',name:'deep.txt',dir:false}];
        tree['stress-bulk'] = Array.from({length:5100},(_,i)=>({fid:'stress-file-'+i,name:'file-'+i,dir:false}));
        __fixture.scanProbe={active:0,peak:0};
        QKUI.navigate('0','全部文件',undefined,{skipCache:true});
      })()`);
      await click('.row[data-fid="stress-root"] .op[data-op="download"]');
      await until('document.querySelector(".overlay:not(.overlay-out) .dlg-msg")?.textContent.includes("5101")', 'large scan confirmation');
      await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
      const calls = '__fixtureCalls.filter(c=>c.method==="transfer.download").slice('+before+')';
      await until(calls+'.reduce((sum,c)=>sum+c.params.fids.length,0)===5101', 'all 5101 files queued');
      assert.ok(await evaluate('__fixture.scanProbe.peak >= 3'));
      assert.equal(await evaluate(calls+'.map(c=>c.params.relDirs[c.params.fids.indexOf("deep-leaf")]).find(Boolean).length'), 36);
      await evaluate('delete __fixture.scanProbe;__fixture.folderTree["0"] = __fixture.folderTree["0"].filter(x=>x.fid!=="stress-root");__fixture.tasks=[];__fixtureEmit("qk:transfer-update",[])');
    });

    await folderTests.test('switching to recycle view during async remove auto-refreshes recycle list when task finishes', async () => {
      await evaluate(`(() => {
        __fixture.folderTree['0'].push({fid:'dir-recycle-sync',name:'异步进回收站目录',dir:true,size:0,pdirFid:'0'});
        __fixture.recycleItems = [];
        __fixture.asyncTaskDoneAfter = 2;
        __fixture.recycleAddedOnTaskDone = [{recordId:'rec-async-1',fid:'dir-recycle-sync',name:'异步进回收站目录',dir:true,ext:'',size:0,pdirFid:'0',pdirName:'全部文件',deletedAt:1763817600000,remainMs:10*86400000}];
        QKUI.navigate('0','全部文件',undefined,{skipCache:true});
      })()`);
      await until('!!document.querySelector(".row[data-fid=\\"dir-recycle-sync\\"]")', 'temp folder ready for async delete test');
      await click('.row[data-fid="dir-recycle-sync"] .op[data-op="remove"]');
      await until('!!document.querySelector(".overlay:not(.overlay-out) .dlg-confirm")', 'confirm async delete');
      await click('.overlay:not(.overlay-out) .dlg-foot .btn:last-child');
      await until('__fixtureCalls.some(c=>c.method==="fs.remove" && c.params.fids.includes("dir-recycle-sync"))', 'async remove submitted');
      await evaluate('QKUI.setView("recycle")');
      await until('QKUI.state.view==="recycle" && document.querySelectorAll(".recycle-row").length===0', 'initial empty recycle view while delete task is still polling');
      await until('document.querySelectorAll(".recycle-row[data-record-id=\\"rec-async-1\\"]").length===1', 'recycle view auto-refreshed after async delete finished');
      await evaluate('delete __fixture.asyncTaskDoneAfter;delete __fixture.recycleAddedOnTaskDone;__fixture.recycleItems=[];QKUI.setView("files")');
    });

    // 3. 我的反馈历史与双向回复 UI
    await evaluate(`
      __fixture.settings.serverOptIn = true;
      QKUI.state.settings.serverOptIn = true;
      __fixture.feedbackItems = [{
        id: 101,
        createdAt: 1763817600000,
        updatedAt: 1763817660000,
        status: 'in_progress',
        appVersion: '1.0.0',
        category: 'bug',
        message: '删除文件夹未自动刷新',
        adminNote: '已定位，正在修复中',
        hasAdminReply: true,
        lastSender: 'admin',
        replyCount: 1,
        messages: [{ id: 1, sender: 'admin', message: '已定位，正在修复中', createdAt: 1763817660000 }]
      }];
      QKUI.setView('feedback');
    `);
    await until('document.querySelectorAll(".fb-thread-card").length===1', 'feedback history rendered');
    const histText = await evaluate('document.getElementById("fb-history-list").textContent');
    assert.ok(histText.includes('处理中') && histText.includes('作者已回复') && histText.includes('已定位，正在修复中'), 'shows status pill and admin reply');

    // 用户追加新消息
    await evaluate('document.querySelector(".fb-thread-card[data-fb-id=\\"101\\"] .fb-reply-input").value="感谢回复，期待新版！"');
    await click('.fb-thread-card[data-fb-id="101"] .fb-reply-row button');
    await until('document.querySelectorAll(".fb-thread-card[data-fb-id=\\"101\\"] .fb-chat-msg").length===2', 'user follow-up appended to thread');
    assert.ok((await evaluate('document.getElementById("fb-history-list").textContent')).includes('感谢回复，期待新版！'));

    // 4. 更新横幅按钮「稍后再说」「查看更新」真实可点击 + 下载更新包后出现「立即打开安装包」
    await evaluate('QKUI.setView("settings")');
    await click('#btn-hub-check');
    await until('!!document.querySelector("[data-banner=\\"hub-update\\"]") && !document.getElementById("btn-hub-download").hidden', 'update banner and download button shown');
    // 点「稍后再说」必须关闭横幅并记住忽略版本
    await click('[data-banner="hub-update"] .btn:nth-last-child(2)');
    await until('!document.querySelector("[data-banner=\\"hub-update\\"]")', 'dismiss later button closed update banner');
    assert.equal(await evaluate('QKUI.state.hub.dismissedUpdateVersion'), '1.0.1');
    // 手动再查一次并切回文件视图，点「查看更新」必须跳转设置视图并收起横幅
    await click('#btn-hub-check');
    await until('!!document.querySelector("[data-banner=\\"hub-update\\"]")', 'update banner shown again');
    await evaluate('QKUI.setView("files")');
    await evaluate('Array.from(document.querySelectorAll("[data-banner=\\"hub-update\\"] button")).find(b=>b.textContent==="查看更新").click()');
    await until('QKUI.state.view==="settings" && !document.querySelector("[data-banner=\\"hub-update\\"]")', 'view update button navigated to settings and closed banner');
    await click('#btn-hub-download');
    await until('!document.getElementById("btn-hub-open-pkg").hidden', 'open package button shown after verified download');
    await click('#btn-hub-open-pkg');
    await until('__fixtureCalls.some(c=>c.method==="hub.installUpdate" && c.params.path==="/fixture/QuarkDriveLite-1.0.1.zip")', 'one-click install called hub.installUpdate with verified path');
    await click('#btn-hub-update-all');
    await until('__fixtureCalls.some(c=>c.method==="hub.downloadUpdate" && c.params.managed===true && c.params.localDir===undefined)', 'auto-update uses private storage');
    await until('__fixtureCalls.some(c=>c.method==="hub.installUpdate" && c.params.silent===true)', 'one click installs the verified package');
    // 常规更新面板也提供 GitHub Releases 备用下载按钮
    assert.equal(await evaluate('document.getElementById("btn-hub-github").hidden'), false, 'secondary GitHub fallback button visible on update');

    for (const [key, filename] of [
      ['macos-x64', 'QuarkDriveLite-1.0.1-macOS-x64.zip'],
      ['windows-x64-setup', 'QuarkDriveLite-1.0.1-Windows-x64-Setup.exe'],
      ['windows-x64-portable', 'QuarkDriveLite-1.0.1-Windows-x64-Portable.zip'],
      ['linux-x64-deb', 'QuarkDriveLite-1.0.1-Linux-x64.deb'],
      ['linux-x64-appimage', 'QuarkDriveLite-1.0.1-Linux-x64.AppImage']
    ]) {
      await evaluate(`
        __fixture.hubLatest = Object.assign({}, __fixture.hubLatest, {
          installType: '',
          recommendedAssetKey: ${JSON.stringify(key)},
          recommendedAsset: { filename: ${JSON.stringify(filename)}, size: 1000000 }
        });
      `);
      await click('#btn-hub-check');
      await until('!document.getElementById("btn-hub-update-all").hidden && document.querySelector("[data-banner=\\"hub-update\\"] .btn-primary")?.textContent==="立即更新"', key + ' exposes one-click update');
      const callsBefore = await evaluate('__fixtureCalls.filter(c=>c.method==="hub.installUpdate" && c.params.silent).length');
      await click('[data-banner="hub-update"] .btn-primary');
      await until(`__fixtureCalls.filter(c=>c.method==="hub.installUpdate" && c.params.silent).length === ${callsBefore + 1} && !QKUI.state.hub.downloading`, key + ' installs from the banner');
      assert.equal(await evaluate('__fixtureCalls.filter(c=>c.method==="hub.downloadUpdate").at(-1).params.assetKey'), key);
    }

    await folderTests.test('an announcement opens the update controls before the server check finishes', async () => {
      await evaluate(`__fixture.originalHub=__fixture.hubLatest;
        __fixture.hubLatest={...__fixture.hubLatest,liveBanner:{id:'cta-fixture',enabled:true,
          text:'可下载新版本',ctaLabel:'定位更新',ctaAction:'update'}};
        QKUI.setView('settings');`);
      await click('#btn-hub-check');
      await until('!!document.querySelector("[data-banner=hub-live-banner] button.btn-primary")', 'update announcement shown');
      await evaluate(`__fixture.delayUpdateCheck=true;QKUI.state.hub.latest=null;QKUI.setView('files');
        __fixture.oldScroller=Element.prototype.scrollIntoView;
        const button=document.getElementById('btn-hub-download');
        __fixture.oldDownloadScroller=button.scrollIntoView;
        Element.prototype.scrollIntoView=function(){__fixture.scrolledTo=this.id;};
        button.scrollIntoView=Element.prototype.scrollIntoView;`);
      try {
        await click('[data-banner="hub-live-banner"] button.btn-primary');
        await until('QKUI.state.view==="settings" && typeof __fixture.releaseUpdateCheck==="function"', 'delayed check in background');
        await until('["hub-update-summary","btn-hub-check"].includes(__fixture.scrolledTo)', 'settings update entry revealed immediately');
        await evaluate('__fixture.delayUpdateCheck=false;__fixture.releaseUpdateCheck()');
        await until('!QKUI.state.hub.checking', 'signed update result processed');
        await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
        const entry = await evaluate('({target:__fixture.scrolledTo,active:document.activeElement.id,hidden:document.getElementById("btn-hub-download").hidden,disabled:document.getElementById("btn-hub-download").disabled,hasAsset:!!QKUI.state.hub.latest?.recommendedAsset,assetKey:QKUI.state.hub.latest?.recommendedAssetKey,setting:QKUI.state.settings.serverOptIn})');
        assert.equal(entry.target, 'btn-hub-download', JSON.stringify(entry));
        assert.equal(entry.active, 'btn-hub-download', JSON.stringify(entry));
        const phases = await evaluate('__fixtureCalls.filter(c=>c.method==="hub.recordEvent" && c.params.code==="UPDATE_FLOW").map(c=>c.params.meta.phase)');
        assert.ok(phases.includes('notice_click') && phases.includes('settings_open'));
      } finally {
        await evaluate('Element.prototype.scrollIntoView=__fixture.oldScroller;document.getElementById("btn-hub-download").scrollIntoView=__fixture.oldDownloadScroller;__fixture.hubLatest=__fixture.originalHub;__fixture.delayUpdateCheck=false;if(__fixture.releaseUpdateCheck)__fixture.releaseUpdateCheck()');
      }
    });

    // 4b. Linux AppImage 场景（无中转直链）：隐藏直链下载，显示 AppImage 专属中文指引并高亮 GitHub 下载按钮
    await evaluate(`
      __fixture.hubLatest = Object.assign({}, __fixture.hubLatest, {
        installType: 'appimage',
        recommendedAssetKey: 'linux-x64-appimage',
        recommendedAsset: null
      });
    `);
    await click('#btn-hub-check');
    await until('document.getElementById("btn-hub-download").hidden && !document.getElementById("btn-hub-github").hidden && document.getElementById("btn-hub-github").classList.contains("btn-primary")', 'AppImage fallback shows primary GitHub Releases button');
    const appImageHint = await evaluate('document.getElementById("hub-update-fallback-hint").textContent');
    assert.ok(appImageHint.includes('AppImage') && appImageHint.includes('GitHub Releases') && appImageHint.includes('.deb'), 'AppImage fallback hint explains GitHub Releases and .deb option');
    await click('#btn-hub-github');
    await until('__fixtureCalls.some(c=>c.method==="hub.openReleasePage")', 'clicking GitHub fallback calls hub.openReleasePage');

    // 4c. 强升级提醒（forceUpgrade=true）：弹出 warn 级横幅且不提供「稍后再说」忽略按钮
    await evaluate(`
      __fixture.hubLatest = Object.assign({}, __fixture.hubLatest, {
        forceUpgrade: true,
        minVersion: '1.3.0',
        installType: 'app_bundle',
        recommendedAssetKey: 'macos-arm64',
        recommendedAsset: { filename: 'QuarkDriveLite-1.3.2.zip', size: 5000000 }
      });
    `);
    await click('#btn-hub-check');
    await until('!!document.querySelector("[data-banner=\\"hub-update\\"]") && document.querySelector("[data-banner=\\"hub-update\\"]").textContent.includes("重要更新")', 'forceUpgrade renders mandatory upgrade warning banner');
    assert.equal(await evaluate('document.querySelector("[data-banner=\\"hub-update\\"]").textContent.includes("稍后再说")'), false, 'forceUpgrade banner cannot be permanently dismissed');

    // 5. Issue #5 回归：单击选中行绝不顶偏列表（0px 位移），同一坐标双击立刻进入文件夹，悬浮批量条正常可用
    await evaluate('QKUI.setView("files");QKUI.navigate("0","全部文件",undefined,{skipCache:true})');
    await until('QKUI.state.fid==="0" && !QKUI.state.loading && !!document.querySelector(".row[data-fid=\\"dir-pack\\"]")', 'root ready for zero-shift dblclick test');
    await new Promise(r => setTimeout(r, 240));
    const rowBoxBefore = await evaluate('(() => { const r = document.querySelector(".row[data-fid=\\"dir-pack\\"]").getBoundingClientRect(); return { x: r.left + 120, y: r.top + r.height / 2, top: r.top }; })()');
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: rowBoxBefore.x, y: rowBoxBefore.y, button: 'left', clickCount: 1 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rowBoxBefore.x, y: rowBoxBefore.y, button: 'left', clickCount: 1 });
    const rowTopAfterClick1 = await evaluate('document.querySelector(".row[data-fid=\\"dir-pack\\"]").getBoundingClientRect().top');
    assert.ok(Math.abs(rowTopAfterClick1 - rowBoxBefore.top) < 0.5, 'selecting row must cause strictly 0px vertical layout shift (delta=' + (rowTopAfterClick1 - rowBoxBefore.top) + ')');
    await new Promise(r => setTimeout(r, 40));
    await cdp('Input.dispatchMouseEvent', { type: 'mousePressed', x: rowBoxBefore.x, y: rowBoxBefore.y, button: 'left', clickCount: 2 });
    await cdp('Input.dispatchMouseEvent', { type: 'mouseReleased', x: rowBoxBefore.x, y: rowBoxBefore.y, button: 'left', clickCount: 2 });
    await until('QKUI.state.fid==="dir-pack" && !QKUI.state.loading', 'real-coordinate double click entered folder on first attempt');

    // 返回根目录单选一行并等待悬浮条滑出：仍保持 0px 位移，且「取消选择」可正常清空
    await evaluate('QKUI.navigate("0","全部文件",undefined,{skipCache:true})');
    await until('QKUI.state.fid==="0" && !QKUI.state.loading && !!document.querySelector(".row[data-fid=\\"dir-pack\\"]")', 'back at root for floating dock test');
    await new Promise(r => setTimeout(r, 220));
    const topBeforeSel = await evaluate('document.querySelector(".row[data-fid=\\"dir-pack\\"]").getBoundingClientRect().top');
    await click('.row[data-fid="dir-pack"]');
    await until('!document.getElementById("bulkbar").hidden && !document.getElementById("bulkbar").classList.contains("bulk-dock-delay")', 'floating bulk dock revealed smoothly after single click');
    const topAfterSel = await evaluate('document.querySelector(".row[data-fid=\\"dir-pack\\"]").getBoundingClientRect().top');
    assert.ok(Math.abs(topAfterSel - topBeforeSel) < 0.5, 'floating bulk dock must not shift file rows (delta=' + (topAfterSel - topBeforeSel) + ')');
    await click('#bulkbar [data-bulk="clear"]');
    await until('document.getElementById("bulkbar").hidden && QKUI.state.selected.size===0', 'clear button hides floating bulk dock');

    // 单选压缩包时底部悬浮栏自动显示「云解压」按钮，点击直达云解压弹窗；非压缩包时自动隐藏
    assert.equal(await evaluate('document.getElementById("bulk-unarchive").hidden'), true, 'bulk unarchive hidden when cleared');
    await evaluate('__fixture.folderOpsMode=false;__fixture.cloudToolsMode=true;QKUI.navigate("0","全部文件",undefined,{skipCache:true})');
    await until('QKUI.state.fid==="0" && !QKUI.state.loading && !!document.querySelector(".row[data-fid=\\"tool-zip\\"]")', 'root ready with archive file');
    await click('.row[data-fid="tool-zip"] input[type="checkbox"]');
    await until('!document.getElementById("bulkbar").hidden && !document.getElementById("bulk-unarchive").hidden', 'floating dock shows unarchive button for selected zip');
    await click('#bulk-unarchive');
    await until('!!document.querySelector(".dlg-title") && document.querySelector(".dlg-title").textContent.includes("云解压")', 'floating dock unarchive button opens cloud archive modal');
    await evaluate('document.querySelector(".overlay .btn-ghost")?.click();__fixture.cloudToolsMode=false;__fixture.asyncDeleteMode=false;QKUI.setView("files")');
  });

  await t.test('Hub update and feedback polling survives authentication completing after Hub startup', async () => {
    await cdp('Page.navigate', { url: new URL('?hubBeforeAuth=1', rendererUrl).href });
    await until('typeof window.__completeBootAuth === "function" && window.__hubPollIntervals.size === 1', 'Hub started while authentication was pending');
    await evaluate('window.__completeBootAuth()');
    await until('performance.getEntriesByName("qdl-ui-ready").length > 0 && !QKUI.state.hub.checking && !QKUI.state.hub.feedbackLoading', 'startup finished');
    assert.equal(await evaluate('window.__hubPollIntervals.size'), 1, 'completing startup keeps the background Hub poll');
    await evaluate('__fixtureCalls.length=0; window.__hubTestElapsed += 16 * 60 * 1000; window.__hubPollIntervals.values().next().value()');
    await until('__fixtureCalls.some(c=>c.method==="hub.checkUpdate") && __fixtureCalls.some(c=>c.method==="hub.listFeedback")', 'background poll checks both updates and feedback');
    await until('!QKUI.state.hub.checking && !QKUI.state.hub.feedbackLoading', 'first background poll settled');
    await evaluate('__fixture.failFeedbackHistory=true; __fixture.feedbackItems=[{id:88,status:"open",message:"fixture"}]');
    await evaluate('__fixtureCalls.length=0; window.__hubTestElapsed += 16 * 60 * 1000; window.__hubPollIntervals.values().next().value()');
    await until('QKUI.state.hub.feedbackError.includes("fixture network unavailable") && !QKUI.state.hub.checking', 'transient feedback error reached renderer');
    const savedUpdate = await evaluate('QKUI.state.hub.latest.latestVersion');
    await evaluate('__fixtureCalls.length=0; window.__hubTestElapsed += 16 * 60 * 1000; window.__hubPollIntervals.values().next().value()');
    await until('__fixtureCalls.some(c=>c.method==="hub.checkUpdate") && !QKUI.state.hub.checking', 'working update poll continues');
    assert.equal(await evaluate('__fixtureCalls.some(c=>c.method==="hub.listFeedback")'), false, 'failed feedback poll backs off independently');
    assert.equal(await evaluate('QKUI.state.hub.latest.latestVersion'), savedUpdate);
    await evaluate('__fixture.failFeedbackHistory=false; QKUI.setView("feedback")');
    await until('QKUI.state.hub.feedbackItems.some(item=>item.id===88)', 'opening feedback refreshes during background backoff');
    await evaluate('__fixtureCalls.length=0; window.__hubTestElapsed += 16 * 60 * 1000; window.__hubPollIntervals.values().next().value()');
    await until('__fixtureCalls.some(c=>c.method==="hub.listFeedback")', 'successful refresh restores the normal feedback poll interval');
    await until('!QKUI.state.hub.checking && !QKUI.state.hub.feedbackLoading', 'restored polling settled');
    await evaluate('__fixture.failUpdateCheck=true; __fixtureCalls.length=0; window.__hubTestElapsed += 16 * 60 * 1000; window.__hubPollIntervals.values().next().value()');
    await until('__fixtureCalls.some(c=>c.method==="hub.checkUpdate") && !QKUI.state.hub.checking', 'update check transient failure settled');
    assert.equal(await evaluate('QKUI.state.hub.latest.latestVersion'), savedUpdate, 'keeps the last verified update result');
    await evaluate('__fixtureCalls.length=0; window.__hubTestElapsed += 16 * 60 * 1000; window.__hubPollIntervals.values().next().value()');
    await until('__fixtureCalls.some(c=>c.method==="hub.listFeedback")', 'feedback still polls while the update check backs off');
    assert.equal(await evaluate('__fixtureCalls.some(c=>c.method==="hub.checkUpdate")'), false);
  });

  await t.test('Topbar share import, clipboard auto-detect dedup & toggle, save-to-drive and direct download work end-to-end', async () => {
    await cdp('Page.navigate', { url: rendererUrl });
    await until('performance.getEntriesByName("qdl-ui-ready").length > 0 && !QKUI.state.loading', 'boot ready for share test');

    // 1) Topbar button is visible and opens the Share Import modal
    assert.equal(await evaluate('document.getElementById("btn-share-import").hidden'), false, 'topbar share button visible');

    // 2) Clipboard auto-detect pops prompt once per link+passcode and respects toggle
    await evaluate('__fixture.clipboardText = "分享给你 https://pan.quark.cn/s/autoClip999 提取码：Q7m2"; QKUI.checkClipboardForShareLink(true);');
    await until('!!document.querySelector(".share-clip-toast")', 'clipboard prompt appeared');
    const clipMsg = await evaluate('document.querySelector(".share-clip-toast .toast-msg").textContent');
    assert.ok(clipMsg.includes('pan.quark.cn/s/autoClip999') && clipMsg.includes('已自动识别提取码'));
    // Re-checking identical clipboard text does not nag again
    await click('.share-clip-toast .btn-ghost');
    await until('!document.querySelector(".share-clip-toast")', 'ignored prompt closed');
    await evaluate('QKUI.checkClipboardForShareLink(true);');
    await new Promise(r => setTimeout(r, 120));
    assert.equal(await evaluate('!!document.querySelector(".share-clip-toast")'), false, 'ignored clipboard link must not re-prompt');

    // Turning clipboardShareDetect off suppresses even new clipboard links
    await evaluate('QKUI.setView("features");');
    await click('#set-clipboard-share-detect');
    await until('QKUI.state.settings.clipboardShareDetect === false', 'clipboard detect disabled');
    await evaluate('__fixture.clipboardText = "https://pan.quark.cn/s/mutedLink777"; QKUI.checkClipboardForShareLink(true);');
    await new Promise(r => setTimeout(r, 120));
    assert.equal(await evaluate('!!document.querySelector(".share-clip-toast")'), false, 'disabled toggle prevents prompt');
    await click('#set-clipboard-share-detect');
    await until('QKUI.state.settings.clipboardShareDetect === true', 'clipboard detect re-enabled');
    await evaluate('QKUI.setView("files"); __fixture.clipboardText = "";');

    // 3) Topbar click -> 41008 passcode prompt -> enter passcode -> browse folder -> direct download (nested relDirs + fidTokens) & save to drive
    await evaluate('__fixture.shareRequirePwd = "8899"; __fixtureCalls.length = 0;');
    await click('#btn-share-import');
    await until('!!document.querySelector(".dlg-share")', 'share modal opened');
    await evaluate('document.querySelector(".share-link-input").value = "https://pan.quark.cn/s/shareDemo88";');
    await click('.share-input-row .btn-primary');
    await until('document.querySelector(".dlg-share .dlg-error").hidden === false && document.querySelector(".dlg-share .dlg-error").textContent.includes("提取码")', 'passcode prompt shown on 41008');

    await evaluate('document.querySelector(".share-pwd-input").value = "8899";');
    await click('.share-input-row .btn-primary');
    await until('document.querySelectorAll(".share-row").length === 2', 'share root items rendered');

    // Select both folder (share-dir-1) and file (share-file-1), trigger direct download
    await click('.share-sel-meta input[type="checkbox"]');
    await click('.share-footer-actions .btn-primary');
    await until('__fixtureCalls.some(c => c.method === "transfer.download")', 'direct share download queued');
    const dlCall = await evaluate('__fixtureCalls.filter(c => c.method === "transfer.download").at(-1).params');
    assert.equal(dlCall.share.pwdId, 'shareDemo88');
    assert.equal(dlCall.share.stoken, 'tok_shareDemo88');
    assert.deepEqual(dlCall.fids, ['share-sub-1', 'share-file-1']);
    assert.deepEqual(dlCall.fidTokens, ['sft_sub_1', 'sft_file_1']);
    assert.deepEqual(dlCall.relDirs, [['教程资料'], []]);

    // Open again without passcode restriction and test Save to Drive
    await evaluate('__fixture.shareRequirePwd = ""; __fixtureCalls.length = 0;');
    await click('#btn-share-import');
    await until('!!document.querySelector(".dlg-share")', 'share modal reopened for save-to-drive');
    await evaluate('document.querySelector(".share-link-input").value = "https://pan.quark.cn/s/saveDemo99";');
    await click('.share-input-row .btn-primary');
    await until('document.querySelectorAll(".share-row").length === 2', 'share items loaded');
    await click('.share-sel-meta input[type="checkbox"]');
    // Click Save to Drive -> opens dir picker -> confirm saving
    await click('.share-footer-actions button:nth-child(2)');
    await until('!!document.querySelector(".dlg-picker")', 'folder picker opened for share save');
    await click('.dlg-picker .dlg-foot .btn-primary');
    await until('__fixtureCalls.some(c => c.method === "share.save")', 'share.save submitted');
    const saveCall = await evaluate('__fixtureCalls.filter(c => c.method === "share.save").at(-1).params');
    assert.equal(saveCall.pwdId, 'saveDemo99');
    assert.deepEqual(saveCall.fidList, ['share-dir-1', 'share-file-1']);
    assert.deepEqual(saveCall.fidTokenList, ['sft_dir_1', 'sft_file_1']);
  });

  await t.test('P0-P2 telemetry polish: download sizes, summary throttling, login timeout no error, and shareMetrics', async () => {
    await cdp('Page.navigate', { url: rendererUrl + '?deltaTransfers=1' });
    await until('performance.getEntriesByName("qdl-ui-ready").length > 0 && !QKUI.state.loading', 'boot ready for optimization checks');

    // 1) Regular downloadItems sends integer sizes
    await evaluate('__fixtureCalls.length = 0; QKUI.state.selected.clear();');
    const firstFileFid = await evaluate('QKUI.state.items.find(i => !i.dir).fid');
    await click('.row[data-fid="' + firstFileFid + '"] [data-op="download"]');
    await until('__fixtureCalls.some(c => c.method === "transfer.download")', 'regular download queued');
    const regDl = await evaluate('__fixtureCalls.filter(c => c.method === "transfer.download").at(-1).params');
    assert.ok(Array.isArray(regDl.sizes) && regDl.sizes.length === regDl.fids.length, 'regular download must include sizes array');
    assert.ok(regDl.sizes.every(s => Number.isInteger(s) && s >= 0), 'sizes must contain non-negative integers');

    // 2) transfer.sync summary + burst throttled transfer rendering
    await evaluate(`
      __fixture.transferRevision = 10;
      __fixture.tasks = [{ id: 't-sum-1', kind: 'download', name: 'fast.bin', size: 1024, transferred: 512, status: 'running', speed: 2048, eta: 1 }];
      __fixture.changedTasks = __fixture.tasks;
      __fixture.transferSummary = { total: 2444, active: 2400, running: 6, pending: 2394, paused: 10, failed: 0, finished: 34, downSpeed: 2048, upSpeed: 0 };
      QKUI.setView('transfers');
      window.__fixtureEmit('qk:transfer-revision', 10);
    `);
    await until('document.getElementById("transfers-summary").textContent.includes("2444")', 'summary rendered from transfer.sync');
    assert.ok((await evaluate('document.getElementById("transfers-summary").textContent')).includes('进行中 2400'));

    // Burst updates throttle smoothly and settle to final revision
    await evaluate(`
      __fixture.transferRevision = 11;
      __fixture.changedTasks = [{ id: 't-sum-1', kind: 'download', name: 'fast.bin', size: 1024, transferred: 1024, status: 'done', speed: 0, eta: 0 }];
      __fixture.transferSummary = { total: 2444, active: 0, running: 0, pending: 0, paused: 0, failed: 0, finished: 2444, downSpeed: 0, upSpeed: 0 };
      window.__fixtureEmit('qk:transfer-revision', 11);
      __fixture.transferRevision = 12;
      window.__fixtureEmit('qk:transfer-revision', 12);
    `);
    await until('document.getElementById("transfers-summary").textContent.includes("已结束 2444")', 'burst transfer updates settled cleanly');

    // 3) auth.login TIMEOUT produces no error diagnostic
    await evaluate(`
      __fixture.failLoginCode = 'TIMEOUT';
      __fixture.account = { loggedIn: false, expired: false };
      window.__fixtureEmit('qk:auth-changed', __fixture.account);
      __fixtureCalls.length = 0;
    `);
    await click('#account .btn');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .dlg-qr img")', '默认登录显示本地二维码');
    assert.equal(await evaluate('__fixtureCalls.slice(__fixtureCalls.map(c=>c.method).lastIndexOf("auth.qrStart")).some(c=>c.method==="auth.login")'), false);
    await click('.overlay:not(.overlay-out) [data-qr-fallback]');
    await until('__fixtureCalls.some(c => c.method === "auth.login")', 'auth.login attempted');
    await until('Array.from(document.querySelectorAll(".toast-msg")).some(n => n.textContent.includes("超时"))', 'warn toast shown for timeout');
    const loginErrDiag = await evaluate('__fixtureCalls.filter(c => c.method === "hub.recordDiag" && c.params && c.params.level === "error").length');
    assert.equal(loginErrDiag, 0, 'auth.login TIMEOUT must not log duplicate frontend error');
    await evaluate('__fixture.failLoginCode = "";');

    // 4) Zero-PII shareMetrics counters propagate into sendTelemetry appMetrics
    await evaluate(`
      QKUI.state.shareMetrics.shareParseOk = 2;
      QKUI.state.shareMetrics.shareSaveOk = 1;
      QKUI.state.shareMetrics.shareDirectDlOk = 1;
      QKUI.state.shareMetrics.clipboardAutoDetect = 3;
      __fixtureCalls.length = 0;
      QKUI.setView('settings');
    `);
    await click('#set-hub-optin [data-hub-optin="on"]');
    await until('__fixtureCalls.some(c => c.method === "hub.sendTelemetry")', 'telemetry sent on opt-in');
    const telCall = await evaluate('__fixtureCalls.filter(c => c.method === "hub.sendTelemetry").at(-1).params');
    assert.equal(telCall.appMetrics.clipboardShareDetect, true);
    assert.equal(telCall.appMetrics.shareParseOk, 2);
    assert.equal(telCall.appMetrics.shareSaveOk, 1);
    assert.equal(telCall.appMetrics.shareDirectDlOk, 1);
    assert.equal(telCall.appMetrics.clipboardAutoDetect, 3);
  });

  await t.test('v1.5.0-beta.1 fast transfer UX, QR login modal, coupon banner, and betaMetrics', async () => {
    await cdp('Page.navigate', { url: rendererUrl + '?deltaTransfers=1' });
    await until('performance.getEntriesByName("qdl-ui-ready").length > 0 && !QKUI.state.loading', 'boot ready for v1.5.0-beta.1 checks');

    // 1) Fast self-delivery is opt-in and never starts another login.
    await evaluate('QKUI.setView("features"); __fixtureCalls.length = 0;');
    assert.equal(await evaluate('document.getElementById("set-down-channel").value'), 'standard');
    await click('#set-fast-self');
    await until('document.getElementById("set-down-channel").value === "fast" && document.getElementById("set-fast-self").checked', 'feature and download selector agree');
    assert.equal(await evaluate('!!document.getElementById("btn-banner-qr-activate")'), false);
    assert.equal(await evaluate('__fixtureCalls.some(c => c.method === "auth.qrStart" || c.method === "auth.login")'), false);
    assert.match(await evaluate('document.getElementById("down-channel-hint").textContent'), /发给自己/);

    // 2) Transfers banner + per-task channel pills (fast / fallback / standard)
    await evaluate(`
      __fixture.transferRevision = 20;
      __fixture.tasks = [
        { id: 't-ch-fast', kind: 'download', name: 'movie.mkv', size: 2048, transferred: 1024, status: 'running', speed: 4096, eta: 1, channel: 'fast' },
        { id: 't-ch-fb', kind: 'download', name: 'archive.zip', size: 2048, transferred: 512, status: 'running', speed: 1024, eta: 2, channel: 'standard', fallbackReason: 'FAST_CDN_412' },
        { id: 't-ch-std', kind: 'download', name: 'notes.txt', size: 512, transferred: 512, status: 'done', speed: 0, eta: 0, channel: 'standard' }
      ];
      __fixture.changedTasks = __fixture.tasks;
      __fixture.transferSummary = { total: 3, active: 2, running: 2, pending: 0, paused: 0, failed: 0, finished: 1, downSpeed: 5120, upSpeed: 0 };
      QKUI.setView('transfers');
      window.__fixtureEmit('qk:transfer-revision', 20);
    `);
    await until('document.querySelectorAll(".tchannel-fast").length === 1 && document.querySelectorAll(".tchannel-fallback").length === 1 && document.querySelectorAll(".tchannel-standard").length === 1', 'channel pills rendered');
    assert.equal(await evaluate('document.getElementById("transfer-fast-banner").hidden'), false, 'fast transfer banner visible in fast mode');
    assert.equal(await evaluate('document.getElementById("transfer-fast-banner-badge").textContent'), '快传通道', 'stable fast banner uses 快传通道 badge');
    const fbTitle = await evaluate('document.querySelector(".tchannel-fallback").title');
    assert.ok(fbTitle.includes('回退普通通道') && fbTitle.includes('快传节点限流'), 'B05 fallback pill exposes friendly fallback reason tooltip: ' + fbTitle);

    // Switch to standard via banner button
    await evaluate('__fixtureCalls.length = 0;');
    await click('#btn-switch-standard');
    await until('__fixtureCalls.some(c => c.method === "settings.set" && c.params && c.params.downloadChannel === "standard")', 'settings.set called for standard switch');
    assert.equal(await evaluate('document.getElementById("set-down-channel").value'), 'standard');
    assert.equal(await evaluate('document.getElementById("set-fast-self").checked'), false);

    // NORMAL user in standard mode sees dismissible tip with one-click jump to 功能管理 filtered by 快传
    await evaluate(`
      localStorage.removeItem('qk-fast-tip-dismissed');
      QKUI.state.account.memberTier = 'NORMAL';
      QKUI.setView('files');
      QKUI.setView('transfers');
    `);
    assert.equal(await evaluate('document.getElementById("transfer-fast-banner").hidden'), false, 'NORMAL tip banner visible in standard mode');
    assert.equal(await evaluate('document.getElementById("transfer-fast-banner-badge").textContent'), '提速提示', 'NORMAL tip badge updated');
    assert.equal(await evaluate('document.getElementById("btn-open-fast-feature").hidden'), false, 'open fast feature button visible');
    assert.equal(await evaluate('document.getElementById("btn-dismiss-fast-tip").hidden'), false, 'dismiss tip button visible');
    await click('#btn-open-fast-feature');
    await until('QKUI.state.view === "features" && document.getElementById("module-search").value === "快传"', 'jump button opens features filtered by 快传');
    await evaluate('QKUI.setView("transfers");');
    await click('#btn-dismiss-fast-tip');
    assert.equal(await evaluate('document.getElementById("transfer-fast-banner").hidden'), true, 'dismiss button hides NORMAL tip banner');
    await evaluate('localStorage.removeItem("qk-fast-tip-dismissed");');

    // SHARE_FORBIDDEN (41020) failed share task exposes both saveShare and retry actions
    await evaluate(`
      __fixture.transferRevision = 21;
      __fixture.tasks = [
        { id: 't-share-41020', kind: 'download', name: 'restricted.pdf', size: 1024, transferred: 0, status: 'error', errorCode: 'SHARE_FORBIDDEN', error: '该分享暂不支持直接下载', sharePwdId: 'pwd41020' }
      ];
      __fixture.changedTasks = __fixture.tasks;
      __fixture.transferSummary = { total: 1, active: 0, running: 0, pending: 0, paused: 0, failed: 1, finished: 0, downSpeed: 0, upSpeed: 0 };
      window.__fixtureEmit('qk:transfer-revision', 21);
    `);
    await until('!!document.querySelector(".trow[data-id=\\"t-share-41020\\"] [data-tact=\\"saveShare\\"]") && !!document.querySelector(".trow[data-id=\\"t-share-41020\\"] [data-tact=\\"retry\\"]")', 'SHARE_FORBIDDEN task exposes both saveShare and retry buttons');
    await click('.trow[data-id="t-share-41020"] [data-tact="clear"]');
    await until('!document.querySelector(".trow[data-id=\\"t-share-41020\\"]")', 'cleared synthetic SHARE_FORBIDDEN task');

    // 3) Offline SVG QR login modal from #btn-qr-login-2 (B12 + B02 cancel + B03 ok/fastCredReady)
    await evaluate(`
      __fixtureCalls.length = 0;
      __fixture.qrPollStatus = 'waiting';
      QKUI.setView('settings');
    `);
    await click('#btn-qr-login-2');
    await until('__fixtureCalls.some(c => c.method === "auth.qrStart")', 'auth.qrStart invoked');
    await until('!!document.querySelector(".dlg-qr .qr-modal-box img[src^=\\"data:image/svg+xml\\"]")', 'B12 offline SVG rendered in .dlg-qr .qr-modal-box while waiting');
    // Closing while waiting invokes auth.qrCancel (B02)
    await click('.dlg-qr .dlg-foot .btn:last-child');
    await until('!document.querySelector(".dlg-qr") && __fixtureCalls.some(c => c.method === "auth.qrCancel")', 'B02 closing QR modal cancels polling token');

    assert.deepEqual(await evaluate('__fixtureCalls.filter(c => c.method==="hub.recordEvent" && c.params.code.startsWith("QR_")).map(c=>c.params.code)'), ['QR_OPEN','QR_READY','QR_CLOSED']);

    // Re-open, inspect waiting SVG, then transition to ok and check fastCredReady (B03)
    await evaluate('__fixtureCalls.length = 0; __fixture.qrPollStatus = "waiting";');
    await click('#btn-qr-login-2');
    await until('!!document.querySelector(".dlg-qr .qr-modal-box img[src^=\\"data:image/svg+xml\\"]")', 'QR SVG ready before ok transition');
    await evaluate('__fixture.qrPollStatus = "ok";');
    await until('__fixtureCalls.some(c => c.method === "auth.qrPoll")', 'auth.qrPoll invoked');
    await until('QKUI.state.account && QKUI.state.account.fastCredReady === true && !document.querySelector(".dlg-qr")', 'QR login confirmed, updated fastCredReady, and closed modal');

    assert.deepEqual(await evaluate('__fixtureCalls.filter(c=>c.method==="hub.recordEvent" && c.params.code.startsWith("QR_")).map(c=>c.params.code)'), ['QR_OPEN','QR_READY','QR_OK']);

    // 4) Coupon check -> inline banner -> user-triggered consume
    await evaluate(`
      __fixtureCalls.length = 0;
      __fixture.couponCheck = { available: true, productId: 'prod-30s', durationSec: 30, accelRatio: 2 };
      QKUI.setView('files');
    `);
    await until('!QKUI.state.loading && QKUI.state.items.some(i => !i.dir)', 'files loaded after QR login');
    const fileFid = await evaluate('(() => { const f = QKUI.state.items.find(i => !i.dir); f.size = 64 * 1024 * 1024; return f.fid; })()');
    await click('.row[data-fid="' + fileFid + '"] [data-op="download"]');
    await until('!!document.querySelector("[data-banner=\\"coupon\\"]")', 'coupon inline banner rendered');
    await click('[data-banner="coupon"] .btn-primary');
    await until('__fixtureCalls.some(c => c.method === "coupon.consume")', 'coupon.consume called on user click');
    const consumeParams = await evaluate('__fixtureCalls.filter(c => c.method === "coupon.consume").at(-1).params');
    assert.equal(consumeParams.productId, 'prod-30s');
    assert.equal(consumeParams.durationSec, 30);
    const redeemed = await evaluate('QKUI.state.betaMetrics.couponConsumes');
    await evaluate('__fixture.couponReply={consumed:true,effective:false,accelRatio:0}');
    await click('.row[data-fid="' + fileFid + '"] [data-op="download"]');
    await until('!!document.querySelector("[data-banner=coupon]")', 'second coupon');
    assert.match(await evaluate('document.querySelector("[data-banner=coupon]").textContent'), /2 倍/);
    await click('[data-banner="coupon"] .btn-primary');
    await until('document.body.textContent.includes("未确认加速生效")','no false success');
    assert.equal(await evaluate('QKUI.state.betaMetrics.couponConsumes'), redeemed);
    await evaluate('delete __fixture.couponReply');

    // 5) Zero-PII betaMetrics propagate into hub.sendTelemetry
    await evaluate(`
      __fixtureCalls.length = 0;
      QKUI.setView('settings');
    `);
    await click('#set-hub-optin [data-hub-optin="on"]');
    await until('__fixtureCalls.some(c => c.method === "hub.sendTelemetry")', 'telemetry sent with betaMetrics');
    const betaTel = await evaluate('__fixtureCalls.filter(c => c.method === "hub.sendTelemetry").at(-1).params');
    assert.equal(betaTel.appMetrics.downloadChannel, 'standard');
    assert.ok(betaTel.appMetrics.channelSwitches >= 1);
    assert.ok(betaTel.appMetrics.qrLoginAttempts >= 1);
    assert.ok(betaTel.appMetrics.qrLoginOk >= 1);
    assert.ok(betaTel.appMetrics.couponChecks >= 1);
    assert.ok(betaTel.appMetrics.couponConsumes >= 1);
    // Counters subtract sent delta after successful telemetry submission to prevent double-counting
    await until('QKUI.state.betaMetrics.qrLoginOk === 0 && QKUI.state.betaMetrics.channelSwitches === 0', 'sent appMetrics deltas reset to zero');
    // Linux RPM recommendedAssetKey enables one-click install button just like deb
    await evaluate(`
      __fixture.hubLatest = Object.assign({}, __fixture.hubLatest, {
        hasUpdate: true,
        latestVersion: '1.5.1',
        recommendedAssetKey: 'linux-x64-rpm',
        recommendedAsset: { filename: 'QuarkDriveLite-1.5.1-Linux-x64.rpm', size: 5000000 }
      });
    `);
    await click('#btn-hub-check');
    await until('document.getElementById("btn-hub-update-all").hidden === false', 'linux-x64-rpm enables one-click install button');

    // 6) R01: Recalled beta rollback banner renders rollback CTA cleanly
    await evaluate(`
      __fixture.hubLatest = Object.assign({}, __fixture.hubLatest, {
        hasUpdate: false,
        recalled: true,
        recommendedAction: 'rollback',
        rollbackToVersion: '1.4.1',
        latestVersion: '1.4.1',
        notice: '当前 Beta 版本已撤回，建议回退至 v1.4.1 稳定版'
      });
    `);
    await click('#btn-hub-check');
    await until('!!document.querySelector("[data-banner=\\"hub-update\\"]")', 'R01 recalled beta rollback banner shown');
    const rollbackText = await evaluate('document.querySelector("[data-banner=\\"hub-update\\"]").textContent');
    assert.ok(rollbackText.includes('撤回') || rollbackText.includes('1.4.1'), 'rollback banner mentions recall/1.4.1: ' + rollbackText);
  });

  await t.test('transfer search, cancel and error filters isolate removable selection', async () => {
    await evaluate([
      "QKUI.setView('transfers');",
      "__fixture.transferRevision = 30;",
      "__fixture.tasks = [",
      " {id:'c01',kind:'download',name:'Canceled.bin',size:1024,status:'canceled'},",
      " {id:'e01',kind:'upload',name:'Failed.txt',size:1024,status:'error'}];",
      "__fixture.changedTasks = __fixture.tasks;",
      "__fixture.transferSummary = null;",
      "window.__fixtureEmit('qk:transfer-revision', 30);"
    ].join(''));
    await until('document.querySelector(".trow[data-id=c01]")', 'new transfer received');
    await click('[data-tfilter=canceled]');
    assert.equal(await evaluate('document.querySelectorAll(".trow").length'), 1);
    await click('#transfer-select-all');
    assert.equal(await evaluate('document.querySelector("#btn-transfer-remove").disabled'), false);
    await click('[data-tfilter=error]');
    assert.equal(await evaluate('document.querySelector("#btn-transfer-remove").disabled'), true);
    assert.equal(await evaluate('document.querySelector(".trow").dataset.id'), 'e01');
    await evaluate('document.querySelector("#transfer-query").value = "XYZ"; document.querySelector("#transfer-query").dispatchEvent(new Event("input"))');
    await click('#tlist .empty button');
    assert.equal(await evaluate('document.querySelector("#transfer-query").value'), '');
    assert.equal(await evaluate('QKUI.state.transferFilter'), 'all');
  });

  await t.test('local diagnostics renders operation counts and filters clean calls', async () => {
    await evaluate("QKUI.setView('settings')");
    await click('#btn-diagnostics');
    await until('document.querySelector(".diag-wrap tbody tr")', 'diagnostics rows');
    await click('.diag-filter input');
    assert.equal(await evaluate('document.querySelectorAll(".diag-wrap tbody tr").length'), 1);
    assert.equal(await evaluate('document.querySelector(".diag-wrap tbody tr").title'), 'fs.list');
    await click('.diagnostic-panel .dlg-foot button');
  });
  await t.test('upload picker and staged drag cannot enqueue under the next account', async () => {
    await evaluate('QKUI.setView("files"); QKUI.navigate("0")');
    await until('QKUI.state.loadedOnce && !QKUI.state.loading','ready for account test');
    await evaluate(`
      window.__auditGen = 40;
      window.auditSwitch = () => {
        __fixture.account = {...__fixture.account,loggedIn:true,expired:false,sessionGeneration:++window.__auditGen};
        __fixtureEmit("qk:auth-changed",__fixture.account);
      };
      auditSwitch();
      window.auditCalls = [];
      const realInvoke = window.__TAURI__.core.invoke;
      window.__TAURI__.core.invoke = async (c,m) => {
        if (m.method==="dialog.pickFiles"||m.method==="dialog.pickDirs"){
          auditSwitch();
          return ["/fixture/current-test-only"];
        }
        if (m.method==="transfer.upload"){window.auditCalls.push(m.params._expectedSessionGeneration);return []}
        return realInvoke(c,m)
      };
    `);
    await click('#btn-upload');
    await until('window.__auditGen===42','change during file selection');
    await click('#btn-upload-dir');
    await until('window.__auditGen===43','change during directory selection');
    await evaluate('__fixtureEmit("tauri://drag-drop",{paths:["/fixture/sample"],targetFid:"0",targetGeneration:42})');
    await evaluate('new Promise(r=>setTimeout(r,80))');
    assert.deepEqual(await evaluate('auditCalls'), [], 'must not upload to a different account');
  });

  await t.test('recycle confirmation is invalidated when the account changes', async () => {
    await evaluate(`
      __fixture.recycleItems=[{recordId:"audit-fixture",fid:"audit",name:"local test",dir:false,ext:"",size:4,pdirFid:"0",deletedAt:1763817600000,remainMs:86400000}];
      QKUI.setView("recycle");
    `);
    await until('document.querySelectorAll(".recycle-row").length===1', 'recycle test row');
    const clears = () => evaluate('__fixtureCalls.filter(c=>c.method==="recycle.remove" && c.params.clearAll===true).length');
    const before = await clears();
    await click('#btn-recycle-clear');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .dlg-confirm")','clear all pending');
    await evaluate('auditSwitch(); document.querySelector(".overlay:not(.overlay-out) .dlg-foot .btn-danger")?.click()');
    await evaluate('new Promise(r=>setTimeout(r,60))');
    assert.equal(await clears(), before, 'old confirmation must not submit a clear for a new account');
  });

  await t.test('all 23 desktop switches change both the displayed and saved value without reloading', async () => {
    await cdp('Page.navigate', { url: rendererUrl + '?deltaTransfers=1' });
    await until('performance.getEntriesByName("qdl-ui-ready").length > 0 && !QKUI.state.loading', 'feature fixture ready');
    await evaluate('QKUI.setView("features"); __fixtureCalls.length = 0; window.switchRun = 1');
    const rows = await evaluate('Array.from(document.querySelectorAll(".module-row[data-feature]"), r => [r.dataset.feature,r.querySelector("input").id])');
    assert.equal(rows.length, 23);
    assert.equal(await evaluate('document.getElementById("set-float-ball") === null && document.getElementById("set-float-unarchive") === null'), true);
    for (const [key, id] of rows) {
      for (const on of [true, false]) {
        if (await evaluate(`document.getElementById("${id}").checked`) === on) {
          await click('#' + id);
          await until(`document.getElementById("${id}").checked !== ${on} && !document.getElementById("module-count").textContent.includes("保存中")`, 'prepare ' + key);
        }
        await click('#' + id);
        const value = key === 'downloadChannel' ? (on ? 'fast' : 'standard') : on;
        await until(`document.getElementById("${id}").checked === ${on} &&
          __fixture.settings["${key}"] === ${JSON.stringify(value)} &&
          QKUI.state.settings["${key}"] === ${JSON.stringify(value)} &&
          !document.getElementById("module-count").textContent.includes("保存中")`, key + ' ' + on);
      }
      assert.equal(await evaluate('window.switchRun'), 1);
    }
    assert.equal(await evaluate('__fixtureCalls.some(c=>["auth.login","auth.qrStart","transfer.download","transfer.upload"].includes(c.method))'), false);
  });

  await t.test('v1.5.1 deep audit regressions: color-scheme sync, checkbox shortcuts, and IME Escape guard', async () => {
    await cdp('Page.navigate', { url: rendererUrl + '?deltaTransfers=1' });
    await until('performance.getEntriesByName("qdl-ui-ready").length > 0 && !QKUI.state.loading', 'audit fixture ready');
    await evaluate('QKUI.setView("settings")');
    await click('#set-theme [data-theme="dark"]');
    assert.equal(await evaluate('document.documentElement.getAttribute("data-theme")'), 'dark');
    assert.equal(await evaluate('document.querySelector("meta[name=color-scheme]")?.getAttribute("content")'), 'dark');
    await click('#set-theme [data-theme="light"]');
    assert.equal(await evaluate('document.querySelector("meta[name=color-scheme]")?.getAttribute("content")'), 'light');

    // Checking a row checkbox must not disable global Escape selection clear.
    await evaluate('QKUI.setView("files")');
    await until('document.querySelectorAll(".row input[type=checkbox]").length > 0', 'rows rendered');
    await evaluate(`(() => {
      const cb = document.querySelector('.row input[type=checkbox]');
      cb.focus();
      cb.click();
    })()`);
    assert.equal(await evaluate('QKUI.state.selected.size'), 1);
    await evaluate(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    assert.equal(await evaluate('QKUI.state.selected.size'), 0);

    // Pressing Escape during IME composition must not close an open dialog.
    await click('#btn-mkdir');
    await until('!!document.querySelector(".overlay:not(.overlay-out) .dlg")', 'mkdir dialog open');
    await evaluate(`(() => {
      const ev = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      Object.defineProperty(ev, 'isComposing', { value: true });
      document.dispatchEvent(ev);
    })()`);
    assert.equal(await evaluate('!!document.querySelector(".overlay:not(.overlay-out) .dlg")'), true);
    await evaluate(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))`);
    await until('!document.querySelector(".overlay:not(.overlay-out) .dlg")', 'mkdir dialog closed by real Escape');
  });

});
