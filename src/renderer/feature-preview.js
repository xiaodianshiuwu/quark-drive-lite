'use strict';

// One player per view. Loaded only when an enabled file is opened.
window.QDLFeatureFactories.preview = function (ctx, signal) {
  const { h, recordDiag, API, state, loadPage, previewKey, openOverlay, downloadItems, fmtSize, icon, memberLabel } = ctx;
  const web = API.runtime === 'web';
  let current, script;
  // convertFileSrc encodes its entire input, including slashes. Keep the page
  // number outside the opaque ticket so the native protocol sees two segments.
  const mediaUrl = ticket => web ? '/api/preview/' + ticket : window.__TAURI__.core.convertFileSrc(ticket, 'qdl-media');
  function hlsLibrary() {
    if (window.Hls) return Promise.resolve(window.Hls);
    if (!script) script = new Promise((resolve, reject) => {
      const el = document.createElement('script');
      el.src = 'hls.light.min.js';
      el.onload = () => { el.remove(); resolve(window.Hls); };
      el.onerror = () => { el.remove(); script = null; reject(new Error('无法加载播放器')); };
      document.head.appendChild(el);
    });
    return script;
  }

  // Web fetches same-origin chunks. Desktop WebViews have no local HTTP listener.
  function localLoader(Hls, ticket) {
    return class extends Hls.DefaultConfig.loader {
      load(context, config, callbacks) {
        const path = new URL(context.url).pathname.split('/').pop();
        if (!/^(?:play\.m3u8|\d+)$/.test(path)) { callbacks.onError({ code: 400, text: '无效片段' }, context, null, this.stats); return; }
        const stats = this.stats;
        this.context = context;
        stats.loading.start = performance.now();
        window.__TAURI__.core.invoke('preview_bytes', { id: ticket + '/' + path }).then(buf => {
          if (stats.aborted) return;
          const bytes = new Uint8Array(buf);
          stats.loading.first = stats.loading.end = performance.now();
          stats.loaded = stats.total = bytes.length;
          const data = context.responseType === 'arraybuffer' ? bytes.buffer : new TextDecoder().decode(bytes);
          callbacks.onSuccess({ url: context.url, data, code: 200 }, stats, context, null);
        }, () => {
          if (!stats.aborted) callbacks.onError({ code: 502, text: '片段读取失败' }, context, null, stats);
        });
      }
      abort() { this.stats.aborted = true; }
      destroy() { this.abort(); }
    };
  }

  function parseCaptions(encoded) {
    const bytes = Uint8Array.from(atob(encoded), c => c.charCodeAt(0));
    let raw;
    if (bytes[0] === 255 && bytes[1] === 254) raw = new TextDecoder('utf-16le').decode(bytes);
    else if (bytes[0] === 254 && bytes[1] === 255) raw = new TextDecoder('utf-16be').decode(bytes);
    else {
      try { raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
      catch (_) { raw = new TextDecoder('gb18030').decode(bytes); }
    }
    const result = [];
    const toSec = t => t.replace(',', '.').split(':').reduce((a, n) => a * 60 + Number(n), 0);
    for (const part of raw.replace(/\r\n?/g, '\n').split(/\n[ \t]*\n/)) {
      const lines = part.trim().split('\n');
      const i = lines.findIndex(s => s.includes('-->'));
      if (i < 0) continue;
      const time = lines[i].match(/^\s*((?:\d{1,3}:)?\d\d:\d\d[.,]\d{1,3})\s+-->\s+((?:\d{1,3}:)?\d\d:\d\d[.,]\d{1,3})/);
      if (!time) continue;
      const start = toSec(time[1]), end = toSec(time[2]);
      const body = lines.slice(i + 1).join('\n').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
      if (end > start && body) result.push({ start, end, body });
      if (result.length > 10000) throw new Error('字幕超过 10000 条，请选择较短的文件。');
    }
    if (!result.length) throw new Error('没有可用的 SRT 或 VTT 字幕。');
    return result;
  }
  function release(ticket) {
    if (ticket) API.preview.close({ ticket }).catch(() => {});
  }
  function open(item, key) {
    if (signal.aborted) return;
    if (current) current.close();
    openOverlay(ui => {
      const deps = key === 'mediaPlayback' ? ['resumePlayback', 'continuousPlay', 'externalSubtitles'] : key === 'imagePreview' ? ['imageGallery'] : [];
      current = { key, close: ui.close, deps: deps.filter(k => state.settings[k]) };
      let serial = 0, ticket, cancelLoad, player, media, zoom = 1, retryBudget = 1, rate = 1, resumeAt = 0, currentQuality = '';
      const pane = ui.panel;
      pane.classList.add('viewer');
      pane.tabIndex = -1;
      pane.dataset.autofocus = '1';
      pane.setAttribute('aria-label', item.name);
      const bar = h('div', 'viewer-bar');
      const title = h('div', 'viewer-title', item.name);
      title.title = item.name;
      const tools = h('div', 'viewer-options');
      const stage = h('div', 'viewer-stage');
      const status = h('div', 'viewer-note');
      status.setAttribute('role', 'status');
      const foot = h('div', 'viewer-footer');
      const selector = h('select', 'input viewer-quality');
      selector.setAttribute('aria-label', '播放画质');
      selector.hidden = true;
      function button(parent, label, click, glyph) {
        const b = h('button', 'btn btn-sm', glyph ? null : label);
        b.type = 'button';
        b.title = label;
        b.setAttribute('aria-label', label);
        if (glyph) b.appendChild(icon(glyph));
        b.addEventListener('click', click);
        parent.appendChild(b);
        return b;
      }
      bar.append(title, tools, selector);
      button(bar, '下载原文件', () => { ui.close(); downloadItems([item]); }, 'download');
      button(bar, '关闭', () => ui.close(), 'close');
      foot.append(status);
      const retry = button(foot, '重新加载', () => { recordDiag('info', 'preview', 'PREVIEW_RETRY'); retryBudget = 1; load(currentQuality, resumeAt); });
      pane.append(bar, stage, foot);
      let cleanup = [], scope = '', lastSaved = -1, subtitles = null, offset = 0, moving = false;
      let version = [item.updatedAt || 0, item.size || 0, item.sha256 || ''].join('.');
      let fid = String(item.fid);
      const folder = state.fid;
      const isTopOverlay = () => {
        const root = ui.wrap && ui.wrap.parentNode;
        if (!root) return false;
        const active = Array.prototype.slice.call(root.children).filter(n => n && n.classList && !n.classList.contains('overlay-out'));
        return active.length > 0 && active[active.length - 1] === ui.wrap;
      };
      const inFolder = () => state.mode === 'browse' && folder === state.fid && state.items.some(it => String(it.fid) === fid);
      function remember(ended, fallbackSeconds) {
        if (!scope || !state.settings.resumePlayback || !state.settings.mediaPlayback) return;
        let seconds;
        if (ended) {
          seconds = 0;
        } else if (media && media.readyState) {
          seconds = media.ended ? 0 : Math.floor(media.currentTime);
        } else if (typeof fallbackSeconds === 'number' && Number.isFinite(fallbackSeconds) && fallbackSeconds > 0) {
          seconds = Math.floor(fallbackSeconds);
        } else {
          return;
        }
        if (!Number.isFinite(seconds) || seconds === lastSaved || (!ended && seconds < 1 && lastSaved < 0)) return;
        lastSaved = seconds;
        API.fs.library({ action: 'saveProgress', fid, version, seconds, scope }).catch(() => { lastSaved = -1; });
      }
      function switchItem(other) {
        remember(false, resumeAt);
        item = other;
        fid = String(item.fid);
        version = [item.updatedAt || 0, item.size || 0, item.sha256 || ''].join('.');
        title.textContent = item.name;
        title.title = item.name;
        pane.setAttribute('aria-label', item.name);
        lastSaved = -1;
        subtitles = null;
        offset = 0;
        currentQuality = '';
        retryBudget = 1;
        resumeAt = 0;
        load('', 0, false);
      }
      function navigation(valid, image) {
        if (!inFolder() || !state.settings[image ? 'imageGallery' : 'continuousPlay']) return;
        const audio = it => /\.(mp3|wav|flac|ogg|oga|aac|m4a)$/i.test(it.name);
        async function step(delta) {
          if (moving || !valid()) return;
          moving = true;
          try {
            let from = state.items.findIndex(it => String(it.fid) === fid) + delta;
            while (valid() && inFolder()) {
              for (let i = from; i >= 0 && i < state.items.length; i += delta) {
                const other = state.items[i];
                if (previewKey(other) === key && (image || audio(item) === audio(other))) {
                  if (image) {
                    ui.close();
                    open(other, key);
                  } else {
                    switchItem(other);
                  }
                  return;
                }
              }
              if (delta < 0 || !state.hasMore) {
                status.textContent = delta > 0 ? '已是本目录最后一项' : '已是本目录第一项';
                return;
              }
              from = state.items.length;
              const before = state.page;
              if (!await loadPage({ reset: false }) || state.page <= before) {
                if (valid()) status.textContent = '下一页尚未就绪，请稍后重试';
                return;
              }
            }
          } finally { moving = false; }
        }
        button(tools, image ? '上一张' : '上一集', () => step(-1));
        button(tools, image ? '下一张' : '下一集', () => step(1));
        if (image) {
          const arrows = e => {
            if (e.altKey || e.metaKey || e.ctrlKey || !valid() || !isTopOverlay()) return;
            const tag = e.target && e.target.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (e.target && e.target.isContentEditable)) return;
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
              e.preventDefault(); e.stopPropagation(); step(e.key === 'ArrowLeft' ? -1 : 1);
            }
          };
          document.addEventListener('keydown', arrows, true);
          cleanup.push(() => document.removeEventListener('keydown', arrows, true));
        } else media.onended = () => { remember(true); step(1); };
      }

      function subtitleTools(valid) {
        if (!state.settings.externalSubtitles || !media.addTextTrack || !window.VTTCue) return;
        let track, row, ticketNo = 0;
        function apply() {
          if (!valid()) return;
          if (!track && subtitles) track = media.addTextTrack('subtitles', '外挂字幕', 'zh');
          if (!track) return;
          track.mode = 'hidden';
          while (track.cues && track.cues.length) track.removeCue(track.cues[0]);
          if (!subtitles) { track.mode = 'disabled'; return; }
          for (const cue of subtitles.cues) {
            if (cue.end + offset > 0) track.addCue(new window.VTTCue(Math.max(0, cue.start + offset), cue.end + offset, cue.body));
          }
          track.mode = 'showing';
        }
        apply();
        const toggle = button(tools, subtitles ? '字幕 ✓' : '字幕', () => {
          if (row) { row.remove(); row = null; ticketNo++; return; }
          row = h('div', 'lib-actions subtitle-tools');
          foot.append(row);
          const options = h('select', 'input');
          options.setAttribute('aria-label', '选择字幕');
          const input = h('input', 'input');
          input.placeholder = '全盘搜字幕';
          input.setAttribute('aria-label', input.placeholder);
          const adjust = h('input', 'input');
          adjust.type = 'number'; adjust.min = '-600'; adjust.max = '600'; adjust.step = '0.5'; adjust.value = offset;
          adjust.setAttribute('aria-label', '字幕偏移秒数');
          adjust.onchange = () => { offset = Math.max(-600, Math.min(600, Number(adjust.value) || 0)); adjust.value = offset; apply(); };
          const original = item.name.replace(/\.[^.]+$/, '').toLowerCase();
          function show(rows) {
            options.replaceChildren();
            const choices = rows.filter(it => !it.dir && /\.(srt|vtt)$/i.test(it.name));
            choices.sort((a, b) => Number(b.name.toLowerCase().startsWith(original)) - Number(a.name.toLowerCase().startsWith(original)));
            const first = h('option', null, choices.length ? '选择字幕' : '未找到字幕');
            first.value = '';
            options.append(first);
            for (const it of choices) {
              const opt = h('option', null, it.name); opt.value = it.fid; options.append(opt);
            }
            options.onchange = async () => {
              const it = choices.find(v => String(v.fid) === options.value);
              const n = ++ticketNo;
              if (!it) return;
              try {
                const reply = await API.preview.open({ fid: String(it.fid), name: it.name, size: it.size, subtitle: true });
                if (!valid() || n !== ticketNo) return;
                const cues = parseCaptions(reply.encoded);
                subtitles = { cues, name: it.name };
                apply();
                toggle.textContent = '字幕 ✓';
                status.textContent = '已载入 ' + cues.length + ' 条字幕';
              } catch (e) { if (valid() && n === ticketNo) status.textContent = e.message || '字幕无法读取'; }
            };
          }
          show(inFolder() ? state.items : []);
          row.append(options, input);
          const search = button(row, '搜索', async () => {
            const keyword = input.value.trim();
            if (!keyword) return;
            const n = ++ticketNo;
            try {
              const result = await API.fs.search({ keyword, page: 1, size: 100 });
              if (n === ticketNo && valid()) show(result.list);
            } catch (e) { if (valid() && n === ticketNo) status.textContent = e.message; }
          });
          input.onkeydown = e => { if (e.key === 'Enter' && !e.isComposing) search.click(); };
          row.append(h('span', null, '偏移（秒）'), adjust);
          button(row, '关闭字幕', () => { ticketNo++; subtitles = null; apply(); toggle.textContent = '字幕'; row.remove(); row = null; });
        });
        cleanup.push(() => { if (row) row.remove(); ticketNo++; });
      }
      function documentViewer(res, valid, failed, onReady) {
        stage.classList.add('viewer-doc');
        let page = 0;
        const prev = button(tools, '上一页', () => show(page - 1));
        const count = h('span', 'muted');
        tools.append(count);
        const next = button(tools, '下一页', () => show(page + 1));
        button(tools, '缩放', () => { if (media) media.style.width = media.style.width ? '' : '150%'; });
        status.textContent = res.pending ? '云端仍在转换，可重新加载以获取更多页面。' : '按需查看官方预览页，最多 50 页。';
        retry.hidden = !res.pending;
        function show(index) {
          if (index < 0 || index >= res.pages || !valid()) return;
          page = index;
          if (media) media.onerror = null;
          const img = h('img');
          media = img;
          img.alt = '第 ' + (page + 1) + ' 页';
          img.onload = () => { if (valid() && img === media) onReady(); };
          img.onerror = () => { if (valid() && img === media) failed('此页读取失败，请重新加载。', 'page'); };
          img.src = mediaUrl(ticket) + '/' + page;
          stage.replaceChildren(img);
          stage.scrollTop = 0;
          count.textContent = (page + 1) + ' / ' + res.pages;
          prev.disabled = page === 0;
          next.disabled = page === res.pages - 1;
        }
        show(0);
      }
      function clear() {
        cleanup.splice(0).forEach(fn => fn());
        stage.scrollTop = 0;
        if (media) media.onerror = media.onwaiting = media.onplaying = media.onloadeddata = media.onload = media.onpause = media.onended = null;
        if (player) { const old = player; player = null; old.destroy(); }
        if (media) {
          media.onerror = null;
          media.onloadedmetadata = null;
          if (media.pause) media.pause();
          media.removeAttribute('src');
          if (media.load) media.load();
          media.remove();
          media = null;
        }
        release(ticket); ticket = null;
        stage.replaceChildren(); tools.replaceChildren();
      }
      ui.setResolve(() => {
        if (cancelLoad) cancelLoad();
        remember(false, resumeAt);
        serial++;
        clear();
        if (current && current.close === ui.close) current = null;
      });
      selector.onchange = () => {
        remember(false, resumeAt);
        currentQuality = selector.value;
        retryBudget = 1;
        load(currentQuality, media ? media.currentTime : resumeAt, media && media.paused);
      };
      async function load(quality, pos, paused) {
        if (signal.aborted) return;
        zoom = 1;
        resumeAt = pos || 0;
        const seq = ++serial;
        const started = Date.now();
        let ready = false, waiting = 0, stalls = 0;
        const mediaType = key === 'mediaPlayback'
          ? (/\.(mp3|wav|flac|ogg|oga|aac|m4a)$/i.test(item.name) ? 'audio' : 'video')
          : key === 'imagePreview' ? 'image' : key === 'textPreview' ? 'text' : 'document';
        function measure(code, level = 'info', since = started, reason) {
          if (valid()) recordDiag(level, 'preview', code, '', {
            durationMs: Math.max(0, Date.now() - since),
            meta: { mediaType, previewReason: reason, ticketIssued: !!ticket }
          });
        }
        let slowTimer;
        function first(code) {
          if (!valid()) return;
          clearTimeout(slowTimer);
          if (!ready) measure(code);
          if (!ready && valid() && status.textContent.startsWith('载入时间较长')) {
            status.textContent = fmtSize(item.size);
            retry.hidden = true;
          }
          ready = true;
        }
        const valid = () => seq === serial && !signal.aborted;
        clear();
        cancelLoad = () => { if (!ready) measure('PREVIEW_CLOSED_EARLY'); };
        retry.hidden = true;
        selector.hidden = true;
        selector.replaceChildren();
        status.textContent = '正在获取文件…';
        slowTimer = setTimeout(() => {
          if (!valid() || ready) return;
          measure('PREVIEW_START_SLOW', 'warn', started, 'slow');
          status.textContent = '载入时间较长，可继续等待或重新加载。';
          retry.hidden = false;
        }, 8000);
        cleanup.push(() => clearTimeout(slowTimer));
        selector.disabled = true;
        stage.appendChild(h('span', 'viewer-wait', '载入中'));
        function failed(message, reason = 'other') {
          if (!valid()) return;
          measure(ready ? 'PREVIEW_INTERRUPTED' : 'PREVIEW_OPEN_FAILED', 'warn', started, reason);
          if (media && media.currentTime) resumeAt = media.currentTime;
          remember(false, resumeAt);
          serial++;
          status.textContent = message || '无法播放此格式，可重试或下载原文件。';
          retry.hidden = false;
          clear();
          stage.replaceChildren(h('span', 'viewer-wait', '暂时无法预览'));
        }
        try {
          // Start loading the bundled decoder while the first video manifest is requested.
          const decoder = key === 'mediaPlayback' && !/\.(?:mp3|wav|flac|ogg|oga|aac|m4a)$/i.test(item.name)
            ? hlsLibrary().catch(() => null) : null;
          const res = await API.preview.open({ fid: String(item.fid), name: item.name, size: item.size, quality });
          if (!valid()) { release(res.ticket); return; }
          ticket = res.ticket;
          retry.hidden = true;
          stage.replaceChildren();
          stage.className = 'viewer-stage';
          status.textContent = fmtSize(item.size);
          if (res.qualities) {
            if (res.quality) currentQuality = res.quality;
            selector.replaceChildren();
            for (const q of res.qualities) {
              const names = { low: '流畅', normal: '标清', high: '高清', super: '超清', origin: '原画', '2k': '2K', '4k': '4K' };
              const label = (names[q.code] || q.code) + (q.height ? ' · ' + q.height + 'p' : '');
              const option = h('option', null, label + (q.enabled ? '' : ' · ' + (q.reason === '需相应权益' ? '需 ' + q.member : q.reason)));
              option.value = q.code;
              option.disabled = !q.enabled;
              option.selected = q.code === res.quality;
              selector.appendChild(option);
            }
            selector.hidden = selector.options.length === 0;
            selector.title = res.qualities.filter(q => !q.enabled).map(q => {
              return q.code.toUpperCase() + ' · ' + (q.reason === '需相应权益' ? '需 ' + q.member : q.reason);
            }).join('，') || '播放画质';
            selector.disabled = false;
          }
          if (res.unavailable) {
            const choices = Array.isArray(res.qualities) ? res.qualities : [];
            const relevant = quality ? choices.filter(q => q.code === quality) : choices;
            if (choices.some(q => q.enabled)) {
              failed('所选画质已不可用，请切换画质或重新加载。', 'quality');
            } else if (relevant.some(q => q.reason === '转码中')) {
              failed('视频正在转码，请稍后重新加载。', 'transcoding');
            } else if (relevant.length && relevant.every(q => q.reason === '需相应权益')) {
              failed('当前账号没有可用画质。可查看画质列表中的权益要求。', 'entitlement');
            } else if (relevant.some(q => q.reason === '转码失败')) {
              failed('云端转码失败，可下载原文件播放。', 'transcode_failed');
            } else if (relevant.some(q => q.reason === '格式暂不支持')) {
              failed('云端暂不支持此格式，请下载原文件。', 'unsupported');
            } else {
              failed('暂无可播放的画质，请稍后重新加载。', 'unavailable');
            }
            return;
          }
          if (res.pages) { documentViewer(res, valid, failed, () => first('DOCUMENT_READY')); return; }
          if (res.mime === 'text/plain') {
            stage.classList.add('viewer-reader');
            stage.appendChild(h('pre', null, res.text || '空文件'));
            first('TEXT_READY');
            status.textContent += res.truncated ? '　仅显示前 256 KiB' : '　UTF-8';
            return;
          }
          const url = mediaUrl(ticket);
          if (res.mime.startsWith('image/')) {
            stage.classList.add('viewer-photo');
            media = h('img'); media.alt = item.name;
            media.onload = () => first('IMAGE_READY');
            media.onerror = () => failed('图片读取或解码失败，请重新加载或下载原图。', 'image');
            media.src = url;
            stage.appendChild(media);
            const scale = value => {
              zoom = Math.max(0.5, Math.min(4, value));
              stage.classList.toggle('viewer-photo-zoomed', zoom !== 1);
              if (zoom === 1) {
                media.style.width = '';
                media.style.height = '';
                media.style.maxWidth = '';
                media.style.maxHeight = '';
                return;
              }
              const sw = stage.clientWidth || 800;
              const sh = stage.clientHeight || 500;
              const nw = media.naturalWidth || media.clientWidth || sw;
              const nh = media.naturalHeight || media.clientHeight || sh;
              const fit = Math.min(1, sw / nw, sh / nh);
              const baseW = Math.max(1, nw * fit);
              const baseH = Math.max(1, nh * fit);
              media.style.maxWidth = 'none';
              media.style.maxHeight = 'none';
              media.style.width = Math.round(baseW * zoom) + 'px';
              media.style.height = Math.round(baseH * zoom) + 'px';
            };
            navigation(valid, true);
            button(tools, '−', () => scale(zoom - 0.25));
            button(tools, '适应', () => scale(1));
            button(tools, '+', () => scale(zoom + 0.25));
            return;
          }
          if (state.settings.resumePlayback && !scope) {
            try {
              const rec = await API.fs.library({ action: 'progress', fid, version });
              if (!valid()) return;
              scope = rec.scope;
              if (rec.value && Number.isFinite(Number(rec.value.seconds))) {
                const savedSec = Math.floor(Number(rec.value.seconds));
                lastSaved = savedSec;
                if (!pos && savedSec > 0) pos = savedSec;
              }
            } catch (_) { if (!valid()) return; }
          }
          const audio = res.mime.startsWith('audio/');
          media = h(audio ? 'audio' : 'video');
          media.controls = true;
          media.playsInline = true;
          media.preload = 'auto';
          if (audio) stage.appendChild(icon('file-audio', 'viewer-cover'));
          stage.appendChild(media);
          const speed = h('select', 'input viewer-speed');
          speed.setAttribute('aria-label', '播放速度');
          [0.5, 0.75, 1, 1.25, 1.5, 2].forEach(n => {
            const o = h('option', null, n + '×'); o.value = n; o.selected = n === rate; speed.appendChild(o);
          });
          tools.appendChild(speed);
          speed.onchange = () => {
            rate = Number(speed.value);
            media.defaultPlaybackRate = rate;
            media.playbackRate = rate;
          };
          if (scope) {
            media.onpause = () => remember(false);
            media.onended = () => remember(true);
            if (pos > 0) button(tools, '从头播放', () => { media.currentTime = 0; remember(true); media.play().catch(() => {}); });
          }
          navigation(valid, false);
          if (!audio) subtitleTools(valid);
          // Intercept ArrowLeft/ArrowRight/Space/F/M in capture phase so native <video controls>
          // never locks keyboard focus on the timeline slider (which stops controls from auto-hiding).
          const mediaKeys = e => {
            if (!valid() || !media || !isTopOverlay() || e.isComposing) return;
            if (e.altKey || e.metaKey || e.ctrlKey) return;
            const target = e.target;
            const tag = target && target.tagName;
            if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (target && target.isContentEditable)) return;
            if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
              e.preventDefault();
              e.stopPropagation();
              const delta = e.key === 'ArrowLeft' ? -5 : 5;
              const max = Number.isFinite(media.duration) && media.duration > 0 ? media.duration : Infinity;
              const next = Math.max(0, Math.min(max, (Number(media.currentTime) || 0) + delta));
              try { media.currentTime = next; } catch (_) {}
              if (document.activeElement === media && typeof media.blur === 'function') {
                media.blur();
              }
              return;
            }
            if (tag === 'BUTTON' || tag === 'A') return;
            if (e.key === ' ' || e.code === 'Space') {
              e.preventDefault();
              e.stopPropagation();
              if (media.paused) media.play().catch(() => {});
              else media.pause();
              if (document.activeElement === media && typeof media.blur === 'function') {
                media.blur();
              }
              return;
            }
            if (!audio && (e.key === 'f' || e.key === 'F')) {
              e.preventDefault();
              e.stopPropagation();
              const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
              if (fsEl) {
                const exit = document.exitFullscreen || document.webkitExitFullscreen;
                if (typeof exit === 'function') Promise.resolve(exit.call(document)).catch(() => {});
              } else {
                const req = media.requestFullscreen || media.webkitRequestFullscreen || media.webkitEnterFullscreen;
                if (typeof req === 'function') Promise.resolve(req.call(media)).catch(() => {});
              }
              return;
            }
            if (e.key === 'm' || e.key === 'M') {
              e.preventDefault();
              e.stopPropagation();
              media.muted = !media.muted;
            }
          };
          document.addEventListener('keydown', mediaKeys, true);
          cleanup.push(() => document.removeEventListener('keydown', mediaKeys, true));
          media.onloadedmetadata = () => {
            if (!valid()) return;
            if (pos > 0 && (!Number.isFinite(media.duration) || pos < media.duration)) media.currentTime = pos;
            media.defaultPlaybackRate = rate;
            media.playbackRate = rate;
            if (!paused) media.play().catch(() => {});
          };
          media.onloadeddata = () => first(audio ? 'AUDIO_READY' : 'VIDEO_FIRST_FRAME');
          const endWait = () => { waiting = 0; };
          media.addEventListener('seeking', endWait);
          media.addEventListener('pause', endWait);
          cleanup.push(() => {
            media.removeEventListener('seeking', endWait);
            media.removeEventListener('pause', endWait);
          });
          media.onwaiting = () => {
            if (valid() && ready && !media.seeking && !media.paused && !waiting) waiting = Date.now();
          };
          media.onplaying = () => {
            if (waiting && Date.now() - waiting >= 1000 && stalls < 3) {
              measure('MEDIA_REBUFFER', 'warn', waiting);
              stalls++;
            }
            waiting = 0;
          };
          media.onerror = () => {
            if (!valid()) return;
            const code = media.error && media.error.code;
            if (code === 2) failed('网络读取中断，请重新加载。', 'network');
            else if (code === 3) failed('系统无法解码此媒体，请尝试其他画质或下载原文件。', 'decode');
            else if (code === 4) failed('系统不支持此媒体，请尝试其他画质或下载原文件。', 'unsupported');
            else failed('播放已中断，请重新加载。', 'media');
          };
          if (res.source === 'hls') {
            const active = res.qualities.filter(q => q.enabled).length;
            status.textContent = (memberLabel() || '云端播放') + '　·　' + active + ' 档画质可用　·　' + fmtSize(item.size);
            status.title = '按账号权益和此视频的转码状态提供画质';
            const Hls = await (decoder || hlsLibrary());
            if (!valid()) return;
            if (Hls && Hls.isSupported()) {
              const options = { enableWorker: false, maxBufferLength: 24, maxMaxBufferLength: 36, backBufferLength: 10, maxBufferSize: 16000000, startPosition: pos > 0 ? pos : -1 };
              if (!web) options.loader = localLoader(Hls, ticket);
              player = new Hls(options);
              player.on(Hls.Events.ERROR, (_, data) => {
                if (!valid() || !data.fatal) return;
                if (data.type === Hls.ErrorTypes.NETWORK_ERROR && retryBudget-- > 0) {
                  measure('HLS_NETWORK_RETRY', 'warn');
                  load(res.quality, media.currentTime || pos, media.paused);
                }
                else if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
                  const manifest = String(data.details || '').toLowerCase().includes('manifest');
                  failed(manifest ? '播放清单读取失败，请检查网络后重试。' : '视频片段读取失败，请检查网络后重试。',
                    manifest ? 'manifest' : 'segment');
                } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                  failed('视频解码失败，请尝试其他画质或下载原文件。', 'decode');
                } else failed('播放器载入失败，请重新加载。', 'player');
              });
              player.loadSource(web ? url + '/play.m3u8' : 'https://qdl-media.localhost/' + ticket + '/play.m3u8');
              if (valid() && player) player.attachMedia(media);
            } else if (media.canPlayType('application/vnd.apple.mpegurl')) media.src = url + '/play.m3u8';
            else failed(Hls ? '当前系统缺少 HLS 播放支持，可下载原文件。' : '播放器载入失败，请重新加载。', Hls ? 'unsupported' : 'player');
          } else media.src = url;
        } catch (error) {
          const code = error && error.code;
          const reason = code === 'NETWORK' || code === 'TIMEOUT' ? 'network'
            : code === 'NEED_LOGIN' ? 'auth' : code === 'FEATURE_DISABLED' ? 'disabled' : 'request';
          failed(reason === 'network' ? '网络读取失败，请检查连接后重试。' : (error && error.message) || '预览请求失败，请重试。', reason);
        }
      }
      load('', 0);
    }, signal);
  }
  return { open, sync: settings => { if (current && (!settings[current.key] || current.deps.some(k => !settings[k]))) current.close(); } };
};
