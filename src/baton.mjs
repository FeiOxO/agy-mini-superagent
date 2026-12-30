import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { requireText, structuredReport, version } from './ledger.mjs';

const required = ['dsh_send', 'dsh_wait', 'dsh_cancel'];

function configuration() {
  const path = process.env.AGY_MINI_MCP_CONFIG || join(homedir(), '.gemini', 'config', 'mcp_config.json');
  if (!isAbsolute(path)) throw new Error('AGY_MINI_MCP_CONFIG 需要绝对路径');
  let server;
  try {
    const config = JSON.parse(readFileSync(path, 'utf8').replace(/^\uFEFF/, ''));
    server = config.mcpServers?.['dsh-baton'];
  } catch {
    throw new Error('无法读取反重力的 mcp_config.json，请检查 dsh-baton 配置');
  }
  if (!server || server.disabled || server.enabled === false) throw new Error('请在反重力 MCP 配置中启用 dsh-baton');
  const args = server.args ?? [];
  if (typeof server.command !== 'string' || !server.command || !Array.isArray(args) || !args.every(arg => typeof arg === 'string')) {
    throw new Error('dsh-baton 需要本机 stdio 的 command 和 args 配置');
  }
  return server;
}

// The executable and environment come only from the user's MCP configuration.
// Each worker has one connection and one outstanding request at a time.
export async function connectBaton(env, probe = false) {
  const server = configuration();
  const child = spawn(server.command, server.args ?? [], {
    cwd: homedir(), windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      ...env, ...server.env, DSH_BATON_WAIT_S: '2',
      ...(probe ? { DSH_BATON_LAUNCH_WAIT_S: '0' } : {})
    }
  });
  let sequence = 0;
  let pending;
  let closed;
  const fail = error => {
    closed = error;
    pending?.reject(error);
  };
  child.once('error', fail);
  child.stdin.on('error', fail);
  child.once('close', () => fail(new Error('dsh-baton MCP 连接已断开')));
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('error', fail);
  lines.on('line', line => {
    let reply;
    try { reply = JSON.parse(line); } catch { return; }
    if (!pending || reply.id !== pending.id || reply.jsonrpc !== '2.0') return;
    if (reply.error) pending.reject(new Error(reply.error.message));
    else pending.resolve(reply.result);
  });

  function write(message) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  }

  async function request(method, params, timeout = 15000) {
    if (closed) throw closed;
    const id = ++sequence;
    const timer = setTimeout(() => {
      write({ method: 'notifications/cancelled', params: { requestId: id } });
      fail(new Error(`dsh-baton ${params.name ?? method} 响应超时`));
    }, timeout);
    try {
      return await new Promise((resolve, reject) => {
        pending = { id, resolve, reject };
        write({ id, method, params });
      });
    } finally {
      clearTimeout(timer);
      pending = null;
    }
  }

  function close() {
    child.stdin.end();
    if (child.exitCode === null) {
      const timer = setTimeout(() => child.kill(), 2500);
      timer.unref();
      child.once('close', () => clearTimeout(timer));
    }
  }

  try {
    const init = await request('initialize', {
      protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'agy-mini-superagent', version }
    });
    if (init?.serverInfo?.name !== 'dsh-baton') throw new Error('MCP 服务身份与 dsh-baton 不符');
    write({ method: 'notifications/initialized' });
    const { tools } = await request('tools/list', {});
    const enabled = name => tools.some(tool => tool.name === name) && !server.disabledTools?.includes(name) &&
      (!server.enabledTools || server.enabledTools.includes(name)) && !server.tools?.[name]?.disabled;
    for (const name of required) {
      if (!enabled(name)) throw new Error(`dsh-baton 缺少可用工具 ${name}`);
    }
    async function call(name, args) {
      if (!enabled(name)) throw new Error(`dsh-baton 工具不可用 ${name}`);
      const timeout = name === 'dsh_send' ? 90000 : name === 'dsh_cancel' ? 45000 : 20000;
      const reply = await request('tools/call', { name, arguments: args }, timeout);
      const text = reply?.content?.find(item => item.type === 'text')?.text;
      if (reply?.isError) throw new Error(text || `${name} 调用失败`);
      if (reply?.structuredContent) return reply.structuredContent;
      try { return JSON.parse(text); } catch { throw new Error(`${name} 未返回有效的 JSON 结果`); }
    }
    return { call, close, version: init.serverInfo.version };
  } catch (error) {
    close();
    throw error;
  }
}

export async function probeBaton(env) {
  const client = await connectBaton(env, true);
  try {
    await client.call('dsh_list_models', {});
    return { connected: true, message: `已连接 DeepSeek Harness · dsh-baton ${client.version}` };
  } catch (error) {
    const message = /EPERM|permission denied/i.test(error.message) ? '本机拒绝了 MCP 到 Harness 的连接，请检查访问权限。'
      : 'MCP 已连接。请打开 DeepSeek Harness 并启用 dsh-baton-host，派发时会再次连接。';
    return { connected: false, message };
  } finally {
    client.close();
  }
}

function finalReport(result) {
  const text = String(result.final_text ?? '').trim();
  const detail = text || String(result.error ?? '');
  if (result.stopped_by_user || result.state === 'cancelled') return { status: 'cancelled', summary: '已在 DeepSeek Harness 中停止', detail };
  if (result.state === 'interrupted') return { status: 'interrupted', summary: 'DeepSeek Harness 运行中断', detail };
  if (result.state === 'failed') return { status: 'failed', summary: String(result.error || text || 'DeepSeek 执行失败'), detail };
  if (result.state !== 'completed') return { status: 'blocked', summary: `请在 DeepSeek Harness 核实运行状态（${result.state}）`, detail };
  if (result.left_running?.length || result.goal?.phase === 'active') {
    return { status: 'blocked', summary: 'DeepSeek 会话仍有后台工作，请在 Harness 中核实', detail };
  }
  const response = text.replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1');
  return structuredReport(response) ?? { status: 'ended', summary: text || 'DeepSeek 未返回明确结论', detail: text };
}

function activity(result) {
  if (result.harness_down) return '请重新打开 DeepSeek Harness，正在等待恢复';
  if (result.needs_input === 'answer' || result.question) {
    const question = result.question?.questions?.[0]?.question ?? '';
    return `请在 DeepSeek Harness 中回答问题。${question}`.slice(0, 500);
  }
  if (result.state === 'waiting' || result.needs_input) return '请在 DeepSeek Harness 中处理授权或提问';
  if (result.state === 'queued') return '已进入 DeepSeek Harness 队列';
  if (result.waiting_on?.length) return 'DeepSeek 正在等待后台工作';
  return 'DeepSeek 正在执行';
}

function rememberRun(ledger, job, result) {
  const runId = requireText(result.run_id, 'DeepSeek 运行 ID', 256);
  const session = result.session_id || job.conversation_id;
  if (job.conversation_id && session !== job.conversation_id) throw new Error('DeepSeek 返回的会话与原任务不符');
  job.deepseek_run_id = runId;
  job.conversation_id = session;
  if (!ledger.changeRun(job, task => {
    task.deepseek_run_id = runId;
    task.conversation_id = session;
    task.activity = activity(result);
  })) throw new Error('任务轮次已结束');
}

async function follow(client, ledger, job) {
  while (true) {
    const current = ledger.get(job.owner, job.task_id);
    if (current.run !== job.run) return { status: 'interrupted', summary: '运行已由其他调度器接管' };
    const run_id = job.deepseek_run_id;
    if (current.cancelling) {
      const stopped = await client.call('dsh_cancel', { run_id });
      if (stopped.still_busy) throw new Error('取消后 Harness 会话仍在执行');
      return { status: 'cancelled', summary: '已取消' };
    }
    const result = await client.call('dsh_wait', { run_id });
    if (result.run_id && result.run_id !== run_id) throw new Error('DeepSeek 返回了其他运行的结果');
    if (result.session_id && job.conversation_id && result.session_id !== job.conversation_id) throw new Error('DeepSeek 会话不匹配');
    if (!job.conversation_id && result.session_id) rememberRun(ledger, job, result);
    if (!result.timed_out && !result.needs_input && !['queued', 'running', 'waiting'].includes(result.state)) {
      return finalReport(result);
    }
    if (Date.now() - job.started_at > 3600000) {
      const stopped = await client.call('dsh_cancel', { run_id });
      if (stopped.still_busy) throw new Error('超时后 Harness 会话仍在执行');
      return { status: 'interrupted', summary: '已达到 60 分钟上限，已停止 DeepSeek 任务' };
    }
    const waiting = !!result.needs_input || result.state === 'waiting';
    const label = waiting && current.needs_input && !result.needs_input ? current.activity : activity(result);
    if (current.activity !== label || !!current.needs_input !== waiting) {
      ledger.changeRun(job, task => {
        task.activity = label;
        task.needs_input = waiting;
      });
    }
    if (waiting || result.harness_down || !job.conversation_id) continue;
    const message = ledger.takeDeepSeekSteer(job);
    if (!message) continue;
    // A steering send returns a new run ID for the same turn. Never replay it after a lost reply.
    try {
      const sent = await client.call('dsh_send', { session_id: job.conversation_id, mode: 'steer', message });
      rememberRun(ledger, job, sent);
    } catch (error) {
      ledger.changeRun(job, task => ledger.record(task, {
        status: 'progress', summary: 'DeepSeek 未确认收到纠偏，请核实会话记录', detail: `${message}\n${error.message}`
      }));
      throw error;
    }
    ledger.changeRun(job, task => { task.last_steer_at = Date.now(); });
  }
}

export async function runDeepSeek(ledger, job, env, message) {
  let client;
  let sending = false;
  try {
    if (!job.deepseek_run_id) {
      ledger.changeRun(job, task => { task.activity = '正在连接 DeepSeek Harness'; });
      client = await connectBaton(env);
      const current = ledger.get(job.owner, job.task_id);
      if (current.run !== job.run || current.cancelling) return { status: 'cancelled', summary: '已取消' };
      const target = job.conversation_id ? { session_id: job.conversation_id, mode: 'followup' }
        : { cwd: job.task_dir || job.workspace, new_session: true };
      sending = true;
      const result = await client.call('dsh_send', { ...target, message, model: job.model });
      rememberRun(ledger, job, result);
      sending = false;
    }
    // Reconnect to the saved run only. A connection failure is never permission to submit another task.
    const delays = [1000, 3000];
    while (true) {
      try {
        client ??= await connectBaton(env);
        return await follow(client, ledger, job);
      } catch (error) {
        client?.close();
        client = null;
        if (!delays.length) throw error;
        ledger.changeRun(job, task => { task.activity = '正在重新连接 DeepSeek Harness'; });
        await delay(delays.shift());
      }
    }
  } catch (error) {
    const summary = job.deepseek_run_id ? '无法确认 DeepSeek 运行状态，请重新连接原任务'
      : sending ? 'DeepSeek 派发未确认，请在 Harness 中核实后再重试' : 'DeepSeek MCP 连接失败';
    return { status: 'blocked', summary: `${summary}。${error.message}`, unconfirmed: sending || !!job.deepseek_run_id };
  } finally {
    client?.close();
  }
}
