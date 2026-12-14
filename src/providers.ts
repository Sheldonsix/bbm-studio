import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import spawn from 'cross-spawn';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter, once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type {
  AskMeta,
  AskResult,
  CallFinishEvent,
  CallObserver,
  ProviderConfig,
  Translator,
  UsageSource,
} from './types.js';

export const ESTIMATOR_VERSION = 'char-v1';

export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  const cjk = (
    text.match(
      /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/g,
    ) || []
  ).length;
  const other = text.length - cjk;
  return Math.max(1, Math.ceil(cjk * 1.2 + other / 4));
}

export function parseJson(text: string): unknown {
  const cleaned = text
    .trim()
    .replace(/^```(?:json)?\s*\n?/i, '')
    .replace(/\n?```\s*$/, '');
  try {
    return JSON.parse(cleaned);
  } catch {
    throw new Error('模型没有返回有效 JSON，请重试或更换模型');
  }
}
export function safeError(error: unknown, secrets: string[] = []): string {
  let message = error instanceof Error ? error.message : String(error);
  for (const secret of secrets) {
    if (secret) {
      message = message.split(secret).join('[已隐藏]');
    }
  }
  return message.replace(/(?:sk-|AIza)[\w-]{12,}/g, '[已隐藏]').slice(0, 1200);
}
function environment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !key.startsWith('ANTIGRAVITY_') &&
        !['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT'].includes(key),
    ),
  );
}
function abortError(): Error {
  return new Error('翻译已停止');
}
function start(
  binary: string,
  args: string[],
  cwd: string,
): ChildProcessWithoutNullStreams {
  return spawn(binary, args, {
    cwd,
    env: environment(),
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  }) as ChildProcessWithoutNullStreams;
}
async function stop(child: ChildProcessWithoutNullStreams): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  const closed = once(child, 'close').catch(() => {});
  child.stdin.end();
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 1500);
  timer.unref();
  await closed;
  clearTimeout(timer);
}

class Rpc extends EventEmitter {
  child: ChildProcessWithoutNullStreams;
  stderr = '';
  private buffer = '';
  private sequence = 0;
  private dead?: Error;
  private pending = new Map<
    number,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: NodeJS.Timeout;
    }
  >();
  constructor(
    binary: string,
    args: string[],
    cwd: string,
    private signal: AbortSignal,
  ) {
    super();
    this.child = start(binary, args, cwd);
    this.child.stdin.on('error', (error) =>
      this.fail(new Error(`本地程序输入连接已断开：${error.message}`)),
    );
    this.child.stderr.on('data', (chunk) => {
      this.stderr = (this.stderr + String(chunk)).slice(-12000);
    });
    this.child.on('error', (error) =>
      this.fail(
        new Error(`无法启动 ${path.basename(binary)}：${error.message}`),
      ),
    );
    this.child.on('close', () =>
      this.fail(
        new Error(
          `本地程序已退出：${this.stderr.slice(-1000) || '请检查程序路径和登录状态'}`,
        ),
      ),
    );
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (chunk) => {
      this.buffer += chunk;
      if (this.buffer.length > 8 * 1024 * 1024) {
        this.fail(new Error('本地程序响应过大'));
        void stop(this.child);
        return;
      }
      let end: number;
      while ((end = this.buffer.indexOf('\n')) >= 0) {
        const line = this.buffer.slice(0, end).trim();
        this.buffer = this.buffer.slice(end + 1);
        if (!line) {
          continue;
        }
        let message: any;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (!message || typeof message !== 'object') {
          continue;
        }
        if (
          message.id !== undefined &&
          (message.result !== undefined || message.error)
        ) {
          const pending = this.pending.get(message.id);
          if (!pending) {
            continue;
          }
          clearTimeout(pending.timer);
          this.pending.delete(message.id);
          if (message.error) {
            pending.reject(
              new Error(
                String(message.error.message || JSON.stringify(message.error)),
              ),
            );
          } else {
            pending.resolve(message.result);
          }
        } else if (message.id !== undefined && message.method) {
          if (message.method === 'session/request_permission') {
            this.write({
              jsonrpc: '2.0',
              id: message.id,
              result: { outcome: { outcome: 'cancelled' } },
            });
          } else {
            this.write({
              jsonrpc: '2.0',
              id: message.id,
              error: {
                code: -32601,
                message: 'Translation client never allows tools or permissions',
              },
            });
          }
        } else if (message.method) {
          this.emit('notification', message);
        }
      }
    });
    signal.addEventListener('abort', this.onAbort, { once: true });
    if (signal.aborted) {
      this.onAbort();
    }
  }
  private onAbort = (): void => {
    this.fail(abortError());
    void stop(this.child);
  };
  private fail(error: Error): void {
    if (this.dead) {
      return;
    }
    this.dead = error;
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
    this.emit('failure', error);
  }
  write(message: unknown): void {
    if (!this.dead && this.child.stdin.writable) {
      this.child.stdin.write(JSON.stringify(message) + '\n');
    }
  }
  request(method: string, params: unknown = {}, timeout = 60000): Promise<any> {
    if (this.dead) {
      return Promise.reject(this.dead);
    }
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`本地程序 ${method} 响应超时`));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      this.write({ jsonrpc: '2.0', id, method, params });
    });
  }
  waitFor(
    predicate: (message: any) => boolean,
    timeout = 600000,
  ): { promise: Promise<any>; cancel: () => void } {
    let cleanup = (): void => {};
    const promise = new Promise<any>((resolve, reject) => {
      const finish = (error?: Error, message?: any): void => {
        cleanup();
        if (error) {
          reject(error);
        } else {
          resolve(message);
        }
      };
      const listener = (message: any): void => {
        if (predicate(message)) {
          finish(undefined, message);
        }
      };
      const failure = (error: Error): void => finish(error);
      const timer = setTimeout(
        () => finish(new Error('等待模型回复超时')),
        timeout,
      );
      cleanup = (): void => {
        clearTimeout(timer);
        this.off('notification', listener);
        this.off('failure', failure);
      };
      this.on('notification', listener);
      this.on('failure', failure);
      if (this.dead) {
        finish(this.dead);
      }
    });
    void promise.catch(() => {});
    return { promise, cancel: cleanup };
  }
  async close(): Promise<void> {
    this.signal.removeEventListener('abort', this.onAbort);
    await stop(this.child);
  }
}

const disabledFeatures = [
  'shell_tool',
  'unified_exec',
  'hooks',
  'plugins',
  'apps',
  'remote_plugin',
  'code_mode_host',
  'browser_use',
  'browser_use_external',
  'browser_use_full_cdp_access',
  'computer_use',
  'image_generation',
  'view_image',
  'multi_agent',
  'skill_search',
  'js_repl',
  'remote_control',
  'web_search',
  'web_search_request',
  'web_search_cached',
  'standalone_web_search',
  'in_app_browser',
  'in_app_local_automation',
  'skill_mcp_dependency_install',
];
async function codex(
  config: ProviderConfig,
  dir: string,
  signal: AbortSignal,
  observer?: CallObserver,
): Promise<Translator> {
  async function boot(args: string[]): Promise<Rpc> {
    const rpc = new Rpc(config.binary, ['app-server', ...args], dir, signal);
    try {
      await rpc.request('initialize', {
        clientInfo: {
          name: 'bbm_studio',
          title: 'BBM Studio',
          version: '0.1.0',
        },
      });
      rpc.write({ method: 'initialized' });
      return rpc;
    } catch (error) {
      await rpc.close();
      throw Object.assign(error as Error, { stderr: rpc.stderr });
    }
  }
  const discovery = await boot([]);
  let servers: string[];
  try {
    servers = Object.keys(
      (await discovery.request('config/read')).config?.mcp_servers || {},
    );
  } finally {
    await discovery.close();
  }
  if (servers.some((name) => !/^[\w-]+$/.test(name))) {
    throw new Error(
      'Codex MCP 服务名称无法安全禁用，请使用仅含字母、数字、下划线或短横线的名称',
    );
  }
  const flags = [...disabledFeatures];
  let rpc: Rpc;
  while (true) {
    try {
      rpc = await boot([
        ...flags.flatMap((flag) => ['--disable', flag]),
        ...servers.flatMap((name) => [
          '-c',
          `mcp_servers.${name}.enabled=false`,
        ]),
      ]);
      break;
    } catch (error) {
      const unknown = String((error as { stderr?: string }).stderr || '').match(
        /Unknown feature flag: (\S+)/,
      )?.[1];
      if (!unknown || !flags.includes(unknown)) {
        throw error;
      }
      flags.splice(flags.indexOf(unknown), 1);
    }
  }
  try {
    const actual = (await rpc.request('config/read')).config || {};
    if (
      flags.some((flag) => actual.features?.[flag] !== false) ||
      servers.some((name) => actual.mcp_servers?.[name]?.enabled !== false)
    ) {
      throw new Error('Codex 未确认工具已禁用，已中止连接');
    }
    let cursor: string | undefined;
    do {
      const status = await rpc.request(
        'mcpServerStatus/list',
        cursor ? { cursor } : {},
      );
      if (
        status.data?.some((item: any) => Object.keys(item.tools || {}).length)
      ) {
        throw new Error('Codex 仍暴露 MCP 工具，已中止连接');
      }
      cursor = status.nextCursor;
    } while (cursor);
    const account = await rpc.request('account/read', { refreshToken: false });
    if (!account.account) {
      throw new Error('Codex 尚未登录，请在 Codex 应用中登录后重新检测');
    }
    let threadId: string | undefined;
    const askDetailed = async (
      prompt: string,
      system: string,
      meta?: AskMeta,
    ): Promise<AskResult> => {
      const started = Date.now();
      const estIn = estimateTokens(`${system}\n${prompt}`);
      const callId = observer?.onStart({
        purpose: meta?.purpose ?? 'translate',
        unit: meta?.unit ?? '',
        attempt: 1,
        provider: 'codex',
        model: config.model || 'codex',
        estimatedInputTokens: estIn,
      });
      try {
        if (!threadId) {
          const response = await rpc.request('thread/start', {
            cwd: dir,
            sandbox: 'read-only',
            approvalPolicy: 'never',
            ephemeral: true,
            baseInstructions: system,
            ...(config.model ? { model: config.model } : {}),
          });
          threadId = response.thread?.id;
          if (!threadId) {
            throw new Error('Codex 未返回会话 ID');
          }
        }
        const completion = rpc.waitFor(
          (message) =>
            message.method === 'turn/completed' &&
            message.params?.threadId === threadId,
        );
        try {
          await rpc.request('turn/start', {
            threadId,
            input: [{ type: 'text', text: prompt }],
          });
          const message = await completion.promise;
          const turn = message.params.turn;
          if (turn.status !== 'completed') {
            throw new Error(
              `Codex 翻译失败：${turn.error?.message || turn.status}`,
            );
          }
          const result = turn.items
            ?.filter((item: any) => item.type === 'agentMessage')
            .map((item: any) => item.text || '')
            .join('\n');
          if (!result) {
            throw new Error('Codex 没有返回译文');
          }
          const estOut = estimateTokens(result);
          const latencyMs = Date.now() - started;
          if (callId !== undefined) {
            observer?.onFinish(callId, {
              status: 'ok',
              latencyMs,
              inputTokens: estIn,
              outputTokens: estOut,
              usageSource: 'estimated',
              estimatorVersion: ESTIMATOR_VERSION,
              model: config.model || 'codex',
              finishReason: 'completed',
              errorCode: '',
            });
          }
          return {
            text: result,
            usage: {
              inputTokens: estIn,
              outputTokens: estOut,
              source: 'estimated',
              estimatorVersion: ESTIMATOR_VERSION,
            },
            finishReason: 'completed',
            latencyMs,
            model: config.model || 'codex',
          };
        } finally {
          completion.cancel();
        }
      } catch (error) {
        if (callId !== undefined) {
          observer?.onFinish(callId, {
            status: 'error',
            latencyMs: Date.now() - started,
            inputTokens: null,
            outputTokens: null,
            usageSource: 'unknown',
            finishReason: '',
            errorCode: safeError(error).slice(0, 120),
          });
        }
        throw error;
      }
    };
    return {
      ask: async (prompt, system, meta) =>
        (await askDetailed(prompt, system, meta)).text,
      askDetailed,
      close: () => rpc.close(),
    };
  } catch (error) {
    await rpc.close();
    throw error;
  }
}

async function agy(
  config: ProviderConfig,
  dir: string,
  signal: AbortSignal,
  observer?: CallObserver,
): Promise<Translator> {
  const settings = {
    toolPermission: 'strict',
    agentMode: '',
    allowNonWorkspaceAccess: false,
    permissions: {
      deny: [
        'read_file(*)',
        'write_file(*)',
        'command(*)',
        'read_url(*)',
        'execute_url(*)',
        'mcp(*)',
      ],
    },
  };
  const rpc = new Rpc(
    config.binary,
    [
      '--settings',
      JSON.stringify(settings),
      'acp',
      '--stdio',
      '--sandbox',
      '--include-default-customizations=false',
    ],
    dir,
    signal,
  );
  try {
    const initialized = await rpc.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'bbm-studio', version: '0.1.0' },
      clientCapabilities: {},
    });
    if (initialized.protocolVersion !== 1) {
      throw new Error('agy ACP 协议版本不兼容，请更新 agy');
    }
    const session = await rpc.request('session/new', {
      cwd: dir,
      mcpServers: [],
    });
    const sessionId = session.sessionId;
    if (!sessionId) {
      throw new Error('agy 未返回会话，请在 Antigravity 应用中确认登录');
    }
    if (config.model) {
      let options = session.configOptions || [];
      const values = (option: any): string[] =>
        (option.options || [])
          .flatMap((o: any) => o.options || [o])
          .map((o: any) => o.value);
      const set = async (option: any, value: string): Promise<void> => {
        options =
          (
            await rpc.request('session/set_config_option', {
              sessionId,
              configId: option.id,
              value,
            })
          ).configOptions || [];
        if (
          !options.some(
            (o: any) => o.id === option.id && o.currentValue === value,
          )
        ) {
          throw new Error('agy 未确认所选模型配置');
        }
      };
      const selector = options.find(
        (o: any) => o.category === 'model' || o.id === 'model',
      );
      if (!selector) {
        throw new Error(
          '此 agy 版本无法选择模型，请清空模型栏使用默认值或更新 agy',
        );
      }
      let model = config.model,
        thought = '';
      if (!values(selector).includes(model)) {
        const match = model.match(/^(.*)-(low|medium|high|extra|xhigh|max)$/);
        if (!match || !values(selector).includes(match[1])) {
          throw new Error(`agy 不支持模型 ${model}`);
        }
        [, model, thought] = match;
      }
      if (selector.currentValue !== model) {
        await set(selector, model);
      }
      if (thought) {
        const selector = options.find(
          (o: any) =>
            o.category === 'thought_level' || o.id === 'thought_level',
        );
        const level =
          selector && values(selector).find((v) => v.toLowerCase() === thought);
        if (!level) {
          throw new Error('agy 不支持所选思考级别');
        }
        if (selector.currentValue !== level) {
          await set(selector, level);
        }
      }
    }
    const askDetailed = async (
      prompt: string,
      system: string,
      meta?: AskMeta,
    ): Promise<AskResult> => {
      const started = Date.now();
      const estIn = estimateTokens(`${system}\n${prompt}`);
      const callId = observer?.onStart({
        purpose: meta?.purpose ?? 'translate',
        unit: meta?.unit ?? '',
        attempt: 1,
        provider: 'agy',
        model: config.model || 'agy',
        estimatedInputTokens: estIn,
      });
      let text = '';
      const listener = (message: any): void => {
        const params = message.params;
        if (
          message.method === 'session/update' &&
          params?.sessionId === sessionId &&
          params.update?.sessionUpdate === 'agent_message_chunk' &&
          params.update.content?.type === 'text'
        ) {
          text += params.update.content.text || '';
          if (text.length > 8 * 1024 * 1024) {
            void rpc.close();
          }
        }
      };
      rpc.on('notification', listener);
      try {
        const result = await rpc.request(
          'session/prompt',
          {
            sessionId,
            prompt: [{ type: 'text', text: `${system}\n\n${prompt}` }],
          },
          600000,
        );
        if (result.stopReason !== 'end_turn' || !text.trim()) {
          throw new Error(`agy 没有完成翻译：${result.stopReason || '空响应'}`);
        }
        const estOut = estimateTokens(text);
        const latencyMs = Date.now() - started;
        if (callId !== undefined) {
          observer?.onFinish(callId, {
            status: 'ok',
            latencyMs,
            inputTokens: estIn,
            outputTokens: estOut,
            usageSource: 'estimated',
            estimatorVersion: ESTIMATOR_VERSION,
            model: config.model || 'agy',
            finishReason: String(result.stopReason || 'end_turn'),
            errorCode: '',
          });
        }
        return {
          text,
          usage: {
            inputTokens: estIn,
            outputTokens: estOut,
            source: 'estimated',
            estimatorVersion: ESTIMATOR_VERSION,
          },
          finishReason: String(result.stopReason || 'end_turn'),
          latencyMs,
          model: config.model || 'agy',
        };
      } catch (error) {
        if (callId !== undefined) {
          observer?.onFinish(callId, {
            status: 'error',
            latencyMs: Date.now() - started,
            inputTokens: null,
            outputTokens: null,
            usageSource: 'unknown',
            finishReason: '',
            errorCode: safeError(error).slice(0, 120),
          });
        }
        throw error;
      } finally {
        rpc.off('notification', listener);
      }
    };
    return {
      ask: async (prompt, system, meta) =>
        (await askDetailed(prompt, system, meta)).text,
      askDetailed,
      close: () => rpc.close(),
    };
  } catch (error) {
    await rpc.close();
    throw error;
  }
}

export async function createTranslator(
  config: ProviderConfig,
  key: string,
  signal: AbortSignal,
  notice: (message: string) => void = () => {},
  observer?: CallObserver,
): Promise<Translator> {
  if (signal.aborted) {
    throw abortError();
  }
  if (config.kind === 'openai' || config.kind === 'anthropic') {
    const askDetailed = async (
      prompt: string,
      system: string,
      meta?: AskMeta,
    ): Promise<AskResult> => {
      const anthropic = config.kind === 'anthropic';
      const url =
        config.baseUrl + (anthropic ? '/v1/messages' : '/chat/completions');
      const estIn = estimateTokens(`${system}\n${prompt}`);
      for (let attempt = 0; ; attempt++) {
        const started = Date.now();
        const callId = observer?.onStart({
          purpose: meta?.purpose ?? 'translate',
          unit: meta?.unit ?? '',
          attempt: attempt + 1,
          provider: config.kind,
          model: config.model,
          estimatedInputTokens: estIn,
        });
        let settled = false;
        const finish = (event: CallFinishEvent): void => {
          if (settled || callId === undefined) {
            return;
          }
          settled = true;
          observer?.onFinish(callId, event);
        };
        const timeout = AbortSignal.timeout(600000);
        try {
          let response: Response;
          try {
            response = await fetch(url, {
              method: 'POST',
              signal: AbortSignal.any([signal, timeout]),
              redirect: 'error',
              headers: {
                'Content-Type': 'application/json',
                ...(key
                  ? anthropic
                    ? { 'x-api-key': key, 'anthropic-version': '2023-06-01' }
                    : { Authorization: `Bearer ${key}` }
                  : anthropic
                    ? { 'anthropic-version': '2023-06-01' }
                    : {}),
              },
              body: JSON.stringify(
                anthropic
                  ? {
                      model: config.model,
                      max_tokens: 8192,
                      system,
                      messages: [{ role: 'user', content: prompt }],
                    }
                  : {
                      model: config.model,
                      messages: [
                        { role: 'system', content: system },
                        { role: 'user', content: prompt },
                      ],
                    },
              ),
            });
          } catch (error) {
            finish({
              status: 'error',
              latencyMs: Date.now() - started,
              inputTokens: null,
              outputTokens: null,
              usageSource: 'unknown',
              finishReason: '',
              errorCode: signal.aborted
                ? 'aborted'
                : timeout.aborted
                  ? 'timeout'
                  : 'network_error',
            });
            if (signal.aborted) {
              throw abortError();
            }
            if (attempt >= 2 || timeout.aborted) {
              throw new Error(`API 连接失败：${safeError(error, [key])}`);
            }
            notice('连接中断，正在重试…');
            await delay(1000 * 2 ** attempt, undefined, { signal });
            continue;
          }
          if (
            [408, 429, 500, 502, 503, 504].includes(response.status) &&
            attempt < 2
          ) {
            const retry = Number(response.headers.get('retry-after'));
            await response.body?.cancel();
            finish({
              status: 'error',
              latencyMs: Date.now() - started,
              inputTokens: null,
              outputTokens: null,
              usageSource: 'unknown',
              finishReason: '',
              errorCode: `http_${response.status}`,
            });
            const wait =
              Number.isFinite(retry) && retry > 0
                ? Math.min(retry * 1000, 60000)
                : 1500 * 2 ** attempt;
            notice(`提供商暂时繁忙，${Math.ceil(wait / 1000)} 秒后重试…`);
            await delay(wait, undefined, { signal });
            continue;
          }
          if (!response.ok) {
            await response.body?.cancel();
            finish({
              status: 'error',
              latencyMs: Date.now() - started,
              inputTokens: null,
              outputTokens: null,
              usageSource: 'unknown',
              finishReason: '',
              errorCode: `http_${response.status}`,
            });
            throw new Error(
              `API 返回 HTTP ${response.status}。${response.status === 401 || response.status === 403 ? '请检查密钥、权限和额度。' : response.status === 404 ? '请检查 API 地址和模型 ID。' : '请稍后重试或联系提供商。'}`,
            );
          }
          const reader = response.body?.getReader();
          if (!reader) {
            finish({
              status: 'error',
              latencyMs: Date.now() - started,
              inputTokens: null,
              outputTokens: null,
              usageSource: 'unknown',
              finishReason: '',
              errorCode: 'empty_body',
            });
            throw new Error('API 返回空响应');
          }
          const chunks: Uint8Array[] = [];
          let size = 0;
          while (true) {
            const chunk = await reader.read();
            if (chunk.done) {
              break;
            }
            size += chunk.value.length;
            if (size > 8 * 1024 * 1024) {
              await reader.cancel();
              finish({
                status: 'error',
                latencyMs: Date.now() - started,
                inputTokens: null,
                outputTokens: null,
                usageSource: 'unknown',
                finishReason: '',
                errorCode: 'response_too_large',
              });
              throw new Error('API 响应过大');
            }
            chunks.push(chunk.value);
          }
          let body: any;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            finish({
              status: 'error',
              latencyMs: Date.now() - started,
              inputTokens: null,
              outputTokens: null,
              usageSource: 'unknown',
              finishReason: '',
              errorCode: 'invalid_json_body',
            });
            throw new Error('API 返回了无效的 JSON 响应');
          }
          if (!body || typeof body !== 'object' || Array.isArray(body)) {
            finish({
              status: 'error',
              latencyMs: Date.now() - started,
              inputTokens: null,
              outputTokens: null,
              usageSource: 'unknown',
              finishReason: '',
              errorCode: 'invalid_response_shape',
            });
            throw new Error('API 返回了结构异常的 JSON 响应');
          }
          const actualModel =
            typeof body.model === 'string' && body.model.trim()
              ? body.model.trim()
              : config.model;
          const finishReason = anthropic
            ? String(body.stop_reason || '')
            : String(body.choices?.[0]?.finish_reason || '');
          const rawIn = anthropic
            ? body.usage?.input_tokens
            : body.usage?.prompt_tokens;
          const rawOut = anthropic
            ? body.usage?.output_tokens
            : body.usage?.completion_tokens;
          const validIn =
            typeof rawIn === 'number' && Number.isFinite(rawIn) && rawIn >= 0;
          const validOut =
            typeof rawOut === 'number' &&
            Number.isFinite(rawOut) &&
            rawOut >= 0;
          const text = anthropic
            ? Array.isArray(body.content)
              ? body.content
                  .filter((block: any) => block?.type === 'text')
                  .map((block: any) => block.text)
                  .join('')
              : ''
            : body.choices?.[0]?.message?.content;
          const safeText = typeof text === 'string' ? text : '';
          const usageSource: UsageSource =
            validIn && validOut
              ? 'reported'
              : validIn || validOut
                ? 'partial'
                : 'estimated';
          const estimatorVersion =
            usageSource === 'reported' ? '' : ESTIMATOR_VERSION;
          const inputTokens = validIn ? rawIn : estIn;
          const outputTokens = validOut
            ? rawOut
            : safeText
              ? estimateTokens(safeText)
              : null;
          const latencyMs = Date.now() - started;
          const truncated = anthropic
            ? finishReason === 'max_tokens'
            : finishReason === 'length';
          if (truncated) {
            finish({
              status: 'error',
              latencyMs,
              inputTokens,
              outputTokens,
              usageSource,
              estimatorVersion,
              model: actualModel,
              finishReason,
              errorCode: 'truncated',
            });
            throw new Error('译文超过提供商输出限制，请换用支持更长输出的模型');
          }
          const refused =
            finishReason === 'content_filter' || finishReason === 'refusal';
          if (refused) {
            finish({
              status: 'ok',
              latencyMs,
              inputTokens,
              outputTokens,
              usageSource,
              estimatorVersion,
              model: actualModel,
              finishReason,
              errorCode: 'content_filter',
            });
            return {
              text: safeText,
              usage: {
                inputTokens,
                outputTokens,
                source: usageSource,
                ...(estimatorVersion ? { estimatorVersion } : {}),
              },
              finishReason,
              latencyMs,
              model: actualModel,
              refused: true,
            };
          }
          if (typeof text !== 'string' || !text.trim()) {
            finish({
              status: 'error',
              latencyMs,
              inputTokens,
              outputTokens,
              usageSource,
              estimatorVersion,
              model: actualModel,
              finishReason,
              errorCode: 'empty_response',
            });
            throw new Error('API 没有返回文本译文');
          }
          finish({
            status: 'ok',
            latencyMs,
            inputTokens,
            outputTokens,
            usageSource,
            estimatorVersion,
            model: actualModel,
            finishReason,
            errorCode: '',
          });
          return {
            text,
            usage: {
              inputTokens,
              outputTokens,
              source: usageSource,
              ...(estimatorVersion ? { estimatorVersion } : {}),
            },
            finishReason,
            latencyMs,
            model: actualModel,
          };
        } catch (error) {
          finish({
            status: 'error',
            latencyMs: Date.now() - started,
            inputTokens: null,
            outputTokens: null,
            usageSource: 'unknown',
            finishReason: '',
            errorCode: signal.aborted
              ? 'aborted'
              : timeout.aborted
                ? 'timeout'
                : 'response_error',
          });
          throw error;
        }
      }
    };
    return {
      ask: async (prompt, system, meta) => {
        const res = await askDetailed(prompt, system, meta);
        if (res.refused) {
          throw new Error('模型触发内容安全策略拒绝翻译');
        }
        return res.text;
      },
      askDetailed,
      async close() {},
    };
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'bbm-studio-'));
  try {
    const translator =
      config.kind === 'codex'
        ? await codex(config, dir, signal, observer)
        : await agy(config, dir, signal, observer);
    return {
      ask: translator.ask,
      askDetailed: translator.askDetailed,
      async close() {
        await translator.close();
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
}
