'use strict';

window.QDLFeatureFactories.ai = function (context, signal) {
  var { API, ROOT_FID, currentDirName, h, pad2, state, mount } = context;
  var reportError = function () { if (!signal.aborted) context.reportError.apply(null, arguments); };
  var toast = function () { if (!signal.aborted) context.toast.apply(null, arguments); };
  var confirmDialog = function (options) { return context.confirmDialog(Object.assign({}, options, { signal: signal })); };
  var el = {};
  var offChat = null;
  var agentState = {
    loaded: false,      // journal 是否拉过
    loading: false,     // status 加载互斥
    status: null,       // AgentStatus 对象或 null
    statusError: '',    // status 读取错误文案
    journal: [],        // JournalRecord[]（后端按时间正序返回）
    journalError: '',
    mcpText: '',        // stringify 后的 MCP 配置 JSON
    mcpError: ''
  };
  var chatState = {
    loaded: false, loading: false, status: null, statusError: '',
    history: [], historyError: '',
    sending: false, testing: false, saving: false, loadingModels: false,
    modelOptions: [],     // 「获取列表」拉到的模型名（填进 datalist）
    expanded: false,      // 已配置时用户是否手动展开了配置表单
    formError: '',
    round: null,          // 进行中的一轮：{ bubble, note, toolBox, tools, done }
    phase: 'idle',        // idle | busy | done | error
    curRound: 0, maxRounds: 0, runningTool: '',
    errorText: '', doneText: ''
  };

  function cacheElements() {
    var $ = document.getElementById.bind(document);
    el.agentCard = $('agent-card');
    el.agentStatusText = $('agent-status-text');
    el.agentStatusHint = $('agent-status-hint');
    el.agentStatusError = $('agent-status-error');
    el.agentStatusExtra = $('agent-status-extra');
    el.agentStatusDot = $('agent-status-dot');
    el.agentBtnEnable = $('agent-btn-enable');
    el.agentBtnDisable = $('agent-btn-disable');
    el.agentBtnRotate = $('agent-btn-rotate');
    el.agentScopeSeg = $('agent-scope-seg');
    el.agentScopeHint = $('agent-scope-hint');
    el.agentDeleteSeg = $('agent-delete-seg');
    el.agentDeleteHint = $('agent-delete-hint');
    el.agentRemoteRoots = $('agent-remote-roots');
    el.agentBtnAddRemote = $('agent-btn-add-remote');
    el.agentLocalReadRoots = $('agent-local-read-roots');
    el.agentBtnAddRead = $('agent-btn-add-read');
    el.agentLocalWriteRoots = $('agent-local-write-roots');
    el.agentBtnAddWrite = $('agent-btn-add-write');
    el.agentJournal = $('agent-journal');
    el.agentBtnRefreshJournal = $('agent-btn-refresh-journal');
    el.agentMcp = $('agent-mcp-config');
    el.agentBtnCopyMcp = $('agent-btn-copy-mcp');
    // 对话视图
    el.chatCard = $('chat-card');
    el.chatCardHint = $('chat-card-hint');
    el.chatCardDot = $('chat-card-dot');
    el.chatCardStatus = $('chat-card-status');
    el.chatBtnSettings = $('chat-btn-settings');
    el.chatBtnClearConfig = $('chat-btn-clear-config');
    el.chatConfigForm = $('chat-config-form');
    el.chatBaseUrl = $('chat-base-url');
    el.chatApiKey = $('chat-api-key');
    el.chatModel = $('chat-model');
    el.chatConfigHint = $('chat-config-hint');
    el.chatBtnSave = $('chat-btn-save');
    el.chatBtnTest = $('chat-btn-test');
    el.chatBtnModels = $('chat-btn-models');
    el.chatModelList = $('chat-model-list');
    el.chatSummary = $('chat-summary');
    el.chatMessages = $('chat-messages');
    el.chatInput = $('chat-input');
    el.chatBtnStop = $('chat-btn-stop');
    el.chatBtnSend = $('chat-btn-send');
    el.chatBtnClear = $('chat-btn-clear');
    el.chatStatus = $('chat-status');
  }

  function bindEvents() {
    // Agent 接入
    if (el.agentBtnEnable) el.agentBtnEnable.addEventListener('click', agentToggle);
    if (el.agentBtnDisable) el.agentBtnDisable.addEventListener('click', agentToggle);
    if (el.agentBtnRotate) el.agentBtnRotate.addEventListener('click', agentRotate);
    if (el.agentScopeSeg) el.agentScopeSeg.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.seg') : null;
      if (!b || b.disabled) return;
      agentSetWriteMode(b.dataset.agentScope);
    });
    if (el.agentDeleteSeg) el.agentDeleteSeg.addEventListener('click', function (e) {
      var b = e.target.closest ? e.target.closest('.seg') : null;
      if (!b || b.disabled) return;
      agentSetAllowDelete(b.dataset.agentDelete === 'on');
    });
    if (el.agentBtnAddRemote) el.agentBtnAddRemote.addEventListener('click', agentAddCurrentDir);
    if (el.agentBtnAddRead) el.agentBtnAddRead.addEventListener('click', function () { agentPickLocalRoots('read'); });
    if (el.agentBtnAddWrite) el.agentBtnAddWrite.addEventListener('click', function () { agentPickLocalRoots('write'); });
    if (el.agentBtnRefreshJournal) el.agentBtnRefreshJournal.addEventListener('click', agentRefreshJournal);
    if (el.agentBtnCopyMcp) el.agentBtnCopyMcp.addEventListener('click', agentCopyMcp);

    // 对话视图
    if (el.chatBtnSave) el.chatBtnSave.addEventListener('click', chatSaveConfig);
    if (el.chatBtnTest) el.chatBtnTest.addEventListener('click', chatTest);
    if (el.chatBtnModels) el.chatBtnModels.addEventListener('click', chatFetchModels);
    if (el.chatBtnClearConfig) el.chatBtnClearConfig.addEventListener('click', chatClearConfig);
    if (el.chatBtnSettings) el.chatBtnSettings.addEventListener('click', chatToggleConfig);
    if (el.chatBtnStop) el.chatBtnStop.addEventListener('click', chatCancel);
    if (el.chatBtnSend) el.chatBtnSend.addEventListener('click', chatSend);
    if (el.chatBtnClear) el.chatBtnClear.addEventListener('click', chatClear);
    if (el.chatInput) {
      el.chatInput.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
          e.preventDefault();
          chatSend();
        }
      });
      el.chatInput.addEventListener('input', chatAutoGrow);
    }
    [el.agentRemoteRoots, el.agentLocalReadRoots, el.agentLocalWriteRoots].forEach(function (box) {
      if (!box) return;
      box.addEventListener('click', function (e) {
        var b = e.target.closest ? e.target.closest('[data-agent-remove]') : null;
        if (!b) return;
        agentRemoveRoot(b.dataset.agentKind, parseInt(b.dataset.agentRemove, 10));
      });
    });
  }

  var AGENT_JOURNAL_LIMIT = 20;

  var AGENT_RESULT_LABEL = {
    ok: '成功', error: '失败', rejected: '已拒绝', timeout: '超时',
    enabled: '已启用', disabled: '已停用', updated: '已更新',
    token_rotated: '凭据已重置', started: '已启动', stopped: '已停止',
    skipped: '已跳过', pending: '待核对'
  };

  var AGENT_WRITE_MODE_LABEL = { 'read-only': '只读', 'scoped-write': '授权范围内可写' };

  var AGENT_TRANSPORT_LABEL = { 'unix-socket': 'unix-socket', 'named-pipe': 'named-pipe' };

  var AGENT_SCOPE_HINT = {
    'read-only': '只读：Agent 只能浏览、搜索与读取已授权本地文件，不能下载、上传或修改网盘内容。',
    'scoped-write': '授权范围内可写：Agent 可在下列授权目录内下载、新建、上传、重命名与移动；删除权限需在下方单独开启。'
  };

  var AGENT_DELETE_HINT = {
    off: '禁止删除（默认）：即使开启写入模式，Agent 也不能删除网盘文件。',
    on: '允许移入回收站：仅在「授权范围内可写」时生效，Agent 可将授权目录内文件移入网盘回收站（需二次确认名称）。'
  };

  /** Agent 面板是否可用（桥接层已注入且提供 agent.status）。 */
  function agentBridgeReady() {
    if (signal.aborted) return false;
    return !!API.injected && API.has('agent', 'status');
  }

  function agentOf() { return agentState; }

  function firstLine(text, max) {
    var s = String(text === undefined || text === null ? '' : text).replace(/\s+/g, ' ').trim();
    return s.length > max ? s.slice(0, max) + '…' : s;
  }

  /** 安全取值：主进程返回的对象字段可能是任意类型，统一收敛成字符串。 */
  function asText(value) {
    if (value === undefined || value === null) return '';
    if (typeof value === 'string') return value;
    if (typeof value === 'number' || typeof value === 'boolean') return String(value);
    return '';
  }

  /** 授权根列表：主进程可能返回字符串，也可能返回 { path } 对象。 */
  function asRootStrings(value) {
    if (!Array.isArray(value)) return [];
    return value.map(function (item) {
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object') return asText(item.path);
      return '';
    }).filter(function (p) { return !!p; });
  }

  /** 错误码 / 错误文案（兼容 string、Error 与主进程信封对象）。 */
  function agentErrText(err) {
    if (!err) return '操作失败';
    if (typeof err === 'string') return err;
    var e = API.normalizeError(err, '操作失败');
    return asText(e.message) || '操作失败';
  }

  /** 本地时间 HH:mm:ss。 */
  function fmtClock(ts) {
    var n = Number(ts);
    if (!isFinite(n) || n <= 0) return '—';
    var d = new Date(n);
    return pad2(d.getHours()) + ':' + pad2(d.getMinutes()) + ':' + pad2(d.getSeconds());
  }

  function agentResultLabel(result) {
    var key = String(result || '');
    if (AGENT_RESULT_LABEL[key]) return AGENT_RESULT_LABEL[key];
    return key || '—';
  }

  var AGENT_CHANGED_LABELS = {
    write_mode: '写入模式',
    allow_delete: '删除权限',
    remote_roots: '网盘授权目录',
    local_read_roots: '上传来源目录',
    local_write_roots: '工作目录'
  };

  /** 记录条目的一行摘要：优先错误码，其次错误文案，最后耗时。 */
  function agentEntrySummary(entry) {
    var d = entry && entry.detail && typeof entry.detail === 'object' ? entry.detail : {};
    if (d.code) return String(d.code) + (d.message ? '：' + firstLine(d.message, 60) : '');
    if (d.message) return firstLine(d.message, 80);
    if (d.endpoint) return firstLine(d.endpoint, 80);
    if (d.changed) {
      var keys = Array.isArray(d.changed)
        ? d.changed
        : (typeof d.changed === 'object'
          ? Object.keys(d.changed).filter(function (k) { return !!d.changed[k]; })
          : []);
      if (keys.length) {
        return '变更：' + keys.map(function (k) { return AGENT_CHANGED_LABELS[k] || k; }).join('、');
      }
    }
    if (isFinite(Number(d.ms))) return '耗时 ' + Math.max(0, Math.round(Number(d.ms))) + ' ms';
    return '';
  }

  /* ------------------------------ 渲染 ------------------------------ */

  function agentStatusLabel(st) {
    if (!st.enabled) return '未启用';
    if (st.running) return '运行中';
    return '已启用但未运行';
  }

  function agentStatusHintText(st) {
    var writes = AGENT_WRITE_MODE_LABEL[String(st.writeMode)] || String(st.writeMode || '只读');
    if (!st.enabled) {
      return '启用后外部 Agent 可通过本机套接字连接本客户端；当前写入模式：' + writes + '。';
    }
    if (!st.running) {
      return '监听未建立，外部 Agent 目前无法连接。可尝试停用后重新启用。';
    }
    return '写入模式：' + writes + '；授权目录修改后立即生效，无需重启。';
  }

  function setAgentDot(stateName) {
    if (!el.agentStatusDot) return;
    el.agentStatusDot.className = 'agent-dot' + (stateName ? ' agent-dot-' + stateName : '');
  }

  function renderAgentStatus() {
    if (!el.agentStatusText) return;
    var ag = agentOf();
    var ready = agentBridgeReady();
    var st = ready && ag.status && typeof ag.status === 'object' ? ag.status : null;

    if (!ready) {
      // 区分两种降级：纯浏览器（window.qk 不存在）与 Tauri 过渡期（桥在、agent.* 命令未接线）
      var injected = !!API.injected;
      el.agentStatusText.textContent = injected ? '接入命令未接线' : '未注入桥接层';
      el.agentStatusHint.textContent = injected
        ? '桥接层已注入，但未提供 agent.* 命令（后端尚未接线）：无法读取 Agent 接入状态。'
        : '未注入桥接层（window.qk 不存在）：无法读取 Agent 接入状态。请通过桌面端或 Web 服务打开应用后再试。';
      if (el.agentStatusError) { el.agentStatusError.hidden = true; el.agentStatusError.textContent = ''; }
      if (el.agentStatusExtra) { el.agentStatusExtra.hidden = true; el.agentStatusExtra.textContent = ''; }
      setAgentDot('');
    } else if (!st) {
      el.agentStatusText.textContent = ag.statusError ? '状态读取失败' : '正在读取…';
      el.agentStatusHint.textContent = '正在读取 Agent 接入状态与授权范围。';
      if (el.agentStatusError) {
        el.agentStatusError.hidden = !ag.statusError;
        el.agentStatusError.textContent = ag.statusError ? '错误详情：' + ag.statusError : '';
      }
      if (el.agentStatusExtra) { el.agentStatusExtra.hidden = true; el.agentStatusExtra.textContent = ''; }
      setAgentDot(ag.statusError ? 'error' : '');
    } else {
      el.agentStatusText.textContent = agentStatusLabel(st);
      el.agentStatusHint.textContent = agentStatusHintText(st);
      if (el.agentStatusError) {
        var lastError = asText(st.lastError);
        el.agentStatusError.hidden = !lastError;
        el.agentStatusError.textContent = lastError ? '最近错误：' + lastError : '';
      }
      setAgentDot(st.running ? 'on' : (st.enabled ? 'warn' : 'off'));
    }

    if (el.agentStatusExtra) {
      var parts = [];
      if (st) {
        var transport = asText(st.transport) || 'unix-socket';
        parts.push('传输方式：' + (AGENT_TRANSPORT_LABEL[transport] || transport));
        parts.push('监听地址：' + (asText(st.endpoint) || '—'));
        if (st.running) {
          parts.push('已服务调用：' + (Number(st.callsServed) || 0) + ' 次');
          parts.push('当前连接：' + (Number(st.connections) || 0));
        }
        parts.push('凭据文件：' + (asText(st.bridgeFile) || '—'));
        parts.push('记录文件：' + (asText(st.journalFile) || '—'));
      }
      el.agentStatusExtra.hidden = !parts.length;
      el.agentStatusExtra.textContent = parts.join(' · ');
    }

    var canOperate = ready && !!st;
    var running = !!(st && st.running);
    var enabled = !!(st && st.enabled);

    if (el.agentBtnEnable) el.agentBtnEnable.disabled = !canOperate || running;
    if (el.agentBtnDisable) el.agentBtnDisable.disabled = !canOperate || !enabled;
    if (el.agentBtnRotate) el.agentBtnRotate.disabled = !canOperate || !enabled;
    if (el.agentBtnAddRemote) el.agentBtnAddRemote.disabled = !ready;
    if (el.agentBtnAddRead) el.agentBtnAddRead.disabled = !ready;
    if (el.agentBtnAddWrite) el.agentBtnAddWrite.disabled = !ready;
    if (el.agentBtnRefreshJournal) el.agentBtnRefreshJournal.disabled = !ready;
    if (el.agentBtnCopyMcp) el.agentBtnCopyMcp.disabled = !ready;
  }

  function renderAgentWriteMode() {
    if (!el.agentScopeSeg) return;
    var ag = agentOf();
    var ready = agentBridgeReady();
    var st = ag.status && typeof ag.status === 'object' ? ag.status : null;
    var mode = st ? String(st.writeMode || '') : '';
    if (mode !== 'read-only' && mode !== 'scoped-write') mode = '';
    Array.prototype.forEach.call(el.agentScopeSeg.querySelectorAll('.seg'), function (b) {
      var on = !!mode && b.dataset.agentScope === mode;
      b.classList.toggle('active', on);
      b.setAttribute('aria-checked', on ? 'true' : 'false');
      b.disabled = !ready || !st;
    });
    if (el.agentScopeHint) {
      el.agentScopeHint.textContent = AGENT_SCOPE_HINT[mode] ||
        (ready ? '写入模式决定 Agent 能否修改网盘内容；修改后立即生效。' : '未注入桥接层，无法修改授权范围。');
    }
    if (el.agentDeleteSeg) {
      var allowDelete = !!(st && st.allowDelete);
      var writable = mode === 'scoped-write';
      Array.prototype.forEach.call(el.agentDeleteSeg.querySelectorAll('.seg'), function (b) {
        var wantOn = b.dataset.agentDelete === 'on';
        var active = !!st && (wantOn ? allowDelete : !allowDelete);
        b.classList.toggle('active', active);
        b.setAttribute('aria-checked', active ? 'true' : 'false');
        b.disabled = !ready || !st || (wantOn && !writable);
      });
      if (el.agentDeleteHint) {
        if (!ready) {
          el.agentDeleteHint.textContent = '未注入桥接层，无法修改删除权限。';
        } else if (!st) {
          el.agentDeleteHint.textContent = AGENT_DELETE_HINT.off;
        } else if (!writable) {
          el.agentDeleteHint.textContent = '当前为只读模式，Agent 不能执行任何修改或删除操作。';
        } else {
          el.agentDeleteHint.textContent = allowDelete ? AGENT_DELETE_HINT.on : AGENT_DELETE_HINT.off;
        }
      }
    }
  }

  function agentEmptyHint(kind) {
    if (kind === 'remote') return '尚未授权任何网盘目录：Agent 无法访问网盘文件。可进入具体目录后点「添加当前目录」。';
    return '尚未授权本地目录：Agent 无法上传或下载到本地。';
  }

  function renderAgentList(container, entries, kind) {
    if (!container) return;
    while (container.firstChild) container.removeChild(container.firstChild);
    if (!entries.length) {
      container.appendChild(h('div', 'sethint agent-empty', agentEmptyHint(kind)));
      return;
    }
    entries.forEach(function (entry) {
      var row = h('div', 'agent-item');
      var meta = h('div', 'agent-item-meta');
      meta.appendChild(h('div', 'agent-item-title', entry.title));
      if (entry.sub) meta.appendChild(h('div', 'agent-item-sub', entry.sub));
      row.appendChild(meta);
      var btn = h('button', 'btn btn-sm btn-ghost', '移除');
      btn.type = 'button';
      btn.dataset.agentRemove = String(entry.index);
      btn.dataset.agentKind = entry.kind;
      row.appendChild(btn);
      container.appendChild(row);
    });
  }

  function renderAgentRemoteRoots() {
    var st = agentOf().status;
    var roots = st && Array.isArray(st.remoteRoots) ? st.remoteRoots : [];
    var entries = roots.map(function (raw, i) {
      var r = raw && typeof raw === 'object' ? raw : {};
      var name = asText(r.name);
      var fid = asText(r.fid);
      return {
        index: i,
        kind: 'remote',
        title: name || (fid ? '未命名目录' : '未知目录'),
        sub: 'fid：' + (firstLine(fid, 80) || '—')
      };
    });
    renderAgentList(el.agentRemoteRoots, entries, 'remote');
  }

  function renderAgentLocalRoots() {
    var st = agentOf().status;
    var read = asRootStrings(st && st.localReadRoots);
    var write = asRootStrings(st && st.localWriteRoots);
    renderAgentList(el.agentLocalReadRoots, read.map(function (p, i) {
      return { index: i, kind: 'read', title: p, sub: '只读' };
    }), 'read');
    renderAgentList(el.agentLocalWriteRoots, write.map(function (p, i) {
      return { index: i, kind: 'write', title: p, sub: '可读写' };
    }), 'write');
  }

  function renderAgentJournal() {
    if (!el.agentJournal) return;
    var ag = agentOf();
    var ready = agentBridgeReady();
    while (el.agentJournal.firstChild) el.agentJournal.removeChild(el.agentJournal.firstChild);

    if (!ready) {
      var injected = !!API.injected;
      el.agentJournal.appendChild(h('div', 'sethint agent-empty',
        injected ? 'Agent 接入命令未接线，无法读取操作记录。' : '未注入桥接层，无法读取操作记录。'));
      return;
    }
    if (ag.journalError) {
      el.agentJournal.appendChild(h('div', 'sethint agent-empty', '读取失败：' + ag.journalError));
      return;
    }
    if (!ag.loaded) {
      el.agentJournal.appendChild(h('div', 'sethint agent-empty', '正在读取…'));
      return;
    }
    var list = Array.isArray(ag.journal) ? ag.journal : [];
    if (!list.length) {
      el.agentJournal.appendChild(h('div', 'sethint agent-empty', '暂无记录'));
      return;
    }
    // 后端按时间正序返回，UI 反转后最新在最上面
    list.slice().reverse().forEach(function (entry) {
      if (!entry || typeof entry !== 'object') return;
      var row = h('div', 'agent-journal-row');
      row.appendChild(h('span', 'agent-journal-time', fmtClock(entry.ts)));
      row.appendChild(h('span', 'agent-journal-tool', asText(entry.tool) || ('配置 · ' + (asText(entry.kind) || '事件'))));
      row.appendChild(h('span', 'agent-journal-result', agentResultLabel(entry.result)));
      row.appendChild(h('span', 'agent-journal-detail', agentEntrySummary(entry)));
      el.agentJournal.appendChild(row);
    });
  }

  function renderAgentMcp() {
    if (!el.agentMcp) return;
    var ag = agentOf();
    var ready = agentBridgeReady();
    if (!ready) {
      el.agentMcp.textContent = API.injected
        ? 'Agent 接入命令未接线，无法读取 MCP 配置。'
        : '未注入桥接层，无法读取 MCP 配置。';
      return;
    }
    if (!ag.mcpText) {
      el.agentMcp.textContent = ag.mcpError ? '读取失败：' + ag.mcpError : '尚未读取配置。';
      return;
    }
    el.agentMcp.textContent = ag.mcpText;
  }

  function renderAgent() {
    if (signal.aborted) return;
    if (!el.agentStatusText) return;
    if (el.agentCard) el.agentCard.classList.toggle('agent-off', !agentBridgeReady());
    renderAgentStatus();
    renderAgentWriteMode();
    renderAgentRemoteRoots();
    renderAgentLocalRoots();
    renderAgentJournal();
    renderAgentMcp();
  }

  /* ------------------------------ 数据加载 ------------------------------ */

  async function loadAgentStatus(force) {
    var ag = agentOf();
    if (!agentBridgeReady()) { renderAgent(); return; }
    if (ag.loading && !force) return;
    ag.loading = true;
    try {
      var st = await API.agent.status();
      ag.status = st && typeof st === 'object' ? st : null;
      ag.statusError = '';
    } catch (err) {
      ag.status = null;
      ag.statusError = agentErrText(err);
    }
    ag.loading = false;
    renderAgent();
  }

  async function loadAgentJournal() {
    var ag = agentOf();
    if (!agentBridgeReady() || !API.has('agent', 'journal')) {
      ag.journal = [];
      ag.journalError = '';
      ag.loaded = true;
      renderAgentJournal();
      return;
    }
    try {
      var list = await API.agent.journal(AGENT_JOURNAL_LIMIT);
      ag.journal = Array.isArray(list) ? list : [];
      ag.journalError = '';
    } catch (err) {
      ag.journal = [];
      ag.journalError = agentErrText(err);
    }
    ag.loaded = true;
    renderAgentJournal();
  }

  async function loadAgentMcp() {
    var ag = agentOf();
    if (!agentBridgeReady() || !API.has('agent', 'mcpConfig')) {
      ag.mcpText = '';
      ag.mcpError = '';
      renderAgentMcp();
      return;
    }
    try {
      var cfg = await API.agent.mcpConfig();
      ag.mcpText = cfg === undefined || cfg === null ? '' : JSON.stringify(cfg, null, 2);
      ag.mcpError = '';
    } catch (err) {
      ag.mcpText = '';
      ag.mcpError = agentErrText(err);
    }
    renderAgentMcp();
  }

  /** 首次进入设置页时懒加载；未加载或上次失败时重新拉取。 */
  function ensureAgent() {
    if (!agentBridgeReady()) return;
    var ag = agentOf();
    if ((!ag.status && !ag.loading) || (!!ag.statusError && !ag.loading)) loadAgentStatus();
    if (!ag.loaded || ag.journalError) loadAgentJournal();
    if (!ag.mcpText || ag.mcpError) loadAgentMcp();
  }

  /* ------------------------------ 操作 ------------------------------ */

  /** 二次确认：优先走桥接层的系统确认框，缺失或失败时回落到应用内自绘确认框。 */
  function agentConfirm(opts) {
    var o = opts || {};
    if (signal.aborted) return Promise.resolve(false);
    if (API.injected && API.has('dialog', 'confirm')) {
      return API.dialog.confirm({
        operation: o.operation,
        title: o.title || '请确认',
        message: o.message || '',
        detail: o.detail || '',
        danger: !!o.danger,
        confirmText: o.confirmText || '确定'
      }).then(function (ok) { return !!ok; }, function () {
        return confirmDialog(o);
      });
    }
    return confirmDialog(o);
  }

  async function refreshAgentAsync() {
    await loadAgentStatus(true);
    await loadAgentJournal();
    await loadAgentMcp();
  }

  async function agentToggle() {
    var ag = agentOf();
    var st = ag.status;
    if (!agentBridgeReady() || !st) { toast('warn', '尚未读取到 Agent 接入状态'); return; }
    if (st.enabled) {
      var okDisable = await agentConfirm({
        operation: 'agent_disable',
        title: '停用 Agent 接入',
        message: '停用后桥接凭据立即删除，已连接的 Agent 会立即失效，需要重新配置。',
        detail: '授权范围会保留，再次启用时无需重新配置。',
        danger: true,
        confirmText: '停用'
      });
      if (!okDisable) return;
      try {
        await API.agent.disable();
        toast('info', 'Agent 接入已停用，权限立即失效');
      } catch (err) {
        reportError(err, '停用 Agent 接入失败');
      }
    } else {
      try {
        // 授权范围已保存在主进程配置里，这里不重复提交，避免用渲染层的旧快照覆盖刚改过的范围
        await API.agent.enable({});
        toast('info', 'Agent 接入已启用');
      } catch (err) {
        reportError(err, '启用 Agent 接入失败');
      }
    }
    await refreshAgentAsync();
  }

  async function agentRotate() {
    if (!agentBridgeReady()) return;
    var ok = await agentConfirm({
      operation: 'agent_rotate',
      title: '重新生成桥接凭据',
      message: '旧的桥接凭据会立即失效，已连接的 Agent 会断开，需要重新配置后才能连接。',
      detail: '正在运行的监听会重启，端点可能变化；MCP 客户端无需改动配置文件。',
      danger: true,
      confirmText: '重新生成'
    });
    if (!ok) return;
    try {
      await API.agent.rotate();
      toast('info', '桥接凭据已重新生成');
    } catch (err) {
      reportError(err, '重新生成凭据失败');
    }
    await refreshAgentAsync();
  }

  async function agentSetWriteMode(mode) {
    if (mode !== 'read-only' && mode !== 'scoped-write') return;
    if (!agentBridgeReady()) { toast('warn', '未注入桥接层，无法修改写入模式'); return; }
    var ag = agentOf();
    if (ag.status && String(ag.status.writeMode) === mode) return;
    try {
      var st = await API.agent.setScope({ writeMode: mode });
      if (st && typeof st === 'object') ag.status = st;
      ag.statusError = '';
      renderAgent();
      toast('info', '写入模式已更新为' + AGENT_WRITE_MODE_LABEL[mode]);
    } catch (err) {
      reportError(err, '设置写入模式失败');
    }
    await loadAgentStatus(true);
  }

  async function agentSetAllowDelete(allow) {
    var want = !!allow;
    if (!agentBridgeReady()) { toast('warn', '未注入桥接层，无法修改删除权限'); return; }
    var ag = agentOf();
    if (ag.status && Boolean(ag.status.allowDelete) === want) return;
    if (want) {
      if (!ag.status || String(ag.status.writeMode) !== 'scoped-write') {
        toast('warn', '请先将写入模式切换为「授权范围内可写」');
        return;
      }
      var ok = await agentConfirm({
        operation: 'agent_allow_delete',
        title: '开启 Agent 删除权限',
        message: '开启后，外部 Agent 与内置对话可在授权目录内将文件移入网盘回收站。',
        detail: '删除仍受授权目录限制并需核对文件名，且文件会进入网盘回收站（可找回）。',
        danger: true,
        confirmText: '允许移入回收站'
      });
      if (!ok) return;
    }
    try {
      var st = await API.agent.setScope({ allowDelete: want });
      if (st && typeof st === 'object') ag.status = st;
      ag.statusError = '';
      renderAgent();
      toast('info', want ? '已开启 Agent 删除权限（仅移入回收站）' : '已禁止 Agent 删除网盘文件');
    } catch (err) {
      reportError(err, '更新删除权限失败');
    }
    await loadAgentStatus(true);
    await loadAgentJournal();
  }

  async function agentAddCurrentDir() {
    if (!agentBridgeReady()) { toast('warn', '未注入桥接层，无法授权网盘目录'); return; }
    var fid = String(state.fid || '');
    if (!fid || fid === ROOT_FID) {
      toast('warn', '根目录不能被授权，请进入具体目录');
      return;
    }
    var ag = agentOf();
    var roots = ag.status && Array.isArray(ag.status.remoteRoots) ? ag.status.remoteRoots : [];
    var exists = roots.some(function (r) { return r && String(r.fid) === fid; });
    if (exists) { toast('info', '当前目录已在授权列表中'); return; }
    var next = roots.map(function (r) {
      return { fid: String((r && r.fid) || ''), name: asText(r && r.name) };
    }).filter(function (r) { return !!r.fid; });
    next.push({ fid: fid, name: currentDirName() });
    await agentScope({ remoteRoots: next }, '已授权当前目录');
  }

  async function agentPickLocalRoots(kind) {
    if (!agentBridgeReady()) { toast('warn', '未注入桥接层，无法授权本地目录'); return; }
    var picked;
    try {
      picked = await API.dialog.pickDirs();
    } catch (err) {
      reportError(err, '选择目录失败');
      return;
    }
    if (!Array.isArray(picked) || !picked.length) return;
    var ag = agentOf();
    var field = kind === 'write' ? 'localWriteRoots' : 'localReadRoots';
    var current = asRootStrings(ag.status && ag.status[field]);
    var patch = {};
    patch[field] = current.slice();
    var addedAny = false;
    picked.forEach(function (p) {
      var s = asText(p);
      if (s && patch[field].indexOf(s) < 0) {
        patch[field].push(s);
        addedAny = true;
      }
    });
    if (!addedAny) { toast('info', '该目录已在授权列表中'); return; }
    await agentScope(patch, kind === 'write' ? '已添加工作目录' : '已添加上传来源目录', { field: field, before: current, attempted: patch[field] });
  }

  /** 提交授权范围补丁：成功后就地刷新状态与记录。 */
  async function agentScope(patch, okText, verify) {
    try {
      var st = await API.agent.setScope(patch);
      var ag = agentOf();
      if (st && typeof st === 'object') ag.status = st;
      ag.statusError = '';
      renderAgent();
      if (verify && verify.field && st && Array.isArray(st[verify.field])) {
        var after = asRootStrings(st[verify.field]);
        var accepted = verify.attempted.some(function (x) {
          return verify.before.indexOf(x) < 0 && after.indexOf(x) >= 0;
        });
        if (!accepted) {
          toast('warn', '路径未生效：请确认输入的是存在的绝对路径');
        } else if (okText) {
          toast('info', okText);
        }
      } else if (okText) {
        toast('info', okText);
      }
    } catch (err) {
      reportError(err, '更新授权范围失败');
    }
    await loadAgentStatus(true);
    await loadAgentJournal();
  }

  async function agentRemoveRoot(kind, index) {
    if (!agentBridgeReady()) return;
    var ag = agentOf();
    if (!ag.status) { toast('warn', '尚未读取到授权范围'); return; }
    var patch = null;
    if (kind === 'remote') {
      var roots = Array.isArray(ag.status.remoteRoots) ? ag.status.remoteRoots : [];
      if (index < 0 || index >= roots.length) return;
      patch = { remoteRoots: roots.filter(function (r, i) { return i !== index; }) };
    } else if (kind === 'read' || kind === 'write') {
      var field = kind === 'write' ? 'localWriteRoots' : 'localReadRoots';
      var list = asRootStrings(ag.status[field]);
      if (index < 0 || index >= list.length) return;
      patch = {};
      patch[field] = list.filter(function (p, i) { return i !== index; });
    }
    if (!patch) return;
    await agentScope(patch, '已移除授权目录');
  }

  async function agentRefreshJournal() {
    if (!agentBridgeReady()) { toast('warn', '未注入桥接层，无法读取操作记录'); return; }
    await loadAgentJournal();
    toast('info', '操作记录已刷新');
  }

  async function agentCopyMcp() {
    if (!agentBridgeReady()) { toast('warn', '未注入桥接层，无法复制 MCP 配置'); return; }
    var payload = '';
    var wroteToSystemClipboard = false;
    try {
      var text = await API.agent.copyMcpConfig();
      // 兼容两种后端语义：返回配置对象/JSON 文本（Tauri 无主进程剪贴板能力），
      // 或返回 true 表示后端已直接写系统剪贴板（qck Electron 形态）。
      if (typeof text === 'string') payload = text;
      else if (text && typeof text === 'object') payload = JSON.stringify(text, null, 2);
      else if (text === true) wroteToSystemClipboard = true;
    } catch (err) {
      // 后端未提供复制命令（NO_BRIDGE）时退回渲染层剪贴板；其它错误照常上报
      var e = API.normalizeError(err, '复制 MCP 配置失败');
      if (e.code !== 'NO_BRIDGE') { reportError(e, '复制 MCP 配置失败'); return; }
    }
    if (!payload && !wroteToSystemClipboard) payload = agentOf().mcpText;
    if (payload) {
      // 后端只回配置不写剪贴板（Tauri 形态）：由渲染层写；失败则提示手动复制
      var copied = await copyTextToClipboard(payload);
      if (copied) toast('info', 'MCP 配置已复制到剪贴板');
      else toast('warn', '复制失败：请手动选中 MCP 配置文本复制', 6000);
    } else if (wroteToSystemClipboard) {
      toast('info', 'MCP 配置已复制到剪贴板');
    } else {
      toast('warn', '没有可复制的 MCP 配置');
    }
    await loadAgentMcp();
  }

  /** 兜底复制：优先浏览器剪贴板 API，失败时走原生 IPC 剪贴板。 */
  async function copyTextToClipboard(text) {
    try {
      if (globalThis.navigator && globalThis.navigator.clipboard &&
        typeof globalThis.navigator.clipboard.writeText === 'function') {
        await globalThis.navigator.clipboard.writeText(text);
        return true;
      }
    } catch (_) { /* fallback below */ }
    try {
      if (API.has('clipboard', 'writeText')) {
        var res = await API.clipboard.writeText(text);
        if (res && res.ok) return true;
      }
    } catch (_) {}
    return false;
  }

  /* ================================================================== *
   * 对话（Chat 视图）
   *
   * 设计约束（与 Agent 面板保持一致）：
   *  - 模型服务由用户自己配置，客户端不内置模型；API Key 只写不读，
   *    status() 只回 hasKey，渲染层没有任何入口能把 Key 读回来；
   *  - 工具名、文件名、摘要都来自网盘与模型，属**不可信数据**：一律 textContent 渲染；
   *  - 进度依赖 chat.onEvent 事件流（Tauri 事件通道 qk:chat-event），订阅在
   *    subscribeChannels() 里完成（先于任何 send）；
   *  - 事件流缺席时用 send() 的返回值兜底渲染，界面不会卡在"处理中"。
   * ================================================================== */

  var CHAT_HISTORY_LIMIT = 100;
  var CHAT_INPUT_MAX = 8000;      // 与主进程一致
  var CHAT_ARG_MAX = 2000;        // 展开区里 args 的显示上限（主进程已截到 400 字符）

  function chatOf() { return chatState; }

  /** 对话是否可用（桥接层已注入且提供 chat.status）。 */
  function chatBridgeReady() {
    if (signal.aborted) return false;
    return !!API.injected && API.has('chat', 'status');
  }

  /** Base URL 尾段：只显示主机名与最后一段路径，便于确认打到了哪个服务。 */
  function baseUrlTail(url) {
    var s = asText(url).replace(/^https?:\/\//i, '').replace(/\/+$/, '');
    if (!s) return '';
    var parts = s.split('/').filter(function (p) { return !!p; });
    if (!parts.length) return '';
    return parts.length > 1 ? parts[0] + '/' + parts[parts.length - 1] : parts[0];
  }

  /* ------------------------------ 渲染 ------------------------------ */

  function renderChatCard() {
    if (!el.chatCardStatus) return;
    var ag = chatOf();
    var ready = chatBridgeReady();
    var st = ready && ag.status && typeof ag.status === 'object' ? ag.status : null;
    var configured = !!(st && st.configured);

    if (el.chatCard) el.chatCard.classList.toggle('chat-off', !ready);
    if (el.chatCardStatus) {
      if (!ready) el.chatCardStatus.textContent = API.injected ? '对话命令未接线' : '未注入桥接层';
      else if (!st) el.chatCardStatus.textContent = ag.statusError ? '状态读取失败' : '正在读取…';
      else if (!configured) el.chatCardStatus.textContent = '尚未配置';
      else el.chatCardStatus.textContent = asText(st.model) + ' · ' + (baseUrlTail(st.baseUrl) || '未知服务');
    }
    if (el.chatCardDot) {
      el.chatCardDot.className = 'agent-dot' +
        (!ready || ag.statusError ? ' agent-dot-error' : (configured ? ' agent-dot-on' : ''));
    }
    if (el.chatCardHint) {
      el.chatCardHint.textContent = ready
        ? '对话由你自己填写的大模型服务提供，客户端不内置模型、不经过中间服务。'
        : (API.injected
          ? '桥接层已注入，但未提供 chat.* 命令（后端尚未接线）：无法使用对话。'
          : '未注入桥接层（window.qk 不存在）：无法使用对话。请通过桌面端或 Web 服务打开应用后再试。');
    }
    if (el.chatSummary) {
      el.chatSummary.textContent = !ready || !st
        ? ''
        : (configured
          ? '模型 ' + asText(st.model) + ' · 工具 ' + (Number(st.toolCount) || 0) + ' 个'
          : '尚未配置大模型');
    }
    // 已配置时折叠为一行状态；未配置或用户点了「设置」才展开表单
    if (el.chatConfigForm) el.chatConfigForm.hidden = !(configured ? !!ag.expanded : true);
    if (el.chatBtnSettings) el.chatBtnSettings.hidden = !configured;
    if (el.chatBtnClearConfig) el.chatBtnClearConfig.disabled = !ready || !st;
    if (el.chatApiKey) {
      el.chatApiKey.placeholder = (st && st.hasKey) ? '已保存，留空则不修改' : '粘贴你的 API Key';
    }
    if (el.chatConfigHint) {
      el.chatConfigHint.hidden = !ag.formError;
      el.chatConfigHint.textContent = ag.formError ? ag.formError : '';
    }
    if (el.chatBtnSave) el.chatBtnSave.disabled = !ready || ag.saving;
    if (el.chatBtnTest) {
      el.chatBtnTest.disabled = !ready || ag.testing || ag.sending;
      el.chatBtnTest.textContent = ag.testing ? '测试中…' : '测试连接';
    }
    if (el.chatBtnModels) {
      el.chatBtnModels.disabled = !ready || ag.loadingModels;
      el.chatBtnModels.textContent = ag.loadingModels ? '获取中…' : '获取列表';
    }
    if (el.chatBtnClear) el.chatBtnClear.disabled = !ready || ag.sending || ag.testing;
  }

  function renderChatComposer() {
    var ag = chatOf();
    var ready = chatBridgeReady();
    var st = ready && ag.status && typeof ag.status === 'object' ? ag.status : null;
    var usable = ready && !!(st && st.configured) && !ag.sending && !ag.testing;
    if (el.chatInput) el.chatInput.disabled = !usable;
    if (el.chatBtnSend) {
      el.chatBtnSend.disabled = !usable;
      el.chatBtnSend.textContent = ag.sending ? '处理中…' : '发送';
    }
    if (el.chatBtnStop) {
      var canStop = !!(ag.sending && API.has('chat', 'cancel'));
      el.chatBtnStop.hidden = !canStop;
      el.chatBtnStop.disabled = !canStop;
    }
  }

  function renderChatStatus() {
    if (!el.chatStatus) return;
    var ag = chatOf();
    var ready = chatBridgeReady();
    var st = ready && ag.status && typeof ag.status === 'object' ? ag.status : null;

    if (!ready) {
      el.chatStatus.textContent = API.injected
        ? '对话命令未接线，无法使用对话（后端尚未提供 chat.* 命令）。'
        : '未注入桥接层，无法使用对话。请通过桌面端或 Web 服务打开应用后再试。';
      return;
    }
    if (ag.phase === 'error') {
      el.chatStatus.textContent = ag.errorText || '对话失败';
      return;
    }
    // 事件先于 send() 的 Promise 落地：本轮已有结论时优先显示结论，避免停在「正在对话…」
    if (ag.phase === 'done' && ag.doneText) {
      el.chatStatus.textContent = ag.doneText;
      return;
    }
    if (ag.phase === 'busy' || ag.sending) {
      var head = ag.curRound ? ('第 ' + ag.curRound + '/' + (ag.maxRounds || ag.curRound) + ' 轮') : '正在发送…';
      el.chatStatus.textContent = ag.runningTool
        ? head + ' · 正在调用 ' + ag.runningTool
        : head + ' · 正在与模型对话…';
      return;
    }
    if (!st) {
      el.chatStatus.textContent = ag.statusError ? '状态读取失败：' + ag.statusError : '正在读取配置…';
      return;
    }
    if (!st.configured) {
      el.chatStatus.textContent = '请先配置大模型：在上方表单填好 Base URL、API Key 与模型名并保存后即可开始对话。';
      return;
    }
    el.chatStatus.textContent = asText(st.model) + ' · 工具 ' + (Number(st.toolCount) || 0) + ' 个';
  }

  function chatScrollBottom() {
    if (!el.chatMessages) return;
    try { el.chatMessages.scrollTop = el.chatMessages.scrollHeight; } catch (e) { /* 无滚动概念时忽略 */ }
  }

  /** 消息气泡骨架：返回 { wrap, body, text } 三个节点。 */
  function chatBubble(role) {
    var wrap = h('div', 'chat-msg chat-msg-' + role);
    wrap.appendChild(h('div', 'chat-msg-meta', role === 'user' ? '我' : '助手'));
    var body = h('div', 'chat-msg-body');
    var text = h('div', 'chat-msg-text');
    body.appendChild(text);
    wrap.appendChild(body);
    return { wrap: wrap, body: body, text: text };
  }

  /**
   * 单条工具调用的展示。进行中（ok === undefined）显示「正在执行 xxx…」且不可展开；
   * 结束后原地更新为 ✓/✗ + 耗时，点击展开看 args 与 summary。
   */
  function chatToolOutcome(t) {
    var raw = asText(t && (t.outcome || t.status)).toLowerCase();
    if (raw === 'skipped' || raw === 'not_executed') return 'skipped';
    if (raw === 'uncertain' || raw === 'pending') return 'uncertain';
    if (raw === 'ok' || raw === 'error') return raw;
    if (t && t.executed === false) return 'skipped';
    if (t && t.uncertain === true) return 'uncertain';
    return (t && t.ok) ? 'ok' : 'error';
  }

  function chatStoppedLabel(reason) {
    if (reason === 'max_rounds') return { short: '已达到轮次上限', sub: '已达到轮次上限，回复可能不完整' };
    if (reason === 'timeout') return { short: '本轮对话超时已中止', sub: '已达到总时长上限，回复可能不完整' };
    if (reason === 'canceled') return { short: '已手动停止', sub: '用户已中止本轮对话' };
    return { short: '已完成', sub: '' };
  }

  function updateChatToolRow(row, tool) {
    var t = tool && typeof tool === 'object' ? tool : {};
    var btn = row.querySelector('.chat-tool-toggle');
    var body = row.querySelector('.chat-tool-body');
    if (!btn || !body) return row;
    var title = asText(t.title) || asText(t.name) || '未知工具';
    var running = t.ok === undefined || t.ok === null;
    var outcome = running ? '' : chatToolOutcome(t);
    var ms = Number(t.ms);

    row.classList.toggle('chat-tool-running', running);
    row.classList.toggle('chat-tool-ok', !running && outcome === 'ok');
    row.classList.toggle('chat-tool-warn', !running && (outcome === 'skipped' || outcome === 'uncertain'));
    row.classList.toggle('chat-tool-fail', !running && outcome === 'error');
    btn.disabled = running;
    var prefix = outcome === 'ok' ? '✓ '
      : (outcome === 'skipped' ? '⊘ ' : (outcome === 'uncertain' ? '⚠ ' : '✗ '));
    var suffix = outcome === 'skipped' ? '（未执行）'
      : (outcome === 'uncertain' ? '（结果待核对）' : '');
    btn.textContent = running
      ? '正在执行 ' + title + '…'
      : prefix + title + suffix + (isFinite(ms) ? ' · ' + Math.max(0, Math.round(ms)) + ' ms' : '');

    while (body.firstChild) body.removeChild(body.firstChild);
    var args = asText(t.args);
    if (args.length > CHAT_ARG_MAX) args = args.slice(0, CHAT_ARG_MAX) + '…';
    if (args) body.appendChild(h('pre', 'chat-tool-args', args));
    var summary = asText(t.summary);
    if (summary) body.appendChild(h('div', 'chat-tool-summary', summary));
    return row;
  }

  function chatToolRow(tool) {
    var row = h('div', 'chat-tool');
    var btn = h('button', 'chat-tool-toggle');
    btn.type = 'button';
    btn.setAttribute('aria-expanded', 'false');
    var body = h('div', 'chat-tool-body');
    body.hidden = true;
    btn.addEventListener('click', function () {
      if (btn.disabled) return;
      var open = body.hidden;
      body.hidden = !open;
      btn.setAttribute('aria-expanded', open ? 'true' : 'false');
      row.classList.toggle('chat-tool-open', open);
    });
    row.appendChild(btn);
    row.appendChild(body);
    return updateChatToolRow(row, tool);
  }

  /** 历史条目 → 节点。entry 来自主进程 history()，字段可能缺失，逐项兜底。 */
  function chatEntryNode(entry) {
    var isUser = entry.role === 'user';
    var b = chatBubble(isUser ? 'user' : 'assistant');
    b.text.textContent = asText(entry.text);
    if (isUser) return b.wrap;
    if (entry.error) b.wrap.classList.add('chat-msg-error');

    var tools = Array.isArray(entry.toolCalls) ? entry.toolCalls.filter(function (t) {
      return t && typeof t === 'object';
    }) : [];
    if (tools.length) {
      var box = h('div', 'chat-tools');
      tools.forEach(function (t) {
        box.appendChild(chatToolRow({
          name: asText(t.name),
          title: asText(t.title) || asText(t.name),
          ok: !!t.ok,
          outcome: asText(t.outcome || t.status),
          executed: t.executed,
          uncertain: t.uncertain,
          ms: Number(t.ms) || 0,
          summary: asText(t.summary),
          args: asText(t.args)
        }));
      });
      b.body.appendChild(box);
    }

    var subs = [];
    if (Number(entry.rounds) > 0) subs.push(Number(entry.rounds) + ' 轮');
    if (Number(entry.ms) > 0) subs.push(Math.max(0, Math.round(Number(entry.ms))) + ' ms');
    var stopMeta = entry.stopped ? chatStoppedLabel(entry.stopped === true ? 'max_rounds' : String(entry.stopped)) : null;
    if (stopMeta && stopMeta.sub) subs.push(stopMeta.sub);
    if (subs.length) b.body.appendChild(h('div', 'chat-msg-sub', subs.join(' · ')));
    return b.wrap;
  }

  function renderChatHistory() {
    if (signal.aborted) return;
    if (!el.chatMessages) return;
    var ag = chatOf();
    while (el.chatMessages.firstChild) el.chatMessages.removeChild(el.chatMessages.firstChild);

    if (!chatBridgeReady()) {
      el.chatMessages.appendChild(h('div', 'sethint chat-empty',
        API.injected ? '对话命令未接线，无法读取对话历史。' : '未注入桥接层，无法读取对话历史。'));
      return;
    }
    if (ag.historyError) {
      el.chatMessages.appendChild(h('div', 'sethint chat-empty', '读取对话历史失败：' + ag.historyError));
      return;
    }
    if (!ag.loaded) {
      el.chatMessages.appendChild(h('div', 'sethint chat-empty', '正在读取…'));
      return;
    }
    var list = Array.isArray(ag.history) ? ag.history : [];
    if (!list.length && !ag.round) {
      el.chatMessages.appendChild(h('div', 'sethint chat-empty',
        '暂无对话。先在下方配置大模型，然后说说你想对网盘做什么。'));
      return;
    }
    var totalCount = (ag.status && Number(ag.status.historyCount)) || 0;
    var curLimit = Number(ag.historyLimit) || CHAT_HISTORY_LIMIT;
    if (totalCount > list.length || (curLimit < 500 && list.length >= curLimit)) {
      var noticeBar = h('div', 'sethint chat-history-notice');
      noticeBar.appendChild(document.createTextNode(
        '当前显示最近 ' + list.length + ' 条记录' + (totalCount > list.length ? '（共 ' + totalCount + ' 条）' : '')
      ));
      if (curLimit < 500) {
        var moreHistBtn = h('button', 'btn btn-xs btn-ghost', '加载更多历史');
        moreHistBtn.type = 'button';
        moreHistBtn.style.marginLeft = '8px';
        moreHistBtn.addEventListener('click', function () {
          ag.historyLimit = Math.min(500, curLimit + 100);
          loadChatHistory();
        });
        noticeBar.appendChild(moreHistBtn);
      }
      el.chatMessages.appendChild(noticeBar);
    }
    list.forEach(function (entry) {
      if (entry && typeof entry === 'object') el.chatMessages.appendChild(chatEntryNode(entry));
    });
    chatScrollBottom();
  }

  /* --------------------------- 实时消息 --------------------------- */

  function appendUserMessage(text) {
    if (!el.chatMessages) return;
    var empty = el.chatMessages.querySelector ? el.chatMessages.querySelector('.chat-empty') : null;
    if (empty && empty.parentNode) empty.parentNode.removeChild(empty);
    var b = chatBubble('user');
    b.text.textContent = asText(text);
    el.chatMessages.appendChild(b.wrap);
    chatScrollBottom();
  }

  /** 开一轮新的助手气泡：说明文字、工具条目都往这里追加。 */
  function chatBeginRound() {
    var ag = chatOf();
    if (!el.chatMessages) { ag.round = null; return null; }
    var empty = el.chatMessages.querySelector ? el.chatMessages.querySelector('.chat-empty') : null;
    if (empty && empty.parentNode) empty.parentNode.removeChild(empty);
    var b = chatBubble('assistant');
    b.wrap.classList.add('chat-msg-pending');
    var note = h('div', 'chat-msg-note');
    var toolBox = h('div', 'chat-tools');
    b.body.appendChild(note);
    b.body.appendChild(toolBox);
    el.chatMessages.appendChild(b.wrap);
    chatScrollBottom();
    ag.round = { bubble: b, note: note, toolBox: toolBox, tools: [], done: false };
    return ag.round;
  }

  function chatFinishRound(info) {
    var ag = chatOf();
    var round = ag.round;
    var data = info && typeof info === 'object' ? info : {};
    if (data.turnId) recordCompletedTurn(ag, data.turnId);
    ag.activeTurnId = '';
    ag.phase = 'done';
    ag.runningTool = '';
    ag.sending = false;
    var stopReason = typeof data.stopped === 'string'
      ? data.stopped
      : (data.stopped === true ? 'max_rounds' : '');
    var stopMeta = chatStoppedLabel(stopReason);
    ag.doneText = stopMeta.short
      + (Number(data.rounds) > 0 ? ' · ' + Number(data.rounds) + ' 轮' : '')
      + (Number(data.ms) > 0 ? ' · 耗时 ' + Math.max(0, Math.round(Number(data.ms))) + ' ms' : '');
    if (round) {
      round.done = true;
      round.bubble.wrap.classList.remove('chat-msg-pending');
      round.bubble.text.textContent = asText(data.reply) || '（模型没有返回内容）';
      // 事件流缺席时（只拿到 send() 的返回值）用返回值里的工具记录补齐，避免丢过程
      var calls = Array.isArray(data.toolCalls) ? data.toolCalls : [];
      if (calls.length && !round.toolBox.querySelectorAll('.chat-tool').length) {
        calls.forEach(function (c) {
          if (!c || typeof c !== 'object') return;
          round.toolBox.appendChild(chatToolRow({
            name: asText(c.name),
            title: asText(c.title) || asText(c.name),
            ok: !!c.ok,
            outcome: asText(c.outcome || c.status),
            executed: c.executed,
            uncertain: c.uncertain,
            ms: Number(c.ms) || 0,
            summary: asText(c.summary),
            args: asText(c.args)
          }));
        });
      }
      var subs = [];
      if (Number(data.rounds) > 0) subs.push(Number(data.rounds) + ' 轮');
      if (Number(data.ms) > 0) subs.push(Math.max(0, Math.round(Number(data.ms))) + ' ms');
      if (stopMeta.sub) subs.push(stopMeta.sub);
      if (subs.length) round.bubble.body.appendChild(h('div', 'chat-msg-sub', subs.join(' · ')));
      ag.round = null;
    }
    renderChatStatus();
    renderChatComposer();
    chatScrollBottom();
  }

  function chatFailRound(message, hint) {
    var ag = chatOf();
    var round = ag.round;
    var text = asText(message) || '对话失败';
    ag.phase = 'error';
    ag.runningTool = '';
    // 错误事件即本轮结束：不等待 send() 的 Promise（它随后 reject 时不会重复渲染），
    // 否则传输层卡住时按钮会永远停在「处理中…」。
    ag.sending = false;
    ag.errorText = '失败：' + text + (asText(hint) ? '（' + asText(hint) + '）' : '');
    if (round) {
      round.done = true;
      round.bubble.wrap.classList.remove('chat-msg-pending');
      round.bubble.wrap.classList.add('chat-msg-error');
      round.bubble.text.textContent = '❌ ' + text;
      ag.round = null;
    }
    renderChatStatus();
    renderChatComposer();
    chatScrollBottom();
  }

  function recordCompletedTurn(ag, turnId) {
    var tid = asText(turnId);
    if (!tid) return;
    if (!Array.isArray(ag.completedTurnIds)) ag.completedTurnIds = [];
    if (ag.completedTurnIds.indexOf(tid) >= 0) return;
    ag.completedTurnIds.push(tid);
    if (ag.completedTurnIds.length > 32) ag.completedTurnIds.shift();
  }

  function isCompletedTurn(ag, turnId) {
    var tid = asText(turnId);
    return !!(tid && Array.isArray(ag.completedTurnIds) && ag.completedTurnIds.indexOf(tid) >= 0);
  }

  /** 进度事件（Tauri 通道 qk:chat-event）。事件字段都当不可信数据处理。 */
  function handleChatEvent(ev) {
    if (!ev || typeof ev !== 'object') return;
    var ag = chatOf();
    var evTurnId = asText(ev.turnId);
    if (evTurnId && isCompletedTurn(ag, evTurnId)) return;
    if (!ag.sending && !ag.round) return;
    if (evTurnId && ag.activeTurnId && evTurnId !== ag.activeTurnId) return;
    var type = asText(ev.type);

    if (type === 'round') {
      ag.curRound = Number(ev.round) || ag.curRound;
      ag.maxRounds = Number(ev.maxRounds) || ag.maxRounds;
      if (!ag.round && ag.sending) chatBeginRound();
      ag.phase = 'busy';
      renderChatStatus();
      return;
    }

    if (type === 'assistant_note') {
      if (!ag.round && ag.sending) chatBeginRound();
      if (ag.round && asText(ev.text)) {
        ag.round.note.appendChild(h('div', 'chat-note-line', asText(ev.text)));
        chatScrollBottom();
      }
      return;
    }

    if (type === 'tool_start') {
      if (!ag.round && ag.sending) chatBeginRound();
      if (!ag.round) return;
      var name = asText(ev.name);
      var title = asText(ev.title) || name;
      var row = chatToolRow({ name: name, title: title, args: asText(ev.args) });
      ag.round.toolBox.appendChild(row);
      ag.round.tools.push({ name: name, row: row });
      ag.runningTool = title || name;
      ag.phase = 'busy';
      renderChatStatus();
      chatScrollBottom();
      return;
    }

    if (type === 'tool_end') {
      var endedName = asText(ev.name);
      var record = {
        name: endedName,
        title: asText(ev.title) || endedName,
        ok: !!ev.ok,
        outcome: asText(ev.outcome || ev.status),
        executed: ev.executed,
        uncertain: ev.uncertain,
        ms: Number(ev.ms) || 0,
        summary: asText(ev.summary),
        args: asText(ev.args)
      };
      if (ag.round) {
        var target = null;
        for (var i = 0; i < ag.round.tools.length; i += 1) {
          var item = ag.round.tools[i];
          if (item.name === endedName && item.row.classList.contains('chat-tool-running')) { target = item; break; }
        }
        // 工具一条一条串行执行：正常情况下总能配对到刚才那条 tool_start，原地更新即可
        if (target) updateChatToolRow(target.row, record);
        else ag.round.toolBox.appendChild(chatToolRow(record));
      }
      ag.runningTool = '';
      renderChatStatus();
      chatScrollBottom();
      return;
    }

    if (type === 'done') {
      chatFinishRound({
        turnId: evTurnId,
        reply: asText(ev.reply),
        rounds: Number(ev.rounds) || 0,
        ms: Number(ev.ms) || 0,
        stopped: ev.stopped || '',
        toolCalls: Array.isArray(ev.toolCalls) ? ev.toolCalls : []
      });
      return;
    }

    if (type === 'error') {
      if (evTurnId) recordCompletedTurn(ag, evTurnId);
      ag.activeTurnId = '';
      chatFailRound(asText(ev.message), asText(ev.hint));
    }
  }

  /* ------------------------------ 数据加载 ------------------------------ */

  /** 从服务端状态回填 Base URL 与模型名（force=false 时不覆盖用户正在编辑的输入）。 */
  function prefillChatForm(force) {
    var ag = chatOf();
    var st = ag.status && typeof ag.status === 'object' ? ag.status : null;
    if (!st) return;
    if (el.chatBaseUrl && (force || !String(el.chatBaseUrl.value || '').trim())) {
      el.chatBaseUrl.value = asText(st.baseUrl);
    }
    if (el.chatModel && (force || !String(el.chatModel.value || '').trim())) {
      el.chatModel.value = asText(st.model);
    }
  }

  async function loadChatStatus(force) {
    var ag = chatOf();
    if (!chatBridgeReady()) { renderChat(); return; }
    if (ag.loading && !force) return;
    ag.loading = true;
    try {
      var st = await API.chat.status();
      ag.status = st && typeof st === 'object' ? st : null;
      ag.statusError = '';
    } catch (err) {
      ag.status = null;
      ag.statusError = agentErrText(err);
    }
    ag.loading = false;
    prefillChatForm(false);
    renderChat();
  }

  async function loadChatHistory() {
    var ag = chatOf();
    if (!chatBridgeReady() || !API.has('chat', 'history')) {
      ag.history = [];
      ag.historyError = '';
      ag.loaded = true;
      renderChatHistory();
      return;
    }
    try {
      var list = await API.chat.history(ag.historyLimit || CHAT_HISTORY_LIMIT);
      ag.history = Array.isArray(list) ? list : [];
      ag.historyError = '';
    } catch (err) {
      ag.history = [];
      ag.historyError = agentErrText(err);
    }
    ag.loaded = true;
    renderChatHistory();
  }

  /** 进入对话视图时懒加载；配置每次进入都重读，避免显示过期状态。 */
  function ensureChat() {
    if (!chatBridgeReady()) { renderChat(); renderChatHistory(); return; }
    if (!offChat) offChat = API.chat.onEvent(handleChatEvent);
    var ag = chatOf();
    // 每次都重读配置：配置可能被其它入口改变（例如外部脚本经桥接调用 saveConfig），
    // 只做一次懒加载会让面板长期显示过期状态（与设置页 Agent 面板的处理一致）。
    // loadChatStatus 自带并发保护（ag.loading），重复调用安全。
    loadChatStatus();
    // 历史只在首次或上次失败时拉取：发送中重新渲染会丢掉正在进行的这一轮
    if ((!ag.loaded || ag.historyError) && !ag.sending) loadChatHistory();
  }

  function renderChat() {
    if (signal.aborted) return;
    renderChatCard();
    renderChatComposer();
    renderChatStatus();
  }

  /* ------------------------------ 操作 ------------------------------ */

  function chatAutoGrow() {
    if (!el.chatInput) return;
    var lines = String(el.chatInput.value || '').split('\n').length;
    el.chatInput.setAttribute('rows', String(Math.max(2, Math.min(4, lines))));
  }

  function mergeChatStatus(st) {
    if (!st || typeof st !== 'object') return null;
    var prev = chatOf().status;
    var base = prev && typeof prev === 'object'
      ? { toolCount: prev.toolCount, maxRounds: prev.maxRounds, scope: prev.scope, historyCount: prev.historyCount }
      : {};
    return Object.assign({}, base, st);
  }

  function readChatFormDraft() {
    var draft = {};
    var url = el.chatBaseUrl ? String(el.chatBaseUrl.value || '').trim() : '';
    var model = el.chatModel ? String(el.chatModel.value || '').trim() : '';
    var key = el.chatApiKey ? String(el.chatApiKey.value || '').trim() : '';
    if (url) draft.baseUrl = url;
    if (model) draft.model = model;
    if (key) draft.apiKey = key;
    return draft;
  }

  async function chatSaveConfig() {
    var ag = chatOf();
    if (!chatBridgeReady()) { toast('warn', '未注入桥接层，无法保存对话配置'); return; }
    var patch = {
      baseUrl: el.chatBaseUrl ? String(el.chatBaseUrl.value || '').trim() : '',
      model: el.chatModel ? String(el.chatModel.value || '').trim() : ''
    };
    // 留空 = 保留原 Key（主进程约定：apiKey 省略或空字符串都表示不修改）
    var key = el.chatApiKey ? String(el.chatApiKey.value || '').trim() : '';
    if (key) patch.apiKey = key;

    ag.saving = true;
    renderChatCard();
    try {
      var st = await API.chat.saveConfig(patch);
      ag.status = mergeChatStatus(st);
      ag.statusError = '';
      ag.formError = '';
      ag.expanded = false;
      if (el.chatApiKey) el.chatApiKey.value = '';
      toast('info', '大模型配置已保存');
      loadChatStatus();
    } catch (err) {
      var e = API.normalizeError(err, '保存配置失败');
      ag.formError = '保存失败：' + asText(e.message) + (asText(e.hint) ? '（' + asText(e.hint) + '）' : '');
    }
    ag.saving = false;
    ag.phase = 'idle';
    ag.doneText = '';
    renderChat();
  }

  async function chatTest() {
    var ag = chatOf();
    if (!chatBridgeReady()) { toast('warn', '未注入桥接层，无法测试连接'); return; }
    if (ag.sending || ag.testing) return;
    ag.testing = true;
    ag.formError = '';
    renderChatCard();
    renderChatComposer();
    try {
      var r = await API.chat.test(readChatFormDraft());
      var model = asText(r && r.model) || '模型';
      var reply = asText(r && r.reply);
      ag.formError = '';
      toast('info', '连接成功：' + model + (reply ? ' · ' + firstLine(reply, 40) : ''), 6000);
    } catch (err) {
      var e = API.normalizeError(err, '测试连接失败');
      ag.formError = '测试连接失败：' + asText(e.message) + (asText(e.hint) ? '（' + asText(e.hint) + '）' : '');
    }
    ag.testing = false;
    renderChatCard();
    renderChatComposer();
  }

  async function chatClear() {
    var ag = chatOf();
    if (!chatBridgeReady()) { toast('warn', '未注入桥接层，无法清空对话'); return; }
    if (ag.sending) { toast('warn', '正在处理中，请等这一轮结束'); return; }
    try {
      await API.chat.clear();
      ag.history = [];
      ag.historyError = '';
      ag.loaded = true;
      ag.phase = 'idle';
      ag.doneText = '';
      ag.errorText = '';
      ag.round = null;
      renderChatHistory();
      renderChatStatus();
      toast('info', '对话已清空');
    } catch (err) {
      reportError(err, '清空对话失败');
    }
  }

  async function chatClearConfig() {
    var ag = chatOf();
    if (!chatBridgeReady()) { toast('warn', '未注入桥接层，无法清除配置'); return; }
    if (ag.sending) { toast('warn', '正在处理中，请等这一轮结束'); return; }
    var ok = await agentConfirm({
      operation: 'chat_clear',
      title: '清除大模型配置',
      message: '将删除 Base URL、模型名以及本机加密存储中的 API Key。',
      detail: '对话历史不受影响；清除后需要重新填写才能继续对话。',
      danger: true,
      confirmText: '清除'
    });
    if (!ok) return;
    try {
      var st = await API.chat.clearConfig();
      ag.status = mergeChatStatus(st);
      ag.modelOptions = [];
      renderChatModelList();
      ag.statusError = '';
      ag.expanded = true;
      ag.formError = '';
      ag.phase = 'idle';
      ag.doneText = '';
      if (el.chatBaseUrl) el.chatBaseUrl.value = '';
      if (el.chatApiKey) el.chatApiKey.value = '';
      if (el.chatModel) el.chatModel.value = '';
      toast('info', '大模型配置已清除');
      loadChatStatus();
    } catch (err) {
      reportError(err, '清除配置失败');
    }
    renderChat();
  }

  /** 拉取模型列表并填充下拉（datalist），支持未保存草稿预览。 */
  async function chatFetchModels() {
    var ag = chatOf();
    if (!chatBridgeReady() || !API.has('chat', 'models')) { toast('warn', '未注入桥接层，无法获取模型列表'); return; }
    ag.loadingModels = true;
    ag.formError = '';
    renderChatCard();
    try {
      var r = await API.chat.models(readChatFormDraft());
      var models = r && Array.isArray(r.models) ? r.models : [];
      ag.modelOptions = models;
      renderChatModelList();
      toast('info', '已获取 ' + models.length + ' 个模型，点击模型输入框即可选择', 5000);
    } catch (err) {
      var e = API.normalizeError(err, '获取模型列表失败');
      ag.formError = '获取模型列表失败：' + asText(e.message) + (asText(e.hint) ? '（' + asText(e.hint) + '）' : '');
      renderChatCard();
    } finally {
      ag.loadingModels = false;
      renderChatCard();
    }
  }

  /** 把模型列表填进 datalist（保持已输入的值不被覆盖）。 */
  function renderChatModelList() {
    var ag = chatOf();
    var dl = el.chatModelList;
    if (!dl) return;
    while (dl.firstChild) dl.removeChild(dl.firstChild);
    var models = Array.isArray(ag.modelOptions) ? ag.modelOptions : [];
    models.forEach(function (m) {
      var opt = document.createElement('option');
      opt.value = String(m);
      dl.appendChild(opt);
    });
  }

  function chatToggleConfig() {
    var ag = chatOf();
    ag.expanded = !ag.expanded;
    if (ag.expanded) {
      ag.formError = '';
      prefillChatForm(true);
    }
    renderChatCard();
  }

  async function chatCancel() {
    var ag = chatOf();
    if (!ag.sending || !API.has('chat', 'cancel')) return;
    try {
      await API.chat.cancel();
    } catch (err) {
      reportError(err, '停止对话失败');
    }
  }

  async function chatSend() {
    var ag = chatOf();
    if (ag.sending || ag.testing) return;
    var ready = chatBridgeReady();
    var st = ready && ag.status && typeof ag.status === 'object' ? ag.status : null;
    if (!ready || !st || !st.configured) {
      renderChatStatus();
      toast('warn', '请先配置大模型（Base URL、API Key 与模型名）');
      return;
    }
    var text = el.chatInput ? String(el.chatInput.value || '').trim() : '';
    if (!text) { toast('warn', '消息不能为空'); return; }
    if (text.length > CHAT_INPUT_MAX) { toast('warn', '单条消息过长（上限 8000 字）'); return; }

    var empty = el.chatMessages && el.chatMessages.querySelector ? el.chatMessages.querySelector('.chat-empty') : null;
    if (empty && empty.parentNode) empty.parentNode.removeChild(empty);
    var userBubble = el.chatMessages ? chatBubble('user') : null;
    if (userBubble) {
      userBubble.text.textContent = asText(text);
      el.chatMessages.appendChild(userBubble.wrap);
      chatScrollBottom();
    }
    if (el.chatInput) { el.chatInput.value = ''; chatAutoGrow(); }

    ag.sending = true;
    ag.phase = 'busy';
    ag.curRound = 0;
    ag.maxRounds = Number(st.maxRounds) || 0;
    ag.runningTool = '';
    ag.errorText = '';
    ag.doneText = '';
    ag.activeTurnId = '';
    chatBeginRound();
    renderChatCard();
    renderChatComposer();
    renderChatStatus();

    var result = null;
    try {
      result = await API.chat.send(text);
    } catch (err) {
      var e = API.normalizeError(err, '发送失败');
      ag.sending = false;
      ag.activeTurnId = '';
      if (el.chatInput && !String(el.chatInput.value || '').trim()) {
        el.chatInput.value = text;
        chatAutoGrow();
      }
      renderChatCard();
      if (e.code === 'CONFLICT') {
        if (userBubble && userBubble.wrap && userBubble.wrap.parentNode) {
          userBubble.wrap.parentNode.removeChild(userBubble.wrap);
        }
        if (ag.round && ag.round.bubble && ag.round.bubble.wrap && ag.round.bubble.wrap.parentNode) {
          ag.round.bubble.wrap.parentNode.removeChild(ag.round.bubble.wrap);
        }
        ag.round = null;
        ag.phase = 'idle';
        toast('warn', e.message || '当前正有测试连接或对话请求进行中，请稍后再试');
        renderChatStatus();
      } else if (ag.round) {
        chatFailRound(e.message, asText(e.hint) || asText(e.code));
      } else if (ag.phase !== 'error') {
        ag.phase = 'error';
        ag.errorText = '失败：' + asText(e.message) + (asText(e.hint) ? '（' + asText(e.hint) + '）' : '');
        renderChatStatus();
      }
      renderChatComposer();
      return;
    }

    ag.sending = false;
    if (result && result.turnId) recordCompletedTurn(ag, result.turnId);
    ag.activeTurnId = '';
    // 正常路径由 done 事件渲染并清空 ag.round；事件流缺席时用返回值兜底
    if (ag.round) {
      chatFinishRound({
        turnId: result && result.turnId,
        reply: result && asText(result.reply),
        rounds: result ? Number(result.rounds) || 0 : 0,
        ms: result ? Number(result.ms) || 0 : 0,
        stopped: (result && result.stopped) || '',
        toolCalls: result && Array.isArray(result.toolCalls) ? result.toolCalls : []
      });
    }
    renderChatCard();
    renderChatComposer();
    chatScrollBottom();
  }

  var removeAgent = mount('agent-template');
  var removeChat = mount('chat-template');
  cacheElements();
  bindEvents();
  state.agent = agentState;
  state.chat = chatState;
  renderAgent();
  renderChat();

  function resetChat() {
    var cg = chatOf();
    cg.history = [];
    cg.historyError = '';
    cg.loaded = true;
    cg.sending = false;
    cg.round = null;
    cg.phase = 'idle';
    cg.curRound = 0;
    cg.runningTool = '';
    cg.errorText = '';
    cg.doneText = '';
    renderChat();
    renderChatHistory();
  }

  function dispose() {
    if (offChat) offChat();
    offChat = null;
    if (el.chatApiKey) el.chatApiKey.value = '';
    if (el.chatInput) el.chatInput.value = '';
    removeAgent();
    removeChat();
    state.agent = null;
    state.chat = null;
  }

  return {
    ensureAgent: ensureAgent,
    ensureChat: ensureChat,
    resetChat: resetChat,
    renderAgent: renderAgent,
    dispose: dispose
  };
};
