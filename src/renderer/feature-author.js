'use strict';

window.QDLFeatureFactories.author = function (context, signal) {
  var { API, trimMapLimit, isHubRollback, HUB_POLL_MS, applyRuntimeTuning, banner, canInstallHubUpdate, clearBanner,
    el, finishHubPollAttempt, fmtBytes, fmtTime, h, hasActiveOverlay, hubBridgeReady, hubFeedbackPoll, hubUpdatePoll,
    icon, openAnnouncementLink, openCurrentRelease, openUpdateSettings, renderFeedbackView,
    renderHubSettings, renderHubUpdateResult, reportError, state, toast } = context;
  var openOverlay = function (build) { return context.openOverlay(build, signal); };

  var FB_STATUS_TEXT = {
    open: '待处理',
    in_progress: '处理中',
    resolved: '已解决',
    archived: '已归档'
  };
  var FB_CATEGORY_TEXT = {
    bug: '问题反馈 / Bug',
    performance: '性能建议',
    ui: '界面与交互',
    feature: '新功能需求',
    other: '其他建议'
  };

  function renderFeedbackHistory() {
    if (!el.fbHistoryList) return;
    var box = el.fbHistoryList;
    box.textContent = '';
    var ready = hubBridgeReady() && API.has('hub', 'listFeedback');
    var on = !!state.settings.serverOptIn;
    if (!ready) {
      if (el.fbHistorySummary) el.fbHistorySummary.textContent = '当前环境未接入服务器反馈模块';
      box.appendChild(h('div', 'fb-history-empty', '当前环境不支持查看历史反馈。'));
      return;
    }
    if (!on) {
      if (el.fbHistorySummary) el.fbHistorySummary.textContent = '开启「连接作者服务器」后可实时追踪反馈进度与作者回复';
      box.appendChild(h('div', 'fb-history-empty', '未开启服务器连接：已遵守隐私承诺不拉取任何远程记录。'));
      return;
    }
    if (state.hub.feedbackLoading && !state.hub.feedbackLoaded) {
      box.appendChild(h('div', 'fb-history-empty', '正在加密拉取你的历史反馈与作者回复…'));
      return;
    }
    if (state.hub.feedbackError && !state.hub.feedbackItems.length) {
      box.appendChild(h('div', 'fb-history-empty', state.hub.feedbackError));
      return;
    }
    var items = Array.isArray(state.hub.feedbackItems) ? state.hub.feedbackItems : [];
    var repliedCount = items.filter(function (x) { return !!(x && x.hasAdminReply); }).length;
    if (el.fbHistorySummary) {
      if (!items.length) {
        el.fbHistorySummary.textContent = '提交反馈后可在此实时追踪进度、查看作者回复并追加留言';
      } else {
        var totalFb = Number(state.hub.feedbackTotal) || items.length;
        var hasMoreFb = !!state.hub.feedbackHasMore;
        var countLabel = (hasMoreFb || totalFb > items.length)
          ? ('已显示最近 ' + items.length + (totalFb > items.length ? (' / 共 ' + totalFb) : '') + ' 条反馈')
          : (items.length >= 50 && !state.hub.feedbackTotal
            ? ('显示最近 ' + items.length + ' 条历史反馈')
            : ('共 ' + items.length + ' 条历史反馈'));
        el.fbHistorySummary.textContent = countLabel + (repliedCount ? (' · ' + repliedCount + ' 条已收到作者回复') : ' · 可随时刷新查看进度');
      }
    }
    if (!items.length) {
      box.appendChild(h('div', 'fb-history-empty', '暂无反馈记录。提交一条新反馈后，这里会自动展示处理进度与作者回复。'));
      return;
    }
    items.forEach(function (item) {
      if (!item) return;
      var card = h('div', 'fb-thread-card');
      card.dataset.fbId = String(item.id);
      var statusKey = item.status || 'open';
      var statusLabel = FB_STATUS_TEXT[statusKey] || statusKey;
      var catLabel = FB_CATEGORY_TEXT[item.category] || item.category || '其他建议';

      var head = h('div', 'fb-thread-head');
      var badges = h('div', 'fb-thread-badges');
      badges.appendChild(h('span', 'fb-pill fb-pill-' + statusKey, statusLabel));
      badges.appendChild(h('span', 'fb-pill', catLabel));
      if (item.hasAdminReply) {
        badges.appendChild(h('span', 'fb-pill fb-pill-replied', '作者已回复'));
      }
      head.appendChild(badges);
      var metaText = '#' + item.id
        + (item.appVersion ? (' · v' + item.appVersion) : '')
        + (item.createdAt ? (' · ' + fmtTime(item.createdAt)) : '');
      head.appendChild(h('span', 'fb-thread-meta', metaText));
      card.appendChild(head);

      card.appendChild(h('div', 'fb-thread-origin', item.message || ''));

      var msgs = Array.isArray(item.messages) ? item.messages : [];
      if (msgs.length) {
        var chatLog = h('div', 'fb-chat-log');
        msgs.forEach(function (m) {
          var isAdmin = m && m.sender === 'admin';
          var bubble = h('div', 'fb-chat-msg' + (isAdmin ? ' fb-chat-msg-admin' : ''));
          var mHead = h('div', 'fb-chat-msg-head');
          mHead.appendChild(h('strong', null, isAdmin ? '作者回复' : '我（追加）'));
          if (m && m.createdAt) mHead.appendChild(h('span', null, fmtTime(m.createdAt)));
          bubble.appendChild(mHead);
          bubble.appendChild(h('div', 'fb-chat-msg-body', (m && m.message) || ''));
          chatLog.appendChild(bubble);
        });
        card.appendChild(chatLog);
      } else if (item.adminNote) {
        var noteLog = h('div', 'fb-chat-log');
        var noteBubble = h('div', 'fb-chat-msg fb-chat-msg-admin');
        var nHead = h('div', 'fb-chat-msg-head');
        nHead.appendChild(h('strong', null, '作者回复'));
        noteBubble.appendChild(nHead);
        noteBubble.appendChild(h('div', 'fb-chat-msg-body', item.adminNote));
        noteLog.appendChild(noteBubble);
        card.appendChild(noteLog);
      }

      if (statusKey !== 'archived' && API.has('hub', 'replyFeedback')) {
        var replyRow = h('div', 'fb-reply-row');
        var input = h('textarea', 'input fb-reply-input');
        input.rows = 1;
        input.maxLength = 2000;
        input.placeholder = '追加补充说明或回复作者（Ctrl/⌘+Enter 发送）…';
        var draftKey = String(item.id);
        if (feedbackReplyDrafts.has(draftKey)) input.value = feedbackReplyDrafts.get(draftKey);
        input.addEventListener('input', function () {
          if (input.value) {
            feedbackReplyDrafts.set(draftKey, input.value);
            trimMapLimit(feedbackReplyDrafts, 200);
          } else {
            feedbackReplyDrafts.delete(draftKey);
          }
        });
        var btn = h('button', 'btn btn-sm btn-primary', '追加回复');
        btn.type = 'button';
        btn.disabled = state.hub.replyingId === item.id;
        var submitReply = function () {
          sendFeedbackReply(item.id, input.value, input, btn);
        };
        btn.addEventListener('click', submitReply);
        input.addEventListener('keydown', function (ev) {
          if ((ev.ctrlKey || ev.metaKey) && ev.key === 'Enter') {
            ev.preventDefault();
            submitReply();
          }
        });
        replyRow.appendChild(input);
        replyRow.appendChild(btn);
        card.appendChild(replyRow);
      }
      box.appendChild(card);
    });
    if (state.hub.feedbackHasMore) {
      var moreWrap = h('div', 'foot-line');
      var moreFbBtn = h('button', 'btn btn-sm', state.hub.feedbackLoading ? '加载中…' : '加载更早的反馈');
      moreFbBtn.type = 'button';
      moreFbBtn.disabled = !!state.hub.feedbackLoading;
      moreFbBtn.addEventListener('click', function () {
        loadMyFeedback({ append: true, silent: false });
      });
      moreWrap.appendChild(moreFbBtn);
      box.appendChild(moreWrap);
    }
  }

  var feedbackReplyDrafts = new Map();
  var FB_SEEN_REPLY_KEY = 'qdl_seen_admin_reply_id';

  function getLastSeenAdminReplyId() {
    try {
      var raw = typeof localStorage !== 'undefined' ? localStorage.getItem(FB_SEEN_REPLY_KEY) : '';
      var n = parseInt(raw || '0', 10);
      return isFinite(n) && n > 0 ? n : 0;
    } catch (_) { return 0; }
  }

  function maxAdminReplyId(items) {
    var maxId = 0;
    (items || []).forEach(function (it) {
      var msgs = it && Array.isArray(it.messages) ? it.messages : [];
      msgs.forEach(function (m) {
        if (m && m.sender === 'admin') {
          var id = Number(m.id) || 0;
          if (id > maxId) maxId = id;
        }
      });
    });
    return maxId;
  }

  function updateFeedbackUnreadBadge(items, opts) {
    var o = opts || {};
    var list = Array.isArray(items) ? items : [];
    var latestAdminId = maxAdminReplyId(list);
    if (o.markRead || state.view === 'feedback') {
      if (latestAdminId > getLastSeenAdminReplyId()) {
        try { if (typeof localStorage !== 'undefined') localStorage.setItem(FB_SEEN_REPLY_KEY, String(latestAdminId)); } catch (_) {}
      }
      state.hub.unreadReplies = 0;
    } else {
      var seen = getLastSeenAdminReplyId();
      var unread = 0;
      list.forEach(function (it) {
        var msgs = it && Array.isArray(it.messages) ? it.messages : [];
        msgs.forEach(function (m) {
          if (m && m.sender === 'admin' && (Number(m.id) || 0) > seen) unread += 1;
        });
      });
      state.hub.unreadReplies = unread;
    }
    if (el.feedbackBadge) {
      el.feedbackBadge.hidden = state.hub.unreadReplies <= 0;
      if (state.hub.unreadReplies > 0) {
        el.feedbackBadge.textContent = String(state.hub.unreadReplies);
      }
    }
  }

  async function loadMyFeedback(opts) {
    var o = opts || {};
    if (!hubBridgeReady() || !state.settings.serverOptIn || !API.has('hub', 'listFeedback')) {
      renderFeedbackHistory();
      return;
    }
    if (state.hub.feedbackLoading) return;
    state.hub.feedbackLoading = true;
    var startedAt = Date.now();
    hubFeedbackPoll.nextAt = startedAt + HUB_POLL_MS;
    var succeeded = false;
    state.hub.feedbackError = '';
    if (!o.background) renderFeedbackView();
    try {
      var req = { background: !!o.background, limit: 20 };
      if (o.append && state.hub.feedbackNextCursor) {
        req.beforeUpdatedAt = state.hub.feedbackNextCursor.beforeUpdatedAt;
        req.beforeId = state.hub.feedbackNextCursor.beforeId;
      }
      var res = await API.hub.listFeedback(req);
      if (signal.aborted) return;
      succeeded = true;
      var incoming = (res && Array.isArray(res.items)) ? res.items : [];
      if (o.append) {
        var existing = Array.isArray(state.hub.feedbackItems) ? state.hub.feedbackItems : [];
        var seen = new Set(existing.map(function (x) { return String(x && x.id); }));
        incoming.forEach(function (it) {
          if (it && it.id != null && !seen.has(String(it.id))) {
            seen.add(String(it.id));
            existing.push(it);
          }
        });
        state.hub.feedbackItems = existing;
      } else {
        state.hub.feedbackItems = incoming;
      }
      state.hub.feedbackHasMore = !!(res && res.hasMore);
      state.hub.feedbackTotal = res && typeof res.total === 'number' ? res.total : state.hub.feedbackItems.length;
      state.hub.feedbackNextCursor = (res && res.nextCursor && typeof res.nextCursor === 'object') ? res.nextCursor : null;
      state.hub.feedbackLoaded = true;
      state.hub.feedbackError = '';
      updateFeedbackUnreadBadge(state.hub.feedbackItems, { markRead: state.view === 'feedback' });
      if (!o.silent) toast('ok', o.append ? '已加载更多历史反馈' : '已刷新反馈历史与最新回复');
    } catch (err) {
      if (signal.aborted) return;
      var emsg = (err && err.message) ? err.message : '拉取反馈历史失败（海外服务器如连接不畅可开梯子重试）';
      state.hub.feedbackError = emsg;
      if (!o.silent) toast('warn', emsg);
    } finally {
      if (!signal.aborted) {
        finishHubPollAttempt(hubFeedbackPoll, startedAt, succeeded);
        state.hub.feedbackLoading = false;
        if (!o.background || state.view === 'feedback') renderFeedbackView();
      }
    }
  }

  async function sendFeedbackReply(feedbackId, rawText, inputEl, btnEl) {
    if (!hubBridgeReady() || !state.settings.serverOptIn || !API.has('hub', 'replyFeedback')) return;
    var text = String(rawText || '').trim();
    if (!text) {
      toast('warn', '请输入要追加的回复内容');
      if (inputEl) inputEl.focus();
      return;
    }
    if (state.hub.replyingId !== null) return;
    state.hub.replyingId = feedbackId;
    if (btnEl) btnEl.disabled = true;
    try {
      var res = await API.hub.replyFeedback({ feedbackId: feedbackId, message: text });
      if (signal.aborted) return;
      feedbackReplyDrafts.delete(String(feedbackId));
      if (inputEl) inputEl.value = '';
      if (res && res.reply) {
        var target = state.hub.feedbackItems.filter(function (x) { return x && x.id === feedbackId; })[0];
        if (target) {
          if (!Array.isArray(target.messages)) target.messages = [];
          target.messages.push(res.reply);
          target.replyCount = target.messages.length;
          target.lastSender = 'user';
          if (res.updatedAt) target.updatedAt = res.updatedAt;
        }
      }
      toast('ok', '追加消息已加密送达作者控制台');
      state.hub.replyingId = null;
      renderFeedbackHistory();
      loadMyFeedback({ silent: true });
    } catch (err) {
      if (signal.aborted) return;
      var emsg = (err && err.message) ? err.message : '追加消息发送失败';
      toast('warn', emsg);
      state.hub.replyingId = null;
      if (btnEl) btnEl.disabled = false;
    }
  }

  var hubUpdateRequest = null;
  function checkHubUpdate(opts) {
    if (!hubUpdateRequest) {
      hubUpdateRequest = runHubUpdateCheck(opts).finally(function () {
        hubUpdateRequest = null;
      });
    }
    return hubUpdateRequest;
  }

  async function runHubUpdateCheck(opts) {
    var o = opts || {};
    if (!hubBridgeReady() || !state.settings.serverOptIn) {
      if (!o.silent) toast('info', '请先开启「作者服务器连接」后再检查更新');
      return null;
    }
    state.hub.checking = true;
    var startedAt = Date.now();
    hubUpdatePoll.nextAt = startedAt + HUB_POLL_MS;
    var succeeded = false;
    renderHubSettings();
    if (!o.silent && el.hubUpdateSummary) el.hubUpdateSummary.textContent = '正在连接海外更新服务器并校验 Ed25519 数字签名…';
    try {
      var res = await API.hub.checkUpdate({ background: !!o.silent });
      if (signal.aborted) return null;
      succeeded = !!res;
      state.hub.latest = res;
      if (res && res.tuning) applyRuntimeTuning(res.tuning);
      if (state.hub.downloadedPath && state.hub.downloadedVersion && res && res.latestVersion && String(res.latestVersion) !== String(state.hub.downloadedVersion)) {
        state.hub.downloadedPath = '';
        state.hub.downloadedVersion = '';
      }
      var rollback = isHubRollback(res);
      var hasRec = !!(res && res.recommendedAsset && res.recommendedAsset.filename);
      var autoInstall = canInstallHubUpdate(res);
      var isAppImagePkg = !!(res && (res.installType === 'appimage' || res.recommendedAssetKey === 'linux-x64-appimage'));
      if (el.hubUpdateSummary) {
        el.hubUpdateSummary.textContent = res.hasUpdate
          ? (hasRec
            ? ('发现新版本 v' + res.latestVersion + '，已通过 Ed25519 签名验证，' + (autoInstall ? '可一键下载并安装。' : '可直接下载。'))
            : (isAppImagePkg
              ? ('发现新版本 v' + res.latestVersion + '（已验签）。Linux AppImage 便携版请前往 GitHub Releases 下载最新 .AppImage 覆盖升级。')
              : ('发现新版本 v' + res.latestVersion + '（已验签），请前往 GitHub Releases 下载对应系统安装包。')))
          : (rollback
            ? ('当前测试版 v' + res.currentVersion + ' 已紧急撤回，建议立即切换回稳定版 v' + res.latestVersion + '。')
            : ('当前 v' + res.currentVersion + ' 已是最新版本（已通过 Ed25519 签名验证' + (res.tuningApplied ? ' · 已热更新引擎参数' : '') + '）。'));
      }
      renderHubUpdateResult(res);
      // L2: 自动后台拉取并校验兼容的轻量前端热更新包（~100KB），就绪后提示一键秒切
      if (res && res.hasUiHotfix && res.uiHotfix && API.has('hub', 'applyUiHotfix') && !state.hub.applyingHotfix) {
        state.hub.applyingHotfix = true;
        API.hub.applyUiHotfix().then(function (hfRes) {
          if (!signal.aborted && hfRes && hfRes.applied && hfRes.needsReload) {
            var hfVer = String(hfRes.version || '');
            var hfNote = hfRes.changelog ? ('：' + String(hfRes.changelog).slice(0, 60)) : '';
            banner('hub-hot-ui', 'info', '已校验轻量界面热更新 ' + hfVer + hfNote + '（无需重装，1 秒刷新即可生效）。', [
              { label: '立即刷新生效', primary: true, onClick: function () {
                clearBanner('hub-hot-ui');
                if (API.has('hub', 'reloadUi')) {
                  API.hub.reloadUi().catch(function (e) { reportError(e, '应用界面热更新失败'); });
                } else {
                  location.reload();
                }
              } },
              { label: '下次启动生效', onClick: function () { clearBanner('hub-hot-ui'); } }
            ]);
          }
        }).catch(function () {
          // 静默失败，不影响主流程
        }).finally(function () {
          if (!signal.aborted) state.hub.applyingHotfix = false;
        });
      }
      if (res.hasUpdate || rollback) {
        var mustUpgrade = !!res.forceUpgrade || rollback;
        if (mustUpgrade || !o.silent || state.hub.dismissedUpdateVersion !== String(res.latestVersion || '')) {
          var bannerMsg = rollback
            ? ('【重要公告】当前版本 v' + res.currentVersion + ' 已撤回，建议立即切换回稳定版 v' + res.latestVersion + (hasRec ? '（支持应用内一键回退）。' : '（请前往 GitHub Releases 下载稳定版安装包）。'))
            : (mustUpgrade
              ? ('【重要更新】当前版本 v' + res.currentVersion + ' 已停止旧版在线支持，强烈建议升级至 v' + res.latestVersion + (hasRec ? '（支持应用内一键升级）。' : '（请前往 GitHub Releases 下载最新安装包）。'))
              : (hasRec
                ? ('发现新版本 v' + res.latestVersion + '（当前 v' + res.currentVersion + '），' + (autoInstall ? '可直接更新。' : '可前往设置页下载。'))
                : (isAppImagePkg
                  ? ('发现新版本 v' + res.latestVersion + '（当前 v' + res.currentVersion + '），AppImage 版请前往 GitHub Releases 下载更新。')
                  : ('发现新版本 v' + res.latestVersion + '（当前 v' + res.currentVersion + '），请前往设置页或 GitHub Releases 下载更新。'))));
          var bannerBtns = [
            { label: rollback ? '立即前往回退' : (mustUpgrade ? '立即前往升级' : (hasRec ? '查看更新' : '查看更新说明')), primary: !autoInstall && (hasRec || mustUpgrade), onClick: function () {
              if (!mustUpgrade) clearBanner('hub-update');
              openUpdateSettings();
            } }
          ];
          if (autoInstall) {
            bannerBtns.unshift({ label: rollback ? '立即回退' : '立即更新', primary: true, onClick: function () {
              clearBanner('hub-update');
              openUpdateSettings();
              downloadHubUpdate(true);
            } });
          }
          if (!hasRec && (API.has('hub', 'openReleasePage') || API.has('hub', 'openExternalUrl'))) {
            bannerBtns.unshift({
              label: isAppImagePkg ? '前往 GitHub 下载 AppImage' : '前往 GitHub 下载',
              primary: true,
              onClick: function () {
                if (!mustUpgrade) clearBanner('hub-update');
                openCurrentRelease();
              }
            });
          }
          if (!mustUpgrade) {
            bannerBtns.push({ label: '稍后再说', onClick: function () {
              state.hub.dismissedUpdateVersion = String(res.latestVersion || '');
              clearBanner('hub-update');
            } });
          }
          banner('hub-update', mustUpgrade ? 'warn' : 'info', bannerMsg, bannerBtns);
        }
      } else if (!o.silent) {
        toast('ok', '当前已是最新版本 v' + res.currentVersion);
      }
      // 独立实时顶部公告（支持网页管理台单独随时下发，不依赖发版）
      var liveBanner = (res && res.liveBanner && res.liveBanner.enabled && res.liveBanner.text)
        ? res.liveBanner
        : (res && res.notice ? { id: 'notice:' + String(res.notice).slice(0, 64), level: 'info', text: String(res.notice), dismissible: true } : null);
      if (liveBanner && liveBanner.text) {
        var bId = String(liveBanner.id || liveBanner.text).slice(0, 80);
        var dismissedB = '';
        try { dismissedB = localStorage.getItem('qk-dismissed-banner-id') || ''; } catch (_) {}
        if (liveBanner.dismissible === false || dismissedB !== bId) {
          var bActs = [];
          if (liveBanner.ctaLabel && (liveBanner.ctaAction === 'update' || (typeof liveBanner.ctaUrl === 'string' && /^https:\/\//i.test(liveBanner.ctaUrl)))) {
            bActs.push({
              label: String(liveBanner.ctaLabel).slice(0, 24),
              primary: true,
              onClick: function () { openAnnouncementLink(liveBanner.ctaUrl, liveBanner.ctaAction); }
            });
          }
          if (liveBanner.dismissible !== false) {
            bActs.push({
              label: '我知道了',
              onClick: function () {
                try { localStorage.setItem('qk-dismissed-banner-id', bId); } catch (_) {}
                clearBanner('hub-live-banner');
              }
            });
          }
          banner('hub-live-banner', liveBanner.level === 'error' ? 'error' : (liveBanner.level === 'warn' ? 'warn' : 'info'), '公告：' + String(liveBanner.text), bActs);
        }
      } else {
        clearBanner('hub-live-banner');
      }
      // 独立弹窗提示（网页管理台可单独发送或关闭；按 popup.id 去重避免反复打扰）
      if (res && res.popup && res.popup.enabled && (res.popup.title || res.popup.body)) {
        showServerAnnouncementPopup(res.popup);
      }
      return res;
    } catch (err) {
      if (signal.aborted) return null;
      if (!o.silent) {
        if (el.hubUpdateSummary) el.hubUpdateSummary.textContent = err && err.message ? err.message : '检查更新失败（海外服务器如连接不畅可尝试开梯子重试）';
        toast('warn', err && err.message ? err.message : '连接海外更新服务器失败，如有梯子可开启后重试');
      }
      return null;
    } finally {
      if (!signal.aborted) {
        finishHubPollAttempt(hubUpdatePoll, startedAt, succeeded);
        state.hub.checking = false;
        renderHubSettings();
      }
    }
  }

  function handleHubUpdateProgress(prog) {
    if (!prog || !el.hubDlProgress) return;
    el.hubDlProgress.hidden = false;
    var pct = Math.max(0, Math.min(100, Number(prog.percent) || 0));
    if (el.hubDlFill) el.hubDlFill.style.width = pct + '%';
    if (el.hubDlLabel) {
      if (prog.phase === 'done') {
        el.hubDlLabel.textContent = '下载完成并已通过 SHA-256 完整性校验：' + (prog.filename || '');
      } else {
        var totalStr = prog.total > 0 ? (' / ' + fmtBytes(prog.total)) : '';
        el.hubDlLabel.textContent = '正在直链下载 ' + (prog.filename || '') + '：' + fmtBytes(prog.downloaded || 0) + totalStr + ' (' + pct + '%)';
      }
    }
  }

  async function downloadHubUpdate(install) {
    if (!hubBridgeReady() || !state.settings.serverOptIn || state.hub.downloading || state.hub.installing) return;
    var info = state.hub.latest;
    var assetKey = info && info.recommendedAssetKey ? info.recommendedAssetKey : undefined;
    state.hub.downloading = true;
    state.hub.downloadedPath = '';
    renderHubUpdateResult(info);
    if (el.hubDlProgress) el.hubDlProgress.hidden = false;
    if (el.hubDlFill) el.hubDlFill.style.width = '4%';
    if (el.hubDlLabel) el.hubDlLabel.textContent = '正在下载安装包…';
    try {
      var res = await API.hub.downloadUpdate({
        assetKey: assetKey,
        localDir: install ? undefined : (state.settings.downloadDir || undefined),
        managed: install === true
      });
      if (signal.aborted) return;
      state.hub.downloadedPath = res && res.path ? String(res.path) : '';
      state.hub.downloadedVersion = (res && res.version) ? String(res.version) : (info && info.latestVersion ? String(info.latestVersion) : '');
      if (install && state.hub.downloadedPath) {
        await installHubUpdate(true);
        if (signal.aborted) return;
      } else {
        toast('ok', '更新包已下载并通过 SHA-256 校验：' + ((res && res.filename) || ''));
      }
      renderHubUpdateResult(state.hub.latest || info);
    } catch (err) {
      if (signal.aborted) return;
      if (el.hubDlLabel) el.hubDlLabel.textContent = err && err.message ? err.message : '下载更新包失败';
      toast('warn', err && err.message ? err.message : '直链下载更新包失败');
    } finally {
      if (!signal.aborted) {
        state.hub.downloading = false;
        renderHubUpdateResult(state.hub.latest || info);
      }
    }
  }

  async function installHubUpdate(silent) {
    if (!state.hub.downloadedPath || state.hub.installing) return;
    state.hub.installing = true;
    renderHubUpdateResult(state.hub.latest);
    try {
      if (silent && el.hubDlLabel) el.hubDlLabel.textContent = '正在安装更新。若系统要求授权，请在系统提示中确认。';
      if (API.has('hub', 'installUpdate')) {
        var result = await API.hub.installUpdate({ path: state.hub.downloadedPath, silent: silent === true });
        if (signal.aborted) return;
        if (result && result.message) {
          if (el.hubDlLabel) el.hubDlLabel.textContent = result.message;
          toast('ok', result.message);
        }
      } else {
        await API.dialog.openPath(state.hub.downloadedPath);
      }
    } catch (error) {
      if (signal.aborted) return;
      if (el.hubDlLabel) el.hubDlLabel.textContent = error && error.message ? error.message : '启动更新失败';
      reportError(error, '启动更新失败');
    } finally {
      if (!signal.aborted) {
        state.hub.installing = false;
        renderHubUpdateResult(state.hub.latest);
        renderHubSettings();
      }
    }
  }

  var lastAppMetricsSentAt = 0;

  function hasPendingAppMetrics() {
    var b = state.betaMetrics || {};
    var s = state.shareMetrics || {};
    return (b.qrLoginAttempts || 0) > 0 || (b.qrLoginOk || 0) > 0 || (b.channelSwitches || 0) > 0
      || (b.couponChecks || 0) > 0 || (b.couponConsumes || 0) > 0
      || (s.shareParseOk || 0) > 0 || (s.shareParseErr || 0) > 0
      || (s.shareSaveOk || 0) > 0 || (s.shareDirectDlOk || 0) > 0
      || (s.clipboardAutoDetect || 0) > 0;
  }

  async function sendHubTelemetry(eventType) {
    if (!hubBridgeReady() || !state.settings.serverOptIn || !state.settings.telemetryOptIn) return;
    try {
      var list = state.transfers || [];
      var dlSpeeds = [];
      var ulSpeeds = [];
      var dlTasks = 0;
      var ulTasks = 0;
      for (var i = 0; i < list.length; i++) {
        var t = list[i];
        if (t.kind === 'upload') {
          ulTasks += 1;
          if (t.speed > 0) ulSpeeds.push(Number(t.speed));
        } else {
          dlTasks += 1;
          if (t.speed > 0) dlSpeeds.push(Number(t.speed));
        }
      }
      var avg = function (arr) { return arr.length ? Math.round(arr.reduce(function (a, b) { return a + b; }, 0) / arr.length) : undefined; };
      var peak = function (arr) { return arr.length ? Math.round(Math.max.apply(null, arr)) : undefined; };
      var memMb;
      if (typeof performance !== 'undefined' && performance.memory && performance.memory.usedJSHeapSize) {
        memMb = Math.round(performance.memory.usedJSHeapSize / (1024 * 1024));
      }
      var screenBucket = '1080p';
      try {
        var sw = (window.screen && window.screen.width) || window.innerWidth || 0;
        if (sw >= 3200) screenBucket = '4k';
        else if (sw >= 2200) screenBucket = '2k';
        else if (sw > 0 && sw < 1400) screenBucket = '<=720p';
      } catch (_) {}
      var sentBeta = {
        qrLoginAttempts: Number(state.betaMetrics.qrLoginAttempts) || 0,
        qrLoginOk: Number(state.betaMetrics.qrLoginOk) || 0,
        channelSwitches: Number(state.betaMetrics.channelSwitches) || 0,
        couponChecks: Number(state.betaMetrics.couponChecks) || 0,
        couponConsumes: Number(state.betaMetrics.couponConsumes) || 0
      };
      var sentShare = {
        shareParseOk: Number(state.shareMetrics.shareParseOk) || 0,
        shareParseErr: Number(state.shareMetrics.shareParseErr) || 0,
        shareSaveOk: Number(state.shareMetrics.shareSaveOk) || 0,
        shareDirectDlOk: Number(state.shareMetrics.shareDirectDlOk) || 0,
        clipboardAutoDetect: Number(state.shareMetrics.clipboardAutoDetect) || 0
      };
      await API.hub.sendTelemetry({
        eventType: eventType || 'heartbeat',
        avgDlBps: avg(dlSpeeds),
        peakDlBps: peak(dlSpeeds),
        avgUlBps: avg(ulSpeeds),
        peakUlBps: peak(ulSpeeds),
        dlTasks: dlTasks || undefined,
        ulTasks: ulTasks || undefined,
        memMb: memMb,
        appMetrics: {
          theme: state.settings.theme === 'dark' ? 'dark' : 'light',
          viewMode: state.settings.viewMode === 'grid' ? 'grid' : 'list',
          downloadStrategy: state.settings.downloadStrategy || 'auto',
          downloadChannel: state.settings.downloadChannel || 'standard',
          downloadParallel: Number(state.settings.downloadParallel) || 16,
          downloadConcurrency: Number(state.settings.downloadConcurrency) || 2,
          uploadPartConcurrency: Number(state.settings.uploadPartConcurrency) || 4,
          qrLoginAttempts: sentBeta.qrLoginAttempts,
          qrLoginOk: sentBeta.qrLoginOk,
          channelSwitches: sentBeta.channelSwitches,
          couponChecks: sentBeta.couponChecks,
          couponConsumes: sentBeta.couponConsumes,
          floatingBall: !!state.settings.floatingTransferBall,
          floatingUnarchive: !!state.settings.floatingUnarchiveWindow,
          aiBeta: !!state.settings.aiBetaEnabled,
          clipboardShareDetect: state.settings.clipboardShareDetect !== false,
          shareParseOk: sentShare.shareParseOk,
          shareParseErr: sentShare.shareParseErr,
          shareSaveOk: sentShare.shareSaveOk,
          shareDirectDlOk: sentShare.shareDirectDlOk,
          clipboardAutoDetect: sentShare.clipboardAutoDetect,
          screenBucket: screenBucket
        }
      });
      if (!signal.aborted) {
        state.hub.telemetrySent = true;
        lastAppMetricsSentAt = Date.now();
        Object.keys(sentBeta).forEach(function (k) {
          state.betaMetrics[k] = Math.max(0, (Number(state.betaMetrics[k]) || 0) - sentBeta[k]);
        });
        Object.keys(sentShare).forEach(function (k) {
          state.shareMetrics[k] = Math.max(0, (Number(state.shareMetrics[k]) || 0) - sentShare[k]);
        });
      }
    } catch (_) {
      // 静默失败：海外服务器不可达绝不打扰用户
    }
  }

  function flushPendingTelemetry(minIntervalMs) {
    if (!hubBridgeReady() || !state.settings.serverOptIn || !state.settings.telemetryOptIn || !state.hub.telemetrySent) return;
    if (!hasPendingAppMetrics()) return;
    var waitMs = typeof minIntervalMs === 'number' && minIntervalMs >= 0 ? minIntervalMs : 60000;
    if (Date.now() - lastAppMetricsSentAt < waitMs) return;
    return sendHubTelemetry('heartbeat');
  }

  function collectActiveTransfersForFeedback() {
    return (state.transfers || []).filter(function (t) {
      return t && (t.status === 'running' || t.status === 'pending');
    }).slice(0, 6).map(function (t) {
      return {
        kind: t.kind,
        sizeBytes: Number(t.size) || 0,
        transferredBytes: Number(t.transferred) || 0,
        speedBps: Number(t.speed) || 0
      };
    });
  }

  async function submitFeedbackForm() {
    if (!hubBridgeReady() || !state.settings.serverOptIn || state.hub.submittingFeedback) return;
    var msg = el.fbMessage ? el.fbMessage.value.trim() : '';
    if (msg.length < 2) {
      toast('warn', '请至少输入 2 个字的反馈内容');
      if (el.fbMessage) el.fbMessage.focus();
      return;
    }
    state.hub.submittingFeedback = true;
    renderFeedbackView();
    if (el.fbStatus) { el.fbStatus.textContent = '正在加密并发送到作者服务器…'; el.fbStatus.dataset.level = ''; }
    try {
      var res = await API.hub.submitFeedback({
        category: el.fbCategory ? el.fbCategory.value : 'other',
        message: msg,
        contact: el.fbContact ? el.fbContact.value.trim() : '',
        includeLogs: !!(el.fbIncludeLogs && el.fbIncludeLogs.checked),
        activeTransfers: collectActiveTransfersForFeedback()
      });
      if (signal.aborted) return;
      if (el.fbMessage) el.fbMessage.value = '';
      var tip = '已加密送达作者控制台' + (res && res.id ? '（编号 #' + res.id + '）' : '') + '，可在下方随时查看进度与回复！';
      if (el.fbStatus) { el.fbStatus.textContent = tip; el.fbStatus.dataset.level = 'ok'; }
      toast('ok', tip);
      loadMyFeedback({ silent: true });
    } catch (err) {
      if (signal.aborted) return;
      var emsg = err && err.message ? err.message : '发送反馈失败（海外服务器如连接不畅可尝试开梯子）';
      if (el.fbStatus) { el.fbStatus.textContent = emsg; el.fbStatus.dataset.level = 'error'; }
      toast('warn', emsg);
    } finally {
      if (!signal.aborted) {
        state.hub.submittingFeedback = false;
        renderFeedbackView();
      }
    }
  }

  function showServerAnnouncementPopup(popup) {
    if (!popup || !popup.enabled) return;
    var pid = String(popup.id || popup.updatedAt || popup.title || 'popup').slice(0, 80);
    var dismissed = '';
    try { dismissed = localStorage.getItem('qk-dismissed-popup-id') || ''; } catch (_) {}
    if (popup.dismissible !== false && dismissed === pid) return;
    if (state.hub.shownPopupId === pid) return;
    if (hasActiveOverlay()) return;
    state.hub.shownPopupId = pid;
    openOverlay(function (ui) {
      var level = popup.level === 'error' ? 'error' : (popup.level === 'warn' ? 'warn' : 'info');
      var head = h('div', 'dlg-head');
      head.appendChild(icon(level === 'error' ? 'error' : (level === 'warn' ? 'warn' : 'info'), 'dlg-ic'));
      head.appendChild(h('h3', 'dlg-title', String(popup.title || '重要通知')));
      ui.panel.appendChild(head);

      var body = h('div', 'dlg-body');
      var badge = h('div', 'announce-popup-badge ' + level, level === 'error' ? '重要提醒' : (level === 'warn' ? '升级 / 维护提醒' : '官方通知'));
      body.appendChild(badge);
      body.appendChild(h('div', 'announce-popup-body', String(popup.body || '')));
      ui.panel.appendChild(body);

      var foot = h('div', 'dlg-foot');
      if (popup.ctaLabel && (popup.ctaAction === 'update' || (typeof popup.ctaUrl === 'string' && /^https:\/\//i.test(popup.ctaUrl)))) {
        var ctaBtn = h('button', 'btn btn-primary', String(popup.ctaLabel).slice(0, 28));
        ctaBtn.type = 'button';
        ctaBtn.addEventListener('click', function () {
          if (popup.dismissible !== false) {
            try { localStorage.setItem('qk-dismissed-popup-id', pid); } catch (_) {}
          }
          ui.close(true);
          openAnnouncementLink(popup.ctaUrl, popup.ctaAction);
        });
        foot.appendChild(ctaBtn);
      }
      var okBtn = h('button', popup.ctaLabel ? 'btn' : 'btn btn-primary', '我知道了');
      okBtn.type = 'button';
      okBtn.addEventListener('click', function () {
        if (popup.dismissible !== false) {
          try { localStorage.setItem('qk-dismissed-popup-id', pid); } catch (_) {}
        }
        ui.close(false);
      });
      foot.appendChild(okBtn);
      ui.panel.appendChild(foot);
    });
  }

  var offProgress = API.hub.onUpdateProgress(handleHubUpdateProgress);
  return {
    checkHubUpdate: checkHubUpdate,
    downloadHubUpdate: downloadHubUpdate,
    installHubUpdate: installHubUpdate,
    loadMyFeedback: loadMyFeedback,
    renderFeedbackHistory: renderFeedbackHistory,
    sendHubTelemetry: sendHubTelemetry,
    flushPendingTelemetry: flushPendingTelemetry,
    submitFeedbackForm: submitFeedbackForm,
    updateFeedbackUnreadBadge: updateFeedbackUnreadBadge,
    pendingCheck: function () { return hubUpdateRequest; },
    clearDrafts: function () { feedbackReplyDrafts.clear(); },
    dispose: offProgress
  };
};
