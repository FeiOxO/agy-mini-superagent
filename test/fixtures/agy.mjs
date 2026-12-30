import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { setTimeout as wait } from 'node:timers/promises';

const args = process.argv.slice(2);
const index = args.indexOf('--conversation');
const conversation_id = index < 0 ? randomUUID() : args[index + 1];
function emit(event, value) {
  process.stdout.write(JSON.stringify({ event, conversation_id, [event]: value }) + '\n');
}
emit('init', { cwd: process.cwd(), tools: [] });
const input = JSON.parse(readFileSync(0, 'utf8'));
const prompt = input.message.content;
if (input.event !== 'user' || !args.includes('--no-server') || !process.env.AGY_MINI_RUN) process.exit(2);
emit('step_update', { step_type: 'tool_call', tool_info: { name: 'view_file' } });
if (prompt.includes('DENIED_FIXTURE')) {
  const error = 'permission check failed for mcp "agy-mini-superagent_ms/dispatch_report": user denied permission for mcp(agy-mini-superagent_ms/dispatch_report)';
  emit('step_update', { step_type: 'tool_call', tool_info: { name: 'call_mcp_tool', error } });
  emit('result', { status: 'SUCCESS', response: '' });
  process.exit(0);
}
if (prompt.includes('SLOW_FIXTURE')) await wait(10000);
if ((prompt.includes('RETRY_FIXTURE') && index < 0) || prompt.includes('OUTAGE_FIXTURE')) {
  emit('result', { status: 'ERROR', error: { code: 429, message: '为测试模拟限流' } });
  process.exit(1);
}
if (prompt.includes('FAIL_FIXTURE')) {
  emit('result', { status: 'ERROR', error: 'fixture exception' });
  process.exit(1);
}
const output = { status: 'done', summary: index < 0 ? '首次执行完成' : '续派完成', detail: prompt.slice(-300) };
emit('result', { status: 'SUCCESS', response: JSON.stringify(output), structured_output: output });
