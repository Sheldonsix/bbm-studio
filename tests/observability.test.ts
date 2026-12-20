import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/store.js';
import { createTranslator, ESTIMATOR_VERSION } from '../src/providers.js';
import { createCallObserver } from '../src/engine.js';
import type { RunConfig } from '../src/types.js';

function baseConfig(baseUrl: string, model = 'mock-model'): RunConfig {
  return {
    provider: { kind: 'openai', baseUrl, model, binary: '' },
    language: 'Simplified Chinese',
    bilingual: true,
    trial: false,
    classify: false,
    context: false,
    prompt: '',
    glossary: '',
  };
}

test('SQLite v1 migrates transactionally to v2 while preserving legacy data and cascading deletes', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bbm-v1-'));
  try {
    const db = new DatabaseSync(path.join(dir, 'studio.sqlite'));
    db.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, ext TEXT NOT NULL, config TEXT NOT NULL,
        status TEXT NOT NULL, stage TEXT NOT NULL, message TEXT NOT NULL DEFAULT '',
        done INTEGER NOT NULL DEFAULT 0, total INTEGER NOT NULL DEFAULT 0,
        warnings TEXT NOT NULL DEFAULT '[]', hasOutput INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      CREATE TABLE results (task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, unit TEXT NOT NULL, source TEXT NOT NULL, translation TEXT NOT NULL, PRIMARY KEY(task, unit));
      CREATE TABLE decisions (task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, grp TEXT NOT NULL, action TEXT NOT NULL, PRIMARY KEY(task, grp));
      CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      PRAGMA user_version = 1;
    `);
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO tasks(id,name,ext,config,status,stage,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?)',
    ).run(
      'legacy-1',
      'book.txt',
      '.txt',
      JSON.stringify(baseConfig('http://127.0.0.1:1/v1')),
      'running',
      '正在翻译',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO results(task,unit,source,translation) VALUES(?,?,?,?)',
    ).run('legacy-1', 'u1', 'Hello', '你好');
    db.close();

    const store = new Store(dir);
    try {
      const task = store.get('legacy-1');
      assert.equal(task?.name, 'book.txt');
      assert.equal(store.results('legacy-1').get('u1'), '你好');

      const pendingId = store.startModelCall('legacy-1', {
        purpose: 'translate',
        unit: 'u2',
        attempt: 1,
        provider: 'openai',
        model: 'mock-model',
        estimatedInputTokens: 12,
      });
      assert(pendingId > 0);
      store.recover();
      const calls = store.listModelCalls('legacy-1');
      assert.equal(calls.length, 1);
      assert.equal(calls[0].status, 'unknown');
      assert.equal(calls[0].usageSource, 'unknown');
      assert.equal(calls[0].errorCode, 'interrupted');

      store.saveChapterReview('legacy-1', {
        chapterKey: 'ch-1',
        chapterLabel: 'Chapter 1',
        status: 'ok',
        summary: '第一章摘要',
        newTerms: [
          { source: 'Windmill', translations: ['风车'], strict: false },
        ],
        issues: [{ unitId: 'u1', reason: '修正用词', applied: true }],
        fixesApplied: 1,
        fixesRejected: 0,
      });
      assert.equal(store.listChapterReviews('legacy-1').length, 1);
      store.remove('legacy-1');
      assert.equal(store.listModelCalls('legacy-1').length, 0);
      assert.equal(store.listChapterReviews('legacy-1').length, 0);
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('model_calls records reported, partial, estimated usage, actual model, and 429 retry attempts', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bbm-obs-'));
  let hit = 0;
  const server = createServer((_req, res) => {
    hit++;
    if (hit === 1) {
      res.writeHead(429, { 'Retry-After': '0' });
      res.end();
      return;
    }
    if (hit === 2) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'mock-model-2026-01',
          choices: [
            { finish_reason: 'stop', message: { content: '你好世界' } },
          ],
          usage: { prompt_tokens: 15, completion_tokens: 8 },
        }),
      );
      return;
    }
    if (hit === 3) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          model: 'mock-partial-v1',
          choices: [
            { finish_reason: 'stop', message: { content: '部分计数' } },
          ],
          usage: { prompt_tokens: 123 },
        }),
      );
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: '无usage' } }],
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  const store = new Store(dir);
  try {
    store.create('t1', 'a.txt', '.txt', baseConfig(url));
    const translator = await createTranslator(
      baseConfig(url).provider,
      '',
      new AbortController().signal,
      () => {},
      createCallObserver(store, 't1'),
    );
    const r1 = await translator.askDetailed!('Hello', 'System', {
      purpose: 'translate',
      unit: 'u1',
    });
    assert.equal(r1.text, '你好世界');
    assert.equal(r1.usage.source, 'reported');
    assert.equal(r1.model, 'mock-model-2026-01');

    const r2 = await translator.askDetailed!('Partial', 'System', {
      purpose: 'translate',
      unit: 'u2',
    });
    assert.equal(r2.usage.source, 'partial');
    assert.equal(r2.usage.inputTokens, 123);
    assert.equal(r2.usage.estimatorVersion, ESTIMATOR_VERSION);

    const r3 = await translator.askDetailed!('World', 'System', {
      purpose: 'translate',
      unit: 'u3',
    });
    assert.equal(r3.usage.source, 'estimated');
    assert.equal(r3.usage.estimatorVersion, ESTIMATOR_VERSION);

    const calls = store.listModelCalls('t1');
    assert.equal(calls.length, 4);
    assert.equal(calls[0].status, 'error');
    assert.equal(calls[0].errorCode, 'http_429');
    assert.equal(calls[1].status, 'ok');
    assert.equal(calls[1].usageSource, 'reported');
    assert.equal(calls[1].model, 'mock-model-2026-01');
    assert.equal(calls[2].usageSource, 'partial');
    assert.equal(calls[2].inputTokens, 123);
    assert.equal(calls[2].estimatorVersion, ESTIMATOR_VERSION);
    assert.equal(calls[2].model, 'mock-partial-v1');
    assert.equal(calls[3].usageSource, 'estimated');
    assert.equal(calls[3].estimatorVersion, ESTIMATOR_VERSION);

    const summary = store.summarizeModelCalls('t1');
    assert.equal(summary.totalCalls, 4);
    assert.equal(summary.errorCalls, 1);
    assert.equal(summary.okCalls, 3);
    assert.equal(summary.pendingCalls, 0);
    assert.equal(summary.partialUsageCalls, 1);
    assert.equal(summary.reportedInputTokens, 15);
    assert.equal(summary.reportedOutputTokens, 8);
  } finally {
    store.close();
    await new Promise<void>((r) => server.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('askDetailed settles calls on malformed JSON shape and stream errors without leaving pending rows', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bbm-err-'));
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end('null');
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  const store = new Store(dir);
  try {
    store.create('t-null', 'a.txt', '.txt', baseConfig(url));
    const translator = await createTranslator(
      baseConfig(url).provider,
      '',
      new AbortController().signal,
      () => {},
      createCallObserver(store, 't-null'),
    );
    await assert.rejects(
      translator.askDetailed!('Hello', 'System', {
        purpose: 'translate',
        unit: 'u1',
      }),
      /结构异常/,
    );
    const calls = store.listModelCalls('t-null');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].status, 'error');
    assert.equal(calls[0].errorCode, 'invalid_response_shape');
    assert.equal(store.summarizeModelCalls('t-null').pendingCalls, 0);
  } finally {
    store.close();
    await new Promise<void>((r) => server.close(() => r()));
    await rm(dir, { recursive: true, force: true });
  }
});

test('askDetailed exposes refusal finishReason without losing usage accounting', async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        choices: [
          { finish_reason: 'content_filter', message: { content: '' } },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 0 },
      }),
    );
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
  const url = `http://127.0.0.1:${(server.address() as any).port}/v1`;
  try {
    const translator = await createTranslator(
      baseConfig(url).provider,
      '',
      new AbortController().signal,
    );
    const result = await translator.askDetailed!('Sensitive', 'System');
    assert.equal(result.refused, true);
    assert.equal(result.finishReason, 'content_filter');
    assert.equal(result.usage.source, 'reported');
    assert.equal(result.usage.inputTokens, 20);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test('SQLite v2 migrates transactionally to v3 while preserving workflow state and supporting chapter_reviews', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'bbm-v2-'));
  try {
    const db = new DatabaseSync(path.join(dir, 'studio.sqlite'));
    db.exec(`
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, ext TEXT NOT NULL, config TEXT NOT NULL,
        status TEXT NOT NULL, stage TEXT NOT NULL, total INTEGER NOT NULL DEFAULT 0,
        done INTEGER NOT NULL DEFAULT 0, error TEXT NOT NULL DEFAULT '',
        warnings TEXT NOT NULL DEFAULT '[]', hasOutput INTEGER NOT NULL DEFAULT 0,
        createdAt TEXT NOT NULL, updatedAt TEXT NOT NULL
      );
      CREATE TABLE results (task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, unit TEXT NOT NULL, source TEXT NOT NULL, translation TEXT NOT NULL, PRIMARY KEY(task, unit));
      CREATE TABLE decisions (task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE, signature TEXT NOT NULL, action TEXT NOT NULL, PRIMARY KEY(task, signature));
      CREATE TABLE settings (id INTEGER PRIMARY KEY CHECK(id=1), value TEXT NOT NULL);
      CREATE TABLE workflow_state (
        task TEXT PRIMARY KEY REFERENCES tasks(id) ON DELETE CASCADE,
        phase TEXT NOT NULL DEFAULT 'pre_reading',
        wait_reason TEXT NOT NULL DEFAULT '',
        resume_stage TEXT NOT NULL DEFAULT 'pre_reading',
        plan_version INTEGER NOT NULL DEFAULT 0,
        candidate_plan_json TEXT,
        approved_plan_json TEXT,
        reuse_fingerprint TEXT NOT NULL DEFAULT '',
        call_limit INTEGER,
        soft_token_limit INTEGER,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE model_calls (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        unit TEXT NOT NULL DEFAULT '',
        purpose TEXT NOT NULL,
        attempt INTEGER NOT NULL DEFAULT 1,
        provider TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        latency_ms INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER,
        output_tokens INTEGER,
        usage_source TEXT NOT NULL DEFAULT 'unknown',
        estimator_version TEXT NOT NULL DEFAULT '',
        finish_reason TEXT NOT NULL DEFAULT '',
        error_code TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE TABLE unit_states (
        task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
        unit TEXT NOT NULL,
        disposition TEXT NOT NULL DEFAULT 'translated',
        repair_used INTEGER NOT NULL DEFAULT 0,
        reason TEXT NOT NULL DEFAULT '',
        warnings_json TEXT NOT NULL DEFAULT '[]',
        updated_at TEXT NOT NULL,
        PRIMARY KEY(task, unit)
      );
      PRAGMA user_version = 2;
    `);
    const now = new Date().toISOString();
    db.prepare(
      'INSERT INTO tasks(id,name,ext,config,status,stage,createdAt,updatedAt) VALUES(?,?,?,?,?,?,?,?)',
    ).run(
      'v2-task',
      'novel.md',
      '.md',
      JSON.stringify({
        ...baseConfig('http://127.0.0.1:1/v1'),
        workflow: true,
        chapterReview: true,
      }),
      'paused',
      '已停止',
      now,
      now,
    );
    db.prepare(
      'INSERT INTO workflow_state(task,phase,wait_reason,resume_stage,plan_version,updated_at) VALUES(?,?,?,?,?,?)',
    ).run('v2-task', 'translating', '', 'translating', 1, now);
    db.close();

    const store = new Store(dir);
    try {
      assert.equal(store.get('v2-task')?.name, 'novel.md');
      assert.equal(store.getWorkflowState('v2-task')?.phase, 'translating');
      store.saveChapterReview('v2-task', {
        chapterKey: 'ch-1',
        chapterLabel: '第一章',
        status: 'partial',
        summary: '窗口一摘要',
        newTerms: [{ source: 'Harbor', translations: ['港口'], strict: false }],
        issues: [{ unitId: 'u1', reason: '修正译名', applied: true }],
        fixesApplied: 1,
        fixesRejected: 0,
        reviewedUnitIds: ['u1', 'u2'],
      });
      const reviews = store.listChapterReviews('v2-task');
      assert.equal(reviews.length, 1);
      assert.equal(reviews[0].status, 'partial');
      assert.deepEqual(reviews[0].reviewedUnitIds, ['u1', 'u2']);
      store.remove('v2-task');
      assert.equal(store.listChapterReviews('v2-task').length, 0);
    } finally {
      store.close();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
