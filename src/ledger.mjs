import { randomUUID } from 'node:crypto';
import { mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

export const dataFile = join(process.env.AGY_MINI_HOME || join(homedir(), '.agy-mini-superagent'), 'dispatch.sqlite');
export const version = '0.2.2';
export const active = task => ['running', 'queued'].includes(task.status);
const id = prefix => `${prefix}-${randomUUID().slice(0, 13)}`;
const week = 7 * 24 * 3600 * 1000;
const deliveryBackoff = [2000, 4000, 8000];
const parse = row => ({ executor: 'antigravity', ...JSON.parse(row.doc) });

function retryDelays(value = '15000,30000,60000') {
  if (value === 'off') return [];
  const delays = value.split(',').map(Number);
  if (delays.length > 10 || delays.some(ms => !Number.isSafeInteger(ms) || ms < 1 || ms > 3600000)) {
    throw new Error('AGY_MINI_RETRY_MS 需为逗号分隔的毫秒数，或 off');
  }
  return delays;
}

function taskDirectory(base, taskId) {
  const root = process.env.AGY_MINI_TASK_ROOT;
  if (!root) return;
  if (!/^[A-Za-z0-9_.-]{1,80}$/.test(root) || root.endsWith('.') || ['.git', '.hg', '.svn'].includes(root.toLowerCase())) {
    throw new Error('AGY_MINI_TASK_ROOT 必须是工作区下的单层目录名，例如 .agy-tasks');
  }
  return join(base, root, taskId);
}

export function requireText(value, field, limit = 12000) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit || value.includes('\0')) {
    throw new Error(`${field} 需要 1–${limit} 个字符`);
  }
  return value.trim();
}

export function structuredReport(value) {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return; }
  }
  if (['done', 'blocked', 'failed'].includes(value?.status) && typeof value.summary === 'string' && value.summary.trim()) {
    return { status: value.status, summary: value.summary.trim(), detail: String(value.detail ?? '') };
  }
}

export function scopeFor(owner, paths, run = '') {
  if (typeof owner !== 'string' || !/^[a-z0-9][a-z0-9_@./-]{0,512}$/i.test(owner) || owner.includes('..')) {
    throw new Error('请在一个已打开的反重力会话中操作');
  }
  const roots = new Set();
  for (let path of paths) {
    try {
      if (typeof path !== 'string') continue;
      if (path.startsWith('file:')) path = fileURLToPath(path);
      if (!isAbsolute(path) || (process.platform === 'win32' && path.startsWith('\\\\'))) continue;
      const canonical = realpathSync.native(path);
      if (statSync(canonical).isDirectory()) roots.add(canonical);
    } catch {
      // A project can also contain offline or remote folders.
    }
  }
  return { owner, roots: [...roots], run };
}

function workspace(scope, value) {
  const path = value ?? scope.roots[0];
  if (!path || typeof path !== 'string') throw new Error('请先打开一个本地工作区');
  if (!isAbsolute(path)) {
    const matches = scope.roots.filter(root => basename(root) === path);
    if (matches.length !== 1) throw new Error('请使用 dispatch_workspaces 中唯一的目录名称或绝对路径');
    return matches[0];
  }
  const canonical = scopeFor(scope.owner, [path]).roots[0];
  if (canonical && scope.roots.some(root => {
    const sub = relative(root, canonical);
    return !isAbsolute(sub) && sub !== '..' && !sub.startsWith(`..${sep}`);
  })) return canonical;
  throw new Error('任务目录必须位于当前会话的本地工作区内');
}

function array(value, name, limit = 16) {
  if (value === undefined) return [];
  if (!Array.isArray(value) || value.length > limit) throw new Error(`${name} 必须是至多 ${limit} 项的数组`);
  return value;
}

export function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== 'ESRCH';
  }
}

export function publicTask(task, full = false) {
  const {
    run, runner_pid, pendingReport, pendingMessages, pendingSteers = [], prompt, reports, brief,
    batchReported, pendingProgress, lastProgressAt, ...card
  } = task;
  card.report_count = reports.length;
  card.followups = pendingMessages.length + pendingSteers.length;
  if (full) Object.assign(card, { brief, reports, pending_messages: pendingMessages, pending_steers: pendingSteers });
  return card;
}

export class Ledger {
  constructor(file = dataFile, maxWorkers = Number(process.env.AGY_MINI_WORKERS || 6)) {
    if (!Number.isInteger(maxWorkers) || maxWorkers < 1 || maxWorkers > 16) {
      throw new Error('AGY_MINI_WORKERS 需为 1–16 的整数');
    }
    this.defaultWorkers = maxWorkers;
    this.maxTasks = Number(process.env.AGY_MINI_MAX_TASKS || 64);
    if (!Number.isSafeInteger(this.maxTasks) || this.maxTasks < 1) {
      throw new Error('AGY_MINI_MAX_TASKS 需为正整数');
    }
    this.retryDelays = retryDelays(process.env.AGY_MINI_RETRY_MS);
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(file);
    this.db.exec('PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;');
    const schema = () => this.db.prepare('PRAGMA user_version').get().user_version;
    try {
      if (schema() !== 2) this.transaction(() => this.migrate(schema()));
      this.db.exec(`CREATE TABLE IF NOT EXISTS scheduler (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),
        max_workers INTEGER NOT NULL CHECK(max_workers BETWEEN 1 AND 16)
      )`);
    } catch (error) {
      this.db.close();
      throw error;
    }
  }

  migrate(schema) {
    if (schema > 2) throw new Error('账本由新版本创建，请升级插件');
    if (schema === 2) return;
    if (schema === 0) this.db.exec(`
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, doc TEXT NOT NULL CHECK(json_valid(doc)),
        status TEXT AS (json_extract(doc,'$.status')) STORED,
        batch TEXT AS (json_extract(doc,'$.batch_id')) STORED,
        worker TEXT AS (json_extract(doc,'$.conversation_id')) STORED
      );
      CREATE INDEX IF NOT EXISTS parent ON tasks(owner);
      CREATE INDEX IF NOT EXISTS queue ON tasks(status);
      CREATE INDEX IF NOT EXISTS sessions ON tasks(worker);
      CREATE TABLE IF NOT EXISTS contexts (
        owner TEXT PRIMARY KEY, key TEXT UNIQUE, scope TEXT, updated INTEGER
      );
      CREATE TABLE IF NOT EXISTS inbox (
        id INTEGER PRIMARY KEY, owner TEXT, body TEXT, created INTEGER, claimed INTEGER DEFAULT 0
      );
    `);
    this.db.exec(`
      ALTER TABLE inbox ADD COLUMN request_id TEXT;
      ALTER TABLE inbox ADD COLUMN lease TEXT;
      ALTER TABLE inbox ADD COLUMN failures INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE inbox ADD COLUMN retry_at INTEGER NOT NULL DEFAULT 0;
      UPDATE inbox SET request_id=lower(hex(randomblob(16)));
      CREATE UNIQUE INDEX request_id ON inbox(request_id);
      CREATE TABLE routing (owner TEXT PRIMARY KEY, target TEXT NOT NULL, pending INTEGER NOT NULL DEFAULT 1);
      PRAGMA user_version=2;
    `);
  }

  close() { this.db.close(); }

  get maxWorkers() {
    return this.db.prepare('SELECT max_workers FROM scheduler WHERE singleton=1').get()?.max_workers ?? this.defaultWorkers;
  }

  setWorkers(value) {
    if (!Number.isInteger(value) || value < 1 || value > 16) throw new Error('并发上限需为 1–16 的整数');
    return this.transaction(() => {
      this.db.prepare(`INSERT INTO scheduler VALUES (1,?)
        ON CONFLICT(singleton) DO UPDATE SET max_workers=excluded.max_workers`).run(value);
      return !!this.db.prepare(`SELECT 1 FROM tasks WHERE status='queued'
        AND (SELECT count(*) FROM tasks WHERE status='running') < ? LIMIT 1`).get(value);
    });
  }

  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  register(scope) {
    return this.db.prepare(`
      INSERT INTO contexts VALUES (?,?,?,?)
      ON CONFLICT(owner) DO UPDATE SET scope=excluded.scope, updated=excluded.updated
      RETURNING key
    `).get(scope.owner, randomUUID(), JSON.stringify(scope), Date.now()).key;
  }

  context(key) {
    const row = this.db.prepare('SELECT scope FROM contexts WHERE key=?').get(key || '');
    if (!row) throw new Error('缺少会话上下文。请使用 SessionStart 提供的 dispatch_context，或打开派发工作台。');
    return JSON.parse(row.scope);
  }

  session(owner) {
    const row = this.db.prepare('SELECT scope FROM contexts WHERE owner=?').get(owner);
    return row ? JSON.parse(row.scope) : null;
  }

  worker(scope) {
    const worker = this.db.prepare(`SELECT doc FROM tasks WHERE worker=?
      AND json_extract(doc,'$.executor') IS NOT 'deepseek' ORDER BY rowid DESC LIMIT 1`).get(scope.owner);
    if (scope.run) {
      const current = this.db.prepare("SELECT doc FROM tasks WHERE status='running' AND json_extract(doc,'$.run')=?").get(scope.run);
      if (!current) throw new Error('这轮派发已经结束');
      const task = parse(current);
      if (task.executor === 'deepseek') throw new Error('DeepSeek 任务由 Harness 回报');
      if (task.conversation_id && task.conversation_id !== scope.owner) throw new Error('子会话不匹配');
      return task;
    }
    return worker ? parse(worker) : null;
  }

  get(owner, taskId) {
    const row = this.db.prepare('SELECT doc FROM tasks WHERE owner=? AND id=?').get(owner, requireText(taskId, 'task_id', 80));
    if (!row) throw new Error('本会话中没有该任务');
    return parse(row);
  }

  save(task) {
    task.updated_at = Date.now();
    this.db.prepare(`INSERT INTO tasks(id,owner,doc) VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET doc=excluded.doc`).run(task.task_id, task.owner, JSON.stringify(task));
  }

  sessionCount(owner) {
    return this.db.prepare(`SELECT count(*) AS n FROM tasks WHERE owner=?
      AND (status IN ('queued','running') OR (json_extract(doc,'$.archived')=0
      AND json_extract(doc,'$.updated_at')>=?))`).get(owner, Date.now() - 86400000).n;
  }

  target(owner) {
    return this.db.prepare('SELECT target FROM routing WHERE owner=?').get(owner)?.target ?? '';
  }

  setTarget(scope, value) {
    if (this.worker(scope)) throw new Error('子会话无法修改派发模式');
    const target = value === 'auto' || value === '' ? value : workspace(scope, requireText(value, 'target'));
    this.db.prepare(`INSERT INTO routing(owner,target) VALUES (?,?)
      ON CONFLICT(owner) DO UPDATE SET target=excluded.target, pending=1 WHERE target<>excluded.target`)
      .run(scope.owner, target);
    return target;
  }

  routeHint(owner) {
    const route = this.db.prepare('UPDATE routing SET pending=0 WHERE owner=? AND pending=1 RETURNING target').get(owner);
    if (!route) return '';
    if (route.target) return '本主会话已开启必派发。除纯问答外，使用 dispatch_launch 或 dispatch_launch_many 将工作交给子会话。派完简短确认并结束本轮，收到回执再核对和汇总。';
    return '本主会话已关闭必派发。请按当前用户要求选择直接处理或派发。';
  }

  dispatchDirectory(scope, input, source) {
    const explicit = input.workspace ?? input.cwd ?? source?.workspace;
    if (explicit !== undefined) return workspace(scope, explicit);
    const target = this.target(scope.owner);
    if (target === 'auto') {
      const description = `${input.title} ${input.brief.slice(0, 200)}`.toLowerCase();
      const matches = scope.roots.filter(root => {
        const name = basename(root).toLowerCase();
        return name.length >= 2 && description.includes(name);
      });
      return workspace(scope, matches.length === 1 ? matches[0] : undefined);
    }
    return workspace(scope, target || undefined);
  }

  card(task, full = false) {
    const card = publicTask(task, full);
    if (task.status === 'queued') {
      card.blocked_by = task.depends_on.filter(ref => this.get(task.owner, ref).status !== 'done');
    }
    return card;
  }

  list(scope, { archived = false, candidates = false, path, limit = 200 } = {}) {
    const selected = path ? workspace(scope, path) : '';
    const tasks = [];
    const order = candidates ? "json_extract(doc,'$.finished_at') DESC, rowid DESC" : 'rowid DESC';
    for (const row of this.db.prepare(`SELECT doc FROM tasks WHERE owner=? ORDER BY ${order}`).iterate(scope.owner)) {
      const task = parse(row);
      if (selected && task.workspace !== selected) continue;
      if (!archived && task.archived) continue;
      if (candidates && (active(task) || !task.conversation_id || task.successor || task.reconnect || task.status === 'cancelled' ||
          task.finished_at < Date.now() - week)) continue;
      const card = this.card(task);
      if (candidates) {
        card.brief = task.brief.slice(0, 600);
        card.summary = task.summary.slice(0, 600);
      }
      tasks.push(card);
      if (tasks.length === limit) break;
    }
    const running = this.db.prepare("SELECT count(*) AS n FROM tasks WHERE status='running'").get().n;
    return {
      version, max_workers: this.maxWorkers, running, total: tasks.length, tasks,
      session_tasks: this.sessionCount(scope.owner), max_tasks_per_session: this.maxTasks, target: this.target(scope.owner)
    };
  }

  launch(scope, inputs, batch = false) {
    if (!array(inputs, 'tasks').length) throw new Error('请提供 1–16 项任务');
    return this.transaction(() => {
      const used = this.sessionCount(scope.owner);
      if (used + inputs.length > this.maxTasks) {
        throw new Error(`本会话派发上限为 ${this.maxTasks} 项，已使用 ${used} 项。归档已结束任务可释放名额`);
      }
      const batchId = batch ? id('b') : null;
      const created = [];
      for (const input of inputs) {
        const title = requireText(input.title, 'title', 120);
        const brief = requireText(input.brief, 'brief');
        const source = input.handoff_from ? this.get(scope.owner, input.handoff_from) : null;
        const executor = input.executor === undefined ? source?.executor ?? 'antigravity' : input.executor;
        if (!['antigravity', 'deepseek'].includes(executor)) throw new Error('执行端必须是 antigravity 或 deepseek');
        if (source && executor !== source.executor) throw new Error('交接必须沿用原执行端');
        if (executor === 'deepseek' && input.agent_preset) throw new Error('agent_preset 仅适用于 Antigravity');
        const directory = this.dispatchDirectory(scope, input, source);
        const deps = new Set(array(input.depends_on, 'depends_on'));
        for (const ref of deps) this.get(scope.owner, ref);
        for (const index of array(input.depends_on_index, 'depends_on_index')) {
          if (!Number.isInteger(index) || !created[index]) throw new Error('批内依赖只能引用前面的任务，序号从 0 开始');
          deps.add(created[index].task_id);
        }
        if (deps.size > 16) throw new Error('前置任务过多');
        const task = {
          task_id: id('t'), owner: scope.owner, title, brief, workspace: directory, executor,
          batch_id: batchId, depends_on: [...deps], status: 'queued', attempt: 0,
          created_at: Date.now(), archived: false, reports: [], pendingMessages: [], plan: [],
          conversation_id: source?.conversation_id ?? null, summary: '', prompt: brief,
          model: input.model ? requireText(input.model, 'model', 128) : source?.model
        };
        if (executor === 'antigravity') {
          task.agent_preset = input.agent_preset ? requireText(input.agent_preset, 'agent_preset', 100)
            : source?.agent_preset ?? process.env.AGY_MINI_WORKER_AGENT;
        }
        task.task_dir = source ? source.task_dir : taskDirectory(directory, task.task_id);
        if (source) {
          if (active(source) || source.archived || source.status === 'cancelled' || !source.conversation_id ||
              source.successor || source.reconnect || source.workspace !== directory) {
            throw new Error('交接需要同目录、已结算且尚未交接的可用子会话');
          }
          task.handoff_from = source.task_id;
          task.handoff_reason = requireText(input.handoff_reason, 'handoff_reason', 500);
          task.prepared_at = source.prepared_at;
          this.db.prepare("UPDATE tasks SET doc=json_set(doc,'$.successor',?) WHERE id=?")
            .run(task.task_id, source.task_id);
        }
        this.save(task);
        created.push(task);
      }
      return { batch_id: batchId, tasks: created.map(task => this.card(task)) };
    });
  }

  action(scope, taskId, action, message, mode = 'queue') {
    return this.transaction(() => {
      const task = this.get(scope.owner, taskId);
      if (action === 'cancel') {
        if (!active(task)) throw new Error('任务已经结束');
        task.cancel_reason = message ? requireText(message, 'reason', 500) : '已取消';
        task.pendingMessages = [];
        delete task.pendingSteers;
        if (task.status === 'queued') {
          this.finish(task, 'cancelled', message ? task.cancel_reason : '排队时已取消');
          this.cancelDependents();
        } else {
          task.cancelling = true;
          this.save(task);
        }
      } else if (action === 'archive' || action === 'restore') {
        if (active(task)) throw new Error('请等待任务结束再归档');
        task.archived = action === 'archive';
        this.save(task);
      } else if (action === 'message' || action === 'retry') {
        if (task.archived || task.successor || task.cancelling || task.status === 'queued') {
          throw new Error('任务已归档、已交接、正在取消或仍在排队');
        }
        if (workspace(scope, task.workspace) !== task.workspace) throw new Error('原工作目录发生变化');
        if (action === 'retry' && active(task)) throw new Error('任务仍在执行');
        if (task.reconnect && action === 'message') throw new Error('请先重新连接原 DeepSeek 运行');
        if (action === 'message' && task.status === 'cancelled') throw new Error('已取消的任务请使用重试');
        if (action === 'message') {
          const next = requireText(message, 'message');
          if (!['queue', 'steer'].includes(mode)) throw new Error('mode 必须是 queue 或 steer');
          if (task.status === 'running') {
            task.pendingSteers ??= [];
            if (task.pendingMessages.length + task.pendingSteers.length >= 8) throw new Error('待处理追问已满');
            if (mode === 'steer') task.pendingSteers.push(next);
            else task.pendingMessages.push(next);
          } else {
            task.prompt = task.conversation_id ? next : `${task.brief}\n补充要求：${next}`;
          }
        }
        if (!active(task)) {
          if (task.depends_on.some(ref => this.get(scope.owner, ref).status !== 'done')) {
            throw new Error('请先完成所有前置任务');
          }
          if (action === 'retry' && task.status === 'cancelled') {
            task.conversation_id = null;
            task.prompt = task.brief;
          }
          if (task.reconnect) {
            // This run might still be executing in Harness. Reattach even when the new limit is lower.
            task.status = 'running';
            task.runner_pid = null;
            task.cancelling = task.reconnect === 'cancel';
            task.activity = '正在重新连接 DeepSeek Harness';
            task.summary = '';
            delete task.finished_at;
            delete task.reconnect;
          } else this.requeue(task);
        }
        this.save(task);
      } else {
        throw new Error('未知操作');
      }
      return this.card(task);
    });
  }

  requeue(task) {
    task.status = 'queued';
    task.summary = '';
    task.plan = [];
    task.cancelling = false;
    delete task.finished_at;
    delete task.started_at;
    delete task.activity;
    delete task.retry_at;
    delete task.retry_health;
    delete task.cancel_reason;
    delete task.error_code;
    delete task.background;
    delete task.last_steer_at;
    delete task.lastProgressAt;
    delete task.deepseek_run_id;
    delete task.needs_input;
  }

  // Claiming the worker slot and validating dependencies share one write lock.
  claim(pid = process.pid) {
    return this.transaction(() => {
      this.cancelDependents();
      // Rejoining an existing Harness run does not start another model turn.
      const orphan = this.db.prepare(`SELECT doc FROM tasks WHERE status='running'
        AND json_extract(doc,'$.deepseek_run_id') IS NOT NULL AND json_extract(doc,'$.runner_pid') IS NULL LIMIT 1`).get();
      if (orphan) {
        const task = parse(orphan);
        task.runner_pid = pid;
        task.run = randomUUID();
        this.save(task);
        return task;
      }
      const busy = this.db.prepare("SELECT count(*) AS n FROM tasks WHERE status='running'").get().n;
      if (busy >= this.maxWorkers) return null;
      const queue = this.db.prepare("SELECT doc FROM tasks WHERE status='queued' ORDER BY rowid").all().map(parse);
      for (const task of queue) {
        const previous = task.depends_on.map(ref => this.get(task.owner, ref));
        if (!previous.every(dep => dep.status === 'done')) continue;
        task.status = 'running';
        if (!task.retry_at) task.attempt++;
        task.run = randomUUID();
        task.runner_pid = pid;
        task.started_at = Date.now();
        this.save(task);
        return { ...task, dependencies: previous.map(dep => ({ task_id: dep.task_id, summary: dep.summary })) };
      }
      return null;
    });
  }

  cancelDependents() {
    // Dependencies always point to older rows, so a single ordered pass also resolves chains.
    const queue = this.db.prepare("SELECT doc FROM tasks WHERE status='queued' ORDER BY rowid").all().map(parse);
    for (const task of queue) {
      const failed = task.depends_on.map(ref => this.get(task.owner, ref)).find(dep => !active(dep) && dep.status !== 'done');
      if (failed) {
        task.error_code = 'DEPENDENCY_FAILED';
        this.finish(task, 'cancelled', `前置任务 ${failed.task_id} 未成功（${failed.status}）`);
      }
    }
  }

  changeRun(job, change) {
    return this.transaction(() => {
      const task = this.get(job.owner, job.task_id);
      if (task.status !== 'running' || task.run !== job.run) return false;
      change(task);
      this.save(task);
      return true;
    });
  }

  takeSteers(scope) {
    return this.transaction(() => {
      const task = this.worker(scope);
      if (!task?.pendingSteers?.length || task.status !== 'running' || task.cancelling ||
          task.pendingReport || task.retry_at || task.conversation_id !== scope.owner) return [];
      const messages = task.pendingSteers.splice(0);
      task.last_steer_at = Date.now();
      this.save(task);
      return messages;
    });
  }

  takeDeepSeekSteer(job) {
    return this.transaction(() => {
      const task = this.get(job.owner, job.task_id);
      if (task.run !== job.run || task.cancelling || !task.pendingSteers?.length) return;
      const message = task.pendingSteers.shift();
      this.save(task);
      return message;
    });
  }

  workerStop(scope, event) {
    if (typeof event.fullyIdle !== 'boolean') return {};
    return this.transaction(() => {
      const task = this.worker(scope);
      if (task?.status !== 'running' || task.cancelling || task.retry_at || task.conversation_id !== scope.owner) return {};
      if (event.fullyIdle) {
        if (task.background) {
          delete task.background;
          task.activity = '后台已收尾';
          this.save(task);
        }
        return {};
      }
      const allowContinuation = !task.background && !event.continuationActive && !(event.executionNum > 0) &&
        !event.error && ['NO_TOOL_CALL', 'TERMINAL_STEP_TYPE'].includes(event.terminationReason);
      task.background ??= { since: Date.now() };
      task.activity = '等待后台任务收尾';
      if (task.pendingReport?.status === 'done') {
        this.record(task, { ...task.pendingReport, status: 'progress' });
        delete task.pendingReport;
      }
      this.save(task);
      if (!allowContinuation) return {};
      return {
        decision: 'continue',
        reason: '宿主仍有后台命令或子任务。请等待并核实它们的最终结果后再提交结论，无法确认时报告 blocked。'
      };
    });
  }

  takeProgress(owner) {
    return this.transaction(() => {
      const rows = this.db.prepare("SELECT doc FROM tasks WHERE owner=? AND status='running'").all(owner);
      const messages = [];
      for (const row of rows) {
        const task = parse(row);
        if (!task.pendingProgress || task.pendingReport || task.cancelling ||
            (task.lastProgressAt !== undefined && Date.now() - task.lastProgressAt < 60000)) continue;
        messages.push(task.task_id);
        delete task.pendingProgress;
        task.lastProgressAt = Date.now();
        this.save(task);
      }
      return messages;
    });
  }

  report(scope, input) {
    return this.transaction(() => {
      const task = this.worker(scope);
      if (!task || task.status !== 'running' || task.cancelling || task.retry_at || (input.task_id && task.task_id !== input.task_id)) {
        throw new Error('只有该轮任务的子会话能提交报告');
      }
      if (task.pendingReport) throw new Error('已收到终态报告');
      if (!['progress', 'done', 'failed', 'blocked'].includes(input.status)) throw new Error('报告状态无效');
      task.conversation_id = scope.owner;
      if (input.plan) {
        task.plan = array(input.plan, 'plan', 12).map(step => {
          if (!['pending', 'doing', 'done'].includes(step.status)) throw new Error('步骤状态无效');
          return { status: step.status, text: requireText(step.text, 'text', 120) };
        });
      }
      const report = {
        status: input.status, summary: requireText(input.summary, 'summary', 2000),
        detail: input.detail ? requireText(input.detail, 'detail', 16000) : ''
      };
      task.summary = report.summary;
      if (report.status === 'progress') {
        this.record(task, report);
        task.pendingProgress = true;
      } else task.pendingReport = report;
      this.save(task);
      return { accepted: true, task_id: task.task_id };
    });
  }

  record(task, report) {
    task.reports.push({ ...report, attempt: task.attempt, at: Date.now() });
    task.reports = task.reports.slice(-60);
  }

  // Keep the slot throughout backoff. A new run token fences off late hooks from the failed CLI.
  scheduleRetry(job, reason) {
    return this.transaction(() => {
      const task = this.get(job.owner, job.task_id);
      const attempts = task.retry_health?.attempts ?? 0;
      const delay = this.retryDelays[attempts];
      if (!delay || task.status !== 'running' || task.run !== job.run || task.cancelling || task.pendingReport || task.background) return null;
      const now = Date.now();
      task.retry_at = now + delay;
      task.retry_health = {
        attempts: attempts + 1, since: task.retry_health?.since ?? now, last_error: reason.slice(0, 300)
      };
      task.run = randomUUID();
      task.activity = '等待自动续跑';
      task.summary = `临时故障，等待第 ${attempts + 1} 次续跑`;
      this.record(task, { status: 'progress', summary: task.summary, detail: task.retry_health.last_error });
      this.save(task);
      return { ...task, dependencies: job.dependencies };
    });
  }

  resumeRetry(job) {
    return this.transaction(() => {
      const task = this.get(job.owner, job.task_id);
      if (task.status !== 'running' || task.run !== job.run || task.cancelling || !task.retry_at || task.retry_at > Date.now()) {
        return null;
      }
      delete task.retry_at;
      task.activity = '正在续跑';
      task.summary = '';
      this.save(task);
      return { ...task, dependencies: job.dependencies };
    });
  }

  complete(job, result) {
    return this.transaction(() => {
      const task = this.get(job.owner, job.task_id);
      if (task.status !== 'running' || task.run !== job.run) return false;
      let final = result;
      if (task.pendingReport && ['ended', 'done'].includes(result.status)) final = task.pendingReport;
      if (task.background && ['done', 'ended'].includes(final.status)) {
        final = { status: 'blocked', summary: '进程已退出，宿主仍有后台工作待核实', detail: final.summary };
      }
      if (result.unconfirmed && task.deepseek_run_id) {
        task.reconnect = task.cancelling ? 'cancel' : 'wait';
      } else if (task.cancelling && !result.unconfirmed) {
        final = { status: 'cancelled', summary: task.cancel_reason || '已取消' };
      }
      this.finish(task, final.status, final.summary, final.detail);
      this.cancelDependents();
      return true;
    });
  }

  finish(task, status, summary, detail = '') {
    task.status = status;
    task.finished_at = Date.now();
    task.summary = summary.slice(0, 2000);
    if (status === 'cancelled') task.cancel_reason = task.summary;
    this.record(task, { status, summary: task.summary, detail: detail.slice(0, 16000) });
    delete task.pendingReport;
    delete task.run;
    delete task.runner_pid;
    delete task.activity;
    delete task.retry_at;
    delete task.pendingProgress;
    delete task.needs_input;
    task.cancelling = false;
    if (task.pendingSteers?.length) {
      task.pendingMessages.unshift(...task.pendingSteers);
      delete task.pendingSteers;
    }
    if (task.pendingMessages.length && task.conversation_id && ['done', 'ended'].includes(status)) {
      task.prompt = task.pendingMessages.shift();
      this.requeue(task);
    }
    this.save(task);
    if (active(task)) return;
    const initialBatch = task.batch_id && !task.batchReported;
    const group = initialBatch
      ? this.db.prepare('SELECT doc FROM tasks WHERE owner=? AND batch=? ORDER BY rowid').all(task.owner, task.batch_id).map(parse)
      : [task];
    if (group.some(active)) return;
    if (initialBatch) {
      this.db.prepare("UPDATE tasks SET doc=json_set(doc,'$.batchReported',1) WHERE owner=? AND batch=?")
        .run(task.owner, task.batch_id);
    }
    const receipt = group.map(item => ({
      task_id: item.task_id, status: item.status, attempt: item.attempt, summary: item.summary.slice(0, group.length > 1 ? 260 : 1200)
    }));
    this.db.prepare('INSERT INTO inbox(owner,body,created,request_id) VALUES (?,?,?,?)')
      .run(task.owner, JSON.stringify(receipt), Date.now(), randomUUID());
  }

  recover() {
    return this.transaction(() => {
      const running = this.db.prepare("SELECT doc FROM tasks WHERE status='running'").all().map(parse);
      let reattach = false;
      for (const task of running) {
        if (alive(task.runner_pid)) continue;
        if (task.deepseek_run_id) {
          delete task.run;
          task.runner_pid = null;
          task.activity = '正在恢复 DeepSeek 运行';
          this.save(task);
          reattach = true;
        } else if (task.cancelling) this.finish(task, 'cancelled', task.cancel_reason || '已取消');
        else if (task.retry_at) {
          // During backoff the previous child has exited and the next prompt hasn't been sent.
          task.status = 'queued';
          delete task.run;
          delete task.runner_pid;
          this.save(task);
        } else this.finish(task, 'interrupted', '调度进程退出，请确认文件状态后重试');
      }
      this.cancelDependents();
      const old = this.db.prepare(`SELECT doc FROM tasks WHERE status NOT IN ('running','queued')
        AND json_extract(doc,'$.archived')=0 AND json_extract(doc,'$.updated_at')<?`).all(Date.now() - week);
      for (const row of old) this.save({ ...parse(row), archived: true });
      return reattach || !!this.db.prepare("SELECT 1 FROM tasks WHERE status='queued' LIMIT 1").get();
    });
  }

  takeReceipt(owner) {
    return this.transaction(() => {
      const now = Date.now();
      // An active parent can retrieve its own report even if proactive delivery is suspended.
      const row = this.db.prepare(`SELECT * FROM inbox
        WHERE (claimed=0 OR claimed<=?) AND (owner=? OR (? IS NULL AND failures<=? AND retry_at<=?))
        ORDER BY created,id LIMIT 1`).get(now - 30000, owner ?? null, owner ?? null, deliveryBackoff.length, now);
      if (!row) return null;
      const lease = randomUUID();
      this.db.prepare('UPDATE inbox SET claimed=?,lease=? WHERE id=?').run(now, lease, row.id);
      return { ...row, claimed: now, lease };
    });
  }

  acknowledge(receipt, delivered) {
    const sql = delivered ? 'DELETE FROM inbox' : 'UPDATE inbox SET claimed=0, lease=NULL';
    return this.db.prepare(`${sql} WHERE request_id=? AND lease=?`).run(receipt.request_id, receipt.lease).changes === 1;
  }

  deferReceipt(receipt) {
    const retryAt = Date.now() + (deliveryBackoff[receipt.failures] ?? 0);
    return this.db.prepare(`UPDATE inbox SET claimed=0, lease=NULL, failures=failures+1, retry_at=?
      WHERE request_id=? AND lease=?`).run(retryAt, receipt.request_id, receipt.lease).changes === 1;
  }
}
