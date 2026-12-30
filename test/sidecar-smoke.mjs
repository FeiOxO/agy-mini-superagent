// Optional integration check. Uses the local Antigravity SDK and a headless Chromium.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ledger, scopeFor } from '../src/ledger.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = fileURLToPath(new URL('../', import.meta.url));
const temp = mkdtempSync(join(tmpdir(), 'mini-web-'));
const workspace = join(temp, 'Project Atlas');
mkdirSync(workspace);
const token = randomUUID();
const db = new Ledger(join(temp, 'dispatch.sqlite'));
const scope = scopeFor('test-parent', [workspace]);
db.register(scope);
db.close();
const app = spawn(process.execPath, ['main.mjs'], {
  cwd: join(root, 'sidecars', 'dispatch'), windowsHide: true,
  env: {
    ...process.env, AGY_MINI_HOME: temp, AGY_MINI_CLI: join(root, 'test', 'fixtures', 'agy.mjs'),
    ANTIGRAVITY_AGENTAPI_EXE: join(temp, 'missing-agent-api'),
    ANTIGRAVITY_SIDECAR_UI_TOKEN: token, ANTIGRAVITY_SIDECAR_WEB_PORT: '0',
    ANTIGRAVITY_LS_ADDRESS: 'localhost:0', ANTIGRAVITY_CSRF_TOKEN: 'test'
  },
  stdio: ['ignore', 'pipe', 'inherit']
});
let browser;
try {
  const url = await new Promise((resolve, reject) => {
    app.once('exit', code => reject(new Error(`Sidecar exit ${code}`)));
    app.stdout.on('data', line => {
      const addr = line.toString().match(/127\.0\.0\.1:\d+/);
      if (addr) resolve(`http://${addr[0]}`);
    });
  });
  const forbidden = await fetch(`${url}/api/board`, { method: 'POST', body: JSON.stringify({ conversationId: scope.owner }) });
  assert.equal(forbidden.status, 401);
  browser = await chromium.launch({ headless: true, executablePath: process.env.CHROMIUM_BIN });
  const page = await browser.newPage({ viewport: { width: 380, height: 850 } });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.setDefaultTimeout(8000);
  await page.goto(`${url}/?conversationId=${scope.owner}&token=${token}`);
  const click = name => page.getByRole('button', { name, exact: true }).first().click();
  const noOverflow = async () => assert.equal(await page.evaluate(() => document.body.scrollWidth <= innerWidth), true);
  await click('＋ 派发');
  await page.getByLabel('任务标题').fill('检查接口契约');
  await page.getByLabel('任务简报').fill('只读检查接口文档及参数。');
  await click('＋ 添加并行任务');
  await page.getByLabel('任务标题').last().fill('复核集成测试');
  await page.getByLabel('任务简报').last().fill('根据接口报告检查测试覆盖。');
  await page.getByLabel('前置任务').last().selectOption({ index: 1 });
  await click('确认派发');
  await page.getByText('已结算 2/2').waitFor();
  await noOverflow();
  await click('检查接口契约');
  await page.locator('#record .report').waitFor();
  await page.locator('#message').fill('补充边界情况。');
  await click('发送追问');
  await page.getByText('续派完成').first().waitFor();
  await click('归档');
  await click('已归档');
  await click('恢复');
  await click('全部');
  await click('＋ 派发');
  await page.getByLabel('任务标题').fill('整理验收清单');
  await page.getByLabel('任务简报').fill('SLOW_FIXTURE');
  await click('确认派发');
  await page.getByText('执行中', { exact: true }).waitFor();
  if (process.env.BOARD_SCREENSHOT) {
    await page.locator('#notice').waitFor({ state: 'hidden' });
    await page.screenshot({ path: process.env.BOARD_SCREENSHOT, fullPage: true });
  }
  await page.setViewportSize({ width: 290, height: 720 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await noOverflow();
  await click('取消');
  await click('取消任务');
  await page.getByText('已取消', { exact: true }).first().waitFor();
  assert.deepEqual(errors, []);
  console.log('Sidecar SDK + Chromium passed: authentication, batch, dependencies, followup, archive, restore, cancel, narrow dark pane');
} finally {
  await browser?.close();
  if (app.exitCode === null) {
    const closed = once(app, 'close');
    app.kill();
    await closed;
  }
  rmSync(temp, { recursive: true, force: true, maxRetries: 10 });
}
