import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { parseResult } from '../src/worker.mjs';
import { Ledger } from '../src/ledger.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

function harness(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mini mcp 测试-'));
  const env = {
    ...process.env, AGY_MINI_HOME: dir, AGY_MINI_WORKERS: '2',
    AGY_MINI_CLI: join(root, 'test', 'fixtures', 'agy.mjs'), ...overrides
  };
  delete env.ANTIGRAVITY_CONVERSATION_ID;
  delete env.AGY_MINI_RUN;
  const hook = (event, extra = {}, run = '') => {
    const input = JSON.stringify({ hookEventName: event, conversationId: 'parent-A', workspacePaths: [dir], ...extra });
    const result = spawnSync(process.execPath, ['src/hook.mjs'], {
      cwd: root, env: { ...env, AGY_MINI_RUN: run }, input, encoding: 'utf8'
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const start = hook('SessionStart');
  const message = start.injectSteps[0].systemMessage.systemMessage;
  const key = message.match(/dispatch_context="([^"]+)"/)[1];
  const child = spawn(process.execPath, ['src/mcp.mjs'], { cwd: root, env, windowsHide: true });
  let errors = '';
  child.stderr.on('data', data => { errors += data; });
  const replies = new Map();
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => {
    const { id, result } = JSON.parse(line);
    replies.get(id)(result);
    replies.delete(id);
  });
  let sequence = 0;
  function send(method, params = {}) {
    const id = ++sequence;
    return new Promise(resolve => {
      replies.set(id, resolve);
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }
  async function call(name, args = {}) {
    const result = await send('tools/call', { name: `dispatch_${name}`, arguments: { dispatch_context: key, ...args } });
    if (result.isError) throw new Error(result.content[0].text);
    return JSON.parse(result.content[0].text);
  }
  t.after(async () => {
    const closed = once(child, 'close');
    child.stdin.end();
    const [code] = await closed;
    assert.equal(code, 0, errors);
    rmSync(dir, { recursive: true, force: true, maxRetries: 8 });
  });
  return { call, send, hook, key, dir };
}

test('真实 stdio MCP 握手，Hook 绑定上下文，缺少会话时拒绝读取', { timeout: 10000 }, async t => {
  const { call, send, hook, key, dir } = harness(t);
  assert.equal((await send('initialize', { protocolVersion: '2025-06-18' })).protocolVersion, '2025-06-18');
  assert.equal((await send('tools/list')).tools.length, 10);
  assert.equal((await call('workspaces')).workspaces[0].path, dir);
  const result = hook('PreToolUse', { toolCall: { name: 'mcp_agy-mini-superagent_ms_dispatch_list', args: { dispatch_context: 'foreign' } } });
  assert.equal(result.overwrite.dispatch_context, key);
  const args = { ServerName: 'agy-mini-superagent_ms', ToolName: 'dispatch_inspect', Arguments: { task_id: 'test' } };
  const lazy = hook('PreToolUse', { toolCall: { name: 'call_mcp_tool', args } });
  assert.deepEqual(lazy.overwrite.Arguments, { task_id: 'test', dispatch_context: key });
  const serialized = hook('PreToolUse', { toolCall: { name: 'call_mcp_tool', args: { ...args, Arguments: '{}' } } });
  assert.equal(JSON.parse(serialized.overwrite.Arguments).dispatch_context, key);
  assert.deepEqual(hook('PreToolUse', { toolCall: { name: 'call_mcp_tool', args: { ...args, ServerName: 'other' } } }), {});
  await assert.rejects(call('list', { dispatch_context: 'wrong-key' }), /会话上下文/);
  assert.equal((await call('list')).total, 0);
});

test('后台批次、进程间并发、会话恢复与收件箱去重', { timeout: 30000 }, async t => {
  const { call, hook } = harness(t);
  const batch = await call('launch_many', { tasks: [
    { title: '第一项', brief: '输出 A' },
    { title: '消费结果', brief: '输出 B', depends_on_index: [0] },
    { title: '异常', brief: 'FAIL_FIXTURE' }
  ] });
  const task_ids = batch.tasks.map(task => task.task_id);
  assert.equal(batch.tasks[0].status, 'queued');
  const second = await call('launch', { title: '另一批工作', brief: '输出 C' });
  const all = await call('wait', { task_ids: [...task_ids, second.task_id], timeout_ms: 18000 });
  assert.deepEqual(all.tasks.map(task => task.status), ['done', 'done', 'failed', 'done']);
  assert.match(all.tasks[2].summary, /fixture exception/);
  const inspected = await call('inspect', { task_id: task_ids[1] });
  assert.match(inspected.reports[0].detail, /首次执行完成/);
  assert.ok(hook('PreInvocation').injectSteps);
  assert.ok(hook('PreInvocation').injectSteps);
  assert.deepEqual(hook('PreInvocation'), {});
  await call('launch', { title: '续派', brief: '再看一次', continue_task_id: task_ids[0] });
  const followup = await call('wait', { task_ids: [task_ids[0]], timeout_ms: 10000 });
  assert.equal(followup.tasks[0].conversation_id, all.tasks[0].conversation_id);
  assert.equal(followup.tasks[0].summary, '续派完成');
});

test('等待不占住 MCP，另一请求可终止已启动的子进程', { timeout: 20000 }, async t => {
  const { call } = harness(t);
  const { task_id } = await call('launch', { title: '取消测试', brief: 'SLOW_FIXTURE' });
  const waiting = call('wait', { task_ids: [task_id], timeout_ms: 14000 });
  for (let i = 0; i < 60; i++) {
    if ((await call('inspect', { task_id })).activity === 'view_file') break;
    await delay(100);
  }
  const current = await call('inspect', { task_id });
  assert.equal(current.activity, 'view_file', current.summary);
  assert.equal((await call('wait', { task_ids: [task_id], timeout_ms: 0 })).timed_out, true);
  await call('cancel', { task_id });
  assert.equal((await waiting).tasks[0].status, 'cancelled');
});

test('结构化阻塞、非结构化输出和显式失败有各自的结算状态', () => {
  assert.equal(parseResult({ status: 'SUCCESS', response: '{"status":"blocked","summary":"需要权限"}' }).status, 'blocked');
  assert.equal(parseResult({ status: 'SUCCESS', response: '已返回文本' }).status, 'ended');
  assert.equal(parseResult({ status: 'ERROR', error: 'offline' }).status, 'failed');
  assert.equal(parseResult({ status: 'WAITING', response: '请授权' }).status, 'blocked');
  assert.equal(parseResult({ status: 'INTERRUPTED' }).status, 'interrupted');
});

test('只有 CLI 瞬时错误自动重试，业务失败和权限问题交给主会话', () => {
  for (const error of ['HTTP 408', 'server returned status code: 503', 'ECONNRESET', '429 Too Many Requests']) {
    assert.equal(parseResult({ status: 'ERROR', error }).retryable, true);
  }
  for (const error of ['HTTP 401', 'HTTP 403', 'cannot read file at line 502', 'invalid model']) {
    assert.equal(parseResult({ status: 'ERROR', error }).retryable, false);
  }
  for (const status of ['WAITING', 'CANCELED', 'INTERRUPTED']) {
    assert.ok(!parseResult({ status, error: 'HTTP 429' }).retryable);
  }
  const failure = { status: 'failed', summary: 'HTTP 503' };
  assert.ok(!parseResult({ status: 'SUCCESS', structured_output: failure }).retryable);
});

test('自动续跑保留会话和前置关系，耗尽重试后只发送一份批报', { timeout: 20000 }, async t => {
  const { call, hook } = harness(t, { AGY_MINI_RETRY_MS: '40,60' });
  const batch = await call('launch_many', { tasks: [
    { title: '短期限流', brief: 'RETRY_FIXTURE' },
    { title: '依赖任务', brief: '汇总', depends_on_index: [0] },
    { title: '持续故障', brief: 'OUTAGE_FIXTURE' }
  ] });
  const task_ids = batch.tasks.map(task => task.task_id);
  const result = await call('wait', { task_ids, timeout_ms: 14000 });
  assert.deepEqual(result.tasks.map(task => task.status), ['done', 'done', 'failed']);
  assert.equal(result.tasks[0].summary, '续派完成');
  assert.equal(result.tasks[0].retry_health.attempts, 1);
  assert.equal(result.tasks[2].retry_health.attempts, 2);
  assert.equal(result.tasks[2].report_count, 3);
  assert.ok(hook('PreInvocation').injectSteps);
  assert.deepEqual(hook('PreInvocation'), {});
});

test('退避中取消会停止续跑', { timeout: 15000 }, async t => {
  const { call } = harness(t, { AGY_MINI_RETRY_MS: '60000' });
  const { task_id } = await call('launch', { title: '等待重试', brief: 'OUTAGE_FIXTURE' });
  for (let i = 0; i < 50; i++) {
    if ((await call('inspect', { task_id })).retry_at) break;
    await delay(100);
  }
  assert.ok((await call('inspect', { task_id })).retry_at);
  await call('cancel', { task_id });
  const result = await call('wait', { task_ids: [task_id], timeout_ms: 5000 });
  assert.equal(result.tasks[0].status, 'cancelled');
  assert.ok(!result.tasks[0].retry_at);
});

test('运行中纠偏仅注入目标子会话一次，Stop 检测后台活动并限制续轮', { timeout: 18000 }, async t => {
  const { call, hook } = harness(t);
  const { task_id } = await call('launch', { title: '运行中纠偏', brief: 'SLOW_FIXTURE' });
  let conversationId;
  for (let i = 0; i < 50; i++) {
    conversationId = (await call('inspect', { task_id })).conversation_id;
    if (conversationId) break;
    await delay(100);
  }
  assert.ok(conversationId);
  await call('message', { task_id, message: '缩小范围', mode: 'steer' });
  await call('message', { task_id, message: '排到下一轮' });
  assert.deepEqual(hook('PreInvocation'), {});
  assert.deepEqual(hook('PreInvocation', { conversationId }, 'stale-run'), {});
  assert.deepEqual(hook('PreInvocation', { conversationId }), { injectSteps: [{ userMessage: '[派发方纠偏] 缩小范围' }] });
  assert.deepEqual(hook('PreInvocation', { conversationId }), {});
  assert.deepEqual((await call('inspect', { task_id })).pending_messages, ['排到下一轮']);
  const event = { conversationId, fullyIdle: false, terminationReason: 'NO_TOOL_CALL' };
  assert.equal(hook('Stop', event).decision, 'continue');
  assert.deepEqual(hook('Stop', { ...event, continuationActive: true }), {});
  assert.ok((await call('inspect', { task_id })).background);
  hook('Stop', { conversationId, fullyIdle: true });
  assert.ok(!(await call('inspect', { task_id })).background);
  await call('cancel', { task_id, reason: '用户撤回' });
  const final = await call('wait', { task_ids: [task_id], timeout_ms: 5000 });
  assert.equal(final.tasks[0].cancel_reason, '用户撤回');
});

test('必派发模式只约束目标主会话，关闭后恢复直接编辑', async t => {
  const { dir, hook, call } = harness(t);
  const db = new Ledger(join(dir, 'dispatch.sqlite'));
  try {
    const scope = db.session('parent-A');
    const write = { toolCall: { name: 'edit_file' } };
    assert.deepEqual(hook('PreToolUse', write), {});
    db.setTarget(scope, 'auto');
    assert.equal((await call('workspaces')).target, 'auto');
    assert.equal(hook('PreToolUse', write).decision, 'deny');
    assert.deepEqual(hook('PreToolUse', { ...write, conversationId: 'other' }), {});
    assert.deepEqual(hook('PreToolUse', { toolCall: { name: 'view_file' } }), {});
    assert.match(hook('PreInvocation').injectSteps[0].systemMessage.systemMessage, /已开启必派发/);
    assert.deepEqual(hook('PreInvocation'), {});
    db.setTarget(scope, '');
    assert.deepEqual(hook('PreToolUse', write), {});
    assert.match(hook('PreInvocation').injectSteps[0].systemMessage.systemMessage, /已关闭必派发/);
    assert.deepEqual(hook('PreInvocation'), {});
  } finally { db.close(); }
});

test('每任务独立目录仅准备一次，续跑和交接复用原目录', { timeout: 18000 }, async t => {
  const prepare = `const fs = require('node:fs');
    fs.mkdirSync(process.argv[1]);
    fs.writeFileSync(process.argv[1] + '/origin', process.env.AGY_DISPATCH_TASK);`;
  const { call, dir } = harness(t, {
    AGY_MINI_TASK_ROOT: '.agy-tasks',
    AGY_MINI_PREPARE: JSON.stringify([process.execPath, '-e', prepare, '{dir}']),
    AGY_MINI_RETRY_MS: '50'
  });
  const { tasks } = await call('launch_many', { tasks: [
    { title: '任务 A', brief: 'RETRY_FIXTURE' },
    { title: '任务 B', brief: '检查' }
  ] });
  const batch = await call('wait', { task_ids: tasks.map(task => task.task_id), timeout_ms: 9000 });
  for (const task of batch.tasks) {
    assert.equal(task.status, 'done', task.summary);
    assert.equal(task.task_dir, join(dir, '.agy-tasks', task.task_id));
    assert.equal(readFileSync(join(task.task_dir, 'origin'), 'utf8'), task.task_id);
    assert.ok(task.prepared_at);
  }
  const next = await call('launch', {
    title: '接续', brief: '复核', handoff_from: tasks[0].task_id, handoff_reason: '复用检查结果'
  });
  assert.equal(next.task_dir, tasks[0].task_dir);
  const result = await call('wait', { task_ids: [next.task_id], timeout_ms: 5000 });
  assert.equal(result.tasks[0].status, 'done');
  assert.equal(result.tasks[0].conversation_id, batch.tasks[0].conversation_id);
});

test('准备命令失败即结算，不把网络字样误判为可自动重放的模型故障', async t => {
  const { call } = harness(t, {
    AGY_MINI_TASK_ROOT: '.work',
    AGY_MINI_PREPARE: JSON.stringify([process.execPath, '-e', 'console.error("HTTP 500"); process.exit(1)'])
  });
  const { task_id } = await call('launch', { title: '准备失败', brief: '只读' });
  const { tasks } = await call('wait', { task_ids: [task_id], timeout_ms: 6000 });
  assert.equal(tasks[0].status, 'failed');
  assert.match(tasks[0].summary, /准备失败.*HTTP 500/);
  assert.equal(tasks[0].conversation_id, null);
  assert.equal(tasks[0].retry_health, undefined);
});
