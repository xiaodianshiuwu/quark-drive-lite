'use strict';
const path = require('node:path');
const { homedir } = require('node:os');
const { createHash } = require('node:crypto');
const root = path.resolve(__dirname, '..');
const cache = process.platform === 'darwin' ? path.join(homedir(), 'Library', 'Caches') : process.env.LOCALAPPDATA || path.join(homedir(), '.cache');
const target = process.env.CARGO_TARGET_DIR || path.join(cache, 'quark-drive-lite-tauri', createHash('sha256').update(root).digest('hex').slice(0, 12), 'target');
// Keep fixtures away from production, including release Web binaries which
// ignore the debug Hub override. Only the child processes inherit this policy.
function smokeEnv(parent) {
  const blocked = 'http://127.0.0.1:9';
  const local = 'localhost,127.0.0.1,::1';
  return {
    ...parent, QDL_HUB_URL: blocked, QDL_HUB_ALLOW_INSECURE_LOCALHOST: '1',
    HTTP_PROXY: blocked, HTTPS_PROXY: blocked, ALL_PROXY: blocked, NO_PROXY: local,
    http_proxy: blocked, https_proxy: blocked, all_proxy: blocked, no_proxy: local
  };
}
module.exports = { root, target, env: { ...process.env, CARGO_TARGET_DIR: target }, smokeEnv };
