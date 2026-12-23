'use strict';
/**
 * src/renderer/app.js —— 视图层（纯原生 DOM，无框架）
 *
 * 依赖：window.QKAPI（api.js 提供），绝不直接访问 window.qk。
 * 只负责渲染与交互；所有网络/磁盘操作都交给桥接层。
 */

(function () {
  var API = window.QKAPI;

  /* ================================================================== *
   * 常量与状态
   * ================================================================== */

  var PAGE_SIZE = 100;
  var VIRTUAL_OVERSCAN = 8;      // 只挂载可见行及前后缓冲行
  var ROOT_FID = '0';
  var TASK_POLL_MS = 600;
  var TASK_POLL_MAX = 40;       // 最多轮询 40 次（约 24s）
  var DIR_CACHE_TTL = 45000;    // 目录 SWR 内存缓存 45 秒
  var DIR_CACHE_MAX = 30;       // 最多缓存 30 个目录
  var AUTO_REFRESH_MS = 60000;  // 文件列表每 60 秒后台静默刷新
  var QUOTA_REFRESH_MS = 90000; // 账号状态与剩余空间每 90 秒（1~2 分钟）后台同步一次
  var BULK_REFRESH_MS = 15000;  // 传输任务 >= 10 个时按 15 秒节流刷新
  var HUB_POLL_MS = 15 * 60 * 1000; // 开启作者服务器后每 15 分钟静默检测更新与作者新回复
  var HUB_POLL_TICK_MS = 30 * 1000;
  var DEFAULT_SORT = 'file_type:asc,updated_at:desc';

  var STATUS_TEXT = {
    pending: '等待中', running: '进行中', paused: '已暂停',
    error: '失败', done: '已完成', canceled: '已取消'
  };

  var state = {
    view: 'files',                 // files | recycle | transfers | chat | settings | feedback
    fid: ROOT_FID,                 // 当前目录
    crumbs: [{ fid: ROOT_FID, name: '全部文件' }],
    history: [],                   // 前进/后退导航栈
    historyIndex: -1,
    mode: 'browse',                // browse | search
    keyword: '',
    category: '',
    filter: 'all',                 // all | dir | image | video | doc | audio | archive
    sortBy: DEFAULT_SORT,
    viewMode: 'list',              // list | grid
    inspectorOpen: false,
    inspectorFid: '',
    focusIndex: -1,
    items: [],                     // 已加载的条目（按顺序）
    itemMap: Object.create(null),                   // fid -> FileItem
    page: 0,
    hasMore: false,
    total: -1,
    loading: false,
    loadedOnce: false,
    selected: new Set(),
    lastIndex: -1,
    account: null,
    quota: null,
    appInfo: null,
    settings: {
      downloadDir: '',
      askDownloadDir: false,
      uploadConcurrency: 3,
      downloadConcurrency: 2,
      downloadParallel: 16,
      downloadStrategy: 'auto',
      downloadChannel: 'standard',
      backgroundMetadataTimeoutSeconds: 10,
      uploadPartConcurrency: 4,
      theme: 'light',
      aiBetaEnabled: false,
      serverOptIn: false,
      telemetryOptIn: false,
      updateChannel: 'stable',
      announcementTargeting: false,
      serverPrompted: false,
      tutorialSeen: false,
      clipboardShareDetect: false,
      shareLinksEnabled: false,
      cloudArchiveEnabled: false,
      featurePreset: 'minimal',
      featuresConfigured: true,
      featureRevision: 0,
      viewMode: 'list',
      sortBy: DEFAULT_SORT
    },
    searchOrigin: null,
    silentLoading: false,
    hub: {
      config: null,
      checking: false,
      downloading: false,
      latest: null,
      downloadedPath: '',
      submittingFeedback: false,
      telemetrySent: false,
      feedbackItems: [],
      feedbackLoading: false,
      feedbackLoaded: false,
      feedbackHasMore: false,
      feedbackTotal: 0,
      feedbackNextCursor: null,
      feedbackError: '',
      replyingId: null,
      unreadReplies: 0,
      dismissedUpdateVersion: '',
      dismissedNotice: ''
    },
    transfers: [],
    transfersLoaded: false,
    transferFilter: 'all',
    transferQuery: '',
    transfersDirty: false,
    transferSummary: null,
    shareMetrics: {
      shareParseOk: 0,
      shareParseErr: 0,
      shareSaveOk: 0,
      shareDirectDlOk: 0,
      clipboardAutoDetect: 0
    },
    betaMetrics: {
      qrLoginAttempts: 0,
      qrLoginOk: 0,
      channelSwitches: 0,
      couponChecks: 0,
      couponConsumes: 0
    },
    recycle: {
      items: [],
      selected: new Set(),
      page: 0,
      hasMore: false,
      total: 0,
      loading: false,
      loadedOnce: false,
      error: ''
    },
    expired: false,
    uploading: false,
    agent: null,
    chat: null
  };

  var el = {};
  var rowMap = new Map();          // fid -> row element (currently mounted)
  var rowPool = [];                // 离屏行节点复用池（减少快速滚动 GC）
  var transferMap = new Map();     // id  -> element
  var transferSigs = new Map();    // id  -> last render signature
  var dirCache = new Map();        // cacheKey -> { items, total, page, hasMore, ts }
  var dirDetailCache = new Map();  // fid -> { size, items, finished, ts }
  var dirDetailInflight = new Map(); // fid -> Promise
  var scrollPosMap = new Map();    // fid -> scrollTop
  var recentToasts = new Map();    // key -> timestamp (去重)
  var unsubs = [];
  var toastSeq = 0;
  var listSeq = 0;
  var recycleSeq = 0;
  var bulkDockTimer = null;
  var deferBulkDockOnce = false;
  var listVersion = 0;
  var lastRenderKey = '';
  var cachedRowHeight = 46;
  var listFrame = null;
  var transferSeq = 0;
  var transferRevision = null;
  var transferCache = new Map();
  var transferRefresh = null;
  var transferRefreshAgain = false;
  var transferSyncSupported = true;
  var transferSelected = new Set();
  var transferPage = 1;
  var TRANSFER_PAGE_SIZE = 120;
  var prevTaskStatus = new Map();  // id -> previous status (驱动下载/上传完成自动刷新)
  var autoRefreshTimer = null;
  var quotaRefreshTimer = null;
  var hubPollTimer = null;
  var hubStartupTimer = null;
  var hubUpdatePoll = { nextAt: 0, failures: 0 };
  var hubFeedbackPoll = { nextAt: 0, failures: 0 };
  var lastQuotaAttemptAt = 0;
  var quotaRefresh = null;
  var profileRefresh = null;
  var quotaRefreshTicks = 0;
  var uploadQuotaTimer = null;
  var uploadQuotaDue = false;
  var transferRefreshTimer = null;
  var transferRefreshLastAt = 0;
  var transferBatchWasBulk = false;
  var pendingFilesRefresh = false;
  var pendingRecycleRefresh = false;
  var pendingRecycleTimer = null;
  var crumbEllipsisBtn = null;
  var topSpacer = null;
  var bottomSpacer = null;
  var inspectorSeq = 0;
  var shareTaskOrigin = new Map();
  var activeUnarchivePolls = new Map();

  function $(id) { return document.getElementById(id); }

  function isWebRuntime() {
    return !!(API && API.runtime === 'web');
  }

  function sanitizeDownloadSize(item) {
    if (!item || item.sizeKnown === false) return null;
    if (typeof item.size !== 'number' || !isFinite(item.size) || item.size < 0) return null;
    return Math.floor(item.size);
  }

  function trimMapLimit(map, limit) {
    while (map.size > limit) {
      var oldestKey = map.keys().next().value;
      if (oldestKey === undefined) break;
      map.delete(oldestKey);
    }
  }

  /* ================================================================== *
   * 工具函数
   * ================================================================== */

  function h(tag, cls, text) {
    var n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text !== undefined && text !== null) n.textContent = text;
    return n;
  }

  function icon(name, cls) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('class', 'ic' + (cls ? ' ' + cls : ''));
    svg.setAttribute('aria-hidden', 'true');
    var use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#i-' + name);
    svg.appendChild(use);
    return svg;
  }

  function pad2(n) { return String(n).length < 2 ? '0' + n : String(n); }

  function fmtSize(bytes) {
    if (bytes === null || bytes === undefined || bytes === '') return '—';
    var b = Number(bytes);
    if (!isFinite(b) || b < 0) return '—';
    if (b === 0) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB', 'TB', 'PB'];
    var i = 0;
    while (b >= 1024 && i < units.length - 1) { b /= 1024; i += 1; }
    var v = i === 0 ? b : b.toFixed(b >= 100 ? 0 : (b >= 10 ? 1 : 2));
    return v + ' ' + units[i];
  }

  function fmtTime(ts) {
    var t = Number(ts);
    if (!isFinite(t) || t <= 0) return '—';
    var d = new Date(t);
    return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()) +
      ' ' + pad2(d.getHours()) + ':' + pad2(d.getMinutes());
  }

  function fmtSpeed(bps) {
    var v = Number(bps);
    if (!isFinite(v) || v <= 0) return '';
    return fmtSize(v) + '/s';
  }

  function fmtEta(sec) {
    var s = Number(sec);
    if (!isFinite(s) || s < 0) return '';
    if (s < 60) return '剩余 ' + Math.max(1, Math.round(s)) + ' 秒';
    if (s < 3600) return '剩余 ' + Math.round(s / 60) + ' 分钟';
    return '剩余 ' + (s / 3600).toFixed(1) + ' 小时';
  }

  /** 根据扩展名/分类选择图标。分类见契约：1 视频 2 图片 3 文档 4 音频 5 压缩包。 */
  function iconFor(item) {
    if (item.dir) return 'folder';
    var ext = String(item.ext || (String(item.name || '').includes('.') && String(item.name).split('.').pop()) || '').toLowerCase();
    if (['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'svg', 'heic', 'tiff', 'avif'].indexOf(ext) >= 0) return 'file-image';
    if (['mp4', 'mkv', 'avi', 'mov', 'wmv', 'flv', 'webm', 'm4v'].indexOf(ext) >= 0) return 'file-video';
    if (ext === 'ts' && item.category === 1) return 'file-video';
    if (['mp3', 'flac', 'wav', 'aac', 'ogg', 'm4a', 'wma', 'oga'].indexOf(ext) >= 0) return 'file-audio';
    if (['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz', 'iso'].indexOf(ext) >= 0) return 'file-archive';
    if (['js', 'ts', 'json', 'html', 'css', 'py', 'java', 'go', 'c', 'cpp', 'cs', 'sh', 'xml', 'yml', 'yaml', 'sql'].indexOf(ext) >= 0) return 'file-code';
    if (['txt', 'md', 'doc', 'docx', 'pdf', 'xls', 'xlsx', 'ppt', 'pptx', 'csv', 'rtf'].indexOf(ext) >= 0) return 'file-doc';
    if (item.category === 1) return 'file-video';
    if (item.category === 2) return 'file-image';
    if (item.category === 3) return 'file-doc';
    if (item.category === 4) return 'file-audio';
    if (item.category === 5) return 'file-archive';
    return 'file';
  }

  function catClass(item) {
    if (item.dir) return 'cat-dir';
    var ic = iconFor(item);
    return 'cat-' + ic.replace('file-', '') || 'cat-other';
  }

  function itemFilterKey(item) {
    if (!item) return 'other';
    if (item.dir) return 'dir';
    var ic = iconFor(item);
    if (ic === 'file-image') return 'image';
    if (ic === 'file-video') return 'video';
    if (ic === 'file-audio') return 'audio';
    if (ic === 'file-archive') return 'archive';
    if (ic === 'file-doc' || ic === 'file-code') return 'doc';
    return 'other';
  }

  // Replace on reset, append incrementally, invalidate on an in-place rename.
  // A selection, focus change or scroll never rebuilds the category index.
  var fileIndex = null;
  function displayItems() {
    var source = state.items;
    if (!fileIndex || fileIndex.source !== source || fileIndex.length > source.length) {
      fileIndex = { source: source, length: 0, dirs: 0, buckets: new Map() };
    }
    var index = fileIndex;
    for (var i = index.length; i < source.length; i++) {
      var item = source[i];
      var key = itemFilterKey(item);
      if (key === 'dir') index.dirs++;
      if (!index.buckets.has(key)) index.buckets.set(key, []);
      index.buckets.get(key).push(item);
    }
    index.length = source.length;
    return state.filter === 'all' ? source : index.buckets.get(state.filter) || [];
  }
  function matchesFilter(it) {
    return !!it && (state.filter === 'all' || itemFilterKey(it) === state.filter);
  }

  function needsLoginState() {
    if (!API.injected) return false;
    var a = state.account;
    return !!(state.expired || !a || !a.loggedIn || a.expired);
  }

  function hasActiveOverlay() {
    if (typeof document !== 'undefined' && document.querySelector && document.querySelector('dialog[open]')) {
      return true;
    }
    if (!el.overlayRoot) return false;
    var kids = el.overlayRoot.children || [];
    for (var i = 0; i < kids.length; i++) {
      if (kids[i] && kids[i].classList && !kids[i].classList.contains('overlay-out')) return true;
    }
    return false;
  }

  function canAcceptFileDrop() {
    return state.view === 'files' && state.mode === 'browse' && !hasActiveOverlay() && !needsLoginState();
  }

  if (typeof window !== 'undefined') {
    window.__qdlCanAcceptFileDrop = canAcceptFileDrop;
    window.__qdlCaptureDropTarget = function () {
      if (!canAcceptFileDrop()) return null;
      return { fid: state.fid, name: currentDirName(), generation: state.account.sessionGeneration };
    };
  }

  function copyViaTextarea(value) {
    try {
      var ta = document.createElement('textarea');
      ta.value = value;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      var ok = typeof document.execCommand === 'function' && document.execCommand('copy') === true;
      document.body.removeChild(ta);
      return ok;
    } catch (_) {
      return false;
    }
  }

  async function copyTextToClipboard(text) {
    var value = String(text || '');
    if (!value) return false;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(value);
        return true;
      }
    } catch (_) { /* fallback below */ }
    if (copyViaTextarea(value)) return true;
    try {
      if (API.has('clipboard', 'writeText')) {
        var res = await API.clipboard.writeText(value);
        if (res && res.ok) return true;
      }
    } catch (_) {}
    return false;
  }

  async function copyText(text, label) {
    var ok = await copyTextToClipboard(text);
    if (ok) {
      toast('ok', '已复制' + (label || '内容'));
    } else if (String(text || '')) {
      toast('warn', '无法写入剪贴板，请手动复制');
    }
    return ok;
  }

  function dirCacheKey(fid, sortBy) {
    var uid = (state.account && state.account.userId) ? String(state.account.userId) : 'anon';
    return uid + '|' + String(fid) + '|' + String(sortBy || state.sortBy || DEFAULT_SORT);
  }

  function getCachedDir(fid, sortBy) {
    var key = dirCacheKey(fid, sortBy);
    var entry = dirCache.get(key);
    if (!entry) return null;
    if (Date.now() - entry.ts > DIR_CACHE_TTL) {
      dirCache.delete(key);
      return null;
    }
    // LRU touch
    dirCache.delete(key);
    dirCache.set(key, entry);
    return entry;
  }

  function putCachedDir(fid, sortBy, data) {
    var key = dirCacheKey(fid, sortBy);
    if (dirCache.has(key)) dirCache.delete(key);
    while (dirCache.size >= DIR_CACHE_MAX) {
      var oldest = dirCache.keys().next().value;
      dirCache.delete(oldest);
    }
    dirCache.set(key, {
      items: data.items.slice(),
      total: data.total,
      page: data.page,
      hasMore: data.hasMore,
      ts: Date.now()
    });
  }

  function isArchiveItem(item) {
    if (!state.settings.cloudArchiveEnabled) return false;
    if (!item || item.dir) return false;
    var ext = String(item.ext || (String(item.name || '').includes('.') && String(item.name).split('.').pop()) || '').toLowerCase();
    if (!ext && item.name) {
      var dot = String(item.name).lastIndexOf('.');
      if (dot > 0 && dot < item.name.length - 1) ext = item.name.slice(dot + 1).toLowerCase();
    }
    if (['zip', 'rar', '7z', 'tar', 'gz', 'tgz', 'bz2', 'xz', 'cbz', 'cbr'].indexOf(ext) >= 0) return true;
    return item.category === 5;
  }

  function fmtDuration(sec) {
    var s = Math.round(Number(sec) || 0);
    if (!isFinite(s) || s <= 0) return '';
    var hPart = Math.floor(s / 3600);
    var mPart = Math.floor((s % 3600) / 60);
    var sPart = s % 60;
    return hPart > 0
      ? (hPart + ':' + pad2(mPart) + ':' + pad2(sPart))
      : (pad2(mPart) + ':' + pad2(sPart));
  }

  function fmtSource(src) {
    var raw = String(src || '').trim();
    if (!raw) return '';
    var map = {
      UPLOAD: '手动上传',
      SAVE_AS: '分享转存',
      SAVE_AS_ALL: '分享转存',
      UNARCHIVE: '云端解压',
      BACKUP: '自动备份',
      BACKUP_ALL: '自动备份',
      SAVE_TO: '网盘收藏',
      AUTO: '自动归档',
      PC: '桌面端上传',
      WEB: '网页端上传',
      ANDROID: 'Android 上传',
      IOS: 'iOS 上传'
    };
    return map[raw.toUpperCase()] || raw;
  }

  var STORAGE_SRC_META = {
    UPLOAD: { label: '手动上传', color: '#336DF4' },
    SAVE_AS_ALL: { label: '分享转存', color: '#199E63' },
    BACKUP_ALL: { label: '设备备份', color: '#E08B19' },
    UNARCHIVE: { label: '云端解压', color: '#7B61FF' },
    SAVE_TO: { label: '收藏与保存', color: '#0EA5E9' },
    AUTO: { label: '自动保存', color: '#14B8A6' },
    SECRET_SPACE: { label: '私密空间', color: '#EC4899' },
    SHARED_ALBUM: { label: '共享相册', color: '#F97316' },
    OTHER: { label: '其他文件', color: '#64748B' }
  };

  function invalidateDirCache(fid) {
    if (fid === undefined || fid === null) {
      dirCache.clear();
      dirDetailCache.clear();
      dirDetailInflight.clear();
      return;
    }
    var keyStr = String(fid);
    dirDetailCache.delete(keyStr);
    dirDetailInflight.delete(keyStr);
    var needle = '|' + keyStr + '|';
    Array.from(dirCache.keys()).forEach(function (k) {
      if (k.indexOf(needle) >= 0) dirCache.delete(k);
    });
  }

  /* ================================================================== *
   * toast
   * ================================================================== */

  function toast(level, message, ms, opts) {
    var noop = { update: function () {}, dismiss: function () {} };
    if (!message || !el.toasts) return noop;
    var lv = (level === 'warn' || level === 'error' || level === 'ok') ? level : 'info';
    var msgStr = String(message);
    var dedup = !(opts && opts.dedup === false);
    var dedupKey = lv + '|' + msgStr;
    var nowTs = Date.now();
    if (dedup && recentToasts.has(dedupKey) && nowTs - recentToasts.get(dedupKey) < 1200) return noop;
    if (dedup) {
      recentToasts.set(dedupKey, nowTs);
      if (recentToasts.size > 24) {
        recentToasts.forEach(function (t, k) { if (nowTs - t > 5000) recentToasts.delete(k); });
      }
    }

    if (el.toasts.childElementCount >= 3) {
      var oldest = el.toasts.firstChild;
      if (oldest && typeof oldest._cancelTimer === 'function') oldest._cancelTimer();
      el.toasts.removeChild(oldest);
    }
    var node = h('div', 'toast toast-' + lv);
    var icName = lv === 'error' ? 'error' : (lv === 'warn' ? 'warn' : (lv === 'ok' ? 'check' : 'info'));
    var titleText = lv === 'error' ? '出错了' : (lv === 'warn' ? '注意' : (lv === 'ok' ? '已完成' : '提示'));
    node.appendChild(icon(icName, 'toast-ic'));
    var body = h('div', 'toast-body');
    body.appendChild(h('div', 'toast-title', titleText));
    var msgEl = h('div', 'toast-msg', msgStr);
    body.appendChild(msgEl);
    node.appendChild(body);
    var close = h('button', 'toast-close');
    close.type = 'button';
    close.title = '关闭';
    close.appendChild(icon('close'));
    close.addEventListener('click', function () { remove(); });
    node.appendChild(close);
    el.toasts.appendChild(node);
    var id = ++toastSeq;
    node.dataset.toastId = String(id);
    var duration = ms || (lv === 'error' ? 5600 : 3000);
    var timer = setTimeout(remove, duration);
    node._cancelTimer = function () { clearTimeout(timer); };
    node.addEventListener('mouseenter', function () { clearTimeout(timer); });
    node.addEventListener('mouseleave', function () {
      clearTimeout(timer);
      timer = setTimeout(remove, 1500);
    });
    function remove() {
      clearTimeout(timer);
      if (!node.parentNode) return;
      node.classList.add('toast-out');
      setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 160);
    }
    return {
      update: function (nextMessage) {
        if (nextMessage && node.parentNode) {
          msgEl.textContent = String(nextMessage);
          clearTimeout(timer);
          timer = setTimeout(remove, duration);
        }
      },
      dismiss: function () {
        if (dedup) recentToasts.delete(dedupKey);
        remove();
      }
    };
  }

  function recordDiag(level, category, code, msg, extra) {
    try {
      if (API.injected && API.has('hub', 'recordEvent')) {
        var payload = {
          level: level || 'info',
          category: category || 'ui',
          code: code || undefined,
          msg: String(msg || '').slice(0, 280)
        };
        if (extra && typeof extra === 'object') {
          if (extra.httpStatus) payload.httpStatus = extra.httpStatus;
          if (extra.bizCode !== undefined && extra.bizCode !== null) payload.bizCode = extra.bizCode;
          if (extra.durationMs !== undefined && extra.durationMs !== null) payload.durationMs = extra.durationMs;
          if (extra.meta && typeof extra.meta === 'object') payload.meta = extra.meta;
        }
        API.hub.recordEvent(payload).catch(function () {});
      }
    } catch (_) {}
  }

  /** 将底层技术错误转译为用户易懂的中文原因与操作建议（保留原有明确中文提示，仅兜底生硬报错）。 */
  function friendlyErrorMessage(err, fallback) {
    var code = (err && err.code) ? String(err.code) : '';
    var rawMsg = (err && err.message) ? String(err.message).trim() : '';
    var biz = err && err.bizCode;
    var hasReadableZh = /[\u4e00-\u9fa5]{4,}/.test(rawMsg)
      && !/^(请求失败|操作失败|服务异常|未知错误|HTTP \d+|SERVER|NETWORK|TIMEOUT|LOCAL_IO|PARSE|CONFLICT)$/i.test(rawMsg);

    if (API.isNeedLogin(err) || code === 'NEED_LOGIN') {
      return '登录状态已失效，请重新登录';
    }
    if (biz === 15000 || (code === 'SERVER' && /15000/.test(rawMsg))) {
      return '夸克云端处理超时（该目录内容较多时可能出现），请稍后再试';
    }
    if (code === 'RATE_LIMIT') {
      return '操作稍微有点快，夸克服务器暂时限流，请等几秒再试';
    }
    if (code === 'NO_SPACE') {
      return '云盘剩余空间不足，请清理文件或清空回收站后再试';
    }
    if (code === 'ARCHIVE_DAMAGED') {
      return '这个压缩包可能已损坏，暂时无法在线解压';
    }
    if (code === 'ARCHIVE_NEED_PWD' || code === 'ARCHIVE_PASSWORD') {
      return '这个压缩包已加密，请输入解压密码后再试';
    }
    if (code === 'ARCHIVE_PWD_ERROR') {
      return '解压密码不对，请核对后重新输入';
    }
    if (code === 'ARCHIVE_TOO_LARGE' || code === 'ARCHIVE_LIMIT') {
      return '压缩包体积或解压次数已超出当前账号云解压上限';
    }
    if (code === 'ARCHIVE_UNSUPPORTED') {
      return '暂不支持在线云解压该压缩格式，建议下载到本地解压';
    }
    if (code === 'ARCHIVE_TOO_MANY_FILES') {
      return '压缩包内文件数量过多，超出了云端在线解压限制';
    }
    if (code === 'PROBE_TIMEOUT' || code === 'PROBE_CONNECT_TIMEOUT') {
      return '下载服务器未及时响应。可重试，若持续超时请检查网络或代理。';
    }
    if (code === 'STALL_TIMEOUT') {
      return '下载连接长时间没有收到数据，点击重试可继续下载';
    }
    if (code === 'LINK_EXPIRED') {
      return '下载链接已过期，点击重试即可重新获取继续下载';
    }
    if (code === 'ACCOUNT_MISMATCH') {
      return '该任务属于之前的登录会话或另一账号，重新登录后无法直接续传，请移除后重新创建任务';
    }
    if (code === 'CHECKPOINT_VERSION') {
      return '旧版断点记录不兼容，请取消该任务后重新下载（原文件已保留）';
    }
    if (code === 'SHARE_NEED_PASSCODE') {
      return '该分享已加密，请输入提取码';
    }
    if (code === 'SHARE_BAD_PASSCODE') {
      return '提取码不正确，请核对后重新输入';
    }
    if (code === 'SHARE_NOT_FOUND' || code === 'SHARE_EXPIRED') {
      return rawMsg || '该分享链接不存在或已失效';
    }
    if (code === 'SHARE_ILLEGAL' || code === 'SHARE_AUDITING' || code === 'SHARE_FORBIDDEN' || code === 'SHARE_READER_LIMIT') {
      if (code === 'SHARE_FORBIDDEN' && biz === 41020) {
        return '该分享限制免转存直接下载，建议先点击「保存到网盘…」后再下载';
      }
      return rawMsg || '当前分享暂不支持访问或转存';
    }
    if (code === 'SHARE_STOKEN_EXPIRED') {
      return '分享访问凭证已过期，请点击重新解析';
    }
    if (code === 'SHARE_DIRECT_FORBIDDEN') {
      return '该分享限制免转存直接下载，请点击「保存到网盘…」后再下载';
    }
    if (code === 'COMMIT_UNCERTAIN') {
      return '上次上传结果未确认，请先检查云盘目录是否已有该文件，再决定是否重新上传';
    }
    if (code === 'SIGNATURE_INVALID' || code === 'CHECKSUM_MISMATCH') {
      return '安装包完整性校验未通过，为保障安全已拦截，请稍后重试下载';
    }
    if (code === 'OPT_IN_REQUIRED') {
      return '当前未开启「连接作者服务器」，如需使用请在设置中手动开启';
    }
    if (hasReadableZh) return rawMsg;
    if (err && Number(err.httpStatus) === 426) return '当前版本已停止在线接口支持，请升级到最新版本后重试';
    if (code === 'TIMEOUT') return '网络请求超时，请检查网络连接或代理设置后再试';
    if (code === 'NETWORK') return '网络连接不稳定，请检查网络或代理后重试';
    if (code === 'LOCAL_IO') return '本地文件读写失败，请检查保存目录权限和磁盘剩余空间';
    if (code === 'PARSE') return '服务器返回的数据格式异常，请稍后重试';
    if (code === 'CONFLICT') return '目标位置已存在同名文件或状态已变化，请刷新后重试';
    if (code === 'NOT_FOUND') return '目标文件或文件夹已不存在，请刷新目录后重试';
    if (code === 'FORBIDDEN') return '当前操作没有权限，请检查账号权益或目录权限';
    if (code === 'SERVER') return '夸克云端服务暂时繁忙，请稍后再试';
    if (code === 'CONTENT_MISMATCH') return '文件内容校验不一致，原文件已保留，请重试';
    if (code === 'INVALID_ARG') return '输入的参数格式有误，请检查后重试';
    return rawMsg || fallback || '操作暂时未能完成，请稍后重试';
  }

  /** 统一错误上报：NEED_LOGIN 由 QKAPI.onNeedLogin 统一驱动提示条，这里只负责文案。 */
  function reportError(err, fallback) {
    var e = API.normalizeError(err, fallback);
    if (API.isNeedLogin(e)) {
      toast('error', '登录状态已失效，请重新登录');
      return e;
    }
    if (e.code !== 'ABORTED' && e.code !== 'OPT_IN_REQUIRED') {
      recordDiag(
        'error',
        'ui',
        e.code || 'UI_ERROR',
        (fallback ? fallback + ': ' : '') + (e.message || ''),
        {
          httpStatus: e.httpStatus,
          bizCode: e.bizCode,
          meta: { view: state.view, fallback: fallback || '' }
        }
      );
    }
    toast('error', friendlyErrorMessage(e, fallback));
    return e;
  }

  /* ================================================================== *
   * 顶部提示条
   * ================================================================== */

  function findBanner(key) {
    var target = String(key);
    var children = el.banners && el.banners.children ? el.banners.children : [];
    for (var i = 0; i < children.length; i++) {
      if (children[i] && children[i].getAttribute('data-banner') === target) return children[i];
    }
    return null;
  }

  function banner(key, level, text, actions) {
    var old = findBanner(key);
    if (old && old.parentNode) old.parentNode.removeChild(old);
    var node = h('div', 'banner banner-' + level);
    node.setAttribute('data-banner', String(key));
    node.appendChild(icon(level === 'error' ? 'error' : (level === 'warn' ? 'warn' : 'info'), 'banner-ic'));
    node.appendChild(h('div', 'banner-text', text));
    (actions || []).forEach(function (a) {
      var b = h('button', 'btn btn-sm ' + (a.primary ? 'btn-primary' : ''));
      b.type = 'button';
      b.textContent = a.label;
      var handler = typeof a.onClick === 'function' ? a.onClick : a.run;
      if (typeof handler === 'function') b.addEventListener('click', handler);
      node.appendChild(b);
    });
    var close = h('button', 'banner-close');
    close.type = 'button';
    close.title = '关闭';
    close.appendChild(icon('close'));
    close.addEventListener('click', function () { if (node.parentNode) node.parentNode.removeChild(node); });
    node.appendChild(close);
    el.banners.appendChild(node);
  }

  function clearBanner(key) {
    var old = findBanner(key);
    if (old && old.parentNode) old.parentNode.removeChild(old);
  }

  function showNoBridgeBanner(info) {
    banner('bridge', 'warn', '未注入桥接层（window.qk 不存在）：当前只能查看界面，文件与传输功能不可用。' +
      '请通过桌面端或 Web 服务打开应用后再试。', [
      { label: '重新检测', onClick: function () { location.reload(); } }
    ]);
  }

  function showExpiredBanner() {
    state.expired = true;
    renderAccount();
    banner('auth', 'error', '登录状态已失效，请重新登录', [
      {
        label: '重新登录', primary: true, onClick: function () {
          doQrLogin();
        }
      }
    ]);
  }

  function clearExpiredBanner() {
    state.expired = false;
    clearBanner('auth');
  }

  var loginViewGeneration = 0;
  async function doLogin() {
    // Focusing an existing login must not invalidate its pending success.
    var current = loginViewGeneration;
    try {
      var s = await API.auth.login();
      if (current !== loginViewGeneration || (s && s.loginPending)) return;
      loginViewGeneration += 1;
      invalidateDirCache();
      resetSessionViews();
      if (state.chat) state.chat.loaded = false;
      applyAccount(s);
      clearExpiredBanner();
      toast('ok', '登录成功');
      refreshQuota();
      if (state.view === 'files') reloadCurrent();
      else pendingFilesRefresh = true;
    } catch (err) {
      if (current !== loginViewGeneration) return;
      var e = API.normalizeError(err, '登录失败');
      if (e.code === 'ABORTED') return;
      if (e.code === 'TIMEOUT') {
        toast('warn', friendlyErrorMessage(e, '登录等待超时，请重新点击登录'));
      } else {
        reportError(err, '登录失败');
      }
    }
  }

  var qrOpen = false;
  async function doQrLogin() {
    if (qrOpen) return;
    var title = '扫码登录';
    if (!API.has('auth', 'qrStart') || !API.has('auth', 'qrPoll')) {
      return doLogin();
    }
    qrOpen = true;
    loginViewGeneration += 1;
    var qrResult = 'QR_CLOSED';
    recordDiag('info', 'auth', 'QR_OPEN');
    state.betaMetrics.qrLoginAttempts += 1;
    var closed = false;
    var timer = null;
    var activeToken = '';
    var activeFlowId = 0;
    var qrSeq = 0;
    var pollDeadline = 0;
    var consecutiveErrors = 0;

    await new Promise(function (resolve) {
      openOverlay(function (ui) {
        function stopPoll() {
          if (closed) return;
          qrOpen = false;
          recordDiag('info', 'auth', qrResult);
          closed = true;
          qrSeq += 1;
          if (timer) { clearTimeout(timer); timer = null; }
          if (activeToken && API.has('auth', 'qrCancel')) {
            var cancelArgs = { token: activeToken };
            if (activeFlowId > 0) cancelArgs.flowId = activeFlowId;
            API.auth.qrCancel(cancelArgs).catch(function () {});
          }
          activeToken = '';
          activeFlowId = 0;
        }
        ui.setResolve(function (v) { stopPoll(); resolve(v); });
        ui.panel.classList.add('dlg-qr');
        ui.panel.setAttribute('aria-label', title);
        var head = h('div', 'dlg-head');
        head.appendChild(icon('user', 'dlg-ic'));
        head.appendChild(h('h3', 'dlg-title', title));
        ui.panel.appendChild(head);

        var box = h('div', 'qr-modal-box');
        var svgWrap = h('div', 'qr-svg-wrap');
        svgWrap.textContent = '正在生成二维码…';
        var statusEl = h('div', 'qr-status-text', '请使用夸克扫码');
        statusEl.setAttribute('role', 'status');
        box.appendChild(svgWrap);
        box.appendChild(statusEl);
        box.appendChild(h('div', 'qr-status-text', '网盘与快传共用这次登录。'));
        ui.panel.appendChild(box);

        var foot = h('div', 'dlg-foot');
        var fallbackBtn = h('button', 'btn btn-sm btn-ghost', isWebRuntime() ? '使用 Cookie 手动登录' : '网页 / 短信登录');
        fallbackBtn.type = 'button';
        fallbackBtn.setAttribute('data-qr-fallback', '1');
        fallbackBtn.addEventListener('click', function () {
          qrResult = 'QR_SWITCH_WEB';
          ui.close(false);
          doLogin();
        });
        foot.appendChild(fallbackBtn);
        var refreshBtn = h('button', 'btn btn-sm', '刷新二维码');
        refreshBtn.type = 'button';
        var closeBtn = h('button', 'btn btn-sm btn-ghost', '关闭');
        closeBtn.type = 'button';
        closeBtn.addEventListener('click', function () { ui.close(false); });
        foot.appendChild(refreshBtn);
        foot.appendChild(closeBtn);
        ui.panel.appendChild(foot);

        function mountSvg(svgText) {
          svgWrap.textContent = '';
          var raw = String(svgText || '').trim();
          if (raw.indexOf('<svg') >= 0) {
            var img = document.createElement('img');
            img.alt = '登录二维码';
            img.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(raw);
            svgWrap.appendChild(img);
            return;
          }
          svgWrap.textContent = '二维码渲染失败，请点击刷新';
        }

        async function startQr() {
          qrResult = 'QR_CLOSED';
          var seq = ++qrSeq;
          var prevToken = activeToken;
          var prevFlowId = activeFlowId;
          activeToken = '';
          activeFlowId = 0;
          consecutiveErrors = 0;
          if (timer) { clearTimeout(timer); timer = null; }
          if (prevToken && API.has('auth', 'qrCancel')) {
            var cancelArgs = { token: prevToken };
            if (prevFlowId > 0) cancelArgs.flowId = prevFlowId;
            API.auth.qrCancel(cancelArgs).catch(function () {});
          }
          svgWrap.textContent = '正在生成二维码…';
          svgWrap.style.opacity = '';
          statusEl.style.color = '';
          statusEl.textContent = '正在连接夸克…';
          refreshBtn.disabled = true;
          try {
            var res = await API.auth.qrStart();
            if (closed || seq !== qrSeq) {
              if (res && res.token && API.has('auth', 'qrCancel')) API.auth.qrCancel({ token: res.token, flowId: res.flowId }).catch(function () {});
              return;
            }
            if (!res || !res.token || !res.qrSvg) throw new Error('未能生成二维码，请刷新');
            recordDiag('info', 'auth', 'QR_READY');
            var token = res && res.token ? String(res.token) : '';
            var flowId = res && typeof res.flowId === 'number' ? res.flowId : 0;
            var reqId = res && res.requestId ? String(res.requestId) : '';
            activeToken = token;
            activeFlowId = flowId;
            pollDeadline = Date.now() + ((Number(res && res.expiresInSec) || 180) * 1000);
            mountSvg(res && res.qrSvg ? res.qrSvg : '');
            statusEl.textContent = '请使用夸克 App 扫码并在手机上确认登录';
            refreshBtn.disabled = false;
            schedulePoll(seq, token, flowId, reqId, 2000);
          } catch (err) {
            if (closed || seq !== qrSeq) return;
            refreshBtn.disabled = false;
            statusEl.style.color = 'var(--danger, #e11d48)';
            qrResult = 'QR_START_FAILED';
            statusEl.textContent = friendlyErrorMessage(API.normalizeError(err, '获取二维码失败'), '获取二维码失败，请重试');
          }
        }

        function schedulePoll(seq, token, flowId, reqId, delayMs) {
          if (closed || seq !== qrSeq || !token) return;
          if (pollDeadline && Date.now() >= pollDeadline) {
            qrResult = 'QR_EXPIRED';
            svgWrap.style.opacity = '0.35';
            statusEl.textContent = '二维码已过期，请点击“刷新二维码”重新扫码';
            return;
          }
          timer = setTimeout(async function () {
            if (closed || seq !== qrSeq || !token) return;
            if (Date.now() >= pollDeadline) { schedulePoll(seq, token, flowId, reqId, 0); return; }
            try {
              var pollArgs = { token: token, requestId: reqId };
              if (flowId > 0) pollArgs.flowId = flowId;
              var p = await API.auth.qrPoll(pollArgs);
              if (closed || seq !== qrSeq) return;
              if (consecutiveErrors) statusEl.textContent = '请使用夸克 App 扫码并在手机上确认登录';
              consecutiveErrors = 0;
              if (p && p.state === 'canceled') { qrResult = 'QR_CANCELED'; statusEl.textContent = '扫码已取消，请刷新二维码'; svgWrap.style.opacity = '0.35'; return; }
              if (p && p.state === 'ok') {
                var acct = p.account || { loggedIn: true, expired: false };
                invalidateDirCache();
                resetSessionViews();
                if (state.chat) state.chat.loaded = false;
                applyAccount(acct);
                clearExpiredBanner();
                state.betaMetrics.qrLoginOk += 1;
                qrResult = 'QR_OK';
                activeToken = '';
                toast('ok', '登录成功');
                refreshQuota();
                if (state.view === 'files') reloadCurrent();
                else pendingFilesRefresh = true;
                if (state.view === 'recycle') loadRecycle({ reset: true });
                ui.close(true);
                return;
              }
              if (p && p.state === 'expired') {
                qrResult = 'QR_EXPIRED';
                svgWrap.style.opacity = '0.35';
                statusEl.textContent = '二维码已过期，请点击“刷新二维码”重新扫码';
                return;
              }
              schedulePoll(seq, token, flowId, reqId, 2000);
            } catch (err) {
              if (closed || seq !== qrSeq) return;
              var ne = API.normalizeError(err, '扫码状态检查失败');
              var fatal = ne.code === 'INVALID_ARG' || ne.code === 'EXPIRED' || ne.code === 'NEED_LOGIN' || ne.code === 'UNAVAILABLE';
              if (!fatal && consecutiveErrors < 5) {
                consecutiveErrors += 1;
                statusEl.textContent = '网络波动，正在自动重试检查扫码状态…（' + consecutiveErrors + '/5）';
                schedulePoll(seq, token, flowId, reqId, Math.min(8000, 2000 * consecutiveErrors));
                return;
              }
              svgWrap.style.opacity = '0.35';
              statusEl.style.color = 'var(--danger, #e11d48)';
              qrResult = 'QR_POLL_FAILED';
              var errText = ne.code === 'NETWORK' || ne.code === 'TIMEOUT'
                ? '无法连接登录服务，请检查网络后刷新二维码'
                : '扫码验证失败，请点击“刷新二维码”重试';
              statusEl.textContent = errText;
              toast('error', errText);
            }
          }, typeof delayMs === 'number' ? delayMs : 2000);
        }

        refreshBtn.addEventListener('click', startQr);
        startQr();
      });
    });
  }

  var activeCouponTaskIds = null;

  function hasActiveLargeDownload(taskIds) {
    var minBytes = 50 * 1024 * 1024;
    var idSet = Array.isArray(taskIds) && taskIds.length ? new Set(taskIds.map(String)) : null;
    if (idSet) {
      var matchedAny = false;
      for (var j = 0; j < state.transfers.length; j++) {
        var tj = state.transfers[j];
        if (!tj || tj.kind !== 'download') continue;
        if (!idSet.has(String(tj.id))) continue;
        matchedAny = true;
        if (tj.status === 'pending' || tj.status === 'running') return true;
      }
      return !matchedAny;
    }
    for (var i = 0; i < state.transfers.length; i++) {
      var t = state.transfers[i];
      if (!t || t.kind !== 'download') continue;
      if (t.status !== 'pending' && t.status !== 'running') continue;
      if ((Number(t.size) || 0) >= minBytes) return true;
    }
    return false;
  }

  async function maybeOfferCouponBanner(maxSizeBytes, taskIds) {
    if (!maxSizeBytes || maxSizeBytes < 50 * 1024 * 1024) return;
    if (!API.has('coupon', 'check') || !API.has('coupon', 'consume')) return;
    var tier = (state.account && state.account.memberTier) ? String(state.account.memberTier).toUpperCase() : 'UNKNOWN';
    if (tier !== 'NORMAL' && tier !== 'UNKNOWN') return;
    state.betaMetrics.couponChecks += 1;
    try {
      var account = state.account;
      var res = await API.coupon.check();
      if (!sameAccountSession(account)) return;
      if (!res || !res.available || !res.productId) return;
      activeCouponTaskIds = Array.isArray(taskIds) && taskIds.length ? taskIds.map(String) : null;
      var dur = Number(res.durationSec) || 30;
      var ratioVal = Number(res.accelRatio ?? res.ratio);
      var ratioHint = isFinite(ratioVal) && ratioVal > 1 ? '（预计约 ' + (Math.round(ratioVal * 10) / 10) + ' 倍提速）' : '';
      banner('coupon', 'info', '检测到可用 ' + dur + ' 秒极速下载体验券' + ratioHint + '，是否立即激活？', [
        {
          label: '立即激活加速券',
          primary: true,
          onClick: async function () {
            activeCouponTaskIds = null;
            clearBanner('coupon');
            if (!sameAccountSession(account)) return;
            if (!hasActiveLargeDownload(taskIds)) {
              toast('info', '目标下载任务已结束，未消耗体验券');
              return;
            }
            try {
              var consumed = await API.coupon.consume({
                productId: res.productId,
                durationSec: dur,
                taskId: Array.isArray(taskIds) && taskIds.length === 1 ? taskIds[0] : undefined,
                _expectedSessionGeneration: account.sessionGeneration
              });
              if (!sameAccountSession(account)) return;
              if (!consumed || consumed.ok === false || consumed.effective === false || consumed.consumed === false) {
                toast('warn', (consumed && consumed.message) || '未确认加速生效，请稍后查看下载状态');
                return;
              }
              state.betaMetrics.couponConsumes += 1;
              dur = Number(consumed.durationSec) || dur;
              var ratio = Number(consumed.accelRatio ?? consumed.ratio);
              var actualRatio = ratio > 1
                ? '，预计 ' + (Math.round(ratio * 10) / 10) + ' 倍提速'
                : '';
              toast('ok', '加速体验券已激活（' + dur + ' 秒' + actualRatio + '），当前大文件下载将享受加速');
            } catch (err) {
              reportError(err, '激活加速体验券失败');
            }
          }
        },
        {
          label: '暂不使用',
          onClick: function () { activeCouponTaskIds = null; clearBanner('coupon'); }
        }
      ]);
    } catch (_) {}
  }

  var FAST_TIP_DISMISSED_KEY = 'qk-fast-tip-dismissed';
  function isFastTipDismissed() {
    try { return localStorage.getItem(FAST_TIP_DISMISSED_KEY) === '1'; } catch (_) { return false; }
  }

  function renderFastChannelBanner() {
    if (!el.transferFastBanner) return;
    var loggedIn = !needsLoginState();
    var isFast = state.settings.downloadChannel === 'fast';
    var tier = String((state.account && state.account.memberTier) || '').toUpperCase();
    var isVip = tier === 'SUPER_VIP' || tier === '88VIP' || tier === 'VIP';
    var showNormalTip = !isFast && loggedIn && tier === 'NORMAL' && canSelectFast() && !isFastTipDismissed();
    el.transferFastBanner.hidden = (!isFast || !loggedIn) && !showNormalTip;
    if (el.btnSwitchStandard) el.btnSwitchStandard.hidden = !isFast;
    if (el.btnOpenFastFeature) el.btnOpenFastFeature.hidden = !showNormalTip;
    if (el.btnDismissFastTip) el.btnDismissFastTip.hidden = !showNormalTip;
    if (el.transferFastBannerBadge) el.transferFastBannerBadge.textContent = isFast ? '快传通道' : '提速提示';
    if (!el.transferFastBanner.hidden && el.transferFastBannerText) {
      if (isFast) {
        el.transferFastBannerText.textContent = isVip
          ? '快传优先 · 新下载会在「发给自己」留下记录（≤ 2 MiB 小文件自动直走普通通道）。会员普通通道通常更快且无记录，不可用时自动转普通下载。'
          : '快传优先 · 新下载会在「发给自己」留下记录（≤ 2 MiB 小文件自动直走普通通道），不可用时自动转普通下载。';
      } else {
        el.transferFastBannerText.textContent = '免费用户可在「功能管理」开启「快传优先」尝试提速（新下载会留存自发记录，≤ 2 MiB 小文件自动直走普通通道）。';
      }
    }
  }

  async function doLogout() {
    var ok = await confirmDialog({
      title: '退出登录',
      message: '确定要退出当前账号吗？',
      detail: '退出后本地保存的登录凭证会被清除，需要重新登录才能继续使用。',
      confirmText: '退出登录'
    });
    if (!ok) return;
    loginViewGeneration += 1;
    try {
      await API.auth.logout();
      invalidateDirCache();
      scrollPosMap.clear();
      state.history = [];
      state.historyIndex = -1;
      resetSessionViews();
      applyAccount({ loggedIn: false, expired: false });
      clearExpiredBanner();
      toast('info', '已退出登录');
    } catch (err) {
      reportError(err, '退出登录失败');
    }
  }

  /** 登出或切换账号时清空对话视图、传输队列与回收站中的上个账号状态（保留大模型连接配置）。 */
  function resetSessionViews() {
    sessionViewId++;
    refreshGates = Object.create(null);
    detailServiceFailures = 0;
    clearBanner('coupon');
    // Invalidate outstanding write decisions before another account can confirm.
    overlayStack.slice().reverse().forEach(function (ui) {
      if (ui.panel.matches('.dlg-confirm, .dlg-prompt, .dlg-picker, .dlg-storage')) ui.close(null);
    });
    state.transferQuery = '';
    if (el.transferQuery) el.transferQuery.value = '';
    if (pendingHint) pendingHint.close();
    prevTaskStatus.clear();
    transferBatchWasBulk = false;
    pendingFilesRefresh = false;
    pendingRecycleRefresh = false;
    if (pendingRecycleTimer) { clearTimeout(pendingRecycleTimer); pendingRecycleTimer = null; }
    resetTransferView();
    quotaRefresh = null;
    profileRefresh = null;
    lastQuotaAttemptAt = 0;
    quotaRefreshTicks = 0;
    clearUploadQuotaTimer();
    uploadQuotaDue = false;
    dirDetailCache.clear();
    dirDetailInflight.clear();
    dirPrefetchQueue.length = 0;
    disposeOptional('share');
    disposeOptional('archive');
    disposeOptional('preview');
    disposeOptional('library');
    layoutState = null;
    layoutSeq++;
    clearExpiry();
    var author = optionalViews.get('author');
    if (author && author.view) author.view.clearDrafts();
    activeCouponTaskIds = null;
    shareTaskOrigin.clear();
    if (activeFolderScan) activeFolderScan.abort();
    state.recycle.items = [];
    state.recycle.selected.clear();
    state.recycle.page = 0;
    state.recycle.hasMore = false;
    state.recycle.total = 0;
    state.recycle.loading = false;
    state.recycle.loadedOnce = false;
    state.recycle.error = '';
    recycleSeq += 1;
    if (el.recycleList) renderRecycle();
    var ai = optionalViews.get('ai');
    if (ai && ai.view) ai.view.resetChat();
    disposeOptional('share');
    disposeOptional('archive');
  }

  /* ================================================================== *
   * 账号区
   * ================================================================== */

  function applyAccount(s) {
    if (!s || typeof s !== 'object') return;
    var previous = state.account;
    if (previous && Number.isSafeInteger(previous.sessionGeneration) &&
        Number.isSafeInteger(s.sessionGeneration) && s.sessionGeneration < previous.sessionGeneration) return;
    state.account = s;
    if (!s.loggedIn || s.expired || typeof s.fastSelected === 'boolean') {
      state.settings.downloadChannel = s.loggedIn && !s.expired && s.fastSelected ? 'fast' : 'standard';
    }
    if (s.expired || !s.loggedIn) stopAutoRefreshLoop(true);
    else if (!autoRefreshTimer && previous && (!previous.loggedIn || previous.expired)) startAutoRefreshLoop();
    var switched = !!(previous && previous.loggedIn && (
      !s.loggedIn || s.expired ||
      (previous.userId !== s.userId) ||
      (!s.userId && previous.nickname !== s.nickname) ||
      (s.sessionGeneration != null && previous.sessionGeneration != null && s.sessionGeneration !== previous.sessionGeneration)
    ));
    if (switched) {
      // Invalidate cache, history and in-flight pages on account changes.
      invalidateDirCache();
      scrollPosMap.clear();
      state.history = [];
      state.historyIndex = -1;
      state.searchOrigin = null;
      state.quota = null;
      state.fid = ROOT_FID;
      state.mode = 'browse';
      state.keyword = '';
      state.category = '';
      globalScope = false;
      state.filter = 'all';
      state.crumbs = [{ fid: ROOT_FID, name: '全部文件' }];
      if (el.searchInput) el.searchInput.value = '';
      if (el.searchClear) el.searchClear.hidden = true;
      if (el.searchKbd) el.searchKbd.hidden = false;
      resetList();
      renderCrumbs();
      updateFilterPills();
      resetSessionViews();
      if (s.loggedIn && !s.expired) {
        pendingFilesRefresh = true;
      } else {
        renderEmpty(s.expired ? '登录状态已失效，请重新登录' : '登录夸克账号后即可浏览、上传和下载你的网盘文件', false, { login: true });
      }
    } else if ((!previous || !previous.loggedIn) && s.loggedIn) {
      invalidateDirCache();
      state.loadedOnce = false;
      pendingFilesRefresh = true;
      if (state.chat) state.chat.loaded = false;
    }
    if (s.expired === true) showExpiredBanner();
    else if (s.loggedIn === true) clearExpiredBanner();
    renderAccount();
    renderSettings();
    if (s.loggedIn && !s.expired && (!state.quota || !(state.quota.total > 0))) {
      refreshQuota();
    }
  }

  function sameAccountSession(snapshot) {
    var cur = state.account;
    if (!cur || !cur.loggedIn || cur.expired) return false;
    if (!snapshot || !snapshot.loggedIn) return false;
    if (snapshot.sessionGeneration != null && cur.sessionGeneration != null &&
        snapshot.sessionGeneration !== cur.sessionGeneration) return false;
    if (snapshot.userId && cur.userId && String(snapshot.userId) !== String(cur.userId)) return false;
    return true;
  }

  function freeBytesOf(q) {
    if (!q || !(q.total > 0)) return 0;
    if (typeof q.free === 'number' && isFinite(q.free) && q.free >= 0) return q.free;
    return Math.max(0, q.total - (Number(q.used) || 0));
  }

  function renderSidebarQuota() {
    if (!el.sidebarQuota) return;
    var a = state.account;
    var q = state.quota;
    if (!API.injected || !a || !a.loggedIn || a.expired || !q || !(q.total > 0)) {
      el.sidebarQuota.hidden = true;
      return;
    }
    el.sidebarQuota.hidden = false;
    var usedSpace = Math.max(0, Number(q.used) || 0);
    var freeSpace = freeBytesOf(q);
    var pct = Math.min(100, Math.max(0, (usedSpace / q.total) * 100));
    var isWarn = pct >= 80 && pct < 95;
    var isDanger = pct >= 95;
    el.sidebarQuota.classList.toggle('warn', isWarn);
    el.sidebarQuota.classList.toggle('danger', isDanger);
    el.sidebarQuota.title = '剩余可用 ' + fmtSize(freeSpace) + ' · 已用 ' + fmtSize(usedSpace) + ' / 共 ' + fmtSize(q.total) + '（点击查看空间明细）';
    if (el.sidebarQuotaFree) el.sidebarQuotaFree.textContent = fmtSize(freeSpace);
    if (el.sidebarQuotaPct) el.sidebarQuotaPct.textContent = pct.toFixed(pct >= 10 ? 0 : 1) + '%';
    if (el.sidebarQuotaFill) {
      el.sidebarQuotaFill.style.width = (pct > 0 && pct < 1 ? 1 : pct).toFixed(2) + '%';
      var bar = el.sidebarQuotaFill.parentNode;
      if (bar && bar.classList) {
        bar.classList.toggle('warn', isWarn);
        bar.classList.toggle('danger', isDanger);
      }
    }
    if (el.sidebarQuotaText) {
      el.sidebarQuotaText.textContent = '已用 ' + fmtSize(usedSpace) + ' / ' + fmtSize(q.total);
    }
  }

  function renderSettingsAccountHint() {
    if (!el.setAccountHint) return;
    var a = state.account;
    var q = state.quota;
    var quotaSuffix = (q && q.total > 0)
      ? (' · 剩余可用 ' + fmtSize(freeBytesOf(q)) + '（已用 ' + fmtSize(Math.max(0, Number(q.used) || 0)) + ' / 共 ' + fmtSize(q.total) + '）')
      : '';
    el.setAccountHint.textContent = !API.injected
      ? '未注入桥接层，无法读取登录状态。'
      : (a && a.expired ? '登录状态已失效，请点击「重新登录」。'
        : (a && a.loggedIn ? '当前已登录：' + (a.nickname || '未知账号') + '（' + (a.memberLabel || '会员等级暂不可用') + '）' + quotaSuffix
          : '当前未登录。'));
  }

  function renderAccount() {
    var ai = optionalViews.get('ai');
    if (ai && ai.view) ai.view.renderAgent();
    renderSidebarQuota();
    renderSettingsAccountHint();
    var box = el.account;
    box.textContent = '';
    var a = state.account;

    if (!API.injected) {
      box.appendChild(h('span', 'acct-hint', '未连接后端'));
      return;
    }
    if (!a || (!a.loggedIn && !a.expired)) {
      box.appendChild(h('span', 'acct-hint', a && a.expired ? '登录已失效' : '未登录'));
      var lb = h('button', 'btn btn-sm btn-primary');
      lb.type = 'button';
      lb.textContent = '登录';
      lb.addEventListener('click', doQrLogin);
      box.appendChild(lb);
      return;
    }
    if (a.expired) {
      box.appendChild(h('span', 'acct-hint', '登录已失效'));
      var rb = h('button', 'btn btn-sm btn-primary');
      rb.type = 'button';
      rb.textContent = '重新登录';
      rb.addEventListener('click', doQrLogin);
      box.appendChild(rb);
      return;
    }

    // 头像：仅接受 data: 内联图，避免任何外部网络请求
    var av = h('span', 'avatar');
    if (a.avatar && /^data:image\//i.test(a.avatar)) {
      var img = h('img');
      img.src = a.avatar;
      img.alt = '';
      av.appendChild(img);
    } else {
      var ch = (a.nickname || '用').trim().charAt(0) || '用';
      av.appendChild(h('span', 'avatar-text', ch));
    }
    box.appendChild(av);

    var meta = h('div', 'acct-meta');
    meta.appendChild(h('div', 'acct-name', a.nickname || '已登录'));
    var sub = h('div', 'acct-sub');
    sub.appendChild(h('span', 'acct-tag', a.memberLabel || '会员等级暂不可用'));
    var q = state.quota;
    if (q && q.total > 0) {
      var freeTop = freeBytesOf(q);
      var usedTop = Math.max(0, Number(q.used) || 0);
      var pctTop = Math.min(100, Math.max(0, (usedTop / q.total) * 100));
      var topCls = 'acct-quota-text' + (pctTop >= 95 ? ' danger' : (pctTop >= 80 ? ' warn' : ''));
      var qt = h('span', topCls, '可用 ' + fmtSize(freeTop));
      qt.title = '剩余可用 ' + fmtSize(freeTop) + ' · 已用 ' + fmtSize(usedTop) + ' / 共 ' + fmtSize(q.total);
      sub.appendChild(qt);
    }
    meta.appendChild(sub);
    if (q && q.total > 0) {
      var usedBar = Math.max(0, Number(q.used) || 0);
      var pct = Math.min(100, Math.max(0, (usedBar / q.total) * 100));
      var bar = h('div', 'quota-bar' + (pct >= 95 ? ' danger' : (pct >= 80 ? ' warn' : '')));
      bar.title = '已用 ' + pct.toFixed(pct >= 10 ? 0 : 1) + '%（剩余可用 ' + fmtSize(freeBytesOf(q)) + '）';
      var fill = h('i');
      fill.style.width = (pct < 0.6 && pct > 0 ? 0.6 : pct) + '%';
      bar.appendChild(fill);
      meta.appendChild(bar);
    }
    box.appendChild(meta);

    var out = h('button', 'btn btn-icon btn-ghost');
    out.type = 'button';
    out.title = '退出登录';
    out.setAttribute('aria-label', '退出登录');
    out.appendChild(icon('logout'));
    out.addEventListener('click', doLogout);
    box.appendChild(out);
  }

  // All gates are passive. A failed background request never creates a retry timer.
  var refreshGates = Object.create(null);
  function canRefresh(kind) {
    return (!window.navigator || window.navigator.onLine !== false) &&
      (!refreshGates[kind] || Date.now() >= refreshGates[kind].until);
  }
  function refreshFailed(kind, interval) {
    var failures = Math.min(5, ((refreshGates[kind] || {}).failures || 0) + 1);
    refreshGates[kind] = { failures: failures, until: Date.now() + Math.min(900000, interval * Math.pow(2, failures)) };
  }

  function clearUploadQuotaTimer() {
    if (uploadQuotaTimer !== null) clearTimeout(uploadQuotaTimer);
    uploadQuotaTimer = null;
  }

  // A burst of completions only changes capacity. Never refresh the profile for each upload.
  function queueUploadQuota(finishing) {
    if (!uploadQuotaDue || document.hidden || needsLoginState() || quotaRefresh) return;
    if (uploadQuotaTimer !== null && !finishing) return;
    clearUploadQuotaTimer();
    var delay = finishing ? 450 : Math.max(450, 15000 - (Date.now() - lastQuotaAttemptAt));
    uploadQuotaTimer = setTimeout(function () {
      uploadQuotaTimer = null;
      if (uploadQuotaDue && !document.hidden) refreshQuota();
    }, delay);
  }

  async function refreshQuota(manual) {
    var account = state.account;
    if (!API.injected || !account || !account.loggedIn || account.expired) return;
    if (!manual && !canRefresh('quota')) return;
    if (quotaRefresh && sameAccountSession(quotaRefresh.account) && (!manual || quotaRefresh.manual)) return quotaRefresh.promise;
    clearUploadQuotaTimer();
    uploadQuotaDue = false;
    var request = { account: account, manual: !!manual };
    quotaRefresh = request;
    lastQuotaAttemptAt = Date.now();
    request.promise = API.auth.quota(manual ? undefined : { background: true }).then(function (q) {
      if (quotaRefresh !== request || !sameAccountSession(account) || !q || typeof q.total !== 'number' || q.total <= 0) return;
      delete refreshGates.quota;
      state.quota = q;
      renderAccount();
      if (state.view === 'settings') renderSettings();
    }).catch(function () {
      if (quotaRefresh === request && sameAccountSession(account)) refreshFailed('quota', QUOTA_REFRESH_MS);
    }).finally(function () {
      if (quotaRefresh === request) {
        quotaRefresh = null;
        // Completions during a slow request must still get one trailing refresh.
        if (uploadQuotaDue) queueUploadQuota(!state.transfers.some(function (t) {
          return t.kind === 'upload' && (t.status === 'running' || t.status === 'pending');
        }));
      }
    });
    return request.promise;
  }

  /** 可见时按需刷新容量。账号资料独立刷新，避免上游慢请求拖住容量显示。 */
  async function silentRefreshAccountAndQuota(opts) {
    var o = opts || {};
    if (!API.injected || needsLoginState()) return;
    if (!o.force && typeof document !== 'undefined' && document.hidden) return;
    var account = state.account;
    if (!account || !account.loggedIn || account.expired) return;
    if (!quotaRefresh || !sameAccountSession(quotaRefresh.account)) quotaRefreshTicks += 1;
    var quota = refreshQuota(o.manual);
    // An available profile can be refreshed less often than capacity.
    var syncProfile = !!o.withAccount || quotaRefreshTicks === 1 || quotaRefreshTicks % 4 === 0;
    if (syncProfile && (o.manual || canRefresh('profile')) && API.has('auth', 'getUserInfo') && (!profileRefresh || !sameAccountSession(profileRefresh))) {
      profileRefresh = account;
      API.auth.getUserInfo({ background: true }).then(function (info) {
        if (profileRefresh !== account || !sameAccountSession(account) || !info || typeof info !== 'object') return;
        if (info.sessionGeneration != null && account.sessionGeneration != null &&
            info.sessionGeneration !== account.sessionGeneration) return;
        if (info.userId && account.userId && info.userId !== account.userId) return;
        delete refreshGates.profile;
        var changed = false;
        ['nickname', 'memberLabel', 'avatar'].forEach(function (k) {
          if (info[k] && info[k] !== state.account[k]) {
            state.account[k] = info[k];
            changed = true;
          }
        });
        if (info.memberTier && info.memberTier !== 'UNKNOWN' && info.memberTier !== state.account.memberTier) {
          state.account.memberTier = info.memberTier;
          changed = true;
        }
        if (changed) {
          renderAccount();
          renderDownloadChannel();
          renderModulePanel();
          if (state.view === 'settings') renderSettings();
        }
      }).catch(function () {
        if (profileRefresh === account && sameAccountSession(account)) refreshFailed('profile', QUOTA_REFRESH_MS);
      }).finally(function () {
        if (profileRefresh === account) profileRefresh = null;
      });
    }
    return quota;
  }

  /* ================================================================== *
   * 自绘对话框
   * ================================================================== */

  function closeOverlay(node) {
    if (!node || !node.parentNode) return;
    node.classList.add('overlay-out');
    setTimeout(function () { if (node.parentNode) node.parentNode.removeChild(node); }, 140);
  }

  var overlayStack = [];
  var selectAllCanceled = false;

  var OVERLAY_FOCUSABLE_SELECTOR = 'button, input, select, textarea, a[href], video[controls], audio[controls], summary, [contenteditable]:not([contenteditable="false"]), [tabindex]:not([tabindex="-1"])';

  function getOverlayFocusables(panel) {
    if (!panel || typeof panel.querySelectorAll !== 'function') return [];
    return Array.prototype.slice.call(panel.querySelectorAll(OVERLAY_FOCUSABLE_SELECTOR))
      .filter(function (n) { return !n.disabled && !n.hidden && n.offsetParent !== null; });
  }

  function openOverlay(build, signal) {
    closeCtx();
    closeCrumbMenu();
    var prevFocus = document.activeElement;
    var wrap = h('div', 'overlay');
    var panel = h('div', 'dlg');
    panel.setAttribute('role', 'dialog');
    panel.setAttribute('aria-modal', 'true');
    wrap.appendChild(panel);
    Array.prototype.slice.call(el.overlayRoot.querySelectorAll('.overlay-out')).forEach(function (n) {
      if (n.parentNode) n.parentNode.removeChild(n);
    });
    el.overlayRoot.appendChild(wrap);
    requestAnimationFrame(function () { wrap.classList.add('overlay-in'); });
    var closed = false;
    var resolveFn = null;
    var api = { wrap: wrap, panel: panel, close: close, setResolve: function (fn) { resolveFn = fn; } };
    overlayStack.push(api);
    function close(result) {
      if (closed) return;
      closed = true;
      var sIdx = overlayStack.indexOf(api);
      if (sIdx >= 0) overlayStack.splice(sIdx, 1);
      document.removeEventListener('keydown', onKey, true);
      if (signal) signal.removeEventListener('abort', abort);
      closeOverlay(wrap);
      if (prevFocus && typeof prevFocus.focus === 'function') {
        try { prevFocus.focus(); } catch (_) {}
      }
      if (resolveFn) resolveFn(result);
    }
    function abort() { close(null); }
    wrap.addEventListener('mousedown', function (e) {
      if (e.target === wrap && overlayStack[overlayStack.length - 1] === api) api.close(null);
    });
    function onKey(e) {
      if (overlayStack[overlayStack.length - 1] !== api) return;
      if (e.key === 'Escape') {
        if (e.isComposing || e.keyCode === 229) return;
        var fsEl = document.fullscreenElement || document.webkitFullscreenElement;
        if (fsEl) {
          e.preventDefault();
          e.stopPropagation();
          var exit = document.exitFullscreen || document.webkitExitFullscreen;
          if (typeof exit === 'function') Promise.resolve(exit.call(document)).catch(function () {});
          return;
        }
        e.preventDefault(); e.stopPropagation(); api.close(null); return;
      }
      if (e.key === 'Tab') {
        var all = getOverlayFocusables(panel);
        if (all.length === 0) {
          e.preventDefault();
          if (typeof panel.focus === 'function') {
            if (!panel.hasAttribute('tabindex')) panel.tabIndex = -1;
            try { panel.focus({ preventScroll: true }); } catch (_) {}
          }
          return;
        }
        if (all.length === 1) {
          e.preventDefault();
          all[0].focus();
          return;
        }
        var idx = all.indexOf(document.activeElement);
        if (idx < 0) {
          e.preventDefault();
          (e.shiftKey ? all[all.length - 1] : all[0]).focus();
        } else if (e.shiftKey && idx === 0) {
          e.preventDefault();
          all[all.length - 1].focus();
        } else if (!e.shiftKey && idx === all.length - 1) {
          e.preventDefault();
          all[0].focus();
        }
      }
    }
    document.addEventListener('keydown', onKey, true);
    try {
      build(api);
    } catch (err) {
      close(null);
      throw err;
    }
    if (signal) {
      if (signal.aborted) abort();
      else signal.addEventListener('abort', abort, { once: true });
    }
    var autoTarget = panel.querySelector('[data-autofocus="1"]');
    var autoOk = autoTarget && !autoTarget.disabled && !autoTarget.hidden && autoTarget.offsetParent !== null;
    var visibleFocusables = getOverlayFocusables(panel);
    var focusable = autoOk ? autoTarget : (
      visibleFocusables.find(function (n) { return n.tagName === 'INPUT' || n.tagName === 'TEXTAREA' || n.tagName === 'SELECT'; })
      || visibleFocusables[0]
      || panel
    );
    if (focusable === panel && !panel.hasAttribute('tabindex')) panel.tabIndex = -1;
    if (focusable && typeof focusable.focus === 'function') {
      setTimeout(function () {
        if (closed || overlayStack[overlayStack.length - 1] !== api) return;
        try { focusable.focus({ preventScroll: true }); } catch (_) { try { focusable.focus(); } catch (__) {} }
      }, 30);
    }
    return api;
  }

  /** 二次确认对话框。danger=true 时确认按钮为红色，且默认焦点停在「取消」防止误按 Enter 删除。 */
  function confirmDialog(opts) {
    var o = opts || {};
    var pickerClosed = false;
    return new Promise(function (resolve) {
      var api = openOverlay(function (ui) {
        ui.setResolve(function (v) { pickerClosed = true; resolve(v); });
        ui.panel.classList.add('dlg-confirm');
        var head = h('div', 'dlg-head');
        head.appendChild(icon(o.danger ? 'warn' : 'info', 'dlg-ic' + (o.danger ? ' danger' : '')));
        head.appendChild(h('h3', 'dlg-title', o.title || '请确认'));
        ui.panel.appendChild(head);

        var body = h('div', 'dlg-body');
        body.appendChild(h('p', 'dlg-msg', o.message || ''));
        if (o.detail) body.appendChild(h('p', 'dlg-detail', o.detail));
        if (o.list && o.list.length) {
          var ul = h('ul', 'dlg-list');
          o.list.slice(0, 12).forEach(function (t) { ul.appendChild(h('li', null, t)); });
          if (o.list.length > 12) ul.appendChild(h('li', 'muted', '…等共 ' + o.list.length + ' 项'));
          body.appendChild(ul);
        }
        ui.panel.appendChild(body);

        var foot = h('div', 'dlg-foot');
        var cancel = h('button', 'btn');
        cancel.type = 'button';
        cancel.textContent = o.cancelText || '取消';
        cancel.addEventListener('click', function () { ui.close(false); });
        var ok = h('button', 'btn ' + (o.danger ? 'btn-danger' : 'btn-primary'));
        ok.type = 'button';
        ok.textContent = o.confirmText || '确定';
        ok.addEventListener('click', function () { ui.close(true); });
        foot.appendChild(cancel);
        foot.appendChild(ok);
        ui.panel.appendChild(foot);
        if (o.danger) cancel.dataset.autofocus = '1';
        else ok.dataset.autofocus = '1';
      }, o.signal);
      api.wrap.addEventListener('keydown', function (e) {
        // 绝不拦截按钮自身的原生 Enter（否则危险操作焦点在「取消」时按 Enter 会误删！）
        if (e.key === 'Enter' && !e.isComposing && !o.danger) {
          var tag = (e.target && e.target.tagName) || '';
          if (tag === 'BUTTON') return;
          var ok = api.panel.querySelector('.dlg-foot .btn:last-child');
          if (ok) ok.click();
        }
      });
    });
  }

  /** 文本输入对话框（新建文件夹 / 重命名）。validate 返回错误文案或 null。 */
  function promptDialog(opts) {
    var o = opts || {};
    var pickerClosed = false;
    return new Promise(function (resolve) {
      var api = openOverlay(function (ui) {
        ui.setResolve(function (v) { pickerClosed = true; resolve(v); });
        ui.panel.classList.add('dlg-prompt');
        var head = h('div', 'dlg-head');
        head.appendChild(icon(o.icon || 'rename', 'dlg-ic'));
        head.appendChild(h('h3', 'dlg-title', o.title || '请输入'));
        ui.panel.appendChild(head);

        var body = h('div', 'dlg-body');
        if (o.message) body.appendChild(h('p', 'dlg-msg', o.message));
        var input = h('input', 'input dlg-input');
        input.type = 'text';
        input.value = o.value || '';
        input.placeholder = o.placeholder || '';
        input.spellcheck = false;
        input.autocomplete = 'off';
        body.appendChild(input);
        var err = h('p', 'dlg-error');
        err.hidden = true;
        body.appendChild(err);
        ui.panel.appendChild(body);

        var foot = h('div', 'dlg-foot');
        var cancel = h('button', 'btn');
        cancel.type = 'button';
        cancel.textContent = '取消';
        cancel.addEventListener('click', function () { ui.close(null); });
        var ok = h('button', 'btn btn-primary');
        ok.type = 'button';
        ok.textContent = o.confirmText || '确定';
        ok.addEventListener('click', submit);
        foot.appendChild(cancel);
        foot.appendChild(ok);
        ui.panel.appendChild(foot);

        input.addEventListener('keydown', function (e) {
          if (e.key === 'Enter' && !e.isComposing) { e.preventDefault(); submit(); }
        });
        input.addEventListener('input', function () { err.hidden = true; });

        function submit() {
          var v = input.value.trim();
          if (!v) { err.textContent = '不能为空'; err.hidden = false; input.focus(); return; }
          if (o.validate) {
            var msg = o.validate(v);
            if (msg) { err.textContent = msg; err.hidden = false; input.focus(); return; }
          }
          ui.close(v);
        }
        setTimeout(function () {
          if (overlayStack[overlayStack.length - 1] !== ui || !input.isConnected) return;
          input.focus();
          var dot = input.value.lastIndexOf('.');
          if (dot > 0 && !o.selectAll) input.setSelectionRange(0, dot); else input.select();
        }, 30);
      });
    });
  }

  /**
   * 目录选择器：支持独立「上一级」按钮、面包屑、新建文件夹与键盘浏览，根目录 fid 恒为 '0'。
   * 返回选中的目标目录 fid，取消返回 null。
   */
  function pickDirDialog(opts) {
    var o = opts || {};
    var cur = { fid: ROOT_FID, name: '全部文件' };
    var crumbs = [{ fid: ROOT_FID, name: '全部文件' }];
    var exclude = o.excludeFids || [];
    var chosen = null;
    var chosenName = '';
    var listBox, crumbBox, confirmBtn, upBtn, mkdirBtn, hintEl, loadSeq = 0, loadingMore = false;

    var pickerClosed = false;
    return new Promise(function (resolve) {
      var api = openOverlay(function (ui) {
        ui.setResolve(function (v) { pickerClosed = true; resolve(v); });
        ui.panel.classList.add('dlg-picker');

        var head = h('div', 'dlg-head');
        head.appendChild(icon('move', 'dlg-ic'));
        head.appendChild(h('h3', 'dlg-title', o.title || '选择目标目录'));
        ui.panel.appendChild(head);

        var toolbar = h('div', 'picker-toolbar');
        upBtn = h('button', 'btn btn-sm');
        upBtn.type = 'button';
        upBtn.title = '返回上一级（Alt+↑ / Backspace）';
        upBtn.appendChild(icon('arrow-up'));
        upBtn.appendChild(h('span', null, '上一级'));
        upBtn.disabled = true;
        upBtn.addEventListener('click', pickerGoUp);
        toolbar.appendChild(upBtn);

        crumbBox = h('div', 'picker-crumbs');
        toolbar.appendChild(crumbBox);

        mkdirBtn = h('button', 'btn btn-sm btn-ghost');
        mkdirBtn.type = 'button';
        mkdirBtn.title = '在此处新建文件夹';
        mkdirBtn.appendChild(icon('folder-plus'));
        mkdirBtn.appendChild(h('span', null, '新建'));
        mkdirBtn.addEventListener('click', pickerMkdir);
        toolbar.appendChild(mkdirBtn);
        ui.panel.appendChild(toolbar);

        listBox = h('div', 'picker-list');
        var loading = h('div', 'picker-loading', '加载中…');
        listBox.appendChild(loading);
        ui.panel.appendChild(listBox);

        hintEl = h('div', 'picker-hint', '目标目录：全部文件');
        ui.panel.appendChild(hintEl);

        var foot = h('div', 'dlg-foot');
        var cancel = h('button', 'btn');
        cancel.type = 'button';
        cancel.textContent = '取消';
        cancel.addEventListener('click', function () { ui.close(null); });
        confirmBtn = h('button', 'btn btn-primary');
        confirmBtn.type = 'button';
        confirmBtn.textContent = o.confirmText || '移动到此处';
        confirmBtn.addEventListener('click', function () {
          ui.close(chosen === null ? cur.fid : chosen);
        });
        foot.appendChild(cancel);
        foot.appendChild(confirmBtn);
        ui.panel.appendChild(foot);

        ui.wrap.addEventListener('keydown', function (e) {
          var tag = (e.target && e.target.tagName) || '';
          if (tag === 'INPUT' || tag === 'TEXTAREA') return;
          if ((e.altKey && e.key === 'ArrowUp') || (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey)) {
            e.preventDefault();
            pickerGoUp();
          }
        });

        loadDir(ROOT_FID);
      }, o.signal);

      function updateHint() {
        if (!hintEl) return;
        hintEl.textContent = chosen !== null
          ? ('已选目标：' + (chosenName || cur.name))
          : ('目标目录：' + cur.name);
      }

      function pickerGoUp() {
        if (crumbs.length <= 1) return;
        crumbs = crumbs.slice(0, crumbs.length - 1);
        var target = crumbs[crumbs.length - 1];
        cur = { fid: target.fid, name: target.name };
        chosen = null;
        chosenName = '';
        loadDir(target.fid);
      }

      async function pickerMkdir() {
        var writeAccount = state.account;
        var name = await promptDialog({
          title: '新建文件夹',
          message: '将在「' + cur.name + '」下创建文件夹。',
          placeholder: '请输入文件夹名称',
          confirmText: '创建',
          icon: 'folder-plus',
          validate: validateName
        });
        if (name === null || !sameAccountSession(writeAccount)) return;
        try {
          var targetFid = cur.fid;
          var accepted = await API.fs.mkdir({ _expectedSessionGeneration: writeAccount.sessionGeneration, pdirFid: targetFid, name: name });
          if (!sameAccountSession(writeAccount)) return;
          await waitAcceptedTask(accepted, writeAccount);
          invalidateDirCache(targetFid);
          toast('ok', '已创建「' + name + '」');
          if (String(cur.fid) === String(targetFid)) {
            var expectedFid = accepted && accepted.fid ? String(accepted.fid) : '';
            loadDir(targetFid, 1, false, { expectedFid: expectedFid, expectedName: name });
          }
        } catch (err) {
          reportError(err, '新建文件夹失败');
        }
      }

      function renderPickerCrumbs() {
        if (upBtn) upBtn.disabled = crumbs.length <= 1;
        crumbBox.textContent = '';
        crumbs.forEach(function (c, i) {
          if (i > 0) crumbBox.appendChild(icon('chevron', 'crumb-sep'));
          var b = h('button', 'crumb-item');
          b.type = 'button';
          b.textContent = c.name;
          b.disabled = i === crumbs.length - 1;
          b.addEventListener('click', function () {
            crumbs = crumbs.slice(0, i + 1);
            cur = { fid: c.fid, name: c.name };
            chosen = null;
            chosenName = '';
            loadDir(c.fid);
          });
          crumbBox.appendChild(b);
        });
        crumbBox.scrollLeft = crumbBox.scrollWidth;
        updateHint();
      }

      async function loadDir(fid, page, append, opts) {
        if (append && loadingMore) return;
        page = page || 1;
        opts = opts || {};
        var silent = !!(opts.silent && !append);
        var seq = append ? loadSeq : ++loadSeq;
        loadingMore = !!append;
        var more = listBox.querySelector('.picker-more');
        if (more && more.parentNode) more.parentNode.removeChild(more);
        var indicator = null;
        if (!silent) {
          if (!append) listBox.textContent = '';
          indicator = h('div', 'picker-loading', '加载中…');
          listBox.appendChild(indicator);
        }
        renderPickerCrumbs();
        try {
          var res = await API.fs.list({ pdirFid: fid, page: page, size: 100, sort: 'file_type:asc,file_name:asc' });
          if (pickerClosed || seq !== loadSeq) return;
          if (seq !== loadSeq) return;
          loadingMore = false;
          var dirs = (res && res.list ? res.list : []).filter(function (it) { return it && it.dir; });
          if (silent) {
            listBox.textContent = '';
          } else if (indicator && indicator.parentNode) {
            indicator.parentNode.removeChild(indicator);
          }
          if (dirs.length) {
            var oldEmpty = listBox.querySelector('.picker-empty');
            if (oldEmpty && oldEmpty.parentNode) oldEmpty.parentNode.removeChild(oldEmpty);
          }
          if (!dirs.length && !append && !listBox.querySelector('.picker-row')) {
            listBox.appendChild(h('div', 'picker-empty', '当前目录下没有子文件夹'));
          } else {
            dirs.forEach(function (d) {
              var row = h('button', 'picker-row');
              row.type = 'button';
              row.dataset.fid = d.fid;
              var disabled = exclude.indexOf(String(d.fid)) >= 0;
              if (disabled) { row.disabled = true; row.title = '不能选择该项自身'; }
              row.appendChild(icon('folder', 'picker-ic'));
              var nameSpan = h('span', 'picker-name', d.name);
              nameSpan.title = d.name;
              row.appendChild(nameSpan);
              var enter = h('span', 'picker-enter', '进入');
              row.appendChild(enter);
              row.addEventListener('click', function (e) {
                if (e.target && e.target.classList && e.target.classList.contains('picker-enter')) return;
                if (disabled) return;
                if (chosen === d.fid) { chosen = null; chosenName = ''; }
                else { chosen = d.fid; chosenName = d.name; }
                Array.prototype.forEach.call(listBox.querySelectorAll('.picker-row'), function (r) {
                  r.classList.toggle('selected', r.dataset.fid === chosen);
                });
                updateHint();
              });
              function enterSubdir() {
                if (disabled) return;
                crumbs = crumbs.concat([{ fid: d.fid, name: d.name }]);
                cur = { fid: d.fid, name: d.name };
                chosen = null;
                chosenName = '';
                loadDir(d.fid);
              }
              row.addEventListener('dblclick', enterSubdir);
              enter.addEventListener('click', function (e) {
                e.stopPropagation();
                enterSubdir();
              });
              listBox.appendChild(row);
            });
          }
          if (res && res.hasMore) {
            var next = h('button', 'btn picker-more', '加载更多目录');
            next.type = 'button';
            next.addEventListener('click', function () { loadDir(fid, page + 1, true); });
            listBox.appendChild(next);
          }
          if (!append && (opts.expectedFid || opts.expectedName)) {
            var expectedFound = dirs.some(function (d) {
              return (opts.expectedFid && String(d.fid) === opts.expectedFid)
                || (opts.expectedName && d.name === opts.expectedName);
            });
            var delays = [650, 1400, 2600];
            var retryIndex = opts._retryIndex || 0;
            if (!expectedFound && retryIndex < delays.length) {
              setTimeout(function () {
                if (pickerClosed || !api || !api.wrap || !api.wrap.isConnected) return;
                if (seq !== loadSeq || String(cur.fid) !== String(fid)) return;
                invalidateDirCache(fid);
                loadDir(fid, 1, false, {
                  expectedFid: opts.expectedFid,
                  expectedName: opts.expectedName,
                  silent: true,
                  _retryIndex: retryIndex + 1
                });
              }, delays[retryIndex]);
            }
          }
        } catch (err) {
          if (seq !== loadSeq) return;
          loadingMore = false;
          if (!silent) {
            listBox.textContent = '';
            var e2 = reportError(err, '读取目录失败');
            listBox.appendChild(h('div', 'picker-empty', e2.message || '读取目录失败'));
          }
        }
      }
    });
  }

  /* ================================================================== *
   * 右键菜单
   * ================================================================== */

  function closeCtx() { el.ctx.hidden = true; el.ctx.textContent = ''; }

  function openCtx(x, y, entries) {
    el.ctx.textContent = '';
    entries.forEach(function (en) {
      if (en.sep) { el.ctx.appendChild(h('div', 'ctx-sep')); return; }
      var b = h('button', 'ctx-item' + (en.danger ? ' danger' : ''));
      b.type = 'button';
      b.appendChild(icon(en.icon || 'file'));
      b.appendChild(h('span', null, en.label));
      b.disabled = !!en.disabled;
      b.addEventListener('click', function () { closeCtx(); en.run(); });
      el.ctx.appendChild(b);
    });
    el.ctx.style.left = '0px';
    el.ctx.style.top = '0px';
    el.ctx.hidden = false;
    var r = el.ctx.getBoundingClientRect();
    var left = Math.min(x, window.innerWidth - r.width - 8);
    var top = Math.min(y, window.innerHeight - r.height - 8);
    el.ctx.style.left = Math.max(8, left) + 'px';
    el.ctx.style.top = Math.max(8, top) + 'px';
  }

  /* ================================================================== *
   * 顶部栏：导航历史 / 返回上一级 / 面包屑 / 搜索 / 账号
   * ================================================================== */

  function cloneCrumbs(cs) {
    return (cs || []).map(function (c) { return { fid: String(c.fid), name: String(c.name || '') }; });
  }

  function pushHistoryEntry(entry) {
    var cur = state.history[state.historyIndex];
    if (cur && cur.mode === entry.mode) {
      if (entry.mode === 'browse' && cur.fid === entry.fid) {
        cur.crumbs = cloneCrumbs(entry.crumbs);
        return;
      }
      if (entry.mode === 'search' && cur.keyword === entry.keyword && cur.category === entry.category) return;
    }
    state.history = state.history.slice(0, state.historyIndex + 1);
    state.history.push(entry);
    if (state.history.length > 60) state.history.shift();
    state.historyIndex = state.history.length - 1;
    updateHistoryButtons();
  }

  function updateHistoryButtons() {
    if (el.btnBack) el.btnBack.disabled = state.historyIndex <= 0;
    if (el.btnForward) el.btnForward.disabled = state.historyIndex < 0 || state.historyIndex >= state.history.length - 1;
  }

  function applyHistoryEntry(entry) {
    if (!entry) return;
    if (Array.isArray(entry.crumbs) && entry.crumbs.length) {
      state.crumbs = cloneCrumbs(entry.crumbs);
    }
    if (entry.mode === 'search') {
      state.searchOrigin = entry.originFid
        ? { fid: entry.originFid, crumbs: cloneCrumbs(entry.originCrumbs || []) }
        : null;
      if (entry.category && !state.settings.globalCategories) { leaveSearch(); return; }
      el.searchInput.value = entry.category ? '' : entry.keyword;
      runSearch(entry.keyword, { fromHistory: true, category: entry.category });
      return;
    }
    navigate(entry.fid, entry.name, undefined, { fromHistory: true, restoreScroll: true });
  }

  function goBack() {
    if (state.view !== 'files') return;
    if (state.historyIndex <= 0) return;
    state.historyIndex -= 1;
    updateHistoryButtons();
    applyHistoryEntry(state.history[state.historyIndex]);
  }

  function goForward() {
    if (state.view !== 'files') return;
    if (state.historyIndex < 0 || state.historyIndex >= state.history.length - 1) return;
    state.historyIndex += 1;
    updateHistoryButtons();
    applyHistoryEntry(state.history[state.historyIndex]);
  }

  function closeCrumbMenu() {
    if (el.crumbMenu) {
      el.crumbMenu.hidden = true;
      el.crumbMenu.textContent = '';
    }
    if (crumbEllipsisBtn) {
      crumbEllipsisBtn.setAttribute('aria-expanded', 'false');
      crumbEllipsisBtn = null;
    }
  }

  function openCrumbMenu(anchorBtn, hiddenCrumbs) {
    if (!el.crumbMenu || !hiddenCrumbs || !hiddenCrumbs.length) return;
    if (!el.crumbMenu.hidden && crumbEllipsisBtn === anchorBtn) {
      closeCrumbMenu();
      return;
    }
    closeCtx();
    el.crumbMenu.textContent = '';
    hiddenCrumbs.forEach(function (entry) {
      var b = h('button', 'ctx-item');
      b.type = 'button';
      b.appendChild(icon('folder'));
      b.appendChild(h('span', 'crumb-depth', 'L' + entry.depth));
      b.appendChild(h('span', 'crumb-pop-name', entry.crumb.name));
      b.title = '跳转到 ' + entry.crumb.name;
      b.addEventListener('click', function () {
        closeCrumbMenu();
        navigate(entry.crumb.fid, entry.crumb.name, undefined, { restoreScroll: true });
      });
      el.crumbMenu.appendChild(b);
    });
    el.crumbMenu.style.left = '0px';
    el.crumbMenu.style.top = '0px';
    el.crumbMenu.hidden = false;
    crumbEllipsisBtn = anchorBtn;
    anchorBtn.setAttribute('aria-expanded', 'true');
    var ar = anchorBtn.getBoundingClientRect();
    var mr = el.crumbMenu.getBoundingClientRect();
    var left = Math.min(ar.left, window.innerWidth - mr.width - 8);
    var top = Math.min(ar.bottom + 6, window.innerHeight - mr.height - 8);
    el.crumbMenu.style.left = Math.max(8, left) + 'px';
    el.crumbMenu.style.top = Math.max(8, top) + 'px';
  }

  function updateCrumbScrollBtns() {
    if (!el.crumbs || !el.btnCrumbsPrev || !el.btnCrumbsNext) return;
    var overflow = el.crumbs.scrollWidth - el.crumbs.clientWidth > 4;
    if (!overflow) {
      el.btnCrumbsPrev.hidden = true;
      el.btnCrumbsNext.hidden = true;
      return;
    }
    el.btnCrumbsPrev.hidden = el.crumbs.scrollLeft <= 2;
    el.btnCrumbsNext.hidden = el.crumbs.scrollLeft + el.crumbs.clientWidth >= el.crumbs.scrollWidth - 2;
  }

  function makeCrumbBtn(c, last, extraClass) {
    var b = h('button', 'crumb-item' + (last ? ' current' : '') + (extraClass ? ' ' + extraClass : ''));
    b.type = 'button';
    b.textContent = c.name;
    b.title = last ? c.name : ('返回 ' + c.name);
    b.disabled = last;
    if (!last) {
      b.addEventListener('click', function () {
        closeCrumbMenu();
        navigate(c.fid, c.name, undefined, { restoreScroll: true });
      });
    }
    return b;
  }

  function renderCrumbs() {
    closeCrumbMenu();
    var box = el.crumbs;
    box.textContent = '';
    var searching = state.mode === 'search';
    el.btnUp.disabled = !searching && state.fid === ROOT_FID;
    el.btnUpLabel.textContent = searching ? '返回目录' : '上一级';
    el.btnUp.title = searching ? '返回搜索前的目录（Alt+↑ / Esc）' : '返回上一级目录（Alt+↑ / Backspace）';
    el.btnUp.setAttribute('aria-label', searching ? '返回搜索前的目录' : '返回上一级目录');
    updateHistoryButtons();
    if (state.mode === 'search') {
      box.appendChild(h('span', 'crumb-search-label', state.category ? '全盘分类' : '搜索结果'));
      box.appendChild(h('span', 'crumb-current', state.keyword));
      updateCrumbScrollBtns();
      return;
    }
    var list = state.crumbs;
    box.classList.toggle('crumbs-deep', list.length >= 4);
    // 深层目录（>= 4 级）常驻「全部文件 › ··· › 当前目录」，中间所有祖先收纳到「···」下拉菜单；
    // 兼顾窄顶栏零遮挡与 Windows/Mac 鼠标用户一键直达任意层级
    if (list.length >= 4) {
      box.appendChild(makeCrumbBtn(list[0], false, 'crumb-root'));
      box.appendChild(icon('chevron', 'crumb-sep'));
      var hiddenCrumbs = [];
      for (var k = 1; k <= list.length - 2; k++) {
        hiddenCrumbs.push({ depth: k, crumb: list[k] });
      }
      var ell = h('button', 'crumb-ellipsis', '···');
      ell.type = 'button';
      ell.setAttribute('aria-haspopup', 'menu');
      ell.setAttribute('aria-expanded', 'false');
      ell.setAttribute('aria-label', '展开已折叠的上级目录');
      ell.title = '点击展开全部上级路径：' + hiddenCrumbs.map(function (x) { return x.crumb.name; }).join(' › ');
      ell.addEventListener('click', function (e) {
        e.stopPropagation();
        openCrumbMenu(ell, hiddenCrumbs);
      });
      box.appendChild(ell);
      box.appendChild(icon('chevron', 'crumb-sep'));
      box.appendChild(makeCrumbBtn(list[list.length - 1], true, ''));
    } else {
      list.forEach(function (c, i) {
        if (i > 0) box.appendChild(icon('chevron', 'crumb-sep'));
        box.appendChild(makeCrumbBtn(c, i === list.length - 1, i === 0 ? 'crumb-root' : ''));
      });
    }
    box.scrollLeft = box.scrollWidth;
    updateCrumbScrollBtns();
  }

  function normalizeCrumbPath(cs, fid) {
    var seen = new Set();
    var out = [];
    (cs || []).forEach(function (c, i) {
      if (!c || c.fid === undefined || c.fid === null) return;
      var id = String(c.fid).trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push({ fid: id, name: c.name || (id === ROOT_FID ? '全部文件' : (i === 0 ? '全部文件' : '未命名')) });
    });
    // 若后端按子→父逆序返回（如末尾是根），反转回 根→子
    if (out.length > 1 && out[out.length - 1].fid === ROOT_FID && out[0].fid !== ROOT_FID) {
      out.reverse();
    }
    if (out.length && out[0].fid !== ROOT_FID) {
      out.unshift({ fid: ROOT_FID, name: '全部文件' });
    }
    return out;
  }

  async function resolvePlaceholderCrumb(seq, fid) {
    if (!API.has('fs', 'info')) return;
    var idx = state.crumbs.findIndex(function (c) { return c.name === '上级目录' && c.fid !== ROOT_FID; });
    if (idx < 0) return;
    var targetFid = state.crumbs[idx].fid;
    try {
      var info = await API.fs.info(targetFid);
      if (seq !== listSeq || state.mode !== 'browse' || String(fid) !== state.fid) return;
      if (info && info.name) {
        var nowIdx = state.crumbs.findIndex(function (c) { return c.fid === targetFid; });
        if (nowIdx >= 0) {
          state.crumbs[nowIdx].name = info.name;
          renderCrumbs();
        }
      }
    } catch (_) { /* 静默兜底 */ }
  }

  async function loadCrumbs(fid) {
    var seq = listSeq;
    var id = String(fid);
    if (id === ROOT_FID) {
      state.crumbs = [{ fid: ROOT_FID, name: '全部文件' }];
      renderCrumbs();
      return;
    }
    try {
      var cs = await API.fs.crumbs(id);
      if (seq !== listSeq || state.mode !== 'browse' || id !== state.fid) return;
      if (Array.isArray(cs) && cs.length) {
        var path = normalizeCrumbPath(cs, id);
        var currentIndex = path.findIndex(function (c) { return c.fid === id; });
        var localHasPlaceholder = state.crumbs.some(function (c) { return c.name === '上级目录'; });
        if (currentIndex >= 0) {
          var candidate = path.slice(0, currentIndex + 1);
          // 绝不让残缺的 [root, cur] 抹掉已有的更深层合法本地父链
          if (candidate.length < state.crumbs.length && state.crumbs[state.crumbs.length - 1].fid === id && !localHasPlaceholder) {
            state.crumbs[state.crumbs.length - 1].name = candidate[candidate.length - 1].name || state.crumbs[state.crumbs.length - 1].name;
          } else {
            state.crumbs = candidate;
          }
        } else if (path.length > 1) {
          // 仅返回祖先链时保留当前目录节点，同时用更丰富的祖先链补全本地路径
          var current = state.crumbs[state.crumbs.length - 1] || { fid: id, name: '未命名' };
          state.crumbs = path.concat([current]);
        }
      }
    } catch (err) {
      if (seq !== listSeq) return;
      // 本地已有可用路径链时不弹红色错误提示打扰用户；NEED_LOGIN 仍由 QKAPI 统一触发
      if (API.isNeedLogin(err)) reportError(err, '读取路径失败');
    }
    if (seq !== listSeq || state.mode !== 'browse' || id !== state.fid) return;
    renderCrumbs();
    resolvePlaceholderCrumb(seq, id);
  }

  function setTopbarForView() {
    var filesView = state.view === 'files';
    var heading = $('view-heading');
    if (heading) {
      var info = {
        features: ['功能管理', '选择预设或单独开关，自动保存'],
        transfers: ['传输列表', '查看进度、重试或清理记录'],
        recycle: ['回收站', '还原误删的文件'],
        settings: ['设置', '更改后自动保存'],
        chat: ['AI 对话', '仅在授权范围内访问文件'],
        feedback: ['反馈', '向开发者报告问题']
      }[state.view];
      heading.hidden = !info;
      if (info) { $('view-name').textContent = info[0]; $('view-help').textContent = info[1]; }
    }
    [el.directoryNav, el.searchBox, el.btnMkdir, el.btnUpload, el.btnUploadDir, el.btnRefresh].forEach(function (n) {
      if (n) n.hidden = !filesView;
    });
    if (el.btnShareImport) el.btnShareImport.hidden = !filesView || !state.settings.shareLinksEnabled;
  }

  /* ================================================================== *
   * 文件列表：导航 / 缓存 / 排序 / 筛选 / 虚拟滚动 / 详情面板
   * ================================================================== */

  var globalScope = false;
  var categoryNames = {image:'image',video:'video',doc:'document',audio:'audio',archive:'package'};
  function syncScope() {
    var button = $('category-scope');
    if (!button) return;
    button.hidden = !state.settings.globalCategories || !API.has('fs', 'category');
    button.setAttribute('aria-pressed', String(globalScope));
    button.textContent = globalScope ? '全盘分类 ⇄' : '当前目录 ⇄';
    button.title = globalScope ? '切换到当前目录' : '切换到全盘分类';
    button.setAttribute('aria-label', button.title);
    el.filterPills.setAttribute('aria-label', globalScope ? '按类型浏览全盘' : '按类型筛选当前列表');
  }
  function updateFilterPills() {
    syncScope();
    if (!el.filterPills) return;
    Array.prototype.forEach.call(el.filterPills.querySelectorAll('.pill'), function (b) {
      var on = state.category ? categoryNames[b.dataset.filter] === state.category : b.dataset.filter === state.filter;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  function setFilter(filter) {
    var next = filter || 'all';
    if (state.filter === next) return;
    state.filter = next;
    state.focusIndex = -1;
    state.lastIndex = -1;
    if (state.selected.size) {
      state.selected.forEach(function (fid) {
        if (!matchesFilter(findItem(fid))) state.selected.delete(fid);
      });
    }
    updateFilterPills();
    el.listwrap.scrollTop = 0;
    listVersion += 1;
    renderRows(listSeq, true);
    updateSelectAll();
    renderStatusBar();
    maybeAutoFill();
  }

  function updateSortIndicators() {
    if (el.sortSelect && el.sortSelect.value !== state.sortBy) {
      el.sortSelect.value = state.sortBy;
    }
    if (!el.listhead) return;
    var parts = String(state.sortBy || DEFAULT_SORT).split(',');
    var last = parts[parts.length - 1] || 'updated_at:desc';
    var pair = last.split(':');
    var activeCol = pair[0];
    var activeDir = pair[1] === 'asc' ? 'asc' : 'desc';
    Array.prototype.forEach.call(el.listhead.querySelectorAll('.sort-btn'), function (b) {
      var col = b.dataset.sortCol;
      var active = col === activeCol;
      b.classList.toggle('sort-active', active);
      var ind = b.querySelector('.sort-ind');
      if (ind) ind.textContent = active ? (activeDir === 'asc' ? '▲' : '▼') : '';
    });
  }

  function sortItemsLocally(items) {
    var parts = String(state.sortBy || DEFAULT_SORT).split(',');
    var pair = (parts[parts.length - 1] || 'updated_at:desc').split(':');
    var col = pair[0];
    var mul = pair[1] === 'asc' ? 1 : -1;
    items.sort(function (a, b) {
      if (!!a.dir !== !!b.dir) return a.dir ? -1 : 1;
      if (col === 'file_name') {
        return String(a.name || '').localeCompare(String(b.name || ''), 'zh-CN') * mul;
      }
      if (col === 'size') {
        return ((Number(a.size) || 0) - (Number(b.size) || 0)) * mul;
      }
      var ta = Number(a.updatedAt || a.createdAt) || 0;
      var tb = Number(b.updatedAt || b.createdAt) || 0;
      return (ta - tb) * mul;
    });
  }

  function setSortBy(sortBy, persist) {
    if (!sortBy || sortBy === state.sortBy) {
      updateSortIndicators();
      return;
    }
    state.sortBy = sortBy;
    state.focusIndex = -1;
    state.lastIndex = -1;
    updateSortIndicators();
    if (persist) saveLayout({ sortBy: sortBy });
    // Reissue the query so ordering includes results outside the loaded page.
    resetList();
    loadPage({ reset: true });
  }

  function toggleSortColumn(col) {
    var parts = String(state.sortBy || DEFAULT_SORT).split(',');
    var pair = (parts[parts.length - 1] || 'updated_at:desc').split(':');
    var nextDir = (pair[0] === col && pair[1] === 'asc') ? 'desc' : (pair[0] === col ? 'asc' : (col === 'file_name' ? 'asc' : 'desc'));
    setSortBy('file_type:asc,' + col + ':' + nextDir, true);
  }

  function applyViewMode(mode, persist) {
    var m = mode === 'grid' ? 'grid' : 'list';
    state.viewMode = m;
    if (el.list) el.list.classList.toggle('view-grid', m === 'grid');
    if (el.listhead) el.listhead.hidden = m === 'grid';
    if (el.viewModeSeg) {
      Array.prototype.forEach.call(el.viewModeSeg.querySelectorAll('.seg'), function (b) {
        var on = b.dataset.mode === m;
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
      });
    }
    if (persist) saveLayout({ viewMode: m });
    listVersion += 1;
    renderRows(listSeq, true);
  }

  async function navigate(fid, name, parentFid, navOpts) {
    var opts = navOpts || {};
    var id = String(fid);
    if (state.mode === 'browse' && state.fid) {
      scrollPosMap.set(state.fid, el.listwrap ? el.listwrap.scrollTop : 0);
      trimMapLimit(scrollPosMap, 200);
    }
    var knownIndex = state.crumbs.findIndex(function (c) { return c.fid === id; });
    if (id === ROOT_FID) {
      state.crumbs = [{ fid: ROOT_FID, name: '全部文件' }];
    } else if (knownIndex >= 0) {
      state.crumbs = state.crumbs.slice(0, knownIndex + 1);
    } else {
      var parent = parentFid == null || String(parentFid).trim() === ''
        ? (state.mode === 'browse' ? state.fid : ROOT_FID) : String(parentFid);
      var parentIndex = state.crumbs.findIndex(function (c) { return c.fid === parent; });
      state.crumbs = parentIndex >= 0 ? state.crumbs.slice(0, parentIndex + 1) : [{ fid: ROOT_FID, name: '全部文件' }];
      if (parent !== ROOT_FID && parentIndex < 0) state.crumbs.push({ fid: parent, name: '上级目录' });
      state.crumbs.push({ fid: id, name: name || '未命名' });
    }
    state.mode = 'browse';
    state.keyword = '';
    state.category = '';
    globalScope = false;
    state.fid = id;
    state.filter = 'all';
    state.focusIndex = -1;
    state.selected.clear();
    state.lastIndex = -1;
    if (el.searchInput) el.searchInput.value = '';
    if (el.searchClear) el.searchClear.hidden = true;
    if (el.searchKbd) el.searchKbd.hidden = false;
    updateFilterPills();
    if (!opts.fromHistory) {
      pushHistoryEntry({ mode: 'browse', fid: id, name: currentDirName(), crumbs: cloneCrumbs(state.crumbs) });
    }
    var seq = resetList();
    renderCrumbs();
    loadCrumbs(state.fid);

    if (state.settings.folderLayout) {
      await restoreLayout(id);
      if (seq !== listSeq) return;
    }
    var targetScroll = opts.restoreScroll ? (scrollPosMap.get(id) || 0) : 0;
    var cached = !opts.skipCache ? getCachedDir(id, state.sortBy) : null;
    if (cached) {
      applyLoadedList(cached.items, cached.total, cached.page, cached.hasMore);
      renderRows(seq, true);
      if (el.listwrap) el.listwrap.scrollTop = targetScroll;
      renderRows(seq, true);
      renderListFoot();
      updateSelectAll();
      renderStatusBar();
      // SWR：后台静默拉取最新列表，无闪屏且保留用户刚刚做出的勾选
      loadPage({ reset: true, silent: true, preserveSelection: true, restoreScroll: targetScroll });
      return;
    }

    await loadPage({ reset: true });
    if (seq === listSeq && el.listwrap) {
      el.listwrap.scrollTop = targetScroll;
      if (targetScroll > 0) renderRows(seq, true);
    }
  }

  async function goUp() {
    if (state.view !== 'files') return;
    if (state.mode === 'search') { leaveSearch(); return; }
    if (state.fid === ROOT_FID) return;
    if (state.crumbs.length > 1) {
      var parent = state.crumbs[state.crumbs.length - 2];
      if (parent && parent.fid !== undefined && parent.fid !== null) {
        navigate(parent.fid, parent.name, undefined, { restoreScroll: true });
        return;
      }
    }
    // 兜底：若本地面包屑缺失父级，向服务端查当前目录的 pdirFid
    if (API.has('fs', 'info')) {
      try {
        var info = await API.fs.info(state.fid);
        var pdir = info && info.pdirFid !== undefined && info.pdirFid !== null ? String(info.pdirFid).trim() : '';
        if (pdir && pdir !== String(state.fid)) {
          navigate(pdir, pdir === ROOT_FID ? '全部文件' : '', undefined, { restoreScroll: true });
          return;
        }
      } catch (_) { /* 回落到根目录 */ }
    }
    navigate(ROOT_FID, '全部文件', undefined, { restoreScroll: true });
  }

  function reloadCurrentAsync() {
    if (state.view !== 'files') return Promise.resolve();
    if (state.mode === 'search') { return Promise.resolve(runSearch(state.keyword, { fromHistory: true, category: state.category })); }
    invalidateDirCache(state.fid);
    if (el.btnRefresh) {
      el.btnRefresh.classList.add('btn-spinning');
      setTimeout(function () { if (el.btnRefresh) el.btnRefresh.classList.remove('btn-spinning'); }, 520);
    }
    resetList();
    loadCrumbs(state.fid);
    return loadPage({ reset: true });
  }

  function reloadCurrent() {
    reloadCurrentAsync();
  }

  function recycleRow(row) {
    if (row.parentNode) row.parentNode.removeChild(row);
    if (rowPool.length < 48) rowPool.push(row);
  }

  function resetList() {
    closeCtx();
    closeCrumbMenu();
    listSeq += 1;
    inspectorSeq += 1;
    silentLoadSeq += 1;
    state.silentLoading = false;
    listVersion += 1;
    lastRenderKey = '';
    state.selected.clear();
    state.inspectorFid = '';
    state.lastIndex = -1;
    state.focusIndex = -1;
    rowMap.forEach(function (n) { recycleRow(n); });
    rowMap.clear();
    state.items = [];
    fileIndex = null;
    state.itemMap = Object.create(null);
    state.page = 0;
    state.hasMore = false;
    state.total = -1;
    state.loading = false;
    state.loadedOnce = false;
    el.list.textContent = '';
    topSpacer = null;
    bottomSpacer = null;
    el.listwrap.scrollTop = 0;
    clearEmpty();
    renderListFoot();
    updateSelectAll();
    renderStatusBar();
    renderInspector();
    return listSeq;
  }

  function applyLoadedList(items, total, page, hasMore) {
    state.items = [];
    fileIndex = null;
    state.itemMap = Object.create(null);
    items.forEach(function (it) {
      if (!it || !it.fid) return;
      var key = String(it.fid);
      if (state.itemMap[key]) return;
      state.itemMap[key] = it;
      state.items.push(it);
    });
    state.page = page;
    state.total = total;
    state.hasMore = hasMore;
    state.loadedOnce = true;
    listVersion += 1;
  }

  function findItem(fid) { return state.itemMap[String(fid)] || null; }

  function visibleSelectedItems() {
    var out = [];
    state.selected.forEach(function (fid) {
      var it = findItem(fid);
      if (matchesFilter(it)) out.push(it);
    });
    return out;
  }

  function selectedItems() {
    return visibleSelectedItems();
  }

  function renderSkeleton() {
    if (state.items.length || !el.list) return;
    if ($('list-skel')) return;
    clearEmpty();
    var wrap = h('div', 'skel-wrap');
    wrap.id = 'list-skel';
    wrap.setAttribute('aria-hidden', 'true');
    var widths = ['42%', '56%', '34%', '62%', '48%', '38%', '52%'];
    for (var i = 0; i < widths.length; i++) {
      var r = h('div', 'skel-row');
      r.appendChild(h('span', 'skel-bar skel-cb'));
      r.appendChild(h('span', 'skel-bar skel-ic'));
      var nameBar = h('span', 'skel-bar');
      nameBar.style.width = widths[i];
      r.appendChild(nameBar);
      var sizeBar = h('span', 'skel-bar');
      sizeBar.style.width = '64%';
      r.appendChild(sizeBar);
      var timeBar = h('span', 'skel-bar');
      timeBar.style.width = '78%';
      r.appendChild(timeBar);
      wrap.appendChild(r);
    }
    el.list.appendChild(wrap);
  }

  function clearSkeleton() {
    var n = $('list-skel');
    if (n && n.parentNode) n.parentNode.removeChild(n);
  }

  var silentLoadSeq = 0;

  function clampListIndices() {
    var len = displayItems().length;
    if (len <= 0) {
      state.focusIndex = -1;
      state.lastIndex = -1;
      return;
    }
    if (state.focusIndex >= len) state.focusIndex = len - 1;
    if (state.lastIndex >= len) state.lastIndex = len - 1;
  }

  async function loadPage(opts) {
    var o = opts || {};
    var silent = !!o.silent;
    if (silent) {
      if (state.loading || state.silentLoading) return false;
    } else if (state.loading) {
      return false;
    }
    if (!o.reset && !state.hasMore) return false;
    if (!silent) {
      silentLoadSeq += 1;
      state.silentLoading = false;
    }
    var seq = listSeq;
    var mySilentSeq = silent ? ++silentLoadSeq : 0;
    var loadOk = false;
    if (silent) {
      state.silentLoading = true;
    } else {
      state.loading = true;
      state.appendError = '';
      if (o.reset && !state.items.length) renderSkeleton();
      renderListFoot();
    }
    var nextPage = o.reset ? 1 : state.page + 1;
    var targetFid = state.fid;
    if (o.reset && !silent && state.mode === 'browse' && state.settings.folderLayout && !layoutState) {
      await restoreLayout(targetFid);
      if (seq !== listSeq) return false;
    }
    var reqSort = state.sortBy || DEFAULT_SORT;
    try {
      var params = { page: nextPage, size: PAGE_SIZE };
      var res;
      if (state.mode === 'search') {
        params.keyword = state.keyword;
        params.sort = reqSort;
        res = state.category ? await API.fs.category({ cat: state.category, page: nextPage, size: PAGE_SIZE, sort: reqSort }) : await API.fs.search(params);
      } else {
        params.pdirFid = targetFid;
        params.sort = reqSort;
        if (silent) params.background = true;
        res = await API.fs.list(params);
      }
      if (seq !== listSeq) return false;
      if (silent && (mySilentSeq !== silentLoadSeq || state.page > 1)) return false;
      if (state.mode === 'browse') delete refreshGates.list;
      clearSkeleton();
      var list = (res && Array.isArray(res.list)) ? res.list.filter(function (x) { return x && x.fid; }) : [];
      if (o.reset) {
        state.items = [];
        fileIndex = null;
        state.itemMap = Object.create(null);
        state.page = 0;
      }
      state.page = Number(res && res.page) > 0 ? Number(res.page) : nextPage;
      state.total = res && typeof res.total === 'number' ? res.total : -1;
      state.hasMore = !!(res && res.hasMore);
      var appended = [];
      list.forEach(function (it) {
        var key = String(it.fid);
        if (state.itemMap[key]) return;
        state.itemMap[key] = it;
        state.items.push(it);
        appended.push(it);
      });
      if (state.hasMore && !appended.length) {
        state.hasMore = false;
        recordDiag('warn', 'fs', 'PAGE_NO_PROGRESS');
        toast('warn', '没有收到新的文件，已停止翻页。请刷新后重试。');
      }
      if (o.selectNewItems) {
        appended.forEach(function (it) {
          if (state.filter === 'all' || itemFilterKey(it) === state.filter) {
            state.selected.add(String(it.fid));
          }
        });
      }
      if (o.preserveSelection && state.selected.size) {
        state.selected.forEach(function (fid) {
          if (!matchesFilter(findItem(fid))) state.selected.delete(fid);
        });
      }
      if (!state.hasMore && appended.length && list.length >= PAGE_SIZE && (state.total < 0 || state.items.length < state.total)) {
        state.hasMore = true;
      }
      clampListIndices();
      state.loadedOnce = true;
      state.appendError = '';
      listVersion += 1;
      if (state.mode === 'browse' && state.page === 1) {
        putCachedDir(targetFid, reqSort, {
          items: state.items,
          total: state.total,
          page: state.page,
          hasMore: state.hasMore
        });
      }
      renderRows(seq, true);
      if (typeof o.restoreScroll === 'number' && isFinite(o.restoreScroll) && el.listwrap) {
        el.listwrap.scrollTop = o.restoreScroll;
        renderRows(seq, true);
      }
      updateSelectAll();
      loadOk = true;
      return true;
    } catch (err) {
      if (seq !== listSeq) return false;
      if (silent) {
        if (mySilentSeq === silentLoadSeq) refreshFailed('list', AUTO_REFRESH_MS);
        return false;
      }
      clearSkeleton();
      state.loadedOnce = true;
      var e = reportError(err, '读取目录失败');
      if (state.items.length === 0) {
        renderEmpty(e.message || '读取目录失败', true, { login: API.isNeedLogin(e) });
      } else if (!o.reset) {
        state.appendError = e.message || '加载下一页失败';
      }
      return false;
    } finally {
      if (silent) {
        if (mySilentSeq === silentLoadSeq) state.silentLoading = false;
      }
      if (seq === listSeq && !silent) {
        state.loading = false;
        renderListFoot();
        updateSelectAll();
        renderStatusBar();
        if (loadOk) maybeAutoFill();
      }
    }
  }

  /**
   * 后台静默刷新当前目录（不闪屏、保留选中与滚动位置）。
   * 若用户正处于弹窗/右键菜单/非文件视图/后台标签页中，则延后至回到文件视图再刷新。
   */
  function silentRefreshFiles() {
    if (!canRefresh('list')) { pendingFilesRefresh = true; return; }
    if (!API.injected || needsLoginState() || !state.loadedOnce || state.loading || state.silentLoading) return;
    if (state.view !== 'files' || state.mode !== 'browse') {
      pendingFilesRefresh = true;
      return;
    }
    if (typeof document !== 'undefined' && document.hidden) return;
    if (hasActiveOverlay()) return;
    if ((el.ctx && !el.ctx.hidden) || (el.crumbMenu && !el.crumbMenu.hidden)) return;
    if (state.page > 1) return;
    var savedScroll = el.listwrap ? el.listwrap.scrollTop : 0;
    pendingFilesRefresh = false;
    invalidateDirCache(state.fid);
    loadPage({ reset: true, silent: true, preserveSelection: true, restoreScroll: savedScroll });
  }

  function startAutoRefreshLoop() {
    stopAutoRefreshLoop(true);
    if (!API.injected || needsLoginState() || document.hidden) return;
    autoRefreshTimer = setInterval(function () {
      silentRefreshFiles();
    }, AUTO_REFRESH_MS);
    quotaRefreshTimer = setInterval(function () {
      silentRefreshAccountAndQuota();
    }, QUOTA_REFRESH_MS);
  }

  function stopAutoRefreshLoop(onlyMetadata) {
    if (autoRefreshTimer) {
      clearInterval(autoRefreshTimer);
      autoRefreshTimer = null;
    }
    if (quotaRefreshTimer) {
      clearInterval(quotaRefreshTimer);
      quotaRefreshTimer = null;
    }
    clearUploadQuotaTimer();
    if (!onlyMetadata) uploadQuotaDue = false;
    if (!onlyMetadata && transferRefreshTimer) {
      clearTimeout(transferRefreshTimer);
      transferRefreshTimer = null;
    }
  }

  function startHubPollLoop() {
    stopHubPollLoop();
    if (!hubBridgeReady() || !state.settings.serverOptIn) return;
    hubPollTimer = setInterval(pollHubInBackground, HUB_POLL_TICK_MS);
  }

  function pollHubInBackground() {
    if (!state.settings.serverOptIn) { stopHubPollLoop(); return; }
    if (document.hidden) return;
    if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
    var now = Date.now();
    if (now >= hubUpdatePoll.nextAt) checkHubUpdate({ silent: true });
    if (now >= hubFeedbackPoll.nextAt) loadMyFeedback({ silent: true, background: true });
    flushPendingTelemetry(10 * 60 * 1000);
  }

  function finishHubPollAttempt(poll, startedAt, succeeded) {
    poll.failures = succeeded ? 0 : Math.min(poll.failures + 1, 3);
    poll.nextAt = startedAt + HUB_POLL_MS * Math.pow(2, poll.failures);
  }

  function stopHubPollLoop() {
    if (hubStartupTimer !== null) {
      clearTimeout(hubStartupTimer);
      hubStartupTimer = null;
    }
    if (hubPollTimer) {
      clearInterval(hubPollTimer);
      hubPollTimer = null;
    }
  }

  /**
   * 按下载/上传任务完成节奏触发文件管理自动刷新：
   * - 活跃队列 < 10 个：每个任务完成（status -> 'done'）后自动静默刷新；
   * - 活跃队列 >= 10 个：每 15 秒节流刷新一次，批次全部结束后补一次最终刷新。
   */
  function handleTransferCompletionRefresh(tasks) {
    var list = Array.isArray(tasks) ? tasks : [];
    var newlyDone = 0;
    var newlyUploaded = 0;
    var uploading = false;
    var activeNow = 0;
    var activeIds = new Set();
    var hadPrev = prevTaskStatus.size > 0;
    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      if (!t || !t.id) continue;
      activeIds.add(t.id);
      var prev = prevTaskStatus.get(t.id);
      if (t.status === 'running' || t.status === 'pending') {
        activeNow += 1;
        if (t.kind === 'upload') uploading = true;
      }
      if (hadPrev && prev && prev !== 'done' && t.status === 'done') {
        newlyDone += 1;
        if (t.kind === 'upload') newlyUploaded += 1;
      }
      prevTaskStatus.set(t.id, t.status);
    }
    if (newlyUploaded > 0) {
      uploadQuotaDue = true;
      queueUploadQuota(!uploading);
    }
    prevTaskStatus.forEach(function (_st, id) {
      if (!activeIds.has(id)) prevTaskStatus.delete(id);
    });

    var batchSize = activeNow + newlyDone;
    if (batchSize >= 10) transferBatchWasBulk = true;
    if (!newlyDone) {
      if (activeNow === 0 && transferBatchWasBulk) {
        transferBatchWasBulk = false;
        silentRefreshFiles();
      }
      return;
    }

    var useBulkThrottle = transferBatchWasBulk || batchSize >= 10;
    if (!useBulkThrottle) {
      // 小于 10 个任务：每个下载/上传完成后自动刷新（300ms 合并同一帧内并发完成）
      if (transferRefreshTimer) clearTimeout(transferRefreshTimer);
      transferRefreshTimer = setTimeout(function () {
        transferRefreshTimer = null;
        transferRefreshLastAt = Date.now();
        silentRefreshFiles();
      }, 300);
      return;
    }

    // 大于等于 10 个任务：15 秒节流刷新；全部结束后立即补一次收尾刷新
    if (activeNow === 0) {
      transferBatchWasBulk = false;
      if (transferRefreshTimer) { clearTimeout(transferRefreshTimer); transferRefreshTimer = null; }
      transferRefreshLastAt = Date.now();
      silentRefreshFiles();
      return;
    }
    var elapsed = Date.now() - transferRefreshLastAt;
    if (elapsed >= BULK_REFRESH_MS) {
      if (transferRefreshTimer) { clearTimeout(transferRefreshTimer); transferRefreshTimer = null; }
      transferRefreshLastAt = Date.now();
      silentRefreshFiles();
    } else if (!transferRefreshTimer) {
      transferRefreshTimer = setTimeout(function () {
        transferRefreshTimer = null;
        transferRefreshLastAt = Date.now();
        silentRefreshFiles();
      }, BULK_REFRESH_MS - elapsed);
    }
  }

  /** 首屏不足一屏且仍有下一页时继续拉取，保证滚动容器可滚动。 */
  function maybeAutoFill() {
    if (!state.hasMore || state.loading) return;
    if (el.listwrap.scrollHeight <= el.listwrap.clientHeight + 8) {
      loadPage({});
    }
  }

  function acquireRow(item) {
    var row = rowPool.pop();
    if (!row) {
      row = h('div', 'row');
      row.setAttribute('role', 'listitem');

      var cbCell = h('span', 'cb-cell');
      var label = h('label', 'cb');
      var input = h('input');
      input.type = 'checkbox';
      label.appendChild(input);
      label.appendChild(h('i'));
      cbCell.appendChild(label);
      row.appendChild(cbCell);

      var nameCell = h('span', 'col-name');
      var ic = h('span', 'fileicon');
      nameCell.appendChild(ic);
      var fname = h('span', 'fname');
      nameCell.appendChild(fname);
      row.appendChild(nameCell);

      var sizeEl = h('span', 'col-size');
      var timeEl = h('span', 'col-time');
      row.appendChild(sizeEl);
      row.appendChild(timeEl);

      var ops = h('span', 'col-ops');
      var opButtons = {};
      OPS.forEach(function (op) {
        var b = h('button', 'op' + (op.danger ? ' danger' : ''));
        b.type = 'button';
        b.dataset.op = op.key;
        b.title = op.title;
        b.setAttribute('aria-label', op.title);
        b.appendChild(icon(op.icon));
        ops.appendChild(b);
        opButtons[op.key] = b;
      });
      row.appendChild(ops);

      row._refs = {
        cb: input,
        icWrap: ic,
        icName: '',
        fname: fname,
        sizeEl: sizeEl,
        timeEl: timeEl,
        opButtons: opButtons
      };
    }
    row.dataset.fid = String(item.fid);
    updateRow(row, item);
    return row;
  }

  function updateRow(row, item) {
    var r = row._refs;
    if (!r) return;
    var fid = String(item.fid);
    if (row.dataset.fid !== fid) row.dataset.fid = fid;
    if (r.fname.textContent !== item.name) {
      r.fname.textContent = item.name;
      r.fname.title = item.name;
      r.cb.setAttribute('aria-label', '选择 ' + item.name);
    }
    var cachedDir = item.dir ? dirDetailCache.get(fid) : null;
    var hasDirSize = cachedDir && Number.isFinite(cachedDir.size);
    var sizeText = item.dir ? (hasDirSize ? fmtSize(cachedDir.size) : '—') : fmtSize(item.size);
    if (r.sizeEl.textContent !== sizeText) r.sizeEl.textContent = sizeText;
    var sizeTitle = hasDirSize
      ? ('共 ' + fmtInt(cachedDir.items) + ' 项' + (cachedDir.failed ? '（上次统计）' : cachedDir.finished ? '' : '（统计中）'))
      : (cachedDir && cachedDir.failed ? '暂未取得文件夹大小' : '');
    if (r.sizeEl.title !== sizeTitle) r.sizeEl.title = sizeTitle;
    var timeText = fmtTime(item.updatedAt || item.createdAt);
    if (r.timeEl.textContent !== timeText) r.timeEl.textContent = timeText;
    var wantCls = 'fileicon ' + catClass(item);
    var wantIcon = iconFor(item);
    if (r.icWrap.className !== wantCls || r.icName !== wantIcon) {
      r.icWrap.className = wantCls;
      r.icName = wantIcon;
      r.icWrap.textContent = '';
      r.icWrap.appendChild(icon(wantIcon));
    }
    var preview = previewKey(item);
    var previewTitle = preview === 'mediaPlayback' ? '在线播放' : '预览';
    if (r.opButtons.preview.hidden !== !preview) r.opButtons.preview.hidden = !preview;
    if (r.opButtons.preview.title !== previewTitle) {
      r.opButtons.preview.title = previewTitle;
      r.opButtons.preview.setAttribute('aria-label', previewTitle);
    }
    if (r.opButtons.download) {
      var dlTitle = item.dir ? '下载文件夹' : '下载';
      if (r.opButtons.download.title !== dlTitle) {
        r.opButtons.download.title = dlTitle;
        r.opButtons.download.setAttribute('aria-label', dlTitle);
      }
    }
    if (r.opButtons.unarchive) {
      r.opButtons.unarchive.hidden = !isArchiveItem(item);
    }
    var sel = state.selected.has(fid);
    if (r.cb.checked !== sel) r.cb.checked = sel;
    if (row.classList.contains('selected') !== sel) row.classList.toggle('selected', sel);
  }

  function refreshCachedRowHeight() {
    if (typeof getComputedStyle === 'function' && el.list) {
      var parsed = parseFloat(getComputedStyle(el.list).getPropertyValue('--row-h'));
      if (isFinite(parsed) && parsed > 0) cachedRowHeight = parsed;
    }
  }

  function gridMetrics() {
    var listW = (el.list && el.list.clientWidth) || (el.listwrap && el.listwrap.clientWidth) || 800;
    var pad = 12;
    var gap = 10;
    var cardH = 150;
    var availW = Math.max(158, listW - pad * 2);
    var cols = Math.max(1, Math.floor((availW + gap) / (158 + gap)));
    return {
      cols: cols,
      pad: pad,
      gap: gap,
      cardH: cardH,
      rowStride: cardH + gap
    };
  }

  /** 可见行虚拟挂载：不销毁业务状态，缓存行节点引用与行高，60fps 零回流。 */
  function renderRows(seq, force) {
    if (seq !== listSeq) return;
    var items = displayItems();
    var count = items.length;
    var isGrid = state.viewMode === 'grid';

    if (!count) {
      rowMap.forEach(function (row) { recycleRow(row); });
      rowMap.clear();
      if (el.list) el.list.style.gridTemplateColumns = '';
      if (topSpacer && topSpacer.parentNode) { topSpacer.parentNode.removeChild(topSpacer); topSpacer = null; }
      if (bottomSpacer && bottomSpacer.parentNode) { bottomSpacer.parentNode.removeChild(bottomSpacer); bottomSpacer = null; }
      lastRenderKey = '';
      if (state.loadedOnce && !state.loading) {
        if (state.filter !== 'all' && state.items.length > 0) {
          renderEmpty('当前分类下没有匹配的项目', false, { clearFilter: true });
        } else if (needsLoginState()) {
          renderEmpty(state.expired ? '登录状态已失效，请重新登录' : '登录夸克账号后即可浏览、上传和下载你的网盘文件', false, { login: true });
        } else {
          renderEmpty(state.mode === 'search' ? '没有找到匹配的文件' : '这个文件夹是空的', false);
        }
      }
      return;
    }
    clearEmpty();
    clearSkeleton();

    if (!topSpacer) {
      topSpacer = h('div', 'list-spacer');
      bottomSpacer = h('div', 'list-spacer');
      topSpacer.setAttribute('aria-hidden', 'true');
      bottomSpacer.setAttribute('aria-hidden', 'true');
      el.list.appendChild(topSpacer);
      el.list.appendChild(bottomSpacer);
    }

    var range;
    if (isGrid) {
      var gm = gridMetrics();
      el.list.style.gridTemplateColumns = 'repeat(' + gm.cols + ', minmax(0, 1fr))';
      var totalRows = Math.ceil(count / gm.cols);
      var rowRange = window.QKVirtualList.range(totalRows, Math.max(0, (el.listwrap.scrollTop || 0) - gm.pad),
        el.listwrap.clientHeight || 600, gm.rowStride, 3);
      range = {
        start: Math.min(count, rowRange.start * gm.cols),
        end: Math.min(count, rowRange.end * gm.cols),
        before: rowRange.before > 0 ? Math.max(0, rowRange.before - gm.gap) : 0,
        after: rowRange.after > 0 ? Math.max(0, rowRange.after - gm.gap) : 0
      };
      topSpacer.style.gridColumn = '1 / -1';
      bottomSpacer.style.gridColumn = '1 / -1';
      topSpacer.style.display = rowRange.before > 0 ? 'block' : 'none';
      bottomSpacer.style.display = rowRange.after > 0 ? 'block' : 'none';
    } else {
      el.list.style.gridTemplateColumns = '';
      topSpacer.style.gridColumn = '';
      bottomSpacer.style.gridColumn = '';
      topSpacer.style.display = '';
      bottomSpacer.style.display = '';
      range = window.QKVirtualList.range(count, el.listwrap.scrollTop,
        el.listwrap.clientHeight || 600, cachedRowHeight, VIRTUAL_OVERSCAN);
    }

    var renderKey = range.start + ':' + range.end + ':' + count + ':' + listVersion + ':' + state.viewMode + ':' + state.focusIndex;
    if (!force && renderKey === lastRenderKey) return;
    lastRenderKey = renderKey;

    var visible = new Set();
    for (var i = range.start; i < range.end; i++) visible.add(String(items[i].fid));
    rowMap.forEach(function (row, fid) {
      if (!visible.has(fid)) {
        recycleRow(row);
        rowMap.delete(fid);
      }
    });

    topSpacer.style.height = range.before + 'px';
    bottomSpacer.style.height = range.after + 'px';
    var ref = topSpacer.nextSibling;
    var setSize = String(state.filter === 'all' && state.total >= 0 ? state.total : count);
    var visibleDirs = [];
    for (var j = range.start; j < range.end; j++) {
      var item = items[j];
      var key = String(item.fid);
      var row = rowMap.get(key);
      if (!row) {
        row = acquireRow(item);
        rowMap.set(key, row);
      } else {
        updateRow(row, item);
      }
      if (item.dir) visibleDirs.push(item);
      row.dataset.index = String(j);
      row.classList.toggle('focused', j === state.focusIndex);
      row.setAttribute('aria-posinset', String(j + 1));
      row.setAttribute('aria-setsize', setSize);
      if (row === ref) ref = ref.nextSibling;
      else el.list.insertBefore(row, ref || bottomSpacer);
    }
    if (visibleDirs.length) {
      prefetchFolderSizes(visibleDirs, seq);
    }
  }

  var listFrameTimer = null;
  function scheduleRows() {
    if (listFrame !== null || listFrameTimer !== null) return;
    var flush = function () {
      if (listFrame !== null) { cancelAnimationFrame(listFrame); listFrame = null; }
      if (listFrameTimer !== null) { clearTimeout(listFrameTimer); listFrameTimer = null; }
      if (state.view === 'files') renderRows(listSeq, false);
    };
    listFrame = requestAnimationFrame(flush);
    listFrameTimer = setTimeout(flush, 60);
  }

  function renderEmpty(message, isError, opts) {
    clearEmpty();
    clearSkeleton();
    var o = opts || {};
    var showLogin = o.login === true || (!o.clearFilter && needsLoginState());
    var box = h('div', 'empty' + (isError ? ' empty-error' : ''));
    box.id = 'list-empty';
    box.appendChild(icon(isError ? 'error' : (showLogin ? 'cloud' : 'folder-open'), 'empty-ic'));
    box.appendChild(h('div', 'empty-title', message));
    if (o.clearFilter) {
      box.appendChild(h('div', 'empty-sub', '当前目录共有 ' + state.items.length + ' 项，可切回「全部」查看。'));
      var resetBtn = h('button', 'btn btn-sm empty-action', '查看全部文件');
      resetBtn.type = 'button';
      resetBtn.addEventListener('click', function () { setFilter('all'); });
      box.appendChild(resetBtn);
    } else if (showLogin) {
      var loginBtn = h('button', 'btn btn-primary empty-action', state.expired ? '重新登录夸克账号' : '登录夸克账号');
      loginBtn.type = 'button';
      loginBtn.addEventListener('click', doQrLogin);
      box.appendChild(loginBtn);
      var msgStr = String(message || '');
      if (msgStr.indexOf('登录后即可') < 0 && msgStr.indexOf('登录夸克账号后即可') < 0) {
        box.appendChild(h('div', 'empty-sub', '通过夸克网页账户登录，无需安装官方客户端。'));
      }
    } else if (isError) {
      var retryBtn = h('button', 'btn btn-sm btn-primary empty-action', '重新加载');
      retryBtn.type = 'button';
      retryBtn.addEventListener('click', function () { reloadCurrent(); });
      box.appendChild(retryBtn);
    } else {
      box.appendChild(h('div', 'empty-sub', state.mode === 'search'
        ? '换个关键词试试，或点击「返回目录」恢复浏览。'
        : '把文件或文件夹拖拽到窗口，或点击下方快捷操作开始使用。'));
      if (state.mode === 'browse') {
        var emptyBtns = h('div', 'empty-actions');
        emptyBtns.style.display = 'inline-flex';
        emptyBtns.style.gap = '8px';
        emptyBtns.style.marginTop = '10px';
        var upBtn = h('button', 'btn btn-sm btn-primary', '上传文件');
        upBtn.type = 'button';
        upBtn.addEventListener('click', onUploadClick);
        var upDirBtn = h('button', 'btn btn-sm', '上传文件夹');
        upDirBtn.type = 'button';
        upDirBtn.addEventListener('click', onUploadDirClick);
        var mkBtn = h('button', 'btn btn-sm', '新建文件夹');
        mkBtn.type = 'button';
        mkBtn.addEventListener('click', onMkdirClick);
        emptyBtns.appendChild(upBtn);
        emptyBtns.appendChild(upDirBtn);
        emptyBtns.appendChild(mkBtn);
        box.appendChild(emptyBtns);
      }
    }
    // 关键：挂载在 #list 内部，确保空态/登录引导始终居中显示在可视区
    el.list.appendChild(box);
  }

  function clearEmpty() {
    var n = $('list-empty');
    if (n && n.parentNode) n.parentNode.removeChild(n);
  }

  function renderListFoot() {
    var foot = el.listfoot;
    foot.textContent = '';
    if (state.loading && state.items.length) {
      var l = h('div', 'foot-line');
      l.appendChild(h('span', 'spinner'));
      l.appendChild(h('span', null, '加载中…'));
      foot.appendChild(l);
      return;
    }
    if (!state.loadedOnce) return;
    if (state.hasMore) {
      var moreWrap = h('div', 'foot-line muted');
      var moreBtn = h('button', 'btn btn-sm btn-ghost', state.appendError ? '加载下一页失败，点击重试' : '加载更多');
      moreBtn.type = 'button';
      if (state.appendError) moreBtn.title = state.appendError;
      moreBtn.addEventListener('click', function () { loadPage({}); });
      moreWrap.appendChild(moreBtn);
      foot.appendChild(moreWrap);
      return;
    }
    // Totals are already in the always-visible status bar.
  }

  function renderStatusBar(knownBytes) {
    if (!el.statusbarSummary) return;
    if (!API.injected) {
      el.statusbarSummary.textContent = '未连接客户端后端';
      return;
    }
    if (needsLoginState()) {
      el.statusbarSummary.textContent = state.expired ? '登录态已失效' : '未登录';
      return;
    }
    var visible = displayItems();
    var dirs = state.filter === 'all' ? fileIndex.dirs : state.filter === 'dir' ? visible.length : 0;
    var files = visible.length - dirs;
    var parts = [];
    if (state.mode === 'search') parts.push((state.category ? '全盘分类' : '搜索') + '「' + state.keyword + '」');
    if (state.total >= 0 && state.filter === 'all') {
      if (visible.length < state.total) parts.push('已加载 ' + visible.length + ' / ' + state.total + ' 项');
      else parts.push('共 ' + visible.length + ' 项　' + dirs + ' 个文件夹 · ' + files + ' 个文件');
    } else if (state.filter !== 'all') {
      var filterNames = { dir: '文件夹', image: '图片', video: '视频', doc: '文档', audio: '音频', archive: '压缩包' };
      parts.push('已筛选「' + (filterNames[state.filter] || state.filter) + '」：' + visible.length + ' / ' + state.items.length + ' 项');
    } else {
      parts.push('当前显示 ' + visible.length + ' 项（' + dirs + ' 文件夹 · ' + files + ' 文件）');
    }
    if (state.selected.size > 0) {
      var selBytes = knownBytes || 0;
      if (knownBytes === undefined) state.selected.forEach(function (fid) {
        var it = state.itemMap[fid];
        if (it && !it.dir && it.size > 0) selBytes += Number(it.size) || 0;
      });
      parts.push('已选 ' + state.selected.size + ' 项' + (selBytes > 0 ? ' · ' + fmtSize(selBytes) : ''));
    }
    el.statusbarSummary.textContent = parts.join('  |  ');
  }

  function updateSelectAll() {
    var box = el.checkAll;
    var items = displayItems();
    var loaded = items.length;
    var visibleSelCount = 0;
    var totalSelCount = 0;
    var selBytes = 0;
    var singleSelectedItem = null;
    state.selected.forEach(function (fid) {
      var it = state.itemMap[fid];
      if (matchesFilter(it)) {
        totalSelCount += 1;
        visibleSelCount += 1;
        singleSelectedItem = it;
        if (!it.dir && it.size > 0) selBytes += Number(it.size) || 0;
      }
    });
    box.checked = loaded > 0 && visibleSelCount >= loaded;
    box.indeterminate = visibleSelCount > 0 && visibleSelCount < loaded;
    box.disabled = loaded === 0;

    if (el.bulkUnarchive) {
      var showBulkUnarchive = totalSelCount === 1
        && !!singleSelectedItem
        && isArchiveItem(singleSelectedItem)
        && API.has('archive', 'preview');
      el.bulkUnarchive.hidden = !showBulkUnarchive;
    }

    if (el.fileCard) el.fileCard.classList.toggle('has-selection', totalSelCount > 0);
    if (totalSelCount > 0) {
      el.bulkCount.textContent = '已选 ' + totalSelCount + ' 项'
        + (selBytes > 0 ? ' · ' + fmtSize(selBytes) : '');
      var shouldDefer = deferBulkDockOnce && el.bulkbar.hidden;
      deferBulkDockOnce = false;
      if (shouldDefer) {
        if (bulkDockTimer) { clearTimeout(bulkDockTimer); bulkDockTimer = null; }
        el.bulkbar.classList.add('bulk-dock-delay');
        el.bulkbar.hidden = false;
        bulkDockTimer = setTimeout(function () {
          bulkDockTimer = null;
          if (!el.bulkbar.hidden) el.bulkbar.classList.remove('bulk-dock-delay');
        }, 180);
      } else {
        if (bulkDockTimer) { clearTimeout(bulkDockTimer); bulkDockTimer = null; }
        el.bulkbar.classList.remove('bulk-dock-delay');
        el.bulkbar.hidden = false;
      }
    } else {
      deferBulkDockOnce = false;
      if (bulkDockTimer) { clearTimeout(bulkDockTimer); bulkDockTimer = null; }
      el.bulkbar.classList.remove('bulk-dock-delay');
      el.bulkbar.hidden = true;
    }
    renderStatusBar(selBytes);
    if (state.inspectorOpen) renderInspector();
  }

  function setSelected(fid, on) {
    fid = String(fid);
    if (on) state.selected.add(fid); else state.selected.delete(fid);
    var row = rowMap.get(fid);
    if (row) {
      row.classList.toggle('selected', on);
      var cb = row._refs ? row._refs.cb : row.querySelector('input[type=checkbox]');
      if (cb) cb.checked = on;
    }
    listVersion += 1;
    updateSelectAll();
  }

  function clearSelection() {
    selectAllCanceled = true;
    var fids = Array.from(state.selected);
    state.selected.clear();
    fids.forEach(function (fid) {
      var row = rowMap.get(fid);
      if (row) {
        row.classList.remove('selected');
        var cb = row._refs ? row._refs.cb : row.querySelector('input[type=checkbox]');
        if (cb) cb.checked = false;
      }
    });
    state.lastIndex = -1;
    listVersion += 1;
    updateSelectAll();
  }

  /**
   * 切换选中态：
   * - 勾选复选框始终为增量多选（不清空其他已选项）；Ctrl/Cmd 点击同理；
   * - Shift 支持连续区间选中；
   * - 绝不对复选框 click 调用 preventDefault，以原生 checked 为准同步 state。
   */
  function toggleSelect(fid, index, e) {
    fid = String(fid);
    var shift = e && e.shiftKey;
    var ctrl = e && (e.ctrlKey || e.metaKey);
    var row = rowMap.get(fid);
    var box = row ? (row._refs ? row._refs.cb : row.querySelector('input[type=checkbox]')) : null;
    var checkboxClick = e && e.target && e.target.type === 'checkbox';
    var on = checkboxClick && box ? !!box.checked : !state.selected.has(fid);
    var items = displayItems();

    if (shift && state.lastIndex >= 0 && items.length > 0) {
      var clampedAnchor = Math.max(0, Math.min(items.length - 1, state.lastIndex));
      var clampedIdx = Math.max(0, Math.min(items.length - 1, index));
      var a = Math.min(clampedAnchor, clampedIdx);
      var b = Math.max(clampedAnchor, clampedIdx);
      for (var i = a; i <= b; i++) {
        var it = items[i];
        if (it) {
          if (on) state.selected.add(String(it.fid)); else state.selected.delete(String(it.fid));
        }
      }
      listVersion += 1;
      renderRows(listSeq, true);
      updateSelectAll();
      state.lastIndex = clampedIdx;
      return;
    }
    if (ctrl || checkboxClick) {
      setSelected(fid, on);
      state.lastIndex = index;
      return;
    }
    clearSelection();
    if (on) setSelected(fid, true);
    state.lastIndex = index;
  }

  /* ================================================================== *
   * 文件详情侧栏（Inspector）+ 文件夹大小自动回填 + 历史版本
   * ================================================================== */

  function formatFullPath(fp) {
    if (!fp) return '';
    if (Array.isArray(fp)) {
      var names = fp.map(function (c) { return c && c.name ? String(c.name) : ''; }).filter(Boolean);
      return names.length ? ('/' + names.join('/')) : '';
    }
    return String(fp);
  }

  var runtimeTuning = {
    version: 0,
    dirDetailNegCacheMs: 300000,
    dirDetailConcurrency: 2
  };
  function applyRuntimeTuning(t) {
    if (!t || typeof t !== 'object') return;
    if (typeof t.version === 'number' && isFinite(t.version)) runtimeTuning.version = t.version;
    if (typeof t.dirDetailNegCacheMs === 'number' && isFinite(t.dirDetailNegCacheMs)) {
      runtimeTuning.dirDetailNegCacheMs = Math.max(10000, Math.min(3600000, t.dirDetailNegCacheMs));
    }
    if (typeof t.dirDetailConcurrency === 'number' && isFinite(t.dirDetailConcurrency)) {
      runtimeTuning.dirDetailConcurrency = Math.max(1, Math.min(4, Math.round(t.dirDetailConcurrency)));
    }
  }

  var detailServiceFailures = 0;
  function folderRetryDelay(entry) {
    return Math.min(3600000, runtimeTuning.dirDetailNegCacheMs * Math.pow(2, Math.min(6, Math.max(0, (entry.failures || 1) - 1))));
  }

  async function fetchDirDetail(fid, opts) {
    var key = String(fid || '');
    var o = opts || {};
    if (!key || !API.has('fs', 'dirDetail')) return null;
    var cached = dirDetailCache.get(key);
    var now = Date.now();
    if (!o.force && !o.manual && cached && cached.failed && (now - cached.ts) < folderRetryDelay(cached)) {
      return null;
    }
    if (!o.force && cached && !cached.failed && cached.finished && (now - cached.ts) < 60000) {
      return cached;
    }
    var inflight = dirDetailInflight.get(key);
    if (inflight && (inflight.manual || !o.manual)) return inflight.promise;
    var account = state.account;
    if (!o.manual && (document.hidden || !canRefresh('detail'))) return null;
    var request = { manual: !!o.manual, promise: null };
    dirDetailInflight.set(key, request);
    request.promise = (async function () {
      try {
        var res = await API.fs.dirDetail(key, o.manual ? undefined : { background: true });
        if (dirDetailInflight.get(key) !== request || !sameAccountSession(account)) return null;
        var validSize = res && res.size != null && Number.isFinite(Number(res.size));
        if (!res || typeof res !== 'object' || (!validSize && res.finished !== false)) {
          throw new Error('目录详情缺少有效大小');
        }
        var entry = {
          fid: key,
          size: validSize ? Math.max(0, Number(res.size)) : cached && cached.size,
          items: Math.max(0, Number(res.items) || 0),
          finished: res.finished !== false,
          failed: false,
          ts: Date.now()
        };
        detailServiceFailures = 0;
        delete refreshGates.detail;
        dirDetailCache.set(key, entry);
        trimMapLimit(dirDetailCache, 500);
        var row = rowMap.get(key);
        var it = findItem(key);
        if (row && it) updateRow(row, it);
        if (state.inspectorOpen && state.inspectorFid === key && it) {
          renderInspector(it);
        }
        return entry;
      } catch (error) {
        if (dirDetailInflight.get(key) === request && sameAccountSession(account)) {
          // Suppress a whole screen of failed requests during an outage. A
          // single unavailable folder should only cool down its own entry.
          var code = API.normalizeError(error).code;
          var transient = /^(NETWORK|TIMEOUT|SERVER|RATE_LIMIT|RATE_LIMITED)$/.test(code);
          if (!o.manual && transient) {
            detailServiceFailures += 1;
            if ((detailServiceFailures >= 2 || /^RATE_LIMIT/.test(code)) && canRefresh('detail')) {
              refreshFailed('detail', 15000);
            }
          }
          dirDetailCache.set(key, Object.assign({}, cached, { fid: key, failed: true, retryOnReconnect: transient, failures: Math.min(7, ((cached && cached.failures) || 0) + 1), ts: Date.now() }));
          trimMapLimit(dirDetailCache, 500);
          var failedItem = findItem(key);
          var failedRow = rowMap.get(key);
          if (failedItem && failedRow) updateRow(failedRow, failedItem);
          if (failedItem && state.inspectorOpen && state.inspectorFid === key) renderInspector(failedItem);
        }
        return null;
      } finally {
        if (dirDetailInflight.get(key) === request) dirDetailInflight.delete(key);
      }
    })();
    return request.promise;
  }

  /**
   * 自动后台统计当前可视区内的文件夹真实大小并即时回填列表「大小」列，
   * 无需点开详情抽屉；并发受远端热配置控制（默认 2），对 500/超时目录自动负缓存冷却。
   */
  var dirPrefetchQueue = [];
  var dirPrefetchActive = 0;

  function drainFolderPrefetch() {
    while (dirPrefetchQueue.length && dirPrefetchActive < runtimeTuning.dirDetailConcurrency) {
      var job = dirPrefetchQueue.shift();
      if (document.hidden || !canRefresh('detail') || job.seq !== listSeq || state.view !== 'files' || needsLoginState() || !rowMap.has(job.fid)) continue;
      if (dirDetailInflight.has(job.fid)) continue;
      dirPrefetchActive += 1;
      (async function (activeJob) {
        try {
          await fetchDirDetail(activeJob.fid);
        } finally {
          dirPrefetchActive -= 1;
          drainFolderPrefetch();
        }
      })(job);
    }
  }

  function prefetchFolderSizes(dirs, seq) {
    if (!API.injected || needsLoginState() || !API.has('fs', 'dirDetail')) return;
    var now = Date.now();
    dirPrefetchQueue = dirs.map(function (dir) { return { fid: String(dir.fid), seq: seq }; }).filter(function (job) {
      if (dirDetailInflight.has(job.fid)) return false;
      var cached = dirDetailCache.get(job.fid);
      var ttl = !cached ? 0 : cached.failed ? folderRetryDelay(cached) : cached.finished ? 60000 : 8000;
      return !cached || now - cached.ts >= ttl;
    });
    drainFolderPrefetch();
  }

  function setInspectorOpen(open) {
    state.inspectorOpen = !!open;
    if (el.fileInspector) el.fileInspector.hidden = !state.inspectorOpen;
    if (el.btnInspector) {
      el.btnInspector.classList.toggle('active', state.inspectorOpen);
      el.btnInspector.setAttribute('aria-pressed', state.inspectorOpen ? 'true' : 'false');
    }
    if (state.inspectorOpen) renderInspector();
  }

  function renderInspector(detailedItem) {
    if (!state.inspectorOpen || !el.inspectorBody) return;
    var body = el.inspectorBody;
    body.textContent = '';
    var sel = selectedItems();
    if (!detailedItem && sel.length > 1) {
      state.inspectorFid = null;
      var selDirs = sel.filter(function (x) { return x.dir; });
      var selFiles = sel.filter(function (x) { return !x.dir; });
      var fileBytes = selFiles.reduce(function (acc, x) { return acc + (Number(x.size) || 0); }, 0);
      var dirs = selDirs.length;
      var files = selFiles.length;
      var multiHero = h('div', 'inspector-hero');
      var mic = h('span', 'fileicon cat-dir');
      mic.appendChild(icon('folder'));
      multiHero.appendChild(mic);
      multiHero.appendChild(h('div', 'inspector-name', '已选中 ' + sel.length + ' 个项目'));
      body.appendChild(multiHero);

      var multiMeta = h('div', 'inspector-meta');
      function addMultiKv(k, v) {
        var row = h('div', 'inspector-kv');
        row.appendChild(h('span', 'inspector-k', k));
        row.appendChild(h('span', 'inspector-v', v));
        multiMeta.appendChild(row);
      }
      addMultiKv('文件夹', dirs + ' 个');
      addMultiKv('文件', files + ' 个');
      if (files > 0) addMultiKv('已选文件大小', fmtSize(fileBytes));

      if (dirs > 0 && API.has('fs', 'dirDetail')) {
        var allCached = selDirs.every(function (d) {
          var cached = dirDetailCache.get(String(d.fid));
          return cached && !cached.failed && cached.finished && Number.isFinite(cached.size);
        });
        if (allCached) {
          var dirBytes = 0;
          var dirItems = 0;
          selDirs.forEach(function (d) {
            var c = dirDetailCache.get(String(d.fid));
            if (c) { dirBytes += c.size; dirItems += c.items; }
          });
          addMultiKv('含文件夹总大小', fmtSize(fileBytes + dirBytes));
          addMultiKv('文件夹内含项数', fmtInt(dirItems) + ' 项');
        }
        var calcBtn = h('button', 'btn btn-sm inspector-calc-btn');
        calcBtn.type = 'button';
        calcBtn.id = 'btn-inspector-calc-multi';
        calcBtn.appendChild(icon('refresh'));
        calcBtn.appendChild(h('span', null, allCached ? '重新统计含文件夹大小' : '统计含文件夹的总大小'));
        calcBtn.addEventListener('click', async function () {
          calcBtn.disabled = true;
          calcBtn.lastChild.textContent = '正在统计文件夹大小…';
          var selectionAccount = state.account;
          var queue = selDirs.slice();
          var workers = [];
          var concurrency = Math.min(4, queue.length);
          for (var w = 0; w < concurrency; w++) {
            workers.push((async function () {
              while (queue.length && sameAccountSession(selectionAccount)) {
                var next = queue.shift();
                if (next) await fetchDirDetail(next.fid, { force: true, manual: true });
              }
            })());
          }
          await Promise.all(workers);
          if (sameAccountSession(selectionAccount) && state.inspectorOpen) renderInspector();
        });
        multiMeta.appendChild(calcBtn);
      }
      body.appendChild(multiMeta);

      var mActs = h('div', 'inspector-actions');
      if (sel.length > 0) {
        var dlAll = h('button', 'btn btn-sm btn-primary');
        dlAll.type = 'button';
        dlAll.appendChild(icon('download'));
        dlAll.appendChild(h('span', null, dirs > 0 ? ('下载已选项目 (' + sel.length + ')') : ('下载已选文件 (' + selFiles.length + ')')));
        dlAll.addEventListener('click', function () { downloadItems(sel); });
        mActs.appendChild(dlAll);

        var dlAllPick = h('button', 'btn btn-sm');
        dlAllPick.type = 'button';
        dlAllPick.appendChild(icon('folder-open'));
        dlAllPick.appendChild(h('span', null, '下载到指定位置…'));
        dlAllPick.addEventListener('click', function () { downloadItems(sel, { pickDir: true }); });
        mActs.appendChild(dlAllPick);
      }
      var mvAll = h('button', 'btn btn-sm');
      mvAll.type = 'button';
      mvAll.appendChild(icon('move'));
      mvAll.appendChild(h('span', null, '移动到…'));
      mvAll.addEventListener('click', function () { doTransferOp('move', sel); });
      mActs.appendChild(mvAll);

      var cpAll = h('button', 'btn btn-sm');
      cpAll.type = 'button';
      cpAll.appendChild(icon('copy'));
      cpAll.appendChild(h('span', null, '复制到…'));
      cpAll.addEventListener('click', function () { doTransferOp('copy', sel); });
      mActs.appendChild(cpAll);

      var rmAll = h('button', 'btn btn-sm btn-danger');
      rmAll.type = 'button';
      rmAll.appendChild(icon('trash'));
      rmAll.appendChild(h('span', null, '删除已选'));
      rmAll.addEventListener('click', function () { doRemove(sel, { bulk: true }); });
      mActs.appendChild(rmAll);

      body.appendChild(mActs);
      return;
    }
    var item = detailedItem || (sel.length === 1 ? sel[0] : (state.inspectorFid ? findItem(state.inspectorFid) : null));
    if (!item) {
      body.appendChild(h('div', 'inspector-empty', '单击任意文件或文件夹可在此查看详细信息与快捷操作。'));
      return;
    }
    var fidStr = String(item.fid);
    state.inspectorFid = fidStr;
    var hero = h('div', 'inspector-hero');
    var ic = h('span', 'fileicon ' + catClass(item));
    ic.appendChild(icon(iconFor(item)));
    hero.appendChild(ic);
    hero.appendChild(h('div', 'inspector-name', item.name));
    body.appendChild(hero);

    var meta = h('div', 'inspector-meta');
    function addKv(k, v, opts) {
      if (v === undefined || v === null || v === '') return;
      var o = typeof opts === 'boolean' ? { mono: opts } : (opts || {});
      var row = h('div', 'inspector-kv');
      row.appendChild(h('span', 'inspector-k', k));
      if (o.copyLabel || o.actionBtn) {
        var line = h('div', 'inspector-kv-line');
        line.appendChild(h('span', 'inspector-v' + (o.mono ? ' mono' : ''), String(v)));
        if (o.copyLabel) {
          var cb = h('button', 'inspector-mini-btn');
          cb.type = 'button';
          cb.title = '复制' + o.copyLabel;
          cb.setAttribute('aria-label', '复制' + o.copyLabel);
          cb.appendChild(icon('copy'));
          cb.addEventListener('click', function () { copyText(String(v), o.copyLabel); });
          line.appendChild(cb);
        }
        if (o.actionBtn) line.appendChild(o.actionBtn);
        row.appendChild(line);
      } else {
        row.appendChild(h('span', 'inspector-v' + (o.mono ? ' mono' : ''), String(v)));
      }
      meta.appendChild(row);
    }

    var typeDesc = item.dir
      ? '文件夹'
      : ((item.ext ? item.ext.toUpperCase() + ' 文件' : '文件') + (item.formatType ? ' · ' + item.formatType : ''));
    addKv('类型', typeDesc);

    if (item.dir) {
      var dInfo = dirDetailCache.get(fidStr);
      var refreshDirBtn = h('button', 'inspector-mini-btn');
      refreshDirBtn.type = 'button';
      refreshDirBtn.id = 'btn-inspector-dir-refresh';
      refreshDirBtn.title = '重新统计文件夹大小';
      refreshDirBtn.setAttribute('aria-label', '重新统计文件夹大小');
      refreshDirBtn.appendChild(icon('refresh'));
      refreshDirBtn.addEventListener('click', function () {
        fetchDirDetail(fidStr, { force: true, manual: true }).then(function () {
          if (state.inspectorOpen && state.inspectorFid === fidStr) renderInspector(item);
        });
      });
      if (dInfo && !Number.isFinite(dInfo.size)) {
        addKv('文件夹大小', dInfo.failed ? '暂未取得 · 可点击重试' : '正在统计…', { actionBtn: refreshDirBtn });
      } else if (dInfo) {
        var sizeStr = (dInfo.size > 0 ? fmtSize(dInfo.size) : '0 B') + '（' + fmtInt(dInfo.size) + ' 字节）';
        addKv('文件夹大小', dInfo.failed ? ('上次统计 · ' + sizeStr) : (dInfo.finished ? sizeStr : ('统计中 · 当前 ' + fmtSize(dInfo.size))), { actionBtn: refreshDirBtn });
        addKv('内含项目', fmtInt(dInfo.items) + ' 项' + (dInfo.finished ? '' : '（扫描中…）'));
      } else if (API.has('fs', 'dirDetail')) {
        addKv('文件夹大小', canRefresh('detail') ? '正在统计…' : '自动统计已暂停 · 可手动重试', { actionBtn: refreshDirBtn });
        if (item.includeItems > 0) addKv('直接子项', fmtInt(item.includeItems) + ' 项');
      } else if (item.includeItems > 0) {
        addKv('直接子项', fmtInt(item.includeItems) + ' 项');
      }
    } else {
      addKv('大小', fmtSize(item.size) + '（' + fmtInt(item.size) + ' 字节）');
    }

    var fullPathText = formatFullPath(item.fullPath);
    if (fullPathText) {
      var pathRow = h('div', 'inspector-kv');
      pathRow.appendChild(h('span', 'inspector-k', '云端位置'));
      if (item.pdirFid && (state.mode === 'search' || String(item.pdirFid) !== String(state.fid))) {
        var pathBtn = h('button', 'inspector-path-link', fullPathText);
        pathBtn.type = 'button';
        pathBtn.title = '前往所在目录';
        pathBtn.addEventListener('click', function () {
          navigate(item.pdirFid, item.pdirFid === ROOT_FID ? '全部文件' : '上级目录');
        });
        pathRow.appendChild(pathBtn);
      } else {
        pathRow.appendChild(h('span', 'inspector-v', fullPathText));
      }
      meta.appendChild(pathRow);
    }

    var durText = fmtDuration(item.duration);
    if (durText || (item.fps && item.fps > 0)) {
      var mediaParts = [];
      if (durText) mediaParts.push('时长 ' + durText);
      if (item.fps && item.fps > 0) mediaParts.push(Math.round(item.fps * 10) / 10 + ' fps');
      addKv('媒体参数', mediaParts.join(' · '));
    }
    var srcText = fmtSource(item.source);
    if (srcText) addKv('文件来源', srcText);
    addKv('修改时间', fmtTime(item.updatedAt || item.createdAt));
    if (item.createdAt) addKv('创建时间', fmtTime(item.createdAt));
    if (item.operatedAt && item.operatedAt !== item.updatedAt) addKv('最近操作', fmtTime(item.operatedAt));
    addKv('云端 ID (fid)', fidStr, { mono: true, copyLabel: '云端 ID' });
    if (item.md5) addKv('MD5', String(item.md5), { mono: true, copyLabel: 'MD5' });
    if (item.sha1) addKv('SHA-1', String(item.sha1), { mono: true, copyLabel: 'SHA-1' });
    body.appendChild(meta);

    var acts = h('div', 'inspector-actions');
    var primary = h('button', 'btn btn-sm btn-primary');
    primary.type = 'button';
    primary.appendChild(icon(item.dir ? 'folder-open' : previewKey(item) ? 'preview' : 'download'));
    primary.appendChild(h('span', null, item.dir ? '打开文件夹' : previewKey(item) ? previewLabel(item) : '下载到本地'));
    primary.addEventListener('click', function () { openItem(item); });
    acts.appendChild(primary);

    if (isArchiveItem(item) && API.has('archive', 'preview')) {
      var unzipBtn = h('button', 'btn btn-sm');
      unzipBtn.type = 'button';
      unzipBtn.id = 'btn-inspector-unarchive';
      unzipBtn.appendChild(icon('file-archive'));
      unzipBtn.appendChild(h('span', null, '云解压 / 浏览内容'));
      unzipBtn.addEventListener('click', function () { openArchiveModal(item); });
      acts.appendChild(unzipBtn);
    }

    if (item.dir) {
      var dlDirBtn = h('button', 'btn btn-sm');
      dlDirBtn.type = 'button';
      dlDirBtn.appendChild(icon('download'));
      dlDirBtn.appendChild(h('span', null, '下载文件夹'));
      dlDirBtn.addEventListener('click', function () { downloadItems([item]); });
      acts.appendChild(dlDirBtn);
    }

    var dlAsBtn = h('button', 'btn btn-sm');
    dlAsBtn.type = 'button';
    dlAsBtn.appendChild(icon('folder-open'));
    dlAsBtn.appendChild(h('span', null, '下载到指定位置…'));
    dlAsBtn.addEventListener('click', function () { downloadItems([item], { pickDir: true }); });
    acts.appendChild(dlAsBtn);

    var renameBtn = h('button', 'btn btn-sm');
    renameBtn.type = 'button';
    renameBtn.appendChild(icon('rename'));
    renameBtn.appendChild(h('span', null, '重命名'));
    renameBtn.addEventListener('click', function () { onRename(item); });
    acts.appendChild(renameBtn);

    var copyNameBtn = h('button', 'btn btn-sm');
    copyNameBtn.type = 'button';
    copyNameBtn.appendChild(icon('copy'));
    copyNameBtn.appendChild(h('span', null, '复制名称'));
    copyNameBtn.addEventListener('click', function () { copyText(item.name, '文件名'); });
    acts.appendChild(copyNameBtn);

    var delBtn = h('button', 'btn btn-sm btn-ghost');
    delBtn.type = 'button';
    delBtn.appendChild(icon('trash'));
    delBtn.appendChild(h('span', null, '删除'));
    delBtn.addEventListener('click', function () { doRemove([item]); });
    acts.appendChild(delBtn);
    body.appendChild(acts);

    // 历史版本（仅普通文件，按需展开查询）
    if (!item.dir && API.has('fs', 'revisions')) {
      var revSec = h('div', 'inspector-rev-section');
      var revBtn = h('button', 'btn btn-sm btn-ghost inspector-rev-toggle');
      revBtn.type = 'button';
      revBtn.id = 'btn-inspector-revisions';
      var revLeft = h('span', null);
      revLeft.style.display = 'inline-flex';
      revLeft.style.alignItems = 'center';
      revLeft.style.gap = '6px';
      revLeft.appendChild(icon('history'));
      revLeft.appendChild(h('span', null, '历史版本'));
      revBtn.appendChild(revLeft);
      var revChevron = h('span', 'muted', '展开');
      revBtn.appendChild(revChevron);
      var revBox = h('div', 'inspector-rev-box');
      revBox.hidden = true;
      var revLoaded = false;
      var revBusy = false;
      var revSeen = new Set();

      revBtn.addEventListener('click', async function () {
        if (!revBox.hidden) {
          revBox.hidden = true;
          revChevron.textContent = '展开';
          return;
        }
        revBox.hidden = false;
        revChevron.textContent = '收起';
        if (!revLoaded && !revBusy) await revisionPage(1);
      });
      async function revisionPage(page) {
        if (revBusy) return;
        revBusy = true;
        if (page === 1) { revBox.textContent = ''; revSeen.clear(); }
        var note = h('div', 'inspector-rev-empty', '正在读取历史版本…');
        revBox.appendChild(note);
        function more(label, number) {
          var next = h('button', 'btn btn-sm inspector-rev-next', label);
          next.type = 'button';
          next.addEventListener('click', function () { next.remove(); revisionPage(number); });
          revBox.appendChild(next);
        }
        try {
          var res = await API.fs.revisions({ fid: fidStr, page: page, size: 50 });
          if (!revBox.isConnected) return;
          var list = (res && Array.isArray(res.list)) ? res.list.filter(function (item) {
            if (revSeen.has(item.version)) return false;
            revSeen.add(item.version);
            return true;
          }) : [];
          revLoaded = true;
          note.remove();
          if (!list.length && page === 1) {
            revBox.appendChild(h('div', 'inspector-rev-empty', '暂无可用的历史版本记录'));
            return;
          }
          list.forEach(function (rv) {
            var row = h('div', 'inspector-rev-item');
            var left = h('div', 'inspector-rev-meta');
            left.appendChild(h('div', 'inspector-rev-time', fmtTime(rv.updatedAt) || ('版本 #' + rv.version)));
            var sub = h('div', 'inspector-rev-sub');
            sub.appendChild(h('span', null, fmtSize(rv.size)));
            if (rv.version) sub.appendChild(h('span', null, 'v' + rv.version));
            if (rv.current) sub.appendChild(h('span', 'inspector-rev-tag', '当前'));
            left.appendChild(sub);
            row.appendChild(left);
            if (!rv.current && API.has('fs', 'revertRevision')) {
              var rb = h('button', 'btn btn-sm', '恢复');
              rb.type = 'button';
              rb.addEventListener('click', async function () {
                var writeAccount = state.account;
                var ok = await confirmDialog({
                  title: '恢复历史版本',
                  message: '确认将「' + item.name + '」恢复到 ' + (fmtTime(rv.updatedAt) || ('版本 v' + rv.version)) + '？',
                  detail: '恢复后当前版本内容会被替换为该历史版本。',
                  confirmText: '恢复此版本'
                });
                if (!ok || !sameAccountSession(writeAccount)) return;
                try {
                  await API.fs.revertRevision({ _expectedSessionGeneration: writeAccount.sessionGeneration, fid: fidStr, version: rv.version });
                  if (!sameAccountSession(writeAccount)) return;
                  toast('ok', '已恢复到所选历史版本');
                  invalidateDirCache(state.fid);
                  item._infoLoaded = false;
                  reloadCurrent();
                  revLoaded = false;
                  revBox.hidden = true;
                  revChevron.textContent = '展开';
                } catch (err) {
                  reportError(err, '恢复历史版本失败');
                }
              });
              row.appendChild(rb);
            }
            revBox.appendChild(row);
          });
          if (list.length && res.hasMore) more('更多历史版本', page + 1);
        } catch (err) {
          note.remove();
          var e2 = API.normalizeError(err, '读取历史版本失败');
          more((e2.message || '读取失败') + ' · 重试', page);
        } finally { revBusy = false; }
      }
      revSec.appendChild(revBtn);
      revSec.appendChild(revBox);
      body.appendChild(revSec);
    }

    // 后台自动补齐文件夹真实大小 + 完整元信息（fs.info），同 fid 重复渲染不取消在途请求
    if (item.dir && API.has('fs', 'dirDetail') && !item._dirDetailPending) {
      var curDir = dirDetailCache.get(fidStr);
      if (!curDir) {
        item._dirDetailPending = true;
        var dirSeq = ++inspectorSeq;
        fetchDirDetail(fidStr).then(function (d) {
          item._dirDetailPending = false;
          if (!state.inspectorOpen || state.inspectorFid !== fidStr) return;
          if (d) {
            renderInspector(item);
            if (!d.finished) {
              setTimeout(function () {
                if (dirSeq !== inspectorSeq || !state.inspectorOpen || state.inspectorFid !== fidStr) return;
                fetchDirDetail(fidStr, { force: true }).then(function (d2) {
                  if (!state.inspectorOpen || state.inspectorFid !== fidStr) return;
                  if (d2) renderInspector(item);
                });
              }, 1200);
            }
          }
        }).catch(function () { item._dirDetailPending = false; });
      }
    }
    if (!item._infoLoaded && !item._infoPending && API.has('fs', 'info')) {
      item._infoPending = true;
      var infoListSeq = listSeq;
      var infoAccount = state.account;
      API.fs.info(fidStr).then(function (full) {
        item._infoPending = false;
        item._infoLoaded = true;
        if (full && typeof full === 'object') {
          Object.assign(item, full);
          item._infoLoaded = true;
          if (infoListSeq === listSeq && sameAccountSession(infoAccount) && state.inspectorOpen && state.inspectorFid === fidStr) {
            renderInspector(item);
          }
        }
      }).catch(function () { item._infoPending = false; });
    }
  }

  /* ================================================================== *
   * 云解压 / 在线浏览压缩包（支持目录钻取、密码解锁、勾选解压与同名覆盖）
   * ================================================================== */

  /* ================================================================== *
   * 空间占用明细弹窗（点击侧边栏空间卡片打开）
   * ================================================================== */

  function openStorageDetailModal() {
    if (!API.injected || needsLoginState()) return;
    var alive = true;
    openOverlay(function (ui) {
      ui.setResolve(function () { alive = false; });
      ui.panel.classList.add('dlg-storage');

      var head = h('div', 'dlg-head');
      head.appendChild(icon('cloud', 'dlg-ic'));
      head.appendChild(h('h3', 'dlg-title', '云盘空间占用明细'));
      ui.panel.appendChild(head);

      var body = h('div', 'dlg-body');
      var sumRow = h('div', 'storage-summary');
      var statFree = h('div', 'storage-stat');
      statFree.appendChild(h('span', 'storage-stat-k', '剩余可用空间'));
      var statFreeVal = h('span', 'storage-stat-v primary', '—');
      statFree.appendChild(statFreeVal);
      var statUsed = h('div', 'storage-stat');
      statUsed.appendChild(h('span', 'storage-stat-k', '已使用空间'));
      var statUsedVal = h('span', 'storage-stat-v', '—');
      statUsed.appendChild(statUsedVal);
      var statTotal = h('div', 'storage-stat');
      statTotal.appendChild(h('span', 'storage-stat-k', '账号总容量'));
      var statTotalVal = h('span', 'storage-stat-v', '—');
      statTotal.appendChild(statTotalVal);
      sumRow.appendChild(statFree);
      sumRow.appendChild(statUsed);
      sumRow.appendChild(statTotal);
      body.appendChild(sumRow);

      var stack = h('div', 'storage-stack');
      body.appendChild(stack);

      var rowsBox = h('div', 'storage-rows');
      rowsBox.appendChild(h('div', 'picker-loading', '正在读取各来源空间占用…'));
      body.appendChild(rowsBox);
      ui.panel.appendChild(body);

      var foot = h('div', 'dlg-foot');
      var recycleBtn = h('button', 'btn btn-sm', '打开回收站释放空间');
      recycleBtn.type = 'button';
      recycleBtn.id = 'storage-btn-recycle';
      recycleBtn.addEventListener('click', function () {
        ui.close(null);
        setView('recycle');
      });
      var refreshBtn = h('button', 'btn btn-sm', '刷新数据');
      refreshBtn.type = 'button';
      refreshBtn.id = 'storage-btn-refresh';
      var closeBtn = h('button', 'btn btn-primary', '关闭');
      closeBtn.type = 'button';
      closeBtn.addEventListener('click', function () { ui.close(null); });
      foot.appendChild(recycleBtn);
      foot.appendChild(refreshBtn);
      foot.appendChild(closeBtn);
      ui.panel.appendChild(foot);

      function paintSummary() {
        var q = state.quota;
        if (q && q.total > 0) {
          statFreeVal.textContent = fmtSize(freeBytesOf(q));
          statUsedVal.textContent = fmtSize(Math.max(0, Number(q.used) || 0));
          statTotalVal.textContent = fmtSize(q.total);
        }
      }

      async function loadBreakdown() {
        paintSummary();
        refreshBtn.disabled = true;
        rowsBox.textContent = '';
        rowsBox.appendChild(h('div', 'picker-loading', '正在读取各来源空间占用…'));
        refreshQuota(true).then(function () { if (alive) paintSummary(); });
        var detail = API.has('fs', 'storageDetail') ? await API.fs.storageDetail().catch(function () { return null; }) : null;
        if (!alive) return;
        refreshBtn.disabled = false;
        paintSummary();
        var rawList = (detail && Array.isArray(detail.items))
          ? detail.items
          : ((detail && Array.isArray(detail.list)) ? detail.list : []);
        var list = rawList.slice();
        list = list.filter(function (x) { return (Number(x.size) || 0) > 0 || (Number(x.count) || 0) > 0; });
        list.sort(function (a, b) { return (Number(b.size) || 0) - (Number(a.size) || 0); });

        stack.textContent = '';
        rowsBox.textContent = '';
        if (!list.length) {
          rowsBox.appendChild(h('div', 'picker-empty', '暂无空间分类明细，已为你刷新最新剩余容量。'));
          return;
        }
        var sumSize = list.reduce(function (acc, x) { return acc + (Number(x.size) || 0); }, 0);
        var base = Math.max(sumSize, (state.quota && state.quota.used) || 0, 1);
        list.forEach(function (entry) {
          var key = String(entry.key || entry.srcName || '').toUpperCase();
          var mapped = STORAGE_SRC_META[key];
          var meta = {
            label: (mapped && mapped.label) || entry.label || entry.key || entry.srcName || '其他',
            color: (mapped && mapped.color) || '#64748B'
          };
          var sz = Number(entry.size) || 0;
          var pct = (sz / base) * 100;
          if (sz > 0) {
            var seg = h('div', 'storage-stack-seg');
            seg.style.width = Math.max(1.2, pct).toFixed(2) + '%';
            seg.style.background = meta.color;
            seg.title = meta.label + '：' + fmtSize(sz);
            stack.appendChild(seg);
          }
          var row = h('div', 'storage-row');
          var dot = h('span', 'storage-dot');
          dot.style.background = meta.color;
          row.appendChild(dot);
          row.appendChild(h('span', 'storage-name', meta.label));
          row.appendChild(h('span', 'storage-count', entry.count > 0 ? (fmtInt(entry.count) + ' 项') : ''));
          row.appendChild(h('span', 'storage-size', sz > 0 ? fmtSize(sz) : '0 B'));
          rowsBox.appendChild(row);
        });
      }

      refreshBtn.addEventListener('click', loadBreakdown);
      loadBreakdown();
    });
  }

  /* ================================================================== *
   * 回收站视图（极简查看、还原、彻底删除、清空释放空间）
   * ================================================================== */

  function updateRecycleControls() {
    if (!el.recycleCheckAll) return;
    var items = state.recycle.items || [];
    var selCount = state.recycle.selected.size;
    el.recycleCheckAll.checked = items.length > 0 && selCount >= items.length;
    el.recycleCheckAll.indeterminate = selCount > 0 && selCount < items.length;
    el.recycleCheckAll.disabled = items.length === 0;
    if (el.btnRecycleRecover) el.btnRecycleRecover.disabled = selCount === 0;
    if (el.btnRecycleRemove) el.btnRecycleRemove.disabled = selCount === 0;
    if (el.btnRecycleClear) el.btnRecycleClear.disabled = items.length === 0 && !state.recycle.total;
    if (el.recycleSummary) {
      if (!API.injected) el.recycleSummary.textContent = '未连接后端';
      else if (needsLoginState()) el.recycleSummary.textContent = '请先登录';
      else if (selCount > 0) el.recycleSummary.textContent = '已选 ' + selCount + ' / ' + (state.recycle.total || items.length) + ' 项';
      else if (state.recycle.loadedOnce) el.recycleSummary.textContent = '共 ' + (state.recycle.total || items.length) + ' 项 · 到期自动清理';
      else el.recycleSummary.textContent = '';
    }
  }

  function renderRecycle() {
    if (!el.recycleList) return;
    var box = el.recycleList;
    box.textContent = '';
    if (el.recycleFoot) el.recycleFoot.textContent = '';
    updateRecycleControls();

    if (!API.injected) {
      var nb = h('div', 'empty');
      nb.appendChild(icon('trash', 'empty-ic'));
      nb.appendChild(h('div', 'empty-title', '未注入桥接层，无法访问回收站'));
      box.appendChild(nb);
      return;
    }
    if (needsLoginState()) {
      var nl = h('div', 'empty');
      nl.appendChild(icon('cloud', 'empty-ic'));
      nl.appendChild(h('div', 'empty-title', '登录夸克账号后可查看并还原回收站文件'));
      var lb = h('button', 'btn btn-primary empty-action', '登录夸克账号');
      lb.type = 'button';
      lb.addEventListener('click', doQrLogin);
      nl.appendChild(lb);
      box.appendChild(nl);
      return;
    }
    if (state.recycle.loading && !state.recycle.items.length) {
      box.appendChild(h('div', 'picker-loading', '正在加载回收站…'));
      return;
    }
    var items = state.recycle.items || [];
    if (!items.length) {
      if (state.recycle.error) {
        var er = h('div', 'empty empty-error');
        er.appendChild(icon('warn', 'empty-ic'));
        er.appendChild(h('div', 'empty-title', '回收站加载失败'));
        er.appendChild(h('div', 'empty-sub', state.recycle.error));
        var retryRec = h('button', 'btn btn-primary empty-action', '重新加载');
        retryRec.type = 'button';
        retryRec.addEventListener('click', function () { loadRecycle({ reset: true }); });
        er.appendChild(retryRec);
        box.appendChild(er);
        return;
      }
      var em = h('div', 'empty');
      em.appendChild(icon('trash', 'empty-ic'));
      em.appendChild(h('div', 'empty-title', '回收站是空的'));
      em.appendChild(h('div', 'empty-sub', '已删除的文件会暂存在这里，支持随时还原或彻底清理释放空间。'));
      box.appendChild(em);
      return;
    }

    items.forEach(function (it) {
      var rid = String(it.recordId || it.fid);
      var selected = state.recycle.selected.has(rid);
      var row = h('div', 'recycle-row' + (selected ? ' selected' : ''));
      row.dataset.recordId = rid;
      row.setAttribute('role', 'listitem');

      var cbCell = h('span', 'cb-cell');
      var cbLabel = h('label', 'cb');
      var cb = h('input');
      cb.type = 'checkbox';
      cb.checked = selected;
      cb.setAttribute('aria-label', '选择 ' + it.name);
      cb.addEventListener('change', function () {
        if (cb.checked) state.recycle.selected.add(rid);
        else state.recycle.selected.delete(rid);
        row.classList.toggle('selected', cb.checked);
        updateRecycleControls();
      });
      cbLabel.appendChild(cb);
      cbLabel.appendChild(h('i'));
      cbCell.appendChild(cbLabel);
      row.appendChild(cbCell);

      var nameCol = h('span', 'col-name');
      var icWrap = h('span', 'fileicon ' + catClass(it));
      icWrap.appendChild(icon(iconFor(it)));
      var fname = h('span', 'fname', it.name);
      fname.title = it.name;
      nameCol.appendChild(icWrap);
      nameCol.appendChild(fname);
      row.appendChild(nameCol);

      var originText = it.pdirName || '全部文件';
      var originEl = h('span', 'recycle-origin', originText);
      originEl.title = originText;
      row.appendChild(originEl);

      row.appendChild(h('span', 'col-size', it.dir ? '—' : fmtSize(it.size)));

      var days = it.remainMs > 0 ? Math.max(1, Math.ceil(it.remainMs / 86400000)) : 0;
      var remainText = days > 0 ? (days + ' 天') : '即将清理';
      row.appendChild(h('span', 'recycle-remain' + (days <= 3 ? ' soon' : ''), remainText));

      var ops = h('span', 'col-ops');
      var recBtn = h('button', 'op');
      recBtn.type = 'button';
      recBtn.title = '还原到原位置';
      recBtn.setAttribute('aria-label', '还原 ' + it.name);
      recBtn.appendChild(icon('restore'));
      recBtn.addEventListener('click', function () { doRecycleRecover([it]); });
      ops.appendChild(recBtn);

      var delBtn = h('button', 'op danger');
      delBtn.type = 'button';
      delBtn.title = '彻底删除';
      delBtn.setAttribute('aria-label', '彻底删除 ' + it.name);
      delBtn.appendChild(icon('trash'));
      delBtn.addEventListener('click', function () { doRecycleRemove([it]); });
      ops.appendChild(delBtn);
      row.appendChild(ops);

      box.appendChild(row);
    });

    if (el.recycleFoot) {
      if (state.recycle.hasMore) {
        var more = h('button', 'btn btn-sm', state.recycle.loading ? '加载中…' : '加载更多');
        more.type = 'button';
        more.disabled = !!state.recycle.loading;
        more.addEventListener('click', function () {
          if (more.disabled || state.recycle.loading) return;
          more.disabled = true;
          more.textContent = '加载中…';
          loadRecycle({ append: true });
        });
        var wrap = h('div', 'foot-line');
        wrap.appendChild(more);
        el.recycleFoot.appendChild(wrap);
      } else {
        el.recycleFoot.appendChild(h('div', 'foot-line muted', '共 ' + items.length + ' 项'));
      }
    }
  }

  function clearPendingRecycleTimer() {
    if (pendingRecycleTimer) {
      clearTimeout(pendingRecycleTimer);
      pendingRecycleTimer = null;
    }
  }

  function scheduleRecycleFollowUp(delayMs, accountSnap) {
    clearPendingRecycleTimer();
    if (!(delayMs > 0)) return;
    pendingRecycleTimer = setTimeout(function () {
      pendingRecycleTimer = null;
      if (accountSnap && !sameAccountSession(accountSnap)) return;
      if (state.view === 'recycle' && !needsLoginState()) {
        loadRecycle({ reset: true, silent: true });
      }
    }, delayMs);
  }

  function scheduleRecycleSync(followUpDelayMs, accountSnap) {
    clearPendingRecycleTimer();
    if (accountSnap && !sameAccountSession(accountSnap)) return;
    if (state.view === 'recycle') {
      pendingRecycleRefresh = false;
      loadRecycle({ reset: true, silent: true });
      scheduleRecycleFollowUp(followUpDelayMs, accountSnap);
    } else {
      pendingRecycleRefresh = true;
    }
  }

  async function loadRecycle(opts) {
    var o = opts || {};
    var silent = !!o.silent;
    if (!API.injected || needsLoginState() || !API.has('recycle', 'list')) {
      renderRecycle();
      return;
    }
    if (o.append && state.recycle.loading) return;
    var seq = o.append ? recycleSeq : ++recycleSeq;
    var nextPage = o.append ? (state.recycle.page + 1) : 1;
    state.recycle.loading = true;
    if (!o.append) state.recycle.error = '';
    if (!o.append && !silent) {
      state.recycle.selected.clear();
      renderRecycle();
    }
    try {
      if (!o.append && !silent && state.settings.expiryNotice) checkExpiry();
      var res = await API.recycle.list({ page: nextPage, size: 50 });
      if (seq !== recycleSeq) return;
      var list = (res && Array.isArray(res.list)) ? res.list : [];
      var previousCount = o.append ? state.recycle.items.length : 0;
      if (o.append) {
        var seenIds = new Set(state.recycle.items.map(function (x) { return String(x.recordId || x.fid); }));
        list.forEach(function (it) {
          var id = String(it.recordId || it.fid);
          if (!seenIds.has(id)) {
            seenIds.add(id);
            state.recycle.items.push(it);
          }
        });
      } else {
        state.recycle.items = list;
      }
      state.recycle.page = nextPage;
      state.recycle.error = '';
      state.recycle.total = (res && typeof res.total === 'number' && res.total > 0) ? res.total : state.recycle.items.length;
      state.recycle.hasMore = !!(res && res.hasMore) && state.recycle.items.length > previousCount;
      if (res && res.hasMore && !state.recycle.hasMore) {
        recordDiag('warn', 'recycle', 'PAGE_NO_PROGRESS');
        toast('warn', '回收站没有返回新项目，已停止翻页。');
      }
      state.recycle.loadedOnce = true;
      if (silent && !o.append && state.recycle.selected.size) {
        var presentIds = new Set(state.recycle.items.map(function (x) { return String(x.recordId || x.fid); }));
        Array.from(state.recycle.selected).forEach(function (rid) {
          if (!presentIds.has(rid)) state.recycle.selected.delete(rid);
        });
      }
    } catch (err) {
      if (seq !== recycleSeq) return;
      var ne = API.normalizeError(err, '读取回收站失败');
      if (!o.append && !state.recycle.items.length) {
        state.recycle.error = friendlyErrorMessage(ne, '读取回收站失败');
      }
      if (!silent) reportError(err, '读取回收站失败');
    } finally {
      if (seq === recycleSeq) {
        state.recycle.loading = false;
        renderRecycle();
      }
    }
  }

  async function waitAcceptedTask(accepted, account) {
    if (!accepted || accepted.done === true || !accepted.taskId) return { status: 'done' };
    for (var i = 0; i < TASK_POLL_MAX; i++) {
      await sleep(TASK_POLL_MS);
      if (account && !sameAccountSession(account)) return { status: 'canceled' };
      var arr = await API.fs.taskStatus({ taskIds: [accepted.taskId], _expectedSessionGeneration: account && account.sessionGeneration });
      var st = Array.isArray(arr) ? arr[0] : arr;
      if (st && (st.failed === true || st.status === 3)) {
        throw API.normalizeError({ code: 'TASK_FAILED', message: st.message || '云端任务执行失败' });
      }
      if (st && st.done === true) return { status: 'done' };
    }
    return { status: 'timeout' };
  }

  function removeRecycleLocally(recordIds) {
    var drop = new Set((recordIds || []).map(String));
    if (!drop.size) return;
    state.recycle.items = state.recycle.items.filter(function (x) { return !drop.has(String(x.recordId)); });
    drop.forEach(function (id) { state.recycle.selected.delete(id); });
    state.recycle.total = Math.max(0, state.recycle.total - drop.size);
    renderRecycle();
  }

  async function doRecycleRecover(items) {
    var writeAccount = state.account;
    if (!ensureLoggedInForWrite('还原')) return;
    var list = (items || []).filter(Boolean);
    if (!list.length) return;
    var rids = list.map(function (x) { return x.recordId; });
    var waitingToast = null;
    try {
      var accepted = await API.recycle.recover({ _expectedSessionGeneration: writeAccount.sessionGeneration, recordIds: rids });
      if (!sameAccountSession(writeAccount)) return;
      invalidateDirCache();
      if (accepted && accepted.taskId && accepted.done !== true) {
        waitingToast = toast('info', '正在提交还原请求并等待云端确认…', 30000, { dedup: false });
      }
      var res = await waitAcceptedTask(accepted, writeAccount);
      if (waitingToast) waitingToast.dismiss();
      if (!sameAccountSession(writeAccount)) return;
      if (res && res.status === 'timeout') {
        toast('warn', '还原任务仍在云端后台处理中，请稍后刷新查看');
      } else {
        removeRecycleLocally(rids);
        toast('ok', '已还原 ' + list.length + ' 个项目到原目录');
      }
      loadRecycle({ reset: true });
      silentRefreshAccountAndQuota({ force: true });
    } catch (err) {
      if (waitingToast) waitingToast.dismiss();
      if (!sameAccountSession(writeAccount)) return;
      reportError(err, '还原失败');
      loadRecycle({ reset: true, silent: true });
    }
  }

  async function doRecycleRemove(items) {
    var writeAccount = state.account;
    if (!ensureLoggedInForWrite('彻底删除')) return;
    var list = (items || []).filter(Boolean);
    if (!list.length) return;
    var ok = await confirmDialog({
      title: '确认彻底删除',
      message: '即将彻底删除选中的 ' + list.length + ' 个项目，删除后无法找回。',
      detail: '彻底删除将释放对应的云盘空间。',
      confirmText: '彻底删除',
      danger: true,
      list: list.map(function (i) { return i.name + (i.dir ? '（文件夹）' : ''); })
    });
    if (!ok || !sameAccountSession(writeAccount)) return;
    var rids = list.map(function (x) { return x.recordId; });
    var waitingToast = null;
    try {
      var accepted = await API.recycle.remove({ _expectedSessionGeneration: writeAccount.sessionGeneration, recordIds: rids, clearAll: false });
      if (!sameAccountSession(writeAccount)) return;
      if (accepted && accepted.taskId && accepted.done !== true) {
        waitingToast = toast('info', '正在提交删除请求并等待云端确认…', 30000, { dedup: false });
      }
      var res = await waitAcceptedTask(accepted, writeAccount);
      if (waitingToast) waitingToast.dismiss();
      if (!sameAccountSession(writeAccount)) return;
      if (res && res.status === 'timeout') {
        toast('warn', '删除任务仍在云端后台处理中，请稍后刷新查看');
      } else {
        removeRecycleLocally(rids);
        toast('ok', '已彻底删除 ' + list.length + ' 个项目');
      }
      loadRecycle({ reset: true });
      silentRefreshAccountAndQuota({ force: true });
    } catch (err) {
      if (waitingToast) waitingToast.dismiss();
      if (!sameAccountSession(writeAccount)) return;
      reportError(err, '彻底删除失败');
      loadRecycle({ reset: true, silent: true });
    }
  }

  async function doRecycleClearAll() {
    var writeAccount = state.account;
    if (!ensureLoggedInForWrite('清空回收站')) return;
    var ok = await confirmDialog({
      title: '确认清空回收站',
      message: '即将永久清空回收站中的全部文件，此操作不可撤销！',
      detail: '清空后所有文件将无法恢复，并会立即释放云盘占用空间。',
      confirmText: '清空回收站',
      danger: true
    });
    if (!ok || !sameAccountSession(writeAccount)) return;
    var waitingToast = null;
    try {
      var accepted = await API.recycle.remove({ _expectedSessionGeneration: writeAccount.sessionGeneration, clearAll: true });
      if (!sameAccountSession(writeAccount)) return;
      if (accepted && accepted.taskId && accepted.done !== true) {
        waitingToast = toast('info', '正在清空回收站并等待云端确认…', 30000, { dedup: false });
      }
      var res = await waitAcceptedTask(accepted, writeAccount);
      if (waitingToast) waitingToast.dismiss();
      if (!sameAccountSession(writeAccount)) return;
      if (res && res.status === 'timeout') {
        toast('warn', '清空回收站任务仍在云端后台处理中，请稍后刷新查看');
      } else {
        state.recycle.items = [];
        state.recycle.selected.clear();
        state.recycle.total = 0;
        renderRecycle();
        toast('ok', '回收站已清空');
      }
      loadRecycle({ reset: true });
      silentRefreshAccountAndQuota({ force: true });
    } catch (err) {
      if (waitingToast) waitingToast.dismiss();
      if (!sameAccountSession(writeAccount)) return;
      reportError(err, '清空回收站失败');
      loadRecycle({ reset: true, silent: true });
    }
  }

  /* ================================================================== *
   * 文件操作
   * ================================================================== */

  var OPS = [
    { key: 'preview', title: '预览', icon: 'preview' },
    { key: 'unarchive', title: '云解压 / 浏览', icon: 'file-archive' },
    { key: 'download', title: '下载', icon: 'download' },
    { key: 'rename', title: '重命名', icon: 'rename' },
    { key: 'move', title: '移动到', icon: 'move' },
    { key: 'copy', title: '复制到', icon: 'copy' },
    { key: 'remove', title: '删除', icon: 'trash', danger: true }
  ];

  function currentDirName() {
    var c = state.crumbs[state.crumbs.length - 1];
    return c ? c.name : '全部文件';
  }

  function previewType(item) {
    if (!item || item.dir || !API.has('preview','open')) return '';
    var key = /\.(mp4|m4v|webm|mov|mkv|mp3|wav|flac|ogg|oga|aac|m4a)$/i.test(item.name) ? 'mediaPlayback'
      : /\.(png|jpe?g|gif|webp|avif)$/i.test(item.name) ? 'imagePreview'
      : /\.(pdf|docx?|pptx?|xlsx?)$/i.test(item.name) ? 'documentPreview'
      : /\.(txt|log|md|csv|json|lrc|srt|vtt)$/i.test(item.name) ? 'textPreview' : '';
    return key;
  }
  function previewKey(item) {
    var key = previewType(item);
    return state.settings[key] ? key : '';
  }
  function previewLabel(item) { return previewKey(item) === 'mediaPlayback' ? '在线播放' : '预览'; }

  async function openItem(item, suggest) {
    if (!item) return;
    if (item.dir) { navigate(item.fid, item.name, item.pdirFid); return; }
    var sessionId = sessionViewId;
    var key = previewKey(item);
    if (!key && suggest) {
      var type = previewType(item);
      if (type && (suggest === 'manual' || !mutedHints.has(type)) && API.has('settings', 'set') &&
          !(type === 'imagePreview' && item.size > 16 * 1024 * 1024)) {
        offerPreview(item, type);
        return;
      }
    }
    if (key) {
      var preview = await getOptional('preview', { API, recordDiag, h, icon, state, loadPage, previewKey, toast, openOverlay, downloadItems, fmtSize, memberLabel: function () { return state.account && state.account.memberLabel; } });
      if (preview && sessionId === sessionViewId && previewKey(item)) preview.open(item, key);
      return;
    }
    downloadItems([item]);
  }

  /** 从当前视图中即时移除已删除/已移走的项目，让界面立即响应无需等待异步任务轮询结束。 */
  function removeItemsLocally(fids) {
    if (!Array.isArray(fids) || !fids.length) return 0;
    var drop = new Set(fids.map(function (id) { return String(id); }));
    var removed = 0;
    var next = [];
    for (var i = 0; i < state.items.length; i++) {
      var it = state.items[i];
      var key = it && it.fid !== undefined && it.fid !== null ? String(it.fid) : '';
      if (key && drop.has(key)) {
        delete state.itemMap[key];
        state.selected.delete(key);
        dirDetailCache.delete(key);
        removed += 1;
      } else {
        next.push(it);
      }
    }
    dirDetailCache.delete(String(state.fid));
    if (state.inspectorFid && drop.has(String(state.inspectorFid))) {
      state.inspectorFid = null;
    }
    if (!removed) return 0;
    state.items = next;
    fileIndex = null;
    if (typeof state.total === 'number' && state.total >= 0) {
      state.total = Math.max(0, state.total - removed);
    }
    listVersion += 1;
    renderRows(listSeq, true);
    if (!state.items.length && !state.hasMore) {
      renderEmpty(state.mode === 'search' ? '没有找到匹配的文件' : '此文件夹为空', false);
    }
    updateSelectAll();
    renderStatusBar();
    renderInspector();
    return removed;
  }

  /** 目录分页加载：把一条异步任务受理结果轮询到结束，失效缓存并按需刷新当前目录。 */
  async function awaitTask(accepted, what, originFid, extraInvalidateFid, opts) {
    var srcFid = originFid !== undefined ? String(originFid) : String(state.fid);
    var accountSnap = state.account;
    var o = opts || {};
    var removedSet = (Array.isArray(o.removedFids) && o.removedFids.length)
      ? new Set(o.removedFids.map(function (id) { return String(id); }))
      : null;
    var expectedFid = o.expectedFid ? String(o.expectedFid) : '';
    var expectedName = o.expectedName ? String(o.expectedName) : '';
    var hasExpectedFolder = function () {
      if (expectedFid && state.itemMap[expectedFid]) return true;
      if (expectedName) {
        return state.items.some(function (it) { return it && it.dir && it.name === expectedName; });
      }
      return false;
    };
    var maybeRefresh = function (allowRetry) {
      if (!sameAccountSession(accountSnap)) return;
      invalidateDirCache(srcFid);
      dirDetailCache.delete(srcFid);
      if (extraInvalidateFid !== undefined && extraInvalidateFid !== null) {
        invalidateDirCache(String(extraInvalidateFid));
        dirDetailCache.delete(String(extraInvalidateFid));
      }
      var inTargetDir = state.view === 'files' && (state.mode === 'search' || String(state.fid) === srcFid);
      if (inTargetDir) {
        var refreshPromise = reloadCurrentAsync();
        // 云端删除/移动大文件夹偶发短暂最终一致性延迟：若刷新后仍出现已删 fid，1.2s 后静默再校对一次
        if (allowRetry && removedSet && removedSet.size) {
          setTimeout(function () {
            if (!sameAccountSession(accountSnap)) return;
            if (state.view !== 'files' || (state.mode !== 'search' && String(state.fid) !== srcFid)) return;
            var stillPresent = false;
            removedSet.forEach(function (fid) {
              if (state.itemMap[fid]) stillPresent = true;
            });
            if (stillPresent) {
              invalidateDirCache(srcFid);
              loadPage({ reset: true, silent: true, preserveSelection: true });
            }
          }, 1200);
        }
        // 新建文件夹偶发短暂云端最终一致性延迟：若首刷未包含新建目录，按退避静默校对直到出现或达到上限
        if (allowRetry && (expectedFid || expectedName)) {
          Promise.resolve(refreshPromise).catch(function () {}).then(async function () {
            if (!sameAccountSession(accountSnap)) return;
            if (state.view !== 'files' || state.mode !== 'browse' || String(state.fid) !== srcFid) return;
            if (hasExpectedFolder()) return;
            var delays = [650, 1400, 2600];
            for (var r = 0; r < delays.length; r++) {
              await sleep(delays[r]);
              if (!sameAccountSession(accountSnap)) return;
              if (state.view !== 'files' || state.mode !== 'browse' || String(state.fid) !== srcFid) return;
              if (hasExpectedFolder()) return;
              invalidateDirCache(srcFid);
              dirDetailCache.delete(srcFid);
              try {
                await loadPage({ reset: true, silent: true, preserveSelection: true });
              } catch (_) {
                return;
              }
              if (hasExpectedFolder()) return;
            }
          });
        }
      } else {
        pendingFilesRefresh = true;
      }
      if (what === '删除' || what === '复制') {
        silentRefreshAccountAndQuota({ force: true });
      }
      if (what === '删除') {
        scheduleRecycleSync(allowRetry ? 1500 : 0, accountSnap);
      }
    };
    if (!accepted) { setTimeout(function () { maybeRefresh(true); }, 700); return; }
    if (accepted.done === true) { setTimeout(function () { maybeRefresh(true); }, 260); return; }
    var taskId = accepted.taskId;
    if (!taskId) { setTimeout(function () { maybeRefresh(true); }, 900); return; }
    for (var i = 0; i < TASK_POLL_MAX; i++) {
      await sleep(TASK_POLL_MS);
      if (!sameAccountSession(accountSnap)) return;
      try {
        var arr = await API.fs.taskStatus({ taskIds: [taskId] });
        var st = Array.isArray(arr) ? arr[0] : arr;
        if (st && (st.failed === true || st.status === 3)) {
          if (o && typeof o.onFailed === 'function') o.onFailed(st);
          reportError({ code: 'TASK_FAILED', message: st.message || ((what || '任务') + '执行失败') });
          maybeRefresh(false);
          return;
        }
        if (st && st.done === true) {
          maybeRefresh(true);
          if (what) toast('ok', what + '完成');
          return;
        }
      } catch (err) {
        reportError(err, '任务状态查询失败，尚未确认操作完成');
        maybeRefresh(false);
        return;
      }
    }
    toast('warn', '尚未确认任务完成，请刷新后检查结果');
    maybeRefresh(false);
  }

  function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  function ensureLoggedInForWrite(actionName) {
    if (!API.injected) { toast('warn', '未注入桥接层，无法' + actionName); return false; }
    if (needsLoginState()) {
      toast('warn', state.expired ? '登录状态已失效，请重新登录后再' + actionName : '请先登录夸克账号后再' + actionName);
      return false;
    }
    return true;
  }

  var FOLDER_DOWNLOAD_CONFIRM_THRESHOLD = 200;
  var folderDownloadScanning = false;
  var activeFolderScan = null;

  /** Add pages and children as requests finish, including when only one root was selected. */
  async function collectDownloadEntries(items, signal, account, onProgress) {
    var entries = [];
    var queue = [];
    var seenDirs = new Set();
    var seenRootNames = new Set();
    var scannedDirs = 0;
    var failedDirs = 0;

    function addFolder(item, parent) {
      var fid = String(item.fid);
      if (seenDirs.has(fid)) return;
      seenDirs.add(fid);
      var name = String(item.name || '未命名文件夹').trim() || '未命名文件夹';
      if (!parent.length) {
        var base = name;
        var suffix = 2;
        while (seenRootNames.has(name)) name = base + ' (' + suffix++ + ')';
        seenRootNames.add(name);
      }
      queue.push({ fid: fid, relDir: parent.concat(name), page: 1, pages: new Set(), files: new Set() });
    }

    items.filter(function (item) { return item && item.fid; }).forEach(function (item) {
      if (item.dir) addFolder(item, []);
      else entries.push({
        fid: String(item.fid),
        name: item.name || String(item.fid),
        size: sanitizeDownloadSize(item),
        relDir: []
      });
    });

    return new Promise(function (resolve, reject) {
      var active = 0;
      var failure = null;
      var head = 0;
      var reportedAt = 0;
      function canceled() { return signal.aborted || !sameAccountSession(account); }
      function finish() {
        signal.removeEventListener('abort', finish);
        if (failure && !canceled()) reject(failure);
        else resolve({ entries: entries, scannedDirs: scannedDirs, failedDirs: failedDirs, canceled: canceled() });
      }
      signal.addEventListener('abort', finish, { once: true });
      async function readPage(job) {
        if (job.page === 1) scannedDirs += 1;
        try {
          var response = await API.fs.list({ pdirFid: job.fid, page: job.page, size: 100 });
          if (canceled() || failure) return;
          var list = response && response.list;
          if (!Array.isArray(list)) { failedDirs += 1; return; }
          var fingerprint = JSON.stringify(list.map(function (item) { return item && item.fid; }));
          if (job.pages.has(fingerprint) || (!list.length && response.hasMore)) {
            failedDirs += 1;
            return;
          }
          if (response.hasMore) job.pages.add(fingerprint);
          list.forEach(function (item) {
            if (!item || !item.fid) return;
            var fid = String(item.fid);
            if (item.dir) addFolder(item, job.relDir);
            else if (!job.files.has(fid)) {
              job.files.add(fid);
              entries.push({
                fid: fid,
                name: item.name || fid,
                size: sanitizeDownloadSize(item),
                relDir: job.relDir
              });
            }
          });
          if (response.hasMore && list.length) {
            job.page += 1;
            queue.push(job);
          }
          if (Date.now() - reportedAt >= 250) {
            reportedAt = Date.now();
            onProgress(scannedDirs, entries.length);
          }
        } catch (err) {
          if (canceled()) return;
          if (API.isNeedLogin(err)) failure = err;
          else failedDirs += 1;
        }
      }
      function feed() {
        while (!failure && !canceled() && active < 4 && head < queue.length) {
          var job = queue[head];
          queue[head++] = null;
          active += 1;
          readPage(job).finally(function () { active -= 1; feed(); });
        }
        if (head >= 1024) {
          queue = queue.slice(head);
          head = 0;
        }
        if (!active) finish();
      }
      feed();
    });
  }

  function extractQuarkShareLinks(rawText) {
    var text = String(rawText || '').slice(0, 16384);
    var re = /pan\.quark\.cn\/s\/([A-Za-z0-9_-]{6,64})/gi;
    var hits = [];
    var m;
    while ((m = re.exec(text)) !== null) {
      hits.push({ start: m.index, end: m.index + m[0].length, pwdId: m[1] });
    }
    var byId = Object.create(null);
    var out = [];
    var pickPwdFromQuery = function (tail) {
      var seg = tail.split(/[\s"'()>\]]|[，。！]/)[0] || '';
      var qm = seg.match(/[?&]pwd=([A-Za-z0-9]{4})(?![A-Za-z0-9])/i);
      return qm ? qm[1] : '';
    };
    var pickPwdFromText = function (slice) {
      var km = String(slice || '').match(/(?:提取码|访问码|密码|pwd|码)[\s:：=为是【\[（(]*([A-Za-z0-9]{4})(?![A-Za-z0-9])/i);
      return km ? km[1] : '';
    };
    for (var i = 0; i < hits.length; i++) {
      var h0 = hits[i];
      var nextStart = (i + 1 < hits.length) ? hits[i + 1].start : text.length;
      var tail = text.slice(h0.end);
      var afterSlice = text.slice(h0.end, Math.min(nextStart, h0.end + 160));
      var passcode = pickPwdFromQuery(tail) || pickPwdFromText(afterSlice);
      if (!passcode && hits.length === 1 && h0.start > 0) {
        passcode = pickPwdFromText(text.slice(Math.max(0, h0.start - 64), h0.start));
      }
      var key = h0.pwdId;
      if (byId[key]) {
        if (!byId[key].passcode && passcode) byId[key].passcode = passcode;
        continue;
      }
      var entry = {
        pwdId: h0.pwdId,
        passcode: passcode || '',
        url: 'https://pan.quark.cn/s/' + h0.pwdId
      };
      byId[key] = entry;
      out.push(entry);
    }
    return out;
  }

  async function downloadItems(items, opts) {
    var o = opts || {};
    if (!ensureLoggedInForWrite('下载')) return;
    var selected = (items || []).filter(Boolean);
    if (!selected.length) { toast('warn', '请先选择要下载的项目'); return; }
    var account = state.account;
    var hasDirs = selected.some(function (item) { return !!item.dir; });
    if (hasDirs && folderDownloadScanning) {
      toast('info', '正在处理已选文件夹，请稍候');
      return;
    }
    if (hasDirs) folderDownloadScanning = true;
    var queued = 0;
    try {
      var dir = state.settings.downloadDir;
      if (o.pickDir || state.settings.askDownloadDir || !dir) {
        var hadDefault = !!dir;
        try { dir = await API.dialog.saveDir(dir || undefined); }
        catch (err) { reportError(err, '选择下载目录失败'); return; }
        if (!dir) { toast('warn', '未选择下载目录，已取消下载'); return; }
        if (!hadDefault) await saveSettings({ downloadDir: dir });
      }
      if (!sameAccountSession(account)) return;

      var entries;
      if (hasDirs) {
        var scan = new AbortController();
        activeFolderScan = scan;
        banner('folder-download-scan', 'info', '正在扫描文件夹', [
          { label: '取消扫描', onClick: function () { scan.abort(); clearBanner('folder-download-scan'); } }
        ]);
        var collected;
        try {
          collected = await collectDownloadEntries(selected, scan.signal, account, function (dirs, files) {
            var label = el.banners.querySelector('[data-banner="folder-download-scan"] .banner-text');
            if (label) label.textContent = '正在扫描 · ' + dirs + ' 个目录 · 已找到 ' + files + ' 个文件';
          });
        } catch (err) { reportError(err, '扫描文件夹内容失败'); return; }
        finally {
          activeFolderScan = null;
          clearBanner('folder-download-scan');
        }
        if (collected.canceled) { toast('info', '已停止扫描'); return; }
        entries = collected.entries;
        if (!entries.length) {
          toast('warn', collected.failedDirs ? '文件夹读取失败，请重试' : '所选文件夹内没有可下载的文件');
          return;
        }
        if (entries.length > FOLDER_DOWNLOAD_CONFIRM_THRESHOLD || collected.failedDirs) {
          var confirmed = await confirmDialog({
            title: collected.failedDirs ? '部分文件夹未能完整读取' : '确认批量下载文件夹',
            message: '已找到 ' + entries.length + ' 个文件，扫描了 ' + collected.scannedDirs + ' 个目录。',
            detail: collected.failedDirs
              ? collected.failedDirs + ' 个目录未能完整读取。可以下载已找到的文件，或取消后重试。'
              : '确认后将全部加入下载队列并保留目录结构。',
            confirmText: '下载 ' + entries.length + ' 个文件'
          });
          if (!confirmed) return;
        }
      } else {
        entries = selected.map(function (file) {
          return {
            fid: file.fid,
            name: file.name,
            size: sanitizeDownloadSize(file),
            relDir: []
          };
        });
      }

      // Keep IPC requests below the Web request-body budget while allowing any number of files.
      var allQueuedIds = [];
      for (var start = 0; start < entries.length;) {
        if (!sameAccountSession(account)) break;
        var payload = { fids: [], localDir: dir, names: [], sizes: [] };
        if (account.sessionGeneration != null) payload._expectedSessionGeneration = account.sessionGeneration;
        if (state.settings.downloadChannel === 'fast') payload.sendToSelf = true;
        var relDirs = [];
        var estimatedBytes = 0;
        do {
          var file = entries[start++];
          payload.fids.push(file.fid);
          payload.names.push(file.name);
          payload.sizes.push(typeof file.size === 'number' ? file.size : null);
          relDirs.push(file.relDir);
          estimatedBytes += 3 * JSON.stringify(file).length;
        } while (start < entries.length && payload.fids.length < 2000 && estimatedBytes < 512 * 1024);
        if (relDirs.some(function (segments) { return segments.length; })) payload.relDirs = relDirs;
        var ids = await API.transfer.download(payload);
        if (Array.isArray(ids)) {
          for (var iq = 0; iq < ids.length; iq++) allQueuedIds.push(String(ids[iq]));
        }
        queued += Array.isArray(ids) ? ids.length : payload.fids.length;
      }
      if (queued) {
        var maxDownloadSz = 0;
        for (var ei = 0; ei < entries.length; ei++) {
          var esz = Number(entries[ei] && entries[ei].size);
          if (esz > maxDownloadSz) maxDownloadSz = esz;
        }
        maybeOfferCouponBanner(maxDownloadSz, allQueuedIds);
        toast(queued === entries.length ? 'ok' : 'warn', '已将 ' + queued + ' 个文件加入下载队列'
          + (queued < entries.length ? '，其余文件尚未入队' : ''));
      }
    } catch (err) {
      if (queued) toast('warn', '已有 ' + queued + ' 个文件加入下载队列');
      reportError(err, '下载失败');
    } finally {
      if (hasDirs) folderDownloadScanning = false;
      if (queued) refreshTransfers();
    }
  }

  function formatSkippedSummary(res) {
    var skippedCount = res && typeof res.skippedCount === 'number' ? res.skippedCount : 0;
    if (skippedCount <= 0) return '';
    var specials = Number(res && res.skippedSpecialCount) || 0;
    var readErrs = Number(res && res.skippedReadErrorCount) || 0;
    var names = Array.isArray(res && res.skippedItems)
      ? res.skippedItems.slice(0, 3).map(function (x) { return x && x.name ? String(x.name) : ''; }).filter(Boolean)
      : [];
    var parts = [];
    if (readErrs > 0) parts.push(readErrs + ' 个无法读取');
    if (specials > 0) parts.push(specials + ' 个符号链接/特殊项');
    var detail = parts.length ? ('（含 ' + parts.join('、') + '）') : '个无法读取或不支持的项目（如符号链接、无权限文件）';
    var sampleSuffix = names.length ? ('：' + names.join('、') + (skippedCount > names.length ? ' 等' : '')) : '';
    return parts.length
      ? ('已跳过 ' + skippedCount + ' 项' + detail + sampleSuffix)
      : ('已跳过 ' + skippedCount + ' ' + detail);
  }

  function discardStagedUpload(paths) {
    var web = window.__QDL_WEB_BRIDGE__;
    if (web && web.discardUpload) web.discardUpload(paths);
  }

  async function doUploadPaths(paths, opts) {
    if (!paths || !paths.length) return;
    var o = opts || {};
    var account = o.account || state.account;
    if (!sameAccountSession(account) ||
        (o.targetGeneration != null && o.targetGeneration !== account.sessionGeneration)) {
      discardStagedUpload(paths);
      toast('warn', '账号已切换，已取消上传，请重新选择文件');
      return;
    }
    if (!ensureLoggedInForWrite('上传')) { discardStagedUpload(paths); return; }
    var originFid = o.targetFid ? String(o.targetFid) : state.fid;
    var originName = o.targetName ? String(o.targetName) : currentDirName();
    if (!o.targetFid && state.mode === 'search') {
      discardStagedUpload(paths);
      toast('warn', '搜索状态下请先返回浏览目录再上传');
      return;
    }
    var prepToast = null;
    var prepShowTimer = null;
    var prepPollTimer = null;
    function pollUploadPrep() {
      if (!API.transfer || typeof API.transfer.activity !== 'function') return;
      API.transfer.activity().then(function (act) {
        var prep = act && act.uploadPrep;
        if (!prepToast || !prep || !prep.active) return;
        if (prep.phase === 'mkdir' && prep.totalDirs > 0) {
          prepToast.update(
            '正在准备云端目录 ' + prep.doneDirs + '/' + prep.totalDirs +
            (prep.totalFiles > 0 ? '（共 ' + prep.totalFiles + ' 个文件）…' : '…')
          );
        } else if (prep.phase === 'scanning') {
          prepToast.update(
            (prep.totalFiles > 0 || prep.totalDirs > 0)
              ? ('正在扫描本地文件：已发现 ' + prep.totalFiles + ' 个文件' + (prep.totalDirs > 0 ? ('、' + prep.totalDirs + ' 个文件夹') : '') + '…')
              : '正在扫描本地文件与目录结构…'
          );
        }
      }).catch(function () {});
    }
    prepShowTimer = setTimeout(function () {
      prepToast = toast('info', '正在扫描并准备上传目录…', 300000, { dedup: false });
      pollUploadPrep();
      prepPollTimer = setInterval(pollUploadPrep, 500);
    }, 200);
    try {
      var payload = { localPaths: paths, pdirFid: originFid, detailed: true };
      if (account.sessionGeneration != null) payload._expectedSessionGeneration = account.sessionGeneration;
      var res = await API.transfer.upload(payload);
      if (!sameAccountSession(account)) return;
      invalidateDirCache(originFid);
      var isObj = res && !Array.isArray(res) && typeof res === 'object';
      var taskIds = Array.isArray(res) ? res : (Array.isArray(res && res.taskIds) ? res.taskIds : []);
      var fileCount = isObj && typeof res.fileCount === 'number' ? res.fileCount : (Array.isArray(res) ? taskIds.length : paths.length);
      var totalDirs = isObj && typeof res.totalDirs === 'number' ? res.totalDirs : 0;
      var createdDirs = isObj && typeof res.createdDirs === 'number' ? res.createdDirs : totalDirs;
      var skipText = isObj ? formatSkippedSummary(res) : '';
      if (fileCount > 0) {
        var msg = totalDirs > 0
          ? ('已加入上传队列：' + fileCount + ' 个文件（' + totalDirs + ' 个文件夹），上传到「' + originName + '」')
          : ('已加入上传队列：' + fileCount + ' 个文件，上传到「' + originName + '」');
        toast('ok', msg);
        if (skipText) toast('warn', skipText);
        refreshTransfers();
        setView('transfers');
      } else if (totalDirs > 0) {
        if (createdDirs > 0 && createdDirs === totalDirs) {
          toast('ok', '已在「' + originName + '」创建 ' + createdDirs + ' 个空文件夹');
        } else if (createdDirs > 0) {
          toast('ok', '已在「' + originName + '」处理 ' + totalDirs + ' 个文件夹（新建 ' + createdDirs + ' 个，其余已存在）');
        } else {
          toast('info', '「' + originName + '」下目标文件夹均已存在，无新文件需要上传');
        }
        if (skipText) toast('warn', skipText);
        if (state.view === 'files' && state.fid === originFid) reloadCurrent();
      } else if (skipText) {
        toast('warn', '所选项目均为空或无法读取：' + skipText);
      }
    } catch (err) {
      // Only discard on a definite rejection. The host also checks queue references.
      if (err && (err.code === 'ABORTED' || err.code === 'NEED_LOGIN')) discardStagedUpload(paths);
      if (!sameAccountSession(account)) return;
      var ne = API.normalizeError(err, '上传失败');
      var partial = Number(ne.enqueuedCount || (ne.details && ne.details.enqueuedCount)) || 0;
      if (partial > 0) {
        invalidateDirCache(originFid);
        refreshTransfers();
        toast('warn', '已有 ' + partial + ' 个文件加入上传队列，后续处理失败：' + friendlyErrorMessage(ne, '请勿整批重复上传'));
      } else {
        reportError(err, '上传失败');
      }
    } finally {
      if (prepShowTimer) clearTimeout(prepShowTimer);
      if (prepPollTimer) clearInterval(prepPollTimer);
      if (prepToast) prepToast.dismiss();
    }
  }

  async function onUploadClick() {
    if (!ensureLoggedInForWrite('上传')) return;
    if (state.mode === 'search') {
      toast('warn', '搜索状态下请先返回浏览目录再上传');
      return;
    }
    var targetFid = state.fid;
    var targetName = currentDirName();
    try {
      var account = state.account;
      var paths = await API.dialog.pickFiles();
      if (!paths || !paths.length) return;
      await doUploadPaths(paths, { account: account, targetFid: targetFid, targetName: targetName });
    } catch (err) {
      if (err && err.code === 'ABORTED') {
        toast('info', err.message || '已取消上传');
      } else {
        reportError(err, '选择文件失败');
      }
    }
  }

  async function onUploadDirClick() {
    if (!ensureLoggedInForWrite('上传')) return;
    if (state.mode === 'search') {
      toast('warn', '搜索状态下请先返回浏览目录再上传');
      return;
    }
    var targetFid = state.fid;
    var targetName = currentDirName();
    try {
      var account = state.account;
      var paths = await API.dialog.pickDirs({ purpose: 'upload' });
      if (!paths || !paths.length) return;
      await doUploadPaths(paths, { account: account, targetFid: targetFid, targetName: targetName });
    } catch (err) {
      if (err && err.code === 'ABORTED') {
        toast('info', err.message || '已取消上传');
      } else {
        reportError(err, '选择文件夹失败');
      }
    }
  }

  async function onMkdirClick() {
    var writeAccount = state.account;
    if (!ensureLoggedInForWrite('新建文件夹')) return;
    if (state.mode === 'search') { toast('warn', '搜索状态下不能新建文件夹，请先返回浏览目录'); return; }
    var originFid = state.fid;
    var name = await promptDialog({
      title: '新建文件夹',
      message: '将在「' + currentDirName() + '」下创建文件夹。',
      placeholder: '请输入文件夹名称',
      confirmText: '创建',
      icon: 'folder-plus',
      validate: validateName
    });
    if (name === null || !sameAccountSession(writeAccount)) return;
    try {
      var accepted = await API.fs.mkdir({ _expectedSessionGeneration: writeAccount.sessionGeneration, pdirFid: originFid, name: name });
      if (!sameAccountSession(writeAccount)) return;
      invalidateDirCache(originFid);
      toast('ok', '已提交创建「' + name + '」');
      awaitTask(accepted, '创建文件夹', originFid, undefined, {
        expectedFid: accepted && accepted.fid ? String(accepted.fid) : '',
        expectedName: name
      });
    } catch (err) {
      reportError(err, '新建文件夹失败');
    }
  }

  function validateName(name) {
    if (/[\\/:*?"<>|]/.test(name)) return '名称不能包含 \\ / : * ? " < > | 等字符';
    if (name.length > 255) return '名称过长';
    if (name === '.' || name === '..') return '名称无效';
    return null;
  }

  async function onRename(item) {
    var writeAccount = state.account;
    if (!item || !ensureLoggedInForWrite('重命名')) return;
    var originFid = state.fid;
    var session = sessionViewId;
    var name = await promptDialog({
      title: '重命名',
      message: '原名称：' + item.name,
      value: item.name,
      selectAll: !!item.dir,
      confirmText: '保存',
      icon: 'rename',
      validate: validateName
    });
    if (session !== sessionViewId || name === null || name === item.name) return;
    var prevName = item.name;
    var prevExt = item.ext;
    try {
      var accepted = await API.fs.rename({ _expectedSessionGeneration: writeAccount.sessionGeneration, fid: item.fid, name: name });
      if (!sameAccountSession(writeAccount)) return;
      if (session !== sessionViewId) return;
      item.name = name;
      if (!item.dir) {
        var dot = name.lastIndexOf('.');
        item.ext = (dot > 0 && dot < name.length - 1) ? name.slice(dot + 1).toLowerCase() : '';
      }
      invalidateDirCache(originFid);
      if (item.pdirFid) invalidateDirCache(item.pdirFid);
      if (state.sortBy && state.sortBy.indexOf('file_name') >= 0) {
        sortItemsLocally(state.items);
      }
      fileIndex = null;
      if (state.filter !== 'all' && itemFilterKey(item) !== state.filter) {
        state.selected.delete(String(item.fid));
      }
      listVersion += 1;
      if (String(state.fid) === String(originFid)) {
        renderRows(listSeq, true);
        updateSelectAll();
        renderStatusBar();
      }
      if (state.inspectorOpen && state.inspectorFid === String(item.fid)) renderInspector();
      toast('ok', '已重命名为「' + name + '」');
      if (accepted && accepted.taskId && accepted.done !== true) {
        awaitTask(accepted, '重命名', originFid, undefined, {
          onFailed: function () {
            if (session !== sessionViewId || item.name !== name) return;
            item.name = prevName;
            item.ext = prevExt;
            fileIndex = null;
            invalidateDirCache(originFid);
            if (String(state.fid) === String(originFid)) reloadCurrent();
          }
        });
      }
    } catch (err) {
      if (session === sessionViewId) reportError(err, '重命名失败');
    }
  }

  async function doTransferOp(kind, items) {
    var writeAccount = state.account;
    if (!ensureLoggedInForWrite(kind === 'move' ? '移动' : '复制')) return;
    var list = (items || []).filter(Boolean);
    if (!list.length) return;
    var originFid = state.fid;
    var isMove = kind === 'move';
    var exclude = list.filter(function (i) { return i.dir; }).map(function (i) { return String(i.fid); });
    var targetFid = await pickDirDialog({
      title: isMove ? '选择移动到的目录' : '选择复制到的目录',
      confirmText: isMove ? '移动到此处' : '复制到此处',
      excludeFids: exclude
    });
    if (!sameAccountSession(writeAccount) || targetFid === null || targetFid === undefined) return;
    if (isMove) {
      var sameDir = list.every(function (i) {
        var parentFid = (i && i.pdirFid !== undefined && i.pdirFid !== null && String(i.pdirFid) !== '')
          ? String(i.pdirFid)
          : (state.mode === 'browse' ? String(state.fid) : '');
        return parentFid !== '' && parentFid === String(targetFid);
      });
      if (sameDir) {
        toast('warn', '目标目录与当前目录相同，无需移动');
        return;
      }
    }
    var targetName = await dirNameOf(targetFid);
    if (!sameAccountSession(writeAccount)) return;
    var ok = await confirmDialog({
      title: isMove ? '确认移动' : '确认复制',
      message: (isMove ? '将移动 ' : '将复制 ') + list.length + ' 个项目到「' + targetName + '」',
      detail: isMove
        ? '移动后原位置将不再显示这些项目。'
        : '复制会在目标目录生成副本，可能占用额外容量。',
      confirmText: isMove ? '移动' : '复制',
      list: list.map(function (i) { return i.name + (i.dir ? '（文件夹）' : ''); })
    });
    if (!ok || !sameAccountSession(writeAccount)) return;
    try {
      var fids = list.map(function (i) { return i.fid; });
      var accepted = isMove
        ? await API.fs.move({ _expectedSessionGeneration: writeAccount.sessionGeneration, fids: fids, toFid: targetFid })
        : await API.fs.copy({ _expectedSessionGeneration: writeAccount.sessionGeneration, fids: fids, toFid: targetFid });
      if (!sameAccountSession(writeAccount)) return;
      invalidateDirCache(originFid);
      invalidateDirCache(targetFid);
      toast('ok', '已提交' + (isMove ? '移动' : '复制') + '：' + list.length + ' 个项目');
      clearSelection();
      if (isMove && state.mode === 'browse' && String(originFid) === String(state.fid) && String(targetFid) !== String(originFid)) {
        removeItemsLocally(fids);
      }
      awaitTask(accepted, isMove ? '移动' : '复制', originFid, targetFid, isMove ? { removedFids: fids } : undefined);
      refreshQuota();
    } catch (err) {
      reportError(err, isMove ? '移动失败' : '复制失败');
    }
  }

  async function dirNameOf(fid) {
    var found = state.crumbs.filter(function (c) { return String(c.fid) === String(fid); })[0];
    if (found) return found.name;
    if (String(fid) === ROOT_FID) return '全部文件';
    try {
      var it = await API.fs.info(fid);
      if (it && it.name) return it.name;
    } catch (e) { /* 忽略 */ }
    return '所选目录';
  }

  async function doRemove(items, opts) {
    var writeAccount = state.account;
    if (!ensureLoggedInForWrite('删除')) return;
    var list = (items || []).filter(Boolean);
    if (!list.length) return;
    var originFid = state.fid;
    var o = opts || {};
    var folderCount = list.filter(function (i) { return i.dir; }).length;
    var ok = await confirmDialog({
      title: o.bulk ? '确认批量删除' : '确认删除',
      message: '即将删除 ' + list.length + ' 个项目' + (folderCount ? '（其中文件夹 ' + folderCount + ' 个）' : '') + '，删除后可在网盘回收站找回。',
      detail: '此操作不可在当前客户端撤销。',
      confirmText: '删除',
      danger: true,
      list: list.map(function (i) { return i.name + (i.dir ? '（文件夹）' : ''); })
    });
    if (!ok || !sameAccountSession(writeAccount)) return;
    try {
      var fids = list.map(function (i) { return i.fid; });
      var accepted = await API.fs.remove({ _expectedSessionGeneration: writeAccount.sessionGeneration, fids: fids });
      if (!sameAccountSession(writeAccount)) return;
      pendingRecycleRefresh = true;
      invalidateDirCache(originFid);
      list.forEach(function (it) {
        if (it && it.pdirFid) invalidateDirCache(it.pdirFid);
        if (it && it.dir) invalidateDirCache(it.fid);
      });
      clearSelection();
      removeItemsLocally(fids);
      toast('ok', (accepted && accepted.done === true ? '已删除：' : '已提交删除：') + list.length + ' 个项目');
      awaitTask(accepted, '删除', originFid, null, { removedFids: fids });
      refreshQuota();
    } catch (err) {
      reportError(err, '删除失败');
    }
  }

  async function onBulk(action) {
    var items = selectedItems();
    if (action === 'clear') { clearSelection(); return; }
    if (!items.length) { toast('warn', '请先选择项目'); return; }
    if (action === 'download') return downloadItems(items);
    if (action === 'unarchive') {
      var arc = items.find(isArchiveItem);
      if (arc) return openArchiveModal(arc);
      toast('warn', '请选择一个压缩包文件进行云解压');
      return;
    }
    if (action === 'move') return doTransferOp('move', items);
    if (action === 'copy') return doTransferOp('copy', items);
    if (action === 'remove') return doRemove(items, { bulk: true });
  }

  /* ================================================================== *
   * 传输列表
   * ================================================================== */

  function canRemoveTransfer(task) {
    return ['paused', 'error', 'canceled', 'done'].includes(task.status);
  }

  function transferActions(t) {
    var acts = [];
    if (t.status === 'running' || t.status === 'pending') {
      acts.push({ key: 'pause', title: '暂停', icon: 'pause' });
      acts.push({ key: 'cancel', title: '取消', icon: 'cancel', danger: true });
    } else if (t.status === 'paused') {
      acts.push({ key: 'resume', title: '继续', icon: 'resume' });
      acts.push({ key: 'cancel', title: '取消', icon: 'cancel', danger: true });
    } else if (t.status === 'error') {
      var canSaveShare = shareTaskOrigin.has(String(t.id)) || !!t.sharePwdId;
      if (t.errorCode === 'SHARE_DIRECT_FORBIDDEN') {
        if (canSaveShare) {
          acts.push({ key: 'saveShare', title: '转存到网盘…', icon: 'folder-plus' });
        }
      } else {
        if (t.errorCode === 'SHARE_FORBIDDEN' && canSaveShare) {
          acts.push({ key: 'saveShare', title: '转存到网盘…', icon: 'folder-plus' });
        }
        acts.push({ key: 'retry', title: '重试', icon: 'retry' });
      }
      acts.push({ key: 'cancel', title: '取消', icon: 'cancel', danger: true });
    } else if (t.status === 'canceled') {
      acts.push({ key: 'retry', title: '重试', icon: 'retry' });
    } else if (isWebRuntime()) {
      if (t.kind === 'download' && t.webDownloadable !== false) {
        acts.push({ key: 'open', title: '保存到本机', icon: 'download' });
      } else if (t.kind === 'upload' && t.pdirFid) {
        acts.push({ key: 'locateCloud', title: '在网盘中查看', icon: 'folder-open' });
      }
    } else {
      acts.push({ key: 'open', title: '打开所在文件夹', icon: 'folder-open' });
    }
    if (t.status === 'done' || t.status === 'canceled' || t.status === 'error') {
      acts.push({ key: 'clear', title: '清除记录', icon: 'close' });
    }
    return acts;
  }

  function transferSubdirHint(t) {
    if (!t || t.kind !== 'download' || !t.localDir) return '';
    var base = String(state.settings.downloadDir || '').replace(/[\\/]+$/, '');
    var dir = String(t.localDir).replace(/[\\/]+$/, '');
    if (!base || dir.length <= base.length) return '';
    if (dir.slice(0, base.length) !== base) return '';
    var rest = dir.slice(base.length);
    if (rest[0] !== '/' && rest[0] !== '\\') return '';
    return rest.slice(1).replace(/\\/g, '/');
  }

  var FAST_FALLBACK_LABELS = {
    cdn_412: '快传节点限流',
    fast_cdn_412: '快传节点限流',
    aux_expired: '快传服务拒绝授权',
    aux_relogin_31004: '旧版快传请求被拒绝（31004）',
    aux_reauth_pending: '旧版快传未启用',
    session_scope: '当前网盘会话不适用于快传',
    fast_not_selected: '当前任务未启用快传',
    fast_link_err: '快传链接获取失败',
    fast_state_err: '无法保存快传进度，已停止发送',
    send_unconfirmed: '未能确认发送结果，已避免重复发送',
    fast_delivery_unknown: '未确认快传通道',
    fast_delivery_other: '当前直链非快传中继',
    small_file_direct: '小文件直连更快',
    fast_rejected: '快传服务未接受请求',
    token_err: '未获得快传下载许可',
    ft_disabled: '快传暂不可用',
    json_err: '快传返回数据异常',
    http_err: '快传服务暂不可用',
    fast_unauthorized: '快传服务拒绝了本次请求',
    net_err: '快传网络连接失败',
    fast_limited: '快传服务限流',
    conv_err: '快传会话暂不可用',
    no_aux_cred: '缺少快传授权',
    user_standard: '已选择普通通道',
    no_fast_cred: '快传授权暂不可用',
    fast_link_failed: '快传链接获取失败',
    fast_probe_failed: '快传节点探测失败'
  };

  function friendlyFallbackReason(reason) {
    var key = String(reason || '').trim().toLowerCase();
    return FAST_FALLBACK_LABELS[key] || String(reason || '');
  }
  function transferRowSig(t) {
    return [t.status, t.transferred, t.size, t.speed, t.eta, t.error || '', t.errorCode || '', t.attempts || 0, t.name || '', t.localDir || '', !!t.persistenceWarning, t.channel || '', t.fallbackReason || '', t.webDownloadable !== false ? 1 : 0].join('|');
  }

  function createTransferRow(t) {
    var row = h('div', 'trow');
    row.dataset.id = t.id;
    var select = h('input', 'tselect');
    select.type = 'checkbox';
    row.appendChild(select);

    var ic = h('span', 'ticon');
    ic.appendChild(icon(t.kind === 'upload' ? 'upload' : 'download'));
    row.appendChild(ic);

    var info = h('div', 'tinfo');
    var line1 = h('div', 'tname-row');
    var tname = h('span', 'tname', t.name);
    tname.title = t.name;
    line1.appendChild(tname);
    line1.appendChild(h('span', 'tdir ' + (t.kind === 'upload' ? 'up' : 'down'), t.kind === 'upload' ? '上传' : '下载'));
    var tchannel = h('span', 'tchannel', '');
    tchannel.hidden = true;
    line1.appendChild(tchannel);
    var tpct = h('span', 'tpct', '');
    line1.appendChild(tpct);
    info.appendChild(line1);

    var meta = h('div', 'tmeta');
    var stateEl = h('span', 'tstate', STATUS_TEXT[t.status] || t.status);
    var subdirEl = h('span', 'tsubdir', '');
    subdirEl.hidden = true;
    var bytesEl = h('span', 'tbytes', '');
    var spEl = h('span', 'tspeed', '');
    var etaEl = h('span', 'teta', '');
    var terr = h('span', 'terror');
    terr.hidden = true;
    meta.appendChild(stateEl);
    meta.appendChild(h('span', 'tdot', '·'));
    meta.appendChild(bytesEl);
    meta.appendChild(subdirEl);
    meta.appendChild(spEl);
    meta.appendChild(etaEl);
    meta.appendChild(terr);
    info.appendChild(meta);

    var bar = h('div', 'tbar');
    var barFill = h('i');
    bar.appendChild(barFill);
    info.appendChild(bar);
    row.appendChild(info);

    var ops = h('div', 'tops');
    ops.dataset.ops = '';
    row.appendChild(ops);

    row._refs = {
      select: select,
      tname: tname,
      tchannel: tchannel,
      tpct: tpct,
      barFill: barFill,
      stateEl: stateEl,
      subdirEl: subdirEl,
      bytesEl: bytesEl,
      spEl: spEl,
      etaEl: etaEl,
      errEl: terr,
      ops: ops
    };

    updateTransferRow(row, t);
    return row;
  }

  function updateTransferRow(row, t) {
    var r = row._refs;
    if (!r) return;
    var pct = t.size > 0 ? Math.min(100, Math.max(0, (t.transferred / t.size) * 100)) : (t.status === 'done' ? 100 : 0);
    var pctStyle = pct.toFixed(2).replace(/\.00$/, '') + '%';
    if (r.barFill.dataset.pct !== pctStyle) {
      r.barFill.dataset.pct = pctStyle;
      r.barFill.style.width = pctStyle;
    }
    var pctLabel = Math.round(pct) + '%';
    if (r.tpct.textContent !== pctLabel) r.tpct.textContent = pctLabel;
    if (r.tchannel) {
      if (t.kind === 'download' && t.channel === 'fast') {
        r.tchannel.hidden = false;
        r.tchannel.className = 'tchannel tchannel-fast';
        r.tchannel.textContent = '快传';
        r.tchannel.title = '当前任务走快传通道';
      } else if (t.kind === 'download' && t.channel === 'standard' && t.fallbackReason && t.fallbackReason !== 'user_standard' && t.fallbackReason !== 'share_direct' && t.fallbackReason !== 'small_file_direct') {
        r.tchannel.hidden = false;
        r.tchannel.className = 'tchannel tchannel-fallback';
        r.tchannel.textContent = '已回退普通';
        r.tchannel.title = '快传暂不可用，已回退普通通道（' + friendlyFallbackReason(t.fallbackReason) + '）';
      } else if (t.kind === 'download' && t.channel === 'standard') {
        r.tchannel.hidden = false;
        r.tchannel.className = 'tchannel tchannel-standard';
        r.tchannel.textContent = '普通';
        r.tchannel.title = '当前任务走普通通道';
      } else {
        r.tchannel.hidden = true;
      }
    }
    var fullTitle = t.name + (t.localDir ? (' — ' + t.localDir) : '');
    if (r.tname.textContent !== t.name) r.tname.textContent = t.name;
    if (r.tname.title !== fullTitle) r.tname.title = fullTitle;
    if (r.subdirEl) {
      var sub = transferSubdirHint(t);
      r.subdirEl.hidden = !sub;
      if (sub) {
        var subText = '目录：' + sub;
        if (r.subdirEl.textContent !== subText) {
          r.subdirEl.textContent = subText;
          r.subdirEl.title = t.localDir || sub;
        }
      }
    }

    var selectable = API.has('transfer', 'remove') && canRemoveTransfer(t);
    row.classList.toggle('has-select', selectable);
    r.select.hidden = !selectable;
    r.select.setAttribute('aria-label', '选择任务 ' + t.name);
    var stText = STATUS_TEXT[t.status] || t.status;
    if (r.stateEl.textContent !== stText) r.stateEl.textContent = stText;
    row.dataset.status = t.status;

    var bytes = (t.sizeKnown === false || t.size == null)
      ? (fmtSize(t.transferred) + ' / 未知大小')
      : (fmtSize(t.transferred) + ' / ' + fmtSize(t.size));
    if (r.bytesEl.textContent !== bytes) r.bytesEl.textContent = bytes;

    var sp = t.status === 'running' ? fmtSpeed(t.speed) : '';
    if (r.spEl.textContent !== sp) r.spEl.textContent = sp;

    var eta = t.status === 'running' ? fmtEta(t.eta) : '';
    if (r.etaEl.textContent !== eta) r.etaEl.textContent = eta;

    var errText = t.status === 'error'
      ? ('失败：' + friendlyErrorMessage({ code: t.errorCode, message: t.error }, '未知错误') +
        (t.errorCode ? '（' + t.errorCode + '）' : '') +
        (t.attempts > 1 ? ' · 第 ' + t.attempts + ' 次执行' : ''))
      : (t.status === 'paused' && t.error ? String(t.error) : '');
    if (t.persistenceWarning) errText += (errText ? ' · ' : '') + '任务状态尚未保存，请检查应用资料目录和磁盘空间';
    var showErr = !!errText;
    if (r.errEl.hidden === showErr) r.errEl.hidden = !showErr;
    if (r.errEl.textContent !== errText) r.errEl.textContent = errText;

    var acts = transferActions(t);
    var wantKeys = acts.map(function (a) { return a.key; }).join(',');
    if (r.ops.dataset.ops !== wantKeys) {
      r.ops.dataset.ops = wantKeys;
      r.ops.textContent = '';
      acts.forEach(function (a) {
        var b = h('button', 'op' + (a.danger ? ' danger' : ''));
        b.type = 'button';
        b.dataset.tact = a.key;
        b.title = a.title;
        b.setAttribute('aria-label', a.title);
        b.appendChild(icon(a.icon));
        r.ops.appendChild(b);
      });
    }
  }

  function matchTransferFilter(t) {
    if (state.transferQuery && !String(t.name || '').toLowerCase().includes(state.transferQuery)) return false;
    var f = state.transferFilter;
    if (f === 'all') return true;
    if (f === 'active') return t.status === 'running' || t.status === 'pending';
    if (f === 'paused') return t.status === 'paused';
    if (f === 'done') return t.status === 'done';
    if (f === 'error' || f === 'canceled') return t.status === f;
    return true;
  }

  function updateTransferBadgesOnly() {
    var list = state.transfers || [];
    var active = 0;
    var activeDown = 0;
    var activeUp = 0;
    var doneCount = 0;
    var downSpeed = 0;
    var upSpeed = 0;
    var activeTotalBytes = 0;
    var activeDoneBytes = 0;
    var activePctSum = 0;
    var primaryTask = null;
    for (var i = 0; i < list.length; i++) {
      var t = list[i];
      if (t.status === 'done') {
        doneCount += 1;
      } else if (t.status === 'running' || t.status === 'pending') {
        active += 1;
        if (t.kind === 'upload') activeUp += 1;
        else activeDown += 1;
        if (!primaryTask || (primaryTask.status !== 'running' && t.status === 'running')) {
          primaryTask = t;
        }
        var sz = Number(t.size) || 0;
        var tr = Number(t.transferred) || 0;
        if (sz > 0) {
          activeTotalBytes += sz;
          activeDoneBytes += Math.min(sz, Math.max(0, tr));
          activePctSum += Math.min(100, Math.max(0, (tr / sz) * 100));
        }
        if (t.status === 'running' && t.speed > 0) {
          if (t.kind === 'upload') upSpeed += Number(t.speed) || 0;
          else downSpeed += Number(t.speed) || 0;
        }
      }
    }
    if (el.transferBadge) {
      el.transferBadge.hidden = active === 0;
      if (active > 0) el.transferBadge.textContent = String(active);
    }
    if (el.sidebarTransferMini && el.sidebarTransferText) {
      if (active > 0) {
        el.sidebarTransferMini.hidden = false;
        var spParts = [];
        if (downSpeed > 0) spParts.push('↓ ' + fmtSpeed(downSpeed));
        if (upSpeed > 0) spParts.push('↑ ' + fmtSpeed(upSpeed));
        el.sidebarTransferText.textContent = spParts.length
          ? spParts.join(' · ')
          : ('传输中 ' + active + ' 项');
      } else {
        el.sidebarTransferMini.hidden = true;
      }
    }
    // 压缩包与最新修改之间的实时传输状态胶囊
    if (el.subbarTransferLive) {
      if (active > 0) {
        el.subbarTransferLive.hidden = false;
        var kindLabel = activeDown > 0 && activeUp > 0 ? '传输' : (activeUp > 0 ? '上传' : '下载');
        var nameLabel = (primaryTask && primaryTask.name ? primaryTask.name : '文件')
          + (active > 1 ? (' 等 ' + active + ' 项') : '');
        var pct = activeTotalBytes > 0
          ? Math.min(100, Math.round((activeDoneBytes / activeTotalBytes) * 100))
          : Math.min(100, Math.round(activePctSum / active));
        var totalSp = downSpeed + upSpeed;
        var metaParts = [];
        if (totalSp > 0) metaParts.push(fmtSpeed(totalSp));
        metaParts.push(pct + '%');
        if (doneCount > 0 || active > 1) metaParts.push(doneCount + '/' + (doneCount + active));
        if (el.stlKind) el.stlKind.textContent = kindLabel;
        if (el.stlName) el.stlName.textContent = nameLabel;
        if (el.stlFill) el.stlFill.style.width = pct + '%';
        if (el.stlMeta) el.stlMeta.textContent = metaParts.join(' · ');
        el.subbarTransferLive.title = kindLabel + '中：' + nameLabel + '（' + metaParts.join(' · ') + '），点击查看传输列表';
      } else {
        el.subbarTransferLive.hidden = true;
      }
    }
    if (findBanner('coupon') && !hasActiveLargeDownload(activeCouponTaskIds)) {
      activeCouponTaskIds = null;
      clearBanner('coupon');
    }
  }

  function changeTransferFilter(filter) {
    state.transferFilter = filter;
    state.transferQuery = el.transferQuery ? el.transferQuery.value.trim().toLowerCase() : '';
    transferPage = 1;
    transferSelected.clear();
    el.tlist.scrollTop = 0;
    updateTransferFilterPills();
    renderTransfers(true);
  }

  function updateTransferFilterPills() {
    if (!el.transferFilters) return;
    Array.prototype.forEach.call(el.transferFilters.querySelectorAll('.pill'), function (b) {
      var on = b.dataset.tfilter === state.transferFilter;
      b.classList.toggle('active', on);
      b.setAttribute('aria-selected', on ? 'true' : 'false');
    });
  }

  var transferRenderTimer = null;
  var transferRenderLastAt = 0;
  var transferRenderPendingForce = false;

  function scheduleRenderTransfers(forceDom) {
    transferRenderPendingForce = transferRenderPendingForce || !!forceDom;
    var sumTotal = (state.transferSummary && typeof state.transferSummary.total === 'number')
      ? state.transferSummary.total
      : 0;
    var queueLen = Math.max((state.transfers || []).length, sumTotal);
    var elapsed = Date.now() - transferRenderLastAt;
    if (queueLen < 100 || (!transferRenderTimer && elapsed >= 180)) {
      var immediateForce = transferRenderPendingForce;
      transferRenderPendingForce = false;
      renderTransfers(immediateForce);
      return;
    }
    if (transferRenderTimer) return;
    var delay = Math.max(20, 180 - elapsed);
    transferRenderTimer = setTimeout(function () {
      transferRenderTimer = null;
      var runForce = transferRenderPendingForce;
      transferRenderPendingForce = false;
      renderTransfers(runForce);
    }, delay);
  }

  function renderTransfers(forceDom) {
    if (transferRenderTimer) {
      clearTimeout(transferRenderTimer);
      transferRenderTimer = null;
      transferRenderPendingForce = false;
    }
    transferRenderLastAt = Date.now();
    updateTransferBadgesOnly();
    if (!forceDom && state.view !== 'transfers') {
      state.transfersDirty = true;
      return;
    }
    state.transfersDirty = false;
    renderFastChannelBanner();
    var list = state.transfers || [];
    var matching = list.filter(matchTransferFilter);
    var pageCount = Math.max(1, Math.ceil(matching.length / TRANSFER_PAGE_SIZE));
    transferPage = Math.min(transferPage, pageCount);
    if (el.transferPages) {
      el.transferPages.hidden = pageCount < 2;
      el.transferPageNumber.textContent = transferPage + ' / ' + pageCount;
      el.btnTransferPrev.disabled = transferPage === 1;
      el.btnTransferNext.disabled = transferPage === pageCount;
    }
    syncTransferSelection(matching);
    var offset = (transferPage - 1) * TRANSFER_PAGE_SIZE;
    var visible = matching.slice(offset, offset + TRANSFER_PAGE_SIZE);

    var waiting = { upload: 0, download: 0 };
    for (var pendingTask of list) {
      if (pendingTask.status === 'pending' && (pendingTask.kind === 'download' || pendingTask.kind === 'upload')) waiting[pendingTask.kind]++;
    }
    var oldEmpty = el.tlist.querySelector('.empty');
    if (visible.length && oldEmpty && oldEmpty.parentNode) oldEmpty.parentNode.removeChild(oldEmpty);

    var alive = new Set();
    var cursor = el.tlist.firstChild;
    visible.forEach(function (t) {
      alive.add(t.id);
      var sig = transferRowSig(t);
      var row = transferMap.get(t.id);
      if (!row) {
        row = createTransferRow(t);
        transferMap.set(t.id, row);
        transferSigs.set(t.id, sig);
      } else if (transferSigs.get(t.id) !== sig) {
        updateTransferRow(row, t);
        transferSigs.set(t.id, sig);
      }
      if (t.status === 'pending') {
        var count = waiting[t.kind];
        var label = count > 1 ? '等待中 · 同类 ' + count + ' 项' : '等待中';
        if (row._refs.stateEl.textContent !== label) row._refs.stateEl.textContent = label;
      }
      row._refs.select.checked = transferSelected.has(t.id);
      if (row === cursor) cursor = cursor.nextSibling;
      else el.tlist.insertBefore(row, cursor);
    });
    transferMap.forEach(function (row, id) {
      if (!alive.has(id)) {
        if (row.parentNode) row.parentNode.removeChild(row);
        transferMap.delete(id);
        transferSigs.delete(id);
      }
    });

    var sum = state.transferSummary;
    var totalCount = list.length;
    var active = 0, paused = 0, failed = 0, finished = 0, downSpeed = 0, upSpeed = 0;
    if (sum && typeof sum === 'object' && typeof sum.active === 'number') {
      totalCount = Number(sum.total) || list.length;
      active = Number(sum.active) || 0;
      paused = Number(sum.paused) || 0;
      failed = Number(sum.failed) || 0;
      finished = Number(sum.finished) || 0;
      downSpeed = Number(sum.downSpeed) || 0;
      upSpeed = Number(sum.upSpeed) || 0;
    } else {
      for (var i = 0; i < list.length; i++) {
        var st = list[i].status;
        if (st === 'running' || st === 'pending') {
          active += 1;
          if (st === 'running' && list[i].speed > 0) {
            if (list[i].kind === 'upload') upSpeed += Number(list[i].speed) || 0;
            else downSpeed += Number(list[i].speed) || 0;
          }
        } else if (st === 'paused') {
          paused += 1;
        } else if (st === 'error') {
          failed += 1;
        } else if (st === 'done' || st === 'canceled') {
          finished += 1;
        }
      }
    }

    el.transfersSummary.textContent = totalCount
      ? ('共 ' + totalCount + ' 个任务'
        + (active ? '，进行中 ' + active + ' 个' : '')
        + (paused ? '，已暂停 ' + paused + ' 个' : '')
        + (failed ? '，失败 ' + failed + ' 个' : '')
        + (finished ? '，已结束 ' + finished + ' 个' : ''))
      : '';

    if (el.btnPauseAll) el.btnPauseAll.hidden = active === 0;
    if (el.btnResumeAll) el.btnResumeAll.hidden = paused === 0;
    if (el.btnRetryFailed) el.btnRetryFailed.hidden = failed === 0;
    if (el.transferSpeedStrip && el.transferSpeedText) {
      var speeds = [];
      if (downSpeed > 0) speeds.push('下载 ' + fmtSpeed(downSpeed));
      if (upSpeed > 0) speeds.push('上传 ' + fmtSpeed(upSpeed));
      el.transferSpeedStrip.hidden = speeds.length === 0;
      if (speeds.length) el.transferSpeedText.textContent = speeds.join('  ·  ');
    }

    if (!visible.length) {
      var filtered = !!state.transferQuery || state.transferFilter !== 'all';
      if (oldEmpty && oldEmpty.dataset.filtered !== String(filtered)) oldEmpty.remove();
      if (!el.tlist.querySelector('.empty')) {
        var box = h('div', 'empty');
        box.appendChild(icon('transfer', 'empty-ic'));
        box.dataset.filtered = String(filtered);
        box.appendChild(h('div', 'empty-title', filtered ? '当前筛选下没有任务' : '暂无传输任务'));
        box.appendChild(h('div', 'empty-sub', filtered ? '试试其他名称或状态' : '上传或下载文件后，任务会显示在这里。'));
        var action = h('button', 'btn btn-sm', filtered ? '清空筛选' : '浏览文件');
        action.type = 'button';
        action.addEventListener('click', function () {
          if (!filtered) return setView('files');
          if (el.transferQuery) el.transferQuery.value = '';
          changeTransferFilter('all');
        });
        box.appendChild(action);
        el.tlist.appendChild(box);
      }
    }
  }

  function syncTransferSelection(matching) {
    if (!el.transferSelection || !API.has('transfer', 'remove')) return;
    if (transferSelected.size) {
      var eligible = new Set();
      for (var i = 0; i < matching.length; i++) {
        if (canRemoveTransfer(matching[i])) eligible.add(matching[i].id);
      }
      transferSelected.forEach(function (id) { if (!eligible.has(id)) transferSelected.delete(id); });
    }
    var selectableCount = 0;
    var checkedCount = 0;
    for (var j = 0; j < matching.length; j++) {
      var task = matching[j];
      if (!canRemoveTransfer(task)) continue;
      selectableCount += 1;
      if (transferSelected.has(task.id)) checkedCount += 1;
    }
    el.transferSelection.hidden = !selectableCount && !transferSelected.size;
    el.transferSelectAll.disabled = !selectableCount;
    el.transferSelectAll.checked = !!selectableCount && checkedCount === selectableCount;
    el.transferSelectAll.indeterminate = checkedCount > 0 && checkedCount < selectableCount;
    el.btnTransferRemove.disabled = !transferSelected.size;
    el.btnTransferRemove.textContent = transferSelected.size
      ? '移除选中任务 (' + transferSelected.size + ')' : '移除选中任务';
  }

  function receiveTransferRows(rows, full, summary) {
    if (full) transferCache.clear();
    rows.forEach(function (task) { if (task && task.id) transferCache.set(task.id, task); });
    state.transfers = Array.from(transferCache.values());
    state.transfersLoaded = true;
    state.transferSummary = (summary && typeof summary === 'object') ? summary : null;
    handleTransferCompletionRefresh(state.transfers);
    scheduleRenderTransfers(state.view === 'transfers');
  }

  function resetTransferView() {
    transferSeq += 1;
    transferRevision = null;
    transferCache.clear();
    transferSelected.clear();
    transferPage = 1;
    state.transfers = [];
    state.transfersLoaded = false;
    state.transferSummary = null;
    renderTransfers(true);
  }

  async function refreshTransfers() {
    if (transferRefresh) {
      transferRefreshAgain = true;
      return transferRefresh;
    }
    transferRefresh = (async function () {
      do {
        transferRefreshAgain = false;
        var seq = transferSeq;
        try {
          if (transferSyncSupported && API.has('transfer', 'sync')) {
            try {
              var batch = await API.transfer.sync(transferRevision === null ? {} : { after: transferRevision });
              if (seq !== transferSeq) continue;
              if (batch && Number.isSafeInteger(batch.revision)) {
                transferRevision = batch.revision;
                if (Array.isArray(batch.tasks)) receiveTransferRows(batch.tasks, batch.full === true, batch.summary);
                else if (batch.summary && typeof batch.summary === 'object') {
                  state.transferSummary = batch.summary;
                }
                continue;
              }
              transferSyncSupported = false;
            } catch (err) {
              if (!err || !['INVALID_ARG', 'UNAVAILABLE'].includes(err.code)) throw err;
              transferSyncSupported = false;
            }
          }
          var list = await API.transfer.list();
          if (seq === transferSeq) receiveTransferRows(Array.isArray(list) ? list : [], true);
        } catch (err) {
          if (API.injected && (!err || err.code !== 'WEB_ACCESS')) reportError(err, '读取传输列表失败');
        }
      } while (transferRefreshAgain);
    })();
    try { await transferRefresh; }
    finally { transferRefresh = null; }
  }

  async function onTransferBatch(kind) {
    try {
      if (kind === 'pauseAll') {
        if (API.has('transfer', 'pauseAll')) await API.transfer.pauseAll();
        else {
          var running = (state.transfers || []).filter(function (t) { return t.status === 'running' || t.status === 'pending'; });
          for (var i = 0; i < running.length; i++) await API.transfer.pause(running[i].id);
        }
        toast('info', '已暂停全部进行中的任务');
      } else if (kind === 'resumeAll') {
        var paused = (state.transfers || []).filter(function (t) { return t.status === 'paused'; });
        var pausedCount = paused.length;
        var resumedCount = null;
        if (API.has('transfer', 'resumeAll')) {
          var rRes = await API.transfer.resumeAll();
          resumedCount = rRes && typeof rRes.resumed === 'number'
            ? rRes.resumed
            : (rRes && typeof rRes.count === 'number' ? rRes.count : null);
        } else {
          resumedCount = 0;
          for (var j = 0; j < paused.length; j++) { await API.transfer.resume(paused[j].id); resumedCount += 1; }
        }
        if (resumedCount === 0 && pausedCount > 0) {
          toast('warn', '没有可恢复的任务（旧登录会话创建的任务无法在重新登录后直接继续，请移除后重新创建）');
        } else if (resumedCount !== null && resumedCount > 0 && resumedCount < pausedCount) {
          toast('warn', '已继续 ' + resumedCount + ' 个任务，另有 ' + (pausedCount - resumedCount) + ' 个旧登录会话任务无法继续');
        } else {
          toast('ok', '已继续全部暂停任务');
        }
      } else if (kind === 'retryFailed') {
        var errs = (state.transfers || []).filter(function (t) { return t.status === 'error'; });
        var errsCount = errs.length;
        var retriedCount = null;
        if (API.has('transfer', 'retryFailed')) {
          var rfRes = await API.transfer.retryFailed();
          retriedCount = rfRes && typeof rfRes.retried === 'number'
            ? rfRes.retried
            : (rfRes && typeof rfRes.count === 'number' ? rfRes.count : null);
        } else {
          retriedCount = 0;
          for (var k = 0; k < errs.length; k++) { await API.transfer.retry(errs[k].id); retriedCount += 1; }
        }
        if (retriedCount === 0 && errsCount > 0) {
          toast('warn', '没有可重试的任务（旧登录会话或限制免转存的任务无法直接重试）');
        } else if (retriedCount !== null && retriedCount > 0 && retriedCount < errsCount) {
          toast('warn', '已重新提交 ' + retriedCount + ' 个任务，另有 ' + (errsCount - retriedCount) + ' 个任务无法直接重试');
        } else {
          toast('ok', '已重新提交失败任务');
        }
      }
      refreshTransfers();
    } catch (err) {
      reportError(err, '批量操作失败');
    }
  }

  async function onTransferAction(id, act) {
    var t = (state.transfers || []).filter(function (x) { return x.id === id; })[0];
    try {
      if (act === 'pause') { await API.transfer.pause(id); toast('info', '已暂停'); }
      else if (act === 'resume') { await API.transfer.resume(id); toast('info', '已继续'); }
      else if (act === 'retry') { await API.transfer.retry(id); toast('info', '已开始重试'); }
      else if (act === 'cancel') { await API.transfer.cancel(id); toast('info', '已取消'); }
      else if (act === 'clear') {
        await API.transfer.clear([id]);
        shareTaskOrigin.delete(String(id));
      } else if (act === 'saveShare') {
        var origin = shareTaskOrigin.get(String(id)) || (t && t.sharePwdId ? { url: 'https://pan.quark.cn/s/' + t.sharePwdId, passcode: '' } : null);
        if (!origin) {
          toast('warn', '该分享来源已不在当前会话中，请重新打开「导入外链」转存');
          return;
        }
        openShareImportModal({ text: origin.url, passcode: origin.passcode, autoResolve: true });
        return;
      } else if (act === 'locateCloud') {
        if (t && t.pdirFid) {
          setView('files');
          navigate(String(t.pdirFid), t.targetName || '目录');
          return;
        }
      } else if (act === 'open') {
        var done = false;
        if (API.has('transfer', 'openItem')) {
          try {
            var r = await API.transfer.openItem(id);
            done = r !== false;
          } catch (e) {
            if (isWebRuntime()) { reportError(e, '无法保存到本机'); return; }
            done = false;
          }
        }
        if (!done && !isWebRuntime()) {
          var p = t && (t.localDir || t.localPath);
          if (p) { await API.dialog.showInFolder(p); }
          else { toast('warn', '该任务没有可定位的本地路径'); }
        }
      }
      refreshTransfers();
    } catch (err) {
      reportError(err, '操作失败');
    }
  }

  async function chunkedTransferIds(ids, fn) {
    var chunkSize = isWebRuntime() ? 5000 : ids.length;
    for (var offset = 0; offset < ids.length; offset += chunkSize) {
      var batch = ids.slice(offset, offset + chunkSize);
      await fn(batch);
    }
  }

  async function removeSelectedTransfers() {
    var ids = Array.from(transferSelected);
    if (!ids.length) return;
    var ok = await confirmDialog({
      title: '移除选中的传输任务',
      message: '从列表移除 ' + ids.length + ' 个任务？',
      detail: '暂停任务移除后无法从现有进度继续。只清理应用创建的临时文件，保留已下载文件、上传源文件及云端文件。',
      confirmText: '移除任务'
    });
    if (!ok) return;
    try {
      var result = { removed: 0, skipped: 0, cleanupFailed: 0 };
      await chunkedTransferIds(ids, async function (batch) {
        var response = await API.transfer.remove(batch);
        if (!response || !Number.isInteger(response.removed)) {
          throw { code: 'UNAVAILABLE', message: '当前版本暂不支持移除选中任务' };
        }
        result.removed += response.removed;
        result.skipped += Number(response.skipped) || 0;
        result.cleanupFailed += Number(response.cleanupFailed) || 0;
        batch.forEach(function (id) {
          transferSelected.delete(id);
          shareTaskOrigin.delete(String(id));
        });
      });
      renderTransfers(true);
      var notices = ['已移除 ' + result.removed + ' 个任务'];
      if (result.skipped) notices.push('跳过 ' + result.skipped + ' 个已变化的任务');
      if (result.cleanupFailed) notices.push(result.cleanupFailed + ' 个任务的临时文件未清理');
      toast(result.skipped || result.cleanupFailed ? 'warn' : 'ok', notices.join('，'));
      refreshTransfers();
    } catch (err) {
      if (result.removed) toast('warn', '已移除 ' + result.removed + ' 个任务，其余可重试');
      reportError(err, '移除任务失败');
      refreshTransfers();
    }
  }

  async function clearFinished() {
    var ids = (state.transfers || []).filter(function (t) {
      return t.status === 'done' || t.status === 'canceled' || t.status === 'error';
    }).map(function (t) { return t.id; });
    if (!ids.length) { toast('info', '没有已结束的任务需要清除'); return; }
    var ok = await confirmDialog({
      title: '清除传输记录',
      message: '将从列表中移除 ' + ids.length + ' 个已结束（含失败/已取消）的任务记录。',
      detail: '仅清除记录，不会删除已下载的本地文件或云盘文件。',
      confirmText: '清除'
    });
    if (!ok) return;
    var cleared = 0;
    try {
      await chunkedTransferIds(ids, async function (batch) {
        await API.transfer.clear(batch);
        cleared += batch.length;
        batch.forEach(function (id) { shareTaskOrigin.delete(String(id)); });
      });
      toast('ok', '已清除 ' + cleared + ' 条记录');
      refreshTransfers();
    } catch (err) {
      if (cleared) toast('warn', '已清除 ' + cleared + ' 条记录，其余可重试');
      reportError(err, '清除记录失败');
      refreshTransfers();
    }
  }

  /* ================================================================== *
   * Agent 接入（设置页卡片）
   *
   * 设计约束：
   *  - 只做「启停 / 授权范围 / 操作记录 / MCP 配置」，不做聊天窗口；
   *  - 状态里只展示路径与计数，**绝不展示 token、Cookie 或凭据文件内容**；
   *  - 目录名与 fid 来自网盘，属不可信数据：一律用 textContent / createElement 渲染，
   *    不用 innerHTML 拼接；
   *  - 桥接层未注入或后端命令未接线时整块面板只显示提示，不发任何调用、不抛异常。
   * ================================================================== */

  /* ================================================================== *
   * 设置
   * ================================================================== */

  var optionalAssets = new Map();
  var optionalViews = new Map();
  window.QDLFeatureFactories = Object.create(null);

  function loadOptionalFactory(name) {
    var pending = optionalAssets.get(name);
    if (!pending) {
      pending = new Promise(function (resolve, reject) {
        var script = document.createElement('script');
        script.src = 'feature-' + name + '.js';
        script.onload = function () {
          script.remove();
          var create = window.QDLFeatureFactories[name];
          if (typeof create === 'function') resolve(create);
          else reject(new Error('功能资源无效'));
        };
        script.onerror = function () { script.remove(); reject(new Error('无法读取功能资源')); };
        (document.head || document.body).appendChild(script);
      }).catch(function (error) { optionalAssets.delete(name); throw error; });
      optionalAssets.set(name, pending);
    }
    return pending;
  }

  function mountOptionalTemplate(id) {
    var template = $(id);
    var children = Array.from(template.content.cloneNode(true).childNodes);
    children.forEach(function (node) { template.parentNode.appendChild(node); });
    return function () { children.forEach(function (node) { node.remove(); }); };
  }

  function getOptional(name, context) {
    var entry = optionalViews.get(name);
    if (!entry) {
      entry = { controller: new AbortController(), view: null, ready: null };
      optionalViews.set(name, entry);
      entry.ready = loadOptionalFactory(name).then(function (create) {
        if (entry.controller.signal.aborted) return null;
        entry.view = create(context, entry.controller.signal);
        return entry.view;
      }).catch(function (error) {
        if (!entry.controller.signal.aborted) {
          optionalViews.delete(name);
          reportError(error, '加载功能失败');
        }
        return null;
      });
    }
    return entry.ready;
  }

  function disposeOptional(name) {
    var entry = optionalViews.get(name);
    if (!entry) return;
    optionalViews.delete(name);
    entry.controller.abort();
    if (entry.view && entry.view.dispose) entry.view.dispose();
  }

  async function showAiSection(section) {
    if (!state.settings.aiBetaEnabled) return;
    var ai = await getOptional('ai', { API, ROOT_FID, confirmDialog, currentDirName, h,
      pad2, reportError, state, toast, mount: mountOptionalTemplate });
    if (!ai || !state.settings.aiBetaEnabled || state.view !== section) return;
    if (section === 'chat') ai.ensureChat();
    else ai.ensureAgent();
  }

  function shareUi() {
    return getOptional('share', { API, sameAccountSession, sanitizeDownloadSize, shareTaskOrigin, trimMapLimit, maybeOfferCouponBanner, DEFAULT_SORT, ROOT_FID, awaitTask, el,
      ensureLoggedInForWrite, extractQuarkShareLinks, fmtSize, fmtTime, friendlyErrorMessage, h,
      hasActiveOverlay, icon, iconFor, invalidateDirCache, openOverlay, pickDirDialog,
      refreshQuota, refreshTransfers, reloadCurrent, saveSettings, state, toast });
  }

  async function openShareImportModal(initial) {
    if (!state.settings.shareLinksEnabled) return;
    var share = await shareUi();
    if (share) return share.open(initial);
  }

  async function openArchiveModal(item) {
    if (!state.settings.cloudArchiveEnabled) return;
    var archive = await getOptional('archive', { API, activeUnarchivePolls, ROOT_FID, confirmDialog, currentDirName,
      dirNameOf, ensureLoggedInForWrite, fmtInt, fmtSize, friendlyErrorMessage, h, icon, iconFor,
      invalidateDirCache, navigate, openOverlay, pickDirDialog, reloadCurrent, sameAccountSession,
      setView, silentRefreshAccountAndQuota, state, toast });
    if (archive) return archive.open(item);
  }

  var clipboardListening = false;

  function clipboardAvailable() {
    if (!state.settings.shareLinksEnabled || !state.settings.clipboardShareDetect || !API.has('clipboard', 'readText')) return false;
    var web = window.qk && window.qk.runtime === 'web';
    return !web || !!(navigator.clipboard && typeof navigator.clipboard.readText === 'function');
  }

  async function checkClipboardForShareLink(force) {
    if (!clipboardAvailable() || !state.account || !state.account.loggedIn || state.account.expired) return;
    var share = await shareUi();
    if (share && clipboardAvailable()) await share.checkClipboard(force);
  }

  function onClipboardFocus() { checkClipboardForShareLink(false); }
  function onClipboardVisibility() { if (!document.hidden) onClipboardFocus(); }

  function syncClipboard() {
    var enabled = clipboardAvailable();
    if (enabled === clipboardListening) return;
    clipboardListening = enabled;
    if (enabled) {
      window.addEventListener('focus', onClipboardFocus);
      document.addEventListener('visibilitychange', onClipboardVisibility);
    } else {
      window.removeEventListener('focus', onClipboardFocus);
      document.removeEventListener('visibilitychange', onClipboardVisibility);
      var share = optionalViews.get('share');
      if (share && share.view) share.view.resetClipboard();
    }
  }

  var layoutState = null;
  var layoutSeq = 0;
  var expirySeq = 0;
  var toolsSignature = '';
  var toolNames = { favoriteFolders: '常用文件夹', myShares: '我的分享', recentFiles: '最近使用',
    recentSaved: '最近保存', contentSearch: '内容搜索', duplicateFinder: '查找重复', folderLayout: '目录视图', resumePlayback: '播放记录' };

  function clearExpiry() {
    expirySeq++;
    if ($('expiry-tip')) $('expiry-tip').hidden = true;
  }

  async function checkExpiry() {
    clearExpiry();
    var seq = expirySeq;
    try {
      var res = await API.fs.library({ action: 'expiry' });
      if (seq !== expirySeq || !state.settings.expiryNotice || state.view !== 'recycle') return;
      var tip = $('expiry-tip');
      tip.hidden = !res.total;
      tip.textContent = '回收站有 ' + res.total + ' 项即将过期，请查看剩余保留时间。';
    } catch (_) { /* The regular recycle list continues to show individual deadlines. */ }
  }

  function useLayout(value) {
    state.sortBy = value && value.sortBy || state.settings.sortBy || DEFAULT_SORT;
    updateSortIndicators();
    applyViewMode(value && value.viewMode || state.settings.viewMode, false);
  }

  async function restoreLayout(fid) {
    var seq = ++layoutSeq;
    layoutState = null;
    try {
      var saved = await API.fs.library({ action: 'layout', fid: String(fid) });
      if (seq !== layoutSeq || !state.settings.folderLayout || state.mode !== 'browse' || fid !== state.fid) return;
      layoutState = { fid: String(fid), scope: saved.scope };
      useLayout(saved.value);
    } catch (_) { if (seq === layoutSeq) useLayout(null); }
  }

  async function saveLayout(change) {
    if (!state.settings.folderLayout || state.mode !== 'browse') return saveSettings(change);
    var seq = ++layoutSeq;
    var fid = String(state.fid);
    var view = { sortBy: state.sortBy, viewMode: state.viewMode };
    try {
      var binding = layoutState && layoutState.fid === fid ? layoutState : await API.fs.library({ action: 'layout', fid: fid });
      if (seq !== layoutSeq || !state.settings.folderLayout) return;
      layoutState = { fid: fid, scope: binding.scope };
      await API.fs.library(Object.assign({ action: 'setLayout' }, layoutState, view));
    } catch (e) { if (seq === layoutSeq) reportError(e, '保存当前目录视图失败'); }
  }

  async function resetLayout() {
    var fid = String(state.fid);
    var seq = ++layoutSeq;
    var binding = await API.fs.library({ action: 'layout', fid: fid });
    if (seq !== layoutSeq || !state.settings.folderLayout) return;
    await API.fs.library({ action: 'clearLayout', scope: binding.scope, fid: fid });
    if (seq !== layoutSeq) return;
    useLayout(null);
    reloadCurrent();
  }

  function toolKeys() {
    return Object.keys(toolNames).filter(function (k) {
      return state.settings[k] && (k !== 'resumePlayback' || state.settings.mediaPlayback);
    });
  }

  async function openTools(pin) {
    if (needsLoginState()) return doQrLogin();
    var keys = toolKeys();
    if (!keys.length || pin && !state.settings.favoriteFolders) return;
    var tools = await getOptional('library', { API, h, icon, openOverlay, fmtTime, fmtSize, copyText, toast,
      state, openItem, previewKey, navigate, resetLayout, toolNames, currentDirName, confirmDialog });
    if (tools && !needsLoginState()) tools.open(keys, pin);
  }

  function onToolsClick() { openTools(); }

  function syncTools() {
    var settings = state.settings;
    if (!settings.expiryNotice) clearExpiry();
    var keys = toolKeys();
    var signature = keys.join('|');
    if (toolsSignature === signature) return;
    var old = toolsSignature.split('|');
    toolsSignature = signature;
    disposeOptional('library');
    var btn = $('library-tools');
    if (btn) {
      btn.hidden = !keys.length;
      btn.removeEventListener('click', onToolsClick);
      if (keys.length) btn.addEventListener('click', onToolsClick);
    }
    if (old.includes('folderLayout') && !settings.folderLayout) {
      layoutState = null;
      layoutSeq++;
      useLayout(null);
      if (!needsLoginState()) {
        if (state.view === 'files') reloadCurrent();
        else pendingFilesRefresh = true;
      }
    } else if (!old.includes('folderLayout') && settings.folderLayout && state.loadedOnce && !needsLoginState() && state.mode === 'browse') {
      navigate(state.fid, currentDirName(), null, { fromHistory: true, restoreScroll: true, crumbs: cloneCrumbs(state.crumbs) });
    }
  }

  var featureRows = [];
  var featurePending = new Map();
  var moduleFilter = 'all';
  var pendingPreset = '';
  var featureQueue = Promise.resolve();
  var hintStorage = 'qdl-preview-hints-v1';
  var mutedHints = new Set();
  var pendingHint = null;
  var sessionViewId = 0;
  var previewOffers = {
    mediaPlayback: ['在线播放', '无需下载完整文件，视频画质按当前账号权益提供。', '开启并播放'],
    imagePreview: ['图片查看', '直接查看或缩放图片，单张最多 16 MiB。', '开启并查看'],
    textPreview: ['文本阅读', '直接阅读 UTF-8 文本的前 256 KiB。', '开启并阅读'],
    documentPreview: ['文档预览', '通过夸克查看文档预览图，最多显示 50 页。', '开启并预览']
  };

  function rememberMutedHints() {
    try { localStorage.setItem(hintStorage, JSON.stringify(Array.from(mutedHints))); } catch (_) {}
    $('hint-restore').hidden = mutedHints.size === 0;
  }

  function offerPreview(item, key) {
    if (pendingHint || hasActiveOverlay()) return;
    var spec = previewOffers[key];
    var sessionId = sessionViewId;
    openOverlay(function (ui) {
      pendingHint = ui;
      var busy = false;
      ui.setResolve(function () { pendingHint = null; });
      var dlg = ui.panel;
      dlg.classList.add('preview-offer');
      dlg.setAttribute('aria-labelledby', 'offer-heading');
      var head = h('div', 'dlg-head');
      var heading = h('h3', 'dlg-title', '开启「' + spec[0] + '」？');
      heading.id = 'offer-heading';
      head.append(icon(key === 'mediaPlayback' ? 'file-video' : 'preview', 'dlg-ic'), heading);
      var body = h('div', 'dlg-body');
      var file = h('div', 'offer-file');
      var name = h('strong', null, item.name);
      name.title = item.name;
      file.append(name, h('span', 'muted', item.sizeKnown === false ? '' : fmtSize(item.size)));
      var note = h('p', 'dlg-msg', spec[1] + ' 开启后，双击同类文件会直接打开。');
      var mute = h('label', 'offer-mute');
      var check = h('input');
      check.type = 'checkbox';
      mute.append(check, h('span', null, '以后双击这类文件直接下载'));
      body.append(file, note, mute);
      var foot = h('div', 'dlg-foot');
      var cancel = h('button', 'btn btn-ghost', '取消');
      var download = h('button', 'btn', '下载原文件');
      var enable = h('button', 'btn btn-primary', spec[2]);
      enable.dataset.autofocus = '1';
      check.onchange = function () { enable.disabled = busy || check.checked; };
      cancel.onclick = function () { ui.close(); };
      download.onclick = function () {
        if (busy || pendingHint !== ui || sessionId !== sessionViewId) return;
        if (check.checked) { mutedHints.add(key); rememberMutedHints(); }
        ui.close();
        downloadItems([item]);
      };
      enable.onclick = async function () {
        if (busy || pendingHint !== ui || sessionId !== sessionViewId) return;
        busy = true;
        check.disabled = download.disabled = enable.disabled = true;
        enable.textContent = '正在开启…';
        var ok = await changeFeature(key, true);
        if (pendingHint !== ui || sessionId !== sessionViewId) return;
        if (!ok || !state.settings[key]) {
          busy = false;
          check.disabled = download.disabled = enable.disabled = false;
          enable.textContent = '重试开启';
          note.textContent = '未能开启。可以重试，或选择下载原文件。';
          return;
        }
        ui.close();
        if (state.view === 'files') {
          var current = state.itemMap[String(item.fid)];
          if (current && current.name === item.name && previewType(current) === key) openItem(current, false);
        }
      };
      foot.append(cancel, download, enable);
      dlg.append(head, body, foot);
    });
  }

  function selectedFeature(k) {
    if (k === 'downloadChannel') return (pendingChannel || state.settings.downloadChannel) === 'fast';
    return featurePending.has(k) ? featurePending.get(k).enabled : !!state.settings[k];
  }

  function renderModulePanel() {
    if (!featureRows.length) return;
    var query = $('module-search').value.toLowerCase().trim().replace(/^\./, '');
    var enabled = 0, shown = 0;
    featureRows.forEach(function (r) {
      var blocked = r.parent && !selectedFeature(r.parent);
      var on = !!(!blocked && selectedFeature(r.key));
      if (on) enabled++;
      r.input.checked = on;
      r.input.disabled = presetChanging || !API.has('settings', 'set');
      if (r.key === 'downloadChannel') {
        r.input.disabled = r.input.disabled || !canSelectFast();
        r.hint.textContent = fastHint();
      }
      r.row.setAttribute('aria-busy', String(featurePending.has(r.key) || (r.key === 'downloadChannel' && !!pendingChannel)));
      if (r.parent) {
        var help = blocked ? r.help + ' 同时开启「' + r.parentName + '」。' : r.help;
        if (r.hint.textContent !== help) r.hint.textContent = help;
      }
      r.row.hidden = (moduleFilter !== 'all' && (moduleFilter === 'enabled') !== on) || (query && !r.search.includes(query)) ? true : false;
      if (!r.row.hidden) shown++;
    });
    el.viewFeatures.querySelectorAll('.module-group').forEach(function (group) {
      group.hidden = !Array.from(group.querySelectorAll('.module-row')).some(function (r) { return !r.hidden; });
    });
    $('module-empty').hidden = shown > 0;
    $('module-count').textContent = (featurePending.size || presetChanging || pendingChannel ? '保存中…' : '已开启 ' + enabled + ' / ' + featureRows.length);
    var mode = pendingPreset || (featurePending.size ? 'custom' : state.settings.featurePreset);
    el.featurePreset.querySelectorAll('[data-preset]').forEach(function (b) {
      b.setAttribute('aria-pressed', String(b.dataset.preset === mode));
      b.disabled = presetChanging || !API.has('settings', 'applyPreset');
    });
    el.viewFeatures.querySelectorAll('[data-filter-enabled]').forEach(function (btn) {
      var selected = moduleFilter === btn.dataset.filterEnabled;
      btn.setAttribute('aria-pressed', String(selected));
      btn.classList.toggle('active', selected);
    });
  }

  function changeFeature(key, enabled, parent) {
    if (presetChanging) return Promise.resolve(false);
    var patch = { [key]: enabled };
    if (parent && enabled && (!selectedFeature(parent) || featurePending.has(parent))) patch[parent] = true;
    if (!state.settings.featuresConfigured) patch.featuresConfigured = true;
    var token = {};
    Object.keys(patch).forEach(function (k) { featurePending.set(k, { token: token, enabled: patch[k] }); });
    renderModulePanel();
    var job = featureQueue.then(async function () {
      try {
        var ok = await saveSettings(patch);
        if (ok && enabled && previewOffers[key] && mutedHints.delete(key)) rememberMutedHints();
        if (ok && key === 'aiBetaEnabled' && enabled && state.view === 'settings') showAiSection('settings');
        return ok;
      } finally {
        Object.keys(patch).forEach(function (k) {
          if (featurePending.get(k) && featurePending.get(k).token === token) featurePending.delete(k);
        });
        renderModulePanel();
      }
    });
    featureQueue = job.catch(function (e) { reportError(e, '开关更新失败'); return false; });
    return featureQueue;
  }

  function initModulePanel() {
    try {
      var savedHints = JSON.parse(localStorage.getItem(hintStorage) || '[]');
      if (Array.isArray(savedHints)) savedHints.filter(function (k) { return Object.hasOwn(previewOffers, k); }).forEach(function (k) { mutedHints.add(k); });
    } catch (_) {}
    $('hint-restore').hidden = !mutedHints.size;
    $('hint-restore').addEventListener('click', function () {
      mutedHints.clear();
      rememberMutedHints();
      toast('ok', '已恢复双击时的预览提示');
    });
    el.viewFeatures.querySelectorAll('.module-row').forEach(function (row) {
      if (isWebRuntime() && row.hasAttribute('data-desktop-feature')) { row.hidden = true; return; }
      var key = row.dataset.feature;
      var input = row.querySelector('input');
      var hint = row.querySelector('.sethint');
      var parent = row.dataset.parent;
      var related = featureRows.find(function (r) { return r.key === parent; });
      featureRows.push({ key: key, input: input, row: row, hint: hint, help: hint.textContent,
        search: (row.closest('.module-group').querySelector('h3').textContent + ' ' + row.textContent + ' ' + row.dataset.keywords).toLowerCase(),
        parent: parent, parentName: related ? related.input.getAttribute('aria-label') : '' });
      input.addEventListener('change', function () {
        if (key === 'downloadChannel') return selectDownloadChannel(input.checked ? 'fast' : 'standard');
        changeFeature(key, input.checked, parent);
      });
    });
    $('module-search').addEventListener('input', renderModulePanel);
    $('module-reset').addEventListener('click', function () { moduleFilter = 'all'; $('module-search').value = ''; renderModulePanel(); });
    el.viewFeatures.querySelectorAll('[data-filter-enabled]').forEach(function (btn) {
      btn.addEventListener('click', function () { moduleFilter = btn.dataset.filterEnabled; renderModulePanel(); });
    });
    el.featurePreset.querySelectorAll('[data-preset]').forEach(function (btn) {
      btn.addEventListener('click', function () { applyFeaturePreset(btn.dataset.preset); });
    });
  }

  var extraFields = ['resumePlayback', 'continuousPlay', 'externalSubtitles', 'imageGallery', 'documentPreview', 'favoriteFolders', 'folderLayout', 'myShares', 'recentFiles', 'recentSaved', 'expiryNotice', 'contentSearch', 'duplicateFinder'];
  var previewFields = ['mediaPlayback', 'imagePreview', 'textPreview', 'documentPreview'];
  var lastArchiveEnabled = '';
  var presetChanging = false;

  function renderFeatureSettings() {
    if (el.filterPills) Array.prototype.forEach.call(el.filterPills.querySelectorAll('.pill'), function(b) {
      b.title = b.textContent;
      b.setAttribute('aria-label', b.textContent);
    });
    if (!state.settings.globalCategories) {
      globalScope = false;
      if (state.category) leaveSearch();
      if (state.history.some(function (entry) { return !!entry.category; })) {
        var prior = state.history.slice(0, state.historyIndex + 1);
        state.historyIndex -= prior.filter(function (entry) { return !!entry.category; }).length;
        state.history = state.history.filter(function (entry) { return !entry.category; });
        updateHistoryButtons();
      }
    }
    syncScope();
    if (!state.settings.shareLinksEnabled) disposeOptional('share');
    if (!state.settings.cloudArchiveEnabled) disposeOptional('archive');
    if (el.btnShareImport) el.btnShareImport.hidden = !state.settings.shareLinksEnabled || state.view !== 'files';
    syncClipboard();
    if (el.featureWelcome) el.featureWelcome.hidden = !API.injected || state.settings.featuresConfigured;
    if (state.view === 'features') renderModulePanel();
    syncTools();
    var activePreview = optionalViews.get('preview');
    if (activePreview && activePreview.view) activePreview.view.sync(state.settings);
    if (!previewFields.some(function (k) { return state.settings[k]; })) disposeOptional('preview');
    var fileFeatures = [state.settings.cloudArchiveEnabled, state.settings.mediaPlayback, state.settings.imagePreview, state.settings.textPreview, state.settings.documentPreview].join('/');
    if (fileFeatures !== lastArchiveEnabled) {
      lastArchiveEnabled = fileFeatures;
      listVersion += 1;
      if (el.listwrap) scheduleRows();
      if (el.bulkbar) updateSelectAll();
      if (state.inspectorOpen) renderInspector();
    }
  }

  function acceptSettings(saved) {
    if (!saved || typeof saved !== 'object') return;
    if (Number(saved.featureRevision) < state.settings.featureRevision) return;
    var authorWasOn = state.settings.serverOptIn;
    var expiryWasOn = state.settings.expiryNotice;
    Object.assign(state.settings, saved);
    if (!expiryWasOn && saved.expiryNotice && state.view === 'recycle' && !needsLoginState()) checkExpiry();
    if (authorWasOn && !state.settings.serverOptIn) resetAuthorUi();
    else if (!authorWasOn && state.settings.serverOptIn && !state.hub.connectionChanging) initHubOnBoot();
    renderSettings();
  }

  function focusFeatures() {
    setView('features');
    el.viewFeatures.scrollTop = 0;
    var active = el.featurePreset.querySelector('[aria-pressed="true"]');
    if (active) active.focus({ preventScroll: true });
  }

  async function applyFeaturePreset(mode) {
    if (presetChanging) return;
    if (mode === 'skip') {
      await saveSettings({ featuresConfigured: true });
      return;
    }
    presetChanging = true;
    pendingPreset = mode;
    renderModulePanel();
    try {
      await featureQueue;
      acceptSettings(await API.settings.applyPreset(mode));
      $('module-search').value = '';
      moduleFilter = 'all';
      if (mode === 'custom') {
        setView('features');
      } else if (mode === 'advanced' && state.view === 'settings') {
        showAiSection('settings');
      }
    } catch (error) {
      reportError(error, '应用功能预设失败');
    } finally {
      presetChanging = false;
      pendingPreset = '';
      renderModulePanel();
      if (mode === 'custom' && state.view === 'features') focusFeatures();
    }
  }

  function applyTheme(theme) {
    var t = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', t);
    var csMeta = document.querySelector && document.querySelector('meta[name="color-scheme"]');
    if (csMeta) csMeta.setAttribute('content', t);
    try { if (typeof localStorage !== 'undefined') localStorage.setItem('qk-theme', t); } catch (_) {}
    if (el.themeSeg) {
      Array.prototype.forEach.call(el.themeSeg.querySelectorAll('.seg'), function (b) {
        var on = b.dataset.theme === t;
        b.classList.toggle('active', on);
        b.setAttribute('aria-checked', on ? 'true' : 'false');
      });
    }
  }

  function applyAiBeta(enabled) {
    var on = !!enabled;
    state.settings.aiBetaEnabled = on;
    if (el.navChat) el.navChat.hidden = !on;
    if (el.agentCard) el.agentCard.hidden = !on;
    if (!on) disposeOptional('ai');
    if (el.aiBetaHint) {
      el.aiBetaHint.textContent = on
        ? 'Beta 测试功能已开启，可在「设置」配置 Agent 接入。'
        : '默认关闭。开启后可在「设置」配置 Agent 接入。';
    }
    if (!on && state.view === 'chat') setView('features');
  }

  function renderAppVersion() {
    if (!el.appVersionText) return;
    var info = state.appInfo;
    if (info && info.version) {
      var plat = info.platform ? (' · ' + info.platform + (info.arch ? '/' + info.arch : '')) : '';
      el.appVersionText.textContent = '夸克网盘极简版 v' + info.version + ' · ' + (info.runtime || 'Tauri 2 + Rust') + plat;
      if (info.linuxRuntime) {
        var runtime = info.linuxRuntime;
        [runtime.distro, runtime.display, runtime.softwareRendering ? '兼容渲染' : ''].filter(Boolean).forEach(function (label) {
          el.appVersionText.textContent += ' · ' + label;
        });
      }
    } else {
      el.appVersionText.textContent = '夸克网盘极简版 · Tauri 2 + Rust';
    }
  }

  async function loadAppInfo() {
    if (!API.has('app', 'info')) { renderAppVersion(); return; }
    try {
      var info = await API.app.info();
      if (info && typeof info === 'object') { state.appInfo = info; renderDownloadChannel(); renderModulePanel(); }
      if (info && info.updateRestored) toast('warn', '新版未能启动，已恢复上一版本。');
      if (info && info.updateFailed) toast('warn', '上次更新未能完成，请重试或打开安装包检查。');
    } catch (_) { /* 静默 */ }
    renderAppVersion();
  }

  var profileLocation = null;
  var profileActionPending = false;

  function renderProfileLocation() {
    var row = $('set-profile-location');
    if (!row) return;
    row.hidden = !profileLocation;
    if (!profileLocation) return;
    var activePath = profileLocation.active || profileLocation.path || '';
    var defaultPath = profileLocation.default || '';
    var canMove = API.has('app', 'scheduleProfileMove') && !!profileLocation.managed;
    $('profile-active').value = activePath;
    var defEl = $('profile-default');
    if (defEl) {
      defEl.hidden = !defaultPath;
      defEl.textContent = defaultPath ? ('系统默认：' + defaultPath) : '';
    }
    var pickBtn = $('btn-profile-pick');
    var enterBtn = $('btn-profile-enter');
    var cancelBtn = $('btn-profile-cancel');
    if (pickBtn) {
      pickBtn.hidden = !API.has('app', 'scheduleProfileMove');
      pickBtn.disabled = !canMove || profileActionPending;
    }
    if (enterBtn) {
      enterBtn.hidden = !API.has('app', 'scheduleProfileMove');
      enterBtn.disabled = !canMove || profileActionPending;
    }
    if (cancelBtn) {
      cancelBtn.hidden = !API.has('app', 'scheduleProfileMove') || !profileLocation.pending;
      cancelBtn.disabled = profileActionPending;
    }
    var status = $('profile-pending');
    var notes = [];
    if (profileLocation.warning) notes.push(profileLocation.warning);
    if (profileLocation.pending) notes.push('下次启动迁移至 ' + profileLocation.pending);
    if (!profileLocation.managed) notes.push(isWebRuntime() ? 'Web 端资料目录由启动参数指定' : '当前由启动环境指定');
    status.hidden = !notes.length;
    status.textContent = notes.join(' · ');
  }

  async function loadProfileLocation() {
    if (!API.has('app', 'profileInfo')) return;
    try {
      profileLocation = await API.app.profileInfo();
      renderProfileLocation();
    } catch (err) {
      reportError(err, '读取应用资料目录失败');
    }
  }

  async function changeProfileLocation(cancel, enteredPath) {
    if (!profileLocation || !profileLocation.managed || profileActionPending) return;
    profileActionPending = true;
    renderProfileLocation();
    try {
      var target = cancel ? null : (enteredPath === undefined ? await API.dialog.saveDir({ purpose: 'profile' }) : enteredPath);
      if (!cancel && !target) return;
      profileLocation = await API.app.scheduleProfileMove({ target: target });
      toast('ok', cancel ? '已取消迁移' : '已安排迁移。完全退出后重新打开应用即可生效，原目录会保留。');
    } catch (err) {
      reportError(err, '无法更改资料目录');
    } finally {
      profileActionPending = false;
      renderProfileLocation();
    }
  }

  function updatePerfWarning() {
    if (!el.setPerfWarn) return;
    var upC = parseInt(el.upConc ? el.upConc.value : state.settings.uploadConcurrency, 10) || state.settings.uploadConcurrency;
    var upP = parseInt(el.upPart ? el.upPart.value : state.settings.uploadPartConcurrency, 10) || state.settings.uploadPartConcurrency;
    var dnC = parseInt(el.downConc ? el.downConc.value : state.settings.downloadConcurrency, 10) || state.settings.downloadConcurrency;
    var dnP = parseInt(el.downParallel ? el.downParallel.value : state.settings.downloadParallel, 10) || state.settings.downloadParallel;
    var highs = [];
    if (upC > 6) highs.push('同时上传数 ' + upC + '（建议 ≤ 6）');
    if (upP > 12) highs.push('上传分片并发 ' + upP + '（建议 ≤ 12）');
    if (dnC > 6) highs.push('同时下载数 ' + dnC + '（建议 ≤ 6）');
    if (state.settings.downloadStrategy === 'parallel' && dnP > 32) highs.push('单文件下载连接 ' + dnP + '（建议 ≤ 32）');
    el.setPerfWarn.hidden = highs.length === 0;
    if (highs.length && el.setPerfWarnText) {
      el.setPerfWarnText.textContent = '已超过建议阈值：' + highs.join('、') + '。遇到网盘限速时，建议先用「自动」策略或从 4–8 路试起。高并发可能增加内存和磁盘开销。';
    }
  }

  function applyAskDownloadDir(ask) {
    var on = !!ask;
    state.settings.askDownloadDir = on;
    if (el.setAskDlDir) {
      Array.prototype.forEach.call(el.setAskDlDir.querySelectorAll('.seg'), function (b) {
        var active = (b.dataset.askDl === 'on') === on;
        b.classList.toggle('active', active);
        b.setAttribute('aria-checked', active ? 'true' : 'false');
      });
    }
  }

  async function loadSettings() {
    el.envHint.textContent = API.bridgeInfo().text;
    try {
      var s = await API.settings.get();
      if (s && typeof s === 'object') {
        state.settings = {
          downloadDir: s.downloadDir || '',
          askDownloadDir: s.askDownloadDir === true,
          uploadConcurrency: Math.max(1, Number(s.uploadConcurrency) || 3),
          downloadConcurrency: Math.max(1, Number(s.downloadConcurrency) || 2),
          downloadParallel: Math.max(1, Number(s.downloadParallel) || 16),
          backgroundMetadataTimeoutSeconds: s.backgroundMetadataTimeoutSeconds == null ? 10 : minInt(s.backgroundMetadataTimeoutSeconds, 0, 10),
          downloadStrategy: ['auto', 'sequential', 'parallel'].indexOf(s.downloadStrategy) >= 0 ? s.downloadStrategy : 'auto',
          downloadChannel: s.downloadChannel === 'fast' ? 'fast' : 'standard',
          uploadPartConcurrency: Math.max(1, Number(s.uploadPartConcurrency) || 4),
          theme: s.theme === 'dark' ? 'dark' : 'light',
          aiBetaEnabled: s.aiBetaEnabled === true,
          serverOptIn: s.serverOptIn === true,
          telemetryOptIn: s.telemetryOptIn === true,
          updateChannel: s.updateChannel === 'beta' ? 'beta' : 'stable',
          announcementTargeting: s.announcementTargeting === true,
          serverPrompted: s.serverPrompted === true,
          tutorialSeen: s.tutorialSeen === true,
          clipboardShareDetect: s.clipboardShareDetect !== false,
          shareLinksEnabled: s.shareLinksEnabled !== false,
          cloudArchiveEnabled: s.cloudArchiveEnabled !== false,
          globalCategories: s.globalCategories === true,
          mediaPlayback: s.mediaPlayback === true,
          imagePreview: s.imagePreview === true,
          textPreview: s.textPreview === true,
          sessionKeepalive: s.sessionKeepalive === true,

          featurePreset: s.featurePreset || 'custom',
          featuresConfigured: s.featuresConfigured !== false,
          featureRevision: Number(s.featureRevision) || 0,
          viewMode: s.viewMode === 'grid' ? 'grid' : 'list',
          sortBy: typeof s.sortBy === 'string' && s.sortBy ? s.sortBy : DEFAULT_SORT
        };
        extraFields.forEach(function (k) { state.settings[k] = s[k] === true; });
        state.sortBy = state.settings.sortBy;
        applyTheme(state.settings.theme);
        applyAiBeta(state.settings.aiBetaEnabled);
        applyAskDownloadDir(state.settings.askDownloadDir);
        applyViewMode(state.settings.viewMode, false);
        updateSortIndicators();
        renderSettings();
        return true;
      }
    } catch (err) {
      if (API.injected && !API.isMock) reportError(err, '读取设置失败');
    }
    applyTheme(state.settings.theme);
    applyAiBeta(state.settings.aiBetaEnabled);
    applyAskDownloadDir(state.settings.askDownloadDir);
    applyViewMode(state.settings.viewMode, false);
    updateSortIndicators();
    renderSettings();
  }

  var pendingChannel = null;
  function canSelectFast() {
    return !pendingChannel && !needsLoginState() && !(state.appInfo && state.appInfo.engineKind === 'public-stub');
  }
  function fastHint() {
    if (state.appInfo && state.appInfo.engineKind === 'public-stub') return '此构建未包含传输引擎。';
    if (needsLoginState()) return '登录网盘后可开启，无需单独登录快传。';
    var tier = String((state.account && state.account.memberTier) || '').toUpperCase();
    if (tier === 'SUPER_VIP' || tier === '88VIP' || tier === 'VIP') {
      return '新下载会先发给自己，留下快传记录（≤ 2 MiB 小文件自动直走普通通道）。会员普通通道通常更快且无记录，失败时自动转普通下载。';
    }
    return '新下载会先发给自己，留下快传记录（≤ 2 MiB 小文件自动直走普通通道）。失败时自动转普通下载。';
  }
  function renderDownloadChannel() {
    if (el.downChannel) {
      el.downChannel.value = pendingChannel || state.settings.downloadChannel || 'standard';
      el.downChannel.disabled = !canSelectFast();
      $('down-channel-hint').textContent = fastHint();
    }
    if (el.btnSwitchStandard) el.btnSwitchStandard.disabled = !!pendingChannel;
    renderFastChannelBanner();
  }
  async function selectDownloadChannel(channel) {
    if (!canSelectFast() || channel === state.settings.downloadChannel) {
      renderDownloadChannel();
      renderModulePanel();
      return;
    }
    pendingChannel = channel;
    renderDownloadChannel();
    renderModulePanel();
    var account = state.account;
    try {
      var patch = { downloadChannel: channel };
      if (account.sessionGeneration != null) patch.channelGeneration = account.sessionGeneration;
      var saved = await API.settings.set(patch);
      if (!sameAccountSession(account)) return;
      acceptSettings(saved);
      state.betaMetrics.channelSwitches += 1;
      toast('ok', channel === 'fast' ? '已开启快传优先，新下载会发给自己' : '已切换到普通下载');
    } catch (err) {
      reportError(err, '下载通道设置失败');
    } finally {
      pendingChannel = null;
      renderDownloadChannel();
      renderModulePanel();
    }
  }

  function renderSettings() {
    el.dlDir.value = state.settings.downloadDir || '';
    el.dlDir.placeholder = state.settings.downloadDir ? '' : '尚未设置（首次下载时会提示选择）';
    applyAskDownloadDir(state.settings.askDownloadDir);
    el.upConc.value = state.settings.uploadConcurrency;
    el.downConc.value = state.settings.downloadConcurrency;
    if (el.upPart) el.upPart.value = state.settings.uploadPartConcurrency;
    if (el.downParallel) el.downParallel.value = state.settings.downloadParallel;
    if (el.downStrategy) el.downStrategy.value = state.settings.downloadStrategy;
    renderDownloadChannel();
    var manualParallel = $('manual-download-parallel');
    if (manualParallel) manualParallel.hidden = state.settings.downloadStrategy !== 'parallel';
    if (el.metadataTimeout) el.metadataTimeout.value = state.settings.backgroundMetadataTimeoutSeconds;
    updatePerfWarning();
    applyTheme(state.settings.theme);
    applyAiBeta(state.settings.aiBetaEnabled);
    renderFeatureSettings();
    renderHubSettings();
    renderFeedbackView();
    renderAppVersion();
    renderSettingsAccountHint();
  }

  async function saveSettings(patch) {
    try {
      var s = await API.settings.set(patch);
      acceptSettings(s);
      return true;
    } catch (err) {
      renderSettings();
      reportError(err, '保存设置失败');
      return false;
    }
  }

  async function pickDownloadDir() {
    try {
      var dir = await API.dialog.saveDir(state.settings.downloadDir || undefined);
      if (!dir) return;
      if (await saveSettings({ downloadDir: dir })) toast('info', '下载目录已更新');
    } catch (err) {
      reportError(err, '选择目录失败');
    }
  }

  /* ================================================================== *
   * 视图切换
   * ================================================================== */

  /* ================================================================== *
   * 可选作者服务器（在线更新直链 / 脱敏性能日志 / 应用内反馈）
   *
   * 隐私硬约定：
   *  - 正式版默认关闭作者服务器连接，官方 Beta 固定启用脱敏遥测；
   *  - 开启后仅在 X25519+AES-256-GCM 端到端加密下上传经脱敏的非敏感摘要；
   *  - 更新清单经 Ed25519 验签，直链下载包经 SHA-256 校验后才落盘。
   * ================================================================== */

  function hubBridgeReady() {
    return !!API.injected && API.has('hub', 'setOptIn');
  }

  function hubAvailable() {
    return hubBridgeReady() && !(state.hub.config && state.hub.config.available === false);
  }

  function renderHubSettings() {
    var avail = hubAvailable();
    if (el.hubCard) el.hubCard.hidden = !avail;
    var navFb = $('nav-feedback');
    if (navFb) navFb.hidden = !avail || !state.settings.serverOptIn;
    if (state.view === 'feedback' && !state.settings.serverOptIn) setView('files');
    if (!avail) {
      if (state.view === 'feedback') setView('files');
      return;
    }
    var on = !!state.settings.serverOptIn;
    var required = !!(state.hub.config && state.hub.config.telemetryRequired);
    var needsConfirmation = on && !required && !state.settings.telemetryOptIn;
    var connectionLabel = $('hub-connection-label');
    if (connectionLabel) connectionLabel.textContent = required ? '作者服务器连接' : '作者服务器连接（可选）';
    var privacyNote = $('hub-privacy-note');
    if (privacyNote) privacyNote.textContent = required
      ? '官方 Beta 固定上报脱敏的运行、错误和上传下载性能统计。正式版可自行选择是否上报。'
      : '开启后可检查更新、接收公告、提交反馈，并自动上报脱敏的运行、错误和传输性能统计。关闭连接将同时停止上报。';
    if (el.hubConsentNote) el.hubConsentNote.hidden = !needsConfirmation;
    if (el.hubStatusBadge) {
      el.hubStatusBadge.textContent = required ? 'Beta · 固定启用脱敏遥测' : !on ? '已关闭 · 零外传'
        : (needsConfirmation ? '已连接 · 统计未启用' : '已开启 · 加密连接');
      el.hubStatusBadge.classList.toggle('hub-badge-on', on);
    }
    if (el.setHubOptIn) {
      el.setHubOptIn.hidden = required;
      Array.prototype.forEach.call(el.setHubOptIn.querySelectorAll('.seg'), function (b) {
        var active = (b.dataset.hubOptin === 'on') === on;
        b.classList.toggle('active', active);
        b.setAttribute('aria-checked', active ? 'true' : 'false');
        b.disabled = required || !hubBridgeReady() || !!state.hub.connectionChanging;
        if (b.dataset.hubOptin === 'on') {
          b.textContent = needsConfirmation ? '确认开启' : '开启连接';
        }
      });
    }
    var channel = $('hub-update-channel');
    if (channel) {
      channel.value = state.settings.updateChannel || (required ? 'beta' : 'stable');
      channel.disabled = state.hub.checking || state.hub.downloading || !!state.hub.installing;
    }
    var targeted = $('hub-ann-targeting');
    if (targeted) {
      targeted.checked = state.settings.announcementTargeting;
      targeted.disabled = !on;
    }
    var recipient = $('hub-ann-recipient');
    if (recipient) {
      var id = on && state.settings.announcementTargeting && state.hub.config && state.hub.config.announcementRecipient;
      recipient.hidden = !id;
      recipient.textContent = id ? '本设备公告编号：' + id : '';
    }
    if (el.btnHubCheck) el.btnHubCheck.disabled = !hubBridgeReady() || !on || state.hub.checking;
    if (el.btnHubLogs) el.btnHubLogs.disabled = !hubBridgeReady();
    if (el.hubCryptoText && state.hub.config && state.hub.config.cryptoSummary) {
      el.hubCryptoText.textContent = '链路安全：' + state.hub.config.cryptoSummary + ' · 节点：' + (state.hub.config.region || '海外节点');
    }
    if (!on && el.hubUpdatePanel) {
      el.hubUpdatePanel.hidden = true;
    }
  }

  function renderFeedbackView() {
    var ready = hubBridgeReady();
    var on = !!state.settings.serverOptIn;
    if (el.fbGateCard) el.fbGateCard.hidden = !ready || on;
    var disabled = !ready || !on || state.hub.submittingFeedback;
    if (el.fbCategory) el.fbCategory.disabled = !ready || !on;
    if (el.fbContact) el.fbContact.disabled = !ready || !on;
    if (el.fbMessage) el.fbMessage.disabled = !ready || !on;
    if (el.fbIncludeLogs) el.fbIncludeLogs.disabled = !ready || !on;
    if (el.fbBtnPreview) el.fbBtnPreview.disabled = !ready;
    if (el.fbBtnSubmit) el.fbBtnSubmit.disabled = disabled;
    if (el.fbBtnEnable) el.fbBtnEnable.disabled = !ready;
    if (el.fbBtnRefreshHistory) {
      el.fbBtnRefreshHistory.disabled = !ready || !on || state.hub.feedbackLoading || !API.has('hub', 'listFeedback');
    }
    var author = authorView();
    if (author) author.renderFeedbackHistory();
  }

  function authorView() {
    var entry = optionalViews.get('author');
    return entry && entry.view;
  }

  async function useAuthor(action, options) {
    if (!state.settings.serverOptIn) return null;
    var author = await getOptional('author', { API, trimMapLimit, isHubRollback, HUB_POLL_MS, applyRuntimeTuning, banner,
      canInstallHubUpdate, clearBanner, el, finishHubPollAttempt, fmtBytes, fmtTime, h, hubBridgeReady,
      hubFeedbackPoll, hubUpdatePoll, hasActiveOverlay, icon, openAnnouncementLink, openCurrentRelease, openOverlay,
      openUpdateSettings, renderFeedbackView, renderHubSettings, renderHubUpdateResult, reportError,
      state, toast });
    if (author && state.settings.serverOptIn) return author[action](options);
    return null;
  }

  function checkHubUpdate(options) { return useAuthor('checkHubUpdate', options); }
  function loadMyFeedback(options) { return useAuthor('loadMyFeedback', options); }
  function downloadHubUpdate(install) { return useAuthor('downloadHubUpdate', install); }
  function installHubUpdate(silent) { return useAuthor('installHubUpdate', silent); }
  function sendHubTelemetry(kind) { return useAuthor('sendHubTelemetry', kind); }
  function flushPendingTelemetry(minIntervalMs) {
    var author = authorView();
    if (author && typeof author.flushPendingTelemetry === 'function') {
      return author.flushPendingTelemetry(minIntervalMs);
    }
    return null;
  }
  function submitFeedbackForm() { return useAuthor('submitFeedbackForm'); }

  function currentHubCheck() {
    var author = authorView();
    return author && author.pendingCheck();
  }

  function resetAuthorUi() {
    stopHubPollLoop();
    disposeOptional('author');
    Object.assign(state.hub, {
      latest: null, checking: false, applyingHotfix: false, downloading: false, installing: false,
      downloadedPath: '', downloadedVersion: '', submittingFeedback: false, feedbackLoading: false,
      feedbackLoaded: false, feedbackItems: [], feedbackError: '', replyingId: null, unreadReplies: 0
    });
    ['hub-update', 'hub-live-banner', 'hub-hot-ui'].forEach(clearBanner);
    if (el.feedbackBadge) el.feedbackBadge.hidden = true;
    if (el.hubDlProgress) el.hubDlProgress.hidden = true;
    if (el.fbHistoryList) el.fbHistoryList.textContent = '';
    if (el.fbHistorySummary) el.fbHistorySummary.textContent = '';
    if (el.fbMessage) el.fbMessage.value = '';
    if (el.fbContact) el.fbContact.value = '';
    if (el.fbStatus) el.fbStatus.textContent = '';
    if (el.hubUpdateSummary) el.hubUpdateSummary.textContent = '开启连接后可检查更新和公告。';
    renderHubUpdateResult(null);
  }

  async function setHubOptIn(wantOn, opts) {
    var o = opts || {};
    var on = !!wantOn;
    if (!hubBridgeReady()) {
      toast('warn', '当前环境未接入服务器模块');
      return false;
    }
    if (state.hub.connectionChanging) return false;
    if (state.hub.config && state.hub.config.telemetryRequired) return on;
    var wasReporting = state.settings.telemetryOptIn;
    if (on && state.settings.serverOptIn && wasReporting) return true;
    state.hub.connectionChanging = true;
    renderHubSettings();
    try {
      var cfg = await API.hub.setOptIn({ optIn: on, includeTelemetry: on });
      state.settings.serverOptIn = cfg && typeof cfg.optIn === 'boolean' ? cfg.optIn : on;
      on = state.settings.serverOptIn;
      state.settings.telemetryOptIn = !!(cfg && cfg.telemetryOptIn);
      if (wasReporting !== state.settings.telemetryOptIn) state.hub.telemetrySent = false;
      if (on && !wasReporting && state.settings.telemetryOptIn) sendHubTelemetry('opt_in');
      state.settings.serverPrompted = true;
      if (cfg && typeof cfg === 'object') state.hub.config = cfg;
      renderHubSettings();
      renderFeedbackView();
      if (!o.silent) {
        toast(on ? 'ok' : 'info', on
          ? '已开启作者服务器连接，运行与传输统计将自动脱敏上报'
          : '已关闭作者服务器连接并停止自动上报');
      }
      if (on && !o.skipProbe) {
        startHubPollLoop();
        checkHubUpdate({ silent: true });
        loadMyFeedback({ silent: true, background: state.view !== 'feedback' });
      } else if (!on) {
        resetAuthorUi();
      }
      return true;
    } catch (err) {
      reportError(err, '更新连接设置失败');
      renderFeedbackView();
      return false;
    } finally {
      state.hub.connectionChanging = false;
      renderHubSettings();
    }
  }

  function isHubRollback(info) {
    if (!info || info.hasUpdate) return false;
    return !!(
      info.rollbackRecommended ||
      info.recommendedRollback ||
      info.recalled ||
      info.action === 'downgrade' ||
      info.updateState === 'rollback_recommended' ||
      (info.versionAheadOfLatest && info.forceUpgrade) ||
      (!info.hasUpdate && info.forceUpgrade && info.latestVersion && info.latestVersion !== info.currentVersion)
    );
  }

  function renderHubUpdateResult(info) {
    if (!el.hubUpdatePanel) return;
    if (!info) { el.hubUpdatePanel.hidden = true; return; }
    el.hubUpdatePanel.hidden = false;
    var rollback = isHubRollback(info);
    var actionable = !!(info.hasUpdate || rollback);
    if (el.hubUpdateTitle) {
      if (info.hasUpdate) {
        el.hubUpdateTitle.textContent = '发现新版本 v' + info.latestVersion + '（当前 v' + info.currentVersion + '）';
      } else if (rollback) {
        el.hubUpdateTitle.textContent = '当前版本 v' + info.currentVersion + ' 已撤回，请回退至稳定版 v' + info.latestVersion;
      } else {
        el.hubUpdateTitle.textContent = '已是最新版本 v' + info.currentVersion;
      }
    }
    if (el.hubUpdateMeta) {
      var metaParts = [];
      if (info.releaseDate) metaParts.push(info.releaseDate);
      if (info.signatureVerified) metaParts.push('Ed25519 验签通过');
      if (info.serverRegion) metaParts.push(info.serverRegion);
      if (info.tuning && info.tuning.version > 0) metaParts.push('热配置 v' + info.tuning.version);
      if (info.hotUi && info.hotUi.activeVersion) metaParts.push('热更 UI ' + info.hotUi.activeVersion);
      el.hubUpdateMeta.textContent = metaParts.join(' · ');
    }
    if (el.hubUpdateNotice) {
      if (info.notice) {
        el.hubUpdateNotice.hidden = false;
        el.hubUpdateNotice.textContent = '作者公告：' + info.notice;
      } else {
        el.hubUpdateNotice.hidden = true;
        el.hubUpdateNotice.textContent = '';
      }
    }
    if (el.hubUpdateChangelog) {
      el.hubUpdateChangelog.textContent = info.changelog || '（暂无更新说明）';
    }
    var rec = actionable && info.recommendedAsset && info.recommendedAsset.filename ? info.recommendedAsset : null;
    var isAppImage = info.installType === 'appimage' || info.recommendedAssetKey === 'linux-x64-appimage';
    if (el.btnHubUpdateAll) {
      el.btnHubUpdateAll.hidden = !canInstallHubUpdate(info);
      el.btnHubUpdateAll.disabled = state.hub.downloading || !!state.hub.installing;
      el.btnHubUpdateAll.textContent = rollback ? '下载并回退版本' : '下载并安装更新';
    }
    if (el.btnHubDownload) {
      el.btnHubDownload.hidden = !rec;
      el.btnHubDownload.disabled = state.hub.downloading || !!state.hub.installing;
      if (rec) {
        el.btnHubDownload.textContent = '直链下载 ' + rec.filename + (rec.size ? '（' + fmtBytes(rec.size) + '）' : '');
      }
    }
    if (el.hubUpdateFallbackHint) {
      if (!rec && actionable) {
        el.hubUpdateFallbackHint.hidden = false;
        el.hubUpdateFallbackHint.textContent = isAppImage
          ? '当前运行的是 Linux AppImage 便携版（因打包了完整 WebKitGTK/GTK3 运行库约 80 MB，不走海外中转直链）。请点击下方按钮前往 GitHub Releases 下载对应 .AppImage 覆盖即可；如使用 Ubuntu/Debian 或 Fedora/RHEL，也可改用约 5 MB 的 .deb / .rpm 安装包以获得应用内更新。'
          : '当前系统架构对应的安装包未托管在海外中转服务器，请点击下方按钮前往 GitHub Releases 页面下载完整安装包。';
      } else {
        el.hubUpdateFallbackHint.hidden = true;
        el.hubUpdateFallbackHint.textContent = '';
      }
    }
    if (el.btnHubGithub) {
      var showGithub = actionable || (!rec && isAppImage);
      el.btnHubGithub.hidden = !showGithub;
      if (showGithub) {
        var primaryGithub = !rec;
        el.btnHubGithub.classList.toggle('btn-primary', primaryGithub);
        el.btnHubGithub.classList.toggle('btn-ghost', !primaryGithub);
        if (primaryGithub) {
          el.btnHubGithub.textContent = isAppImage
            ? '前往 GitHub Releases 下载 AppImage'
            : '前往 GitHub Releases 下载';
        } else {
          el.btnHubGithub.textContent = 'GitHub Releases 备用下载';
        }
      }
    }
    if (el.btnHubOpenPkg) {
      el.btnHubOpenPkg.hidden = !state.hub.downloadedPath;
      if (state.hub.downloadedPath) {
        el.btnHubOpenPkg.textContent = canInstallHubUpdate(info) ? '一键安装并升级' : '打开安装包';
      }
    }
    if (el.btnHubReveal) {
      el.btnHubReveal.hidden = !state.hub.downloadedPath;
    }
  }

  function canInstallHubUpdate(info) {
    if (!info || (!info.hasUpdate && !isHubRollback(info)) || !info.recommendedAsset || !API.has('hub', 'installUpdate')) return false;
    var key = info.recommendedAssetKey;
    var filename = info.recommendedAsset.filename || '';
    return /^macos-/.test(key) && /[.]zip$/i.test(filename) ||
      key === 'windows-x64-setup' && /[.]exe$/i.test(filename) ||
      key === 'windows-x64-portable' && /[.]zip$/i.test(filename) ||
      key === 'linux-x64-appimage' && /[.]appimage$/i.test(filename) ||
      /^linux-.*-deb$/.test(key) && /[.]deb$/i.test(filename) ||
      /^linux-.*-rpm(?:-github)?$/.test(key) && /[.]rpm$/i.test(filename);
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

  async function openHubLogPreviewModal() {
    if (!API.has('hub', 'logPreview')) return toast('info', '此环境暂不支持运行诊断');
    var res;
    try {
      res = await API.hub.logPreview({
        includeFeedbackContext: true,
        activeTransfers: collectActiveTransfersForFeedback()
      });
    } catch (err) { return reportError(err, '读取本机诊断失败'); }
    var logs = res && Array.isArray(res.logs) ? res.logs : [];
    var calls = res && Array.isArray(res.calls) ? res.calls : [];
    var labels = {
      'fs.list': '浏览文件', 'fs.info': '文件详情', 'fs.search': '搜索文件', 'fs.category': '分类浏览',
      'fs.library': '文件工具', 'fs.dirDetail': '目录统计', 'fs.storageDetail': '空间用量',
      'preview.open': '打开预览', 'preview.close': '关闭预览', 'preview.read': '读取预览',
      'transfer.download': '新建下载', 'transfer.upload': '新建上传', 'transfer.sync': '同步进度',
      'auth.verify': '验证登录', 'auth.status': '登录状态', 'auth.quota': '剩余空间',
      'auth.qrStart': '生成二维码', 'auth.qrPoll': '等待扫码', 'auth.getUserInfo': '账号信息',
      'settings.get': '读取设置', 'settings.set': '保存设置', 'recycle.list': '浏览回收站'
    };
    calls.sort(function (a, b) { return b.errorCount - a.errorCount || b.slowCount - a.slowCount || b.count - a.count; });
    await new Promise(function (resolve) {
      openOverlay(function (ui) {
        ui.setResolve(resolve);
        ui.panel.classList.add('diagnostic-panel');
        var head = h('div', 'dlg-head');
        head.append(icon('shield', 'dlg-ic'), h('h3', 'dlg-title', '运行诊断'));
        var body = h('div', 'dlg-body');
        body.appendChild(h('p', 'dlg-msg', '本次启动以来的操作统计。耗时包括等待网络的时间，取消单独统计。'));
        var metrics = h('div', 'diag-metrics');
        [['count','调用'],['successCount','成功'],['errorCount','失败'],['cancelCount','取消'],['slowCount','慢调用']].forEach(function (pair) {
          var cell = h('div', null, pair[1]);
          cell.appendChild(h('strong', null, String(calls.reduce(function (sum, row) { return sum + (Number(row[pair[0]]) || 0); }, 0))));
          metrics.appendChild(cell);
        });
        var filter = h('label', 'diag-filter');
        var failures = h('input');
        failures.type = 'checkbox';
        filter.append(failures, h('span', null, '只看失败或慢调用'));
        var wrap = h('div', 'diag-wrap');
        var table = h('table');
        var header = h('tr');
        ['操作','调用','失败','慢调用','平均','最长'].forEach(function (txt) { header.appendChild(h('th', null, txt)); });
        var thead = h('thead');
        thead.appendChild(header);
        var rows = h('tbody');
        table.append(thead, rows);
        var empty = h('p', 'muted');
        function draw() {
          rows.replaceChildren();
          var selected = calls.filter(function (r) { return !failures.checked || r.errorCount || r.slowCount; });
          selected.forEach(function (r) {
            var tr = h('tr');
            tr.title = r.method;
            [(labels[r.method] || r.method) + (r.background ? ' · 后台' : ''), r.count, r.errorCount, r.slowCount, r.meanMs + ' ms', r.maxMs + ' ms'].forEach(function (v) {
              tr.appendChild(h('td', null, String(v)));
            });
            rows.appendChild(tr);
          });
          empty.hidden = !!selected.length;
          table.hidden = !selected.length;
          empty.textContent = failures.checked ? '暂无失败或慢调用' : '尚无操作统计';
        }
        failures.addEventListener('change', draw);
        draw();
        wrap.append(table, empty);
        var detail = h('details', 'diag-events');
        detail.append(h('summary', null, '脱敏日志与反馈上下文（' + logs.length + ' 条）'),
          h('pre', 'log-preview-pre', logs.length ? JSON.stringify(logs, null, 2) : '暂无运行日志记录'));
        body.append(metrics, filter, wrap, detail);
        var foot = h('div', 'dlg-foot');
        var ok = h('button', 'btn btn-primary', '关闭');
        ok.type = 'button';
        ok.addEventListener('click', function () { ui.close(); });
        foot.appendChild(ok);
        ui.panel.append(head, body, foot);
      });
    });
  }

  var TUTORIAL_STEPS = [
    {
      icon: 'folder',
      title: '欢迎使用夸克网盘极简版',
      showVersion: true,
      sub: '基于 Tauri 2 + Rust 原生打造，轻巧流畅、零广告干扰，30 秒即可轻松上手。',
      points: [
        { icon: 'arrow-up', title: '深层目录高效导航', desc: '支持后退 / 前进 / 上一级按钮、深层面包屑「···」下拉一键跳级，以及鼠标滚轮与 Alt+↑ / Backspace 快捷键。' },
        { icon: 'info', title: '文件夹真实大小自动统计', desc: '进入任意目录即自动在主列表回填文件夹真实大小，无需逐个点开；支持多选合计与列表 / 网格双视图切换。' },
        { icon: 'search', title: '快筛、搜索与键盘流', desc: '按文件夹 / 图片 / 视频 / 文档 / 音频 / 压缩包一键筛选；Ctrl/⌘+F 快速搜索，F2 重命名，支持拖拽直接上传。' }
      ]
    },
    {
      icon: 'transfer',
      title: '自研高速并发传输与整目录下载',
      sub: 'Rust 事件驱动并发引擎，空闲零轮询，大文件断点续传与校验一步到位。',
      points: [
        { icon: 'download', title: '支持整个文件夹递归批量下载', desc: '可直接下载单个或多个文件夹（及混合选中），自动保留嵌套子目录结构；也支持每次询问或按项指定下载位置。' },
        { icon: 'upload', title: '不设死的并发调节', desc: '可在设置中自由调整上传/下载并发数与分片连接数，超出推荐阈值时自动提醒，兼顾极速与稳定。' },
        { icon: 'refresh', title: '实时传输胶囊与自动刷新', desc: '活跃传输时子工具栏常驻速度与进度胶囊；上传/删除文件夹后即时响应并自动同步目录与剩余空间。' }
      ]
    },
    {
      icon: 'file-archive',
      title: '五大极简实用云工具',
      sub: '把高频刚需云工具收纳得恰到好处，保持极简清爽不臃肿。',
      points: [
        { icon: 'file-archive', title: '压缩包云解压与在线浏览', desc: '在 zip / rar / 7z 等压缩包上点击云解压，支持包内目录钻取、密码解锁、勾选部分解压、同名覆盖与实时进度。' },
        { icon: 'history', title: '增强文件详情与历史版本', desc: '打开右侧详情抽屉查看云端路径、媒体时长/帧率、来源与一键复制 MD5/SHA-1，并支持展开恢复历史版本。' },
        { icon: 'trash', title: '空间占用明细与轻量回收站', desc: '点击左下角「剩余可用空间」卡片查看分类占用占比；左侧「回收站」支持还原、彻底删除或一键清空释放空间。' }
      ]
    },
    {
      icon: 'shield',
      title: '隐私安全承诺与可选在线更新',
      sub: '你的网盘数据与登录凭据始终由你自己掌控。',
      points: [
        { icon: 'lock', title: '凭据本地加密 · 零外泄', desc: '扫码登录在独立原生窗口完成，Cookie 经 AES-256-GCM 加密存放在本机资料目录，所有网盘请求直连夸克官方接口。' },
        { icon: 'cloud', title: '自动更新检测与双向意见反馈', desc: '可选开启作者服务器连接：启动及运行期间自动静默检测新版本与作者回复提醒，支持直链验签下载和反馈历史追问；关闭则严格零外传。' },
        { icon: 'settings', title: '随时可重看本教程', desc: '之后可随时前往「设置 → 版本与运行环境 → 查看使用教程」再次打开，祝你使用愉快！' }
      ]
    }
  ];

  function showOnboardingTutorial(opts) {
    var o = opts || {};
    return new Promise(function (resolve) {
      var settled = false;
      var step = 0;
      var markDone = function (result) {
        if (settled) return;
        settled = true;
        if (!state.settings.tutorialSeen && API.injected && API.has('settings', 'set')) {
          state.settings.tutorialSeen = true;
          API.settings.set({ tutorialSeen: true }).catch(function () { /* 静默 */ });
        } else {
          state.settings.tutorialSeen = true;
        }
        resolve(result);
      };
      openOverlay(function (ui) {
        ui.setResolve(function (val) { markDone(val || 'skipped'); });
        ui.panel.classList.add('dlg-tutorial');

        var head = h('div', 'tut-head');
        var badge = h('span', 'tut-badge');
        badge.appendChild(icon('cloud'));
        badge.appendChild(h('span', null, '新手使用教程'));
        var counter = h('span', 'tut-step-counter', '1 / ' + TUTORIAL_STEPS.length);
        head.appendChild(badge);
        head.appendChild(counter);
        ui.panel.appendChild(head);

        var body = h('div', 'tut-body');
        var hero = h('div', 'tut-hero');
        var heroIc = h('div', 'tut-hero-ic');
        var heroText = h('div', 'tut-hero-text');
        var titleEl = h('h3', 'tut-title', '');
        var subEl = h('p', 'tut-sub', '');
        heroText.appendChild(titleEl);
        heroText.appendChild(subEl);
        hero.appendChild(heroIc);
        hero.appendChild(heroText);
        body.appendChild(hero);

        var pointsBox = h('div', 'tut-points');
        body.appendChild(pointsBox);

        var dotsBox = h('div', 'tut-dots');
        TUTORIAL_STEPS.forEach(function (_, idx) {
          var dot = h('button', 'tut-dot');
          dot.type = 'button';
          dot.setAttribute('aria-label', '第 ' + (idx + 1) + ' 步');
          dot.addEventListener('click', function () {
            step = idx;
            paint();
          });
          dotsBox.appendChild(dot);
        });
        body.appendChild(dotsBox);
        ui.panel.appendChild(body);

        var foot = h('div', 'tut-foot');
        var skipBtn = h('button', 'btn btn-ghost', '全部跳过');
        skipBtn.type = 'button';
        skipBtn.id = 'tut-btn-skip';
        skipBtn.addEventListener('click', function () { ui.close('skipped'); });
        foot.appendChild(skipBtn);

        var right = h('div', 'tut-foot-right');
        var prevBtn = h('button', 'btn', '上一步');
        prevBtn.type = 'button';
        prevBtn.id = 'tut-btn-prev';
        prevBtn.addEventListener('click', function () {
          if (step > 0) { step -= 1; paint(); }
        });
        var nextBtn = h('button', 'btn btn-primary', '下一步');
        nextBtn.type = 'button';
        nextBtn.id = 'tut-btn-next';
        nextBtn.dataset.autofocus = '1';
        nextBtn.addEventListener('click', function () {
          if (step < TUTORIAL_STEPS.length - 1) {
            step += 1;
            paint();
          } else {
            ui.close('completed');
          }
        });
        var folderBtn = h('button', 'btn', '选择下载目录');
        folderBtn.type = 'button';
        folderBtn.hidden = true;
        folderBtn.addEventListener('click', pickDownloadDir);
        right.appendChild(prevBtn);
        right.appendChild(folderBtn);
        right.appendChild(nextBtn);
        foot.appendChild(right);
        ui.panel.appendChild(foot);

        function paint() {
          var s = TUTORIAL_STEPS[step];
          counter.textContent = (step + 1) + ' / ' + TUTORIAL_STEPS.length;
          heroIc.textContent = '';
          heroIc.appendChild(icon(s.icon));
          var ver = (state.appInfo && state.appInfo.version) ? (' v' + state.appInfo.version) : '';
          titleEl.textContent = s.showVersion ? (s.title + ver) : s.title;
          subEl.textContent = s.sub;
          pointsBox.textContent = '';
          s.points.forEach(function (pt) {
            var card = h('div', 'tut-point');
            card.appendChild(icon(pt.icon));
            var t = h('div', 'tut-point-text');
            t.appendChild(h('div', 'tut-point-title', pt.title));
            t.appendChild(h('div', 'tut-point-desc', pt.desc));
            card.appendChild(t);
            pointsBox.appendChild(card);
          });
          Array.prototype.forEach.call(dotsBox.children, function (d, i) {
            d.classList.toggle('active', i === step);
          });
          prevBtn.hidden = step === 0;
          var isLast = step === TUTORIAL_STEPS.length - 1;
          folderBtn.hidden = !isLast || !state.appInfo || state.appInfo.platform !== 'macos';
          nextBtn.textContent = isLast ? (o.manual ? '知道了' : '开始使用') : '下一步';
          skipBtn.hidden = isLast;
        }
        paint();
      });
    });
  }

  var updateSettingsVisit = 0;
  async function openUpdateSettings() {
    var visit = ++updateSettingsVisit;
    setView('settings');
    var waitingForCheck = !!(currentHubCheck() || (!state.hub.latest && state.settings.serverOptIn));
    function reveal(useResult) {
      if (state.view !== 'settings' || visit !== updateSettingsVisit) return;
      var choices = useResult
        ? [el.btnHubDownload, el.btnHubGithub, el.hubUpdatePanel, el.hubUpdateSummary, el.btnHubCheck]
        : [el.hubUpdateSummary, el.btnHubCheck];
      var target = choices.find(function (element) {
          return element && !element.hidden && typeof element.scrollIntoView === 'function'
            && (!element.closest || !element.closest('[hidden]'));
        });
      if (!target) return;
      target.scrollIntoView({ block: 'center' });
      if (target.tagName === 'BUTTON' && !target.disabled) target.focus({ preventScroll: true });
    }
    requestAnimationFrame(function () { reveal(!waitingForCheck); });
    recordDiag('info', 'hub', 'UPDATE_FLOW', '', { meta: { phase: 'settings_open' } });
    if (waitingForCheck) {
      var result = await checkHubUpdate({ silent: true });
      requestAnimationFrame(function () { reveal(!!result); });
    }
  }

  async function openCurrentRelease() {
    var release = state.hub.latest;
    try {
      if (release && release.hasUpdate && release.channel === 'beta' && API.has('hub', 'openExternalUrl')
          && /^\d+\.\d+\.\d+-beta\.\d+$/.test(release.latestVersion)) {
        await API.hub.openExternalUrl({ url: 'https://github.com/xiaodianshiuwu/quark-drive-lite/releases/tag/v' + release.latestVersion });
      } else if (API.has('hub', 'openReleasePage')) {
        await API.hub.openReleasePage();
      } else {
        toast('info', '请访问 GitHub Releases 下载最新安装包');
      }
    } catch (err) {
      reportError(err, '打开 GitHub 发布页失败');
    }
  }

  function openAnnouncementLink(url, action) {
    var releases = /^https:\/\/github\.com\/xiaodianshiuwu\/quark-drive-lite\/releases(?:[/?#]|$)/i;
    if (action === 'update' || !url || releases.test(url) || !API.has('hub', 'openExternalUrl')) {
      recordDiag('info', 'hub', 'UPDATE_FLOW', '', { meta: { phase: 'notice_click' } });
      return openUpdateSettings();
    }
    return API.hub.openExternalUrl({ url: url }).catch(openUpdateSettings);
  }

  function showServerOptInModal() {
    return new Promise(function (resolve) {
      var settled = false;
      var commit = function (choice) {
        if (settled) return;
        settled = true;
        setHubOptIn(choice).then(function () { resolve(choice); });
      };
      openOverlay(function (ui) {
        ui.setResolve(function (val) {
          commit(val === true);
        });
        var head = h('div', 'dlg-head');
        head.appendChild(icon('shield', 'dlg-ic'));
        head.appendChild(h('h3', 'dlg-title', '连接作者服务器（可选）'));
        ui.panel.appendChild(head);

        var body = h('div', 'dlg-body');
        body.appendChild(h('p', 'dlg-msg', '是否开启可选的「连接作者服务器」功能？本功能完全自愿，可随时在设置中开启或关闭。'));

        var ul = h('ul', 'optin-list');
        ul.appendChild(h('li', null, '不开启承诺：选择「暂不开启」后，客户端底层严格拦截，绝对不会向作者服务器发送任何请求或数据。'));
        ul.appendChild(h('li', null, '开启后作用：① 接收作者最新更新日志、公告通知并直链下载经签名与 SHA-256 校验的安装包；② 在侧边栏「反馈」直接向作者反馈问题（可自选是否附带脱敏日志）。'));
        ul.appendChild(h('li', null, '连接还会自动上报脱敏的运行、错误和传输性能统计，用于定位问题。关闭连接可停止上报并丢弃待发送的样本。'));
        body.appendChild(ul);

        var note = h('div', 'optin-callout');
        note.appendChild(h('strong', null, '海外服务器提示：'));
        note.appendChild(document.createTextNode('该服务器位于海外节点（日本东京），国内直连可能出现连接失败或卡顿；如果您有梯子/代理开启后一般即可顺畅连接，没有也没关系，完全不影响网盘本地核心使用。'));
        body.appendChild(note);
        ui.panel.appendChild(body);

        var foot = h('div', 'dlg-foot');
        var declineBtn = h('button', 'btn', '暂不开启（零外传）');
        declineBtn.type = 'button';
        declineBtn.id = 'optin-btn-decline';
        declineBtn.addEventListener('click', function () { ui.close(false); });
        var acceptBtn = h('button', 'btn btn-primary', '开启连接并允许统计上报');
        acceptBtn.type = 'button';
        acceptBtn.id = 'optin-btn-accept';
        acceptBtn.addEventListener('click', function () { ui.close(true); });
        foot.appendChild(declineBtn);
        foot.appendChild(acceptBtn);
        ui.panel.appendChild(foot);
      });
    });
  }

  async function initHubOnBoot() {
    if (!hubBridgeReady()) {
      renderHubSettings();
      renderFeedbackView();
      return;
    }
    try {
      var cfg = await API.hub.config();
      if (cfg && typeof cfg === 'object') {
        state.hub.config = cfg;
        state.settings.serverOptIn = cfg.optIn === true;
        state.settings.telemetryOptIn = cfg.telemetryOptIn === true;
        state.settings.serverPrompted = cfg.prompted === true;
        if (cfg.telemetryRequired && !state.settings.updateChannel) state.settings.updateChannel = 'beta';
      }
    } catch (_) { /* 静默 */ }
    renderHubSettings();
    renderFeedbackView();

    if (!hubAvailable()) {
      renderHubSettings();
      renderFeedbackView();
      return;
    }
    if (!API.isMock && !state.settings.serverPrompted) {
      await showServerOptInModal();
      return;
    }
    if (state.hub.config && state.hub.config.telemetryRequired) {
      try {
        if (!localStorage.getItem('qk-beta-telemetry-notice')) {
          toast('info', '当前是官方 Beta，已启用必需的脱敏运行与传输统计。正式版可自行选择是否上报。', 11000);
          localStorage.setItem('qk-beta-telemetry-notice', 'shown');
        }
      } catch (_) { /* 设置页仍会显示说明 */ }
    }
    if (state.settings.serverOptIn) {
      startHubPollLoop();
      checkHubUpdate({ silent: true });
      loadMyFeedback({ silent: true, background: true });
      hubStartupTimer = setTimeout(function () {
        hubStartupTimer = null;
        if (state.settings.telemetryOptIn && !state.hub.telemetrySent) sendHubTelemetry('startup');
      }, 4500);
    }
  }

    function fmtInt(n) {
    var v = Number(n);
    if (!isFinite(v)) return '0';
    return v.toLocaleString('zh-CN');
  }

  function fmtBytes(n) {
    var v = Number(n);
    if (!isFinite(v) || v <= 0) return '0 B';
    var units = ['B', 'KB', 'MB', 'GB', 'TB'];
    var i = 0;
    while (v >= 1024 && i < units.length - 1) { v /= 1024; i += 1; }
    // 去掉无意义的 ".0"（2.0 KB → 2 KB），保留非整形的 1 位小数
    var s = i === 0 ? String(v) : (Number.isInteger(v) ? String(v) : v.toFixed(1));
    return s + ' ' + units[i];
  }

  function setView(view) {
    if (state.view === 'recycle' && view !== 'recycle') clearExpiry();
    if (state.view === 'files' && view !== 'files') dirPrefetchQueue.length = 0;
    if (view === 'feedback' && !state.settings.serverOptIn) view = 'files';
    if (view === 'chat' && !state.settings.aiBetaEnabled) {
      toast('info', '请先在「功能管理」开启 AI 实验室');
      view = 'features';
    }
    state.view = view;
    Array.prototype.forEach.call(el.nav.querySelectorAll('.nav-item'), function (b) {
      b.classList.toggle('active', b.dataset.view === view);
      if (b.dataset.view === view) b.setAttribute('aria-current', 'page');
      else b.removeAttribute('aria-current');
    });
    el.viewFiles.hidden = view !== 'files';
    if (el.viewRecycle) el.viewRecycle.hidden = view !== 'recycle';
    el.viewTransfers.hidden = view !== 'transfers';
    el.viewSettings.hidden = view !== 'settings';
    el.viewFeatures.hidden = view !== 'features';
    if (view === 'features') renderModulePanel();
    if (el.viewChat) el.viewChat.hidden = view !== 'chat';
    if (el.viewFeedback) el.viewFeedback.hidden = view !== 'feedback';
    closeCrumbMenu();
    setTopbarForView();
    if (view === 'files') {
      lastRenderKey = '';
      refreshCachedRowHeight();
      if (el.crumbs) {
        el.crumbs.scrollLeft = el.crumbs.scrollWidth;
        updateCrumbScrollBtns();
      }
      scheduleRows();
      if (pendingFilesRefresh) {
        if (!state.items.length && !needsLoginState() && !state.loading) {
          pendingFilesRefresh = false;
          reloadCurrent();
        } else {
          silentRefreshFiles();
        }
      } else if (!state.loadedOnce && !state.loading && !needsLoginState()) {
        reloadCurrent();
      }
    }
    if (view === 'recycle') {
      var hadPendingRecycle = pendingRecycleRefresh;
      pendingRecycleRefresh = false;
      loadRecycle({ reset: true });
      if (hadPendingRecycle) {
        scheduleRecycleFollowUp(1500, state.account);
      }
    }
    if (view === 'transfers') {
      renderTransfers(true);
      refreshTransfers();
    }
    if (view === 'chat') showAiSection('chat');
    if (view === 'feedback') {
      var author = authorView();
      if (author) author.updateFeedbackUnreadBadge(state.hub.feedbackItems, { markRead: true });
      renderFeedbackView();
      if (state.settings.serverOptIn) loadMyFeedback({ silent: true });
    }
    if (view === 'settings') {
      renderSettings();
      if (state.settings.aiBetaEnabled) showAiSection('settings');
    }
  }

  /* ================================================================== *
   * 拖拽上传（兼容 DOM 拖拽与 Tauri 2 原生拖放事件）
   * ================================================================== */

  function showDropMask() {
    if (!el.dropmask || !canAcceptFileDrop()) return;
    el.dropmask.hidden = false;
    el.dropSub.textContent = state.mode === 'search'
      ? '搜索模式下请先返回浏览目录再拖拽上传'
      : ('文件将上传到「' + currentDirName() + '」');
  }

  function setupDragDrop() {
    var depth = 0;

    function hasFiles(e) {
      var dt = e.dataTransfer;
      if (!dt) return false;
      if (dt.types && Array.prototype.indexOf.call(dt.types, 'Files') >= 0) return true;
      return !!(dt.files && dt.files.length);
    }

    window.addEventListener('dragenter', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth += 1;
      showDropMask();
    });

    window.addEventListener('dragover', function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
    });

    window.addEventListener('dragleave', function (e) {
      if (!hasFiles(e)) return;
      depth = Math.max(0, depth - 1);
      if (depth === 0) el.dropmask.hidden = true;
    });

    window.addEventListener('drop', async function (e) {
      if (!hasFiles(e)) return;
      e.preventDefault();
      depth = 0;
      el.dropmask.hidden = true;
      if (API.has('dialog', 'onFilesDropped')) return; // Tauri/Web bridges deliver paths separately.
      if (hasActiveOverlay()) {
        toast('info', '请先关闭当前弹窗再拖拽上传');
        return;
      }
      var files = Array.prototype.slice.call(e.dataTransfer.files || []);
      if (!files.length) return;
      if (state.view !== 'files') {
        toast('warn', '请先切换到「全部文件」再拖拽上传');
        setView('files');
        return;
      }
      await handleDroppedFiles(files);
    });
  }

  async function handleDroppedFiles(files) {
    if (!API.injected) { toast('warn', '未注入桥接层，无法上传文件'); return; }
    if (!API.has('dialog', 'getPathForFile')) {
      toast('warn', '当前桥接层未提供文件路径读取能力，拖拽上传不可用，请使用「上传」按钮选择文件。', 7000);
      return;
    }
    var paths = [];
    var failed = [];
    files.forEach(function (f) {
      var p = API.dialog.getPathForFile(f);
      if (p) paths.push(p); else failed.push(f.name);
    });
    if (!paths.length) {
      toast('warn', '无法获取拖入文件的真实路径，拖拽上传不可用，请使用「上传」按钮选择文件。', 7000);
      return;
    }
    if (failed.length) {
      toast('warn', failed.length + ' 个文件无法获取真实路径，已跳过；请使用「上传」按钮补充上传。', 6000);
    }
    await doUploadPaths(paths);
  }

  /* ================================================================== *
   * 事件绑定
   * ================================================================== */

  function moveKeyboardFocus(nextIndex, extend) {
    var items = displayItems();
    if (!items.length) return;
    var idx = Math.max(0, Math.min(items.length - 1, nextIndex));
    var item = items[idx];
    state.focusIndex = idx;
    var activeEl = document.activeElement;
    if (activeEl && activeEl !== document.body && typeof activeEl.blur === 'function' && (
      activeEl.tagName === 'BUTTON' || (activeEl.tagName === 'INPUT' && activeEl.type === 'checkbox')
    )) {
      activeEl.blur();
    }
    if (extend && state.lastIndex >= 0) {
      var clampedAnchor = Math.max(0, Math.min(items.length - 1, state.lastIndex));
      var a = Math.min(clampedAnchor, idx);
      var b = Math.max(clampedAnchor, idx);
      state.selected.clear();
      for (var i = a; i <= b; i++) {
        if (items[i]) state.selected.add(String(items[i].fid));
      }
    } else {
      state.selected.clear();
      state.selected.add(String(item.fid));
      state.lastIndex = idx;
    }
    if (el.listwrap) {
      var viewTop = el.listwrap.scrollTop;
      var viewH = el.listwrap.clientHeight || 600;
      if (state.viewMode === 'grid') {
        var gm = gridMetrics();
        var rowIdx = Math.floor(idx / gm.cols);
        var gridTop = gm.pad + rowIdx * gm.rowStride;
        var gridBottom = gridTop + gm.cardH;
        if (gridTop < viewTop) el.listwrap.scrollTop = Math.max(0, gridTop - gm.pad);
        else if (gridBottom > viewTop + viewH) el.listwrap.scrollTop = Math.max(0, gridBottom + gm.pad - viewH);
      } else {
        var rowTop = idx * cachedRowHeight;
        var rowBottom = rowTop + cachedRowHeight;
        if (rowTop < viewTop) el.listwrap.scrollTop = rowTop;
        else if (rowBottom > viewTop + viewH) el.listwrap.scrollTop = Math.max(0, rowBottom - viewH);
      }
    }
    listVersion += 1;
    renderRows(listSeq, true);
    updateSelectAll();
  }

  function bindEvents() {
    // 导航
    el.nav.addEventListener('click', function (e) {
      var btn = e.target.closest ? e.target.closest('.nav-item') : null;
      if (btn) setView(btn.dataset.view);
    });
    if (el.viewSettings) {
      el.viewSettings.querySelectorAll('[data-jump]').forEach(function (btn) {
        btn.addEventListener('click', function () {
          var section = $(btn.dataset.jump);
          if (!section) return;
          section.scrollIntoView({ block: 'start' });
          var heading = section.querySelector('h3');
          if (heading && typeof heading.focus === 'function') heading.focus({ preventScroll: true });
        });
      });
    }
    if ($('btn-diagnostics')) $('btn-diagnostics').addEventListener('click', openHubLogPreviewModal);
    if (el.sidebarTransferMini) {
      el.sidebarTransferMini.addEventListener('click', function () { setView('transfers'); });
    }
    if (el.subbarTransferLive) {
      el.subbarTransferLive.addEventListener('click', function () { setView('transfers'); });
    }
    if (el.sidebarQuota) {
      var openQuotaBreakdown = function () {
        if (!API.injected || needsLoginState()) return;
        openStorageDetailModal();
      };
      el.sidebarQuota.addEventListener('click', openQuotaBreakdown);
      el.sidebarQuota.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openQuotaBreakdown(); }
      });
    }

    // 回收站工具栏与全选
    if (el.btnRecycleRefresh) {
      el.btnRecycleRefresh.addEventListener('click', function () { loadRecycle({ reset: true }); });
    }
    if (el.btnRecycleRecover) {
      el.btnRecycleRecover.addEventListener('click', function () {
        var picked = (state.recycle.items || []).filter(function (x) {
          return state.recycle.selected.has(String(x.recordId || x.fid));
        });
        if (picked.length) doRecycleRecover(picked);
      });
    }
    if (el.btnRecycleRemove) {
      el.btnRecycleRemove.addEventListener('click', function () {
        var picked = (state.recycle.items || []).filter(function (x) {
          return state.recycle.selected.has(String(x.recordId || x.fid));
        });
        if (picked.length) doRecycleRemove(picked);
      });
    }
    if (el.btnRecycleClear) {
      el.btnRecycleClear.addEventListener('click', doRecycleClearAll);
    }
    if (el.recycleCheckAll) {
      el.recycleCheckAll.addEventListener('change', function () {
        state.recycle.selected.clear();
        if (el.recycleCheckAll.checked) {
          (state.recycle.items || []).forEach(function (x) {
            state.recycle.selected.add(String(x.recordId || x.fid));
          });
        }
        renderRecycle();
      });
    }

    // 面包屑鼠标滚轮横向滚动 + 左右滚动按钮（兼顾 Windows 鼠标与 Mac 触控板）
    if (el.crumbs) {
      el.crumbs.addEventListener('wheel', function (e) {
        if (el.crumbs.scrollWidth <= el.crumbs.clientWidth + 2) return;
        if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
          e.preventDefault();
          el.crumbs.scrollLeft += e.deltaY;
          updateCrumbScrollBtns();
        }
      }, { passive: false });
      el.crumbs.addEventListener('scroll', updateCrumbScrollBtns, { passive: true });
      if (typeof ResizeObserver === 'function') {
        var crumbRaf = 0;
        var crumbResizeObserver = new ResizeObserver(function () {
          if (crumbRaf) return;
          crumbRaf = requestAnimationFrame(function () {
            crumbRaf = 0;
            updateCrumbScrollBtns();
          });
        });
        crumbResizeObserver.observe(el.crumbs);
        unsubs.push(function () {
          if (crumbRaf) cancelAnimationFrame(crumbRaf);
          crumbResizeObserver.disconnect();
        });
      }
    }
    if (el.btnCrumbsPrev) {
      el.btnCrumbsPrev.addEventListener('click', function () {
        if (!el.crumbs) return;
        el.crumbs.scrollLeft = Math.max(0, el.crumbs.scrollLeft - 160);
        updateCrumbScrollBtns();
      });
    }
    if (el.btnCrumbsNext) {
      el.btnCrumbsNext.addEventListener('click', function () {
        if (!el.crumbs) return;
        el.crumbs.scrollLeft = Math.min(el.crumbs.scrollWidth, el.crumbs.scrollLeft + 160);
        updateCrumbScrollBtns();
      });
    }

    // 顶栏导航与搜索
    if (el.btnBack) el.btnBack.addEventListener('click', goBack);
    if (el.btnForward) el.btnForward.addEventListener('click', goForward);
    el.btnUp.addEventListener('click', goUp);
    el.searchInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        runSearch(el.searchInput.value.trim());
      } else if (e.key === 'Escape') {
        if (e.isComposing || e.keyCode === 229) return;
        el.searchInput.value = '';
        el.searchClear.hidden = true;
        if (el.searchKbd) el.searchKbd.hidden = false;
        leaveSearch();
      }
    });
    el.searchInput.addEventListener('input', function () {
      var hasVal = !!el.searchInput.value;
      el.searchClear.hidden = !hasVal;
      if (el.searchKbd) el.searchKbd.hidden = hasVal;
    });
    el.searchClear.addEventListener('click', function () {
      el.searchInput.value = '';
      el.searchClear.hidden = true;
      if (el.searchKbd) el.searchKbd.hidden = false;
      leaveSearch();
      el.searchInput.focus();
    });

    // 顶部按钮
    if (el.btnShareImport) el.btnShareImport.addEventListener('click', function () { openShareImportModal(); });
    el.btnUpload.addEventListener('click', onUploadClick);
    if (el.btnUploadDir) el.btnUploadDir.addEventListener('click', onUploadDirClick);
    el.btnMkdir.addEventListener('click', onMkdirClick);
    el.btnRefresh.addEventListener('click', function () {
      if (state.mode === 'search') runSearch(state.keyword, { fromHistory: true, category: state.category }); else reloadCurrent();
      silentRefreshAccountAndQuota({ force: true, withAccount: true });
    });

    // 文件管理增强栏（分类筛选 / 排序 / 列表网格切换 / 详情侧栏）
    var scopeSwitcher = $('category-scope');
    if (scopeSwitcher) scopeSwitcher.addEventListener('click', function () {
      globalScope = !globalScope;
      if (!globalScope && state.category) {
        var selectedType = Object.keys(categoryNames).find(function (key) { return categoryNames[key] === state.category; });
        leaveSearch();
        setFilter(selectedType);
      } else if (globalScope && categoryNames[state.filter]) {
        var activeType = el.filterPills.querySelector('.pill.active');
        if (activeType) activeType.click();
      }
      syncScope();
    });
    if (el.filterPills) {
      el.filterPills.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('.pill') : null;
        if (!b || !b.dataset.filter) return;
        var kind = categoryNames[b.dataset.filter];
        if (globalScope && state.settings.globalCategories && kind) {
          el.searchInput.value = '';
          runSearch(b.textContent.trim(), { category: kind });
          return;
        }
        if (state.category) leaveSearch();
        if (globalScope && !kind) { globalScope = false; syncScope(); }
        setFilter(b.dataset.filter);
      });
    }
    if (el.sortSelect) {
      el.sortSelect.addEventListener('change', function () { setSortBy(el.sortSelect.value, true); });
    }
    if (el.listhead) {
      el.listhead.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('.sort-btn') : null;
        if (b && b.dataset.sortCol) toggleSortColumn(b.dataset.sortCol);
      });
    }
    if (el.viewModeSeg) {
      el.viewModeSeg.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('.seg') : null;
        if (b && b.dataset.mode) applyViewMode(b.dataset.mode, true);
      });
    }
    if (el.btnInspector) {
      el.btnInspector.addEventListener('click', function () { setInspectorOpen(!state.inspectorOpen); });
    }
    if (el.btnInspectorClose) {
      el.btnInspectorClose.addEventListener('click', function () { setInspectorOpen(false); });
    }

    // 列表滚动：虚拟化 + 无限加载
    el.listwrap.addEventListener('scroll', function () {
      if (state.view !== 'files') return;
      scheduleRows();
      if (state.loading || !state.hasMore) return;
      if (el.listwrap.scrollTop + el.listwrap.clientHeight >= el.listwrap.scrollHeight - 240) {
        loadPage({});
      }
    }, { passive: true });
    window.addEventListener('resize', function () {
      refreshCachedRowHeight();
      scheduleRows();
    });
    if (typeof ResizeObserver === 'function') {
      var listResizeRaf = 0;
      var listResizeObserver = new ResizeObserver(function () {
        if (listResizeRaf) return;
        listResizeRaf = requestAnimationFrame(function () {
          listResizeRaf = 0;
          refreshCachedRowHeight();
          scheduleRows();
        });
      });
      listResizeObserver.observe(el.listwrap);
      unsubs.push(function () {
        if (listResizeRaf) cancelAnimationFrame(listResizeRaf);
        listResizeObserver.disconnect();
      });
    }

    // 列表交互（O(1) 索引查找 + 整行单击选中 + 复选框增量多选）
    el.list.addEventListener('click', function (e) {
      var t = e.target;
      var row = t.closest ? t.closest('.row') : null;
      if (!row) return;
      var fid = row.dataset.fid;
      var items = displayItems();
      var idx = Number(row.dataset.index);
      if (!isFinite(idx) || !items[idx] || String(items[idx].fid) !== String(fid)) {
        idx = items.findIndex(function (i) { return String(i.fid) === String(fid); });
      }
      if (idx < 0) return;
      state.focusIndex = idx;

      if (t.closest('.cb')) {
        if (t.type !== 'checkbox') return;
        toggleSelect(fid, idx, e);
        return;
      }
      var opBtn = t.closest('.op');
      if (opBtn) {
        e.stopPropagation();
        runRowOp(opBtn.dataset.op, items[idx]);
        return;
      }
      // 单击行任意位置选中（保留 Ctrl/Cmd/Shift 多选）；双击由 dblclick 处理进入/下载
      if (e.detail <= 1) {
        if (e.ctrlKey || e.metaKey || e.shiftKey) {
          toggleSelect(fid, idx, e);
        } else {
          var alreadySole = state.selected.size === 1 && state.selected.has(String(fid));
          state.inspectorFid = String(fid);
          if (!alreadySole) {
            var wasEmpty = state.selected.size === 0;
            clearSelection();
            if (wasEmpty) deferBulkDockOnce = true;
            setSelected(fid, true);
          } else if (state.inspectorOpen) {
            renderInspector();
          }
          state.lastIndex = idx;
        }
      }
    });

    // 点击文件列表空白区域取消选中（与 Finder / 资源管理器一致）
    el.listwrap.addEventListener('click', function (e) {
      if (!state.selected.size) return;
      var t = e.target;
      if (t.closest && (t.closest('.row') || t.closest('button') || t.closest('.listfoot') || t.closest('.empty'))) return;
      clearSelection();
    });

    el.list.addEventListener('dblclick', function (e) {
      var row = e.target.closest ? e.target.closest('.row') : null;
      if (!row) return;
      if (e.target.closest('.op') || e.target.closest('.cb')) return;
      var item = findItem(row.dataset.fid);
      if (item) openItem(item, true);
    });

    // 右键菜单（支持文件行多选上下文 + 列表空白区域上下文）
    el.listwrap.addEventListener('contextmenu', function (e) {
      var row = e.target.closest ? e.target.closest('.row') : null;
      e.preventDefault();
      if (!row) {
        var bgEntries = [];
        if (state.mode === 'search') {
          bgEntries.push({ label: '返回目录', icon: 'arrow-up', run: leaveSearch });
        } else if (state.fid !== ROOT_FID) {
          bgEntries.push({ label: '返回上一级', icon: 'arrow-up', run: goUp });
        }
        bgEntries.push({ label: '刷新当前目录', icon: 'refresh', run: reloadCurrent });
        if (state.mode === 'browse') {
          bgEntries.push({ sep: true });
          bgEntries.push({ label: '新建文件夹', icon: 'folder-plus', run: onMkdirClick });
          bgEntries.push({ label: '上传文件…', icon: 'upload', run: onUploadClick });
          bgEntries.push({ label: '上传文件夹…', icon: 'folder-plus', run: onUploadDirClick });
        }
        if (displayItems().length) {
          bgEntries.push({ sep: true });
          bgEntries.push({ label: '全选', icon: 'check', run: function () {
            el.checkAll.checked = true;
            el.checkAll.dispatchEvent(new Event('change'));
          } });
        }
        openCtx(e.clientX, e.clientY, bgEntries);
        return;
      }
      var item = findItem(row.dataset.fid);
      if (!item) return;
      if (!state.selected.has(String(item.fid))) {
        clearSelection();
        setSelected(item.fid, true);
      }
      var sel = selectedItems();
      var multi = sel.length > 1;
      var hasDirInSel = sel.some(function (x) { return !!x.dir; });
      var entries = [];
      if (!multi && item.dir && state.settings.favoriteFolders) entries.push({ label: '固定到常用文件夹', icon: 'folder-open', run: function () { openTools(item); } });
      if (!multi && !previewKey(item) && previewType(item) && API.has('settings', 'set') &&
          !(previewType(item) === 'imagePreview' && item.size > 16 * 1024 * 1024)) {
        entries.push({ label: '开启' + previewOffers[previewType(item)][0] + '…', icon: 'preview', run: function () { openItem(item, 'manual'); } });
      }
      if (!multi && previewKey(item)) entries.push({ label: previewLabel(item), icon: 'preview', run: function () { openItem(item); } });
      if (!multi && item.dir) entries.push({ label: '打开', icon: 'folder-open', run: function () { openItem(item); } });
      if (!multi && isArchiveItem(item) && API.has('archive', 'preview')) {
        entries.push({ label: '云解压 / 浏览内容…', icon: 'file-archive', run: function () { openArchiveModal(item); } });
      }
      if (sel.length) {
        var dlLabel = multi
          ? ('下载选中的 ' + sel.length + (hasDirInSel ? ' 项（含文件夹）' : ' 个文件'))
          : (item.dir ? '下载文件夹' : '下载');
        var dlPickLabel = multi
          ? ('下载选中的 ' + sel.length + (hasDirInSel ? ' 项到指定位置…' : ' 个文件到指定位置…'))
          : (item.dir ? '下载文件夹到指定位置…' : '下载到指定位置…');
        entries.push({
          label: dlLabel,
          icon: 'download',
          run: function () { downloadItems(sel); }
        });
        entries.push({
          label: dlPickLabel,
          icon: 'folder-open',
          run: function () { downloadItems(sel, { pickDir: true }); }
        });
      }
      if (!multi && state.mode === 'search' && item.pdirFid) {
        entries.push({
          label: '打开所在目录',
          icon: 'folder',
          run: function () { navigate(item.pdirFid, item.pdirFid === ROOT_FID ? '全部文件' : '上级目录'); }
        });
      }
      if (!multi) {
        entries.push({ label: '重命名', icon: 'rename', run: function () { onRename(item); } });
        entries.push({ label: '复制名称', icon: 'copy', run: function () { copyText(item.name, '文件名'); } });
        entries.push({ label: item.dir ? '查看大小与详情' : '查看详情', icon: 'info', run: function () { state.inspectorFid = String(item.fid); setInspectorOpen(true); } });
      }
      entries.push({ sep: true });
      entries.push({ label: '移动到…', icon: 'move', run: function () { doTransferOp('move', sel); } });
      entries.push({ label: '复制到…', icon: 'copy', run: function () { doTransferOp('copy', sel); } });
      entries.push({ sep: true });
      entries.push({ label: multi ? ('删除这 ' + sel.length + ' 项') : '删除', icon: 'trash', danger: true, run: function () { doRemove(sel, { bulk: multi }); } });
      openCtx(e.clientX, e.clientY, entries);
    });

    el.checkAll.addEventListener('change', async function () {
      if (!el.checkAll.checked) {
        selectAllCanceled = true;
        clearSelection();
        listVersion += 1;
        updateSelectAll();
        return;
      }
      selectAllCanceled = false;
      var seq = listSeq;
      function markVisibleSelected() {
        var curItems = displayItems();
        curItems.forEach(function (i) { state.selected.add(String(i.fid)); });
        rowMap.forEach(function (row) {
          row.classList.add('selected');
          var cb = row._refs ? row._refs.cb : row.querySelector('input[type=checkbox]');
          if (cb) cb.checked = true;
        });
        listVersion += 1;
        updateSelectAll();
      }
      markVisibleSelected();
      // 若当前目录还有未加载分页（例如包含大量小文件），自动分批加载并全量选中
      if (state.hasMore && !state.selectingAll) {
        state.selectingAll = true;
        var maxPages = 100;
        var loadedExtra = 0;
        var failed = false;
        if (state.total > state.items.length || state.hasMore) {
          toast('info', '正在加载目录内全部项目以便完整全选…', 2400);
        }
        try {
          while (state.hasMore && seq === listSeq && !selectAllCanceled && loadedExtra < maxPages && state.items.length < 10000) {
            if (state.loading) {
              await new Promise(function (r) { setTimeout(r, 80); });
              continue;
            }
            var beforeLen = state.items.length;
            var ok = await loadPage({ preserveSelection: true, selectNewItems: true });
            if (seq !== listSeq || selectAllCanceled) break;
            if (!ok) { failed = true; break; }
            loadedExtra += 1;
            markVisibleSelected();
            if (state.items.length <= beforeLen) break;
          }
          if (seq === listSeq && !selectAllCanceled) {
            var visibleCount = visibleSelectedItems().length;
            if (failed) {
              toast('warn', '部分分页加载失败，当前仅选中已加载的 ' + visibleCount + ' 项');
            } else if (state.hasMore) {
              toast('warn', '已选中前 ' + visibleCount + ' 项（目录项目过多，请滚动继续加载）');
            } else if (loadedExtra > 0) {
              toast('ok', '已全选当前目录全部 ' + visibleCount + ' 项');
            }
          }
        } finally {
          state.selectingAll = false;
        }
      }
    });

    // 批量操作条
    el.bulkbar.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('[data-bulk]') : null;
      if (b) onBulk(b.dataset.bulk);
    });

    // 传输列表（筛选 / 批量 / 单项）
    if (el.transferQuery) el.transferQuery.addEventListener('input', function () { changeTransferFilter(state.transferFilter); });
    if (el.transferFilters) {
      el.transferFilters.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('.pill') : null;
        if (!b || !b.dataset.tfilter) return;
        changeTransferFilter(b.dataset.tfilter);
      });
    }
    if (el.btnPauseAll) el.btnPauseAll.addEventListener('click', function () { onTransferBatch('pauseAll'); });
    if (el.btnResumeAll) el.btnResumeAll.addEventListener('click', function () { onTransferBatch('resumeAll'); });
    if (el.btnRetryFailed) el.btnRetryFailed.addEventListener('click', function () { onTransferBatch('retryFailed'); });
    el.tlist.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.op') : null;
      if (!b) return;
      var row = b.closest('.trow');
      if (row) onTransferAction(row.dataset.id, b.dataset.tact);
    });
    el.btnClearFinished.addEventListener('click', clearFinished);
    el.tlist.addEventListener('change', function (e) {
      if (!e.target.matches('.tselect')) return;
      var id = e.target.closest('.trow').dataset.id;
      if (e.target.checked) transferSelected.add(id);
      else transferSelected.delete(id);
      syncTransferSelection(state.transfers.filter(matchTransferFilter));
    });
    if (el.transferSelectAll) el.transferSelectAll.addEventListener('change', function () {
      var select = el.transferSelectAll.checked;
      state.transfers.filter(matchTransferFilter).filter(canRemoveTransfer).forEach(function (task) {
        if (select) transferSelected.add(task.id);
        else transferSelected.delete(task.id);
      });
      renderTransfers(true);
    });
    if (el.btnTransferRemove) el.btnTransferRemove.addEventListener('click', removeSelectedTransfers);
    [el.btnTransferPrev, el.btnTransferNext].forEach(function (button, index) {
      if (!button) return;
      button.addEventListener('click', function () {
        transferPage += index ? 1 : -1;
        el.tlist.scrollTop = 0;
        renderTransfers(true);
      });
    });

    // 设置
    el.btnPickDir.addEventListener('click', pickDownloadDir);
    el.btnOpenDir.addEventListener('click', async function () {
      if (!state.settings.downloadDir) { toast('warn', '尚未设置下载目录'); return; }
      try { await API.dialog.openPath(state.settings.downloadDir); }
      catch (err) { reportError(err, '打开目录失败'); }
    });
    if (el.setAskDlDir) {
      el.setAskDlDir.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('.seg') : null;
        if (!b || !b.dataset.askDl) return;
        saveSettings({ askDownloadDir: b.dataset.askDl === 'on' });
      });
    }
    el.upConc.addEventListener('input', updatePerfWarning);
    el.upConc.addEventListener('change', function () {
      var v = minInt(el.upConc.value, 1, 3);
      el.upConc.value = v;
      updatePerfWarning();
      saveSettings({ uploadConcurrency: v });
    });
    if (el.upPart) {
      el.upPart.addEventListener('input', updatePerfWarning);
      el.upPart.addEventListener('change', function () {
        var v = minInt(el.upPart.value, 1, 4);
        el.upPart.value = v;
        updatePerfWarning();
        saveSettings({ uploadPartConcurrency: v });
      });
    }
    el.downConc.addEventListener('input', updatePerfWarning);
    el.downConc.addEventListener('change', function () {
      var v = minInt(el.downConc.value, 1, 2);
      el.downConc.value = v;
      updatePerfWarning();
      saveSettings({ downloadConcurrency: v });
    });
    if (el.downParallel) {
      el.downParallel.addEventListener('input', updatePerfWarning);
      el.downParallel.addEventListener('change', function () {
        var v = minInt(el.downParallel.value, 1, 16);
        el.downParallel.value = v;
        updatePerfWarning();
        saveSettings({ downloadParallel: v });
      });
    }
    if (el.metadataTimeout) el.metadataTimeout.addEventListener('change', function () {
      saveSettings({ backgroundMetadataTimeoutSeconds: minInt(el.metadataTimeout.value, 0, 10) });
    });
    if (el.downStrategy) el.downStrategy.addEventListener('change', function () {
      saveSettings({ downloadStrategy: el.downStrategy.value });
    });
    if (el.downChannel) el.downChannel.addEventListener('change', function () { selectDownloadChannel(el.downChannel.value); });
    if (el.btnSwitchStandard) el.btnSwitchStandard.addEventListener('click', function () { selectDownloadChannel('standard'); });
    if (el.btnOpenFastFeature) el.btnOpenFastFeature.addEventListener('click', function () {
      setView('features');
      moduleFilter = 'all';
      var searchEl = $('module-search');
      if (searchEl) searchEl.value = '快传';
      renderModulePanel();
      var fastSwitch = $('set-fast-self');
      if (fastSwitch && !fastSwitch.disabled) fastSwitch.focus();
    });
    if (el.btnDismissFastTip) el.btnDismissFastTip.addEventListener('click', function () {
      try { localStorage.setItem(FAST_TIP_DISMISSED_KEY, '1'); } catch (_) {}
      renderFastChannelBanner();
    });
    if (el.btnQrLogin2) el.btnQrLogin2.addEventListener('click', doQrLogin);
    if (el.setHubOptIn) {
      el.setHubOptIn.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('.seg') : null;
        if (!b || b.disabled || !b.dataset.hubOptin) return;
        setHubOptIn(b.dataset.hubOptin === 'on');
      });
    }
    var channel = $('hub-update-channel');
    if (channel) channel.addEventListener('change', async function () {
      var selected = channel.value;
      var pendingCheck = currentHubCheck();
      if (pendingCheck) await pendingCheck;
      if (!await saveSettings({ updateChannel: selected })) return;
      state.hub.latest = null;
      state.hub.downloadedPath = '';
      state.hub.downloadedVersion = '';
      clearBanner('hub-update');
      renderHubUpdateResult(null);
      if (state.settings.serverOptIn) await checkHubUpdate({ silent: false });
    });
    var targeted = $('hub-ann-targeting');
    if (targeted) targeted.addEventListener('change', async function () {
      if (!await saveSettings({ announcementTargeting: targeted.checked })) return;
      await initHubOnBoot();
    });
    var openProfile = $('btn-profile-open');
    if (openProfile) openProfile.addEventListener('click', function () {
      var activePath = profileLocation && (profileLocation.active || profileLocation.path);
      if (activePath) API.dialog.openPath(activePath).catch(function (err) { reportError(err, '打开资料目录失败'); });
    });
    var pickProfile = $('btn-profile-pick');
    if (pickProfile) pickProfile.addEventListener('click', function () { changeProfileLocation(false); });
    var enterProfile = $('btn-profile-enter');
    if (enterProfile) enterProfile.addEventListener('click', async function () {
      var path = await promptDialog({ title: '资料目录路径', message: '输入一个现有空目录的绝对路径。', confirmText: '安排迁移' });
      if (path) await changeProfileLocation(false, path);
    });
    var cancelProfile = $('btn-profile-cancel');
    if (cancelProfile) cancelProfile.addEventListener('click', function () { changeProfileLocation(true); });
    if (el.btnHubCheck) el.btnHubCheck.addEventListener('click', function () { checkHubUpdate({ silent: false }); });
    if (el.btnHubLogs) el.btnHubLogs.addEventListener('click', openHubLogPreviewModal);
    if (el.btnHubDownload) el.btnHubDownload.addEventListener('click', function () { downloadHubUpdate(false); });
    if (el.btnHubUpdateAll) el.btnHubUpdateAll.addEventListener('click', function () { downloadHubUpdate(true); });
    if (el.btnHubOpenPkg) el.btnHubOpenPkg.addEventListener('click', function () {
      installHubUpdate(canInstallHubUpdate(state.hub.latest));
    });
    if (el.btnHubReveal) {
      el.btnHubReveal.addEventListener('click', function () {
        if (!state.hub.downloadedPath) return;
        API.dialog.showInFolder(state.hub.downloadedPath).catch(function (err) { reportError(err, '定位安装包失败'); });
      });
    }
    if (el.btnHubGithub) el.btnHubGithub.addEventListener('click', openCurrentRelease);
    if (el.fbBtnEnable) el.fbBtnEnable.addEventListener('click', function () { setHubOptIn(true); });
    if (el.fbBtnPreview) el.fbBtnPreview.addEventListener('click', openHubLogPreviewModal);
    if (el.fbBtnSubmit) el.fbBtnSubmit.addEventListener('click', submitFeedbackForm);
    if (el.fbBtnRefreshHistory) el.fbBtnRefreshHistory.addEventListener('click', function () { loadMyFeedback({ silent: false }); });
    el.themeSeg.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.seg') : null;
      if (!b) return;
      saveSettings({ theme: b.dataset.theme });
    });
    Array.prototype.forEach.call(el.nav.querySelectorAll('.nav-item'), function (button) {
      var label = button.querySelector('span');
      if (label) {
        button.setAttribute('aria-label', label.textContent);
        button.title = label.textContent;
      }
    });
    var featureButton = $('btn-manage-features');
    if (featureButton) featureButton.addEventListener('click', focusFeatures);
    initModulePanel();
    el.featureWelcome.addEventListener('click', function (event) {
      var button = event.target.closest('[data-feature-welcome]');
      if (button) applyFeaturePreset(button.dataset.featureWelcome);
    });
    if (el.btnCopyQq) {
      el.btnCopyQq.addEventListener('click', function () {
        copyText('1054152586', 'QQ 群号（1054152586）');
      });
    }
    el.btnVerify.addEventListener('click', async function () {
      try {
        var s = await API.auth.verify();
        applyAccount(s);
        if (s && s.expired) toast('warn', '登录状态已失效');
        else if (s && s.loggedIn) toast('ok', '登录状态有效');
        else toast('warn', '当前未登录，请先登录');
      } catch (err) { reportError(err, '校验登录状态失败'); }
    });
    el.btnLogin2.textContent = isWebRuntime() ? 'Cookie 登录' : '网页 / 短信登录';
    el.btnLogin2.addEventListener('click', function () { doLogin(); });
    el.btnLogout2.addEventListener('click', doLogout);
    if (el.btnOpenTutorial) el.btnOpenTutorial.addEventListener('click', function () { showOnboardingTutorial({ manual: true }); });
    el.btnEnvCheck.addEventListener('click', function () { location.reload(); });

    // 全局点击 & 鼠标侧键（后退 / 前进）
    document.addEventListener('click', function (e) {
      if (e.target && e.target.closest && e.target.closest('.toasts')) return;
      if (!el.ctx.hidden && (!e.target.closest || !e.target.closest('.ctxmenu'))) closeCtx();
      if (el.crumbMenu && !el.crumbMenu.hidden && (!e.target.closest || (!e.target.closest('#crumb-menu') && !e.target.closest('.crumb-ellipsis')))) {
        closeCrumbMenu();
      }
    });
    window.addEventListener('mouseup', function (e) {
      if (state.view !== 'files' || hasActiveOverlay()) return;
      if (e.button === 3) { e.preventDefault(); goBack(); }
      else if (e.button === 4) { e.preventDefault(); goForward(); }
    });
    window.addEventListener('online', function () {
      refreshGates = Object.create(null);
      detailServiceFailures = 0;
      // Only transient failures become eligible again. Keep valid sizes and
      // permanent per-folder errors cached. Let the visible rows drive requests.
      dirDetailCache.forEach(function (entry) {
        if (entry.failed && entry.retryOnReconnect) entry.ts = 0;
      });
      if (needsLoginState()) return;
      if (document.hidden) { pendingFilesRefresh = true; return; }
      if (state.view === 'files') { lastRenderKey = ''; scheduleRows(); }
      silentRefreshFiles();
      silentRefreshAccountAndQuota({ withAccount: true });
    });
    window.addEventListener('resize', function () { closeCtx(); closeCrumbMenu(); updateCrumbScrollBtns(); });
    window.addEventListener('blur', function () { closeCtx(); closeCrumbMenu(); });
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) {
        stopAutoRefreshLoop(true);
        dirPrefetchQueue.length = 0;
        flushPendingTelemetry(60 * 1000);
        return;
      }
      startAutoRefreshLoop();
      if (state.view === 'files') { lastRenderKey = ''; scheduleRows(); }
      if (pendingFilesRefresh) {
        if (!state.items.length && !needsLoginState() && !state.loading) {
          pendingFilesRefresh = false;
          reloadCurrent();
        } else {
          silentRefreshFiles();
        }
      }
      if (uploadQuotaDue || Date.now() - lastQuotaAttemptAt >= QUOTA_REFRESH_MS) {
        silentRefreshAccountAndQuota({ force: true });
      }
      if (hubPollTimer) pollHubInBackground();
    });

    // 全局未捕获异常自动记录到脱敏诊断缓冲（含脚本基名与行号，不含本机路径或文件名），便于定位程序本身的问题
    window.addEventListener('error', function (ev) {
      var msg = (ev && ev.message) ? String(ev.message) : 'window error';
      // Chromium/WebView2 良性 ResizeObserver 帧末通知，不属于运行错误
      if (/^ResizeObserver loop/i.test(msg)) return;
      var src = ev && ev.filename ? String(ev.filename).split(/[\\/]/).pop().split('?')[0] : '';
      var loc = src ? (src + ':' + (ev.lineno || 0) + ':' + (ev.colno || 0)) : '';
      recordDiag('error', 'window', 'JS_ERROR', loc ? (msg + ' @ ' + loc) : msg, {
        meta: { view: state.view, loc: loc || undefined }
      });
    });
    window.addEventListener('unhandledrejection', function (ev) {
      var r = ev && ev.reason;
      var msg = r && r.message ? String(r.message) : String(r || 'unhandled rejection');
      var topFrame = '';
      if (r && typeof r.stack === 'string') {
        var m = r.stack.match(/([A-Za-z0-9_.-]+\.js:\d+:\d+)/);
        if (m) topFrame = m[1];
      }
      recordDiag('error', 'window', (r && r.code) ? String(r.code) : 'UNHANDLED_REJECTION', topFrame ? (msg + ' @ ' + topFrame) : msg, {
        httpStatus: r && r.httpStatus ? r.httpStatus : undefined,
        bizCode: r && r.bizCode !== undefined ? r.bizCode : undefined,
        meta: { view: state.view, frame: topFrame || undefined }
      });
    });

    // 轻量主线程卡顿监控：前台页面事件循环阻塞 >= 2.5s 时记录诊断日志用于性能排查（切后台休眠唤醒不误报）
    (function startStallMonitor() {
      var lastTick = Date.now();
      var wasHidden = !!document.hidden;
      function resetStallBaseline() {
        lastTick = Date.now();
        wasHidden = !!document.hidden;
      }
      document.addEventListener('visibilitychange', resetStallBaseline);
      window.addEventListener('focus', resetStallBaseline);
      var timer = setInterval(function () {
        var now = Date.now();
        var drift = now - lastTick - 2000;
        lastTick = now;
        if (document.hidden || wasHidden) {
          wasHidden = !!document.hidden;
          return;
        }
        if (drift >= 2500 && drift < 120000) {
          recordDiag('warn', 'ui_perf', 'MAIN_THREAD_STALL', 'renderer main thread stalled ' + drift + 'ms', {
            durationMs: drift,
            meta: { view: state.view, rows: rowMap.size, transfers: (state.transfers || []).length }
          });
        }
      }, 2000);
      unsubs.push(function () {
        clearInterval(timer);
        document.removeEventListener('visibilitychange', resetStallBaseline);
        window.removeEventListener('focus', resetStallBaseline);
      });
    })();

    // 完整桌面端快捷键工作流（严格守卫模态框与输入框）
    document.addEventListener('keydown', function (e) {
      var tag = (e.target && e.target.tagName) || '';
      var inputType = tag === 'INPUT' ? String(e.target.type || 'text').toLowerCase() : '';
      var nonTypingInput = inputType === 'checkbox' || inputType === 'radio' || inputType === 'button' || inputType === 'submit' || inputType === 'reset' || inputType === 'range' || inputType === 'color' || inputType === 'file';
      var typing = (tag === 'INPUT' && !nonTypingInput) || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable);
      if (hasActiveOverlay()) return;
      if (e.key !== 'Escape' && ((!el.ctx.hidden) || (el.crumbMenu && !el.crumbMenu.hidden))) {
        closeCtx();
        closeCrumbMenu();
      }

      if (e.key === 'Escape' && !typing) {
        if (!el.ctx.hidden) { closeCtx(); return; }
        if (el.crumbMenu && !el.crumbMenu.hidden) { closeCrumbMenu(); return; }
        if (state.view === 'files') {
          if (state.selected.size) { clearSelection(); return; }
          if (state.mode === 'search') { leaveSearch(); return; }
        } else if (state.view === 'recycle' && state.recycle.selected.size) {
          state.recycle.selected.clear();
          renderRecycle();
          return;
        } else if (state.view === 'transfers' && transferSelected.size) {
          transferSelected.clear();
          renderTransfers(true);
          return;
        }
      }

      if ((e.ctrlKey || e.metaKey) && (e.key === 'f' || e.key === 'F')) {
        if (state.view === 'features') {
          e.preventDefault();
          $('module-search').focus();
          $('module-search').select();
          return;
        }
        if (state.view === 'files' && el.searchInput) {
          e.preventDefault();
          el.searchInput.focus();
          if (typeof el.searchInput.select === 'function') el.searchInput.select();
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && (e.key === 'i' || e.key === 'I')) {
        if (state.view === 'files' && !typing) {
          e.preventDefault();
          setInspectorOpen(!state.inspectorOpen);
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'n' || e.key === 'N')) {
        if (state.view === 'files' && !typing && state.mode !== 'search') {
          e.preventDefault();
          onMkdirClick();
          return;
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'v' || e.key === 'V')) {
        if (!typing) {
          e.preventDefault();
          if (state.settings.shareLinksEnabled) openShareImportModal();
          return;
        }
      }

      if (typing || e.isComposing) return;
      if (e.key === 'F5' || ((e.ctrlKey || e.metaKey) && (e.key === 'r' || e.key === 'R'))) {
        if (state.view === 'files') { e.preventDefault(); reloadCurrent(); return; }
        if (state.view === 'recycle') { e.preventDefault(); loadRecycle({ reset: true }); return; }
        if (state.view === 'transfers') { e.preventDefault(); refreshTransfers(); return; }
      }
      if (state.view !== 'files') return;
      if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === '/' && el.searchInput) {
        e.preventDefault();
        el.searchInput.focus();
        el.searchInput.select();
        return;
      }

      if ((e.altKey || e.metaKey) && e.key === 'ArrowUp') {
        e.preventDefault();
        goUp();
        return;
      }
      if ((e.altKey && e.key === 'ArrowLeft') || (e.metaKey && e.key === '[')) {
        e.preventDefault();
        goBack();
        return;
      }
      if ((e.altKey && e.key === 'ArrowRight') || (e.metaKey && e.key === ']')) {
        e.preventDefault();
        goForward();
        return;
      }
      if (e.key === 'Backspace' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        goUp();
        return;
      }
      if ((e.ctrlKey || e.metaKey) && (e.key === 'a' || e.key === 'A')) {
        e.preventDefault();
        el.checkAll.checked = true;
        el.checkAll.dispatchEvent(new Event('change'));
        return;
      }
      if (e.key === 'F2' && state.selected.size === 1) {
        var one = selectedItems()[0];
        if (one) { e.preventDefault(); onRename(one); }
        return;
      }
      if (e.key === 'Delete' || (e.metaKey && e.key === 'Backspace')) {
        if (state.selected.size) {
          e.preventDefault();
          doRemove(selectedItems(), { bulk: state.selected.size > 1 });
        }
        return;
      }
      if (state.viewMode === 'grid' && (e.key === 'ArrowLeft' || e.key === 'ArrowRight')) {
        e.preventDefault();
        moveKeyboardFocus(state.focusIndex < 0 ? 0 : state.focusIndex + (e.key === 'ArrowLeft' ? -1 : 1), e.shiftKey);
        return;
      }
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        moveKeyboardFocus(state.focusIndex < 0 ? 0 : state.focusIndex + (state.viewMode === 'grid' ? gridMetrics().cols : 1), e.shiftKey);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        moveKeyboardFocus(state.focusIndex < 0 ? 0 : state.focusIndex - (state.viewMode === 'grid' ? gridMetrics().cols : 1), e.shiftKey);
        return;
      }
      if (e.key === 'Home') {
        e.preventDefault();
        moveKeyboardFocus(0, e.shiftKey);
        return;
      }
      if (e.key === 'End') {
        e.preventDefault();
        moveKeyboardFocus(displayItems().length - 1, e.shiftKey);
        return;
      }
      if (e.key === 'Enter' && tag !== 'BUTTON' && state.selected.size === 1) {
        var picked = selectedItems()[0];
        if (picked) { e.preventDefault(); openItem(picked, true); }
      }
    });

    window.addEventListener('beforeunload', function () {
      optionalViews.forEach(function (_, name) { disposeOptional(name); });
      unsubs.forEach(function (f) { try { f(); } catch (e) {} });
      unsubs = [];
      stopAutoRefreshLoop();
      stopHubPollLoop();
    });
  }

  function minInt(v, min, dflt) {
    var n = parseInt(v, 10);
    if (!isFinite(n)) return dflt;
    return Math.max(min, n);
  }

  function runRowOp(op, item) {
    if (!item) return;
    if (op === 'preview') return openItem(item);
    if (op === 'unarchive') return openArchiveModal(item);
    if (op === 'download') return downloadItems([item]);
    if (op === 'rename') return onRename(item);
    if (op === 'move') return doTransferOp('move', [item]);
    if (op === 'copy') return doTransferOp('copy', [item]);
    if (op === 'remove') return doRemove([item]);
  }

  function runSearch(keyword, opts) {
    if (!API.injected) { toast('warn', '未注入桥接层，无法搜索'); return; }
    if (needsLoginState()) { toast('warn', '请先登录夸克账号后再搜索'); return; }
    var o = opts || {};
    var kw = String(keyword || '').trim();
    if (!kw) { leaveSearch(); return; }
    if (!o.fromHistory && state.mode !== 'search') {
      state.searchOrigin = { fid: state.fid, crumbs: cloneCrumbs(state.crumbs) };
    }
    state.mode = 'search';
    state.keyword = kw;
    state.category = o.category || '';
    globalScope = !!state.category;
    state.filter = 'all';
    state.selected.clear();
    el.searchClear.hidden = false;
    if (el.searchKbd) el.searchKbd.hidden = true;
    updateFilterPills();
    if (!o.fromHistory) {
      var origin = state.searchOrigin || { fid: state.fid, crumbs: cloneCrumbs(state.crumbs) };
      pushHistoryEntry({ mode: 'search', keyword: kw, category: state.category, originFid: origin.fid, originCrumbs: cloneCrumbs(origin.crumbs) });
    }
    layoutState = null;
    layoutSeq += 1;
    resetList();
    renderCrumbs();
    return loadPage({ reset: true });
  }

  function leaveSearch() {
    if (state.mode !== 'search') return;
    var origin = state.searchOrigin;
    state.searchOrigin = null;
    state.mode = 'browse';
    state.keyword = '';
    state.category = '';
    globalScope = false;
    state.filter = 'all';
    layoutState = null;
    layoutSeq += 1;
    if (origin && origin.fid) {
      state.fid = origin.fid;
      state.crumbs = cloneCrumbs(origin.crumbs && origin.crumbs.length ? origin.crumbs : [{ fid: origin.fid, name: '全部文件' }]);
    }
    el.searchInput.value = '';
    el.searchClear.hidden = true;
    if (el.searchKbd) el.searchKbd.hidden = false;
    updateFilterPills();
    resetList();
    renderCrumbs();
    loadCrumbs(state.fid);
    loadPage({ reset: true });
  }

  /* ================================================================== *
   * 启动
   * ================================================================== */

  function cacheEls() {
    el.banners = $('banners');
    el.nav = $('nav');
    el.navChat = $('nav-chat');
    el.agentCard = $('agent-card');
    el.viewChat = $('view-chat');
    el.featureWelcome = $('feature-welcome');
    el.featurePreset = $('feature-preset');
    el.navFeedback = $('nav-feedback');
    el.feedbackBadge = $('feedback-badge');
    el.transferBadge = $('transfer-badge');
    el.sidebarTransferMini = $('sidebar-transfer-mini');
    el.sidebarTransferText = $('sidebar-transfer-text');
    el.sidebarQuota = $('sidebar-quota');
    el.sidebarQuotaFree = $('sidebar-quota-free');
    el.sidebarQuotaPct = $('sidebar-quota-pct');
    el.sidebarQuotaFill = $('sidebar-quota-fill');
    el.sidebarQuotaText = $('sidebar-quota-text');
    el.sidebarFoot = $('sidebar-foot');
    el.btnQuit = $('btn-quit');
    el.crumbsShell = $('crumbs-shell');
    el.btnCrumbsPrev = $('btn-crumbs-prev');
    el.btnCrumbsNext = $('btn-crumbs-next');
    el.crumbs = $('crumbs');
    el.crumbMenu = $('crumb-menu');
    el.directoryNav = $('directory-nav');
    el.btnBack = $('btn-back');
    el.btnForward = $('btn-forward');
    el.btnUp = $('btn-up');
    el.btnUpLabel = $('btn-up-label');
    el.searchBox = $('search-box');
    el.searchInput = $('search-input');
    el.searchKbd = $('search-kbd');
    el.searchClear = $('search-clear');
    el.btnRefresh = $('btn-refresh');
    el.btnShareImport = $('btn-share-import');
    el.btnMkdir = $('btn-mkdir');
    el.btnUpload = $('btn-upload');
    el.btnUploadDir = $('btn-upload-dir');
    el.account = $('account');
    el.viewFiles = $('view-files');
    el.viewRecycle = $('view-recycle');
    el.navRecycle = $('nav-recycle');
    el.recycleSummary = $('recycle-summary');
    el.btnRecycleRefresh = $('btn-recycle-refresh');
    el.btnRecycleRecover = $('btn-recycle-recover');
    el.btnRecycleRemove = $('btn-recycle-remove');
    el.btnRecycleClear = $('btn-recycle-clear');
    el.recycleCheckAll = $('recycle-check-all');
    el.recycleListwrap = $('recycle-listwrap');
    el.recycleList = $('recycle-list');
    el.recycleFoot = $('recycle-foot');
    el.viewTransfers = $('view-transfers');
    el.viewSettings = $('view-settings');
    el.viewFeatures = $('view-features');
    el.viewFeedback = $('view-feedback');
    el.fileSubbar = $('file-subbar');
    el.filterPills = $('filter-pills');
    el.subbarTransferLive = $('subbar-transfer-live');
    el.stlKind = $('stl-kind');
    el.stlName = $('stl-name');
    el.stlFill = $('stl-fill');
    el.stlMeta = $('stl-meta');
    el.sortSelect = $('sort-select');
    el.viewModeSeg = $('view-mode-seg');
    el.btnInspector = $('btn-inspector');
    el.fileInspector = $('file-inspector');
    el.btnInspectorClose = $('btn-inspector-close');
    el.inspectorBody = $('inspector-body');
    el.fileStatusbar = $('file-statusbar');
    el.statusbarSummary = $('statusbar-summary');
    el.statusbarHint = $('statusbar-hint');
    el.bulkbar = $('bulkbar');
    el.bulkUnarchive = $('bulk-unarchive');
    el.bulkCount = $('bulk-count');
    el.fileCard = $('file-card');
    el.listhead = $('listhead');
    el.checkAll = $('check-all');
    el.listwrap = $('listwrap');
    el.list = $('list');
    el.listfoot = $('listfoot');
    el.tlist = $('tlist');
    el.transferBar = $('transfer-bar');
    el.transferQuery = $('transfer-query');
    el.transferFilters = $('transfer-filters');
    el.transferSpeedStrip = $('transfer-speed-strip');
    el.transferSpeedText = $('transfer-speed-text');
    el.btnPauseAll = $('btn-pause-all');
    el.btnResumeAll = $('btn-resume-all');
    el.btnRetryFailed = $('btn-retry-failed');
    el.transfersSummary = $('transfers-summary');
    el.btnClearFinished = $('btn-clear-finished');
    el.transferSelection = $('transfer-selection');
    el.transferSelectAll = $('transfer-select-all');
    el.btnTransferRemove = $('btn-transfer-remove');
    el.transferPages = $('transfer-pages');
    el.transferPageNumber = $('transfer-page-number');
    el.btnTransferPrev = $('btn-transfer-prev');
    el.btnTransferNext = $('btn-transfer-next');
    el.dlDir = $('set-download-dir');
    el.setAskDlDir = $('set-ask-dl-dir');
    el.upConc = $('set-up-conc');
    el.downConc = $('set-down-conc');
    el.upPart = $('set-up-part');
    el.downParallel = $('set-down-parallel');
    el.metadataTimeout = $('set-metadata-timeout');
    el.downStrategy = $('set-down-strategy');
    el.downChannel = $('set-down-channel');
    el.transferFastBanner = $('transfer-fast-banner');
    el.transferFastBannerBadge = $('transfer-fast-banner-badge');
    el.transferFastBannerText = $('transfer-fast-banner-text');
    el.btnSwitchStandard = $('btn-switch-standard');
    el.btnOpenFastFeature = $('btn-open-fast-feature');
    el.btnDismissFastTip = $('btn-dismiss-fast-tip');
    el.btnQrLogin2 = $('btn-qr-login-2');
    el.setPerfWarn = $('set-perf-warn');
    el.setPerfWarnText = $('set-perf-warn-text');
    el.themeSeg = $('set-theme');
    el.btnCopyQq = $('btn-copy-qq');
    el.aiBetaHint = $('ai-beta-hint');
    // 作者服务器与反馈
    el.hubCard = $('hub-card');
    el.hubStatusBadge = $('hub-status-badge');
    el.hubConsentNote = $('hub-consent-note');
    el.hubCryptoText = $('hub-crypto-text');
    el.setHubOptIn = $('set-hub-optin');
    el.hubUpdateSummary = $('hub-update-summary');
    el.btnHubCheck = $('btn-hub-check');
    el.btnHubLogs = $('btn-hub-logs');
    el.hubUpdatePanel = $('hub-update-panel');
    el.hubUpdateTitle = $('hub-update-title');
    el.hubUpdateMeta = $('hub-update-meta');
    el.hubUpdateNotice = $('hub-update-notice');
    el.hubUpdateChangelog = $('hub-update-changelog');
    el.btnHubUpdateAll = $('btn-hub-update-all');
    el.btnHubDownload = $('btn-hub-download');
    el.btnHubOpenPkg = $('btn-hub-open-pkg');
    el.btnHubReveal = $('btn-hub-reveal');
    el.btnHubGithub = $('btn-hub-github');
    el.hubUpdateFallbackHint = $('hub-update-fallback-hint');
    el.hubDlProgress = $('hub-dl-progress');
    el.hubDlFill = $('hub-dl-fill');
    el.hubDlLabel = $('hub-dl-label');
    el.fbGateCard = $('fb-gate-card');
    el.fbBtnEnable = $('fb-btn-enable');
    el.fbCard = $('fb-card');
    el.fbCategory = $('fb-category');
    el.fbContact = $('fb-contact');
    el.fbMessage = $('fb-message');
    el.fbIncludeLogs = $('fb-include-logs');
    el.fbBtnPreview = $('fb-btn-preview');
    el.fbBtnSubmit = $('fb-btn-submit');
    el.fbStatus = $('fb-status');
    el.fbHistoryCard = $('fb-history-card');
    el.fbHistorySummary = $('fb-history-summary');
    el.fbBtnRefreshHistory = $('fb-btn-refresh-history');
    el.fbHistoryList = $('fb-history-list');
    el.appVersionText = $('app-version-text');
    el.btnPickDir = $('btn-pick-dir');
    el.btnOpenDir = $('btn-open-dir');
    el.btnVerify = $('btn-verify');
    el.btnLogin2 = $('btn-login-2');
    el.btnLogout2 = $('btn-logout-2');
    el.envHint = $('set-env');
    el.btnOpenTutorial = $('btn-open-tutorial');
    el.btnEnvCheck = $('btn-env-check');
    el.setAccountHint = $('set-account-hint');
    el.dropmask = $('dropmask');
    el.dropSub = $('dropmask-sub');
    el.toasts = $('toasts');
    el.overlayRoot = $('overlay-root');
    el.ctx = $('ctxmenu');
    // Agent 接入面板

  }

  function subscribeChannels() {
    unsubs.push(API.auth.onChange(function (s) {
      var previous = state.account;
      applyAccount(s);
      if (s && s.loggedIn && !s.expired && (!previous || previous.expired || !sameAccountSession(previous))) {
        if (state.view === 'files') reloadCurrent();
        else pendingFilesRefresh = true;
        if (state.view === 'recycle') loadRecycle({ reset: true });
      }
    }));
    if (API.app && typeof API.app.onOpenView === 'function') {
      unsubs.push(API.app.onOpenView(function (payload) {
        var view = payload && payload.view ? String(payload.view) : 'files';
        if (view === 'transfers' || view === 'files' || view === 'features' || view === 'settings') setView(view);
        if (payload && payload.fid) navigate(String(payload.fid), '');
      }));
    }
    if (API.app && typeof API.app.onSettingsSync === 'function') {
      unsubs.push(API.app.onSettingsSync(function (saved) {
        acceptSettings(saved);
      }));
    }

    unsubs.push(API.transfer.onUpdate(function (tasks) {
      if (!Array.isArray(tasks)) return;
      transferSeq += 1;
      transferRevision = null;
      receiveTransferRows(tasks, true);
    }));
    if (API.has('transfer', 'onRevision')) {
      unsubs.push(API.transfer.onRevision(function (revision) {
        if (revision !== transferRevision) refreshTransfers();
      }));
    }
    if (API.has('transfer', 'onAccessReset')) {
      unsubs.push(API.transfer.onAccessReset(resetTransferView));
    }

    unsubs.push(API.onToast(function (payload) {
      if (!payload || typeof payload !== 'object') return;
      var level = (payload.level === 'warn' || payload.level === 'error' || payload.level === 'ok') ? payload.level : 'info';
      if (payload.message) toast(level, payload.message);
    }));

    unsubs.push(API.onNeedLogin(function () { showExpiredBanner(); }));
  }

  async function boot() {
    var bootStartedAt = performance.now();
    cacheEls();
    // 优先应用本地缓存主题，避免深色模式首帧白屏闪烁
    try {
      if (typeof localStorage !== 'undefined') {
        var cachedTheme = localStorage.getItem('qk-theme');
        if (cachedTheme === 'dark' || cachedTheme === 'light') {
          state.settings.theme = cachedTheme;
          applyTheme(cachedTheme);
        }
      }
    } catch (_) {}
    var isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/i.test(navigator.platform || '');
    if (el.searchKbd) el.searchKbd.textContent = isMac ? '⌘F' : 'Ctrl+F';
    if (el.statusbarHint) {
      el.statusbarHint.textContent = isMac
        ? 'Alt+↑ 上一级 · Backspace 返回 · ⌘F 搜索 · F2 重命名'
        : 'Alt+↑ 上一级 · Backspace 返回 · Ctrl+F 搜索 · F2 重命名';
    }
    if (el.btnQuit) {
      el.btnQuit.hidden = !API.has('app', 'quit');
      el.btnQuit.addEventListener('click', async function () {
        try { await API.app.quit(); }
        catch (err) { reportError(err, '退出客户端失败'); }
      });
    }
    bindEvents();
    setupDragDrop();
    if (typeof API.dialog.onDragEnter === 'function') {
      unsubs.push(API.dialog.onDragEnter(function () { showDropMask(); }));
    }
    if (typeof API.dialog.onDragLeave === 'function') {
      unsubs.push(API.dialog.onDragLeave(function () { el.dropmask.hidden = true; }));
    }
    unsubs.push(API.dialog.onFilesDropped(function (paths, meta) {
      el.dropmask.hidden = true;
      var hasCapturedTarget = meta && meta.targetFid != null;
      if (!hasCapturedTarget) {
        if (hasActiveOverlay() || state.view !== 'files') discardStagedUpload(paths);
        if (hasActiveOverlay()) {
          toast('info', '请先关闭当前弹窗再拖拽上传');
          return;
        }
        if (state.view !== 'files') {
          toast('warn', '请先切换到「全部文件」再拖拽上传');
          setView('files');
          return;
        }
      }
      doUploadPaths(paths, {
        targetGeneration: meta && meta.targetGeneration,
        targetFid: meta && meta.targetFid,
        targetName: meta && meta.targetName
      }).catch(function (err) { reportError(err, '拖拽上传失败'); });
    }));

    var info = API.bridgeInfo();
    el.envHint.textContent = info.text;
    el.sidebarFoot.textContent = API.isMock ? '开发假数据模式' : (API.injected ? '' : '未连接后端');
    renderAppVersion();

    if (!API.injected) {
      showNoBridgeBanner(info);
      applyAiBeta(false);
      renderCrumbs();
      renderEmpty('未注入桥接层，无法读取文件列表', true);
      el.checkAll.disabled = true;
      setTopbarForView();
      renderAccount();
      renderTransfers(true);
      renderSettings();
      renderStatusBar();
      return;
    }

    if (info.mock) {
      banner('mock', 'info', '开发假数据模式（?mock=1）：列表与传输任务均为本地假数据，未连接真实后端。', []);
    } else if (info.missing && info.missing.length) {
      banner('bridge', 'warn', '桥接层缺少以下方法：' + info.missing.join('、') + '，相关功能将不可用。', []);
    }

    subscribeChannels();
    applyTheme(state.settings.theme);
    applyAiBeta(state.settings.aiBetaEnabled);
    updateSortIndicators();
    updateFilterPills();
    pushHistoryEntry({ mode: 'browse', fid: ROOT_FID, name: '全部文件', crumbs: cloneCrumbs(state.crumbs) });
    setView('files');
    renderCrumbs();
    renderAccount();
    refreshCachedRowHeight();

    // 并发初始化：设置、版本信息、登录状态同时拉取，显著缩短冷启动首屏时间
    var bootPhases = { navigationToBootMs: Math.round(bootStartedAt), uiInitMs: Math.round(performance.now() - bootStartedAt) };
    var settingsStartedAt = performance.now();
    var hubStarted = false;
    function startHub() {
      if (hubStarted) return;
      hubStarted = true;
      initHubOnBoot();
    }
    var settingsTask = loadSettings().then(function (loaded) {
      bootPhases.settingsMs = Math.round(performance.now() - settingsStartedAt);
      bootPhases.settingsReady = loaded === true;
      if (state.settings.tutorialSeen || API.isMock) startHub();
    });
    loadAppInfo();
    loadProfileLocation();
    refreshTransfers();

    var authStartedAt = performance.now();
    var acct = null;
    try {
      acct = await API.auth.status();
      applyAccount(acct);
      if (acct && acct.expired) showExpiredBanner();
    } catch (err) {
      if (API.isNeedLogin(err)) showExpiredBanner();
      else reportError(err, '读取登录状态失败');
    }

    bootPhases.authStatusMs = Math.round(performance.now() - authStartedAt);
    var loggedIn = !!(acct && acct.loggedIn && !acct.expired);
    if (!loggedIn) {
      state.loadedOnce = true;
      renderEmpty(
        acct && acct.expired ? '登录状态已失效，请重新登录' : '登录夸克账号后即可浏览、上传和下载你的网盘文件',
        false,
        { login: true }
      );
      renderStatusBar();
      bootPhases.firstUsableMs = Math.round(performance.now());
    }
    await settingsTask;
    // Confirm an installed replacement after the local account and settings have
    // loaded. First cloud-folder access and onboarding run after this handshake.
    if (API.has('hub', 'uiReady')) {
      API.hub.uiReady().then(function (st) {
        if (st && st.tuning) applyRuntimeTuning(st.tuning);
      }).catch(function () {});
    }
    startAutoRefreshLoop();

    if (loggedIn) {
      refreshQuota();
      var listStartedAt = performance.now();
      bootPhases.firstListOk = (await loadPage({ reset: true })) === true;
      bootPhases.firstListMs = Math.round(performance.now() - listStartedAt);
      bootPhases.firstUsableMs = Math.round(performance.now());
    }
    performance.mark('qdl-ui-ready');
    var bootMs = Math.round(performance.now() - bootStartedAt);
    var interactiveWaitMs = Math.round(Number(window.__qdlInteractiveWaitMs) || 0);
    var effectiveBootMs = Math.max(0, bootMs - interactiveWaitMs);
    recordDiag(effectiveBootMs >= 4000 ? 'warn' : 'info', 'performance', 'BOOT_TIMING', '', {
      durationMs: effectiveBootMs,
      meta: Object.assign(bootPhases, {
        loggedIn: loggedIn, view: state.view, items: state.items.length,
        surface: isWebRuntime() ? 'web' : 'desktop'
      })
    });
    if (!API.isMock && !state.settings.tutorialSeen) {
      await showOnboardingTutorial();
    }
    startHub();
    if (loggedIn && clipboardAvailable()) checkClipboardForShareLink(true);
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', boot);
  } else {
    boot();
  }

  // 便于在浏览器控制台做自检（例如 QKUI.state）
  window.QKUI = {
    state: state,
    toast: toast,
    setView: setView,
    reload: reloadCurrent,
    silentRefreshFiles: silentRefreshFiles,
    silentRefreshAccountAndQuota: silentRefreshAccountAndQuota,
    showOnboardingTutorial: showOnboardingTutorial,
    showServerOptInModal: showServerOptInModal,
    navigate: navigate,
    goUp: goUp,
    goBack: goBack,
    goForward: goForward,
    loadPage: loadPage,
    setFilter: setFilter,
    setSortBy: setSortBy,
    applyViewMode: applyViewMode,
    setInspectorOpen: setInspectorOpen,
    openArchiveModal: openArchiveModal,
    openStorageDetailModal: openStorageDetailModal,
    openShareImportModal: openShareImportModal,
    extractQuarkShareLinks: extractQuarkShareLinks,
    checkClipboardForShareLink: checkClipboardForShareLink,
    loadRecycle: loadRecycle,
    getRowCount: function () { return rowMap.size; },
    version: (state.appInfo && state.appInfo.version) || ''
  };
})();
