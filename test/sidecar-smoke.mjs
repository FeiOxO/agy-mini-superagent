// Optional integration check. Uses the local Antigravity SDK and a headless Chromium.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Ledger, scopeFor } from '../src/ledger.mjs';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');

// The Sidecar SDK applies host variables inline. In particular, --muted is a
// surface in Antigravity and can be almost indistinguishable from a dark card.
async function setHostTheme(page, dark) {
  const cssVariables = dark
    ? { '--background': '#282c34', '--foreground': '#abb2bf', '--muted': '#2d3038', '--accent': '#61afef' }
    : { '--background': '#fafafa', '--foreground': '#333333', '--muted': '#f1f3f7', '--accent': '#e7eafa' };
  await page.evaluate(cssVariables => {
    window.postMessage({ type: 'theme-change', payload: { cssVariables } }, '*');
  }, cssVariables);
  await page.waitForFunction(background => document.documentElement.style.getPropertyValue('--background') === background,
    cssVariables['--background']);
}

async function checkContrast(page, dark) {
  const samples = await page.evaluate(() => {
    const samples = [];
    const fields = [
      'h1, h2, h3, button, select, label, input, textarea, legend, .dep > span',
      '.numbers span, strong, #stats span, .status, .time, .summary, .tags span, .batch span',
      'footer, .meta, .muted, pre, .report p, .empty p, #notice, #error, #confirmTitle, #deepseekStatus, #draining'
    ].join(', ');
    for (const el of document.querySelectorAll(fields)) {
      if (!el.getClientRects().length || el.disabled || el.type === 'checkbox') continue;
      let surface = el;
      while (surface && getComputedStyle(surface).backgroundColor === 'rgba(0, 0, 0, 0)') surface = surface.parentElement;
      const background = getComputedStyle(surface).backgroundColor;
      const name = el.id || el.className || el.tagName;
      samples.push({ name, text: getComputedStyle(el).color, background });
      if (el.placeholder) samples.push({ name: `${name} placeholder`, text: getComputedStyle(el, '::placeholder').color, background });
    }
    return samples;
  });
  function luminance(color) {
    const [r, g, b] = color.match(/\d+/g).slice(0, 3).map(value => {
      const channel = Number(value) / 255;
      return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  }
  const title = samples.find(sample => sample.name === 'H1');
  assert.equal(luminance(title.background) < 0.2, dark, '页面应跟随反重力主题');
  let minimum = Infinity;
  for (const { name, text, background } of samples) {
    const a = luminance(text);
    const b = luminance(background);
    const ratio = (Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05);
    minimum = Math.min(minimum, ratio);
    assert.ok(ratio >= 4.5, `${name} ${text} on ${background} contrast ${ratio.toFixed(2)}`);
  }
  console.log(`${dark ? 'Dark' : 'Light'} ${page.viewportSize().width}px: ${samples.length} text samples, minimum contrast ${minimum.toFixed(2)}:1`);
}

const root = fileURLToPath(new URL('../', import.meta.url));
const plugin = process.env.AGY_MINI_TEST_PLUGIN || root;
const temp = mkdtempSync(join(tmpdir(), 'mini-web-'));
const workspace = join(temp, 'Project Atlas');
mkdirSync(workspace);
const token = randomUUID();
const db = new Ledger(join(temp, 'dispatch.sqlite'));
const scope = scopeFor('test-parent', [workspace]);
db.register(scope);
db.close();
const mcpConfig = join(temp, 'mcp_config.json');
writeFileSync(mcpConfig, JSON.stringify({
  mcpServers: { 'dsh-baton': { command: process.execPath, args: [join(root, 'test', 'fixtures', 'baton.mjs')] } }
}));
const app = spawn(process.execPath, ['main.mjs'], {
  cwd: join(plugin, 'sidecars', 'dispatch'), windowsHide: true,
  env: {
    ...process.env, AGY_MINI_HOME: temp, AGY_MINI_WORKERS: '6', AGY_MINI_CLI: join(root, 'test', 'fixtures', 'agy.mjs'),
    AGY_MINI_MCP_CONFIG: mcpConfig,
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
  await page.getByText('会话名额 0/64').waitFor();
  await page.emulateMedia({ colorScheme: 'light' });
  await checkContrast(page, false);
  await page.emulateMedia({ colorScheme: 'dark' });
  await checkContrast(page, true);
  await setHostTheme(page, true);
  await checkContrast(page, true);
  await page.emulateMedia({ colorScheme: 'light' });
  await checkContrast(page, true);
  await page.getByLabel('主会话模式').selectOption('auto');
  await page.getByText(/已开启必派发/).waitFor();
  await click('＋ 派发');
  assert.equal(await page.getByLabel('工作目录').inputValue(), '');
  await page.getByLabel('任务标题').fill('检查接口契约');
  await page.getByLabel('任务简报').fill('只读检查接口文档及参数。');
  await click('＋ 添加并行任务');
  await page.getByLabel('执行端').last().selectOption('deepseek');
  await page.getByText(/已连接 DeepSeek Harness/).waitFor();
  await page.getByLabel('任务标题').last().fill('复核集成测试');
  await page.getByLabel('任务简报').last().fill('检查集成测试覆盖。');
  await click('＋ 添加并行任务');
  await page.getByLabel('任务标题').last().fill('汇总检查结果');
  await page.getByLabel('任务简报').last().fill('等待两份报告后整理缺口。');
  await page.getByRole('checkbox', { name: '任务 1' }).last().check();
  await page.getByRole('checkbox', { name: '任务 2' }).last().check();
  assert.equal(await page.getByLabel('执行端').last().inputValue(), 'antigravity');
  if (process.env.BOARD_CREATE_SCREENSHOT) await page.screenshot({ path: process.env.BOARD_CREATE_SCREENSHOT });
  await checkContrast(page, true);
  await click('确认派发');
  await page.getByText('已结算 3/3').waitFor();
  await page.locator('article').filter({ hasText: '复核集成测试' }).getByText('DeepSeek Harness').waitFor();
  await click('复核集成测试');
  assert.match(await page.locator('#record .meta').innerText(), /Harness 运行 hrun-/);
  await page.locator('#record .report').getByText('DeepSeek 检查完成').waitFor();
  assert.equal(await page.getByRole('button', { name: '打开子会话' }).count(), 0);
  await page.getByRole('button', { name: '关闭' }).click();
  await click('汇总检查结果');
  await page.locator('#record').getByRole('heading', { name: '汇总检查结果' }).waitFor();
  const dependencies = await page.locator('#record .meta').innerText();
  assert.match(dependencies, /前置任务 t-[^、]+、t-/);
  await checkContrast(page, true);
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
  const workers = page.getByLabel('全局并发上限');
  await workers.selectOption('1');
  await page.getByText('全局并发上限已保存为 1 项').waitFor();
  await page.reload();
  await page.locator('#running').filter({ hasText: '0/1' }).waitFor();
  await setHostTheme(page, true);
  assert.equal(await workers.inputValue(), '1');
  const titles = ['整理验收清单', '复核需求范围', '核对用户手册'];
  const card = title => page.locator('article').filter({ hasText: title });
  for (const title of titles) {
    await click('＋ 派发');
    await page.getByLabel('任务标题').fill(title);
    await page.getByLabel('任务简报').fill('SLOW_FIXTURE');
    await click('确认派发');
    await card(title).waitFor();
  }
  await page.locator('#running').filter({ hasText: '1/1' }).waitFor();
  await page.locator('#queued').filter({ hasText: '2' }).waitFor();
  await workers.selectOption('6');
  await page.locator('#running').filter({ hasText: '3/6' }).waitFor();
  for (const title of titles) await card(title).getByText('view_file').waitFor();
  await workers.selectOption('2');
  await page.locator('#draining').waitFor();
  assert.equal(await page.locator('#running').textContent(), '3/2');
  await workers.selectOption('6');
  await page.locator('#draining').waitFor({ state: 'hidden' });
  await page.setViewportSize({ width: 910, height: 930 });
  await checkContrast(page, true);
  await noOverflow();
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
  await checkContrast(page, true);
  await setHostTheme(page, false);
  await checkContrast(page, false);
  await setHostTheme(page, true);
  for (const title of titles) {
    await card(title).getByRole('button', { name: '取消', exact: true }).click();
    if (title === titles[0]) await checkContrast(page, true);
    await click('取消任务');
    await card(title).locator('.status').filter({ hasText: /正在取消|已取消/ }).waitFor();
  }
  for (const title of titles) await card(title).locator('.status.cancelled').waitFor();
  await page.locator('#running').filter({ hasText: '0/6' }).waitFor();
  await checkContrast(page, true);
  assert.deepEqual(errors, []);
  console.log('Sidecar SDK + Chromium passed: authentication, routing, mixed executors, dependencies, followup, steering, archive, restore, live limits (1/1 → 3/6 → 3/2), cancel (0/6), narrow dark pane');
} finally {
  await browser?.close();
  if (app.exitCode === null) {
    const closed = once(app, 'close');
    app.kill();
    await closed;
  }
  rmSync(temp, { recursive: true, force: true, maxRetries: 10 });
}
