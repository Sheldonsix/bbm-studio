const $ = id => document.getElementById(id);
let token = '', presets = [], selectedFile = null, taskList = [], polling = false, shuttingDown = false;
const stateNames = { queued: '等待中', running: '翻译中', paused: '已停止', failed: '遇到问题', completed: '已完成' };
const providerNames = { codex: 'Codex', agy: 'agy', openai: 'API', anthropic: 'Anthropic' };

function notice(message, error = false) { $('notice').textContent = message; $('notice').classList.toggle('error', error); $('notice').hidden = !message; }
async function api(url, options = {}) {
  const response = await fetch(url, { ...options, headers: { 'X-BBM-Token': token, ...(options.body instanceof FormData ? {} : { 'Content-Type': 'application/json' }), ...options.headers } });
  if (!response.ok) { let message = `请求失败（${response.status}）`; try { message = (await response.json()).error || message; } catch {} throw new Error(message); }
  return response;
}
function provider() {
  const local = $('source').value !== 'api';
  return { kind: local ? $('source').value : $('protocol').value, binary: local ? $('binary').value : '', baseUrl: local ? '' : $('base-url').value, model: $('model').value.trim() };
}
function config(trial = false) {
  return { provider: provider(), language: $('language').value === 'custom' ? $('custom-language').value.trim() : $('language').value, bilingual: $('output-mode').value === 'bilingual', trial, classify: $('classify').checked, context: $('context').checked, glossary: $('glossary').value, prompt: $('prompt').value };
}
function updateSource(reset = false) {
  const local = $('source').value !== 'api';
  $('local-fields').hidden = !local; $('api-fields').hidden = local;
  $('model-hint').textContent = local ? '可选，留空使用程序默认值' : '填写提供商支持的模型 ID';
  $('model').required = !local; $('base-url').required = !local;
  if (reset) { $('model').value = ''; $('connection-status').textContent = '会发送一条简短请求，消耗少量额度'; $('connection-status').className = ''; if (local) $('binary').value = $('source').value; }
}
function applyPreset() {
  const preset = presets.find(p => p.id === $('preset').value);
  if (preset) { $('base-url').value = preset.baseUrl; $('protocol').value = preset.kind; }
}
function chooseFile(file) {
  if (!file) return;
  if (!/\.(epub|txt|md|markdown|srt)$/i.test(file.name)) { notice('请选择 EPUB、TXT、Markdown 或 SRT 文件。', true); return; }
  if (file.size > 80 * 1024 * 1024) { notice('文件超过 80 MB，请拆分后重试。', true); return; }
  selectedFile = file;
  $('file-title').textContent = file.name;
  $('file-description').textContent = `${file.size < 1048576 ? (file.size / 1024).toFixed(1) + ' KB' : (file.size / 1048576).toFixed(1) + ' MB'} · 点击更换文件`;
  notice('');
}
function element(tag, className, text) { const node = document.createElement(tag); if (className) node.className = className; if (text !== undefined) node.textContent = text; return node; }
function action(label, actionName, task, style = 'secondary') {
  const button = element('button', `button small ${style}`, label); button.type = 'button';
  button.dataset.action = actionName; button.dataset.id = task.id; button.setAttribute('aria-label', `${label}：${task.name}`);
  return button;
}
function renderTasks(tasks) {
  const expanded = new Set([...document.querySelectorAll('.preview[open]')].map(e => e.dataset.id));
  $('task-count').textContent = tasks.length; $('task-total').textContent = tasks.length; $('empty-state').hidden = tasks.length > 0;
  const fragment = document.createDocumentFragment();
  for (const task of tasks) {
    const card = element('article', 'task-card'); card.dataset.id = task.id;
    const top = element('div', 'task-card-top');
    top.append(element('span', 'task-type', task.ext.slice(1).toUpperCase()));
    const info = element('div', 'task-info'); info.append(element('h3', 'task-name', task.name), element('div', 'task-meta', `${providerNames[task.config.provider.kind]} · ${task.config.language} · ${task.config.bilingual ? '双语' : '仅译文'}${task.config.trial ? ' · 试译' : ''}`));
    top.append(info, element('span', `status ${task.status}`, stateNames[task.status])); card.append(top);
    const stage = element('div', 'task-stage'); stage.append(element('span', '', task.stage), element('span', '', `${task.done} / ${task.total || '—'}`)); card.append(stage);
    const progress = element('progress', 'progress'); progress.max = Math.max(task.total, 1); progress.value = task.done; progress.setAttribute('aria-label', `${task.name} 翻译进度`); card.append(progress);
    if (task.error) card.append(element('p', 'task-error', task.error));
    for (const warning of task.warnings) card.append(element('p', 'task-warning', warning));
    const actions = element('div', 'task-actions');
    if (['running', 'queued'].includes(task.status)) actions.append(action('停止', 'stop', task));
    if (['paused', 'failed'].includes(task.status)) actions.append(action('继续翻译', 'resume', task, 'primary'));
    if (task.hasOutput) actions.append(action('下载译本 ↓', 'download', task, 'primary'));
    if (task.config.trial && task.status === 'completed') actions.append(action('继续翻译全书', 'full', task));
    if (!['running', 'queued'].includes(task.status)) { const remove = action('删除', 'delete', task); remove.classList.add('delete-task'); actions.append(remove); }
    card.append(actions);
    if (task.preview.length) {
      const preview = element('details', 'preview'); preview.dataset.id = task.id; preview.open = expanded.has(task.id);
      preview.append(element('summary', '', '查看译文预览'));
      for (const pair of task.preview.slice(0, 2)) {
        const clean = text => text.replace(/⟦BBM\d+⟧/g, '');
        preview.append(element('div', 'preview-label', '原文'), element('div', 'preview-text', clean(pair.source)), element('div', 'preview-label', '译文'), element('div', 'preview-text translation', clean(pair.translation)));
      }
      card.append(preview);
    }
    fragment.append(card);
  }
  const focus = document.activeElement;
  const focusAction = focus?.dataset.action, focusId = focus?.dataset.id;
  $('tasks').replaceChildren(fragment);
  if (focusAction && focusId) document.querySelector(`[data-action="${focusAction}"][data-id="${focusId}"]`)?.focus({ preventScroll: true });
}
async function refresh() {
  if (polling || shuttingDown) return;
  polling = true;
  try {
    const tasks = await (await api('/api/tasks')).json();
    if (JSON.stringify(tasks) !== JSON.stringify(taskList)) { taskList = tasks; renderTasks(tasks); }
    $('queue-note').textContent = tasks.some(t => t.status === 'running') ? '翻译进行中，进度自动保存' : '一次专注一个任务';
    $('queue-note').classList.remove('offline');
  } catch { $('queue-note').textContent = '连接已断开，请确认程序正在运行'; $('queue-note').classList.add('offline'); }
  finally { polling = false; }
}
async function confirmAction(title, message) {
  $('confirm-title').textContent = title; $('confirm-message').textContent = message;
  const dialog = $('confirm-dialog'); dialog.returnValue = ''; dialog.showModal();
  return new Promise(resolve => dialog.addEventListener('close', () => resolve(dialog.returnValue === 'confirm'), { once: true }));
}
$('source').addEventListener('change', () => updateSource(true));
$('preset').addEventListener('change', applyPreset);
$('language').addEventListener('change', () => { $('custom-language').hidden = $('language').value !== 'custom'; });
$('show-key').addEventListener('click', () => { const reveal = $('key').type === 'password'; $('key').type = reveal ? 'text' : 'password'; $('show-key').textContent = reveal ? '隐藏' : '显示'; $('show-key').setAttribute('aria-label', reveal ? '隐藏 API 密钥' : '显示 API 密钥'); });
$('file').addEventListener('change', event => chooseFile(event.target.files[0]));
$('dropzone').addEventListener('dragover', event => { event.preventDefault(); $('dropzone').classList.add('dragging'); });
$('dropzone').addEventListener('dragleave', () => $('dropzone').classList.remove('dragging'));
$('dropzone').addEventListener('drop', event => { event.preventDefault(); $('dropzone').classList.remove('dragging'); chooseFile(event.dataTransfer.files[0]); });
$('test-connection').addEventListener('click', async () => {
  const button = $('test-connection'); button.disabled = true;
  $('connection-status').textContent = '正在检测程序、账号与模型…'; $('connection-status').className = '';
  try {
    const response = await (await api('/api/providers/test', { method: 'POST', body: JSON.stringify({ provider: provider(), apiKey: $('key').value }) })).json();
    $('connection-status').textContent = response.message; $('connection-status').className = 'success';
    await api('/api/settings', { method: 'POST', body: JSON.stringify(config()) });
  } catch (error) { $('connection-status').textContent = error.message; $('connection-status').className = 'error'; }
  finally { button.disabled = false; }
});
$('translation-form').addEventListener('submit', async event => {
  event.preventDefault();
  if (!selectedFile) { notice('请先选择要翻译的文件。', true); $('file').focus(); return; }
  if (!config().language) { notice('请填写目标语言。', true); return; }
  $('trial').disabled = true; $('translate').disabled = true;
  try {
    const form = new FormData(); form.append('config', JSON.stringify(config(event.submitter?.value === 'trial'))); form.append('apiKey', $('key').value); form.append('file', selectedFile);
    await api('/api/tasks', { method: 'POST', body: form });
    notice('任务已创建。你可以留在这里查看进度，也可以关闭网页。'); await refresh();
    if (window.innerWidth < 650) $('tasks-title').scrollIntoView({ behavior: 'smooth', block: 'start' });
  } catch (error) { notice(error.message, true); }
  finally { $('trial').disabled = false; $('translate').disabled = false; }
});
$('tasks').addEventListener('click', async event => {
  const button = event.target.closest('button[data-action]'); if (!button) return;
  const task = taskList.find(t => t.id === button.dataset.id); if (!task) return;
  const command = button.dataset.action;
  if (command === 'delete' && !await confirmAction('删除这个任务？', '任务、续译记录和本机生成的文件将一起删除。你上传前的原始文件不会受到影响。')) return;
  button.disabled = true;
  try {
    if (command === 'download') {
      const response = await api(`/api/tasks/${task.id}/download`);
      const blob = await response.blob(), url = URL.createObjectURL(blob), anchor = document.createElement('a');
      anchor.href = url; anchor.download = `${task.name.replace(/\.[^.]+$/, '')}_${task.config.trial ? '试译' : task.config.bilingual ? '双语' : '译文'}${task.ext}`; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 30000);
    } else {
      if (['resume', 'full'].includes(command) && ['openai', 'anthropic'].includes(task.config.provider.kind)) {
        const current = provider();
        const canonical = url => url.trim().replace(/\/+$/, '').replace(/\/(chat\/completions|messages)$/, '').replace(current.kind === 'anthropic' ? /\/v1$/ : /$^/, '');
        if (current.kind !== task.config.provider.kind || canonical(current.baseUrl) !== canonical(task.config.provider.baseUrl)) {
          notice(`此任务使用 ${task.config.provider.baseUrl}。请将左侧翻译来源切换到该提供商，并填写对应密钥后再继续。`, true);
          return;
        }
        notice(`继续使用任务原有模型 ${task.config.provider.model}，已完成的片段会直接复用。`);
      }
      await api(`/api/tasks/${task.id}${command === 'delete' ? '' : '/' + command}`, { method: command === 'delete' ? 'DELETE' : 'POST', body: command === 'delete' ? undefined : JSON.stringify({ apiKey: $('key').value }) });
      await refresh();
    }
  } catch (error) { notice(error.message, true); }
  finally { button.disabled = false; }
});
$('shutdown').addEventListener('click', async () => {
  if (!await confirmAction('退出 BBM Studio？', '正在运行的翻译会停止并保留进度。下次打开程序后可以继续。')) return;
  try { await api('/api/shutdown', { method: 'POST', body: '{}' }); shuttingDown = true; notice('程序已退出，进度已保留。可以关闭此页面。'); document.querySelectorAll('button').forEach(b => { b.disabled = true; }); }
  catch (error) { notice(error.message, true); }
});
async function init() {
  try {
    const response = await fetch('/api/bootstrap'); if (!response.ok) throw new Error('无法连接本机服务');
    const data = await response.json(); token = data.token; presets = data.presets;
    for (const preset of presets) { const option = element('option', '', preset.name); option.value = preset.id; $('preset').append(option); }
    applyPreset();
    const saved = data.settings;
    if (saved) {
      const p = saved.provider;
      $('source').value = ['codex', 'agy'].includes(p.kind) ? p.kind : 'api';
      $('binary').value = p.binary || p.kind; $('protocol').value = p.kind === 'anthropic' ? 'anthropic' : 'openai';
      $('preset').value = presets.find(v => v.baseUrl === p.baseUrl)?.id || 'custom'; $('base-url').value = p.baseUrl; $('model').value = p.model;
      if ([...$('language').options].some(o => o.value === saved.language)) $('language').value = saved.language;
      else { $('language').value = 'custom'; $('custom-language').value = saved.language; $('custom-language').hidden = false; }
      $('output-mode').value = saved.bilingual ? 'bilingual' : 'translation'; $('classify').checked = saved.classify; $('context').checked = saved.context; $('prompt').value = saved.prompt; $('glossary').value = saved.glossary;
    }
    updateSource(); await refresh(); setInterval(refresh, 1500);
  } catch (error) { notice(`启动失败：${error.message}。请重新打开程序。`, true); }
}
void init();
