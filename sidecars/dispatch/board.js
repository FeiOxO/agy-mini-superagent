const $ = id => document.getElementById(id);
const labels = {
  queued: '排队', running: '执行中', done: '完成', failed: '失败', cancelled: '已取消',
  interrupted: '已中断', blocked: '受阻', ended: '待核实', progress: '进度'
};
const active = task => ['queued', 'running'].includes(task.status);
const issue = task => task.needs_input || ['failed', 'blocked', 'interrupted', 'ended'].includes(task.status);
const executor = task => task.executor === 'deepseek' ? 'DeepSeek Harness' : 'Antigravity';
const folder = path => path.split(/[\\/]/).filter(Boolean).at(-1) || path;
const host = window.sidecar;
const state = { tasks: [], folders: [], tab: 'all', selected: null, busy: false, generation: 0 };
let noticeTimer;

// Antigravity can use a different theme from Windows. The SDK updates the
// root's inline CSS variables both on initial load and on live theme changes.
function syncTheme() {
  const root = document.documentElement;
  const style = getComputedStyle(root);
  const rgb = /^rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(style.backgroundColor);
  if (!style.getPropertyValue('--background').trim() || !rgb) {
    delete root.dataset.theme;
    return;
  }
  const [red, green, blue] = rgb.slice(1).map(Number);
  const brightness = 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  root.dataset.theme = brightness < 128 ? 'dark' : 'light';
}

new MutationObserver(syncTheme).observe(document.documentElement, { attributeFilter: ['style'] });
syncTheme();

function node(tag, text, style) {
  const element = document.createElement(tag);
  if (text !== undefined) element.textContent = text;
  if (style) element.className = style;
  return element;
}

function button(text, action, style) {
  const control = node('button', text, style);
  control.type = 'button';
  control.addEventListener('click', action);
  return control;
}

function notify(text) {
  const box = $('notice');
  (document.querySelector('dialog[open]') || document.body).append(box);
  box.textContent = text;
  box.hidden = false;
  clearTimeout(noticeTimer);
  noticeTimer = setTimeout(() => { box.hidden = true; }, 4000);
}

async function api(route, payload = {}) {
  const result = await host.fetch('/api/' + route, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ conversationId: host.conversationId, folders: state.paths, ...payload })
  });
  const data = await result.json();
  if (!result.ok) throw new Error(data.error || `请求失败 ${result.status}`);
  return data;
}

function duration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  if (total < 60) return `${total} 秒`;
  if (total < 3600) return `${Math.floor(total / 60)} 分 ${total % 60} 秒`;
  return `${Math.floor(total / 3600)} 时 ${Math.floor(total / 60) % 60} 分`;
}

function summary(tasks) {
  const complete = tasks.filter(task => task.status === 'done');
  const problems = tasks.filter(issue);
  const finished = tasks.filter(task => !active(task) && task.status !== 'cancelled');
  $('running').textContent = `${state.running}/${state.max_workers}`;
  $('draining').hidden = state.running <= state.max_workers;
  $('queued').textContent = tasks.filter(task => task.status === 'queued').length;
  $('done').textContent = complete.length;
  $('issues').textContent = problems.length;
  $('issues').classList.toggle('none', !problems.length);
  $('bar').replaceChildren(...Array.from({ length: state.max_workers }, (_, i) => node('i', '', i < state.running ? 'busy' : '')));
  $('stats').replaceChildren();
  $('stats').append(node('span', `会话名额 ${state.session_tasks}/${state.max_tasks_per_session}`));
  if (finished.length) {
    const times = finished.filter(task => task.started_at).map(task => task.finished_at - task.started_at).sort((a, b) => a - b);
    $('stats').append(node('span', `成功率 ${Math.round(100 * complete.length / finished.length)}%`));
    if (times.length) {
      const mid = Math.floor(times.length / 2);
      const median = times.length % 2 ? times[mid] : (times[mid] + times[mid - 1]) / 2;
      $('stats').append(node('span', `耗时中位数 ${duration(median)}`));
    }
  }
}

async function mutate(action, args, text) {
  if (state.busy) return;
  state.busy = true;
  try {
    await api('action', { action, args });
    for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
    if (action.startsWith('launch')) {
      state.tab = 'all';
      $('workspace').value = '';
    }
    notify(text);
    await refresh();
  } catch (error) { notify(error.message); }
  finally { state.busy = false; }
}

function cancel(task) {
  const dialog = $('confirm');
  dialog.returnValue = 'no';
  $('confirmTitle').textContent = task.executor === 'deepseek' && task.status === 'running'
    ? `将停止「${task.title}」所在 Harness 会话的全部工作和排队消息。` : task.title;
  dialog.addEventListener('close', () => {
    if (dialog.returnValue === 'yes') mutate('cancel', { task_id: task.task_id }, '取消请求已提交');
  }, { once: true });
  dialog.showModal();
}

function actions(task, detail = false) {
  const panel = node('div', undefined, 'actions');
  const ref = { task_id: task.task_id };
  if (!detail) panel.append(button('详情', () => inspect(task.task_id), 'quiet'));
  if (task.archived) {
    panel.append(button('恢复', () => mutate('restore', ref, '已恢复')));
  } else if (active(task)) {
    if (!task.cancelling) panel.append(button('取消', () => cancel(task), 'danger'));
  } else {
    if (!task.successor && (issue(task) || task.status === 'cancelled')) {
      const label = task.reconnect === 'cancel' ? '重新取消' : task.reconnect ? '重新连接' : '重试';
      panel.append(button(label, () => mutate('retry', ref, task.reconnect ? '正在连接原任务' : '已重新排队')));
    }
    panel.append(button('归档', () => mutate('archive', ref, '已归档')));
  }
  return panel;
}

function status(task) {
  if (task.cancelling) return node('span', '正在取消', 'status running');
  if (task.needs_input) return node('span', '等待你处理', 'status blocked');
  if (task.retry_at) return node('span', `${duration(task.retry_at - Date.now())}后续跑`, 'status retry');
  if (task.status === 'running' && task.background) return node('span', '后台收尾', 'status running');
  return node('span', labels[task.status], `status ${task.status}`);
}

function card(task) {
  const item = node('article');
  const row = node('div', undefined, 'row');
  const time = task.started_at ? duration((task.finished_at || Date.now()) - task.started_at) : '';
  row.append(status(task), node('span', time, 'time'));
  item.append(row, button(task.title, () => inspect(task.task_id), 'title'));
  const waiting = task.blocked_by || [];
  const text = waiting.length ? `等待 ${waiting.length} 个前置任务` : task.summary || task.activity;
  if (text) item.append(node('p', text, 'summary'));
  const tags = node('div', undefined, 'tags');
  const path = node('span', folder(task.workspace));
  path.title = task.workspace;
  tags.append(path, node('span', executor(task)));
  if (task.attempt > 1) tags.append(node('span', `第 ${task.attempt} 轮`));
  if (task.retry_health) tags.append(node('span', `自动重试 ${task.retry_health.attempts} 次`));
  if (task.plan.length) tags.append(node('span', `计划 ${task.plan.filter(step => step.status === 'done').length}/${task.plan.length}`));
  if (task.report_count) tags.append(node('span', `${task.report_count} 条报告`));
  if (task.followups) tags.append(node('span', `${task.followups} 条待追问`));
  const footer = node('div', undefined, 'task-footer');
  footer.append(tags, actions(task));
  item.append(footer);
  return item;
}

function render() {
  for (const tab of document.querySelectorAll('[data-tab]')) tab.setAttribute('aria-pressed', tab.dataset.tab === state.tab);
  const filtered = state.tasks.filter(task => !$('workspace').value || task.workspace === $('workspace').value);
  const current = filtered.filter(task => task.archived === (state.tab === 'archive'));
  summary(current);
  const shown = current.filter(task => {
    if (state.tab === 'active') return active(task);
    if (state.tab === 'issues') return issue(task);
    return true;
  });
  const priority = task => issue(task) ? 0 : active(task) ? 1 : 2;
  shown.sort((a, b) => priority(a) - priority(b) || b.updated_at - a.updated_at);
  const groups = new Map();
  for (const task of shown) {
    const key = task.batch_id || task.task_id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(task);
  }
  const list = $('tasks');
  const focused = list.contains(document.activeElement) ? document.activeElement : null;
  const focusedCard = focused?.closest('article')?.dataset.task;
  list.replaceChildren();
  for (const [id, tasks] of groups) {
    const group = node('section', undefined, 'group');
    if (tasks[0].batch_id) {
      const all = state.tasks.filter(task => task.batch_id === id);
      const n = all.filter(task => !active(task)).length;
      const heading = node('div', undefined, 'batch');
      const bar = node('div', undefined, 'progress');
      const fill = node('div');
      fill.style.width = `${n * 100 / all.length}%`;
      bar.append(fill);
      heading.append(node('span', `批次 ${id.slice(2, 8)}`), bar, node('span', `已结算 ${n}/${all.length}`));
      group.append(heading);
    }
    for (const task of tasks) {
      const item = card(task);
      item.dataset.task = task.task_id;
      group.append(item);
    }
    list.append(group);
  }
  if (focusedCard) {
    const item = [...list.querySelectorAll('article')].find(entry => entry.dataset.task === focusedCard);
    const control = item && [...item.querySelectorAll('button')].find(entry => entry.textContent === focused.textContent);
    control?.focus({ preventScroll: true });
  }
  if (!groups.size) {
    const empty = node('section', undefined, 'empty');
    const initial = !state.tasks.length && state.tab === 'all';
    empty.append(node('h3', initial ? '当前会话还没有任务' : '没有符合条件的任务'));
    if (initial) empty.append(node('p', state.folders.length ? '点击「派发」创建任务，或在聊天中使用 /dispatch。' : '请先打开本地工作区。'));
    list.append(empty);
  }
}

function options(select, folders, all) {
  const prior = select.value;
  const choices = folders.map(path => new Option(path, path));
  if (all) choices.unshift(new Option('全部工作区', ''));
  select.replaceChildren(...choices);
  if (folders.includes(prior)) select.value = prior;
}

async function refresh() {
  const generation = ++state.generation;
  try {
    const data = await api('board');
    if (generation !== state.generation) return;
    Object.assign(state, data);
    if (!state.savingWorkers) {
      $('workers').value = String(state.max_workers);
      $('workers').disabled = false;
    }
    const all = [...new Set([...state.folders, ...state.tasks.map(task => task.workspace)])];
    if (JSON.stringify(all) !== state.previous) {
      options($('workspace'), all, true);
      state.previous = JSON.stringify(all);
    }
    const routing = $('routing');
    const routes = JSON.stringify([state.target, state.folders]);
    if (!state.savingRoute && routes !== state.routes) {
      const choices = [new Option('按需派发', ''), new Option('必派发 · 自动选择', 'auto')];
      for (const path of state.folders) choices.push(new Option(`必派发 · ${path}`, path));
      if (!choices.some(option => option.value === state.target)) choices.push(new Option('目标不可用，请重选', state.target));
      routing.replaceChildren(...choices);
      routing.value = state.target;
      routing.disabled = false;
      state.routes = routes;
    }
    $('new').disabled = !state.folders.length;
    $('error').hidden = true;
    render();
    $('updated').textContent = `更新于 ${new Date().toLocaleTimeString('zh-CN', { hour12: false })}`;
    if ($('detail').open && state.selected && state.tasks.find(task => task.task_id === state.selected)?.updated_at !== state.detailTime) {
      await inspect(state.selected, true);
    }
  } catch (error) {
    $('error').textContent = error.message;
    $('error').hidden = false;
    $('updated').textContent = '等待重新连接';
  }
}

async function inspect(id, update = false) {
  try {
    state.selected = id;
    const task = await api('action', { action: 'inspect', args: { task_id: id } });
    if (id !== state.selected || (update && !$('detail').open)) return;
    state.detailTime = task.updated_at;
    const record = $('record');
    const meta = [task.task_id, `执行端 ${executor(task)}`, task.workspace];
    if (task.task_dir) meta.push(`独立目录 ${task.task_dir}`);
    if (task.conversation_id) meta.push(`子会话 ${task.conversation_id}`);
    if (task.deepseek_run_id) meta.push(`Harness 运行 ${task.deepseek_run_id}`);
    if (task.model) meta.push(`模型 ${task.model}`);
    if (task.activity) meta.push(task.activity);
    if (task.depends_on.length) meta.push(`前置任务 ${task.depends_on.join('、')}`);
    if (task.handoff_from) meta.push(`交接自 ${task.handoff_from} · ${task.handoff_reason}`);
    if (task.successor) meta.push(`已交接至 ${task.successor}`);
    if (task.retry_health) meta.push(`已自动重试 ${task.retry_health.attempts} 次，最近故障 ${task.retry_health.last_error}`);
    if (task.last_steer_at) meta.push(`最近一次纠偏注入于 ${new Date(task.last_steer_at).toLocaleTimeString('zh-CN')}`);
    record.replaceChildren(status(task), node('h3', task.title), node('p', meta.join('\n'), 'meta'));
    if (task.executor !== 'deepseek' && task.conversation_id && host.ui?.toggleConversation) {
      record.append(button('打开子会话', () => host.ui.toggleConversation(task.conversation_id), 'quiet'));
    }
    record.append(node('h3', '任务简报'), node('pre', task.brief));
    for (const text of task.pending_steers) record.append(node('h3', '等待本轮纠偏'), node('pre', text));
    for (const text of task.pending_messages) record.append(node('h3', '待处理追问'), node('pre', text));
    if (task.plan.length) {
      record.append(node('h3', '执行计划'));
      const mark = { done: '✓', doing: '●', pending: '○' };
      for (const step of task.plan) record.append(node('p', `${mark[step.status]} ${step.text}`));
    }
    if (task.reports.length) record.append(node('h3', '执行报告'));
    for (const report of task.reports.toReversed()) {
      const entry = node('div', undefined, 'report');
      entry.append(node('span', `${labels[report.status]} · ${new Date(report.at).toLocaleString('zh-CN')}`, 'muted'));
      entry.append(node('p', report.summary));
      if (report.detail) entry.append(node('pre', report.detail));
      record.append(entry);
    }
    record.append(actions(task, true));
    $('follow').hidden = task.archived || task.cancelling || !!task.successor || !!task.reconnect ||
      !!task.needs_input || ['cancelled', 'queued'].includes(task.status);
    $('mode').hidden = task.status !== 'running';
    if (!update) {
      $('message').value = '';
      $('mode').value = 'queue';
      $('detail').showModal();
    }
  } catch (error) { notify(error.message); }
}

function updateItems() {
  const items = [...$('items').children];
  items.forEach((item, index) => {
    item.querySelector('legend').textContent = `任务 ${index + 1}`;
    item.querySelector('.remove').hidden = items.length === 1;
    const panel = item.querySelector('.dependencies');
    const selected = new Set([...panel.querySelectorAll('input:checked')].map(el => el.value));
    item.querySelector('.dep').hidden = !index;
    panel.replaceChildren();
    for (let i = 0; i < index; i++) {
      const label = node('label');
      const checkbox = node('input');
      checkbox.type = 'checkbox';
      checkbox.value = items[i].id;
      checkbox.checked = selected.has(items[i].id);
      label.append(checkbox, `任务 ${i + 1}`);
      panel.append(label);
    }
  });
  $('add').disabled = items.length >= 16;
  updateDeepSeekStatus();
}

async function updateDeepSeekStatus() {
  const status = $('deepseekStatus');
  const selected = $('items').querySelector('select[name=executor] option[value=deepseek]:checked');
  if (!selected) {
    status.hidden = true;
    state.probe = null;
    return;
  }
  if (!status.hidden) return;
  status.hidden = false;
  status.className = '';
  status.textContent = '正在检查 dsh-baton MCP 连接…';
  const probe = state.probe = api('action', { action: 'deepseek' });
  try {
    const result = await probe;
    if (state.probe !== probe) return;
    status.textContent = result.message;
    status.className = result.connected ? 'connected' : 'warning';
  } catch (error) {
    if (state.probe !== probe) return;
    status.textContent = error.message;
    status.className = 'warning';
  }
}

function addItem() {
  const item = $('item').content.firstElementChild.cloneNode(true);
  item.id = crypto.randomUUID();
  item.querySelector('select').onchange = updateDeepSeekStatus;
  item.querySelector('.remove').onclick = () => { item.remove(); updateItems(); };
  $('items').append(item);
  updateItems();
  item.querySelector('input').focus();
}

document.querySelectorAll('button.close').forEach(control => {
  control.onclick = () => control.closest('dialog').close();
});
document.querySelectorAll('[data-tab]').forEach(tab => {
  tab.onclick = () => { state.tab = tab.dataset.tab; render(); };
});
$('workspace').onchange = render;
for (let count = 1; count <= 16; count++) $('workers').add(new Option(`${count} 项`, String(count)));
$('workers').onchange = async event => {
  const control = event.target;
  const limit = Number(control.value);
  control.disabled = true;
  state.savingWorkers = true;
  try {
    const result = await api('action', { action: 'workers', args: { max_workers: limit } });
    state.max_workers = result.max_workers;
    notify(`全局并发上限已保存为 ${result.max_workers} 项`);
  } catch (error) { notify(error.message); }
  finally {
    state.savingWorkers = false;
    control.value = String(state.max_workers);
    control.disabled = false;
    await refresh();
  }
};
$('routing').onchange = async event => {
  const control = event.target;
  const target = control.value;
  control.disabled = true;
  state.savingRoute = true;
  try {
    await api('action', { action: 'target', args: { target } });
    notify(target ? '已开启必派发，主会话的直接文件编辑将受限' : '已恢复按需派发');
  } catch (error) { notify(error.message); }
  finally {
    state.savingRoute = false;
    state.routes = null;
    control.disabled = false;
    await refresh();
  }
};
$('refresh').onclick = refresh;
$('new').onclick = () => {
  options($('target'), state.folders);
  if (state.target === 'auto') $('target').add(new Option('按任务自动选择', ''));
  $('target').value = state.target === 'auto' ? '' : state.folders.includes(state.target) ? state.target : state.folders[0];
  if (!state.target && state.folders.includes($('workspace').value)) $('target').value = $('workspace').value;
  $('target').required = state.target !== 'auto';
  $('items').replaceChildren();
  $('create').showModal();
  addItem();
};
$('add').onclick = addItem;
$('briefs').onsubmit = event => {
  event.preventDefault();
  const items = [...$('items').children];
  const tasks = items.map(item => {
    const selected = [...item.querySelectorAll('.dependencies input:checked')];
    const task = {
      title: item.querySelector('input[name=title]').value, brief: item.querySelector('textarea').value,
      executor: item.querySelector('select[name=executor]').value
    };
    if ($('target').value) task.workspace = $('target').value;
    if (selected.length) task.depends_on_index = selected.map(el => items.findIndex(other => other.id === el.value));
    return task;
  });
  if (tasks.length === 1) mutate('launch', tasks[0], '任务已入队');
  else mutate('launch_many', { tasks }, `已派发 ${tasks.length} 项任务`);
};
$('follow').onsubmit = event => {
  event.preventDefault();
  const mode = $('mode').hidden ? 'queue' : $('mode').value;
  mutate('message', { task_id: state.selected, message: $('message').value, mode }, mode === 'steer' ? '已提交纠偏' : '已提交追问');
};
host.onWorkspaceChange?.(paths => { state.paths = paths; refresh(); });
host.getWorkspaceUris?.().then(paths => { state.paths = paths; refresh(); });
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
refresh();
setInterval(() => { if (!document.hidden) refresh(); }, 2000);
