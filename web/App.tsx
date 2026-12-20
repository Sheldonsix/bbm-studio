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
import { PlanReviewModal } from './PlanReviewModal';
import { ReportModal } from './ReportModal';
import { TaskForm } from './TaskForm';
import { TaskList } from './TaskList';
import type { TaskAction } from './TaskCard';
import {
  defaults,
  languages,
  type Bootstrap,
  type FormState,
  type GlossaryRule,
  type PlanResponse,
  type Preset,
  type ReportResponse,
  type StyleGuide,
} from './types';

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
    if (response.status === 401) {
      return;
    }
    if (!response.ok) {
      throw new Error('无法连接本机服务，请确认程序正在运行');
    }
    return response.json();
  }
  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal)
      .then((data) => {
        if (!controller.signal.aborted) {
          setBootstrap(data);
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setError(errorMessage(error));
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) {
          setLoading(false);
        }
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
      if (!response.ok) {
        throw new Error((await response.json()).error || '登录失败，请重试');
      }
      form.reset();
      const bootstrap = await load();
      if (!bootstrap) {
        throw new Error('会话已过期，请重新登录');
      }
      setBootstrap(bootstrap);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }

  if (bootstrap) {
    return <Workspace bootstrap={bootstrap} onSessionEnd={endSession} />;
  }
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
  const [activePlan, setActivePlan] = useState<PlanResponse | null>(null);
  const [activeReport, setActiveReport] = useState<ReportResponse | null>(null);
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
    const parsedCallLimit = form.callLimit.trim()
      ? Number(form.callLimit.trim())
      : undefined;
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
      workflow: form.workflow,
      chapterReview: Boolean(form.workflow && form.chapterReview),
      ...(form.workflow && parsedCallLimit && Number.isInteger(parsedCallLimit)
        ? { callLimit: parsedCallLimit }
        : {}),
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
        if (response.status === 401) {
          onSessionEnd();
        }
        let msg = `请求失败（${response.status}）`;
        try {
          msg = (await response.json()).error || msg;
        } catch {}
        throw new Error(msg);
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
            workflow: Boolean(saved.workflow),
            chapterReview: Boolean(saved.chapterReview),
            callLimit: saved.callLimit ? String(saved.callLimit) : '',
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
    if (!token || shuttingDown) {
      return;
    }
    const controller = new AbortController();
    let busy = false;
    const poll = async () => {
      if (busy) {
        return;
      }
      busy = true;
      try {
        await refresh(controller.signal);
      } catch {
        if (!controller.signal.aborted) {
          setOffline(true);
        }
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
    if (preset) {
      setForm((old) => ({
        ...old,
        preset: id,
        baseUrl: preset.baseUrl,
        protocol: preset.kind,
        model: '',
      }));
    }
  }
  function chooseFile(next?: File) {
    if (!next) {
      return;
    }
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
      if (window.innerWidth < 650) {
        tasksTitle.current?.scrollIntoView({
          behavior: 'smooth',
          block: 'start',
        });
      }
    } catch (error) {
      reportSubmitError(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  }
  function confirmAction(title: string, msg: string) {
    return new Promise<boolean>((resolve) =>
      setConfirmation({ title, message: msg, resolve }),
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
    if (command === 'review') {
      try {
        const data: PlanResponse = await (
          await api(`/api/tasks/${task.id}/plan`)
        ).json();
        setActivePlan(data);
      } catch (error) {
        message(errorMessage(error), true);
      }
      return;
    }
    if (command === 'report') {
      try {
        const data: ReportResponse = await (
          await api(`/api/tasks/${task.id}/report`)
        ).json();
        setActiveReport(data);
      } catch (error) {
        message(errorMessage(error), true);
      }
      return;
    }
    if (
      command === 'delete' &&
      !(await confirmAction(
        '删除这个任务？',
        '任务、续译记录和本机生成的文件将一起删除。你上传前的原始文件不会受到影响。',
      ))
    ) {
      return;
    }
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
  async function handleApprovePlan(payload: {
    taskId: string;
    planVersion: number;
    styleGuide: StyleGuide;
    glossary: GlossaryRule[];
    callLimit: number | null;
    softTokenLimit: number | null;
    apiKey: string;
  }) {
    await api(`/api/tasks/${payload.taskId}/approve`, {
      method: 'POST',
      body: JSON.stringify({
        planVersion: payload.planVersion,
        styleGuide: payload.styleGuide,
        glossary: payload.glossary,
        callLimit: payload.callLimit,
        softTokenLimit: payload.softTokenLimit,
        apiKey: payload.apiKey,
      }),
    });
    message('策略已确认，正在继续全量翻译。');
    await refresh();
  }
  async function handleLimitResume(payload: {
    taskId: string;
    callLimit: number | null;
    softTokenLimit: number | null;
    apiKey: string;
  }) {
    await api(`/api/tasks/${payload.taskId}/resume`, {
      method: 'POST',
      body: JSON.stringify({
        callLimit: payload.callLimit,
        softTokenLimit: payload.softTokenLimit,
        apiKey: payload.apiKey,
      }),
    });
    message('已更新限额，正在继续翻译。');
    await refresh();
  }
  async function shutdown() {
    if (
      !(await confirmAction(
        '退出 BBM Studio？',
        '正在运行的翻译会停止并保留进度。下次打开程序后可以继续。',
      ))
    ) {
      return;
    }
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
          <TaskForm
            form={form}
            presets={presets}
            file={file}
            fileSize={fileSize}
            disabled={disabled}
            submitting={submitting}
            checking={checking}
            revealed={revealed}
            dragging={dragging}
            connection={connection}
            submitError={submitError}
            fileInput={fileInput}
            submitErrorRef={submitErrorRef}
            onUpdate={update}
            onChangeSource={changeSource}
            onChangePreset={changePreset}
            onChooseFile={chooseFile}
            onClearFile={() => {
              setFile(undefined);
              if (fileInput.current) {
                fileInput.current.value = '';
              }
              setSubmitError('');
              fileInput.current?.focus();
            }}
            onToggleReveal={() => setRevealed((old) => !old)}
            onSetDragging={setDragging}
            onTestConnection={() => void testConnection()}
            onSubmit={(event) => void submit(event)}
          />
          <TaskList
            tasks={tasks}
            offline={offline}
            shuttingDown={shuttingDown}
            pending={pending}
            tasksTitleRef={tasksTitle}
            onAction={(command, task) => void taskAction(command, task)}
          />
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
      <PlanReviewModal
        plan={activePlan}
        initialApiKey={(() => {
          if (!activePlan) {
            return '';
          }
          const tp = activePlan.task.provider;
          if (!['openai', 'anthropic'].includes(tp.kind)) {
            return '';
          }
          const cur = provider();
          const norm = (kind: string, u: string) =>
            u
              .trim()
              .replace(/\/+$/, '')
              .replace(/\/(chat\/completions|messages)$/, '')
              .replace(kind === 'anthropic' ? /\/v1$/ : /$^/, '');
          return cur.kind === tp.kind &&
            norm(cur.kind, cur.baseUrl) === norm(tp.kind, tp.baseUrl)
            ? form.apiKey
            : '';
        })()}
        onClose={() => setActivePlan(null)}
        onSubmitApprove={handleApprovePlan}
        onSubmitLimitResume={handleLimitResume}
      />
      <ReportModal
        report={activeReport}
        onClose={() => setActiveReport(null)}
      />
    </>
  );
}
