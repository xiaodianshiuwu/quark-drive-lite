'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

test('a reset erases archive details even if the initial window snapshot arrives late', async () => {
  const elements = new Map();
  const listeners = new Map();
  let resolveSnapshot;
  const document = {
    documentElement: { setAttribute() {} },
    getElementById(id) {
      if (!elements.has(id)) elements.set(id, { addEventListener() {}, style: {} });
      return elements.get(id);
    },
  };
  const tauri = {
    core: {
      invoke(_command, { method }) {
        if (method === 'float.unarchiveState') return new Promise(resolve => { resolveSnapshot = resolve; });
        return Promise.resolve({});
      },
    },
    event: {
      listen(event, callback) {
        listeners.set(event, callback);
        return Promise.resolve(() => listeners.delete(event));
      },
    },
  };
  const source = fs.readFileSync(path.join(__dirname, '../src/renderer/float-unarchive.js'), 'utf8');
  vm.runInNewContext(source, { window: { __TAURI__: tauri }, document });
  await new Promise(resolve => setImmediate(resolve));

  const progress = listeners.get('qk:unarchive-progress');
  progress({ payload: { state: 'done', name: 'previous archive', targetFid: 'previous target', pct: 100 } });
  assert.equal(elements.get('btn-open-dir').hidden, false);

  progress({ payload: null });
  resolveSnapshot({ state: 'running', name: 'previous archive', pct: 35 });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(elements.get('stage').textContent, '等待解压任务');
  assert.equal(elements.get('name').textContent, '云解压任务');
  assert.equal(elements.get('pct').textContent, '—');
  assert.equal(elements.get('btn-open-dir').hidden, true);

  progress({ payload: { state: 'running', name: 'current archive', pct: 25 } });
  assert.equal(elements.get('name').textContent, 'current archive');
});
