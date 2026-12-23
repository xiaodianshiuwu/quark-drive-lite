'use strict';

// An open panel owns its results. Closing it also ends pagination and any scan.
window.QDLFeatureFactories.library = function (ctx, signal) {
  const { API, h, openOverlay, fmtTime, fmtSize, copyText, toast, state, openItem, previewKey,
    navigate, resetLayout, toolNames, currentDirName, confirmDialog } = ctx;
  const request = (action, args) => API.fs.library(Object.assign({ action }, args));
  function button(parent, text, fn) {
    const b = h('button', 'btn btn-sm', text);
    b.type = 'button';
    b.onclick = async () => {
      b.disabled = true;
      try { await fn(b); }
      catch (e) { if (!signal.aborted && b.isConnected) toast('error', e.message || '操作失败'); }
      finally { b.disabled = false; }
    };
    parent.appendChild(b);
    return b;
  }
  function when(ts) { return fmtTime(ts > 0 && ts < 1e11 ? ts * 1000 : ts); }
  function open(keys, pin) {
    if (signal.aborted) return;
    openOverlay(ui => {
      const head = h('div', 'dlg-head');
      const nav = h('div', 'lib-tabs');
      const controls = h('div', 'lib-actions');
      const status = h('div', 'lib-status');
      status.setAttribute('role', 'status');
      const list = h('div', 'lib-list');
      const foot = h('div', 'lib-actions');
      head.append(h('h3', 'dlg-title', '文件工具'));
      button(head, '关闭', () => ui.close());
      ui.panel.classList.add('lib-panel');
      ui.panel.setAttribute('aria-label', '文件工具');
      ui.panel.append(head, nav, controls, status, list, foot);
      let epoch = 0;
      ui.setResolve(() => { epoch++; });
      function select(key, target) {
        for (const el of nav.children) el.setAttribute('aria-pressed', String(el.dataset.key === key));
        controls.replaceChildren();
        const id = ++epoch;
        const active = () => epoch === id && !signal.aborted;
        const options = (name, fn) => button(controls, name, fn);
        let serial = 0;
        function begin(note) {
          const n = ++serial;
          list.replaceChildren();
          foot.replaceChildren();
          status.textContent = note;
          return () => active() && serial === n;
        }
        function row(title, detail) {
          const line = h('div', 'lib-row');
          const info = h('div', 'lib-info');
          const name = h('strong', null, title || '未命名');
          name.title = name.textContent;
          info.append(name, h('small', null, detail));
          line.append(info);
          list.append(line);
          return line;
        }
        function file(it, detail, pins) {
          const line = row(it.name, detail || [it.dir ? '文件夹' : fmtSize(it.size), when(it.eventAt || it.updatedAt)].join('　'));
          if (pins) button(line, '取消固定', async () => {
            await request('unpin', { scope: pins.scope, fid: String(it.fid) });
            if (active()) select(key);
          });
          if (it.dir || previewKey(it)) button(line, it.dir ? '打开' : '预览', async () => {
            const found = it.dir && pins ? await API.fs.info(it.fid) : it;
            if (!active()) return;
            ui.close();
            openItem(found);
          });
          if (!it.dir && it.pdirFid) button(line, '所在目录', () => {
            ui.close();
            navigate(String(it.pdirFid), it.pdirFid === '0' ? '全部文件' : '所在目录');
          });
        }
        async function pages(action, params, pinned) {
          const valid = begin('正在读取…');
          const seen = new Set();
          let page = 1, cursor;
          async function load() {
            foot.replaceChildren();
            status.textContent = '正在读取…';
            try {
              const result = await request(action, Object.assign({ page, cursor }, params));
              if (!valid()) return;
              for (const it of result.list) {
                if (it.fid && seen.has(it.fid)) continue;
                if (it.fid) seen.add(it.fid);
                if (action === 'shares') {
                  const expires = it.expires > 0 && it.expires < 1e11 ? it.expires * 1000 : it.expires;
                  const detail = expires > 0 ? (expires < Date.now() ? '已过期' : when(expires) + ' 到期') : '未标注到期时间';
                  const line = row(it.name, detail + '　·　' + it.visits + ' 人访问' + (it.status !== 1 ? '　·　状态 ' + it.status : ''));
                  if (it.url && !(expires > 0 && expires < Date.now())) button(line, '复制链接', () => copyText(it.url, '分享链接'));
                } else file(it, '', pinned && result);
              }
              const hasNext = result.hasMore && (action !== 'recent' || result.cursor && JSON.stringify(result.cursor) !== JSON.stringify(cursor));
              status.textContent = list.children.length ? '已显示 ' + list.children.length + ' 项' : action === 'pins' ? '右键点击文件夹即可固定在这里。' : '没有符合条件的记录';
              if (action === 'content') status.textContent += '　·　仅含云端已索引的内容';
              page++;
              cursor = result.cursor;
              if (hasNext) button(foot, '加载更多', load);
            } catch (e) {
              if (!valid()) return;
              status.textContent = e.message || '读取失败';
              button(foot, '重试', load);
            }
          }
          await load();
        }
        if (key === 'favoriteFolders') {
          options('本机固定', () => pages('pins', {}, true));
          options('云端常用', () => pages('common'));
          if (target) {
            const valid = begin('正在固定…');
            request('pins').then(p => valid() && request('pin', { fid: String(target.fid), name: target.name, scope: p.scope }))
              .then(() => { if (valid()) pages('pins', {}, true); })
              .catch(e => { if (valid()) status.textContent = e.message; });
          } else pages('pins', {}, true);
        } else if (key === 'myShares') pages('shares');
        else if (key === 'recentFiles') {
          options('全部记录', () => pages('recent'));
          options('最近播放', () => pages('recent', { video: true }));
          pages('recent');
        } else if (key === 'recentSaved') {
          options('最近新增', () => pages('created'));
          options('分享转存', () => pages('saved'));
          pages('created');
        } else if (key === 'contentSearch') {
          begin('搜索夸克已索引的文件正文。仅在提交时查询。');
          const input = h('input', 'input');
          input.type = 'search';
          input.placeholder = '输入正文关键词';
          input.setAttribute('aria-label', input.placeholder);
          input.maxLength = 128;
          controls.append(input);
          const search = options('搜索', () => input.value.trim() && pages('content', { keyword: input.value.trim() }));
          input.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) search.click(); };
          input.focus();
        } else if (key === 'folderLayout') {
          begin('在文件夹中切换排序或视图就会自动保存。');
          if (state.mode === 'browse') button(row(currentDirName(), '仅此文件夹'), '恢复全局设置', async () => {
            await resetLayout();
            if (active()) ui.close();
          });
        } else if (key === 'resumePlayback') {
          begin('播放进度仅保存在当前账号的本机加密配置中。');
          options('清除本机播放进度', async () => {
            if (!await confirmDialog({ title: '清除播放进度', message: '清除当前账号保存在这台设备上的全部播放位置？', danger: true }) || !active()) return;
            const binding = await request('progress', { fid: '0' });
            if (!active()) return;
            await request('clearProgress', { scope: binding.scope });
            if (active()) status.textContent = '已清除本机进度。';
          });
        } else if (key === 'duplicateFinder') {
          begin(state.mode === 'browse' ? '只检查当前目录，不进入子目录，不删除文件。' : '请先进入要检查的文件夹。');
          if (state.mode !== 'browse') return;
          const fid = String(state.fid);
          options('检查当前目录', async () => {
            const valid = begin('正在读取文件信息…');
            const stop = button(foot, '停止', () => begin('已停止检查。'));
            const sizes = new Map(), seen = new Set();
            const pages = new Set();
            let page = 0, more = true;
            try {
              while (more && page < 100) {
                const result = await request('scan', { fid, page: ++page });
                if (!valid()) return;
                more = result.hasMore;
                const ids = JSON.stringify(result.list.map(it => it.fid));
                if (more && (!result.list.length || pages.has(ids))) throw new Error('返回的目录没有更新，请稍后重试。');
                pages.add(ids);
                for (const it of result.list) {
                  if (it.dir || !it.size || seen.has(it.fid)) continue;
                  seen.add(it.fid);
                  if (!sizes.has(it.size)) sizes.set(it.size, []);
                  sizes.get(it.size).push(it);
                }
                status.textContent = '已检查 ' + seen.size + ' 个非空文件';
              }
              stop.remove();
              let count = 0;
              for (const [size, group] of sizes) {
                if (group.length < 2) continue;
                count++;
                if (count > 100) continue;
                const heading = row(fmtSize(size) + '　·　' + group.length + ' 个同大小文件', '大小相同仅供排查');
                const details = h('div');
                list.append(details);
                function display() {
                  const hashes = new Map();
                  for (const it of group) {
                    const hash = it.sha256 || it.sha1 || it.md5;
                    if (hash) hashes.set(hash, (hashes.get(hash) || 0) + 1);
                  }
                  details.replaceChildren();
                  for (const it of group.slice(0, 100)) {
                    const hash = it.sha256 || it.sha1 || it.md5;
                    file(it, !hash ? '未核对' : hashes.get(hash) > 1 ? '摘要相同 · ' + hash.slice(0, 12) : '摘要已读取 · ' + hash.slice(0, 12));
                    details.append(list.lastElementChild);
                  }
                  if (group.length > 100) details.append(h('small', 'muted', '仅展示本组前 100 项'));
                }
                display();
                if (size <= 4194304 && group.length <= 20) button(heading, '核对内容', async b => {
                  if (!await confirmDialog({ title: '读取并核对本组文件', message: '将读取约 ' + fmtSize(size * group.length) + ' 并在内存中计算 SHA-256，不会修改云端文件。' }) || !valid()) return;
                  for (const item of group) {
                    const res = await request('digest', { fid: String(item.fid) });
                    if (!valid()) return;
                    if (res.size !== size) throw new Error('文件大小变化，请重新检查');
                    item.sha256 = res.sha256;
                  }
                  display();
                  b.remove();
                });
              }
              status.textContent = (more ? '已达 100 页上限，' : '') + '检查了 ' + seen.size + ' 个非空文件，有 ' + count + ' 组大小相同' + (count > 100 ? '，仅列出前 100 组' : '');
            } catch (e) {
              if (valid()) { stop.remove(); status.textContent = e.message || '无法完成检查'; }
            }
          });
        }
      }
      for (const key of keys) button(nav, toolNames[key], () => select(key)).dataset.key = key;
      select(keys[0], pin);
    }, signal);
  }
  return { open };
};
