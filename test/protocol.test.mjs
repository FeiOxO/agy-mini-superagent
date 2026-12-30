import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { lastReportDenied, parseResult } from '../src/worker.mjs';
import { Ledger } from '../src/ledger.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));

function harness(t, overrides = {}, { chat = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'mini mcp 测试-'));
  const configFile = join(dir, 'mcp_config.json');
  writeFileSync(configFile, JSON.stringify({
    mcpServers: { 'dsh-baton': { command: process.execPath, args: [join(root, 'test', 'fixtures', 'baton.mjs')] } }
  }));
  const env = {
    ...process.env, AGY_MINI_HOME: dir, AGY_MINI_WORKERS: '2',
    AGY_MINI_MCP_CONFIG: configFile,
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
  const config = JSON.parse(readFileSync(join(root, 'mcp_config.json'), 'utf8'));
  const args = chat ? config.mcpServers.ms.args.map(arg => arg.replace('${PLUGIN_ROOT}', root)) : ['src/mcp.mjs'];
  const child = spawn(process.execPath, args, { cwd: root, env, windowsHide: true });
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

const sends = dir => readFileSync(join(dir, 'sends.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));

test('混合执行端共享批次，DeepSeek 通过 MCP 收发、续派和交接，保留原会话', { timeout: 20000 }, async t => {
  const { call, hook, dir } = harness(t);
  const batch = await call('launch_many', { tasks: [
    { title: '核对', brief: '独立检查', executor: 'deepseek', model: 'fixture' },
    { title: '反重力汇总', brief: '整理两项', depends_on_index: [0] },
    { title: 'DeepSeek 复核', brief: '检查汇总', executor: 'deepseek', depends_on_index: [1] }
  ] });
  const task_ids = batch.tasks.map(task => task.task_id);
  const { tasks } = await call('wait', { task_ids });
  assert.deepEqual(tasks.map(task => task.status), ['done', 'done', 'done']);
  assert.deepEqual(tasks.map(task => task.executor), ['deepseek', 'antigravity', 'deepseek']);
  assert.notEqual(tasks[0].conversation_id, tasks[2].conversation_id);
  const [first, last] = sends(dir);
  assert.ok(first.new_session);
  assert.equal(first.cwd, dir);
  assert.equal(first.model, 'fixture');
  assert.match(last.message, /首次执行完成/);
  assert.match((await call('inspect', { task_id: task_ids[1] })).reports[0].detail, /DeepSeek 检查完成/);
  assert.ok(hook('PreInvocation').injectSteps);
  assert.deepEqual(hook('PreInvocation'), {});
  const task_id = task_ids[0];
  await call('message', { task_id, message: '补充检查' });
  const [continued] = (await call('wait', { task_ids: [task_id] })).tasks;
  assert.equal(continued.conversation_id, first.session_id);
  assert.notEqual(continued.deepseek_run_id, first.run_id);
  assert.equal(continued.summary, 'DeepSeek 续派完成');
  const handoff = { title: '交接', brief: '再核对', handoff_from: task_id, handoff_reason: '用户追问' };
  await assert.rejects(call('launch', { ...handoff, executor: 'antigravity' }), /原执行端/);
  const successor = await call('launch', handoff);
  assert.equal(successor.executor, 'deepseek');
  const [finished] = (await call('wait', { task_ids: [successor.task_id] })).tasks;
  assert.equal(finished.conversation_id, first.session_id);
  assert.equal(finished.summary, 'DeepSeek 续派完成');
});

test('DeepSeek 运行中纠偏跟随新运行号，授权等待占用并发位，取消传递至原会话', { timeout: 15000 }, async t => {
  const { call, dir } = harness(t);
  const launch = brief => call('launch', { title: 'DeepSeek', brief, executor: 'deepseek' });
  const first = await launch('STEER_WAIT');
  const second = await launch('NEED_INPUT');
  const task_ids = [first.task_id, second.task_id];
  try {
    for (let i = 0; i < 60; i++) {
      const tasks = (await call('list')).tasks;
      if (tasks.some(task => task.needs_input) && tasks.every(task => task.deepseek_run_id)) break;
      await delay(100);
    }
    const waiting = await call('inspect', { task_id: second.task_id });
    assert.equal(waiting.needs_input, true);
    assert.equal((await call('list')).running, 2);
    await call('message', { task_id: first.task_id, message: '补查边界', mode: 'steer' });
    await call('cancel', { task_id: second.task_id });
    const { tasks } = await call('wait', { task_ids, timeout_ms: 4000 });
    assert.equal(tasks[0].summary, '纠偏完成');
    assert.ok(tasks[0].last_steer_at);
    assert.equal(tasks[0].followups, 0);
    assert.equal(tasks[1].status, 'cancelled');
    assert.equal(readFileSync(join(dir, `${waiting.deepseek_run_id}.cancel`), 'utf8'), 'yes');
    const steering = sends(dir).filter(entry => entry.mode === 'steer');
    assert.equal(steering.length, 1);
    assert.equal(steering[0].run_id, tasks[0].deepseek_run_id);
    assert.equal(steering[0].session_id, tasks[0].conversation_id);
  } finally {
    for (const task of (await call('list')).tasks) {
      if (task.status === 'running') await call('cancel', { task_id: task.task_id });
    }
    await call('wait', { task_ids, timeout_ms: 4000 });
  }
});

test('MCP 断线只重连原运行，派发回包丢失、扣费失败及后台未结算均不重放', { timeout: 20000 }, async t => {
  const { call, dir } = harness(t);
  const cases = ['DROP_ONCE', 'LOST_SEND', 'NO_BALANCE', 'BACKGROUND', 'STOPPED', 'INTERRUPTED', 'PLAIN_TEXT'];
  const batch = await call('launch_many', { tasks: cases.map(brief => ({ title: brief, brief, executor: 'deepseek' })) });
  const result = await call('wait', { task_ids: batch.tasks.map(task => task.task_id) });
  assert.deepEqual(result.tasks.map(task => task.status), ['done', 'blocked', 'failed', 'blocked', 'cancelled', 'interrupted', 'ended']);
  assert.equal(sends(dir).length, cases.length);
  assert.match(result.tasks[1].summary, /派发未确认/);
});

test('缺失或禁用 dsh-baton 时明确受阻，执行端错误整批拒绝', { timeout: 10000 }, async t => {
  const { call, dir } = harness(t);
  const deepseek = { title: '检查', brief: '只读', executor: 'deepseek' };
  await assert.rejects(call('launch_many', { tasks: [deepseek, { ...deepseek, executor: 'other' }] }), /执行端/);
  await assert.rejects(call('launch', { ...deepseek, agent_preset: 'a' }), /agent_preset/);
  assert.equal((await call('list')).total, 0);
  for (const server of [undefined, { disabled: true }]) {
    writeFileSync(join(dir, 'mcp_config.json'), JSON.stringify({ mcpServers: { 'dsh-baton': server } }));
    const task = await call('launch', deepseek);
    const [finished] = (await call('wait', { task_ids: [task.task_id] })).tasks;
    assert.equal(finished.status, 'blocked');
    assert.match(finished.summary, /启用 dsh-baton/);
  }
});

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
  assert.match(batch.next_step, /结束本轮/);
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
  const continued = await call('launch', { title: '续派', brief: '再看一次', continue_task_id: task_ids[0] });
  assert.match(continued.next_step, /结束本轮/);
  const followup = await call('wait', { task_ids: [task_ids[0]], timeout_ms: 10000 });
  assert.equal(followup.tasks[0].conversation_id, all.tasks[0].conversation_id);
  assert.equal(followup.tasks[0].summary, '续派完成');
});

test('同一主会话连续三次派发，聊天里的 60 秒等待请求立即返回，三个子进程同时执行', { timeout: 18000 }, async t => {
  const { call, hook } = harness(t, { AGY_MINI_WORKERS: '6' }, { chat: true });
  const task_ids = [];
  try {
    for (const title of ['任务 A', '任务 B', '任务 C']) {
      const task = await call('launch', { title, brief: 'SLOW_FIXTURE' });
      assert.match(task.next_step, /结束本轮/);
      task_ids.push(task.task_id);
      const input = { task_ids: [task.task_id], timeout_ms: 60000 };
      const args = {
        ServerName: 'agy-mini-superagent_ms', ToolName: 'dispatch_wait',
        Arguments: task_ids.length === 1 ? JSON.stringify(input) : input
      };
      const patch = hook('PreToolUse', { toolCall: { name: 'call_mcp_tool', args } }).overwrite.Arguments;
      const params = typeof patch === 'string' ? JSON.parse(patch) : patch;
      assert.equal(params.timeout_ms, 0);
      const snapshot = await call('wait', params);
      assert.equal(snapshot.pending, true);
      assert.equal(snapshot.timed_out, false);
      assert.match(snapshot.next_step, /结束本轮/);
    }
    let board;
    for (let i = 0; i < 55; i++) {
      board = await call('list');
      if (board.tasks.every(task => task.activity === 'view_file')) break;
      await delay(100);
    }
    assert.equal(board.running, 3);
    assert.equal(board.max_workers, 6);
    assert.equal(board.tasks.length, 3);
    assert.ok(board.tasks.every(task => task.activity === 'view_file' && task.conversation_id));
    assert.equal(new Set(board.tasks.map(task => task.conversation_id)).size, 3);
    assert.equal((await call('wait', { task_ids })).pending, true);
    const withoutHook = await call('wait', { task_ids, timeout_ms: 60000 });
    assert.equal(withoutHook.pending, true);
    assert.equal(withoutHook.timed_out, false);
    const timed = await call('wait', { task_ids, wait_for_completion: true, timeout_ms: 20 });
    assert.equal(timed.timed_out, true);
    assert.equal(timed.pending, true);
    await assert.rejects(call('wait', { task_ids, wait_for_completion: 'true' }), /布尔值/);
  } finally {
    for (const task_id of task_ids) {
      const task = await call('inspect', { task_id });
      if (['queued', 'running'].includes(task.status)) await call('cancel', { task_id });
    }
    if (task_ids.length) await call('wait', { task_ids, wait_for_completion: true, timeout_ms: 5000 });
  }
});

test('直接工具和通用 MCP 入口只在明确选择同步等待时保留等待时长', { timeout: 14000 }, async t => {
  const { call, hook, key } = harness(t, {}, { chat: true });
  const { task_id } = await call('launch', { title: '同步等待', brief: '检查' });
  const args = { task_ids: [task_id], timeout_ms: 60000 };
  const name = 'mcp_agy-mini-superagent_ms_dispatch_wait';
  const fast = hook('PreToolUse', { toolCall: { name, args } });
  assert.deepEqual(fast.overwrite, { dispatch_context: key, timeout_ms: 0, wait_for_completion: false });
  const sync = { ...args, wait_for_completion: true };
  const direct = hook('PreToolUse', { toolCall: { name, args: sync } });
  assert.deepEqual(direct.overwrite, { dispatch_context: key });
  const lazy = hook('PreToolUse', { toolCall: {
    name: 'call_mcp_tool', args: { ServerName: 'agy-mini-superagent_ms', ToolName: 'dispatch_wait', Arguments: JSON.stringify(sync) }
  } });
  const params = JSON.parse(lazy.overwrite.Arguments);
  assert.deepEqual(params, { ...sync, dispatch_context: key });
  const complete = await call('wait', params);
  assert.equal(complete.pending, false);
  assert.equal(complete.tasks[0].status, 'done');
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
  assert.equal(parseResult({ status: 'SUCCESS', structured_output: {}, response: '{"status":"done","summary":"已核验"}' }).status, 'done');
  assert.equal(parseResult({ status: 'SUCCESS', response: '已返回文本' }).status, 'ended');
  assert.equal(parseResult({ status: 'ERROR', error: 'offline' }).status, 'failed');
  assert.equal(parseResult({ status: 'WAITING', response: '请授权' }).status, 'blocked');
  assert.equal(parseResult({ status: 'INTERRUPTED' }).status, 'interrupted');
});

test('报告权限被拒且 CLI 返回空成功时任务受阻，取消依赖并向主会话送达一次', { timeout: 12000 }, async t => {
  const { call, hook } = harness(t);
  const batch = await call('launch_many', { tasks: [
    { title: '报告被拒', brief: 'DENIED_FIXTURE' },
    { title: '等待报告', brief: '整理结论', depends_on_index: [0] }
  ] });
  const { tasks } = await call('wait', { task_ids: batch.tasks.map(task => task.task_id), timeout_ms: 5000 });
  assert.deepEqual(tasks.map(task => task.status), ['blocked', 'cancelled']);
  assert.match(tasks[0].summary, /拒绝了 dispatch_report/);
  assert.equal(tasks[0].retry_health, undefined);
  assert.equal(tasks[1].attempt, 0);
  assert.match(hook('PreInvocation').injectSteps[0].systemMessage.systemMessage, /blocked.*cancelled/);
  assert.deepEqual(hook('PreInvocation'), {});
});

test('仅识别本轮最后一条报告权限拒绝，保留独立的结构化结论', t => {
  const error = 'user denied permission for mcp(agy-mini-superagent_ms/dispatch_report)';
  const done = { status: 'done', summary: '完成', detail: '核对通过' };
  assert.deepEqual(parseResult({ status: 'SUCCESS', error, structured_output: done }), done);
  assert.equal(parseResult({ status: 'SUCCESS', error }).status, 'blocked');
  assert.equal(parseResult({ status: 'ERROR', error: { message: error } }).status, 'blocked');
  assert.equal(parseResult({ status: 'SUCCESS', error: error.replace('dispatch_report', 'other') }).status, 'ended');
  const brain = mkdtempSync(join(tmpdir(), 'mini-cli-'));
  t.after(() => rmSync(brain, { recursive: true, force: true }));
  const session = '01234567-89ab-cdef-0123-456789abcdef';
  const logs = join(brain, session, '.system_generated', 'logs');
  mkdirSync(logs, { recursive: true });
  const file = join(logs, 'transcript.jsonl');
  const started = Date.now() - 1000;
  const step = JSON.stringify({ created_at: new Date(started).toISOString(), status: 'ERROR', error });
  assert.equal(lastReportDenied(session, started, brain), false);
  writeFileSync(file, `${'x'.repeat(6000)}\n${step}\r\n`);
  assert.equal(lastReportDenied(session, started, brain), true);
  assert.equal(lastReportDenied(session, started + 1000, brain), false);
  writeFileSync(file, `${step}\n{"status":"DONE"}\n`);
  assert.equal(lastReportDenied(session, started, brain), false);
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
