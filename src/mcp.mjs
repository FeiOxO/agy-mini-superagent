import { createInterface } from 'node:readline';
import { Ledger, scopeFor, version } from './ledger.mjs';
import { tools, operate } from './tools.mjs';
import { startRunner } from './worker.mjs';

const db = new Ledger();
const run = process.env.AGY_MINI_RUN;
const chat = process.argv.includes('--chat');
const available = run ? tools.filter(tool => ['dispatch_report', 'dispatch_workspaces'].includes(tool.name)) : tools;
const pending = new Map();
const versions = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

function send(id, result, error) {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result, error }) + '\n');
}

async function receive(line) {
  let request;
  try { request = JSON.parse(line); } catch {
    return send(null, undefined, { code: -32700, message: 'Parse error' });
  }
  if (request?.jsonrpc !== '2.0' || typeof request.method !== 'string') {
    return send(null, undefined, { code: -32600, message: 'Invalid Request' });
  }
  const { id, method, params = {} } = request;
  if (method === 'notifications/cancelled') pending.get(params.requestId)?.abort();
  if (id === undefined) return;
  switch (method) {
    case 'initialize':
      return send(id, {
        protocolVersion: versions.includes(params.protocolVersion) ? params.protocolVersion : versions[0],
        capabilities: { tools: {} }, serverInfo: { name: 'agy-mini-superagent', version }
      });
    case 'ping':
      return send(id, {});
    case 'tools/list':
      return send(id, { tools: available });
    case 'tools/call': {
      const controller = new AbortController();
      pending.set(id, controller);
      try {
        if (!available.some(tool => tool.name === params.name)) throw new Error('工具不可用');
        const args = params.arguments ?? {};
        // Standalone MCP clients predate the chat opt-in and expect a timed wait.
        if (!chat && params.name === 'dispatch_wait' && args.wait_for_completion === undefined) {
          args.wait_for_completion = true;
        }
        const envOwner = process.env.ANTIGRAVITY_CONVERSATION_ID;
        const scope = args.dispatch_context || !envOwner
          ? db.context(args.dispatch_context)
          : scopeFor(envOwner, [process.cwd()], run);
        if (run && scope.run !== run) throw new Error('执行会话身份不匹配');
        const result = await operate(db, scope, params.name, args, controller.signal);
        return send(id, { content: [{ type: 'text', text: JSON.stringify(result) }] });
      } catch (error) {
        return send(id, { isError: true, content: [{ type: 'text', text: error.message }] });
      } finally { pending.delete(id); }
    }
    default:
      return send(id, undefined, { code: -32601, message: 'Method not found' });
  }
}

if (!run && db.recover()) await startRunner();
const input = createInterface({ input: process.stdin, crlfDelay: Infinity });
const calls = new Set();
for await (const line of input) {
  if (!line.trim()) continue;
  const call = receive(line).catch(error => console.error(error.message)).finally(() => calls.delete(call));
  calls.add(call);
}
await Promise.allSettled(calls);
db.close();
