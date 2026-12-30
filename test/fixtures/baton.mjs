import { randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as delay } from 'node:timers/promises';

const directory = process.env.AGY_MINI_HOME;
const names = ['dsh_send', 'dsh_wait', 'dsh_cancel', 'dsh_list_models'];
let ready = false;

async function call(name, args) {
  if (name === 'dsh_list_models') return { models: [{ name: 'fixture' }] };
  if (name === 'dsh_send') {
    const session_id = args.session_id || `session-${randomUUID()}`;
    const run_id = `hrun-${randomUUID()}`;
    const record = { ...args, run_id, session_id };
    appendFileSync(join(directory, 'sends.jsonl'), JSON.stringify(record) + '\n');
    writeFileSync(join(directory, run_id), JSON.stringify(record));
    if (args.message.includes('LOST_SEND')) process.exit(1);
    return { run_id, session_id, state: 'queued' };
  }
  const file = join(directory, args.run_id);
  const { run_id, session_id, mode, message } = JSON.parse(readFileSync(file, 'utf8'));
  if (name === 'dsh_cancel') {
    writeFileSync(`${file}.cancel`, 'yes');
    return { session_id, still_busy: false };
  }
  const ids = { run_id, session_id };
  if (message.includes('DROP_ONCE') && !existsSync(`${file}.drop`)) {
    writeFileSync(`${file}.drop`, 'yes');
    process.exit(1);
  }
  if (message.includes('NEED_INPUT') || message.includes('STEER_WAIT')) {
    await delay(100);
    if (message.includes('NEED_INPUT')) return { ...ids, state: 'waiting', needs_input: 'harness-ui' };
    return { ...ids, state: 'running', timed_out: true };
  }
  if (message.includes('STOPPED')) return { ...ids, state: 'failed', stopped_by_user: true };
  if (message.includes('INTERRUPTED')) return { ...ids, state: 'interrupted' };
  if (message.includes('NO_BALANCE')) return { ...ids, state: 'failed', error: 'insufficient balance' };
  if (message.includes('PLAIN_TEXT')) return { ...ids, state: 'completed', final_text: '需要核实结果' };
  const summary = mode === 'steer' ? '纠偏完成' : mode === 'followup' ? 'DeepSeek 续派完成' : 'DeepSeek 检查完成';
  const report = JSON.stringify({ status: 'done', summary, detail: message.slice(-400) });
  const left_running = message.includes('BACKGROUND') ? [{ labels: ['build'] }] : [];
  return { ...ids, state: 'completed', left_running, final_text: '```json\n' + report + '\n```' };
}

for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'notifications/initialized') {
    ready = true;
    continue;
  }
  let result;
  if (method === 'initialize') {
    result = { protocolVersion: params.protocolVersion, serverInfo: { name: 'dsh-baton', version: 'fixture' }, capabilities: { tools: {} } };
  } else if (!ready) process.exit(2);
  else if (method === 'tools/list') result = { tools: names.map(name => ({ name })) };
  else if (method === 'tools/call' && names.includes(params.name)) {
    const value = await call(params.name, params.arguments);
    result = { content: [{ type: 'text', text: JSON.stringify(value) }] };
  } else process.exit(3);
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
}
