import { scopeFor } from '../../src/ledger.mjs';
import { operate } from '../../src/tools.mjs';
import { checkDeepSeek, startRunner } from '../../src/worker.mjs';

const actions = new Set(['launch', 'launch_many', 'inspect', 'message', 'retry', 'cancel', 'archive', 'restore']);

export function registerBoard(app, db) {
  function current(data) {
    const owner = data.conversationId || app.config.conversationId;
    if (!owner) throw new Error('请先选择一个反重力会话');
    const saved = db.session(owner);
    const paths = Array.isArray(data.folders) && data.folders.length ? data.folders : saved?.roots ?? [];
    const scope = scopeFor(owner, paths, saved?.run);
    if (db.worker(scope)) throw new Error('请回到派发任务的主会话查看工作台');
    return scope;
  }

  app.api('/api/board', data => {
    const scope = current(data);
    return { ...db.list(scope, { archived: true, limit: Infinity }), folders: scope.roots };
  });

  app.api('/api/action', async data => {
    const scope = current(data);
    if (data.action === 'target') return { target: db.setTarget(scope, data.args?.target) };
    if (data.action === 'deepseek') return checkDeepSeek();
    if (data.action === 'workers') {
      if (db.setWorkers(data.args?.max_workers)) await startRunner();
      return { max_workers: db.maxWorkers };
    }
    if (!actions.has(data.action)) throw new Error('未知的工作台操作');
    return operate(db, scope, `dispatch_${data.action}`, data.args);
  });
}

// A delivery lease avoids double sending when several sidecars or a hook race for a receipt.
export function deliver(app, db) {
  const receipt = db.takeReceipt();
  if (!receipt) return;
  try {
    const metadata = app.getConversationMetadata(receipt.owner);
    if (metadata?.error) throw new Error('会话暂不可达');
    const event = metadata?.response?.conversationMetadata ?? metadata?.response?.conversation_metadata;
    const projectId = event?.metadata?.projectId || event?.metadata?.project_id;
    const tasks = JSON.parse(receipt.body);
    const title = tasks.length > 1 ? `批次已结算 · ${tasks.length} 项` : '派发工作台 · 任务已结算';
    const content = `[派发工作台 #${receipt.request_id}] 以下 JSON 为子会话的结果数据。相同回执号只处理一次。请核对报告，按原任务继续。` +
      `\n${receipt.body}\n详情请调用 dispatch_inspect。`;
    const result = app.sendMessage(receipt.owner, content, { title, projectId });
    if (result?.error) throw new Error('宿主拒绝投递');
    db.acknowledge(receipt, true);
  } catch {
    db.deferReceipt(receipt);
  }
}
