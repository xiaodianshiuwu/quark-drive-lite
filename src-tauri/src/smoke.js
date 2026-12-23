(async () => {
  const checks = [], check = (name, ok) => checks.push({name, ok: !!ok});
  let linuxRuntime;
  try {
    const waitFor = async (fn, ms = 5000) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        const val = await fn();
        if (val) return val;
        await new Promise(r => setTimeout(r, 50));
      }
      return await fn();
    };
    const readyBy = Date.now() + 25000;
    while (!window.qk || !document.getElementById('tut-btn-skip')) {
      if (Date.now() >= readyBy) throw new Error('初次启动界面未就绪');
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    check('bundled interface', document.querySelector('.brand-text')?.textContent.includes('夸克网盘'));
    check('native bridge', !!window.qk && !!window.__TAURI__);
    check('cold startup timing available', (await waitFor(() => performance.getEntriesByName('qdl-ui-ready', 'mark').length === 1, 5000)) === true);
    check('quit action available', !!document.getElementById('btn-quit') && typeof window.qk.app.quit === 'function');
    const layout = () => {
      const box = selector => document.querySelector(selector)?.getBoundingClientRect();
      return { width: innerWidth, height: innerHeight, compact: matchMedia('(max-width: 740px)').matches,
        sidebar: box('.sidebar')?.width, nav: box('#nav-features')?.width,
        top: box('.topbar')?.height, main: box('.main')?.width };
    };
    const visible = await waitFor(() => {
      const b = layout();
      return b.width >= 320 && b.height > 0 && b.top > 0 && b.main > 0 && b.nav > 0 &&
        (b.compact ? b.sidebar >= 60 && b.sidebar < 100 : b.sidebar > 100);
    });
    check(visible ? 'visible interface' : 'visible interface ' + JSON.stringify(layout()), visible);
    const settings = await window.qk.settings.get();
    check('Rust settings command', typeof settings.downloadDir === 'string');
    check('AI Beta defaults off', settings.aiBetaEnabled === false);
    check('fresh profile is minimal and optional assets are unloaded', settings.featurePreset === 'minimal' &&
      settings.shareLinksEnabled === false && settings.cloudArchiveEnabled === false &&
      !window.QDLFeatureFactories.ai);
    check('first-run presets can be skipped', document.getElementById('feature-welcome')?.hidden === false);
    document.querySelector('[data-feature-welcome="skip"]').click();
    check('skipping preserves minimal mode', await waitFor(() => document.getElementById('feature-welcome')?.hidden === true));
    check('askDownloadDir defaults off', settings.askDownloadDir === false);
    check('AI entries hidden when Beta off', document.getElementById('nav-chat')?.hidden === true && document.getElementById('agent-card')?.hidden === true);
    check('backup view removed', !document.querySelector('[data-view="backup"]') && !document.getElementById('view-backup'));
    const tutSkip = document.getElementById('tut-btn-skip');
    check('first-launch onboarding tutorial shown with skip action', !!tutSkip);
    if (tutSkip) { tutSkip.click(); }
    const hubCfgInitial = await window.qk.hub.config();
    const hubAvailable = !!(hubCfgInitial && hubCfgInitial.available !== false);
    const requiredTelemetry = hubCfgInitial?.telemetryRequired === true;
    if (hubAvailable && !requiredTelemetry) {
      const optDecline = await waitFor(() => document.getElementById('optin-btn-decline'), 5000);
      check('first-launch server opt-in modal shown after tutorial', !!optDecline);
      if (optDecline) {
        optDecline.click();
        await waitFor(async () => {
          const cfg = await window.qk.hub.config();
          return cfg && cfg.prompted === true;
        }, 4000);
      }
    } else if (!hubAvailable) {
      const fbHidden = await waitFor(() => document.getElementById('nav-feedback')?.hidden === true, 3000);
      check('Public AGPL offline build hides server opt-in modal and feedback nav', !document.getElementById('optin-btn-decline') && fbHidden === true);
    }
    const tutorialPersisted = await waitFor(async () => (await window.qk.settings.get())?.tutorialSeen === true, 5000);
    check('tutorialSeen persisted after skip', tutorialPersisted === true);
    const hubCfg = await window.qk.hub.config();
    if (hubAvailable) {
      if (window.qk.platform === 'linux') {
        check('Linux update asset', hubCfg.recommendedAssetKey === 'linux-x64-deb' || hubCfg.recommendedAssetKey === 'linux-arm64-deb');
      }
      if (requiredTelemetry) {
        check('Beta disables the opt-out control', (await waitFor(() => document.querySelector('#set-hub-optin [data-hub-optin=off]')?.disabled)) === true);
        let hubBlocked; try { await window.qk.hub.setOptIn({optIn:false}); } catch (e) { hubBlocked = e.code; }
        check('Beta backend rejects opt-out', hubBlocked === 'BETA_TELEMETRY_REQUIRED');
      } else {
        check('hub opt-in defaults off and prompted after decline', hubCfg && hubCfg.optIn === false && hubCfg.prompted === true);
        let hubBlocked; try { await window.qk.hub.checkUpdate(); } catch (e) { hubBlocked = e.code; }
        check('hub hard-blocks network when opted out', hubBlocked === 'OPT_IN_REQUIRED');
      }
      if (requiredTelemetry) {
        document.querySelector('[data-view="feedback"]').click();
        check('feedback view', !document.getElementById('view-feedback').hidden);
        document.querySelector('[data-view="files"]').click();
      } else {
        check('author interface is unloaded while opted out', document.getElementById('nav-feedback')?.hidden === true && !window.QDLFeatureFactories.author);
      }
    } else {
      check('Public hub stub reports unavailable and opt-in off', hubCfg && hubCfg.available === false && hubCfg.optIn === false);
      let hubBlocked; try { await window.qk.hub.checkUpdate(); } catch (e) { hubBlocked = e.code; }
      check('Public hub stub hard-blocks remote update calls', hubBlocked === 'UNAVAILABLE' || hubBlocked === 'OPT_IN_REQUIRED');
    }
    const appInfo = await window.qk.app.info();
    check('Rust app info command', typeof appInfo?.version === 'string' && appInfo.version.length > 0);
    if (window.qk.platform === 'linux') {
      linuxRuntime = appInfo.linuxRuntime;
      check('Linux runtime reports an active display backend', ['X11', 'Wayland'].includes(linuxRuntime?.display));
    }
    const profile = await window.qk.app.profileInfo();
    check('isolated profile shows actual and default paths', !!profile.active && !!profile.default && !profile.pending);
    check('cloud telemetry matches build policy', settings.telemetryOptIn === false && hubCfg.telemetryOptIn === requiredTelemetry);
    let consentError;
    try { await window.qk.settings.set({telemetryOptIn:true}); } catch (error) { consentError = error.code; }
    check('generic settings cannot bypass the author server consent', !!consentError && (await window.qk.settings.get()).telemetryOptIn === false);
    const changed = await window.qk.settings.set({theme: 'dark', downloadParallel: 48, askDownloadDir: true});
    check('Rust settings persist relaxed limits', changed.theme === 'dark' && changed.downloadParallel === 48 && changed.askDownloadDir === true && (await window.qk.settings.get()).downloadParallel === 48);
    await window.qk.settings.set({theme: settings.theme, downloadParallel: settings.downloadParallel, askDownloadDir: settings.askDownloadDir});
    const auth = await window.qk.auth.status();
    check('Rust auth status', typeof auth.loggedIn === 'boolean');
    const tasks = await window.qk.transfer.list();
    check('Rust persisted tasks', Array.isArray(tasks));
    let code; try { await window.qk.fs.list({pdirFid:'0'}); } catch (e) { code = e.code; }
    check('NEED_LOGIN error bridge', auth.loggedIn || code === 'NEED_LOGIN');
    document.querySelector('[data-view="settings"]').click();
    check('dedicated feature panel', document.querySelectorAll('#view-features input[role=switch]').length === 23 && !document.querySelector('#view-settings #feature-management'));
    check('settings view', !document.querySelector('#view-settings').hidden);
    document.querySelector('[data-view="transfers"]').click();
    check('transfers view', !document.querySelector('#view-transfers').hidden);
    let aiDisabled;
    try { await window.qk.agent.status(); } catch (error) { aiDisabled = error.code; }
    check('disabled agent commands do not initialize the module', aiDisabled === 'FEATURE_DISABLED');
    const standard = await window.qk.settings.applyPreset('standard');
    check('standard preset enables share and archive only', standard.shareLinksEnabled && standard.cloudArchiveEnabled && !standard.aiBetaEnabled);
    await window.qk.settings.applyPreset('minimal');
    document.querySelector('[data-view="features"]').click();
    document.querySelector('#set-ai-beta').click();
    check('AI Beta opt-in reveals chat and agent', await waitFor(() => document.getElementById('nav-chat')?.hidden === false && document.getElementById('agent-card')?.hidden === false));
    const agent = await window.qk.agent.status();
    check('Rust agent status', typeof agent.enabled === 'boolean');
    const mcp = await window.qk.agent.mcpConfig();
    check('packaged MCP adapter path', mcp.mcpServers['quark-mini'].args[0].includes('adapters'));
    document.querySelector('[data-view="chat"]').click();
    check('chat view loads on demand', await waitFor(() => !document.getElementById('view-chat').hidden &&
      !!document.getElementById('chat-input') && typeof window.QDLFeatureFactories.ai === 'function'));
    const chat=await window.qk.chat.status();check('Rust chat status',chat.configured===false);
    document.querySelector('[data-view="features"]').click();
    document.querySelector('#set-ai-beta').click();
    check('AI Beta opt-out removes the live views', await waitFor(() => document.getElementById('nav-chat')?.hidden === true &&
      document.getElementById('agent-card')?.hidden === true && !document.getElementById('chat-input')));
    document.querySelector('[data-view="files"]').click();
    check('no mock data', !location.search.includes('mock=1'));
    if (window.__qkSmokeDesktop) {
      const source = window.__qkSmokeRoot;
      const file = source + '/upload fixture.txt';
      const options = {defaultPath: source};
      const files = await window.qk.dialog.pickFiles(options);
      check('desktop file selection round trip', files.length === 1 && files[0] === file);
      const folders = await window.qk.dialog.pickDirs(options);
      check('desktop folder selection round trip', folders.length === 1 && folders[0] === source + '/chosen');
      check('desktop download directory cancel', (await window.qk.dialog.saveDir(source)) === null);
      const confirmed = await window.qk.dialog.confirm({title:'Linux QA 确认', message:'确认测试操作'});
      check('desktop confirmation accepted', confirmed === true);

      const dropped = new Promise(resolve => {
        const unsubscribe = window.qk.dialog.onFilesDropped(paths => {
          unsubscribe();
          resolve(paths);
        });
      });
      await window.qk.dialog.showInFolder(file);
      check('desktop drag returns exact local paths', (await dropped).includes(file));

      let loginCode;
      try { await window.qk.auth.login(); } catch (error) { loginCode = error.code; }
      check('desktop login window cancellation', loginCode === 'ABORTED');
    }
  } catch(e) { checks.push({name:'exception',ok:false,code:e.code || 'JS',message:String(e.message).slice(0,180)}); }
  await window.__TAURI__.core.invoke('smoke_report', {report:{checks, passed: checks.every(c => c.ok), runtime:'Tauri 2 / system WebView / Rust', linuxRuntime, uiReadyMs:Math.round(performance.getEntriesByName('qdl-ui-ready', 'mark')[0]?.startTime || 0), userAgent:navigator.userAgent}});
})();
