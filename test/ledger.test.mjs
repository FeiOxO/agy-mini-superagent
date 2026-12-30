import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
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

test('已打开的调度器共享并发设置，降额保留在途任务，重开后仍优先使用已保存的上限', t => {
  const { db, second, scope, dir } = setup(t, 1);
  db.launch(scope, [brief, brief, brief, brief]);
  const first = second.claim();
  assert.equal(db.claim(), null);
  assert.equal(db.setWorkers(3), true);
  const next = second.claim();
  const third = db.claim();
  assert.equal(second.list(scope).running, 3);
  assert.equal(second.setWorkers(1), false);
  assert.equal(db.list(scope).running, 3);
  for (const job of [next, third]) {
    db.complete(job, done);
    assert.equal(second.claim(), null);
  }
  db.complete(first, done);
  assert.ok(second.claim());
  for (const invalid of [0, 17, 1.2, '2', null]) assert.throws(() => db.setWorkers(invalid), /并发上限/);
  const reopened = new Ledger(join(dir, 'ledger.sqlite'), 6);
  try { assert.equal(reopened.maxWorkers, 1); } finally { reopened.close(); }
});

test('旧账本中的执行端默认为反重力，DeepSeek 会话不能冒充本机子会话', t => {
  const { db, scope } = setup(t);
  const [legacy, remote] = db.launch(scope, [brief, { ...brief, executor: 'deepseek' }]).tasks;
  db.db.prepare(`UPDATE tasks SET doc=json_remove(doc,'$.executor') WHERE id=?`).run(legacy.task_id);
  assert.equal(db.claim().executor, 'antigravity');
  const job = db.claim();
  assert.equal(job.task_id, remote.task_id);
  db.changeRun(job, task => { task.conversation_id = 'session-external'; });
  const other = scopeFor('session-external', scope.roots);
  assert.equal(db.worker(other), null);
  assert.throws(() => db.report({ ...other, run: job.run }, done), /Harness/);
});

test('调度中断后原地认领 Harness 运行，保留并发位和取消状态，旧调度器不能结算', t => {
  const { db, second, scope } = setup(t, 1);
  db.launch(scope, [{ ...brief, executor: 'deepseek' }, brief]);
  const original = db.claim(0);
  db.changeRun(original, task => {
    task.conversation_id = 'session-one';
    task.deepseek_run_id = 'hrun-one';
  });
  db.action(scope, original.task_id, 'cancel');
  assert.ok(second.recover());
  assert.equal(db.list(scope).running, 1);
  const resumed = second.claim();
  assert.equal(resumed.attempt, 1);
  assert.equal(resumed.deepseek_run_id, 'hrun-one');
  assert.equal(resumed.cancelling, true);
  assert.equal(db.claim(), null);
  assert.equal(db.complete(original, done), false);
  second.complete(resumed, { status: 'blocked', summary: '连接中断', unconfirmed: true });
  assert.equal(db.get(scope.owner, original.task_id).reconnect, 'cancel');
  assert.throws(() => db.action(scope, original.task_id, 'message', '追问'), /重新连接/);
  db.action(scope, original.task_id, 'retry');
  const retry = db.claim();
  assert.equal(retry.deepseek_run_id, 'hrun-one');
  assert.ok(retry.cancelling);
  db.complete(retry, { status: 'cancelled', summary: '已取消' });
  assert.equal(db.claim().executor, 'antigravity');
});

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

test('会话限额跨连接，整批拒绝超额，归档或结算超过一天释放名额，续派不另计', t => {
  const { db, second, scope } = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  assert.equal(db.list(scope).max_tasks_per_session, 64);
  db.maxTasks = second.maxTasks = 2;
  const [first] = db.launch(scope, [brief]).tasks;
  db.complete(db.claim(), done);
  assert.throws(() => second.launch(scope, [brief, brief], true), /派发上限/);
  assert.equal(second.list(scope).session_tasks, 1);
  db.action(scope, first.task_id, 'archive');
  assert.equal(second.list(scope).session_tasks, 0);
  second.launch(scope, [brief]);
  db.action(scope, first.task_id, 'restore');
  db.action(scope, first.task_id, 'message', '继续检查');
  assert.equal(second.list(scope).session_tasks, 2);
  assert.throws(() => db.launch(scope, [brief]), /派发上限/);
  db.complete(db.claim(), done);
  t.mock.timers.tick(86400001);
  assert.equal(db.list(scope).session_tasks, 1);
  assert.equal(db.launch(scope, [brief]).tasks.length, 1);
  assert.equal(db.launch(scopeFor('other', scope.roots), [brief]).tasks.length, 1);
});

test('退避保留并发位，过期回报无效，等待中重启后可恢复且只能认领一次', t => {
  const { db, second, scope } = setup(t, 1);
  t.mock.timers.enable({ apis: ['Date'], now: 100000 });
  const batch = db.launch(scope, [brief, { ...brief, depends_on_index: [0] }], true);
  assert.deepEqual(batch.tasks[1].blocked_by, [batch.tasks[0].task_id]);
  const job = db.claim(0);
  db.changeRun(job, task => { task.conversation_id = 'worker'; });
  const pending = db.scheduleRetry(job, 'HTTP 429');
  assert.equal(pending.retry_at, 115000);
  assert.equal(db.complete(job, done), false);
  assert.equal(second.claim(), null);
  assert.equal(db.resumeRetry(pending), null);
  assert.equal(second.recover(), true);
  const recovered = second.claim();
  assert.equal(recovered.conversation_id, 'worker');
  assert.equal(recovered.attempt, 1);
  let retry = recovered;
  for (const [i, ms] of [15000, 30000, 60000].entries()) {
    assert.equal(retry.retry_at, Date.now() + ms);
    t.mock.timers.tick(ms);
    const resumed = db.resumeRetry(retry);
    assert.equal(second.resumeRetry(retry), null);
    assert.equal(resumed.retry_health.attempts, i + 1);
    assert.equal(resumed.retry_health.since, 100000);
    retry = db.scheduleRetry(resumed, 'HTTP 503');
    if (!retry) db.complete(resumed, { status: 'failed', summary: 'HTTP 503' });
  }
  assert.equal(retry, null);
  const child = second.get(scope.owner, batch.tasks[1].task_id);
  assert.equal(child.error_code, 'DEPENDENCY_FAILED');
  assert.match(child.cancel_reason, /failed/);
  assert.equal(JSON.parse(db.takeReceipt().body).length, 2);
  const manual = db.action(scope, job.task_id, 'retry');
  assert.equal(manual.retry_health, undefined);
  assert.equal(db.claim().attempt, 2);
});

test('已报告成功后进程异常退出仍阻断依赖，候选只收录最近七天的可用会话', t => {
  const { db, scope } = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  const batch = db.launch(scope, [brief, { ...brief, depends_on_index: [0] }], true);
  const job = db.claim();
  db.report(scopeFor('worker', scope.roots, job.run), done);
  assert.equal(db.scheduleRetry(job, 'HTTP 502'), null);
  db.complete(job, { status: 'failed', summary: '执行异常' });
  assert.equal(db.get(scope.owner, batch.tasks[1].task_id).status, 'cancelled');
  assert.equal(db.list(scope, { candidates: true }).tasks[0].brief, brief.brief);
  t.mock.timers.tick(8 * 86400000);
  assert.equal(db.list(scope, { candidates: true }).total, 0);
});

test('进度报告合并、隔离并按任务节流，终态清除待发进度', t => {
  const { db, scope } = setup(t);
  t.mock.timers.enable({ apis: ['Date'], now: 50000 });
  db.launch(scope, [brief]);
  const job = db.claim();
  const worker = scopeFor('worker', scope.roots, job.run);
  const report = summary => db.report(worker, { status: 'progress', summary });
  report('准备');
  report('检查');
  assert.equal(db.takeReceipt(), null);
  assert.deepEqual(db.takeProgress('other'), []);
  assert.deepEqual(db.takeProgress(scope.owner), [job.task_id]);
  report('复核');
  assert.deepEqual(db.takeProgress(scope.owner), []);
  t.mock.timers.tick(60000);
  assert.deepEqual(db.takeProgress(scope.owner), [job.task_id]);
  report('收尾');
  db.complete(job, done);
  t.mock.timers.tick(60000);
  assert.deepEqual(db.takeProgress(scope.owner), []);
  assert.equal(db.get(scope.owner, job.task_id).reports.length, 5);
});

test('错过本轮调用的纠偏在普通追问前续派，取消清理输入并保留原因', t => {
  const { db, scope } = setup(t);
  db.launch(scope, [brief]);
  const job = db.claim();
  db.changeRun(job, task => { task.conversation_id = 'worker'; });
  db.action(scope, job.task_id, 'message', '常规追问');
  db.action(scope, job.task_id, 'message', '先纠偏', 'steer');
  db.complete(job, done);
  const next = db.claim();
  assert.equal(next.prompt, '先纠偏');
  assert.deepEqual(next.pendingMessages, ['常规追问']);
  db.action(scope, job.task_id, 'cancel', '已解决');
  db.complete(next, done);
  const final = db.get(scope.owner, job.task_id);
  assert.deepEqual(final.pendingMessages, []);
  assert.equal(final.cancel_reason, '已解决');
});

test('后台未清空时禁止成功放行，已确认空闲时正常结算', t => {
  const { db, scope } = setup(t);
  for (const idle of [true, false]) {
    const batch = db.launch(scope, [brief, { ...brief, depends_on_index: [0] }], true);
    const job = db.claim();
    const worker = scopeFor('worker-' + idle, scope.roots, job.run);
    db.report(worker, done);
    const event = { fullyIdle: false, terminationReason: 'NO_TOOL_CALL' };
    assert.equal(db.workerStop(worker, event).decision, 'continue');
    assert.deepEqual(db.workerStop(worker, event), {});
    assert.equal(db.claim(), null);
    if (idle) db.workerStop(worker, { fullyIdle: true });
    db.complete(job, done);
    assert.equal(db.get(scope.owner, job.task_id).status, idle ? 'done' : 'blocked');
    if (idle) db.complete(db.claim(), done);
    else assert.equal(db.get(scope.owner, batch.tasks[1].task_id).status, 'cancelled');
  }
});

test('从原版账本迁移时保留未发送的报告并补充回执号', t => {
  const { dir } = setup(t);
  const file = join(dir, 'v1.sqlite');
  const old = new DatabaseSync(file);
  old.exec(`CREATE TABLE inbox (id INTEGER PRIMARY KEY, owner TEXT, body TEXT, created INTEGER, claimed INTEGER DEFAULT 0);
    INSERT INTO inbox(owner, body, created) VALUES ('parent','[{"task_id":"legacy"}]',100);
    PRAGMA user_version=1;`);
  old.close();
  const upgraded = new Ledger(file);
  try {
    const receipt = upgraded.takeReceipt('parent');
    assert.ok(receipt.request_id);
    assert.equal(JSON.parse(receipt.body)[0].task_id, 'legacy');
    assert.equal(upgraded.acknowledge(receipt, true), true);
  } finally { upgraded.close(); }
});

test('按会话选择派发目录，自动选择匹配唯一工作区，过期目录拒绝派发', t => {
  const { db, dir } = setup(t);
  const first = join(dir, 'Project One');
  const second = join(dir, 'Project Two');
  mkdirSync(first);
  mkdirSync(second);
  const scope = scopeFor('parent', [first, second]);
  db.setTarget(scope, second);
  assert.equal(db.target('other'), '');
  assert.equal(db.launch(scope, [brief]).tasks[0].workspace, second);
  assert.equal(db.launch(scope, [{ ...brief, cwd: first }]).tasks[0].workspace, first);
  assert.throws(() => db.launch(scopeFor('parent', [first]), [brief]), /本地工作区/);
  db.setTarget(scope, 'auto');
  assert.equal(db.launch(scope, [{ ...brief, brief: '检查 project two' }]).tasks[0].workspace, second);
  assert.equal(db.launch(scope, [brief]).tasks[0].workspace, first);
  db.setTarget(scope, '');
  assert.equal(db.target(scope.owner), '');
});
