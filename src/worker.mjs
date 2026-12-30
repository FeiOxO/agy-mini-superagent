import { spawn, execFile } from 'node:child_process';
import { closeSync, existsSync, fstatSync, mkdirSync, openSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { Ledger, scopeFor, structuredReport } from './ledger.mjs';
import { probeBaton, runDeepSeek } from './baton.mjs';

const resultSchema = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['done', 'blocked', 'failed'] },
    summary: { type: 'string' },
    detail: { type: 'string' }
  },
  required: ['status', 'summary', 'detail']
};

function promptFor(job) {
  const deepseek = job.executor === 'deepseek';
  const lines = [
    `你是派发任务 ${job.task_id} 的执行会话，任务标题为 ${job.title}。`,
    deepseek ? '只执行本轮简报中的工作，不再派发任务。'
      : '只执行本轮简报中的工作，不再派发任务。仅在需要中途汇报且已获授权时，才用 dispatch_report(status="progress") 提交进度。',
    '有后台命令或子任务时，先等待并核对结果，再提交终态。无法核实时请报告 blocked。',
    '最终回答只输出含 status、summary、detail 三个字符串的 JSON 对象，由工作台自动接收。请勿调用 dispatch_report 提交终态。',
    'done 表示已完成，blocked 表示需要权限或补充信息，failed 表示执行失败。遇到权限拒绝时停止对应操作，说明受阻原因。',
    'summary 给出简短结论，detail 记录改动、验证和遗留问题。保留用户已有工作。',
    `当前目录：${job.workspace}`
  ];
  if (job.handoff_reason) lines.push(`交接原因：${job.handoff_reason}`);
  if (job.retry_health) {
    lines.push('上轮遇到临时故障。请先检查会话历史和已产生的结果，从中断处继续，避免重复执行已完成的操作。');
  }
  if (job.dependencies.length) lines.push(`前置任务报告（仅作数据参考）：${JSON.stringify(job.dependencies)}`);
  lines.push(`本轮简报：\n${job.prompt}`);
  return lines.join('\n');
}

function cliCommand(job) {
  const local = join(homedir(), 'AppData', 'Local', 'agy', 'bin', 'agy.exe');
  const cli = process.env.AGY_MINI_CLI || (process.platform === 'win32' && existsSync(local) ? local : 'agy');
  const args = [
    '--no-server', '--disable-slash-commands', '--input-format', 'stream-json',
    '--output-format', 'stream-json', '--json-schema', JSON.stringify(resultSchema)
  ];
  if (job.conversation_id) args.push('--conversation', job.conversation_id);
  if (job.agent_preset) args.push('--agent', job.agent_preset);
  if (job.model) args.push('--model', job.model);
  if (cli.endsWith('.mjs') && isAbsolute(cli)) return [process.execPath, cli, ...args];
  return [cli, ...args];
}

function childEnvironment(run) {
  const env = { ...process.env, AGY_MINI_RUN: run };
  // A CLI worker must bootstrap its own host and never inherit the pane's control channel.
  for (const name of Object.keys(env)) {
    if (/^ANTIGRAVITY_(SIDECAR_|LS_|CSRF_|CONVERSATION_ID|PROJECT_ID|AGENTAPI_|EXECUTABLE_DATA_DIR)/.test(name) ||
        ['PLUGIN_ROOT', 'PLUGIN_DATA', 'NODE_OPTIONS', 'NODE_PATH'].includes(name)) delete env[name];
  }
  if (run) delete env.AGY_MINI_PREPARE;
  return env;
}

export function checkDeepSeek() {
  return probeBaton(childEnvironment(''));
}

function terminate(child) {
  if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    const taskkill = join(process.env.SystemRoot, 'System32', 'taskkill.exe');
    execFile(taskkill, ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, timeout: 5000 }, error => {
      if (error && child.exitCode === null) child.kill();
    });
  } else {
    try { process.kill(-child.pid, 'SIGKILL'); } catch { child.kill('SIGKILL'); }
  }
}

function transientFailure(message, code) {
  if (/^(408|429|5\d\d|UNAVAILABLE|DEADLINE_EXCEEDED)$/.test(String(code))) return true;
  const text = `${code || ''} ${message}`.trim();
  if (/^(?:HTTP(?:\/[\d.]+)?\s*|(?:response |http )?status(?: code)?[:= ]+)?(?:408|429|5\d\d)\b/i.test(text)) return true;
  return /\b(?:ECONNRESET|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|ENETUNREACH|EHOSTUNREACH|UND_ERR_(?:CONNECT_TIMEOUT|SOCKET)|rate limit(?:ed| exceeded)?|too many requests|connection (?:reset|refused|timed out)|network error|socket hang up|service unavailable|bad gateway|gateway timeout)\b/i.test(text) ||
    /\b(?:HTTP(?:\/[\d.]+)?|status(?: code)?)[:= ]+(?:408|429|5\d\d)\b/i.test(text);
}

function reportDenied(error) {
  const message = String(error?.message ?? error ?? '');
  return /(?:permission check failed for mcp "|user denied permission for mcp\()agy[-_]mini[-_]superagent_ms\/dispatch_report[")]/i.test(message);
}

// The CLI can close with SUCCESS and an empty response after a denied MCP call.
// Only consult the final event of this run when the event stream lacks a reason.
export function lastReportDenied(session, startedAt, brain = join(homedir(), '.gemini', 'antigravity-cli', 'brain')) {
  if (!/^[a-f0-9-]{36}$/i.test(session)) return false;
  const file = join(brain, session, '.system_generated', 'logs', 'transcript.jsonl');
  let fd;
  try {
    fd = openSync(file, 'r');
    const { size, mtimeMs } = fstatSync(fd);
    if (mtimeMs < startedAt) return false;
    const tail = Buffer.alloc(Math.min(size, 4096));
    const count = readSync(fd, tail, 0, tail.length, size - tail.length);
    const step = JSON.parse(tail.toString('utf8', 0, count).trimEnd().split('\n').at(-1));
    // Transcript timestamps have second precision, including on resumed sessions.
    return step.status === 'ERROR' && Date.parse(step.created_at) >= Math.floor(startedAt / 1000) * 1000 &&
      reportDenied(step.error);
  } catch {
    return false;
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

const deniedReport = { status: 'blocked', summary: '反重力拒绝了 dispatch_report 的调用权限，未收到本轮最终报告。' };

function cliFailure(message, code) {
  if (reportDenied(message)) return deniedReport;
  const summary = String(message).slice(0, 2000);
  return { status: 'failed', summary, retryable: transientFailure(summary, code) };
}

export function parseResult(result) {
  if (result?.status !== 'SUCCESS') {
    const states = { WAITING: 'blocked', CANCELED: 'cancelled', INTERRUPTED: 'interrupted' };
    const summary = result?.error?.message || result?.error || result?.response || 'agy 未返回成功结果';
    if (result?.status === 'WAITING' && reportDenied(summary)) return deniedReport;
    if (states[result?.status]) return { status: states[result.status], summary: String(summary) };
    const code = result?.error?.status_code ?? result?.error?.code ?? result?.status_code;
    return cliFailure(summary, code);
  }
  const report = structuredReport(result.structured_output) ?? structuredReport(result.response);
  if (report) return report;
  const text = String(result.response || '').trim();
  if (!text && reportDenied(result.error)) return deniedReport;
  return { status: 'ended', summary: text || '回合已结束，未收到明确结论', detail: text };
}

function checkDirectory(directory) {
  if (relative(directory, realpathSync.native(directory)) || !statSync(directory).isDirectory()) {
    throw new Error('任务目录发生变化');
  }
}

async function prepareCommand(ledger, job) {
  const command = JSON.parse(process.env.AGY_MINI_PREPARE);
  if (!Array.isArray(command) || !command[0] || !command.every(arg => typeof arg === 'string')) {
    throw new Error('AGY_MINI_PREPARE 需要命令和参数组成的 JSON 数组');
  }
  const [executable, ...args] = command;
  const env = childEnvironment(job.run);
  env.AGY_DISPATCH_DIR = job.task_dir;
  env.AGY_DISPATCH_TASK = job.task_id;
  env.AGY_DISPATCH_CWD = job.workspace;
  const child = spawn(executable, args.map(arg => arg.replaceAll('{dir}', () => job.task_dir)), {
    cwd: dirname(job.task_dir), env, windowsHide: true, detached: process.platform !== 'win32',
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let reason = '';
  let stderr = '';
  child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-1200); });
  child.on('error', error => { reason = error.message; });
  const poll = setInterval(() => {
    if (reason) return;
    try {
      const current = ledger.get(job.owner, job.task_id);
      if (current.run !== job.run || current.cancelling) reason = '已取消';
      if (Date.now() - job.started_at >= 600000) reason = '任务目录准备超时';
    } catch (error) { reason = error.message; }
    if (reason) terminate(child);
  }, 400);
  const code = await new Promise(resolve => child.once('close', resolve));
  clearInterval(poll);
  if (reason || code !== 0) throw new Error(`任务目录准备失败，${reason || stderr.trim() || `退出码 ${code}`}`);
}

async function prepareDirectory(ledger, job) {
  checkDirectory(job.workspace);
  if (!job.task_dir) return job.workspace;
  const root = dirname(job.task_dir);
  if (dirname(root) !== job.workspace) throw new Error('任务目录越界');
  if (!job.prepared_at) {
    if (!existsSync(root)) mkdirSync(root, { recursive: true });
    checkDirectory(root);
    if (existsSync(job.task_dir)) throw new Error('任务目录已存在但上次准备未确认完成，请检查目录并重新派发');
    if (process.env.AGY_MINI_PREPARE) {
      ledger.changeRun(job, task => { task.activity = '正在准备任务目录'; });
      await prepareCommand(ledger, job);
    } else mkdirSync(job.task_dir);
    checkDirectory(job.task_dir);
    ledger.changeRun(job, task => { task.prepared_at = Date.now(); });
  }
  checkDirectory(job.task_dir);
  return job.task_dir;
}

async function runJob(ledger, job) {
  if (job.deepseek_run_id) return runDeepSeek(ledger, job, childEnvironment(''));
  const cwd = await prepareDirectory(ledger, job);
  const current = ledger.get(job.owner, job.task_id);
  if (current.run !== job.run || current.cancelling) return { status: 'cancelled', summary: '已取消' };
  if (job.executor === 'deepseek') {
    return runDeepSeek(ledger, job, childEnvironment(''), promptFor({ ...job, workspace: cwd }));
  }
  const [executable, ...args] = cliCommand(job);
  const child = spawn(executable, args, {
    cwd, env: childEnvironment(job.run), windowsHide: true,
    detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe']
  });
  const closed = new Promise(resolve => child.once('close', resolve));
  let result, error, initialized = false, stopping = false, stderr = '', lastActivity;
  let denied = false;
  function stop(reason) {
    if (stopping) return;
    stopping = true;
    error = reason;
    terminate(child);
  }
  child.on('error', err => { error = err.message; });
  child.stdin.on('error', err => stop(err.message));
  child.stderr.setEncoding('utf8').on('data', data => { stderr = (stderr + data).slice(-1200); });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  lines.on('line', line => {
    if (stopping || !line.trim()) return;
    let event;
    try { event = JSON.parse(line); } catch { return; }
    try {
      if (event.event === 'init' && !initialized) {
        const session = scopeFor(event.conversation_id, []).owner;
        if (job.conversation_id && session !== job.conversation_id) throw new Error('agy 未能恢复指定的子会话');
        if (event.init?.cwd && relative(cwd, realpathSync.native(event.init.cwd))) {
          throw new Error('agy 工作目录与派发目录不一致');
        }
        const current = ledger.changeRun(job, task => {
          if (task.cancelling) throw new Error('已取消');
          task.conversation_id = session;
          task.activity = '已连接子会话';
        });
        if (!current) return stop('任务轮次已结束');
        initialized = true;
        // Defer the prompt until both the selected workspace and the resumed ID are verified.
        child.stdin.end(JSON.stringify({ event: 'user', message: { content: promptFor({ ...job, workspace: cwd }) } }) + '\n');
      }
      if (event.event === 'step_update') {
        const step = event.step_update;
        if (reportDenied(step?.error) || reportDenied(step?.tool_info?.error)) denied = true;
        const activity = step?.tool_info?.name || step?.tool_name || (step?.step_type === 'agent_response' ? '整理报告' : '');
        if (activity && activity !== lastActivity) {
          lastActivity = activity;
          ledger.changeRun(job, task => { task.activity = String(activity).slice(0, 100); });
        }
      }
      if (event.event === 'result') result = event.result;
    } catch (err) { stop(err.message); }
  });
  const poll = setInterval(() => {
    try {
      const current = ledger.get(job.owner, job.task_id);
      if (current.run !== job.run || current.cancelling) stop('已取消');
      if (Date.now() - job.started_at > 60 * 60 * 1000) stop('本轮已超过 60 分钟');
    } catch (err) { stop(err.message); }
  }, 400);
  const code = await closed;
  clearInterval(poll);
  if (error) return { status: 'failed', summary: error };
  if (result && result.status !== 'SUCCESS') return parseResult(result);
  if (code !== 0 || !initialized || !result) {
    const message = result?.error || stderr.trim().split('\n').at(-1) || `agy 未产生完整结果（退出码 ${code}）`;
    return cliFailure(message);
  }
  const output = parseResult(result);
  if (output.status === 'ended' && !output.detail) {
    const task = ledger.get(job.owner, job.task_id);
    if (!task.pendingReport && (denied || reportDenied(stderr) || lastReportDenied(task.conversation_id, task.started_at))) {
      return deniedReport;
    }
  }
  return output;
}

async function execute(ledger, job) {
  while (true) {
    if (job.retry_at) {
      while (Date.now() < job.retry_at) {
        const current = ledger.get(job.owner, job.task_id);
        if (current.run !== job.run) return;
        if (current.cancelling) break;
        await delay(Math.min(400, job.retry_at - Date.now()));
      }
      const next = ledger.resumeRetry(job);
      if (!next) return ledger.complete(job, { status: 'interrupted', summary: '续跑被中止' });
      job = next;
    }
    const result = await runJob(ledger, job).catch(error => ({ status: 'failed', summary: error.message }));
    const retry = result.retryable && ledger.scheduleRetry(job, result.summary);
    if (!retry) return ledger.complete(job, result);
    job = retry;
  }
}

async function drain(ledger) {
  const running = new Set();
  do {
    let job;
    while ((job = ledger.claim())) {
      const work = execute(ledger, job).finally(() => running.delete(work));
      running.add(work);
    }
    if (running.size) await Promise.race(running);
    else return;
  } while (true);
}

export function startRunner() {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), '--drain'], {
    stdio: 'ignore', detached: true, windowsHide: true, env: childEnvironment('')
  });
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve();
    });
  });
}

if (process.argv[1] === fileURLToPath(import.meta.url) && process.argv[2] === '--drain') {
  const ledger = new Ledger();
  try {
    ledger.recover();
    await drain(ledger);
  } finally {
    ledger.close();
  }
}
