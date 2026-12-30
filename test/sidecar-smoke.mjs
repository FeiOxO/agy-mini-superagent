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
    ...process.env, AGY_MINI_HOME: temp, AGY_MINI_WORKERS: '6', AGY_MINI_CLI: join(root, 'test', 'fixtures', 'agy.mjs'),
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
  await page.getByLabel('主会话模式').selectOption('auto');
  await page.getByText(/已开启必派发/).waitFor();
  await click('＋ 派发');
  assert.equal(await page.getByLabel('工作目录').inputValue(), '');
  await page.getByLabel('任务标题').fill('检查接口契约');
  await page.getByLabel('任务简报').fill('只读检查接口文档及参数。');
  await click('＋ 添加并行任务');
  await page.getByLabel('任务标题').last().fill('复核集成测试');
  await page.getByLabel('任务简报').last().fill('检查集成测试覆盖。');
  await click('＋ 添加并行任务');
  await page.getByLabel('任务标题').last().fill('汇总检查结果');
  await page.getByLabel('任务简报').last().fill('等待两份报告后整理缺口。');
  await page.getByRole('checkbox', { name: '任务 1' }).last().check();
  await page.getByRole('checkbox', { name: '任务 2' }).last().check();
  await click('确认派发');
  await page.getByText('已结算 3/3').waitFor();
  await click('汇总检查结果');
  const dependencies = await page.locator('#record .meta').innerText();
  assert.match(dependencies, /前置任务 t-[^、]+、t-/);
  await page.getByRole('button', { name: '关闭' }).click();
  await page.getByLabel('主会话模式').selectOption('');
  await page.getByText('已恢复按需派发').waitFor();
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
  const titles = ['整理验收清单', '复核需求范围', '核对用户手册'];
  const card = title => page.locator('article').filter({ hasText: title });
  for (const title of titles) {
    await click('＋ 派发');
    await page.getByLabel('任务标题').fill(title);
    await page.getByLabel('任务简报').fill('SLOW_FIXTURE');
    await click('确认派发');
    await card(title).waitFor();
  }
  await page.locator('#running').filter({ hasText: '3/6' }).waitFor();
  for (const title of titles) await card(title).getByText('view_file').waitFor();
  await click('整理验收清单');
  await page.getByLabel('追问时机').selectOption('steer');
  await page.getByLabel('追问内容').fill('检查验收标准。');
  await click('发送追问');
  await page.getByText('1 条待追问').waitFor();
  if (process.env.BOARD_SCREENSHOT) {
    await page.locator('#notice').waitFor({ state: 'hidden' });
    await page.screenshot({ path: process.env.BOARD_SCREENSHOT, fullPage: true });
  }
  await page.setViewportSize({ width: 290, height: 720 });
  await page.emulateMedia({ colorScheme: 'dark' });
  await noOverflow();
  for (const title of titles) {
    await card(title).getByRole('button', { name: '取消', exact: true }).click();
    await click('取消任务');
    await card(title).locator('.status').filter({ hasText: /正在取消|已取消/ }).waitFor();
  }
  for (const title of titles) await card(title).locator('.status.cancelled').waitFor();
  await page.locator('#running').filter({ hasText: '0/6' }).waitFor();
  assert.deepEqual(errors, []);
  console.log('Sidecar SDK + Chromium passed: authentication, routing, batch, multiple dependencies, followup, steering, archive, restore, 3 independent launches (3/6), cancel (0/6), narrow dark pane');
} finally {
  await browser?.close();
  if (app.exitCode === null) {
    const closed = once(app, 'close');
    app.kill();
    await closed;
  }
  rmSync(temp, { recursive: true, force: true, maxRetries: 10 });
}
