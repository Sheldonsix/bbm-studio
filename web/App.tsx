import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import type { ProviderConfig, RunConfig, Task } from '../src/types';
import { ConfirmDialog, type Confirmation } from './ConfirmDialog';
import { TaskCard, type TaskAction } from './TaskCard';

interface Preset { id: string; name: string; kind: 'openai' | 'anthropic'; baseUrl: string }
interface Bootstrap { token: string; presets: Preset[]; settings: RunConfig | null; version: string }
interface FormState {
  source: 'codex' | 'agy' | 'api'; preset: string; protocol: 'openai' | 'anthropic';
  binary: string; baseUrl: string; model: string; apiKey: string;
  language: string; customLanguage: string; bilingual: boolean;
  classify: boolean; context: boolean; glossary: string; prompt: string;
}
const languages = ['简体中文', '繁體中文', 'English', '日本語', '한국어', 'Français', 'Deutsch', 'Español'];
const defaults: FormState = { source: 'codex', preset: 'openai', protocol: 'openai', binary: 'codex', baseUrl: '', model: '', apiKey: '', language: '简体中文', customLanguage: '', bilingual: true, classify: true, context: true, glossary: '', prompt: '' };
const errorMessage = (error: unknown) => error instanceof Error ? error.message : '操作失败，请重试';

export function App() {
  const [form, setForm] = useState(defaults);
  const [token, setToken] = useState('');
  const [presets, setPresets] = useState<Preset[]>([]);
  const [version, setVersion] = useState('0.1.0');
  const [tasks, setTasks] = useState<Task[]>([]);
  const [file, setFile] = useState<File>();
  const [notice, setNotice] = useState({ message: '正在连接本机服务…', error: false });
  const [connection, setConnection] = useState({ message: '会发送一条简短请求，消耗少量额度', status: '' });
  const [checking, setChecking] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [offline, setOffline] = useState(false);
  const [shuttingDown, setShuttingDown] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const fileInput = useRef<HTMLInputElement>(null);
  const tasksTitle = useRef<HTMLHeadingElement>(null);
  const local = form.source !== 'api';
  const ready = Boolean(token);
  function update<K extends keyof FormState>(key: K, value: FormState[K]) { setForm(old => ({ ...old, [key]: value })); }
  function message(text: string, error = false) { setNotice({ message: text, error }); }
  function provider(): ProviderConfig { return { kind: local ? form.source as 'codex' | 'agy' : form.protocol, binary: local ? form.binary : '', baseUrl: local ? '' : form.baseUrl, model: form.model.trim() }; }
  function config(trial = false): RunConfig { return { provider: provider(), language: form.language === 'custom' ? form.customLanguage.trim() : form.language, bilingual: form.bilingual, trial, classify: form.classify, context: form.context, glossary: form.glossary, prompt: form.prompt }; }

  const api = useCallback(async (url: string, options: RequestInit = {}) => {
    const response = await fetch(url, { ...options, headers: { 'X-BBM-Token': token, ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}), ...options.headers } });
    if (!response.ok) {
      let message = `请求失败（${response.status}）`;
      try { message = (await response.json()).error || message; } catch { }
      throw new Error(message);
    }
    return response;
  }, [token]);

  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch('/api/bootstrap', { signal: controller.signal });
        if (!response.ok) throw new Error('无法连接本机服务');
        const data: Bootstrap = await response.json();
        if (controller.signal.aborted) return;
        setPresets(data.presets); setVersion(data.version);
        const saved = data.settings, p = saved?.provider;
        setForm(saved && p ? {
          source: p.kind === 'codex' || p.kind === 'agy' ? p.kind : 'api',
          preset: data.presets.find(v => v.baseUrl === p.baseUrl)?.id || 'custom',
          protocol: p.kind === 'anthropic' ? 'anthropic' : 'openai',
          binary: p.binary || p.kind, baseUrl: p.baseUrl, model: p.model, apiKey: '',
          language: languages.includes(saved.language) ? saved.language : 'custom',
          customLanguage: languages.includes(saved.language) ? '' : saved.language,
          bilingual: saved.bilingual, classify: saved.classify, context: saved.context,
          glossary: saved.glossary, prompt: saved.prompt,
        } : { ...defaults, baseUrl: data.presets[0]?.baseUrl || '' });
        setToken(data.token); setNotice({ message: '', error: false });
      } catch (error) { if (!controller.signal.aborted) setNotice({ message: `启动失败：${errorMessage(error)}。请重新打开程序。`, error: true }); }
    })();
    return () => controller.abort();
  }, []);

  const refresh = useCallback(async (signal?: AbortSignal) => {
    const list: Task[] = await (await api('/api/tasks', { signal })).json();
    if (!signal?.aborted) { setTasks(previous => JSON.stringify(previous) === JSON.stringify(list) ? previous : list); setOffline(false); }
  }, [api]);
  useEffect(() => {
    if (!token || shuttingDown) return;
    const controller = new AbortController();
    let busy = false;
    const poll = async () => {
      if (busy) return;
      busy = true;
      try { await refresh(controller.signal); } catch { if (!controller.signal.aborted) setOffline(true); }
      finally { busy = false; }
    };
    void poll();
    const interval = setInterval(() => void poll(), 1500);
    return () => { clearInterval(interval); controller.abort(); };
  }, [token, shuttingDown, refresh]);

  function changeSource(source: FormState['source']) {
    setForm(old => ({ ...old, source, model: '', binary: source === 'api' ? old.binary : source }));
    setConnection({ message: '会发送一条简短请求，消耗少量额度', status: '' });
  }
  function changePreset(id: string) {
    const preset = presets.find(p => p.id === id);
    if (preset) setForm(old => ({ ...old, preset: id, baseUrl: preset.baseUrl, protocol: preset.kind }));
  }
  function chooseFile(next?: File) {
    if (!next) return;
    if (!/\.(epub|txt|md|markdown|srt)$/i.test(next.name)) { setFile(undefined); message('请选择 EPUB、TXT、Markdown 或 SRT 文件。', true); return; }
    if (next.size > 80 * 1024 * 1024) { setFile(undefined); message('文件超过 80 MB，请拆分后重试。', true); return; }
    setFile(next); message('');
  }
  async function testConnection() {
    setChecking(true); setConnection({ message: '正在检测程序、账号与模型…', status: '' });
    const snapshot = config();
    try {
      const response = await (await api('/api/providers/test', { method: 'POST', body: JSON.stringify({ provider: snapshot.provider, apiKey: form.apiKey }) })).json();
      setConnection({ message: response.message, status: 'success' });
      await api('/api/settings', { method: 'POST', body: JSON.stringify(snapshot) });
    } catch (error) { setConnection({ message: errorMessage(error), status: 'error' }); }
    finally { setChecking(false); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!file) { message('请先选择要翻译的文件。', true); fileInput.current?.focus(); return; }
    if (!config().language) { message('请填写目标语言。', true); return; }
    const button = (event.nativeEvent as SubmitEvent).submitter as HTMLButtonElement | null;
    setSubmitting(true);
    try {
      const body = new FormData(); body.append('config', JSON.stringify(config(button?.value === 'trial'))); body.append('apiKey', form.apiKey); body.append('file', file);
      await api('/api/tasks', { method: 'POST', body });
      message('任务已创建。你可以留在这里查看进度，也可以关闭网页。'); await refresh();
      if (window.innerWidth < 650) tasksTitle.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
    } catch (error) { message(errorMessage(error), true); }
    finally { setSubmitting(false); }
  }
  function confirmAction(title: string, message: string) { return new Promise<boolean>(resolve => setConfirmation({ title, message, resolve })); }
  async function taskAction(command: TaskAction, task: Task) {
    if (command === 'delete' && !await confirmAction('删除这个任务？', '任务、续译记录和本机生成的文件将一起删除。你上传前的原始文件不会受到影响。')) return;
    setPending(old => new Set(old).add(task.id));
    try {
      if (command === 'download') {
        const response = await api(`/api/tasks/${task.id}/download`);
        const url = URL.createObjectURL(await response.blob()), anchor = document.createElement('a');
        anchor.href = url; anchor.download = `${task.name.replace(/\.[^.]+$/, '')}_${task.config.trial ? '试译' : task.config.bilingual ? '双语' : '译文'}${task.ext}`; anchor.click(); setTimeout(() => URL.revokeObjectURL(url), 30000);
      } else {
        if (['resume', 'full'].includes(command) && ['openai', 'anthropic'].includes(task.config.provider.kind)) {
          const current = provider();
          const canonical = (url: string) => url.trim().replace(/\/+$/, '').replace(/\/(chat\/completions|messages)$/, '').replace(current.kind === 'anthropic' ? /\/v1$/ : /$^/, '');
          if (current.kind !== task.config.provider.kind || canonical(current.baseUrl) !== canonical(task.config.provider.baseUrl)) {
            message(`此任务使用 ${task.config.provider.baseUrl}。请将左侧翻译来源切换到该提供商，并填写对应密钥后再继续。`, true); return;
          }
          message(`继续使用任务原有模型 ${task.config.provider.model}，已完成的片段会直接复用。`);
        }
        await api(`/api/tasks/${task.id}${command === 'delete' ? '' : '/' + command}`, { method: command === 'delete' ? 'DELETE' : 'POST', body: command === 'delete' ? undefined : JSON.stringify({ apiKey: form.apiKey }) });
        await refresh();
      }
    } catch (error) { message(errorMessage(error), true); }
    finally { setPending(old => { const next = new Set(old); next.delete(task.id); return next; }); }
  }
  async function shutdown() {
    if (!await confirmAction('退出 BBM Studio？', '正在运行的翻译会停止并保留进度。下次打开程序后可以继续。')) return;
    try { await api('/api/shutdown', { method: 'POST', body: '{}' }); setShuttingDown(true); update('apiKey', ''); message('程序已退出，进度已保留。可以关闭此页面。'); }
    catch (error) { message(errorMessage(error), true); }
  }
  const disabled = !ready || shuttingDown;
  const fileSize = file ? file.size < 1048576 ? `${(file.size / 1024).toFixed(1)} KB` : `${(file.size / 1048576).toFixed(1)} MB` : '';
  return <>
    <a className="skip-link" href="#main">跳到工作台</a>
    <aside className="sidebar">
      <a className="brand" href="/" aria-label="BBM Studio 首页"><span className="brand-icon" aria-hidden="true">b<span>b</span></span><span>BBM<span className="brand-studio">STUDIO</span></span></a>
      <div className="sidebar-label">你的翻译空间</div>
      <a className="nav-item active" href="#main"><span aria-hidden="true">▤</span> 翻译工作台 <span id="task-count" className="nav-count">{tasks.length}</span></a>
      <a className="nav-item" href="/sample.md" download><span aria-hidden="true">↓</span> 下载示例文档</a>
      <div className="sidebar-note"><span className="book-art" aria-hidden="true">A<span>译</span></span><p>保留原文的细节，<br />添上熟悉的语言。</p><small>EPUB · TXT · Markdown · SRT</small></div>
      <div className="sidebar-bottom"><span className="local-dot" /><span>在你的电脑上运行</span><button id="shutdown" className="text-button" type="button" disabled={disabled} onClick={() => void shutdown()}>退出</button></div>
    </aside>
    <main id="main">
      <header className="page-header"><div><div className="eyebrow">YOUR LOCAL TRANSLATION DESK</div><h1>翻译工作台<span className="title-dot">.</span></h1><p>从一本书、一篇文章，到一段对白。</p></div><div className="privacy-chip"><span className="local-dot" /> 本地管理 · 自选模型</div></header>
      <div id="notice" className={`notice${notice.error ? ' error' : ''}`} role="status" hidden={!notice.message}>{notice.message}</div>
      <div className="workspace">
        <section className="composer panel" aria-labelledby="new-title">
          <div className="panel-heading"><h2 id="new-title">新建翻译</h2><span className="small-label">从这里开始</span></div>
          <form id="translation-form" onSubmit={event => void submit(event)}>
            <fieldset disabled={disabled}><legend><span className="step">01</span> 选择文件</legend>
              <label className={`dropzone${dragging ? ' dragging' : ''}`} id="dropzone" onDragOver={event => { event.preventDefault(); setDragging(true); }} onDragLeave={() => setDragging(false)} onDrop={event => { event.preventDefault(); setDragging(false); if (!disabled) chooseFile(event.dataTransfer.files[0]); }}>
                <input id="file" ref={fileInput} type="file" accept=".epub,.txt,.md,.markdown,.srt" aria-label="选择要翻译的文件" onChange={event => chooseFile(event.target.files?.[0])} />
                <span className="file-icon" aria-hidden="true">↥</span><strong id="file-title">{file?.name || '把文件拖到这里'}</strong><span id="file-description">{file ? `${fileSize} · 点击更换文件` : '或点击选择文件'}</span><small>EPUB、TXT、Markdown、SRT · 最大 80 MB</small>
              </label>
            </fieldset>
            <fieldset disabled={disabled}><legend><span className="step">02</span> 翻译来源</legend>
              <label htmlFor="source">使用哪种方式</label>
              <select id="source" value={form.source} onChange={event => changeSource(event.target.value as FormState['source'])}><option value="codex">本地 Codex</option><option value="agy">本地 agy / Antigravity</option><option value="api">API 提供商</option></select>
              <div id="local-fields" hidden={!local}><label htmlFor="binary">程序路径</label><input id="binary" type="text" value={form.binary} onChange={event => update('binary', event.target.value)} placeholder="codex 或程序的完整路径" spellCheck={false} /><p className="field-note">复用该程序的登录状态，请先在对应应用中完成登录。</p></div>
              <div id="api-fields" hidden={local}>
                <label htmlFor="preset">提供商</label><select id="preset" value={form.preset} onChange={event => changePreset(event.target.value)}>{presets.map(preset => <option key={preset.id} value={preset.id}>{preset.name}</option>)}</select>
                <div className="two-fields"><div><label htmlFor="protocol">API 协议</label><select id="protocol" value={form.protocol} onChange={event => update('protocol', event.target.value as FormState['protocol'])}><option value="openai">OpenAI 兼容</option><option value="anthropic">Anthropic</option></select></div><div><label htmlFor="key">API 密钥</label><div className="password-field"><input id="key" type={revealed ? 'text' : 'password'} autoComplete="off" spellCheck={false} placeholder="sk-…" value={form.apiKey} onChange={event => update('apiKey', event.target.value)} /><button id="show-key" type="button" aria-label={`${revealed ? '隐藏' : '显示'} API 密钥`} onClick={() => setRevealed(old => !old)}>{revealed ? '隐藏' : '显示'}</button></div></div></div>
                <label htmlFor="base-url">API 地址</label><input id="base-url" type="url" spellCheck={false} placeholder="https://api.example.com/v1" required={!local} value={form.baseUrl} onChange={event => update('baseUrl', event.target.value)} /><p className="field-note">密钥仅本次使用，退出程序后清除。</p>
              </div>
              <label htmlFor="model">模型 <span id="model-hint" className="optional">{local ? '可选，留空使用程序默认值' : '填写提供商支持的模型 ID'}</span></label><input id="model" type="text" spellCheck={false} placeholder="输入模型 ID" required={!local} value={form.model} onChange={event => update('model', event.target.value)} />
              <div className="connection-row"><button id="test-connection" type="button" className="button small secondary" disabled={checking} onClick={() => void testConnection()}>检测连接</button><span id="connection-status" role="status" className={connection.status}>{connection.message}</span></div>
            </fieldset>
            <fieldset disabled={disabled}><legend><span className="step">03</span> 翻译偏好</legend>
              <div className="two-fields"><div><label htmlFor="language">目标语言</label><select id="language" value={form.language} onChange={event => update('language', event.target.value)}>{languages.map(language => <option key={language}>{language}</option>)}<option value="custom">其他语言…</option></select></div><div><label htmlFor="output-mode">输出方式</label><select id="output-mode" value={form.bilingual ? 'bilingual' : 'translation'} onChange={event => update('bilingual', event.target.value === 'bilingual')}><option value="bilingual">原文 + 译文</option><option value="translation">仅译文</option></select></div></div>
              <input id="custom-language" type="text" placeholder="输入目标语言名称或语言代码" aria-label="自定义目标语言" hidden={form.language !== 'custom'} value={form.customLanguage} onChange={event => update('customLanguage', event.target.value)} />
              <details className="advanced"><summary>高级设置 <span>上下文、术语与风格</span></summary><div className="advanced-content">
                <label className="check-row"><input id="classify" type="checkbox" checked={form.classify} onChange={event => update('classify', event.target.checked)} /><span>自动识别 EPUB 正文<small>识别出版信息与机械性内容，分类会使用模型额度。</small></span></label>
                <label className="check-row"><input id="context" type="checkbox" checked={form.context} onChange={event => update('context', event.target.checked)} /><span>在请求中附带前文<small>帮助统一用词；本地程序也会保留自身会话。</small></span></label>
                <label htmlFor="glossary">术语表 <span className="optional">可选</span></label><textarea id="glossary" rows={3} placeholder={'每行一条，例如：\nmachine learning = 机器学习'} value={form.glossary} onChange={event => update('glossary', event.target.value)} />
                <label htmlFor="prompt">翻译风格 <span className="optional">可选</span></label><textarea id="prompt" rows={3} placeholder="例如：语言自然流畅，保留作者的幽默感。" value={form.prompt} onChange={event => update('prompt', event.target.value)} />
              </div></details>
            </fieldset>
            <div className="submit-actions"><button className="button secondary" id="trial" type="submit" value="trial" disabled={disabled || submitting}>先试译 5 个片段</button><button className="button primary" id="translate" type="submit" value="full" disabled={disabled || submitting}>开始翻译 <span aria-hidden="true">↗</span></button></div>
            <p className="submit-note">书籍由本机处理；待译正文会发送给你选择的模型服务。</p>
          </form>
        </section>
        <section className="tasks-area" aria-labelledby="tasks-title"><div className="tasks-heading"><h2 id="tasks-title" ref={tasksTitle}>翻译任务 <span id="task-total">{tasks.length}</span></h2><span id="queue-note" className={offline ? 'offline' : ''}>{offline ? '连接已断开，请确认程序正在运行' : tasks.some(t => t.status === 'running') ? '翻译进行中，进度自动保存' : '一次专注一个任务'}</span></div>
          <div id="tasks" aria-live="polite">{tasks.map(task => <TaskCard key={task.id} task={task} disabled={shuttingDown || pending.has(task.id)} onAction={(command, task) => void taskAction(command, task)} />)}</div>
          <div id="empty-state" className="empty-state" hidden={tasks.length > 0}><div className="empty-illustration" aria-hidden="true"><div className="paper paper-back" /><div className="paper paper-front"><span>Aa</span><i /><i /><i /></div><span className="translation-stamp">译</span></div><h3>下一本双语读物，从这里开始</h3><p>在左侧选择文件和翻译来源。<br />进度、译文预览与完成的文件会显示在这里。</p><span className="empty-caption">留住原文，读得更近。</span></div>
          <div className="task-help"><span aria-hidden="true">↺</span><p><strong>随时停下，接着翻译。</strong><br />已完成的片段保存在本机，关闭网页不会中断翻译。</p></div>
        </section>
      </div>
      <footer>BBM Studio <span>让阅读少一道语言的距离</span><span id="version">v{version}</span></footer>
    </main>
    <ConfirmDialog value={confirmation} onClose={() => setConfirmation(undefined)} />
  </>;
}
