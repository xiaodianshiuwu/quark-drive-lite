'use strict';
(function () {
  var tauri = window.__TAURI__;
  if (!tauri || !tauri.core) return;
  var invoke = function (method, params) {
    return tauri.core.invoke('qk_call', { method: method, params: params || {} });
  };
  var dot = document.getElementById('dot');
  var nameEl = document.getElementById('name');
  var stageEl = document.getElementById('stage');
  var pctEl = document.getElementById('pct');
  var barEl = document.getElementById('bar');
  var fillEl = document.getElementById('fill');
  var hintEl = document.getElementById('hint');
  var openBtn = document.getElementById('btn-open-dir');
  var targetFid = '';

  function render(info) {
    if (!info || typeof info !== 'object') info = {};
    var state = info.state || 'idle';
    var terminalBg = state === 'timeout' || state === 'background';
    dot.className = 'dot' + (state === 'done' ? ' done' : (state === 'error' ? ' error' : (terminalBg ? ' done' : '')));
    barEl.className = 'bar' + (state === 'done' ? ' done' : (state === 'error' ? ' error' : ''));
    nameEl.textContent = info.name || '云解压任务';
    stageEl.textContent = info.stage || (state === 'idle' ? '等待解压任务' : (terminalBg ? '云端后台执行中' : '正在云端解压…'));
    var pct = Math.max(0, Math.min(100, Number(info.pct) || 0));
    pctEl.textContent = state === 'idle' ? '—' : (pct + '%');
    fillEl.style.width = (state === 'idle' ? 0 : pct) + '%';
    hintEl.textContent = info.hint || (state === 'idle' ? '' : (terminalBg ? '云端仍在后台解压，请前往目标目录确认' : '云端执行中，不占用本地带宽'));
    targetFid = info.targetFid ? String(info.targetFid) : '';
    openBtn.hidden = !((state === 'done' || terminalBg) && targetFid);
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light');
  }

  document.getElementById('btn-main').addEventListener('click', function () {
    invoke('app.openView', { view: 'files' }).catch(function () {});
  });
  document.getElementById('btn-close').addEventListener('click', function () {
    invoke('float.close', { target: 'unarchive' }).catch(function () {});
  });
  openBtn.addEventListener('click', function () {
    if (targetFid) {
      invoke('app.openView', { view: 'files', fid: targetFid }).catch(function () {});
    }
  });

  invoke('settings.get').then(function (s) {
    if (s && s.theme) applyTheme(s.theme);
  }).catch(function () {});
  if (tauri.event && typeof tauri.event.listen === 'function') {
    var receivedUpdate = false;
    tauri.event.listen('qk:unarchive-progress', function (ev) {
      receivedUpdate = true;
      render(ev.payload);
    }).then(function () {
      return invoke('float.unarchiveState');
    }).then(function (st) {
      if (!receivedUpdate) render(st);
    }).catch(function () {});
    tauri.event.listen('qk:theme-changed', function (ev) { applyTheme(ev.payload); });
  }
})();
