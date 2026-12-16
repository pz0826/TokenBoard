#!/usr/bin/env node
/**
 * Stages self-contained TokenBoard runtime resources into desktop/src-tauri/resources/:
 *   resources/app/server/       (pure Node 24 ESM backend, zero npm runtime deps)
 *   resources/app/dist-web/     (built Vite React frontend)
 *   resources/runtime/node(.exe) (standalone Node 24 binary from NODE_STANDALONE_BIN)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..', '..');
const RESOURCES_DIR = path.resolve(ROOT_DIR, 'desktop', 'src-tauri', 'resources');
const ALLOW_NO_NODE = process.argv.includes('--allow-no-node');
const IS_WIN = process.platform === 'win32' || process.env.TAURI_TARGET_OS === 'windows';
const NODE_BIN_NAME = IS_WIN ? 'node.exe' : 'node';

const distWebSrc = path.join(ROOT_DIR, 'dist-web');
if (!fs.existsSync(path.join(distWebSrc, 'index.html'))) {
  console.error('ERROR: dist-web/index.html not found. Run `npm run build` first.');
  process.exit(1);
}

fs.rmSync(RESOURCES_DIR, { recursive: true, force: true });
const serverDest = path.join(RESOURCES_DIR, 'app', 'server');
const parsersDest = path.join(serverDest, 'parsers');
const webDest = path.join(RESOURCES_DIR, 'app', 'dist-web');
const runtimeDest = path.join(RESOURCES_DIR, 'runtime');

fs.mkdirSync(parsersDest, { recursive: true });
fs.mkdirSync(webDest, { recursive: true });
fs.mkdirSync(runtimeDest, { recursive: true });

// 1. Copy backend .mjs modules + remote_collect.py (exclude dev/data files)
const serverSrc = path.join(ROOT_DIR, 'server');
for (const entry of fs.readdirSync(serverSrc)) {
  if (entry.endsWith('.mjs') || entry === 'remote_collect.py') {
    fs.copyFileSync(path.join(serverSrc, entry), path.join(serverDest, entry));
  }
}
const parsersSrc = path.join(serverSrc, 'parsers');
for (const entry of fs.readdirSync(parsersSrc)) {
  if (entry.endsWith('.mjs')) {
    fs.copyFileSync(path.join(parsersSrc, entry), path.join(parsersDest, entry));
  }
}

// 2. Copy built frontend assets
fs.cpSync(distWebSrc, webDest, { recursive: true });

// 3. Stage standalone Node 24 binary
const nodeSrc = (process.env.NODE_STANDALONE_BIN || '').trim();
if (nodeSrc && fs.existsSync(nodeSrc)) {
  const destBin = path.join(runtimeDest, NODE_BIN_NAME);
  fs.copyFileSync(nodeSrc, destBin);
  if (!IS_WIN) {
    fs.chmodSync(destBin, 0o755);
  }
  const mb = (fs.statSync(destBin).size / (1024 * 1024)).toFixed(1);
  console.log(`Staged standalone runtime: ${destBin} (${mb} MB)`);
} else if (ALLOW_NO_NODE) {
  // Keep a tiny marker file so Tauri's resources/**/* glob never errors during cargo check
  fs.writeFileSync(path.join(runtimeDest, '.gitkeep'), '');
  console.log('Skipped standalone Node binary (--allow-no-node)');
} else {
  console.error(
    `ERROR: NODE_STANDALONE_BIN is not set (or file not found: "${nodeSrc}").\n` +
      `Download official Node 24 (${NODE_BIN_NAME}) and set NODE_STANDALONE_BIN=/path/to/${NODE_BIN_NAME}, or pass --allow-no-node for dev builds.`
  );
  process.exit(1);
}

console.log(`Prepared Tauri resources in ${RESOURCES_DIR}`);
