import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Ledger } from '../../src/ledger.mjs';
import { startRunner } from '../../src/worker.mjs';
import { registerBoard, deliver } from './board.mjs';

async function loadSDK() {
  try { return await import('sidecar_sdk'); } catch (err) {
    if (err.code !== 'ERR_MODULE_NOT_FOUND') throw err;
    const base = process.env.ANTIGRAVITY_SIDECAR_APP_DATA_DIR || join(homedir(), '.gemini', 'antigravity');
    return import(pathToFileURL(join(base, 'lib', 'node_modules', 'sidecar_sdk', 'index.mjs')));
  }
}

if (!process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN) throw new Error('工作台需要反重力提供的 UI 令牌');
const { SidecarApp, Response } = await loadSDK();
const app = new SidecarApp();
const db = new Ledger();
const asset = file => readFileSync(new URL(file, import.meta.url), 'utf8');
app.page('/', () => asset('./index.html'));
app.page('/board.js', () => asset('./board.js'));
app.page('/board.css', () => new Response(asset('./board.css'), { contentType: 'text/css' }));
registerBoard(app, db);
await app.run();

async function recover() {
  if (db.recover()) await startRunner();
}
await recover();
setInterval(recover, 60000);
setInterval(() => deliver(app, db), 2000);
