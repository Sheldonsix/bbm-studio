import assert from 'node:assert/strict';
import http from 'node:http';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildServer } from '../src/server.js';
import { Store } from '../src/store.js';
import {
  applyPlanToConfig,
  computeReuseFingerprint,
  adjustWorkflowLimitsForResume,
  assertValidStructure,
  runWorkflowTask,
  sampleUnitsForPreRead,
} from '../src/workflow.js';
import type { RunConfig } from '../src/types.js';

async function startMockProvider(options?: {
  malformedPreRead?: boolean;
  onRequest?: (prompt: string) => void;
}) {
  let requests = 0;
  const server = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(c as Buffer);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const prompt: string =
      body.messages?.find((m: any) => m.role === 'user')?.content || '';
    requests++;
    options?.onRequest?.(prompt);

    let content = '';
    if (prompt.includes('EXCERPTS:')) {
      if (options?.malformedPreRead) {
        content = 'not-valid-json{{{';
      } else {
        content = JSON.stringify({
          styleGuide: {
            genre: 'Sci-Fi Chronicle',
            tone: 'Formal and evocative',
            register: 'Literary Simplified Chinese',
            notes: ['Keep proper nouns consistent'],
          },
          glossary: [
            {
              source: 'Aether Core',
              translations: ['以太核心'],
              strict: true,
              note: 'Power source',
            },
            {
              source: 'Obsidian Tower',
              translations: ['黑曜石塔'],
              strict: true,
            },
          ],
        });
      }
    } else if (prompt.includes('INPUT_SEGMENTS:')) {
      const marker = 'INPUT_SEGMENTS:\n';
      const segs = JSON.parse(
        prompt.slice(prompt.indexOf(marker) + marker.length),
      );
      const hasCustomTerm = prompt.includes('黑曜高塔');
      content = JSON.stringify({
        translations: segs.map((s: any) => {
          let t = s.text.replace(/Aether Core/g, '以太核心');
          t = t.replace(
            /Obsidian Tower/g,
            hasCustomTerm ? '黑曜高塔' : '黑曜石塔',
          );
          return { id: s.id, text: `【译】${t}` };
        }),
      });
    } else {
      content = 'OK';
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        model: 'mock-workflow-v1',
        choices: [{ finish_reason: 'stop', message: { content } }],
        usage: { prompt_tokens: 120, completion_tokens: 80 },
      }),
    );
  });
  await new Promise<void>((resolve) =>
    server.listen(0, '127.0.0.1', () => resolve()),
  );
  const port = (server.address() as any).port;
  return {
    url: `http://127.0.0.1:${port}/v1`,
    getRequests: () => requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

async function loginApp(app: any) {
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    headers: { host: '127.0.0.1:3000' },
    payload: {
      username: process.env.BBM_ADMIN_USERNAME,
      password: process.env.BBM_ADMIN_PASSWORD,
    },
  });
  assert.equal(login.statusCode, 200);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const boot = await app.inject({
    method: 'GET',
    url: '/api/bootstrap',
    headers: { host: '127.0.0.1:3000', cookie },
  });
  assert.equal(boot.statusCode, 200);
  const { token } = boot.json();
  return {
    host: '127.0.0.1:3000',
    cookie,
    'x-bbm-token': token,
  };
}

function buildMultipart(
  filename: string,
  content: string,
  config: Record<string, unknown>,
  apiKey = 'sk-secret-workflow-test',
) {
  const boundary = '----bbm-workflow-boundary';
  const body =
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="config"\r\n\r\n` +
    `${JSON.stringify(config)}\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="apiKey"\r\n\r\n` +
    `${apiKey}\r\n` +
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="file"; filename="${filename}"\r\n` +
    `Content-Type: text/plain\r\n\r\n` +
    `${content}\r\n` +
    `--${boundary}--\r\n`;
  return {
    body,
    contentType: `multipart/form-data; boundary=${boundary}`,
  };
}

async function waitForStatus(
  app: any,
  headers: Record<string, string>,
  id: string,
  targets: string[],
  timeoutMs = 15000,
) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers,
    });
    const task = res.json().find((t: any) => t.id === id);
    if (task && targets.includes(task.status)) {
      return task;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw new Error(`Timed out waiting for status ${targets.join('/')}`);
}

test('sampleUnitsForPreRead preserves source order and enforces char cap', () => {
  const units = Array.from({ length: 10 }, (_, i) => ({
    id: `u${i}`,
    label: `Unit ${i}`,
    text: `Segment ${i}: ` + 'x'.repeat(200),
  }));
  const sample = sampleUnitsForPreRead(units, 500);
  assert(sample.sampledUnitIds.length >= 2);
  const totalChars = sample.excerpts.reduce((n, e) => n + e.text.length, 0);
  assert(totalChars <= 500);
  // Strictly ascending index order
  const indices = sample.sampledUnitIds.map((id) => Number(id.slice(1)));
  assert.deepEqual(
    indices,
    [...indices].sort((a, b) => a - b),
  );
});

test('workflow HITL gate: pre-read -> waiting_for_user -> restart preserves state -> stale 409 -> idempotent approve -> complete & report', async () => {
  process.env.BBM_ADMIN_USERNAME = 'admin';
  process.env.BBM_ADMIN_PASSWORD = 'password12345';
  const dir = await mkdtemp(path.join(tmpdir(), 'bbm-wf-'));
  const provider = await startMockProvider();
  let app = await buildServer({ dataDir: dir });
  try {
    let headers = await loginApp(app);
    const config = {
      provider: {
        kind: 'openai',
        baseUrl: provider.url,
        model: 'mock-workflow-v1',
        binary: '',
      },
      language: 'Simplified Chinese',
      bilingual: true,
      trial: false,
      classify: false,
      context: true,
      prompt: '',
      glossary: '',
      workflow: true,
    };
    const text =
      'The Aether Core hummed inside Obsidian Tower.\n\n' +
      'Engineers inspected the Aether Core every morning.\n\n' +
      'Obsidian Tower guarded the harbor through winter.\n\n' +
      'Final readings confirmed the Aether Core was stable.';
    const mp = buildMultipart('notes.txt', text, config);
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { ...headers, 'content-type': mp.contentType },
      payload: mp.body,
    });
    assert.equal(createRes.statusCode, 202);
    const taskId = createRes.json().id;

    // 1. Reaches waiting_for_user cleanly (worker exits without marking failed/paused)
    const waiting = await waitForStatus(app, headers, taskId, [
      'waiting_for_user',
    ]);
    assert.equal(waiting.waitReason, 'plan_review');
    assert.equal(waiting.planVersion, 1);

    // 2. Unauthorized / cross-site requests to /plan, /approve, /report are rejected
    const unauthPlan = await app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}/plan`,
      headers: { host: '127.0.0.1:3000' },
    });
    assert.equal(unauthPlan.statusCode, 401);
    const crossSiteApprove = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/approve`,
      headers: { ...headers, 'sec-fetch-site': 'cross-site' },
      payload: {},
    });
    assert.equal(crossSiteApprove.statusCode, 403);

    // 3. Plain resume cannot bypass plan_review
    const badResume = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/resume`,
      headers,
      payload: { apiKey: 'sk-secret-workflow-test' },
    });
    assert.equal(badResume.statusCode, 400);

    // 4. Simulate server restart: waiting_for_user and candidatePlan must persist
    await app.close();
    app = await buildServer({ dataDir: dir });
    await app.listen({ host: '127.0.0.1', port: 0 });
    headers = await loginApp(app);

    const planRes = await app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}/plan`,
      headers,
    });
    assert.equal(planRes.statusCode, 200);
    const planData = planRes.json();
    assert.equal(planData.task.status, 'waiting_for_user');
    assert.equal(planData.workflowState.planVersion, 1);
    assert(planData.workflowState.candidatePlan.glossary.length >= 2);
    assert(planData.workflowState.candidatePlan.samplePreview.length >= 1);

    // 5. Stale planVersion returns 409 Conflict
    const staleRes = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/approve`,
      headers,
      payload: {
        planVersion: 99,
        styleGuide: planData.workflowState.candidatePlan.styleGuide,
        glossary: planData.workflowState.candidatePlan.glossary,
        apiKey: 'sk-secret-workflow-test',
      },
    });
    assert.equal(staleRes.statusCode, 409);

    // 6. Approve with edited glossary -> marks sampleStale = true and re-translates using new term
    const editedGlossary = [
      { source: 'Aether Core', translations: ['以太核心'], strict: true },
      { source: 'Obsidian Tower', translations: ['黑曜高塔'], strict: true },
    ];
    const approve1 = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/approve`,
      headers,
      payload: {
        planVersion: 1,
        styleGuide: planData.workflowState.candidatePlan.styleGuide,
        glossary: editedGlossary,
        apiKey: 'sk-secret-workflow-test',
      },
    });
    assert.equal(approve1.statusCode, 200);
    assert.equal(approve1.json().alreadyApproved, false);

    // 7. Duplicate approve with same version is idempotent and does not double-enqueue
    const approve2 = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/approve`,
      headers,
      payload: {
        planVersion: 1,
        styleGuide: planData.workflowState.candidatePlan.styleGuide,
        glossary: editedGlossary,
        apiKey: 'sk-secret-workflow-test',
      },
    });
    assert.equal(approve2.statusCode, 200);
    assert.equal(approve2.json().alreadyApproved, true);

    // 8. Task completes and output uses edited glossary term (黑曜高塔), confirming sampleStale prevented stale reuse
    const completed = await waitForStatus(app, headers, taskId, ['completed']);
    assert.equal(completed.hasOutput, true);

    const download = await app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}/download`,
      headers,
    });
    assert.equal(download.statusCode, 200);
    assert(download.body.includes('黑曜高塔'));
    assert(!download.body.includes('黑曜石塔'));

    // 9. Report endpoint returns coverage and call ledger without leaking API key
    const reportRes = await app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}/report`,
      headers,
    });
    assert.equal(reportRes.statusCode, 200);
    const report = reportRes.json();
    assert.equal(report.coverage.actualCoverage, 1);
    assert.equal(report.coverage.sourcePreservedCount, 0);
    assert(report.callSummary.totalCalls >= 3);
    assert(!JSON.stringify(report).includes('sk-secret-workflow-test'));
  } finally {
    await app.close();
    await provider.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('workflow rejects malformed pre-read JSON cleanly and enforces callLimit gate', async () => {
  process.env.BBM_ADMIN_USERNAME = 'admin';
  process.env.BBM_ADMIN_PASSWORD = 'password12345';
  const dir = await mkdtemp(path.join(tmpdir(), 'bbm-wf-err-'));
  const badProvider = await startMockProvider({ malformedPreRead: true });
  const goodProvider = await startMockProvider();
  const app = await buildServer({ dataDir: dir });
  try {
    const headers = await loginApp(app);

    // A. Malformed pre-read JSON fails cleanly
    const mpBad = buildMultipart('bad.txt', 'Aether Core paragraph one.', {
      provider: {
        kind: 'openai',
        baseUrl: badProvider.url,
        model: 'mock-workflow-v1',
        binary: '',
      },
      language: 'Simplified Chinese',
      bilingual: true,
      trial: false,
      classify: false,
      context: true,
      prompt: '',
      glossary: '',
      workflow: true,
    });
    const resBad = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { ...headers, 'content-type': mpBad.contentType },
      payload: mpBad.body,
    });
    const badId = resBad.json().id;
    const failedTask = await waitForStatus(app, headers, badId, ['failed']);
    assert(failedTask.error.includes('策略 JSON 无效'));

    // B. callLimit pauses task at limit_reached and blocks plain resume until limit is raised
    const mpLim = buildMultipart(
      'limit.txt',
      'Aether Core paragraph one.\n\nObsidian Tower paragraph two.',
      {
        provider: {
          kind: 'openai',
          baseUrl: goodProvider.url,
          model: 'mock-workflow-v1',
          binary: '',
        },
        language: 'Simplified Chinese',
        bilingual: true,
        trial: false,
        classify: false,
        context: true,
        prompt: '',
        glossary: '',
        workflow: true,
        callLimit: 1,
      },
    );
    const resLim = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { ...headers, 'content-type': mpLim.contentType },
      payload: mpLim.body,
    });
    const limId = resLim.json().id;
    const limWait = await waitForStatus(app, headers, limId, [
      'waiting_for_user',
    ]);
    assert.equal(limWait.waitReason, 'limit_reached');

    // Plain resume without raising callLimit must be rejected (409)
    const plainResume = await app.inject({
      method: 'POST',
      url: `/api/tasks/${limId}/resume`,
      headers,
      payload: { apiKey: 'sk-test' },
    });
    assert.equal(plainResume.statusCode, 409);

    // Raising callLimit resumes and reaches plan_review
    const raisedResume = await app.inject({
      method: 'POST',
      url: `/api/tasks/${limId}/resume`,
      headers,
      payload: { apiKey: 'sk-test', callLimit: 10 },
    });
    assert.equal(raisedResume.statusCode, 200);
    const planWait = await waitForStatus(app, headers, limId, [
      'waiting_for_user',
    ]);
    assert.equal(planWait.waitReason, 'plan_review');
  } finally {
    await app.close();
    await badProvider.close();
    await goodProvider.close();
    await rm(dir, { recursive: true, force: true });
  }
});

test('computeReuseFingerprint changes when plan or model changes', () => {
  const buf = Buffer.from('hello world', 'utf8');
  const cfg: RunConfig = {
    provider: {
      kind: 'openai',
      baseUrl: 'http://127.0.0.1/v1',
      model: 'm1',
      binary: '',
    },
    language: 'Simplified Chinese',
    bilingual: true,
    trial: false,
    classify: false,
    context: true,
    prompt: '',
    glossary: '',
    workflow: true,
  };
  const planA = {
    styleGuide: { genre: 'Tech', tone: 'Clear', register: 'Formal', notes: [] },
    glossary: [{ source: 'Core', translations: ['核心'], strict: true }],
  };
  const planB = {
    styleGuide: { genre: 'Tech', tone: 'Clear', register: 'Formal', notes: [] },
    glossary: [{ source: 'Core', translations: ['内核'], strict: true }],
  };
  const fp1 = computeReuseFingerprint(buf, cfg, planA);
  const fp2 = computeReuseFingerprint(buf, cfg, planB);
  const fp3 = computeReuseFingerprint(
    buf,
    { ...cfg, provider: { ...cfg.provider, model: 'm2' } },
    planA,
  );
  assert.notEqual(fp1, fp2);
  assert.notEqual(fp1, fp3);

  // Also verify Store backward compatibility for legacy config without workflow field
  const storeDir = path.join(tmpdir(), `bbm-compat-${Date.now()}`);
  const store = new Store(storeDir);
  try {
    const legacyCfg = { ...cfg };
    delete (legacyCfg as any).workflow;
    const task = store.create('legacy-1', 'a.txt', '.txt', legacyCfg);
    assert.equal(task.config.workflow, undefined);
  } finally {
    store.close();
    rm(storeDir, { recursive: true, force: true }).catch(() => {});
  }
});

test('sampleUnitsForPreRead includes head, middle, and tail even when head is huge', () => {
  const units = Array.from({ length: 10 }, (_, i) => ({
    id: 'u' + i,
    label: 'L' + i,
    text:
      (i === 0 ? 'HEAD ' : i === 5 ? 'MID ' : i === 9 ? 'TAIL ' : 'X ') +
      'a'.repeat(5000),
  }));
  const { sampledUnitIds } = sampleUnitsForPreRead(units, 6000);
  assert.ok(sampledUnitIds.includes('u0'));
  assert.ok(sampledUnitIds.some((id) => id === 'u4' || id === 'u5'));
  assert.ok(sampledUnitIds.some((id) => id === 'u8' || id === 'u9'));
});

test('assertValidStructure rejects newlines in SRT/MD sample translations', () => {
  assert.throws(() => assertValidStructure('.srt', ['line1\n\nline2']), /换行/);
  assert.doesNotThrow(() => assertValidStructure('.txt', ['line1\n\nline2']));
});

test('workflow resume at sample phase does not repeat pre_read and retries respect callLimit', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bbm-wf-codex-'));
  let calls = 0;
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(c);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const prompt = String(body.messages.at(-1).content);
    calls++;
    if (prompt.includes('EXCERPTS:')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  styleGuide: {
                    genre: 'Tech',
                    tone: 'Clear',
                    register: 'Formal',
                    notes: [],
                  },
                  glossary: [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        }),
      );
      return;
    }
    res.writeHead(429, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'rate limit' }));
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as any).port;
  const store = new Store(dir);
  try {
    const id = randomUUID();
    await mkdir(store.taskDir(id), { recursive: true });
    await writeFile(store.sourcePath(id), 'Hello world.\n\nSecond paragraph.');
    store.create(id, 'a.txt', '.txt', {
      provider: {
        kind: 'openai',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: 'm',
        binary: '',
      },
      language: 'Simplified Chinese',
      bilingual: false,
      trial: false,
      classify: false,
      context: false,
      prompt: '',
      glossary: '',
      workflow: true,
      callLimit: 1,
    });
    await runWorkflowTask(store, id, 'sk-test', new AbortController().signal);
    assert.equal(store.get(id)?.status, 'waiting_for_user');
    assert.equal(store.getWorkflowState(id)?.waitReason, 'limit_reached');
    assert.equal(store.getWorkflowState(id)?.resumeStage, 'sample');
    assert.ok(store.getWorkflowState(id)?.candidatePlan);
    assert.equal(calls, 1);

    adjustWorkflowLimitsForResume(store, id, { callLimit: 2 });
    await runWorkflowTask(store, id, 'sk-test', new AbortController().signal);
    assert.equal(calls, 2);
    assert.equal(store.get(id)?.status, 'waiting_for_user');
    assert.equal(store.getWorkflowState(id)?.waitReason, 'limit_reached');
    const summary = store.summarizeModelCalls(id);
    assert.equal(summary.totalCalls, 2);
    assert.equal(summary.byPurpose.pre_read, 1);
  } finally {
    store.close();
    await new Promise<void>((r) => srv.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('applyPlanToConfig clears base glossary when approved glossary is empty', () => {
  const cfg: RunConfig = {
    provider: {
      kind: 'openai',
      baseUrl: 'http://127.0.0.1/v1',
      model: 'm1',
      binary: '',
    },
    language: 'Simplified Chinese',
    bilingual: true,
    trial: false,
    classify: false,
    context: true,
    prompt: 'Keep concise',
    glossary: 'Aether Core = 以太核心',
    workflow: true,
  };
  const updated = applyPlanToConfig(cfg, {
    styleGuide: { genre: 'Tech', tone: 'Clear', register: 'Formal', notes: [] },
    glossary: [],
  });
  assert.equal(updated.glossary, '');
});

test('duplicate approve on manually paused task is idempotent and does not re-enqueue', async () => {
  process.env.BBM_ADMIN_USERNAME = 'admin';
  process.env.BBM_ADMIN_PASSWORD = 'password12345';
  const dir = await mkdtemp(path.join(tmpdir(), 'bbm-wf-dup-paused-'));
  let translateHits = 0;
  let releaseTranslate: (() => void) | undefined;
  let notifyTranslateStarted: (() => void) | undefined;
  const translateStarted = new Promise<void>(
    (r) => (notifyTranslateStarted = r),
  );
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) {
      chunks.push(c as Buffer);
    }
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const prompt: string =
      body.messages?.find((m: any) => m.role === 'user')?.content || '';
    if (prompt.includes('EXCERPTS:')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'mock-workflow-v1',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  styleGuide: {
                    genre: 'Tech',
                    tone: 'Clear',
                    register: 'Formal',
                    notes: [],
                  },
                  glossary: [],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        }),
      );
      return;
    }
    if (prompt.includes('INPUT_SEGMENTS:')) {
      translateHits++;
      if (translateHits === 2) {
        notifyTranslateStarted?.();
        await new Promise<void>((r) => {
          releaseTranslate = r;
        });
        if (res.writableEnded || req.destroyed) {
          return;
        }
      }
      const marker = 'INPUT_SEGMENTS:\n';
      const segs = JSON.parse(
        prompt.slice(prompt.indexOf(marker) + marker.length),
      );
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'mock-workflow-v1',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  translations: segs.map((s: any) => ({
                    id: s.id,
                    text: `【译】${s.text}`,
                  })),
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as any).port;
  const app = await buildServer({ dataDir: dir });
  try {
    const headers = await loginApp(app);
    const mp = buildMultipart(
      'notes.txt',
      'First segment.\n\nSecond segment.\n\nThird segment.',
      {
        provider: {
          kind: 'openai',
          baseUrl: `http://127.0.0.1:${port}/v1`,
          model: 'mock-workflow-v1',
          binary: '',
        },
        language: 'Simplified Chinese',
        bilingual: true,
        trial: false,
        classify: false,
        context: true,
        prompt: '',
        glossary: '',
        workflow: true,
      },
    );
    const createRes = await app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { ...headers, 'content-type': mp.contentType },
      payload: mp.body,
    });
    const taskId = createRes.json().id;
    await waitForStatus(app, headers, taskId, ['waiting_for_user']);

    const planRes = await app.inject({
      method: 'GET',
      url: `/api/tasks/${taskId}/plan`,
      headers,
    });
    const plan = planRes.json().workflowState.candidatePlan;
    const editedGlossary = [
      { source: 'First', translations: ['第一'], strict: true },
    ];
    const approve1 = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/approve`,
      headers,
      payload: {
        planVersion: 1,
        styleGuide: plan.styleGuide,
        glossary: editedGlossary,
        apiKey: 'sk-test',
      },
    });
    assert.equal(approve1.statusCode, 200);
    assert.equal(approve1.json().alreadyApproved, false);

    await translateStarted;
    const stopRes = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/stop`,
      headers,
      payload: {},
    });
    assert.equal(stopRes.statusCode, 200);
    releaseTranslate?.();
    const paused = await waitForStatus(app, headers, taskId, ['paused']);
    assert.equal(paused.status, 'paused');

    const hitsBeforeDuplicate = translateHits;
    const approveDup = await app.inject({
      method: 'POST',
      url: `/api/tasks/${taskId}/approve`,
      headers,
      payload: {
        planVersion: 1,
        styleGuide: plan.styleGuide,
        glossary: editedGlossary,
        apiKey: 'sk-test',
      },
    });
    assert.equal(approveDup.statusCode, 200);
    assert.equal(approveDup.json().alreadyApproved, true);

    await new Promise((r) => setTimeout(r, 150));
    const listRes = await app.inject({
      method: 'GET',
      url: '/api/tasks',
      headers,
    });
    const latest = listRes.json().find((t: any) => t.id === taskId);
    assert.equal(latest.status, 'paused');
    assert.equal(translateHits, hitsBeforeDuplicate);
  } finally {
    releaseTranslate?.();
    await app.close();
    await new Promise<void>((r) => {
      srv.closeAllConnections?.();
      srv.close(() => r());
    });
    await rm(dir, { recursive: true, force: true });
  }
});
