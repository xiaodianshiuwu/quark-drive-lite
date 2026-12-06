'use strict';
/* Browser transport for the same renderer contract used by the desktop app. */
(function () {
  var listeners = new Map();
  var access = null;
  var unlocked = false;
  var cursor = 0;
  var transferRevision = null;

  function secret(title, detail, save) {
    return new Promise(function (resolve) {
      var dialog = document.createElement('dialog');
      dialog.className = 'dlg';
      dialog.style.color = 'var(--text)';
      dialog.innerHTML = '<div class="dlg-head"><h3 class="dlg-title"></h3></div>' +
        '<div class="dlg-body"><p class="dlg-msg"></p><input class="input dlg-input" type="password" autocomplete="off"><p class="dlg-error" role="status"></p></div>' +
        '<div class="dlg-foot"><button class="btn">取消</button><button class="btn btn-primary">确认</button></div>';
      dialog.querySelector('h3').textContent = title;
      dialog.querySelector('p').textContent = detail;
      var input = dialog.querySelector('input');
      input.setAttribute('aria-label', title);
      var confirm = dialog.querySelector('.btn-primary');
      function finish(value) { dialog.close(); dialog.remove(); resolve(value); }
      dialog.querySelector('.btn').onclick = function () { finish(null); };
      dialog.oncancel = function (event) { event.preventDefault(); finish(null); };
      confirm.onclick = async function () {
        if (confirm.disabled || !input.value.trim()) return;
        confirm.disabled = true;
        try { finish(await save(input.value.trim())); }
        catch (error) {
          dialog.querySelector('.dlg-error').textContent = error.message || '操作失败';
          confirm.disabled = false;
        }
      };
      input.onkeydown = function (event) { if (event.key === 'Enter') confirm.click(); };
      document.body.appendChild(dialog);
      dialog.showModal();
      input.focus();
    });
  }

  async function request(route, options, retry) {
    var response = await fetch(route, options);
    var data = await response.json();
    if (response.status === 401 && retry !== false) {
      if (!access) {
        var waitStarted = performance.now();
        access = secret('Web 访问密钥', '从服务端显示的 web-access.key 文件读取，不要分享给他人。', async function (key) {
          await request('/api/access', json({ key: key }), false);
          return true;
        }).finally(function () {
          window.__qdlInteractiveWaitMs = (Number(window.__qdlInteractiveWaitMs) || 0) + Math.max(0, performance.now() - waitStarted);
          access = null;
        });
      }
      if (await access) return request(route, options, false);
    }
    if (data.error) throw data.error;
    unlocked = true;
    return data;
  }

  function json(value) {
    return { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value) };
  }

  async function rpc(method, params) {
    return (await request('/api/rpc', json({ method: method, params: params }))).result;
  }

  function uploadToHost(file, progress, batchId, relPath) {
    return new Promise(function (resolve, reject) {
      var upload = new XMLHttpRequest();
      upload.open('POST', '/api/upload');
      upload.setRequestHeader('X-QDL-Filename', encodeURIComponent(file.name));
      if (batchId) upload.setRequestHeader('X-QDL-Batch', batchId);
      if (relPath) upload.setRequestHeader('X-QDL-Relpath', encodeURIComponent(relPath));
      upload.responseType = 'json';
      upload.upload.onprogress = function (event) { progress(event.loaded); };
      upload.onload = function () {
        var data = upload.response || {};
        if (data.path) resolve(data);
        else reject(data.error || { message: 'Linux 主机未接收文件' });
      };
      upload.onerror = function () { reject({ message: '浏览器到 Linux 主机的上传已中断' }); };
      upload.send(file);
    });
  }

  function newBatchId() {
    if (window.crypto && typeof window.crypto.randomUUID === 'function') {
      return window.crypto.randomUUID();
    }
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
      var r = Math.random() * 16 | 0;
      return (c === 'x' ? r : (r & 0x3 | 0x8)).toString(16);
    });
  }

  async function stage(files, asDirectories) {
    var status = document.createElement('span');
    status.className = 'statusbar-right';
    status.setAttribute('role', 'status');
    var label = document.createElement('span');
    label.textContent = '正在发送到 Linux 主机';
    var progress = document.createElement('progress');
    progress.setAttribute('aria-label', '正在发送到 Linux 主机');
    progress.max = files.reduce(function (sum, file) { return sum + file.size; }, 0) || 1;
    progress.value = 0;
    status.append(label, ' ', progress);
    var bar = document.getElementById('file-statusbar');
    if (bar) bar.appendChild(status);
    var paths = [];
    var seenRoots = new Set();
    var batchId = asDirectories ? newBatchId() : '';
    var sent = 0;
    try {
      for (var file of files) {
        var relPath = asDirectories && file.webkitRelativePath ? file.webkitRelativePath : '';
        var data = await uploadToHost(file, function (loaded) { progress.value = sent + loaded; }, batchId, relPath);
        if (asDirectories && data.rootDir) {
          if (!seenRoots.has(data.rootDir)) {
            seenRoots.add(data.rootDir);
            paths.push(data.rootDir);
          }
        } else {
          paths.push(data.path);
        }
        sent += file.size;
      }
      return paths;
    } finally {
      status.remove();
    }
  }

  function pickFiles() {
    return new Promise(function (resolve, reject) {
      var input = document.createElement('input');
      input.type = 'file';
      input.multiple = true;
      input.hidden = true;
      input.oncancel = function () { input.remove(); resolve([]); };
      input.onchange = function () {
        var files = Array.from(input.files);
        input.remove();
        stage(files, false).then(resolve, reject);
      };
      document.body.appendChild(input);
      input.click();
    });
  }

  function pickUploadDirs() {
    return new Promise(function (resolve, reject) {
      var input = document.createElement('input');
      input.type = 'file';
      input.multiple = true;
      input.webkitdirectory = true;
      input.hidden = true;
      input.oncancel = function () { input.remove(); resolve([]); };
      input.onchange = function () {
        var files = Array.from(input.files);
        input.remove();
        stage(files, true).then(resolve, reject);
      };
      document.body.appendChild(input);
      input.click();
    });
  }

  function emit(event, payload) {
    (listeners.get(event) || []).forEach(function (handler) {
      try { handler({ payload: payload }); } catch (_) {}
    });
  }

  async function invoke(channel, message) {
    if (channel !== 'qk_call') throw { code: 'UNAVAILABLE', message: 'Web 端不支持这个操作' };
    var method = message.method;
    var params = message.params || {};
    if (method === 'clipboard.readText') {
      try {
        if (navigator.clipboard && typeof navigator.clipboard.readText === 'function') {
          var clipText = await navigator.clipboard.readText();
          return { text: String(clipText || '').slice(0, 4096) };
        }
      } catch (_) {}
      return { text: '' };
    }
    if (method === 'auth.login') {
      return await secret('登录夸克', '输入你自己的夸克登录 Cookie 或 Cookie JSON，服务端会校验后保存。', function (cookie) {
        return rpc(method, { cookie: cookie });
      }) || { loginPending: true };
    }
    if (method === 'dialog.pickFiles') return pickFiles();
    if (method === 'dialog.pickDirs') {
      if (params.purpose === 'upload') return pickUploadDirs();
      var picked = window.prompt('服务器上的目录（绝对路径）', params.defaultPath || '');
      return picked ? [picked] : [];
    }
    if (method === 'dialog.saveDir') {
      return window.prompt('服务器上的目录（绝对路径）', params.defaultPath || '');
    }
    if (method === 'dialog.confirm') return window.confirm([params.message, params.detail].filter(Boolean).join('\n'));
    if (method === 'dialog.showInFolder' || method === 'dialog.openPath') {
      window.alert('服务器上的位置\n' + (params.path || ''));
      return { ok: true };
    }
    if (method === 'transfer.openItem') {
      var link = document.createElement('a');
      link.href = '/api/file?task=' + encodeURIComponent(params.id);
      link.download = '';
      link.click();
      return { ok: true };
    }
    if (method === 'hub.openReleasePage' || method === 'hub.openExternalUrl') {
      var url = new URL(method === 'hub.openReleasePage' ? 'https://github.com/xiaodianshiuwu/quark-drive-lite/releases' : params.url);
      if (url.protocol !== 'https:') throw { code: 'FORBIDDEN', message: '仅支持 HTTPS 链接' };
      window.open(url.href, '_blank', 'noopener,noreferrer');
      return { ok: true };
    }
    return rpc(method, params);
  }

  window.addEventListener('drop', async function (event) {
    var files = Array.from(event.dataTransfer && event.dataTransfer.files || []);
    if (!files.length) return;
    event.preventDefault();
    try { emit('tauri://drag-drop', { paths: await stage(files) }); }
    catch (error) { emit('qk:toast', { level: 'error', message: error.message || '浏览器上传已中断' }); }
  });

  async function poll() {
    try {
      if (unlocked && !document.hidden) {
        var result = await request('/api/events?after=' + cursor + '&transfers=revision', undefined, false);
        cursor = result.after;
        result.chat.forEach(function (event) { emit('qk:chat-event', event); });
        if (result.transferRevision !== transferRevision) {
          transferRevision = result.transferRevision;
          emit('qk:transfer-revision', transferRevision);
        }
      }
    } catch (error) {
      if (error.code === 'WEB_ACCESS') {
        unlocked = false;
        cursor = 0;
        transferRevision = null;
        emit('qk:transfer-access-reset');
      }
    } finally {
      window.setTimeout(poll, 1000);
    }
  }

  window.__QDL_WEB_BRIDGE__ = {
    core: { invoke: invoke },
    event: {
      listen: function (event, handler) {
        var group = listeners.get(event);
        if (!group) { group = new Set(); listeners.set(event, group); }
        group.add(handler);
        return Promise.resolve(function () { group.delete(handler); });
      }
    }
  };
  poll();
}());
