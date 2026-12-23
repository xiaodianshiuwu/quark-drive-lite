'use strict';

window.QDLFeatureFactories.share = function (context, signal) {
  var { API, sanitizeDownloadSize, shareTaskOrigin, trimMapLimit, maybeOfferCouponBanner, DEFAULT_SORT, ROOT_FID, awaitTask, el, ensureLoggedInForWrite, extractQuarkShareLinks,
    fmtSize, fmtTime, friendlyErrorMessage, h, hasActiveOverlay, icon, iconFor, invalidateDirCache,
    refreshQuota, refreshTransfers, reloadCurrent, saveSettings, state, toast } = context;
  var openOverlay = function (build) { return context.openOverlay(build, signal); };
  var pickDirDialog = function (options) { return context.pickDirDialog(Object.assign({}, options, { signal: signal })); };

  var clipboardShareSeen = new Set();
  var clipboardCheckLastAt = 0;
  var shareModalOpen = false;
  var activeShareClipToast = null;
  var clipboardToastTimer = null;
  var clipboardEpoch = 0;

  function resetClipboard() {
    clipboardEpoch += 1;
    clipboardCheckLastAt = 0;
    clipboardShareSeen.clear();
    dismissClipboardSharePrompt();
  }

  function dismissClipboardSharePrompt() {
    if (clipboardToastTimer !== null) {
      clearTimeout(clipboardToastTimer);
      clipboardToastTimer = null;
    }
    if (activeShareClipToast) activeShareClipToast.remove();
    activeShareClipToast = null;
  }

  function showClipboardSharePrompt(link) {
    if (!link || !el.toasts) return;
    dismissClipboardSharePrompt();
    if (el.toasts.childElementCount >= 3) el.toasts.removeChild(el.toasts.firstChild);
    var node = h('div', 'toast toast-info share-clip-toast');
    node.setAttribute('role', 'status');
    node.appendChild(icon('link', 'toast-ic'));
    var body = h('div', 'toast-body');
    body.appendChild(h('div', 'toast-title', '检测到夸克网盘分享链接'));
    var desc = link.url + (link.passcode ? ' · 已自动识别提取码' : '');
    body.appendChild(h('div', 'toast-msg', desc));
    var actions = h('div', 'share-clip-actions');
    var btnImport = h('button', 'btn btn-xs btn-primary', '立即导入');
    btnImport.type = 'button';
    btnImport.addEventListener('click', function () {
      dismissClipboardSharePrompt();
      openShareImportModal({ text: link.url, passcode: link.passcode, autoResolve: true });
    });
    var btnIgnore = h('button', 'btn btn-xs btn-ghost', '忽略');
    btnIgnore.type = 'button';
    btnIgnore.addEventListener('click', dismissClipboardSharePrompt);
    actions.appendChild(btnImport);
    actions.appendChild(btnIgnore);
    body.appendChild(actions);
    node.appendChild(body);
    var close = h('button', 'toast-close');
    close.type = 'button';
    close.setAttribute('aria-label', '关闭提示');
    close.appendChild(icon('close'));
    close.addEventListener('click', dismissClipboardSharePrompt);
    node.appendChild(close);
    el.toasts.appendChild(node);
    activeShareClipToast = node;
    clipboardToastTimer = setTimeout(function () {
      if (activeShareClipToast === node) dismissClipboardSharePrompt();
    }, 12000);
  }

  async function checkClipboardForShareLink(force) {
    if (signal.aborted || !API.injected || !API.clipboard || typeof API.clipboard.readText !== 'function') return;
    if (!state.account || !state.account.loggedIn || state.account.expired) return;
    if (state.settings.clipboardShareDetect === false) return;
    if (shareModalOpen || hasActiveOverlay()) return;
    if (typeof document !== 'undefined' && document.hidden && !force) return;
    var nowMs = Date.now();
    if (!force && nowMs - clipboardCheckLastAt < 1500) return;
    clipboardCheckLastAt = nowMs;
    var epoch = clipboardEpoch;
    try {
      var res = await API.clipboard.readText({ background: true });
      if (signal.aborted || epoch !== clipboardEpoch || shareModalOpen) return;
      var raw = res && typeof res.text === 'string' ? res.text : '';
      if (!raw || raw.indexOf('pan.quark.cn/s/') < 0) return;
      var links = extractQuarkShareLinks(raw);
      if (!links.length) return;
      var fresh = null;
      for (var i = 0; i < links.length; i++) {
        var sig = links[i].pwdId + '|' + (links[i].passcode || '');
        if (!clipboardShareSeen.has(sig)) {
          fresh = links[i];
          break;
        }
      }
      if (!fresh) return;
      clipboardShareSeen.add(fresh.pwdId + '|' + (fresh.passcode || ''));
      state.shareMetrics.clipboardAutoDetect += 1;
      showClipboardSharePrompt(fresh);
    } catch (_) { /* 剪贴板权限或内容不可读时静默忽略 */ }
  }

  async function collectShareDownloadEntries(pwdId, stoken, selectedItems, signal) {
    var entries = [];
    var visitedDirs = 0;
    var walkDir = async function (dirFid, relSegments, depth) {
      if (signal && signal.aborted) return;
      if (depth > 32) {
        throw new Error('分享目录层级超过 32 层，请进入子目录后分批下载');
      }
      visitedDirs += 1;
      var page = 1;
      while (true) {
        if (signal && signal.aborted) return;
        var res = await API.share.detail({
          pwdId: pwdId,
          stoken: stoken,
          pdirFid: dirFid,
          page: page,
          size: 100,
          fetchShare: false
        });
        var list = Array.isArray(res && res.items) ? res.items : [];
        for (var i = 0; i < list.length; i++) {
          var item = list[i];
          if (!item || !item.fid) continue;
          if (item.dir) {
            await walkDir(item.fid, relSegments.concat([item.name || '文件夹']), depth + 1);
          } else {
            entries.push({
              fid: item.fid,
              name: item.name || '未命名',
              size: sanitizeDownloadSize(item),
              shareFidToken: item.shareFidToken || '',
              relDir: relSegments.slice()
            });
          }
        }
        if (!res || !res.hasMore || !list.length) break;
        page += 1;
      }
    };

    for (var i = 0; i < selectedItems.length; i++) {
      if (signal && signal.aborted) break;
      var it = selectedItems[i];
      if (!it || !it.fid) continue;
      if (it.dir) {
        await walkDir(it.fid, [it.name || '文件夹'], 1);
      } else {
        entries.push({
          fid: it.fid,
          name: it.name || '未命名',
          size: sanitizeDownloadSize(it),
          shareFidToken: it.shareFidToken || '',
          relDir: []
        });
      }
    }
    return { entries: entries, visitedDirs: visitedDirs };
  }

  async function openShareImportModal(initial) {
    if (signal.aborted || shareModalOpen || !ensureLoggedInForWrite('导入分享链接')) return;
    if (!API.share || typeof API.share.token !== 'function') {
      toast('warn', '当前桥接层暂不支持分享导入接口');
      return;
    }
    var shareAccount = state.account;
    shareModalOpen = true;
    var init = initial && typeof initial === 'object' ? initial : {};
    var initialText = typeof init.text === 'string' ? init.text.trim() : '';
    var initialPasscode = typeof init.passcode === 'string' ? init.passcode.trim() : '';
    var autoResolve = !!init.autoResolve;
    if (!initialText && API.clipboard && typeof API.clipboard.readText === 'function') {
      try {
        var clipRes = await API.clipboard.readText();
        if (signal.aborted) return;
        var clipRaw = clipRes && typeof clipRes.text === 'string' ? clipRes.text : '';
        var parsedClip = extractQuarkShareLinks(clipRaw);
        if (parsedClip.length) {
          initialText = parsedClip[0].url;
          if (!initialPasscode && parsedClip[0].passcode) initialPasscode = parsedClip[0].passcode;
          autoResolve = true;
          clipboardShareSeen.add(parsedClip[0].pwdId + '|' + (parsedClip[0].passcode || ''));
        }
      } catch (_) {}
    }

    if (signal.aborted) return;
    dismissClipboardSharePrompt();
    var modalSeq = 0;
    var activeDownloadAbort = null;
    var session = {
      parsedLinks: [],
      activePwdId: '',
      passcode: initialPasscode,
      stoken: '',
      info: null,
      crumbs: [{ fid: '0', name: '全部文件' }],
      pdirFid: '0',
      page: 1,
      hasMore: false,
      total: 0,
      items: [],
      selected: new Map(),
      loading: false,
      busyText: ''
    };

    var modalClosed = false;
    openOverlay(function (ui) {
      ui.setResolve(function () {
        modalClosed = true;
        modalSeq += 1;
        if (activeDownloadAbort) activeDownloadAbort.abort();
        modalSeq += 1;
        shareModalOpen = false;
      });
      ui.panel.classList.add('dlg-share');

      var head = h('div', 'dlg-head');
      head.appendChild(icon('link', 'dlg-ic'));
      head.appendChild(h('h3', 'dlg-title', '导入夸克网盘外链'));
      ui.panel.appendChild(head);

      var body = h('div', 'dlg-body share-body');
      var inputRow = h('div', 'share-input-row');
      var linkInput = document.createElement('input');
      linkInput.type = 'text';
      linkInput.className = 'input share-link-input';
      linkInput.placeholder = '粘贴夸克分享链接（https://pan.quark.cn/s/... 或含提取码口令）';
      linkInput.value = initialText;
      linkInput.setAttribute('aria-label', '夸克分享链接');
      linkInput.setAttribute('data-autofocus', '1');
      var pwdInput = document.createElement('input');
      pwdInput.type = 'text';
      pwdInput.className = 'input share-pwd-input';
      pwdInput.maxLength = 32;
      pwdInput.placeholder = '提取码（可选）';
      pwdInput.value = initialPasscode;
      pwdInput.setAttribute('aria-label', '提取码');
      var btnResolve = h('button', 'btn btn-primary btn-sm', '解析链接');
      btnResolve.type = 'button';
      inputRow.appendChild(linkInput);
      inputRow.appendChild(pwdInput);
      inputRow.appendChild(btnResolve);
      body.appendChild(inputRow);

      var errorEl = h('p', 'dlg-error');
      errorEl.hidden = true;
      body.appendChild(errorEl);

      var multiRow = h('div', 'share-multi-links');
      multiRow.hidden = true;
      body.appendChild(multiRow);

      var authorCard = h('div', 'share-author');
      authorCard.hidden = true;
      body.appendChild(authorCard);

      var toolbar = h('div', 'share-toolbar');
      toolbar.hidden = true;
      var crumbsEl = h('div', 'share-crumbs');
      var selMeta = h('div', 'share-sel-meta');
      var checkAllLabel = h('label', 'cb');
      var checkAllInput = document.createElement('input');
      checkAllInput.type = 'checkbox';
      checkAllInput.setAttribute('aria-label', '全选分享目录项目');
      checkAllLabel.appendChild(checkAllInput);
      checkAllLabel.appendChild(h('i'));
      var selCountEl = h('span', '', '已选 0 项');
      selMeta.appendChild(checkAllLabel);
      selMeta.appendChild(selCountEl);
      toolbar.appendChild(crumbsEl);
      toolbar.appendChild(selMeta);
      body.appendChild(toolbar);

      var listBox = h('div', 'share-list');
      listBox.hidden = true;
      body.appendChild(listBox);
      ui.panel.appendChild(body);

      var foot = h('div', 'dlg-foot share-footer');
      var statusEl = h('span', 'share-footer-status', '支持直接转存到我的网盘，或免转存直接高速下载到本地');
      var footActions = h('div', 'share-footer-actions');
      var btnClose = h('button', 'btn btn-ghost btn-sm', '关闭');
      btnClose.type = 'button';
      btnClose.addEventListener('click', function () { ui.close(null); });
      var btnSave = h('button', 'btn btn-sm', '保存到网盘…');
      btnSave.type = 'button';
      btnSave.disabled = true;
      var btnDirect = h('button', 'btn btn-primary btn-sm', '直接下载到本地');
      btnDirect.type = 'button';
      btnDirect.disabled = true;
      footActions.appendChild(btnClose);
      footActions.appendChild(btnSave);
      footActions.appendChild(btnDirect);
      foot.appendChild(statusEl);
      foot.appendChild(footActions);
      ui.panel.appendChild(foot);

      function setError(msg) {
        errorEl.textContent = msg || '';
        errorEl.hidden = !msg;
      }

      function renderFooterState() {
        var count = session.selected.size;
        selCountEl.textContent = '已选 ' + count + ' 项';
        var busy = !!session.busyText || session.loading;
        btnResolve.disabled = busy;
        btnSave.disabled = busy || !session.stoken || count === 0;
        btnDirect.disabled = busy || !session.stoken || count === 0;
        checkAllInput.checked = session.items.length > 0 && session.items.every(function (it) { return session.selected.has(it.fid); });
        if (session.busyText) {
          statusEl.textContent = session.busyText;
        } else if (session.stoken) {
          statusEl.textContent = count > 0
            ? ('已选择 ' + count + ' 个项目，可保存到网盘或直接下载到本地')
            : '请勾选需要保存或下载的文件/文件夹';
        } else {
          statusEl.textContent = '支持直接转存到我的网盘，或免转存直接高速下载到本地';
        }
      }

      function renderMultiLinks() {
        while (multiRow.firstChild) multiRow.removeChild(multiRow.firstChild);
        if (session.parsedLinks.length <= 1) {
          multiRow.hidden = true;
          return;
        }
        multiRow.hidden = false;
        multiRow.appendChild(h('span', 'share-multi-label', '识别到多个链接：'));
        session.parsedLinks.forEach(function (item, idx) {
          var b = h('button', 'pill' + (item.pwdId === session.activePwdId ? ' active' : ''), '链接 ' + (idx + 1) + ' (' + item.pwdId.slice(0, 6) + ')');
          b.type = 'button';
          b.addEventListener('click', function () {
            pwdInput.value = item.passcode || '';
            resolveShare(item.pwdId, item.passcode || '');
          });
          multiRow.appendChild(b);
        });
      }

      function renderAuthor() {
        while (authorCard.firstChild) authorCard.removeChild(authorCard.firstChild);
        if (!session.info) {
          authorCard.hidden = true;
          return;
        }
        authorCard.hidden = false;
        var av = h('span', 'share-avatar');
        var nick = (session.info.author && session.info.author.nickname) || '夸克用户';
        var avatarData = (session.info.author && session.info.author.avatar) || '';
        if (avatarData && /^data:image\//i.test(avatarData)) {
          var img = document.createElement('img');
          img.src = avatarData;
          img.alt = '';
          av.appendChild(img);
        } else {
          av.textContent = nick.slice(0, 1).toUpperCase();
        }
        authorCard.appendChild(av);
        var meta = h('div', 'share-author-meta');
        meta.appendChild(h('div', 'share-title-line', session.info.title || ('夸克分享 · ' + session.activePwdId)));
        var subParts = ['分享者：' + nick];
        if (session.info.fileNum > 0) subParts.push('共 ' + session.info.fileNum + ' 项');
        if (session.info.isOwner) subParts.push('本人分享');
        meta.appendChild(h('div', 'share-sub-line', subParts.join(' · ')));
        authorCard.appendChild(meta);
      }

      function renderCrumbsBar() {
        while (crumbsEl.firstChild) crumbsEl.removeChild(crumbsEl.firstChild);
        session.crumbs.forEach(function (c, i) {
          if (i > 0) crumbsEl.appendChild(h('span', 'crumb-sep', '/'));
          var btn = h('button', 'crumb' + (i === session.crumbs.length - 1 ? ' active' : ''), c.name);
          btn.type = 'button';
          btn.addEventListener('click', function () {
            if (i === session.crumbs.length - 1) return;
            session.crumbs = session.crumbs.slice(0, i + 1);
            loadShareDir(c.fid, 1, false);
          });
          crumbsEl.appendChild(btn);
        });
      }

      function renderShareList() {
        while (listBox.firstChild) listBox.removeChild(listBox.firstChild);
        if (!session.stoken) {
          listBox.hidden = true;
          toolbar.hidden = true;
          renderFooterState();
          return;
        }
        toolbar.hidden = false;
        listBox.hidden = false;
        renderCrumbsBar();

        if (session.loading && !session.items.length) {
          listBox.appendChild(h('div', 'share-empty', '正在加载分享目录…'));
          renderFooterState();
          return;
        }
        if (!session.items.length) {
          listBox.appendChild(h('div', 'share-empty', '该分享目录为空'));
          renderFooterState();
          return;
        }

        session.items.forEach(function (it) {
          var selected = session.selected.has(it.fid);
          var row = h('div', 'share-row' + (selected ? ' is-selected' : ''));
          var cbLabel = h('label', 'cb');
          var cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.checked = selected;
          cb.setAttribute('aria-label', '选择 ' + (it.name || '项目'));
          cb.addEventListener('change', function () {
            if (cb.checked) session.selected.set(it.fid, it);
            else session.selected.delete(it.fid);
            row.classList.toggle('is-selected', cb.checked);
            renderFooterState();
          });
          cbLabel.appendChild(cb);
          cbLabel.appendChild(h('i'));
          row.appendChild(cbLabel);

          var main = h('div', 'share-row-main');
          main.appendChild(icon(iconFor(it), 'file-ic ' + (it.dir ? 'ic-folder' : 'ic-file')));
          var nameBtn = h('button', 'share-row-name' + (it.dir ? ' is-dir' : ''), it.name || '未命名');
          nameBtn.type = 'button';
          nameBtn.addEventListener('click', function () {
            if (it.dir) {
              session.crumbs.push({ fid: it.fid, name: it.name || '文件夹' });
              loadShareDir(it.fid, 1, false);
            } else {
              cb.checked = !cb.checked;
              cb.dispatchEvent(new Event('change'));
            }
          });
          main.appendChild(nameBtn);
          row.appendChild(main);
          row.appendChild(h('div', 'share-row-size', it.dir ? '文件夹' : fmtSize(it.size)));
          row.appendChild(h('div', 'share-row-time', fmtTime(it.updatedAt)));
          listBox.appendChild(row);
        });

        if (session.hasMore) {
          var moreWrap = h('div', 'share-more-wrap');
          var moreBtn = h('button', 'btn btn-xs', session.loading ? '正在加载…' : '加载更多');
          moreBtn.type = 'button';
          moreBtn.disabled = session.loading;
          moreBtn.addEventListener('click', function () {
            loadShareDir(session.pdirFid, session.page + 1, true);
          });
          moreWrap.appendChild(moreBtn);
          listBox.appendChild(moreWrap);
        }
        renderFooterState();
      }

      checkAllInput.addEventListener('change', function () {
        if (checkAllInput.checked) {
          session.items.forEach(function (it) { session.selected.set(it.fid, it); });
        } else {
          session.items.forEach(function (it) { session.selected.delete(it.fid); });
        }
        renderShareList();
      });

      async function loadShareDir(pdirFid, page, append) {
        var reqId = ++modalSeq;
        setError('');
        var targetPage = page || 1;
        session.loading = true;
        session.pdirFid = pdirFid || '0';
        if (!append) {
          session.page = 1;
          session.items = [];
          session.selected.clear();
        }
        renderShareList();
        try {
          var detail = await API.share.detail({
            pwdId: session.activePwdId,
            stoken: session.stoken,
            pdirFid: session.pdirFid,
            page: targetPage,
            size: 100,
            sort: state.sortBy || DEFAULT_SORT
          });
          if (modalClosed || reqId !== modalSeq) return;
          session.page = targetPage;
          var incoming = Array.isArray(detail && detail.items) ? detail.items : [];
          if (append) {
            var seenFids = new Set(session.items.map(function (it) { return String(it.fid); }));
            incoming.forEach(function (it) {
              if (it && it.fid && !seenFids.has(String(it.fid))) {
                seenFids.add(String(it.fid));
                session.items.push(it);
              }
            });
          } else {
            session.items = incoming;
          }
          session.hasMore = !!(detail && detail.hasMore);
          session.total = Number(detail && detail.total) || session.items.length;
          if (detail && detail.share && session.info) {
            if (detail.share.title && !session.info.title) session.info.title = detail.share.title;
            if (detail.share.fileNum > 0 && !session.info.fileNum) session.info.fileNum = detail.share.fileNum;
            if (detail.share.isOwner) session.info.isOwner = true;
            if (detail.share.authorNickname && session.info.author && !session.info.author.nickname) {
              session.info.author.nickname = detail.share.authorNickname;
            }
            renderAuthor();
          }
          // 根目录仅有一条数据时贴心默认勾选，减少二次点击
          if (!append && session.pdirFid === '0' && session.items.length === 1) {
            session.selected.set(session.items[0].fid, session.items[0]);
          }
        } catch (err) {
          if (reqId !== modalSeq) return;
          var e = API.normalizeError(err, '读取分享目录失败');
          setError(friendlyErrorMessage(e, '读取分享目录失败'));
        } finally {
          if (reqId === modalSeq) {
            session.loading = false;
            renderShareList();
          }
        }
      }

      async function resolveShare(explicitPwdId, explicitPwd) {
        var reqId = ++modalSeq;
        setError('');
        var rawText = linkInput.value.trim();
        var links = extractQuarkShareLinks(rawText);
        session.parsedLinks = links;
        var hasActiveInLinks = !!(session.activePwdId && links.some(function (l) { return l.pwdId === session.activePwdId; }));
        var targetId = explicitPwdId || (hasActiveInLinks ? session.activePwdId : ((links[0] && links[0].pwdId) || ''));
        var activeLink = links.find(function (l) { return l.pwdId === targetId; }) || null;
        var typedPwd = explicitPwd !== undefined ? String(explicitPwd).trim() : pwdInput.value.trim();
        var autoPwd = (!typedPwd && activeLink && activeLink.passcode) ? activeLink.passcode : '';
        var passcode = typedPwd || autoPwd || '';
        if (passcode && !pwdInput.value.trim()) pwdInput.value = passcode;
        if (!targetId) {
          setError('请输入有效的夸克分享链接（例如 https://pan.quark.cn/s/...）');
          linkInput.focus();
          return;
        }
        session.activePwdId = targetId;
        session.passcode = passcode;
        session.stoken = '';
        session.info = null;
        session.items = [];
        session.selected.clear();
        session.crumbs = [{ fid: '0', name: '全部文件' }];
        session.loading = true;
        renderMultiLinks();
        renderAuthor();
        renderShareList();

        try {
          var tok = await API.share.token({ pwdId: targetId, passcode: passcode });
          if (modalClosed || reqId !== modalSeq) return;
          if (activeLink && passcode) activeLink.passcode = passcode;
          state.shareMetrics.shareParseOk += 1;
          session.stoken = tok.stoken;
          session.info = tok;
          renderAuthor();
          await loadShareDir('0', 1, false);
        } catch (err) {
          if (reqId !== modalSeq) return;
          state.shareMetrics.shareParseErr += 1;
          session.loading = false;
          var e = API.normalizeError(err, '解析分享链接失败');
          setError(friendlyErrorMessage(e, '解析分享链接失败'));
          if (e.code === 'SHARE_NEED_PASSCODE' || e.code === 'SHARE_BAD_PASSCODE') {
            pwdInput.focus();
            if (typeof pwdInput.select === 'function') pwdInput.select();
          }
          renderShareList();
        }
      }

      btnResolve.addEventListener('click', function () { resolveShare(); });
      linkInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); resolveShare(); }
      });
      pwdInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); resolveShare(); }
      });
      linkInput.addEventListener('paste', function () {
        setTimeout(function () {
          if (modalClosed || signal.aborted) return;
          var links = extractQuarkShareLinks(linkInput.value);
          if (links.length) {
            var nextPwd = links[0].passcode || '';
            if (links[0].pwdId !== session.activePwdId || nextPwd) {
              pwdInput.value = nextPwd;
            }
            resolveShare(links[0].pwdId, pwdInput.value.trim() || nextPwd);
          }
        }, 0);
      });

      btnSave.addEventListener('click', async function () {
        var picked = Array.from(session.selected.values());
        if (!picked.length || !session.stoken) return;
        setError('');
        var targetFid = await pickDirDialog({
          title: '选择保存到网盘的目标目录',
          confirmText: '保存到此处',
          defaultFid: state.view === 'files' && state.mode === 'browse' ? state.fid : ROOT_FID
        });
        if (targetFid === null || targetFid === undefined) return;
        session.busyText = '正在转存到网盘…';
        renderFooterState();
        var sendSave = async function () {
          if (signal.aborted || modalClosed || !context.sameAccountSession(shareAccount)) throw { code: 'ABORTED', message: '转存已取消' };
          return API.share.save({
            _expectedSessionGeneration: shareAccount.sessionGeneration,
            pwdId: session.activePwdId,
            stoken: session.stoken,
            pdirFid: session.pdirFid || '0',
            fidList: picked.map(function (i) { return i.fid; }),
            fidTokenList: picked.map(function (i) { return i.shareFidToken || ''; }),
            toPdirFid: String(targetFid)
          });
        };
        try {
          var accepted;
          try {
            accepted = await sendSave();
          } catch (saveErr) {
            var norm = API.normalizeError(saveErr);
            if (norm.code === 'SHARE_STOKEN_EXPIRED' && !signal.aborted && !modalClosed) {
              var refreshed = await API.share.token({ pwdId: session.activePwdId, passcode: session.passcode || '' });
              session.stoken = refreshed.stoken;
              accepted = await sendSave();
            } else {
              throw norm;
            }
          }
          invalidateDirCache(String(targetFid));
          state.shareMetrics.shareSaveOk += 1;
          toast('ok', '已提交保存到网盘：' + picked.length + ' 个项目');
          awaitTask(accepted, '外链保存', String(targetFid), String(targetFid));
          if (state.view === 'files' && state.mode === 'browse' && String(state.fid) === String(targetFid)) {
            setTimeout(function () { reloadCurrent(); }, 600);
          }
          refreshQuota();
          ui.close(true);
        } catch (err) {
          var e = API.normalizeError(err, '保存到网盘失败');
          setError(friendlyErrorMessage(e, '保存到网盘失败'));
        } finally {
          session.busyText = '';
          renderFooterState();
        }
      });

      btnDirect.addEventListener('click', async function () {
        var generation = state.account && state.account.sessionGeneration;
        var picked = Array.from(session.selected.values());
        if (!picked.length || !session.stoken) return;
        setError('');
        var dir = state.settings.downloadDir;
        if (state.settings.askDownloadDir || !dir) {
          var hadDefault = !!dir;
          try { dir = await API.dialog.saveDir(dir || undefined); }
          catch (err) { setError(friendlyErrorMessage(API.normalizeError(err), '选择本地下载目录失败')); return; }
          if (modalClosed || signal.aborted || !context.sameAccountSession(shareAccount)) return;
          if (!dir) return;
          if (!hadDefault) await saveSettings({ downloadDir: dir });
          if (modalClosed || signal.aborted || !context.sameAccountSession(shareAccount)) return;
        }
        var hasDirs = picked.some(function (i) { return !!i.dir; });
        var scanCtrl = new AbortController();
        activeDownloadAbort = scanCtrl;
        session.busyText = hasDirs ? '正在遍历分享目录结构…' : '正在加入高速下载队列…';
        renderFooterState();
        try {
          var result = await collectShareDownloadEntries(
            session.activePwdId,
            session.stoken,
            picked,
            scanCtrl.signal
          );
          if (modalClosed || scanCtrl.signal.aborted) return;
          var entries = result.entries || [];
          if (!entries.length) {
            setError('所选分享目录中没有可下载的文件');
            return;
          }
          var queued = 0;
          var createdTaskIds = [];
          var maxShareSz = 0;
          var originSnapshot = {
            url: linkInput.value.trim(),
            pwdId: session.activePwdId,
            passcode: session.passcode || ''
          };
          for (var start = 0; start < entries.length;) {
            if (modalClosed || scanCtrl.signal.aborted) break;
            var payload = {
              fids: [],
              names: [],
              sizes: [],
              fidTokens: [],
              localDir: dir,
              share: {
                pwdId: session.activePwdId,
                stoken: session.stoken,
                passcode: session.passcode || ''
              }
            };
            if (generation != null) payload._expectedSessionGeneration = generation;
            var relDirs = [];
            var bytesEst = 0;
            do {
              var entry = entries[start++];
              payload.fids.push(entry.fid);
              payload.names.push(entry.name);
              payload.sizes.push(entry.size);
              payload.fidTokens.push(entry.shareFidToken);
              relDirs.push(entry.relDir);
              if (Number(entry.size) > maxShareSz) maxShareSz = Number(entry.size);
              bytesEst += 3 * JSON.stringify(entry).length;
            } while (start < entries.length && payload.fids.length < 1500 && bytesEst < 480 * 1024);
            if (relDirs.some(function (segs) { return segs.length > 0; })) payload.relDirs = relDirs;
            var ids = await API.transfer.download(payload);
            if (Array.isArray(ids)) {
              for (var ti = 0; ti < ids.length; ti++) {
                var tidStr = String(ids[ti]);
                createdTaskIds.push(tidStr);
                shareTaskOrigin.set(tidStr, originSnapshot);
              }
              trimMapLimit(shareTaskOrigin, 500);
            }
            queued += Array.isArray(ids) ? ids.length : payload.fids.length;
          }
          if (queued && !signal.aborted) {
            maybeOfferCouponBanner(maxShareSz, createdTaskIds);
            state.shareMetrics.shareDirectDlOk += 1;
            toast('ok', '已将 ' + queued + ' 个分享文件加入高速下载队列（免转存）');
            refreshTransfers();
            if (!modalClosed) ui.close(true);
          }
        } catch (err) {
          var e = API.normalizeError(err, '提交分享下载失败');
          setError(friendlyErrorMessage(e, '提交分享下载失败'));
        } finally {
          activeDownloadAbort = null;
          session.busyText = '';
          renderFooterState();
        }
      });

      if (autoResolve && initialText) {
        resolveShare();
      }
    });
  }

  return { open: openShareImportModal, checkClipboard: checkClipboardForShareLink, resetClipboard: resetClipboard, dispose: resetClipboard };
};
