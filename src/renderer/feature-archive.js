'use strict';

window.QDLFeatureFactories.archive = function (context, signal) {
  var { API, activeUnarchivePolls, ROOT_FID, currentDirName, dirNameOf, ensureLoggedInForWrite, fmtInt, fmtSize,
    friendlyErrorMessage, h, icon, iconFor, invalidateDirCache, navigate, reloadCurrent,
    sameAccountSession, setView, silentRefreshAccountAndQuota, state, toast } = context;
  var openOverlay = function (build) { return context.openOverlay(build, signal); };
  var confirmDialog = function (options) { return context.confirmDialog(Object.assign({}, options, { signal: signal })); };
  var pickDirDialog = function (options) { return context.pickDirDialog(Object.assign({}, options, { signal: signal })); };

  function openArchiveModal(item) {
    if (signal.aborted || !item || !ensureLoggedInForWrite('云解压')) return;
    if (!API.has('archive', 'preview')) {
      toast('warn', '当前桥接层暂不支持云解压接口');
      return;
    }
    var fid = String(item.fid);
    var alive = true;
    var timers = new Map();
    function later(fn, ms, onCancel) {
      var timer = setTimeout(function () { timers.delete(timer); fn(); }, ms);
      timers.set(timer, onCancel);
    }
    function wait(ms) {
      return new Promise(function (resolve) {
        if (!alive) return resolve();
        later(resolve, ms, resolve);
      });
    }
    var archiveAccount = state.account;
    var floatSession = null;
    var previewSeq = 0;
    var currentPathNo = '';
    var crumbs = [{ pathNo: '', name: item.name }];
    var currentEntries = [];
    var checkedPaths = new Set();
    var password = '';
    var extracting = false;
    var finishedTarget = null;
    var userPickedTarget = false;
    var activeTaskId = '';
    var target = {
      fid: (item.pdirFid !== undefined && item.pdirFid !== null && String(item.pdirFid) !== '')
        ? String(item.pdirFid)
        : String(state.fid || ROOT_FID),
      name: currentDirName()
    };

    openOverlay(function (ui) {
      ui.setResolve(function () {
        alive = false;
        if (activeTaskId && activeUnarchivePolls.has(activeTaskId)) {
          activeUnarchivePolls.get(activeTaskId).callbacks = null;
        }
        timers.forEach(function (onCancel, timer) {
          clearTimeout(timer);
          if (onCancel) onCancel();
        });
        timers.clear();
      });
      ui.panel.classList.add('dlg-archive');

      var head = h('div', 'dlg-head');
      head.appendChild(icon('file-archive', 'dlg-ic'));
      head.appendChild(h('h3', 'dlg-title', '云解压 · ' + item.name));
      ui.panel.appendChild(head);

      var headMeta = h('div', 'archive-head-meta');
      var sizeSpan = h('span', null, '压缩包大小：' + fmtSize(item.size));
      var countSpan = h('span', null, '');
      var rightPill = h('span', 'archive-right-pill');
      rightPill.hidden = true;
      headMeta.appendChild(sizeSpan);
      headMeta.appendChild(countSpan);
      headMeta.appendChild(rightPill);
      ui.panel.appendChild(headMeta);

      // 密码输入条（默认隐藏，遇到 27001 / 27002 时自动展开）
      var pwdBar = h('div', 'archive-pwd-bar');
      pwdBar.hidden = true;
      pwdBar.appendChild(icon('lock'));
      var pwdInput = h('input', 'input');
      pwdInput.type = 'password';
      pwdInput.id = 'archive-pwd-input';
      pwdInput.placeholder = '输入压缩包解压密码';
      pwdInput.autocomplete = 'off';
      var pwdSubmit = h('button', 'btn btn-sm btn-primary', '解锁');
      pwdSubmit.type = 'button';
      pwdSubmit.id = 'archive-pwd-submit';
      var pwdMsg = h('div', 'archive-pwd-msg', '该压缩包已加密，请输入解压密码后浏览或解压。');
      pwdBar.appendChild(pwdInput);
      pwdBar.appendChild(pwdSubmit);
      pwdBar.appendChild(pwdMsg);
      ui.panel.appendChild(pwdBar);

      // 目录面包屑工具栏
      var toolbar = h('div', 'picker-toolbar');
      var upBtn = h('button', 'btn btn-sm btn-ghost');
      upBtn.type = 'button';
      upBtn.title = '返回上一级';
      upBtn.disabled = true;
      upBtn.appendChild(icon('arrow-up'));
      upBtn.appendChild(h('span', null, '上一级'));
      var crumbBox = h('div', 'picker-crumbs');
      var refBtn = h('button', 'btn btn-sm btn-ghost');
      refBtn.type = 'button';
      refBtn.title = '刷新当前目录';
      refBtn.appendChild(icon('refresh'));
      toolbar.appendChild(upBtn);
      toolbar.appendChild(crumbBox);
      toolbar.appendChild(refBtn);
      ui.panel.appendChild(toolbar);

      var listBox = h('div', 'archive-list');
      ui.panel.appendChild(listBox);

      // 目标目录栏
      var targetBar = h('div', 'archive-target');
      var targetText = h('div', 'archive-target-path');
      targetText.appendChild(document.createTextNode('解压到：'));
      var targetStrong = h('strong', null, target.name);
      targetText.appendChild(targetStrong);
      var pickBtn = h('button', 'btn btn-sm', '更改目录…');
      pickBtn.type = 'button';
      pickBtn.id = 'archive-btn-pick-target';
      targetBar.appendChild(targetText);
      targetBar.appendChild(pickBtn);
      ui.panel.appendChild(targetBar);

      // 解压进度条
      var progBox = h('div', 'archive-progress');
      progBox.hidden = true;
      var progHead = h('div', 'archive-progress-head');
      var progLabel = h('span', null, '正在提交云解压任务…');
      var progPct = h('span', null, '0%');
      progHead.appendChild(progLabel);
      progHead.appendChild(progPct);
      var progBar = h('div', 'archive-progress-bar');
      var progFill = h('i');
      progBar.appendChild(progFill);
      progBox.appendChild(progHead);
      progBox.appendChild(progBar);
      ui.panel.appendChild(progBox);

      // 底部操作栏
      var foot = h('div', 'dlg-foot');
      var closeBtn = h('button', 'btn', '关闭');
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', function () { ui.close(null); });

      var extractSelBtn = h('button', 'btn', '解压选中');
      extractSelBtn.type = 'button';
      extractSelBtn.id = 'archive-btn-extract-sel';
      extractSelBtn.hidden = true;

      var extractAllBtn = h('button', 'btn btn-primary', '全部解压');
      extractAllBtn.type = 'button';
      extractAllBtn.id = 'archive-btn-extract-all';

      var gotoBtn = h('button', 'btn btn-primary', '前往查看');
      gotoBtn.type = 'button';
      gotoBtn.id = 'archive-btn-goto';
      gotoBtn.hidden = true;
      gotoBtn.addEventListener('click', function () {
        var destFid = (finishedTarget && finishedTarget.fid) || target.fid;
        var destName = (finishedTarget && finishedTarget.name) || target.name || '解压目录';
        ui.close(destFid);
        setView('files');
        navigate(destFid, destName);
      });

      foot.appendChild(closeBtn);
      foot.appendChild(extractSelBtn);
      foot.appendChild(extractAllBtn);
      foot.appendChild(gotoBtn);
      ui.panel.appendChild(foot);

      function updateSelectionButtons() {
        var n = checkedPaths.size;
        extractSelBtn.hidden = n === 0 || !!finishedTarget;
        extractSelBtn.textContent = '解压选中 (' + n + ')';
        extractSelBtn.disabled = extracting || n === 0;
        extractAllBtn.hidden = !!finishedTarget;
        extractAllBtn.disabled = extracting;
        pickBtn.disabled = extracting;
        var cbs = listBox ? listBox.querySelectorAll('input[type=checkbox]') : [];
        for (var i = 0; i < cbs.length; i++) cbs[i].disabled = extracting;
      }

      function renderArchiveCrumbs() {
        upBtn.disabled = crumbs.length <= 1;
        crumbBox.textContent = '';
        crumbs.forEach(function (c, i) {
          if (i > 0) crumbBox.appendChild(icon('chevron', 'crumb-sep'));
          var b = h('button', 'crumb-item');
          b.type = 'button';
          b.textContent = c.name;
          b.disabled = i === crumbs.length - 1;
          b.addEventListener('click', function () {
            crumbs = crumbs.slice(0, i + 1);
            currentPathNo = c.pathNo;
            checkedPaths.clear();
            updateSelectionButtons();
            loadPreview(c.pathNo, 1, false, 0);
          });
          crumbBox.appendChild(b);
        });
        crumbBox.scrollLeft = crumbBox.scrollWidth;
      }

      upBtn.addEventListener('click', function () {
        if (crumbs.length <= 1) return;
        crumbs = crumbs.slice(0, crumbs.length - 1);
        var prev = crumbs[crumbs.length - 1];
        currentPathNo = prev.pathNo;
        checkedPaths.clear();
        updateSelectionButtons();
        loadPreview(prev.pathNo, 1, false, 0);
      });

      refBtn.addEventListener('click', function () {
        loadPreview(currentPathNo, 1, false, 0);
      });

      function submitPassword() {
        password = pwdInput.value;
        if (!password) {
          pwdMsg.textContent = '请输入解压密码';
          pwdInput.focus();
          return;
        }
        loadPreview(currentPathNo, 1, false, 0);
      }
      pwdSubmit.addEventListener('click', submitPassword);
      pwdInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submitPassword(); }
      });

      pickBtn.addEventListener('click', async function () {
        var picked = await pickDirDialog({
          title: '选择云解压目标目录',
          confirmText: '解压到此处'
        });
        if (!alive || picked === null || picked === undefined) return;
        userPickedTarget = true;
        target.fid = String(picked);
        target.name = await dirNameOf(picked);
        if (!alive) return;
        targetStrong.textContent = target.name;
        if (finishedTarget) {
          finishedTarget = null;
          gotoBtn.hidden = true;
          updateSelectionButtons();
        }
      });

      function renderEntries(entries, hasMore, page) {
        listBox.textContent = '';
        if (!entries.length) {
          listBox.appendChild(h('div', 'picker-empty', '当前层级为空'));
          return;
        }
        entries.forEach(function (entry) {
          var isDir = !!(entry.dir || entry.isFolder);
          var pathKey = String(entry.pathNo);
          var row = h('div', 'archive-row' + (checkedPaths.has(pathKey) ? ' selected' : ''));
          row.dataset.pathNo = pathKey;

          var cbWrap = h('label', 'cb');
          var cb = h('input');
          cb.type = 'checkbox';
          cb.checked = checkedPaths.has(pathKey);
          cb.disabled = extracting;
          cb.setAttribute('aria-label', '选择 ' + entry.name);
          cb.addEventListener('change', function () {
            if (cb.checked) checkedPaths.add(pathKey);
            else checkedPaths.delete(pathKey);
            row.classList.toggle('selected', cb.checked);
            updateSelectionButtons();
          });
          cbWrap.appendChild(cb);
          cbWrap.appendChild(h('i'));
          row.appendChild(cbWrap);

          var icName = isDir ? 'folder' : iconFor({ dir: false, name: entry.name, ext: (entry.name.split('.').pop() || '') });
          row.appendChild(icon(icName, 'archive-row-ic' + (isDir ? ' dir' : '')));

          var nameEl = h('span', 'archive-row-name', entry.name);
          nameEl.title = entry.path || entry.name;
          row.appendChild(nameEl);

          row.appendChild(h('span', 'archive-row-size', isDir ? '文件夹' : fmtSize(entry.size)));

          if (isDir) {
            var enterBtn = h('button', 'picker-enter', '进入');
            enterBtn.type = 'button';
            var drill = function () {
              crumbs = crumbs.concat([{ pathNo: pathKey, name: entry.name }]);
              currentPathNo = pathKey;
              checkedPaths.clear();
              updateSelectionButtons();
              loadPreview(pathKey, 1, false, 0);
            };
            enterBtn.addEventListener('click', drill);
            row.addEventListener('dblclick', drill);
            row.appendChild(enterBtn);
          } else {
            row.appendChild(h('span', null, ''));
          }
          listBox.appendChild(row);
        });

        if (hasMore) {
          var moreBtn = h('button', 'btn btn-sm picker-more', '加载更多条目');
          moreBtn.type = 'button';
          moreBtn.addEventListener('click', function () {
            if (moreBtn.disabled) return;
            moreBtn.disabled = true;
            moreBtn.textContent = '正在加载更多条目…';
            loadPreview(currentPathNo, page + 1, true, 0);
          });
          listBox.appendChild(moreBtn);
        }
      }

      function retryArchivePage(message) {
        var moreBtn = listBox.querySelector('.picker-more');
        if (!moreBtn) return;
        moreBtn.disabled = false;
        moreBtn.textContent = '重试加载更多';
        moreBtn.title = message;
        moreBtn.setAttribute('aria-label', message + '，重试加载更多');
      }

      async function loadPreview(pathNo, page, append, pollAttempt) {
        var seq = ++previewSeq;
        renderArchiveCrumbs();
        if (!append) {
          listBox.textContent = '';
          listBox.appendChild(h('div', 'picker-loading', pollAttempt > 0 ? '云端正在解析压缩包目录，请稍候…' : '正在加载压缩包目录…'));
        }
        try {
          var res = await API.archive.preview({
            fid: fid,
            pathNo: pathNo,
            pwd: password,
            page: page || 1,
            size: 100
          });
          if (!alive || seq !== previewSeq) return;
          pwdBar.hidden = true;
          if (res && res.finish === false) {
            if (pollAttempt < 12) {
              var gap = Math.max(500, Math.min(2500, Number(res.tqGap) || 800));
              later(function () {
                if (alive && seq === previewSeq) loadPreview(pathNo, page, append, pollAttempt + 1);
              }, gap);
              return;
            }
            if (append) {
              retryArchivePage('云端仍在解析压缩包结构，请稍后重试');
              return;
            }
            listBox.textContent = '';
            var retryWrap = h('div', 'picker-empty');
            retryWrap.appendChild(h('div', null, '云端仍在解析压缩包结构，请稍后重试'));
            var retryBtn = h('button', 'btn btn-sm btn-primary', '重试加载');
            retryBtn.type = 'button';
            retryBtn.style.marginTop = '10px';
            retryBtn.addEventListener('click', function () { loadPreview(pathNo, page, append, 0); });
            retryWrap.appendChild(retryBtn);
            listBox.appendChild(retryWrap);
            return;
          }
          var list = (res && Array.isArray(res.list)) ? res.list : [];
          currentEntries = append ? currentEntries.concat(list) : list;
          if (res && res.totalFileCount > 0) {
            countSpan.textContent = ' · 共 ' + fmtInt(res.totalFileCount) + ' 个文件';
          }
          var hasMore = typeof (res && res.hasMore) === 'boolean'
            ? res.hasMore
            : !!(res && res.count > 0 && currentEntries.length < res.count);
          renderEntries(currentEntries, hasMore, page || 1);
        } catch (err) {
          if (!alive || seq !== previewSeq) return;
          var e = API.normalizeError(err, '读取压缩包目录失败');
          if (e.code === 'ARCHIVE_NEED_PWD' || e.code === 'ARCHIVE_PWD_ERROR') {
            pwdBar.hidden = false;
            pwdMsg.textContent = e.code === 'ARCHIVE_PWD_ERROR'
              ? '解压密码不正确，请重新输入。'
              : '该压缩包已加密，请输入解压密码后浏览或解压。';
            listBox.textContent = '';
            listBox.appendChild(h('div', 'picker-empty', '输入正确密码后将展示压缩包内文件目录'));
            later(function () { try { pwdInput.focus(); } catch (_) {} }, 20);
            return;
          }
          if (append) {
            retryArchivePage(e.message || '读取压缩包目录失败');
            return;
          }
          listBox.textContent = '';
          listBox.appendChild(h('div', 'picker-empty', e.message || '读取压缩包目录失败'));
        }
      }

      async function pushFloatUnarchive(payload) {
        if (!state.settings.floatingUnarchiveWindow || !API.has('app', 'unarchiveProgress')) return;
        if (!floatSession && API.has('app', 'unarchiveSession')) {
          floatSession = API.app.unarchiveSession().catch(function () { return null; });
        }
        var generation = await floatSession;
        if (generation === null || !sameAccountSession(archiveAccount)) return;
        API.app.unarchiveProgress({
          generation: generation,
          progress: Object.assign({ name: item.name }, payload)
        }).catch(function () {});
      }

      function onExtractFinished(reqTarget) {
        var resolvedTarget = reqTarget || target;
        extracting = false;
        finishedTarget = { fid: resolvedTarget.fid, name: resolvedTarget.name };
        if (alive) {
          progBox.classList.add('done');
          progLabel.textContent = '云解压完成，文件已保存至「' + resolvedTarget.name + '」';
          progPct.textContent = '100%';
          progFill.style.width = '100%';
          gotoBtn.hidden = false;
          updateSelectionButtons();
        }
        pushFloatUnarchive({
          state: 'done',
          stage: '云解压完成',
          pct: 100,
          hint: '已保存至「' + resolvedTarget.name + '」',
          targetFid: resolvedTarget.fid
        });
        invalidateDirCache(resolvedTarget.fid);
        if (state.view === 'files' && String(state.fid) === String(resolvedTarget.fid)) {
          reloadCurrent();
        }
        silentRefreshAccountAndQuota({ force: true });
        toast('ok', '云解压已完成');
      }

      async function runBackgroundUnarchivePoll(taskId, reqTarget) {
        var tracker = { callbacks: { alive: function () { return alive; } } };
        activeUnarchivePolls.set(taskId, tracker);
        try {
          var deadline = Date.now() + 15 * 60 * 1000;
          var i = 0;
          while (Date.now() < deadline && sameAccountSession(archiveAccount)) {
            var gap = i < 60 ? 600 : (i < 120 ? 2000 : 5000);
            i += 1;
            await new Promise(function (done) {
              var timer = setTimeout(finish, gap);
              function finish() { clearTimeout(timer); signal.removeEventListener('abort', finish); done(); }
              signal.addEventListener('abort', finish, { once: true });
              if (signal.aborted) finish();
            });
            if (signal.aborted) return;
            if (!sameAccountSession(archiveAccount)) return;
            var st = await API.archive.queryTask(taskId);
            var pct = Math.max(0, Math.min(100, Number(st && st.progress) || 0));
            if (tracker.callbacks && alive) {
              progPct.textContent = Math.round(pct) + '%';
              progFill.style.width = Math.max(6, pct) + '%';
            }
            pushFloatUnarchive({
              state: 'running',
              stage: '云端正在解压中…',
              pct: Math.round(pct),
              hint: '目标：' + reqTarget.name,
              targetFid: reqTarget.fid
            });
            if (st && st.done) {
              onExtractFinished(reqTarget);
              return;
            }
            if (st && st.failed) {
              throw API.normalizeError({ code: 'SERVER', message: st.message || '云端解压失败' });
            }
          }
          if (tracker.callbacks && alive) {
            progLabel.textContent = '解压任务仍在云端后台运行，请前往目标目录查看。';
            gotoBtn.hidden = false;
            extracting = false;
            updateSelectionButtons();
          }
          pushFloatUnarchive({
            state: 'timeout',
            stage: '云端后台执行中',
            pct: 95,
            hint: '云端仍在后台解压，请前往目标目录确认',
            targetFid: reqTarget.fid
          });
        } catch (err) {
          var niceErr = friendlyErrorMessage(API.normalizeError(err, '云解压失败'), '云解压失败');
          if (tracker.callbacks && alive) {
            progBox.classList.add('error');
            progLabel.textContent = niceErr;
            progPct.textContent = '失败';
            extracting = false;
            updateSelectionButtons();
          }
          pushFloatUnarchive({ state: 'error', stage: niceErr, pct: 100, hint: '请返回主窗口查看详情' });
        } finally {
          if (activeUnarchivePolls.get(taskId) === tracker) activeUnarchivePolls.delete(taskId);
        }
      }

      async function startExtract(onlySelected, conflictMode, snapshot) {
        if (extracting || !sameAccountSession(archiveAccount)) return;
        var req = snapshot || {
          onlySelected: !!onlySelected,
          pathNos: onlySelected ? Array.from(checkedPaths).map(String) : [],
          currPathNo: onlySelected ? String(currentPathNo) : '',
          target: { fid: target.fid, name: target.name }
        };
        if (req.onlySelected && !req.pathNos.length) {
          toast('warn', '请先勾选要解压的项目');
          return;
        }
        extracting = true;
        finishedTarget = null;
        updateSelectionButtons();
        progBox.hidden = false;
        progBox.classList.remove('done', 'error');
        progLabel.textContent = '正在提交云解压任务…';
        progPct.textContent = '0%';
        progFill.style.width = '4%';
        pushFloatUnarchive({ state: 'running', stage: '正在提交云解压任务…', pct: 4, hint: '目标：' + req.target.name, targetFid: req.target.fid });

        try {
          var res = await API.archive.unarchive({
            _expectedSessionGeneration: archiveAccount.sessionGeneration,
            fid: fid,
            toFid: req.target.fid,
            pwd: password,
            pathNos: req.pathNos,
            currPathNo: req.currPathNo,
            conflictMode: conflictMode || 1
          });
          if (res && (res.finish || res.status === 'finish' || !res.taskId)) {
            onExtractFinished(req.target);
            return;
          }
          var taskId = String(res.taskId);
          activeTaskId = taskId;
          if (alive) {
            progLabel.textContent = '云端正在解压中…';
          }
          pushFloatUnarchive({ state: 'running', stage: '云端正在解压中…', pct: 8, hint: '目标：' + req.target.name, targetFid: req.target.fid });
          await runBackgroundUnarchivePoll(taskId, req.target);
        } catch (err) {
          if (!alive) return;
          var e = API.normalizeError(err, '云解压失败');
          if (e.code === 'ARCHIVE_NEED_PWD' || e.code === 'ARCHIVE_PWD_ERROR') {
            extracting = false;
            progBox.hidden = true;
            pwdBar.hidden = false;
            pwdMsg.textContent = e.code === 'ARCHIVE_PWD_ERROR' ? '解压密码错误，请重新输入。' : '该压缩包需要解压密码。';
            updateSelectionButtons();
            pwdInput.focus();
            return;
          }
          if ((e.code === 'CONFLICT' || e.bizCode === 23008) && (conflictMode || 1) === 1) {
            extracting = false;
            updateSelectionButtons();
            var overwrite = await confirmDialog({
              title: '目标目录存在同名文件',
              message: '「' + req.target.name + '」中已存在同名文件或目录，是否覆盖解压？',
              confirmText: '覆盖并继续解压',
              danger: true
            });
            if (overwrite && alive) {
              startExtract(req.onlySelected, 2, req);
              return;
            }
            progBox.hidden = true;
            return;
          }
          progBox.classList.add('error');
          var niceErr = friendlyErrorMessage(e, '云解压失败');
          progLabel.textContent = niceErr;
          progPct.textContent = '失败';
          pushFloatUnarchive({ state: 'error', stage: niceErr, pct: 100, hint: '请返回主窗口查看详情' });
          extracting = false;
          updateSelectionButtons();
        }
      }

      extractSelBtn.addEventListener('click', function () { startExtract(true, 1); });
      extractAllBtn.addEventListener('click', function () { startExtract(false, 1); });

      // 并发预拉取建议目录、权益提示与首层内容
      if (API.has('archive', 'targetDir')) {
        API.archive.targetDir(fid).then(function (td) {
          if (!alive || userPickedTarget || extracting || finishedTarget || !td || !td.dirFid) return;
          target.fid = String(td.dirFid);
          if (td.dirName) target.name = td.dirName;
          targetStrong.textContent = target.name;
        }).catch(function () { /* 静默 */ });
      }
      if (API.has('archive', 'rightTimes')) {
        API.archive.rightTimes(fid).then(function (rt) {
          if (!alive || !rt) return;
          if (rt.baseEnough === false && rt.extendLeft > 0) {
            rightPill.textContent = '体验次数剩余 ' + rt.extendLeft + ' 次';
            rightPill.hidden = false;
          } else if (rt.baseEnough === false) {
            rightPill.textContent = '云解压受账号权益限制';
            rightPill.hidden = false;
          }
        }).catch(function () { /* 静默 */ });
      }
      loadPreview('', 1, false, 0);
    });
  }

  return { open: openArchiveModal };
};
