import Fastify, { type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import {
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from 'node:crypto';
import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rename, rm, stat } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { Store } from './store.js';
import { TaskManager } from './tasks.js';
import { PRESETS, apiKey, providerConfig, runConfig } from './config.js';
import { EXTENSIONS } from './formats.js';
import { createTranslator, safeError } from './providers.js';

const publicDir = fileURLToPath(new URL('../web-dist/', import.meta.url));
export async function buildServer(options: {
  dataDir: string;
  onShutdown?: () => void;
}): Promise<ReturnType<typeof Fastify>> {
  const username = process.env.BBM_ADMIN_USERNAME,
    password = process.env.BBM_ADMIN_PASSWORD;
  if (
    !username?.trim() ||
    username.length > 256 ||
    !password ||
    password.length > 1024
  )
    throw new Error(
      '请设置 BBM_ADMIN_USERNAME（1–256 字符）和 BBM_ADMIN_PASSWORD（1–1024 字符）环境变量',
    );
  const digest = (value: string) => createHash('sha256').update(value).digest();
  const usernameHash = digest(username),
    passwordHash = digest(password);
  const app = Fastify({
    logger: false,
    bodyLimit: 100000,
    requestTimeout: 120000,
  });
  const store = new Store(options.dataDir);
  const tasks = new TaskManager(store);
  const sessions = new Map<string, { token: string; expires: number }>();
  const sessionId = (request: FastifyRequest) =>
    request.headers.cookie
      ?.split(';')
      .map((s) => s.trim())
      .find((s) => s.startsWith('bbm_session='))
      ?.slice(12) || '';
  const sessionSeconds = 8 * 60 * 60;
  let loginWindow = 0,
    loginAttempts = 0;
  const checks = new Set<AbortController>();
  app.addHook('onListen', async () => {
    store.recover();
  });
  app.addHook('preClose', async () => {
    for (const check of checks) check.abort();
    await tasks.close();
  });
  app.addHook('onClose', async () => {
    store.close();
  });
  app.addHook('onRequest', async (request, reply) => {
    const host = request.headers.host || '';
    if (!/^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(host))
      return reply.code(403).send({ error: '只允许从本机访问' });
    const origin = request.headers.origin;
    if (origin && origin !== `http://${host}`)
      return reply.code(403).send({ error: '请求来源不匹配' });
    if (
      request.headers['sec-fetch-site'] &&
      !['same-origin', 'none'].includes(
        String(request.headers['sec-fetch-site']),
      )
    )
      return reply.code(403).send({ error: '不允许跨站请求' });
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'",
    );
    reply.header('Cache-Control', 'no-store');
    const routePath = request.routeOptions.url;
    if (routePath === '/api/login') {
      if (Date.now() - loginWindow >= 60000) {
        loginWindow = Date.now();
        loginAttempts = 0;
      }
      if (++loginAttempts > 10)
        return reply
          .header(
            'Retry-After',
            Math.max(1, Math.ceil((loginWindow + 60000 - Date.now()) / 1000)),
          )
          .code(429)
          .send({ error: '登录尝试过多，请稍后重试' });
      return;
    }
    if (['/', '/app.js', '/style.css', '/sample.md'].includes(routePath || ''))
      return;
    const id = sessionId(request),
      session = sessions.get(id);
    if (!session || session.expires <= Date.now()) {
      sessions.delete(id);
      return reply
        .code(401)
        .send({ error: '请先登录管理员账号，或重新登录已过期的会话' });
    }
    if (routePath !== '/api/bootstrap') {
      const header = String(request.headers['x-bbm-token'] || '');
      if (
        !/^[a-f0-9]{64}$/.test(header) ||
        !timingSafeEqual(Buffer.from(header), Buffer.from(session.token))
      )
        return reply.code(401).send({ error: '请求令牌无效，请重新登录' });
    }
  });
  app.setErrorHandler((error, _request, reply) => {
    const problem = error as { statusCode?: number; code?: string };
    const code =
      Number(problem.statusCode) >= 400 && Number(problem.statusCode) < 500
        ? Number(problem.statusCode)
        : 400;
    reply.code(code).send({
      error:
        problem.code === 'FST_REQ_FILE_TOO_LARGE'
          ? '文件超过 80 MB 限制'
          : safeError(error),
    });
  });
  await app.register(multipart, {
    limits: {
      fileSize: 80 * 1024 * 1024,
      files: 1,
      fields: 2,
      fieldSize: 100000,
      parts: 3,
    },
  });
  for (const [url, file, type] of [
    ['/', 'index.html', 'text/html; charset=utf-8'],
    ['/app.js', 'app.js', 'application/javascript; charset=utf-8'],
    ['/style.css', 'style.css', 'text/css; charset=utf-8'],
    ['/sample.md', 'sample.md', 'text/markdown; charset=utf-8'],
  ]) {
    app.get(url, async (_request, reply) =>
      reply.type(type).send(await readFile(path.join(publicDir, file))),
    );
  }
  app.post('/api/login', async (request, reply) => {
    const body = request.body as {
      username?: unknown;
      password?: unknown;
    } | null;
    if (
      typeof body?.username !== 'string' ||
      body.username.length > 256 ||
      typeof body.password !== 'string' ||
      body.password.length > 1024
    )
      return reply.code(401).send({ error: '管理员账号或密码错误' });
    const validUsername = timingSafeEqual(digest(body.username), usernameHash);
    const validPassword = timingSafeEqual(digest(body.password), passwordHash);
    if (!validUsername || !validPassword)
      return reply.code(401).send({ error: '管理员账号或密码错误' });
    for (const [id, session] of sessions)
      if (session.expires <= Date.now()) sessions.delete(id);
    sessions.delete(sessionId(request));
    if (sessions.size >= 100) sessions.delete(sessions.keys().next().value!);
    const id = randomBytes(32).toString('hex'),
      token = randomBytes(32).toString('hex');
    sessions.set(id, { token, expires: Date.now() + sessionSeconds * 1000 });
    reply.header(
      'Set-Cookie',
      `bbm_session=${id}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${sessionSeconds}`,
    );
    return { ok: true };
  });
  app.post('/api/logout', async (request, reply) => {
    sessions.delete(sessionId(request));
    reply.header(
      'Set-Cookie',
      'bbm_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0',
    );
    return { ok: true };
  });
  app.get('/api/bootstrap', async (request) => {
    return {
      token: sessions.get(sessionId(request))!.token,
      presets: PRESETS,
      settings: store.settings(),
      version: '0.1.0',
    };
  });
  app.post('/api/settings', async (request) => {
    const config = runConfig(request.body);
    store.saveSettings(config);
    return { ok: true };
  });
  app.post('/api/providers/test', async (request) => {
    if (checks.size) throw new Error('正在检测连接，请稍候');
    const body = request.body as any;
    const provider = providerConfig(body?.provider);
    const key = apiKey(body?.apiKey);
    const controller = new AbortController();
    checks.add(controller);
    const timer = setTimeout(() => controller.abort(), 90000);
    let translator;
    try {
      translator = await createTranslator(provider, key, controller.signal);
      // An inference verifies model access too; the UI states this may consume a small amount of quota.
      const result = await translator.ask(
        'Reply with the single word OK.',
        'You are checking a translation connection. Do not use tools.',
      );
      if (!result.trim()) throw new Error('连接成功但模型未返回文字');
      return { ok: true, message: '连接成功，模型可用' };
    } catch (error) {
      throw new Error(safeError(error, [key]));
    } finally {
      clearTimeout(timer);
      await translator?.close();
      checks.delete(controller);
    }
  });
  app.get('/api/tasks', async () => store.list());
  app.post('/api/tasks', async (request, reply) => {
    const id = randomUUID();
    const dir = store.taskDir(id);
    await mkdir(dir, { mode: 0o700 });
    let created = false;
    try {
      let configInput: unknown,
        key = '',
        name = '',
        ext = '';
      for await (const part of request.parts()) {
        if (part.type === 'file') {
          name = part.filename
            .replace(/\\/g, '/')
            .split('/')
            .at(-1)!
            .replace(/[\x00-\x1f\x7f]/g, '')
            .slice(0, 200);
          ext = path.extname(name).toLowerCase();
          if (!EXTENSIONS.includes(ext)) {
            part.file.resume();
            throw new Error('仅支持 EPUB、TXT、Markdown 和 SRT 文件');
          }
          await pipeline(
            part.file,
            createWriteStream(store.sourcePath(id), { mode: 0o600 }),
          );
          if (part.file.truncated) throw new Error('文件超过 80 MB 限制');
        } else if (part.fieldname === 'config') {
          if (part.valueTruncated) throw new Error('配置内容过长');
          try {
            configInput = JSON.parse(String(part.value));
          } catch {
            throw new Error('翻译配置不是有效 JSON');
          }
        } else if (part.fieldname === 'apiKey') key = apiKey(part.value);
        else throw new Error('上传字段不正确');
      }
      if (!name || !(await stat(store.sourcePath(id))).size)
        throw new Error('请选择非空文件');
      const config = runConfig(configInput);
      store.create(id, name, ext, config);
      created = true;
      store.saveSettings(config);
      tasks.enqueue(id, key);
      return reply.code(202).send(store.get(id));
    } catch (error) {
      if (created) store.remove(id);
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  });
  app.get<{ Params: { id: string } }>(
    '/api/tasks/:id/download',
    async (request, reply) => {
      const task = store.get(request.params.id);
      if (!task?.hasOutput)
        return reply.code(404).send({ error: '译本尚未生成' });
      const name = `${path.basename(task.name, path.extname(task.name))}_${task.config.trial ? '试译' : task.config.bilingual ? '双语' : '译文'}${task.ext}`;
      reply.header(
        'Content-Disposition',
        `attachment; filename="translation${task.ext}"; filename*=UTF-8''${encodeURIComponent(name)}`,
      );
      return reply
        .type(
          task.ext === '.epub'
            ? 'application/epub+zip'
            : 'text/plain; charset=utf-8',
        )
        .send(createReadStream(store.outputPath(task.id)));
    },
  );
  app.get<{ Params: { id: string } }>(
    '/api/tasks/:id/plan',
    async (request, reply) => {
      const task = store.get(request.params.id);
      if (!task) return reply.code(404).send({ error: '任务不存在' });
      return { decisions: Object.fromEntries(store.decisions(task.id)) };
    },
  );
  app.post<{ Params: { id: string } }>(
    '/api/tasks/:id/stop',
    async (request) => {
      await tasks.stop(request.params.id);
      return { ok: true };
    },
  );
  app.post<{ Params: { id: string } }>(
    '/api/tasks/:id/resume',
    async (request) => {
      const task = store.get(request.params.id);
      if (!task || !['failed', 'paused'].includes(task.status))
        throw new Error('此任务当前无法继续');
      tasks.enqueue(task.id, apiKey((request.body as any)?.apiKey));
      return { ok: true };
    },
  );
  app.post<{ Params: { id: string } }>(
    '/api/tasks/:id/full',
    async (request) => {
      const original = store.get(request.params.id);
      if (!original?.config.trial || original.status !== 'completed')
        throw new Error('请先完成试译');
      const id = randomUUID(),
        config = { ...original.config, trial: false };
      const dir = store.taskDir(id);
      await mkdir(dir, { mode: 0o700 });
      try {
        await writeSourceCopy(
          store.sourcePath(original.id),
          store.sourcePath(id),
        );
        store.create(id, original.name, original.ext, config);
        store.db.exec('BEGIN IMMEDIATE');
        try {
          store.db
            .prepare(
              'INSERT INTO results SELECT ?,unit,source,translation FROM results WHERE task=?',
            )
            .run(id, original.id);
          store.db
            .prepare(
              'INSERT INTO decisions SELECT ?,signature,action FROM decisions WHERE task=?',
            )
            .run(id, original.id);
          store.db.exec('COMMIT');
        } catch (error) {
          store.db.exec('ROLLBACK');
          throw error;
        }
        tasks.enqueue(id, apiKey((request.body as any)?.apiKey));
        return store.get(id);
      } catch (error) {
        store.remove(id);
        await rm(dir, { recursive: true, force: true });
        throw error;
      }
    },
  );
  app.delete<{ Params: { id: string } }>('/api/tasks/:id', async (request) => {
    const task = store.get(request.params.id);
    if (!task) throw new Error('任务不存在');
    if (['running', 'queued'].includes(task.status))
      throw new Error('请先停止任务再删除');
    const dir = store.taskDir(task.id),
      trash = `${dir}.deleted`;
    await rename(dir, trash);
    store.remove(task.id);
    await rm(trash, { recursive: true, force: true });
    return { ok: true };
  });
  app.post('/api/shutdown', async () => {
    await tasks.close();
    setTimeout(() => options.onShutdown?.(), 200).unref();
    return { ok: true };
  });
  return app;
}
async function writeSourceCopy(from: string, to: string): Promise<void> {
  await pipeline(
    createReadStream(from),
    createWriteStream(to, { mode: 0o600 }),
  );
}
