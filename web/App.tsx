import { tw, buttons } from './twind';
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type FormEvent,
} from 'react';
import type { ProviderConfig, RunConfig, Task } from '../src/types';
import { ConfirmDialog, type Confirmation } from './ConfirmDialog';
import { TaskCard, type TaskAction } from './TaskCard';

interface Preset {
  id: string;
  name: string;
  kind: 'openai' | 'anthropic';
  baseUrl: string;
}
interface Bootstrap {
  token: string;
  presets: Preset[];
  settings: RunConfig | null;
  version: string;
}
interface FormState {
  source: 'codex' | 'agy' | 'api';
  preset: string;
  protocol: 'openai' | 'anthropic';
  binary: string;
  baseUrl: string;
  model: string;
  apiKey: string;
  language: string;
  customLanguage: string;
  bilingual: boolean;
  classify: boolean;
  context: boolean;
  glossary: string;
  prompt: string;
}
const languages = [
  '简体中文',
  '繁體中文',
  'English',
  '日本語',
  '한국어',
  'Français',
  'Deutsch',
  'Español',
];
const defaults: FormState = {
  source: 'codex',
  preset: 'openai',
  protocol: 'openai',
  binary: 'codex',
  baseUrl: '',
  model: '',
  apiKey: '',
  language: '简体中文',
  customLanguage: '',
  bilingual: true,
  classify: true,
  context: true,
  glossary: '',
  prompt: '',
};
const errorMessage = (error: unknown) =>
  error instanceof Error ? error.message : '操作失败，请重试';

export function App() {
  const [bootstrap, setBootstrap] = useState<Bootstrap>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const endSession = useCallback(() => setBootstrap(undefined), []);

  async function load(signal?: AbortSignal): Promise<Bootstrap | undefined> {
    const response = await fetch('/api/bootstrap', { signal });
    if (response.status === 401) return;
    if (!response.ok) throw new Error('无法连接本机服务，请确认程序正在运行');
    return response.json();
  }
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) setBootstrap(data);
      })
      .catch((error) => {
        if (!controller.signal.aborted) setError(errorMessage(error));
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, []);

  async function login(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget,
      data = new FormData(form);
    setSubmitting(true);
    setError('');
    try {
      const response = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          username: data.get('username'),
          password: data.get('password'),
        }),
      });
      if (!response.ok)
        throw new Error((await response.json()).error || '登录失败，请重试');
      form.reset();
      const bootstrap = await load();
      if (!bootstrap) throw new Error('会话已过期，请重新登录');
      setBootstrap(bootstrap);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  if (bootstrap)
    return <Workspace bootstrap={bootstrap} onSessionEnd={endSession} />;
  return (
    <main
      className={tw(
        'mx-auto flex min-h-screen max-w-md items-center px-5 py-10',
      )}
    >
      <section
        className={tw(
          'w-full rounded-xl border border-line bg-paper p-6 shadow-sm',
        )}
        aria-labelledby="login-title"
      >
        <p className={tw('m-0 font-serif text-xl text-green')}>BBM Studio</p>
        <h1 id="login-title">管理员登录</h1>
        <p className={tw('text-muted')}>使用管理员账号登录翻译工作台。</p>
        {loading ? (
          <p role="status">正在检查登录状态…</p>
        ) : (
          <form onSubmit={(event) => void login(event)}>
            <label htmlFor="username">管理员账号</label>
            <input
              id="username"
              name="username"
              autoComplete="username"
              maxLength={256}
              required
              disabled={submitting}
            />
            <label htmlFor="password">密码</label>
            <input
              id="password"
              name="password"
              type="password"
              autoComplete="current-password"
              maxLength={1024}
              required
              disabled={submitting}
            />
            {error && (
              <p role="alert" className={tw('text-[#8b402b]')}>
                {error}
              </p>
            )}
            <button
              type="submit"
              className={tw(`${buttons.base} ${buttons.primary} mt-6 w-full`)}
              disabled={submitting}
            >
              {submitting ? '正在登录…' : '登录'}
            </button>
          </form>
        )}
      </section>
    </main>
  );
}

function Workspace({
  bootstrap,
  onSessionEnd,
}: {
  bootstrap: Bootstrap;
  onSessionEnd: () => void;
}) {
  const [form, setForm] = useState(defaults);
  const [token, setToken] = useState('');
  const [presets, setPresets] = useState<Preset[]>([]);
  const [version, setVersion] = useState('0.1.0');
  const [tasks, setTasks] = useState<Task[]>([]);
  const [file, setFile] = useState<File>();
  const [notice, setNotice] = useState({
    message: '正在连接本机服务…',
    error: false,
  });
  const [connection, setConnection] = useState({
    message: '会发送一条简短请求，消耗少量额度',
    status: '',
  });
  const [checking, setChecking] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState('');
  const [pending, setPending] = useState<Set<string>>(new Set());
  const [offline, setOffline] = useState(false);
  const [shuttingDown, setShuttingDown] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [confirmation, setConfirmation] = useState<Confirmation>();
  const fileInput = useRef<HTMLInputElement>(null);
  const submitErrorRef = useRef<HTMLParagraphElement>(null);
  const tasksTitle = useRef<HTMLHeadingElement>(null);
  const local = form.source !== 'api';
  const ready = Boolean(token);
  function update<K extends keyof FormState>(key: K, value: FormState[K]) {
    setForm((old) => ({ ...old, [key]: value }));
  }
  function reportSubmitError(text: string) {
    setSubmitError(text);
    requestAnimationFrame(() => submitErrorRef.current?.focus());
  }
  function message(text: string, error = false) {
    setNotice({ message: text, error });
  }
  function provider(): ProviderConfig {
    return {
      kind: local ? (form.source as 'codex' | 'agy') : form.protocol,
      binary: local ? form.binary : '',
      baseUrl: local ? '' : form.baseUrl,
      model: form.model.trim(),
    };
  }
  function config(trial = false): RunConfig {
    return {
      provider: provider(),
      language:
        form.language === 'custom' ? form.customLanguage.trim() : form.language,
      bilingual: form.bilingual,
      trial,
      classify: form.classify,
      context: form.context,
      glossary: form.glossary,
      prompt: form.prompt,
    };
  }

  const api = useCallback(
    async (url: string, options: RequestInit = {}) => {
      const response = await fetch(url, {
        ...options,
        headers: {
          'X-BBM-Token': token,
          ...(options.body && !(options.body instanceof FormData)
            ? { 'Content-Type': 'application/json' }
            : {}),
          ...options.headers,
        },
      });
      if (!response.ok) {
        if (response.status === 401) onSessionEnd();
        let message = `请求失败（${response.status}）`;
        try {
          message = (await response.json()).error || message;
        } catch {}
        throw new Error(message);
      }
      return response;
    },
    [token, onSessionEnd],
  );

  useEffect(() => {
    const data = bootstrap;
    setPresets(data.presets);
    setVersion(data.version);
    const saved = data.settings,
      p = saved?.provider;
    setForm(
      saved && p
        ? {
            source: p.kind === 'codex' || p.kind === 'agy' ? p.kind : 'api',
            preset:
              data.presets.find((v) => v.baseUrl === p.baseUrl)?.id || 'custom',
            protocol: p.kind === 'anthropic' ? 'anthropic' : 'openai',
            binary: p.binary || p.kind,
            baseUrl: p.baseUrl,
            model: p.model,
            apiKey: '',
            language: languages.includes(saved.language)
              ? saved.language
              : 'custom',
            customLanguage: languages.includes(saved.language)
              ? ''
              : saved.language,
            bilingual: saved.bilingual,
            classify: saved.classify,
            context: saved.context,
            glossary: saved.glossary,
            prompt: saved.prompt,
          }
        : { ...defaults, baseUrl: data.presets[0]?.baseUrl || '' },
    );
    setToken(data.token);
    setNotice({ message: '', error: false });
  }, [bootstrap]);

  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      const list: Task[] = await (await api('/api/tasks', { signal })).json();
      if (!signal?.aborted) {
        setTasks((previous) =>
          JSON.stringify(previous) === JSON.stringify(list) ? previous : list,
        );
        setOffline(false);
      }
    },
    [api],
  );
  useEffect(() => {
    if (!token || shuttingDown) return;
    const controller = new AbortController();
    let busy = false;
    const poll = async () => {
      if (busy) return;
      busy = true;
      try {
        await refresh(controller.signal);
      } catch {
        if (!controller.signal.aborted) setOffline(true);
      } finally {
        busy = false;
      }
    };
    void poll();
    const interval = setInterval(() => void poll(), 1500);
    return () => {
      clearInterval(interval);
      controller.abort();
    };
  }, [token, shuttingDown, refresh]);

  function changeSource(source: FormState['source']) {
    setForm((old) => ({
      ...old,
      source,
      model: '',
      binary: source === 'api' ? old.binary : source,
    }));
    setConnection({ message: '会发送一条简短请求，消耗少量额度', status: '' });
  }
  function changePreset(id: string) {
    const preset = presets.find((p) => p.id === id);
    if (preset)
      setForm((old) => ({
        ...old,
        preset: id,
        baseUrl: preset.baseUrl,
        protocol: preset.kind,
        model: '',
      }));
  }
  function chooseFile(next?: File) {
    if (!next) return;
    if (!/\.(epub|txt|md|markdown|srt)$/i.test(next.name)) {
      setFile(undefined);
      message('请选择 EPUB、TXT、Markdown 或 SRT 文件。', true);
      return;
    }
    if (next.size > 80 * 1024 * 1024) {
      setFile(undefined);
      message('文件超过 80 MB，请拆分后重试。', true);
      return;
    }
    setFile(next);
    setSubmitError('');
    message('');
  }
  async function testConnection() {
    setChecking(true);
    setConnection({ message: '正在检测程序、账号与模型…', status: '' });
    const snapshot = config();
    try {
      const response = await (
        await api('/api/providers/test', {
          method: 'POST',
          body: JSON.stringify({
            provider: snapshot.provider,
            apiKey: form.apiKey,
          }),
        })
      ).json();
      setConnection({ message: response.message, status: 'success' });
      await api('/api/settings', {
        method: 'POST',
        body: JSON.stringify(snapshot),
      });
    } catch (error) {
      setConnection({ message: errorMessage(error), status: 'error' });
    } finally {
      setChecking(false);
    }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSubmitError('');
    if (!file) {
      reportSubmitError('请先选择要翻译的文件。');
      return;
    }
    if (!config().language) {
      reportSubmitError('请填写目标语言。');
      return;
    }
    const button = (event.nativeEvent as SubmitEvent)
      .submitter as HTMLButtonElement | null;
    setSubmitting(true);
    try {
      const body = new FormData();
      body.append('config', JSON.stringify(config(button?.value === 'trial')));
      body.append('apiKey', form.apiKey);
      body.append('file', file);
      await api('/api/tasks', { method: 'POST', body });
      message('任务已创建。你可以留在这里查看进度，也可以关闭网页。');
      await refresh();
      if (window.innerWidth < 650)
        tasksTitle.current?.scrollIntoView({
          behavior: 'smooth',
          block: 'start',
        });
    } catch (error) {
      reportSubmitError(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }
  function confirmAction(title: string, message: string) {
    return new Promise<boolean>((resolve) =>
      setConfirmation({ title, message, resolve }),
    );
  }
  async function taskAction(command: TaskAction, task: Task) {
    if (command === 'configure') {
      const p = task.config.provider;
      const sameProvider =
        provider().kind === p.kind &&
        form.baseUrl.replace(/\/+$/, '') === p.baseUrl.replace(/\/+$/, '');
      setForm((old) => ({
        ...old,
        source: 'api',
        protocol: p.kind === 'anthropic' ? 'anthropic' : 'openai',
        preset:
          presets.find(
            (preset) => preset.kind === p.kind && preset.baseUrl === p.baseUrl,
          )?.id || 'custom',
        baseUrl: p.baseUrl,
        model: p.model,
        apiKey: sameProvider ? old.apiKey : '',
      }));
      message(
        `已填入任务「${task.name}」的 API 地址和模型。请填写密钥后再继续，免密服务可留空。`,
      );
      requestAnimationFrame(() => document.getElementById('key')?.focus());
      return;
    }
    if (
      command === 'delete' &&
      !(await confirmAction(
        '删除这个任务？',
        '任务、续译记录和本机生成的文件将一起删除。你上传前的原始文件不会受到影响。',
      ))
    )
      return;
    setPending((old) => new Set(old).add(task.id));
    try {
      if (command === 'download') {
        const response = await api(`/api/tasks/${task.id}/download`);
        const url = URL.createObjectURL(await response.blob()),
          anchor = document.createElement('a');
        anchor.href = url;
        anchor.download = `${task.name.replace(/\.[^.]+$/, '')}_${task.config.trial ? '试译' : task.config.bilingual ? '双语' : '译文'}${task.ext}`;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 30000);
      } else {
        if (
          ['resume', 'full'].includes(command) &&
          ['openai', 'anthropic'].includes(task.config.provider.kind)
        ) {
          const current = provider();
          const canonical = (url: string) =>
            url
              .trim()
              .replace(/\/+$/, '')
              .replace(/\/(chat\/completions|messages)$/, '')
              .replace(current.kind === 'anthropic' ? /\/v1$/ : /$^/, '');
          if (
            current.kind !== task.config.provider.kind ||
            canonical(current.baseUrl) !==
              canonical(task.config.provider.baseUrl)
          ) {
            message(
              `此任务使用 ${task.config.provider.baseUrl}。请将左侧翻译来源切换到该提供商，并填写对应密钥后再继续。`,
              true,
            );
            return;
          }
          const needsKey = presets.some(
            (preset) =>
              !['custom', 'ollama'].includes(preset.id) &&
              preset.kind === task.config.provider.kind &&
              canonical(preset.baseUrl) ===
                canonical(task.config.provider.baseUrl),
          );
          if (needsKey && !form.apiKey.trim()) {
            message('此提供商需要 API 密钥。请先填写密钥，再继续翻译。', true);
            document.getElementById('key')?.focus();
            return;
          }
          message(
            `继续使用任务原有模型 ${task.config.provider.model}，已完成的片段会直接复用。`,
          );
        }
        await api(
          `/api/tasks/${task.id}${command === 'delete' ? '' : '/' + command}`,
          {
            method: command === 'delete' ? 'DELETE' : 'POST',
            body:
              command === 'delete'
                ? undefined
                : JSON.stringify({ apiKey: form.apiKey }),
          },
        );
        await refresh();
      }
    } catch (error) {
      message(errorMessage(error), true);
    } finally {
      setPending((old) => {
        const next = new Set(old);
        next.delete(task.id);
        return next;
      });
    }
  }
  async function shutdown() {
    if (
      !(await confirmAction(
        '退出 BBM Studio？',
        '正在运行的翻译会停止并保留进度。下次打开程序后可以继续。',
      ))
    )
      return;
    try {
      await api('/api/shutdown', { method: 'POST', body: '{}' });
      setShuttingDown(true);
      update('apiKey', '');
      message('程序已退出，进度已保留。可以关闭此页面。');
    } catch (error) {
      message(errorMessage(error), true);
    }
  }
  async function logout() {
    try {
      await api('/api/logout', { method: 'POST', body: '{}' });
      onSessionEnd();
    } catch (error) {
      message(errorMessage(error), true);
    }
  }
  const disabled = !ready || shuttingDown;
  const fileSize = file
    ? file.size < 1048576
      ? `${(file.size / 1024).toFixed(1)} KB`
      : `${(file.size / 1048576).toFixed(1)} MB`
    : '';
  return (
    <>
      <a
        className={tw(
          'fixed -top-24 left-5 z-10 bg-green p-3 text-white focus:top-3',
        )}
        href="#main"
      >
        跳到工作台
      </a>
      <aside
        className={tw(
          'flex items-center gap-5 border-b border-[#dfe3d7] bg-[#eef0e7] px-[18px] py-[14px] tablet:fixed tablet:inset-y-0 tablet:left-0 tablet:w-[183px] tablet:flex-col tablet:items-stretch tablet:border-b-0 tablet:border-r tablet:px-[14px] tablet:pt-[30px] tablet:pb-[18px] desktop:w-[220px] desktop:px-[21px] desktop:pt-[34px] desktop:pb-5',
        )}
      >
        <a
          className={tw(
            'flex items-center gap-2 font-serif text-[21px] font-semibold tracking-[1px] no-underline tablet:ml-[5px] tablet:gap-3 tablet:text-[22px] desktop:ml-[9px] desktop:text-[25px]',
          )}
          href="/"
          aria-label="BBM Studio 首页"
        >
          <span
            className={tw(
              'flex h-[34px] w-[33px] items-center rounded-[8px_8px_2px_8px] bg-green px-[5px] pb-[3px] text-[25px] font-normal tracking-[-4px] text-[#f6f5ed] [&_span]:inline-block [&_span]:scale-x-[-1] [&_span]:text-[#cad8ba] tablet:h-10 tablet:w-[38px] tablet:text-[29px] desktop:h-11 desktop:w-[43px] desktop:px-[6px] desktop:text-[32px]',
            )}
            aria-hidden="true"
          >
            b<span>b</span>
          </span>
          <span>
            BBM
            <span
              className={tw(
                'mb-1 ml-[2px] block font-sans text-[7px] font-medium leading-none tracking-[3px] tablet:text-[12px] tablet:tracking-[3.6px] desktop:tracking-[4.3px]',
              )}
            >
              STUDIO
            </span>
          </span>
        </a>
        <div
          className={tw(
            'mx-[13px] mt-[55px] mb-[14px] hidden text-[12px] tracking-[2px] text-muted tablet:block',
          )}
        >
          你的翻译空间
        </div>
        <a
          className={tw(
            'mb-2 hidden items-center gap-[11px] rounded-[7px] px-[13px] py-[11px] text-xs text-muted no-underline hover:bg-[#e5e9df] tablet:flex [&>span:first-child]:text-xl [&>span:first-child]:font-normal [&>span:first-child]:leading-none bg-[#e0e6d8] font-semibold text-[#35523e]',
          )}
          href="#main"
        >
          <span aria-hidden="true">▤</span> 翻译工作台{' '}
          <span
            id="task-count"
            className={tw('ml-auto rounded bg-[#f3f5ec] px-[6px] text-[12px]')}
          >
            {tasks.length}
          </span>
        </a>
        <a
          className={tw(
            'mb-2 hidden items-center gap-[11px] rounded-[7px] px-[13px] py-[11px] text-xs text-muted no-underline hover:bg-[#e5e9df] tablet:flex [&>span:first-child]:text-xl [&>span:first-child]:font-normal [&>span:first-child]:leading-none',
          )}
          href="/sample.md"
          download
        >
          <span aria-hidden="true">↓</span> 下载示例文档
        </a>
        <div
          className={tw(
            'mx-[9px] mt-auto mb-[60px] hidden pt-[45px] tablet:block [&_p]:my-[13px] [&_p]:text-[13px] [&_p]:leading-[1.9] [&_p]:text-muted [&_small]:text-[12px] [&_small]:tracking-[.2px] [&_small]:text-muted',
          )}
        >
          <span
            className={tw(
              'flex h-[46px] w-[61px] -rotate-[8deg] items-center rounded-[2px_5px_5px_2px] border border-[#b9c5ae] pl-[7px] font-serif text-[22px] text-muted shadow-[3px_4px_0_#dfe6d7] [&_span]:ml-2 [&_span]:border-l [&_span]:border-[#b9c5ae] [&_span]:pl-[7px] [&_span]:text-[17px]',
            )}
            aria-hidden="true"
          >
            A<span>译</span>
          </span>
          <p>
            保留原文的细节，
            <br />
            添上熟悉的语言。
          </p>
          <small>EPUB · TXT · Markdown · SRT</small>
        </div>
        <div
          className={tw(
            'ml-auto flex items-center gap-[5px] text-[12px] text-muted tablet:ml-0 tablet:gap-[7px] tablet:border-t tablet:border-[#dce2d3] tablet:px-[3px] tablet:pt-[17px] desktop:text-[12px] [&_button]:ml-3 tablet:[&_button]:ml-auto',
          )}
        >
          <span
            className={tw(
              'inline-block h-[6px] w-[6px] shrink-0 rounded-full bg-[#73916c]',
            )}
          />
          <span>在你的电脑上运行</span>
          <button
            id="shutdown"
            className={tw(
              'border-0 bg-transparent p-[3px] text-[12px] text-muted',
            )}
            type="button"
            disabled={disabled}
            onClick={() => void shutdown()}
          >
            退出
          </button>
        </div>
      </aside>
      <main
        id="main"
        className={tw(
          'max-w-[1560px] px-4 pt-[26px] pb-5 sm:px-[22px] sm:pt-7 tablet:ml-[183px] tablet:px-[26px] tablet:pt-8 desktop:ml-[220px] desktop:px-11 desktop:pt-[43px] wide:ml-[calc(220px+(100vw-1600px)/2)]',
        )}
      >
        <header
          className={tw(
            'mb-6 flex items-center justify-between desktop:mb-[33px] [&_p]:m-0 [&_p]:text-[12px] [&_p]:text-muted sm:[&_p]:text-xs',
          )}
        >
          <div>
            <div
              className={tw(
                'text-[12px] font-medium tracking-[2.4px] text-muted sm:text-[12px]',
              )}
            >
              YOUR LOCAL TRANSLATION DESK
            </div>
            <h1>
              翻译工作台<span className={tw('text-muted')}>.</span>
            </h1>
            <p>从一本书、一篇文章，到一段对白。</p>
          </div>
          <div
            className={tw(
              'hidden items-center gap-[7px] rounded-full border border-[#dfe5d6] bg-[#f1f2e9] px-3 py-[7px] text-[12px] text-muted desktop:flex',
            )}
          >
            <span
              className={tw(
                'inline-block h-[6px] w-[6px] shrink-0 rounded-full bg-[#73916c]',
              )}
            />{' '}
            本地管理 · 自选模型
          </div>
          <button
            className={tw(
              `${buttons.base} ${buttons.secondary} ${buttons.small}`,
            )}
            type="button"
            disabled={disabled}
            onClick={() => void logout()}
          >
            退出登录
          </button>
        </header>
        <div
          id="notice"
          className={tw(
            `mb-5 rounded-[7px] border px-4 py-3 text-xs ${notice.error ? 'bg-[#fbefe7] border-[#ecd6c5] text-[#a35c43]' : 'bg-[#e9eee1] border-[#d5dfc8] text-[#5b754c]'}`,
          )}
          role={notice.error ? 'alert' : 'status'}
          hidden={!notice.message}
        >
          {notice.message}
        </div>
        <div
          className={tw(
            'grid items-start gap-[27px] sm:grid-cols-[minmax(310px,1fr)_minmax(260px,1fr)] sm:gap-[17px] tablet:grid-cols-[minmax(320px,1fr)_minmax(280px,1fr)] tablet:gap-5 desktop:grid-cols-[minmax(360px,440px)_minmax(300px,1fr)] desktop:gap-[30px]',
          )}
        >
          <section
            className={tw(
              'rounded-xl border border-line bg-paper shadow-[0_3px_7px_#283a2001]',
            )}
            aria-labelledby="new-title"
          >
            <div
              className={tw(
                'flex items-center justify-between border-b border-line px-5 py-[18px] desktop:px-[25px] desktop:pt-5 desktop:pb-[17px]',
              )}
            >
              <h2 id="new-title">新建翻译</h2>
              <span className={tw('text-[12px] text-muted')}>从这里开始</span>
            </div>
            <form
              id="translation-form"
              onSubmit={(event) => void submit(event)}
            >
              <fieldset disabled={disabled}>
                <legend>
                  <span
                    className={tw(
                      'inline-flex h-[25px] w-[25px] items-center justify-center rounded-full border border-[#dce4d8] font-serif text-[13px] text-muted',
                    )}
                  >
                    01
                  </span>{' '}
                  选择文件
                </legend>
                <label
                  className={tw(
                    `relative m-0 flex min-h-[155px] cursor-pointer flex-col items-center justify-center rounded-lg border border-dashed p-[18px] text-center sm:min-h-[164px] hover:bg-[#edf3e5] hover:border-[#65855c] focus-within:outline focus-within:outline-[3px] focus-within:outline-[#90b6a2] focus-within:outline-offset-[3px] [&_input]:absolute [&_input]:inset-0 [&_input]:h-full [&_input]:w-full [&_input]:cursor-pointer [&_input]:opacity-0 [&_strong]:max-w-full [&_strong]:break-words [&_strong]:text-xs [&_strong]:font-medium [&>span:not(:first-of-type)]:mt-[2px] [&>span:not(:first-of-type)]:text-[12px] [&>span:not(:first-of-type)]:text-muted [&_small]:mt-3 [&_small]:text-[12px] [&_small]:font-normal [&_small]:text-muted ${dragging ? 'bg-[#edf3e5] border-[#65855c]' : 'bg-[#f7f9f0] border-[#bdcbb5]'}`,
                  )}
                  id="dropzone"
                  onDragOver={(event) => {
                    event.preventDefault();
                    setDragging(true);
                  }}
                  onDragLeave={() => setDragging(false)}
                  onDrop={(event) => {
                    event.preventDefault();
                    setDragging(false);
                    if (!disabled) chooseFile(event.dataTransfer.files[0]);
                  }}
                >
                  <input
                    id="file"
                    ref={fileInput}
                    type="file"
                    accept=".epub,.txt,.md,.markdown,.srt"
                    aria-label="选择要翻译的文件"
                    aria-describedby={
                      submitError && !file ? 'submit-error' : undefined
                    }
                    onChange={(event) => chooseFile(event.target.files?.[0])}
                  />
                  <span
                    className={tw(
                      'mb-[11px] rounded-[7px] border border-[#dce4d0] bg-[#e9eee0] px-3 py-[7px] text-[23px] leading-none text-muted',
                    )}
                    aria-hidden="true"
                  >
                    ↥
                  </span>
                  <strong id="file-title">
                    {file?.name || '把文件拖到这里'}
                  </strong>
                  <span id="file-description">
                    {file ? `${fileSize} · 点击更换文件` : '或点击选择文件'}
                  </span>
                  <small>EPUB、TXT、Markdown、SRT · 最大 80 MB</small>
                </label>
                {file && (
                  <button
                    type="button"
                    className={tw(
                      `${buttons.base} ${buttons.secondary} ${buttons.small} mt-2`,
                    )}
                    onClick={() => {
                      setFile(undefined);
                      if (fileInput.current) fileInput.current.value = '';
                      setSubmitError('');
                      fileInput.current?.focus();
                    }}
                  >
                    清除文件
                  </button>
                )}
              </fieldset>
              <fieldset disabled={disabled}>
                <legend>
                  <span
                    className={tw(
                      'inline-flex h-[25px] w-[25px] items-center justify-center rounded-full border border-[#dce4d8] font-serif text-[13px] text-muted',
                    )}
                  >
                    02
                  </span>{' '}
                  翻译来源
                </legend>
                <label htmlFor="source">使用哪种方式</label>
                <select
                  id="source"
                  value={form.source}
                  onChange={(event) =>
                    changeSource(event.target.value as FormState['source'])
                  }
                >
                  <option value="codex">本地 Codex</option>
                  <option value="agy">本地 agy / Antigravity</option>
                  <option value="api">API 提供商</option>
                </select>
                <div id="local-fields" hidden={!local}>
                  <label htmlFor="binary">程序路径</label>
                  <input
                    id="binary"
                    type="text"
                    value={form.binary}
                    onChange={(event) => update('binary', event.target.value)}
                    placeholder={
                      form.source === 'agy'
                        ? 'agy 或 /home/用户名/.../agy'
                        : 'codex 或 /home/用户名/.../codex'
                    }
                    spellCheck={false}
                  />
                  <p
                    className={tw(
                      'mt-[7px] mb-0 text-[12px] leading-[1.6] text-muted',
                    )}
                  >
                    后端运行在 WSL 时，请填写 WSL 内的 codex / agy 命令或 Linux
                    路径，勿填 Windows 路径。程序需已登录，填写后可检测连接。
                  </p>
                </div>
                <div id="api-fields" hidden={local}>
                  <label htmlFor="preset">提供商</label>
                  <select
                    id="preset"
                    value={form.preset}
                    onChange={(event) => changePreset(event.target.value)}
                  >
                    {presets.map((preset) => (
                      <option key={preset.id} value={preset.id}>
                        {preset.name}
                      </option>
                    ))}
                  </select>
                  <div
                    className={tw(
                      'grid grid-cols-2 gap-[13px] [&>div]:min-w-0',
                    )}
                  >
                    <div>
                      <label htmlFor="protocol">API 协议</label>
                      <select
                        id="protocol"
                        value={form.protocol}
                        onChange={(event) =>
                          update(
                            'protocol',
                            event.target.value as FormState['protocol'],
                          )
                        }
                      >
                        <option value="openai">OpenAI 兼容</option>
                        <option value="anthropic">Anthropic</option>
                      </select>
                    </div>
                    <div>
                      <label htmlFor="key">API 密钥</label>
                      <div
                        className={tw(
                          'relative [&_input]:pr-[45px] [&_button]:absolute [&_button]:right-[7px] [&_button]:top-[10px] [&_button]:border-0 [&_button]:bg-transparent [&_button]:p-[3px] [&_button]:text-[12px] [&_button]:text-muted',
                        )}
                      >
                        <input
                          id="key"
                          type={revealed ? 'text' : 'password'}
                          autoComplete="off"
                          spellCheck={false}
                          placeholder="sk-…"
                          value={form.apiKey}
                          onChange={(event) =>
                            update('apiKey', event.target.value)
                          }
                        />
                        <button
                          id="show-key"
                          type="button"
                          aria-label={`${revealed ? '隐藏' : '显示'} API 密钥`}
                          onClick={() => setRevealed((old) => !old)}
                        >
                          {revealed ? '隐藏' : '显示'}
                        </button>
                      </div>
                    </div>
                  </div>
                  <label htmlFor="base-url">API 地址</label>
                  <input
                    id="base-url"
                    type="url"
                    spellCheck={false}
                    placeholder="https://api.example.com/v1"
                    required={!local}
                    value={form.baseUrl}
                    onChange={(event) => update('baseUrl', event.target.value)}
                  />
                  <p
                    className={tw(
                      'mt-[7px] mb-0 text-[12px] leading-[1.6] text-muted',
                    )}
                  >
                    密钥仅本次使用，退出程序后清除。
                  </p>
                </div>
                <label htmlFor="model">
                  模型{' '}
                  <span
                    id="model-hint"
                    className={tw('ml-1 text-[12px] font-normal text-muted')}
                  >
                    {local
                      ? '可选，留空使用程序默认值'
                      : '填写提供商支持的模型 ID'}
                  </span>
                </label>
                <input
                  id="model"
                  type="text"
                  spellCheck={false}
                  placeholder={
                    local
                      ? '可选，留空使用默认模型'
                      : '从提供商控制台复制模型 ID'
                  }
                  required={!local}
                  aria-describedby={local ? 'model-hint' : 'model-help'}
                  value={form.model}
                  onChange={(event) => update('model', event.target.value)}
                />
                {!local && (
                  <p
                    className={tw('mt-2 text-[12px] text-muted')}
                    id="model-help"
                  >
                    模型 ID
                    可在提供商控制台或模型列表中找到。切换提供商后请重新填写；自定义接口请向服务提供者确认。
                  </p>
                )}
                <div className={tw('mt-[13px] flex items-center gap-[10px]')}>
                  <button
                    id="test-connection"
                    type="button"
                    className={tw(
                      `${buttons.base} ${buttons.secondary} ${buttons.small}`,
                    )}
                    disabled={checking}
                    onClick={() => void testConnection()}
                  >
                    检测连接
                  </button>
                  <span
                    id="connection-status"
                    role="status"
                    className={tw(
                      `text-[12px] leading-[1.5] ${connection.status === 'success' ? 'text-[#3e7b4d]' : connection.status === 'error' ? 'text-[#8b402b]' : 'text-muted'}`,
                    )}
                  >
                    {connection.message}
                  </span>
                </div>
              </fieldset>
              <fieldset disabled={disabled}>
                <legend>
                  <span
                    className={tw(
                      'inline-flex h-[25px] w-[25px] items-center justify-center rounded-full border border-[#dce4d8] font-serif text-[13px] text-muted',
                    )}
                  >
                    03
                  </span>{' '}
                  翻译偏好
                </legend>
                <div
                  className={tw('grid grid-cols-2 gap-[13px] [&>div]:min-w-0')}
                >
                  <div>
                    <label htmlFor="language">目标语言</label>
                    <select
                      id="language"
                      value={form.language}
                      onChange={(event) =>
                        update('language', event.target.value)
                      }
                    >
                      {languages.map((language) => (
                        <option key={language}>{language}</option>
                      ))}
                      <option value="custom">其他语言…</option>
                    </select>
                  </div>
                  <div>
                    <label htmlFor="output-mode">输出方式</label>
                    <select
                      id="output-mode"
                      value={form.bilingual ? 'bilingual' : 'translation'}
                      onChange={(event) =>
                        update('bilingual', event.target.value === 'bilingual')
                      }
                    >
                      <option value="bilingual">原文 + 译文</option>
                      <option value="translation">仅译文</option>
                    </select>
                  </div>
                </div>
                <input
                  id="custom-language"
                  type="text"
                  placeholder="输入目标语言名称或语言代码"
                  aria-label="自定义目标语言"
                  hidden={form.language !== 'custom'}
                  value={form.customLanguage}
                  onChange={(event) =>
                    update('customLanguage', event.target.value)
                  }
                />
                <details
                  data-testid="advanced"
                  className={tw(
                    'mt-[18px] border-t border-[#eceee4] pt-[14px] [&_summary]:flex [&_summary]:cursor-pointer [&_summary]:list-none [&_summary]:items-center [&_summary]:gap-[10px] [&_summary]:text-[12px] [&_summary]:text-muted [&_summary]:before:text-[17px] [&_summary]:before:content-["+"] [&[open]_summary]:before:content-["−"] [&_summary_span]:ml-auto [&_summary_span]:text-[12px] [&_summary_span]:text-muted',
                  )}
                >
                  <summary>
                    高级设置 <span>上下文、术语与风格</span>
                  </summary>
                  <div className={tw('pt-[5px]')}>
                    <label
                      className={tw(
                        'my-4 flex cursor-pointer items-start gap-[9px] text-[12px] font-normal [&_input]:mt-[3px] [&_input]:h-[14px] [&_input]:min-h-0 [&_input]:w-[14px] [&_input]:shrink-0 [&_input]:p-0 [&_input]:accent-green [&_small]:mt-[2px] [&_small]:block [&_small]:text-[12px] [&_small]:text-muted',
                      )}
                    >
                      <input
                        id="classify"
                        type="checkbox"
                        checked={form.classify}
                        onChange={(event) =>
                          update('classify', event.target.checked)
                        }
                      />
                      <span>
                        自动识别 EPUB 正文
                        <small>
                          识别出版信息与机械性内容，分类会使用模型额度。
                        </small>
                      </span>
                    </label>
                    <label
                      className={tw(
                        'my-4 flex cursor-pointer items-start gap-[9px] text-[12px] font-normal [&_input]:mt-[3px] [&_input]:h-[14px] [&_input]:min-h-0 [&_input]:w-[14px] [&_input]:shrink-0 [&_input]:p-0 [&_input]:accent-green [&_small]:mt-[2px] [&_small]:block [&_small]:text-[12px] [&_small]:text-muted',
                      )}
                    >
                      <input
                        id="context"
                        type="checkbox"
                        checked={form.context}
                        onChange={(event) =>
                          update('context', event.target.checked)
                        }
                      />
                      <span>
                        在请求中附带前文
                        <small>帮助统一用词；本地程序也会保留自身会话。</small>
                      </span>
                    </label>
                    <label htmlFor="glossary">
                      术语表{' '}
                      <span
                        className={tw(
                          'ml-1 text-[12px] font-normal text-muted',
                        )}
                      >
                        可选
                      </span>
                    </label>
                    <textarea
                      id="glossary"
                      rows={3}
                      placeholder={
                        '每行一条，例如：\nmachine learning = 机器学习'
                      }
                      value={form.glossary}
                      onChange={(event) =>
                        update('glossary', event.target.value)
                      }
                    />
                    <label htmlFor="prompt">
                      翻译风格{' '}
                      <span
                        className={tw(
                          'ml-1 text-[12px] font-normal text-muted',
                        )}
                      >
                        可选
                      </span>
                    </label>
                    <textarea
                      id="prompt"
                      rows={3}
                      placeholder="例如：语言自然流畅，保留作者的幽默感。"
                      value={form.prompt}
                      onChange={(event) => update('prompt', event.target.value)}
                    />
                  </div>
                </details>
              </fieldset>
              <p
                id="submit-error"
                ref={submitErrorRef}
                role="alert"
                tabIndex={-1}
                hidden={!submitError}
                className={tw(
                  'mx-5 mt-4 mb-0 rounded-lg border border-[#a35c43] bg-[#fbefe7] p-3 text-sm text-[#8b402b] focus:outline focus:outline-2 focus:outline-offset-2 focus:outline-[#517b62]',
                )}
              >
                {submitError}
              </p>
              <div
                className={tw(
                  'grid grid-cols-2 gap-2 px-5 pt-[21px] desktop:gap-3 desktop:px-[25px]',
                )}
              >
                <button
                  className={tw(`${buttons.base} ${buttons.secondary}`)}
                  id="trial"
                  type="submit"
                  value="trial"
                  disabled={disabled || submitting}
                >
                  先试译 5 个片段
                </button>
                <button
                  className={tw(`${buttons.base} ${buttons.primary}`)}
                  id="translate"
                  type="submit"
                  value="full"
                  disabled={disabled || submitting}
                >
                  {submitting ? '正在提交…' : '开始翻译'}{' '}
                  <span aria-hidden="true">↗</span>
                </button>
              </div>
              <p
                className={tw(
                  'mx-[25px] mt-3 mb-[21px] text-center text-[12px] text-muted',
                )}
              >
                书籍由本机处理；待译正文会发送给你选择的模型服务。
              </p>
            </form>
          </section>
          <section className={tw('min-w-0')} aria-labelledby="tasks-title">
            <div
              className={tw(
                'flex min-h-[35px] items-center justify-between px-[2px] pb-[15px] sm:min-h-[61px] [&_h2]:text-sm [&_h2_span]:ml-2 [&_h2_span]:inline-block [&_h2_span]:text-[12px] [&_h2_span]:font-normal [&_h2_span]:text-muted [&>span]:text-[12px] [&>span]:text-muted sm:[&>span]:hidden tablet:[&>span]:inline',
              )}
            >
              <h2 id="tasks-title" ref={tasksTitle}>
                翻译任务 <span id="task-total">{tasks.length}</span>
              </h2>
              <span
                id="queue-note"
                className={tw(offline ? '!text-[#8b402b]' : '')}
              >
                {offline
                  ? '连接已断开，请确认程序正在运行'
                  : tasks.some((t) => t.status === 'running')
                    ? '翻译进行中，进度自动保存'
                    : '一次专注一个任务'}
              </span>
            </div>
            <div id="tasks" aria-live="polite">
              {tasks.map((task) => (
                <TaskCard
                  key={task.id}
                  task={task}
                  disabled={shuttingDown || pending.has(task.id)}
                  onAction={(command, task) => void taskAction(command, task)}
                />
              ))}
            </div>
            <div
              id="empty-state"
              className={tw(
                'min-h-[300px] rounded-xl border border-dashed border-[#dde2d3] px-[18px] pt-[30px] pb-[34px] text-center sm:min-h-[373px] sm:pt-[60px] sm:pb-[63px] [&_h3]:mt-0 [&_h3]:mb-3 [&_h3]:text-sm [&_h3]:font-medium [&_h3]:text-muted [&_p]:m-0 [&_p]:text-[12px] [&_p]:leading-[1.9] [&_p]:text-muted',
              )}
              hidden={tasks.length > 0}
            >
              <div
                className={tw(
                  'relative mx-auto mb-5 h-[130px] w-[130px] sm:mb-[31px]',
                )}
                aria-hidden="true"
              >
                <div
                  className={tw(
                    'absolute top-[9px] left-[17px] h-[103px] w-[77px] -rotate-[13deg] rounded border border-[#d6ddcc] bg-[#eaf0df]',
                  )}
                />
                <div
                  className={tw(
                    'absolute top-[10px] left-[21px] h-[103px] w-[77px] rotate-[7deg] rounded border border-[#d6ddcc] bg-[#fffef8] px-[15px] py-[18px] shadow-[2px_5px_8px_#394a2210] [&_span]:font-serif [&_span]:text-2xl [&_span]:text-muted [&_i]:mt-[9px] [&_i]:block [&_i]:h-[2px] [&_i]:w-10 [&_i]:bg-[#d6deca] [&_i:last-child]:w-[26px]',
                  )}
                >
                  <span>Aa</span>
                  <i />
                  <i />
                  <i />
                </div>
                <span
                  className={tw(
                    'absolute right-1 bottom-1 flex h-11 w-11 -rotate-[8deg] items-center justify-center rounded-[10px] border-4 border-canvas bg-[#dce6cf] font-serif text-[23px] text-muted',
                  )}
                >
                  译
                </span>
              </div>
              <h3>下一本双语读物，从这里开始</h3>
              <p>
                在左侧选择文件和翻译来源。
                <br />
                进度、译文预览与完成的文件会显示在这里。
              </p>
              <span
                className={tw(
                  'mt-[23px] block text-[12px] tracking-[2px] text-muted',
                )}
              >
                留住原文，读得更近。
              </span>
            </div>
            <div
              className={tw(
                'flex items-start gap-[13px] px-2 pt-[14px] pb-5 text-muted sm:pt-5 [&>span]:text-[22px] [&>span]:leading-[1.4] [&_p]:m-0 [&_p]:text-[12px] [&_p]:leading-[1.9] [&_strong]:text-[12px] [&_strong]:font-medium [&_strong]:text-muted',
              )}
            >
              <span aria-hidden="true">↺</span>
              <p>
                <strong>随时停下，接着翻译。</strong>
                <br />
                已完成的片段保存在本机，关闭网页不会中断翻译。
              </p>
            </div>
          </section>
        </div>
        <footer
          className={tw(
            'mt-[33px] flex items-center gap-[17px] border-t border-[#e1e5d7] pt-[18px] text-[12px] tracking-[.4px] text-muted [&>span:last-child]:ml-auto [&>span:first-child]:hidden sm:[&>span:first-child]:inline',
          )}
        >
          BBM Studio <span>让阅读少一道语言的距离</span>
          <span id="version">v{version}</span>
        </footer>
      </main>
      <ConfirmDialog
        value={confirmation}
        onClose={() => setConfirmation(undefined)}
      />
    </>
  );
}
