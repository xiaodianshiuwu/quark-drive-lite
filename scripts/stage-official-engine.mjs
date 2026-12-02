import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { brotliDecompressSync, gunzipSync } from 'node:zlib';

const ref = process.env.ENGINE_REF;
if (!/^[0-9a-f]{40}$/.test(ref ?? '')) {
  throw new Error('QDL_PRIVATE_ENGINE_REF must be a full, lowercase commit SHA.');
}

const expectedOverlayHash = process.env.OVERLAY_SHA256;
if (!/^[0-9a-f]{64}$/.test(expectedOverlayHash ?? '')) {
  throw new Error('QDL_PRIVATE_OVERLAY_SHA256 must be the SHA-256 of the uncompressed overlay.');
}

if (process.argv[2] === '--preflight') {
  if (!process.env.ENGINE_REPO?.trim() || !process.env.ENGINE_SSH_KEY?.trim()
      || !process.env.OVERLAY_B64?.trim()) {
    throw new Error('Private engine repository, read-only SSH key or Hub overlay is missing.');
  }
} else {
  const stage = '_qdl_private_engine_stage';
  const engine = join('crates', 'quark-transfer', 'src', 'engine_private');
  const source = join(stage, engine);
  const checkedOut = execFileSync('git', ['-C', stage, 'rev-parse', '--verify', 'HEAD^{commit}'], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  if (checkedOut !== ref || !existsSync(join(source, 'mod.rs'))) {
    throw new Error('The private checkout is missing or differs from the expected engine commit.');
  }

  let overlay;
  try {
    const encoded = Buffer.from(process.env.OVERLAY_B64 ?? '', 'base64');
    overlay = encoded.length >= 2 && encoded[0] === 0x1f && encoded[1] === 0x8b
      ? gunzipSync(encoded)
      : brotliDecompressSync(encoded);
  } catch {
    throw new Error('The official Hub overlay could not be decoded.');
  }
  if (createHash('sha256').update(overlay).digest('hex') !== expectedOverlayHash) {
    throw new Error('The official Hub overlay failed its SHA-256 check.');
  }

  rmSync(engine, { recursive: true, force: true });
  cpSync(source, engine, { recursive: true });
  rmSync(stage, { recursive: true });
  writeFileSync(join('crates', 'quark-core', 'src', 'hub.rs'), overlay);
  const receipt = process.env.BUILD_RECEIPT;
  if (receipt) {
    const fingerprint = createHash('sha256').update('qdl-official-inputs-v1\n' + ref + '\n' + expectedOverlayHash).digest('hex');
    mkdirSync(dirname(receipt), { recursive: true });
    writeFileSync(receipt, fingerprint + '\n');
  }
  process.stdout.write('Verified and staged the proprietary engine and official Hub overlay.\n');
}
