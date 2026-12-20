import Fastify, { type FastifyRequest } from 'fastify';
import multipart from '@fastify/multipart';
import { stripMarkers } from './qa.js';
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
import { EXTENSIONS, parseDocument } from './formats.js';
import { createTranslator, safeError } from './providers.js';
import {
  adjustWorkflowLimitsForResume,
  approveWorkflowPlan,
  computeReuseFingerprint,
} from './workflow.js';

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
  ) {
    throw new Error(
      '请设置 BBM_ADMIN_USERNAME（1–256 字符）和 BBM_ADMIN_PASSWORD（1–1024 字符）环境变量',
    );
  }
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
    for (const check of checks) {
      check.abort();
    }
    await tasks.close();
  });
  app.addHook('onClose', async () => {
    store.close();
  });
  app.addHook('onRequest', async (request, reply) => {
    const host = request.headers.host || '';
    if (!/^(?:localhost|127\.0\.0\.1)(?::\d{1,5})?$/.test(host)) {
      return reply.code(403).send({ error: '只允许从本机访问' });
    }
    const origin = request.headers.origin;
    if (origin && origin !== `http://${host}`) {
      return reply.code(403).send({ error: '请求来源不匹配' });
    }
    if (
      request.headers['sec-fetch-site'] &&
      !['same-origin', 'none'].includes(
        String(request.headers['sec-fetch-site']),
      )
    ) {
      return reply.code(403).send({ error: '不允许跨站请求' });
    }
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
      if (++loginAttempts > 10) {
        return reply
          .header(
            'Retry-After',
            Math.max(1, Math.ceil((loginWindow + 60000 - Date.now()) / 1000)),
          )
          .code(429)
          .send({ error: '登录尝试过多，请稍后重试' });
      }
      return;
    }
    if (
      ['/', '/app.js', '/style.css', '/sample.md'].includes(routePath || '')
    ) {
      return;
    }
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
      ) {
        return reply.code(401).send({ error: '请求令牌无效，请重新登录' });
      }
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
    ) {
      return reply.code(401).send({ error: '管理员账号或密码错误' });
    }
    const validUsername = timingSafeEqual(digest(body.username), usernameHash);
    const validPassword = timingSafeEqual(digest(body.password), passwordHash);
    if (!validUsername || !validPassword) {
      return reply.code(401).send({ error: '管理员账号或密码错误' });
    }
    for (const [id, session] of sessions) {
      if (session.expires <= Date.now()) {
        sessions.delete(id);
      }
    }
    sessions.delete(sessionId(request));
    if (sessions.size >= 100) {
      sessions.delete(sessions.keys().next().value!);
    }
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
    if (checks.size) {
      throw new Error('正在检测连接，请稍候');
    }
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
      if (!result.trim()) {
        throw new Error('连接成功但模型未返回文字');
      }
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
          if (part.file.truncated) {
            throw new Error('文件超过 80 MB 限制');
          }
        } else if (part.fieldname === 'config') {
          if (part.valueTruncated) {
            throw new Error('配置内容过长');
          }
          try {
            configInput = JSON.parse(String(part.value));
          } catch {
            throw new Error('翻译配置不是有效 JSON');
          }
        } else if (part.fieldname === 'apiKey') {
          key = apiKey(part.value);
        } else {
          throw new Error('上传字段不正确');
        }
      }
      if (!name || !(await stat(store.sourcePath(id))).size) {
        throw new Error('请选择非空文件');
      }
      const config = runConfig(configInput);
      store.create(id, name, ext, config);
      created = true;
      store.saveSettings(config);
      tasks.enqueue(id, key);
      return reply.code(202).send(store.get(id));
    } catch (error) {
      if (created) {
        store.remove(id);
      }
      await rm(dir, { recursive: true, force: true });
      throw error;
    }
  });
  app.get<{ Params: { id: string } }>(
    '/api/tasks/:id/download',
    async (request, reply) => {
      const task = store.get(request.params.id);
      if (!task?.hasOutput) {
        return reply.code(404).send({ error: '译本尚未生成' });
      }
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
      if (!task) {
        return reply.code(404).send({ error: '任务不存在' });
      }
      const workflowState = store.getWorkflowState(task.id) ?? null;
      return {
        decisions: Object.fromEntries(store.decisions(task.id)),
        workflowState,
        task: {
          id: task.id,
          name: task.name,
          status: task.status,
          stage: task.stage,
          language: task.config.language,
          provider: task.config.provider,
          workflow: Boolean(task.config.workflow),
          chapterReview: Boolean(task.config.chapterReview),
        },
      };
    },
  );
  app.post<{ Params: { id: string } }>(
    '/api/tasks/:id/approve',
    async (request, reply) => {
      const task = store.get(request.params.id);
      if (!task) {
        return reply.code(404).send({ error: '任务不存在' });
      }
      const body = (request.body ?? {}) as Record<string, unknown>;
      const key = apiKey(body.apiKey);
      if (task.status === 'waiting_for_user') {
        const idle = await tasks.awaitActiveExit(task.id);
        if (!idle) {
          return reply
            .code(503)
            .send({ error: '上一阶段任务正在收尾退出，请稍后再试' });
        }
      }
      const sourceBuf = await readFile(store.sourcePath(task.id));
      const outcome = approveWorkflowPlan(
        store,
        task.id,
        {
          planVersion: body.planVersion,
          styleGuide: body.styleGuide,
          glossary: body.glossary,
          callLimit: body.callLimit,
          softTokenLimit: body.softTokenLimit,
        },
        sourceBuf,
      );
      if (!outcome.alreadyApproved && !tasks.isQueuedOrActive(task.id)) {
        tasks.enqueue(task.id, key);
      }
      return {
        ok: true,
        alreadyApproved: outcome.alreadyApproved,
        planVersion: outcome.planVersion,
        task: store.get(task.id),
      };
    },
  );
  app.get<{ Params: { id: string } }>(
    '/api/tasks/:id/report',
    async (request, reply) => {
      const task = store.get(request.params.id);
      if (!task) {
        return reply.code(404).send({ error: '任务不存在' });
      }
      const callSummary = store.summarizeModelCalls(task.id);
      const modelCalls = store.listModelCalls(task.id);
      const unitStatesMap = store.unitStates(task.id);
      const results = store.results(task.id);
      const wf = store.getWorkflowState(task.id) ?? null;
      const chapterReviews = store.listChapterReviews(task.id);

      let totalChars = 0;
      let translatedChars = 0;
      let excludedChars = 0;
      try {
        const sourceBuf = await readFile(store.sourcePath(task.id));
        const doc = parseDocument(sourceBuf, task.ext);
        const decisions = store.decisions(task.id);
        const activeUnits = doc.units.filter(
          (u) => !u.group || decisions.get(u.group) !== 'skip',
        );
        const skippedUnits = doc.units.filter(
          (u) => u.group && decisions.get(u.group) === 'skip',
        );
        excludedChars = skippedUnits.reduce(
          (n, u) => n + stripMarkers(u.text).length,
          0,
        );
        const scopedUnits = task.config.trial
          ? activeUnits.slice(0, 5)
          : activeUnits;
        totalChars = scopedUnits.reduce(
          (n, u) => n + stripMarkers(u.text).length,
          0,
        );
        for (const u of scopedUnits) {
          const st = unitStatesMap.get(u.id);
          const preserved =
            st?.disposition === 'source_preserved' ||
            st?.disposition === 'skipped_refusal';
          if (results.has(u.id) && !preserved) {
            translatedChars += stripMarkers(u.text).length;
          }
        }
      } catch {
        // Fallback if source file cannot be parsed
      }

      const unitStates = [...unitStatesMap.values()];
      const committedUnitStates = unitStates.filter((u) => results.has(u.unit));
      const preservedUnits = committedUnitStates.filter(
        (u) =>
          u.disposition === 'source_preserved' ||
          u.disposition === 'skipped_refusal',
      );
      const skippedRefusalCount = committedUnitStates.filter(
        (u) => u.disposition === 'skipped_refusal',
      ).length;
      const repairedUnitsCount = unitStates.filter(
        (u) => u.repairUsed > 0,
      ).length;
      const warningUnits = unitStates.filter((u) => u.warnings.length > 0);

      return {
        task: {
          id: task.id,
          name: task.name,
          ext: task.ext,
          status: task.status,
          stage: task.stage,
          total: task.total,
          done: task.done,
          provider: task.config.provider,
          language: task.config.language,
          workflow: Boolean(task.config.workflow),
          chapterReview: Boolean(task.config.chapterReview),
        },
        coverage: {
          translatedChars,
          totalChars,
          excludedChars,
          actualCoverage: totalChars > 0 ? translatedChars / totalChars : 0,
          sourcePreservedCount: preservedUnits.length,
          skippedRefusalCount,
          repairedUnitsCount,
          warningsCount: warningUnits.length,
        },
        preservedUnits: preservedUnits.map((u) => ({
          unit: u.unit,
          disposition: u.disposition,
          repairUsed: u.repairUsed,
          reason: u.reason,
          warnings: u.warnings,
        })),
        warningUnits: warningUnits.map((u) => ({
          unit: u.unit,
          disposition: u.disposition,
          warnings: u.warnings,
        })),
        callSummary,
        modelCalls,
        chapterReviews,
        chapterReviewSummary: {
          reviewedChapters: chapterReviews.filter((c) => c.status === 'ok')
            .length,
          partialChapters: chapterReviews.filter((c) => c.status === 'partial')
            .length,
          skippedChapters: chapterReviews.filter((c) => c.status === 'skipped')
            .length,
          failedChapters: chapterReviews.filter((c) => c.status === 'failed')
            .length,
          fixesApplied: chapterReviews.reduce((n, c) => n + c.fixesApplied, 0),
          fixesRejected: chapterReviews.reduce(
            (n, c) => n + c.fixesRejected,
            0,
          ),
          newTermsCount: chapterReviews.reduce(
            (n, c) => n + c.newTerms.length,
            0,
          ),
        },
        workflowState: wf
          ? {
              phase: wf.phase,
              waitReason: wf.waitReason,
              planVersion: wf.planVersion,
              callLimit: wf.callLimit,
              softTokenLimit: wf.softTokenLimit,
              reuseFingerprint: wf.reuseFingerprint,
              hasApprovedPlan: Boolean(wf.approvedPlan),
            }
          : null,
      };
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
    async (request, reply) => {
      const task = store.get(request.params.id);
      if (!task) {
        throw new Error('任务不存在');
      }
      const body = (request.body ?? {}) as Record<string, unknown>;
      const key = apiKey(body.apiKey);
      if (task.status === 'waiting_for_user') {
        const wf = store.getWorkflowState(task.id);
        if (wf?.waitReason === 'limit_reached') {
          const idle = await tasks.awaitActiveExit(task.id);
          if (!idle) {
            return reply
              .code(503)
              .send({ error: `上一阶段任务正在收尾退出，请稍后再试` });
          }
          adjustWorkflowLimitsForResume(store, task.id, {
            callLimit: body.callLimit,
            softTokenLimit: body.softTokenLimit,
          });
          tasks.enqueue(task.id, key);
          return { ok: true };
        }
        throw new Error('此任务正在等待策略确认，请先审阅并确认策略');
      }
      if (!['failed', 'paused'].includes(task.status)) {
        throw new Error('此任务当前无法继续');
      }
      tasks.enqueue(task.id, key);
      return { ok: true };
    },
  );
  app.post<{ Params: { id: string } }>(
    '/api/tasks/:id/full',
    async (request) => {
      const original = store.get(request.params.id);
      if (!original?.config.trial || original.status !== 'completed') {
        throw new Error('请先完成试译');
      }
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
        const origWf = store.getWorkflowState(original.id);
        let canReuseResults = false;
        const sourceBuf = await readFile(store.sourcePath(id));
        if (origWf) {
          const expectedFp = computeReuseFingerprint(
            sourceBuf,
            config,
            config.workflow ? origWf.approvedPlan : null,
          );
          canReuseResults =
            (config.workflow ? Boolean(origWf.approvedPlan) : true) &&
            Boolean(origWf.reuseFingerprint) &&
            origWf.reuseFingerprint === expectedFp;
          if (config.workflow && canReuseResults) {
            store.saveWorkflowState(id, {
              phase: 'translating',
              waitReason: '',
              resumeStage: 'translating',
              planVersion: origWf.planVersion,
              candidatePlan: origWf.candidatePlan,
              approvedPlan: origWf.approvedPlan,
              reuseFingerprint: expectedFp,
              callLimit: origWf.callLimit,
              softTokenLimit: origWf.softTokenLimit,
            });
          }
        }
        store.db.exec('BEGIN IMMEDIATE');
        try {
          if (canReuseResults) {
            store.db
              .prepare(
                'INSERT INTO results SELECT ?,unit,source,translation FROM results WHERE task=?',
              )
              .run(id, original.id);
            store.db
              .prepare(
                'INSERT INTO unit_states SELECT ?,unit,disposition,repair_used,reason,warnings_json,updated_at FROM unit_states WHERE task=?',
              )
              .run(id, original.id);
          }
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
    if (!task) {
      throw new Error('任务不存在');
    }
    if (['running', 'queued'].includes(task.status)) {
      throw new Error('请先停止任务再删除');
    }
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
