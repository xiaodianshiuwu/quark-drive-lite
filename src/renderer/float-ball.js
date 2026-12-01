'use strict';
(function () {
  var tauri = window.__TAURI__;
  if (!tauri || !tauri.core) return;
  var invoke = function (method, params) {
    return tauri.core.invoke('qk_call', { method: method, params: params || {} });
  };
  var orb = document.getElementById('orb');
  var ring = document.getElementById('ring-prog');
  var orbLabel = document.getElementById('orb-label');
  var speedEl = document.getElementById('speed');
  var metaEl = document.getElementById('meta');
  var CIRC = 113.1;

  function fmtSpeed(bps) {
    var n = Number(bps) || 0;
    if (n <= 0) return '0 B/s';
    var units = ['B/s', 'KB/s', 'MB/s', 'GB/s'];
    var i = 0;
    while (n >= 1024 && i < units.length - 1) { n /= 1024; i++; }
    return (n >= 100 ? n.toFixed(0) : (n >= 10 ? n.toFixed(1) : n.toFixed(2))) + ' ' + units[i];
  }

  function render(activity) {
    if (!activity) return;
    var running = Number(activity.running) || 0;
    var pending = Number(activity.pending) || 0;
    var totalBytes = Number(activity.total) || 0;
    var doneBytes = Number(activity.transferred) || 0;
    if (!running && !pending) {
      orb.classList.remove('done');
      ring.style.strokeDashoffset = String(CIRC);
      orbLabel.textContent = '就绪';
      speedEl.textContent = '暂无进行中传输';
      var doneCount = Number(activity.done) || 0;
      metaEl.textContent = doneCount > 0 ? ('已完成 ' + doneCount + ' 项 · 拖拽可移动') : '拖拽可移动 · 点击 ↗ 展开';
      return;
    }
    var pct = totalBytes > 0 ? Math.min(100, Math.round((doneBytes / totalBytes) * 100)) : 0;
    ring.style.strokeDashoffset = String((CIRC * (1 - pct / 100)).toFixed(1));
    orb.classList.toggle('done', pct >= 100);
    orbLabel.textContent = pct + '%';
    var parts = [];
    if (activity.downloadSpeed > 0) parts.push('↓ ' + fmtSpeed(activity.downloadSpeed));
    if (activity.uploadSpeed > 0) parts.push('↑ ' + fmtSpeed(activity.uploadSpeed));
    speedEl.textContent = parts.length ? parts.join('  ') : '等待调度…';
    metaEl.textContent = running + ' 进行中' + (pending ? (' · ' + pending + ' 排队') : '') + ' · ' + pct + '%';
  }

  function applyTheme(theme) {
    document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light');
  }

  document.getElementById('btn-main').addEventListener('click', function () {
    invoke('app.openView', { view: 'transfers' }).catch(function () {});
  });
  document.getElementById('btn-close').addEventListener('click', function () {
    invoke('float.close', { target: 'ball' }).catch(function () {});
  });

  invoke('settings.get').then(function (s) {
    if (s && s.theme) applyTheme(s.theme);
  }).catch(function () {});
  var updateReceived = false;
  invoke('transfer.activity').then(function (activity) {
    if (!updateReceived) render(activity);
  }).catch(function () {});

  if (tauri.event && typeof tauri.event.listen === 'function') {
    tauri.event.listen('qk:transfer-activity', function (ev) { updateReceived = true; render(ev.payload); });
    tauri.event.listen('qk:theme-changed', function (ev) { applyTheme(ev.payload); });
  }
})();
