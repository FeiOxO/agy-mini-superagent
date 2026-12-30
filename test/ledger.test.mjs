import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Ledger, scopeFor } from '../src/ledger.mjs';

const brief = { title: '检查', brief: '只读检查依赖。' };
const done = { status: 'done', summary: '正常' };

function setup(t, slots = 2) {
  const dir = mkdtempSync(join(tmpdir(), 'mini-ledger-'));
  const file = join(dir, 'ledger.sqlite');
  const db = new Ledger(file, slots);
  const second = new Ledger(file, slots);
  const scope = scopeFor('parent', [dir]);
  t.after(() => {
    db.close();
    second.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  });
  return { db, second, scope, dir };
}

test('批次整体验证，跨会话读写和目录逃逸均被拒绝', t => {
  const { db, scope } = setup(t);
  assert.throws(() => db.launch(scope, [brief, { ...brief, depends_on_index: [1] }], true), /序号/);
  assert.equal(db.list(scope).total, 0);
  assert.throws(() => db.launch(scope, [{ ...brief, workspace: tmpdir() }]), /工作区/);
  const [task] = db.launch(scope, [brief]).tasks;
  const other = scopeFor('other', scope.roots);
  assert.throws(() => db.action(other, task.task_id, 'cancel'), /没有/);
  assert.throws(() => db.launch(other, [{ ...brief, depends_on: [task.task_id] }]), /没有/);
  assert.throws(() => db.report(scope, done), /子会话/);
  assert.deepEqual(db.context(db.register(scope)), scope);
  assert.equal(db.list(other).total, 0);
});

test('两条连接共享并发位，依赖等待，批次只产生一次汇总', t => {
  const { db, second, scope } = setup(t);
  const tasks = db.launch(scope, [brief, { ...brief, depends_on_index: [0] }, brief, brief], true).tasks;
  const first = db.claim();
  const third = second.claim();
  assert.equal(third.task_id, tasks[2].task_id);
  assert.equal(db.claim(), null);
  assert.equal(second.complete(first, done), true);
  assert.equal(db.complete(first, done), false);
  const next = db.claim();
  assert.equal(next.task_id, tasks[1].task_id);
  assert.equal(next.dependencies[0].summary, done.summary);
  db.complete(third, done);
  db.complete(next, done);
  assert.equal(db.takeReceipt(scope.owner), null);
  second.complete(second.claim(), done);
  const receipt = db.takeReceipt(scope.owner);
  assert.equal(JSON.parse(receipt.body).length, 4);
  assert.equal(second.takeReceipt(scope.owner), null);
  db.acknowledge(receipt, false);
  second.acknowledge(second.takeReceipt(scope.owner), true);
  assert.equal(db.takeReceipt(), null);
});

test('前置失败逐级取消，排队中不能用追问跳过依赖', t => {
  const { db, scope } = setup(t);
  const tasks = db.launch(scope, [brief, { ...brief, depends_on_index: [0] }, { ...brief, depends_on_index: [1] }], true).tasks;
  const job = db.claim();
  assert.throws(() => db.action(scope, tasks[1].task_id, 'message', '继续'), /排队/);
  db.complete(job, { status: 'failed', summary: '失败' });
  assert.deepEqual(JSON.parse(db.takeReceipt().body).map(task => task.status), ['failed', 'cancelled', 'cancelled']);
  assert.throws(() => db.action(scope, tasks[1].task_id, 'retry'), /前置/);
  assert.equal(db.claim(), null);
});

test('批内的延后追问在首次批报中结算，批后续派只回报当前任务', t => {
  const { db, scope } = setup(t);
  db.launch(scope, [brief, brief], true);
  const first = db.claim();
  db.changeRun(first, task => { task.conversation_id = 'worker'; });
  db.action(scope, first.task_id, 'message', '追加要求');
  db.complete(db.claim(), done);
  db.complete(first, done);
  assert.equal(db.takeReceipt(), null);
  db.complete(db.claim(), done);
  const batch = db.takeReceipt();
  assert.equal(JSON.parse(batch.body).length, 2);
  db.acknowledge(batch, true);
  db.action(scope, first.task_id, 'message', '继续');
  db.complete(db.claim(), done);
  assert.equal(JSON.parse(db.takeReceipt().body).length, 1);
});

test('报告只认本轮，追问延后，取消优先于迟到的成功报告', t => {
  const { db, scope } = setup(t);
  db.launch(scope, [brief]);
  const job = db.claim();
  const worker = scopeFor('worker', scope.roots, job.run);
  db.report(worker, { status: 'progress', summary: '准备', plan: [{ text: '检查', status: 'doing' }] });
  assert.equal(db.takeReceipt(), null);
  db.action(scope, job.task_id, 'message', '下一轮');
  db.report(worker, done);
  assert.equal(db.claim(), null);
  db.complete(job, { status: 'ended', summary: 'fallback' });
  const next = db.claim();
  assert.equal(next.prompt, '下一轮');
  assert.equal(next.conversation_id, worker.owner);
  assert.equal(next.reports[1].summary, done.summary);
  assert.throws(() => db.report(worker, done), /结束/);
  db.action(scope, job.task_id, 'cancel');
  db.complete(next, done);
  assert.equal(db.get(scope.owner, job.task_id).status, 'cancelled');
});

test('续派复用会话，交接只允许同一目录和一个后继', t => {
  const { db, scope, dir } = setup(t);
  mkdirSync(join(dir, 'sibling'));
  db.launch(scope, [brief]);
  const job = db.claim();
  db.changeRun(job, task => { task.conversation_id = 'worker'; });
  db.complete(job, done);
  db.action(scope, job.task_id, 'message', '再检查一遍');
  const again = db.claim();
  assert.equal(again.conversation_id, 'worker');
  db.complete(again, done);
  const handoff = { ...brief, handoff_from: job.task_id, handoff_reason: '已有相关分析' };
  assert.throws(() => db.launch(scope, [{ ...handoff, workspace: join(dir, 'sibling') }]), /同目录/);
  const [child] = db.launch(scope, [handoff]).tasks;
  assert.equal(child.conversation_id, 'worker');
  assert.notEqual(child.task_id, job.task_id);
  assert.throws(() => db.launch(scope, [handoff]), /同目录/);
  assert.throws(() => db.action(scope, job.task_id, 'message', '继续'), /已交接/);
});

test('崩溃恢复只中断失去调度进程的任务，支持手动重试与归档', t => {
  const { db, scope } = setup(t);
  db.launch(scope, [brief, brief], true);
  const orphan = db.claim(0);
  const live = db.claim();
  db.recover();
  assert.equal(db.get(scope.owner, orphan.task_id).status, 'interrupted');
  assert.equal(db.get(scope.owner, live.task_id).status, 'running');
  db.action(scope, orphan.task_id, 'retry');
  const retry = db.claim();
  assert.equal(retry.attempt, 2);
  assert.equal(db.complete(orphan, done), false);
  db.complete(retry, done);
  db.action(scope, orphan.task_id, 'archive');
  assert.equal(db.list(scope).total, 1);
  db.action(scope, orphan.task_id, 'restore');
  assert.equal(db.list(scope).total, 2);
});
