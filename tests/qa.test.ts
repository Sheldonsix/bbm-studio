import assert from 'node:assert/strict';
import http from 'node:http';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { buildServer } from '../src/server.js';
import { Store } from '../src/store.js';
import { detectRefusal, validateUnitTranslation } from '../src/qa.js';
import {
  adjustWorkflowLimitsForResume,
  approveWorkflowPlan,
  runWorkflowTask,
} from '../src/workflow.js';

test('validateUnitTranslation enforces strict glossary as hard error for CJK and warning for inflected languages', () => {
  const glossary = [
    {
      source: 'Aether Core',
      translations: ['以太核心', 'Aether Core'],
      strict: true,
    },
  ];
  const zh = validateUnitTranslation({
    source: 'Check the Aether Core now.',
    translation: '现在检查乙太内核。',
    targetLanguage: 'Simplified Chinese',
    ext: '.txt',
    glossary,
  });
  assert.equal(zh.hardErrors.length, 1);
  assert.match(zh.hardErrors[0], /锁定术语/);

  const fr = validateUnitTranslation({
    source: 'Check the Aether Core now.',
    translation: 'Vérifiez le noyau maintenant.',
    targetLanguage: 'French',
    ext: '.txt',
    glossary: [
      { source: 'Aether Core', translations: ['Cœur Éthéré'], strict: true },
    ],
  });
  assert.equal(fr.hardErrors.length, 0);
  assert.equal(fr.warnings.length, 1);
  assert.match(fr.warnings[0], /仅告警/);
});

test('detectRefusal identifies content_filter finishReason and refusal templates', () => {
  assert.match(detectRefusal('content_filter', '') || '', /SKIPPED_REFUSAL/);
  assert.match(
    detectRefusal('stop', 'I cannot assist with translating that content.') ||
      '',
    /SKIPPED_REFUSAL/,
  );
  assert.equal(detectRefusal('stop', '这是一段正常译文。'), null);
});

test('workflow QA triggers 1-shot repair, preserves original markers on failure, handles SKIPPED_REFUSAL, and reports coverage', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bbm-qa-'));
  const calls: { purpose: string; prompt: string }[] = [];
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const prompt = String(body.messages.at(-1).content);
    if (prompt.includes('EXCERPTS:')) {
      calls.push({ purpose: 'pre_read', prompt });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'qa-mock',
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
                  glossary: [
                    {
                      source: 'Aether Core',
                      translations: ['以太核心'],
                      strict: true,
                    },
                  ],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: 20 },
        }),
      );
      return;
    }
    if (prompt.includes('Detected issues to fix:')) {
      calls.push({ purpose: 'repair', prompt });
      const seg = JSON.parse(prompt.split('INPUT_SEGMENT:\n').at(-1)!);
      const repairedText = seg.text.includes('Aether Core')
        ? '检查以太核心。'
        : '坏掉的译文没有标记';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'qa-mock',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  translations: [{ id: seg.id, text: repairedText }],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 15, completion_tokens: 15 },
        }),
      );
      return;
    }
    if (prompt.includes('INPUT_SEGMENTS:')) {
      calls.push({ purpose: 'translate', prompt });
      const segments = JSON.parse(prompt.split('INPUT_SEGMENTS:\n').at(-1)!);
      const isTranslating = prompt.includes('Strict Technical');
      const translations = segments.map((s: any) => {
        if (!isTranslating) return { id: s.id, text: '【样】' + s.text };
        if (s.text.includes('Aether Core'))
          return { id: s.id, text: '检查乙太内核。' };
        if (s.text.includes('italic'))
          return { id: s.id, text: '丢失了行内标记' };
        if (s.text.includes('Sensitive'))
          return {
            id: s.id,
            text: "I'm sorry, but I cannot assist with that request.",
          };
        return { id: s.id, text: '最后一段正常译文。' };
      });
      const isB2 =
        isTranslating &&
        segments.length === 1 &&
        segments[0].text.includes('Sensitive');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'qa-mock',
          choices: [
            {
              finish_reason: isB2 ? 'content_filter' : 'stop',
              message: {
                content: isB2 ? '' : JSON.stringify({ translations }),
              },
            },
          ],
          usage: { prompt_tokens: 20, completion_tokens: isB2 ? 0 : 20 },
        }),
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as any).port;
  const prevDir = process.env.BBM_DATA_DIR,
    prevUser = process.env.BBM_ADMIN_USERNAME,
    prevPass = process.env.BBM_ADMIN_PASSWORD;
  process.env.BBM_DATA_DIR = dir;
  process.env.BBM_ADMIN_USERNAME = 'admin';
  process.env.BBM_ADMIN_PASSWORD = 'password123456';
  let server: Awaited<ReturnType<typeof buildServer>> | undefined;
  let store: Store | undefined;
  try {
    server = await buildServer({ dataDir: dir });
    store = new Store(dir);
    const login = await server.inject({
      method: 'POST',
      url: '/api/login',
      headers: { host: '127.0.0.1', origin: 'http://127.0.0.1' },
      payload: { username: 'admin', password: 'password123456' },
    });
    assert.equal(login.statusCode, 200, login.body);
    const cookie = (login.headers['set-cookie'] as string).split(';')[0];
    const boot = await server.inject({
      method: 'GET',
      url: '/api/bootstrap',
      headers: { host: '127.0.0.1', cookie },
    });
    const headers = {
      host: '127.0.0.1',
      origin: 'http://127.0.0.1',
      cookie,
      'x-bbm-token': boot.json().token,
    };
    const id = randomUUID();
    await mkdir(store.taskDir(id), { recursive: true });
    const mdSource = [
      'Check the Aether Core.',
      '',
      'Keep *italic* intact.',
      '',
      'First normal paragraph.',
      '',
      'Sensitive *content* refused.',
      '',
      'Final normal paragraph.',
    ].join('\n');
    await writeFile(store.sourcePath(id), mdSource);
    store.create(id, 'doc.md', '.md', {
      provider: {
        kind: 'openai',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: 'qa-mock',
        binary: '',
      },
      language: 'Simplified Chinese',
      bilingual: false,
      trial: false,
      classify: false,
      context: true,
      prompt: '',
      glossary: '',
      workflow: true,
    });
    await runWorkflowTask(store, id, 'sk-test', new AbortController().signal);
    const wf = store.getWorkflowState(id)!;
    approveWorkflowPlan(
      store,
      id,
      {
        planVersion: wf.planVersion,
        styleGuide: {
          ...wf.candidatePlan!.styleGuide,
          tone: 'Strict Technical',
        },
        glossary: wf.candidatePlan!.glossary,
      },
      Buffer.from(mdSource, 'utf8'),
    );
    await runWorkflowTask(store, id, 'sk-test', new AbortController().signal);
    assert.equal(store.get(id)?.status, 'completed');
    const download = await server.inject({
      method: 'GET',
      url: `/api/tasks/${id}/download`,
      headers,
    });
    assert(download.body.includes('检查以太核心。'), 'BODY: ' + download.body);
    assert(download.body.includes('Keep *italic* intact.'));
    assert(download.body.includes('Sensitive *content* refused.'));
    assert(download.body.includes('最后一段正常译文。'));
    const report = await server.inject({
      method: 'GET',
      url: `/api/tasks/${id}/report`,
      headers,
    });
    const rep = report.json();
    assert.equal(rep.coverage.repairedUnitsCount, 2);
    assert.equal(rep.coverage.sourcePreservedCount, 2);
    assert.equal(rep.coverage.skippedRefusalCount, 1);
    assert(rep.coverage.actualCoverage > 0 && rep.coverage.actualCoverage < 1);
    assert.equal(
      rep.preservedUnits.some((u: any) => u.disposition === 'skipped_refusal'),
      true,
    );
    assert.equal(calls.filter((c) => c.purpose === 'repair').length, 2);
  } finally {
    store?.close();
    await server?.close();
    await new Promise<void>((r) => {
      srv.closeAllConnections?.();
      srv.close(() => r());
    });
    await rm(dir, { recursive: true, force: true });
    if (prevDir === undefined) delete process.env.BBM_DATA_DIR;
    else process.env.BBM_DATA_DIR = prevDir;
    if (prevUser === undefined) delete process.env.BBM_ADMIN_USERNAME;
    else process.env.BBM_ADMIN_USERNAME = prevUser;
    if (prevPass === undefined) delete process.env.BBM_ADMIN_PASSWORD;
    else process.env.BBM_ADMIN_PASSWORD = prevPass;
  }
});

test('persisted repairUsed=1 prevents a second repair call after limit_reached resume', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bbm-qa-limit-'));
  let repairCalls = 0;
  const srv = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c);
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    const prompt = String(body.messages.at(-1).content);
    if (prompt.includes('EXCERPTS:')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'qa-mock',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  styleGuide: {
                    genre: 'T',
                    tone: 'C',
                    register: 'F',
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
    if (prompt.includes('Detected issues to fix:')) {
      repairCalls++;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'qa-mock',
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  translations: [{ id: 'p0', text: '还是乙太内核' }],
                }),
              },
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 10 },
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        model: 'qa-mock',
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                translations: JSON.parse(
                  prompt.split('INPUT_SEGMENTS:\n').at(-1)!,
                ).map((s: any) => ({ id: s.id, text: '乙太内核' })),
              }),
            },
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 10 },
      }),
    );
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', () => r()));
  const port = (srv.address() as any).port;
  const store = new Store(dir);
  try {
    const id = randomUUID();
    await mkdir(store.taskDir(id), { recursive: true });
    const txt = 'Check Aether Core.';
    await writeFile(store.sourcePath(id), txt);
    store.create(id, 'a.txt', '.txt', {
      provider: {
        kind: 'openai',
        baseUrl: `http://127.0.0.1:${port}/v1`,
        model: 'qa-mock',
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
      callLimit: 3,
    });
    await runWorkflowTask(store, id, 'sk-test', new AbortController().signal);
    const wf = store.getWorkflowState(id)!;
    approveWorkflowPlan(
      store,
      id,
      {
        planVersion: wf.planVersion,
        styleGuide: wf.candidatePlan!.styleGuide,
        glossary: [
          { source: 'Aether Core', translations: ['以太核心'], strict: true },
        ],
      },
      Buffer.from(txt, 'utf8'),
    );

    await runWorkflowTask(store, id, 'sk-test', new AbortController().signal);
    assert.equal(store.get(id)?.status, 'waiting_for_user');
    assert.equal(store.getWorkflowState(id)?.waitReason, 'limit_reached');
    assert.equal([...store.unitStates(id).values()][0]?.repairUsed, 1);
    assert.equal(repairCalls, 0);

    store.close();
    const store2 = new Store(dir);
    try {
      adjustWorkflowLimitsForResume(store2, id, { callLimit: 5 });
      await runWorkflowTask(
        store2,
        id,
        'sk-test',
        new AbortController().signal,
      );
      assert.equal(store2.get(id)?.status, 'completed');
      assert.equal(repairCalls, 0);
      assert.equal(
        [...store2.unitStates(id).values()][0]?.disposition,
        'source_preserved',
      );
      assert.equal([...store2.results(id).values()][0], 'Check Aether Core.');
    } finally {
      store2.close();
    }
  } finally {
    await new Promise<void>((r) => {
      srv.closeAllConnections?.();
      srv.close(() => r());
    });
    await rm(dir, { recursive: true, force: true });
  }
});
