import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger, scopeFor } from '../src/ledger.mjs';
import { deliver, registerBoard } from '../sidecars/dispatch/board.mjs';

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'mini-pane-'));
  const db = new Ledger(join(dir, 'db.sqlite'));
  const scope = scopeFor('parent', [dir]);
  db.register(scope);
  db.launch(scope, [{ title: '测试', brief: '只读' }]);
  const job = db.claim();
  db.complete(job, { status: 'done', summary: '已完成' });
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { db, job };
}

test('侧栏按会话读取账本，归档可恢复，拒绝越权操作', async t => {
  const { db, job } = setup(t);
  const handlers = {};
  registerBoard({ config: {}, api: (name, handler) => { handlers[name] = handler; } }, db);
  const board = handlers['/api/board'];
  const action = handlers['/api/action'];
  const request = { conversationId: 'parent', args: { task_id: job.task_id } };
  assert.equal(board(request).tasks.length, 1);
  assert.equal(board({ conversationId: 'other' }).tasks.length, 0);
  await assert.rejects(action({ ...request, conversationId: 'other', action: 'archive' }), /没有/);
  await assert.rejects(action({ ...request, action: 'report' }), /未知/);
  await action({ ...request, action: 'archive' });
  assert.ok(board(request).tasks[0].archived);
  await action({ ...request, action: 'restore' });
  assert.equal(board(request).tasks[0].archived, false);
});

test('回报发给原主会话及对应项目，成功后不会重复发送', t => {
  const { db, job } = setup(t);
  const sent = [];
  const app = {
    getConversationMetadata: () => ({ response: { conversationMetadata: { metadata: { projectId: 'p1' } } } }),
    sendMessage: (...args) => { sent.push(args); }
  };
  deliver(app, db);
  deliver(app, db);
  assert.equal(sent.length, 1);
  assert.equal(sent[0][0], job.owner);
  assert.ok(sent[0][1].includes(job.task_id));
  assert.equal(sent[0][2].projectId, 'p1');
});

test('宿主忙碌时报告保留在收件箱，投递租期结束后可以重新获取', t => {
  const { db } = setup(t);
  deliver({ getConversationMetadata: () => ({ error: 'busy' }) }, db);
  assert.equal(db.takeReceipt(), null);
  db.db.exec('UPDATE inbox SET claimed=0');
  assert.ok(db.takeReceipt('parent'));
});
