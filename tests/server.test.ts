import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.js';
import { buildServer } from '../src/server.js';
import { runConfig } from '../src/config.js';
import {
  authenticate,
  baseConfig,
  mockApi,
  tempDir,
  testAdmin,
  until,
} from './helpers.js';

before(() => {
  process.env.BBM_ADMIN_USERNAME = testAdmin.username;
  process.env.BBM_ADMIN_PASSWORD = testAdmin.password;
});

async function instance() {
  const temp = await tempDir();
  const app = await buildServer({ dataDir: temp.dir });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const headers = await authenticate(app);
  return {
    app,
    dir: temp.dir,
    headers,
    close: async () => {
      await app.close();
      await temp.cleanup();
    },
  };
}
function upload(name: string, source: string, config: unknown, key = '') {
  const boundary = 'bbm-test-boundary';
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="config"\r\n\r\n${JSON.stringify(config)}\r\n--${boundary}\r\nContent-Disposition: form-data; name="apiKey"\r\n\r\n${key}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n${source}\r\n--${boundary}--\r\n`;
  return {
    payload: body,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
  };
}

test('administrator credentials are mandatory before opening the store', async () => {
  const temp = await tempDir();
  try {
    for (const [username, password] of [
      ['', ''],
      [testAdmin.username, ''],
      ['', testAdmin.password],
      ['   ', testAdmin.password],
      [testAdmin.username, 'x'.repeat(1025)],
    ]) {
      process.env.BBM_ADMIN_USERNAME = username;
      process.env.BBM_ADMIN_PASSWORD = password;
      await assert.rejects(
        buildServer({ dataDir: temp.dir }),
        /BBM_ADMIN_USERNAME.*BBM_ADMIN_PASSWORD/,
      );
    }
    await assert.rejects(readFile(temp.dir + '/studio.sqlite'), {
      code: 'ENOENT',
    });
  } finally {
    process.env.BBM_ADMIN_USERNAME = testAdmin.username;
    process.env.BBM_ADMIN_PASSWORD = testAdmin.password;
    await temp.cleanup();
  }
});

test('only an authenticated administrator can access any workspace API', async () => {
  const server = await instance();
  try {
    for (const [method, url] of [
      ['GET', '/api/bootstrap'],
      ['GET', '/api/tasks'],
      ['POST', '/api/tasks'],
      ['POST', '/api/settings'],
      ['POST', '/api/providers/test'],
      ['GET', '/api/tasks/missing/download'],
      ['GET', '/api/tasks/missing/plan'],
      ['POST', '/api/tasks/missing/stop'],
      ['POST', '/api/tasks/missing/resume'],
      ['POST', '/api/tasks/missing/full'],
      ['DELETE', '/api/tasks/missing'],
      ['POST', '/api/shutdown'],
      ['POST', '/api/logout'],
    ] as const) {
      const response = await server.app.inject({ method, url });
      assert.equal(response.statusCode, 401, `${method} ${url}`);
      assert.equal(response.headers['set-cookie'], undefined);
      assert(!response.body.includes('token'));
      assert(!response.body.includes('settings'));
    }
    for (const payload of [
      null,
      {},
      { username: testAdmin.username },
      { username: ['admin'], password: 'test' },
      { ...testAdmin, username: 'other' },
      { ...testAdmin, password: 'wrong' },
    ]) {
      const response = await server.app.inject({
        method: 'POST',
        url: '/api/login',
        payload,
      });
      assert.equal(response.statusCode, 401, response.body);
      assert.equal(response.headers['set-cookie'], undefined);
    }
    const login = await server.app.inject({
      method: 'POST',
      url: '/api/login',
      payload: testAdmin,
    });
    assert.equal(login.statusCode, 200);
    const cookie = String(login.headers['set-cookie']);
    assert.match(cookie, /HttpOnly/);
    assert.match(cookie, /SameSite=Strict/);
    assert.match(cookie, /Max-Age=28800/);
    assert(!login.body.includes(testAdmin.password));
    const first = server.headers,
      second = await authenticate(server.app);
    assert.notEqual(first.cookie, second.cookie);
    assert.notEqual(first['x-bbm-token'], second['x-bbm-token']);
    for (const headers of [
      { cookie: first.cookie },
      { 'x-bbm-token': first['x-bbm-token'] },
      { ...first, 'x-bbm-token': '0'.repeat(64) },
      { ...first, cookie: second.cookie },
    ]) {
      assert.equal(
        (await server.app.inject({ url: '/api/tasks', headers })).statusCode,
        401,
      );
    }
    assert.equal(
      (
        await server.app.inject({
          url: '/api/bootstrap',
          headers: { cookie: first.cookie },
        })
      ).statusCode,
      200,
    );
    const logout = await server.app.inject({
      method: 'POST',
      url: '/api/logout',
      headers: first,
    });
    assert.equal(logout.statusCode, 200);
    assert.match(String(logout.headers['set-cookie']), /Max-Age=0/);
    assert.equal(
      (await server.app.inject({ url: '/api/bootstrap', headers: first }))
        .statusCode,
      401,
    );
    assert.equal(
      (await server.app.inject({ url: '/api/tasks', headers: first }))
        .statusCode,
      401,
    );
    assert.equal(
      (await server.app.inject({ url: '/api/tasks', headers: second }))
        .statusCode,
      200,
    );
    assert(
      !(await readFile(server.dir + '/studio.sqlite')).includes(
        testAdmin.password,
      ),
    );
  } finally {
    await server.close();
  }
});

test('login rotates the existing session, rejects cross-site requests and limits attempts', async (t) => {
  const server = await instance();
  let now = Date.now();
  t.mock.method(Date, 'now', () => now);
  try {
    for (const headers of [
      { origin: 'https://evil.example' },
      { 'sec-fetch-site': 'cross-site' },
      { host: 'evil.example' },
    ]) {
      assert.equal(
        (
          await server.app.inject({
            method: 'POST',
            url: '/api/login',
            headers,
            payload: testAdmin,
          })
        ).statusCode,
        403,
      );
    }
    const login = await server.app.inject({
      method: 'POST',
      url: '/api/login',
      headers: server.headers,
      payload: testAdmin,
    });
    assert.equal(login.statusCode, 200);
    assert.notEqual(
      String(login.headers['set-cookie']).split(';')[0],
      server.headers.cookie,
    );
    assert.equal(
      (
        await server.app.inject({
          url: '/api/bootstrap',
          headers: server.headers,
        })
      ).statusCode,
      401,
    );
    for (let i = 0; i < 8; i++) {
      assert.equal(
        (
          await server.app.inject({
            method: 'POST',
            url: '/api/login',
            payload: { ...testAdmin, password: 'wrong' },
          })
        ).statusCode,
        401,
      );
    }
    const limited = await server.app.inject({
      method: 'POST',
      url: '/api/login',
      payload: testAdmin,
    });
    assert.equal(limited.statusCode, 429);
    assert(Number(limited.headers['retry-after']) > 0);
    now += 60001;
    const headers = await authenticate(server.app);
    assert.equal(
      (await server.app.inject({ url: '/api/tasks', headers })).statusCode,
      200,
    );
    now += 8 * 60 * 60 * 1000;
    assert.equal(
      (await server.app.inject({ url: '/api/bootstrap', headers })).statusCode,
      401,
    );
    assert.equal(
      (await server.app.inject({ url: '/api/tasks', headers })).statusCode,
      401,
    );
  } finally {
    await server.close();
  }
});

test('restarting discards sessions and reads updated administrator credentials', async () => {
  const temp = await tempDir();
  let app = await buildServer({ dataDir: temp.dir });
  try {
    const headers = await authenticate(app);
    await app.close();
    process.env.BBM_ADMIN_PASSWORD = 'updated-admin-password';
    app = await buildServer({ dataDir: temp.dir });
    assert.equal(
      (await app.inject({ url: '/api/bootstrap', headers })).statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/login',
          payload: testAdmin,
        })
      ).statusCode,
      401,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: '/api/login',
          payload: { ...testAdmin, password: process.env.BBM_ADMIN_PASSWORD },
        })
      ).statusCode,
      200,
    );
  } finally {
    process.env.BBM_ADMIN_PASSWORD = testAdmin.password;
    await app.close();
    await temp.cleanup();
  }
});

test('API rejects missing session, cross-origin calls and DNS rebinding', async () => {
  const server = await instance();
  try {
    assert.equal((await server.app.inject({ url: '/' })).statusCode, 200);
    assert.equal(
      (await server.app.inject({ url: '/api/tasks' })).statusCode,
      401,
    );
    assert.equal(
      (
        await server.app.inject({
          url: '/api/tasks',
          headers: { ...server.headers, origin: 'https://evil.example' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (
        await server.app.inject({
          url: '/api/bootstrap',
          headers: { host: 'evil.example' },
        })
      ).statusCode,
      403,
    );
    assert.equal(
      (await server.app.inject({ url: '/api/tasks', headers: server.headers }))
        .statusCode,
      200,
    );
    const settings = await server.app.inject({
      method: 'POST',
      url: '/api/settings',
      headers: server.headers,
      payload: { ...baseConfig(), apiKey: 'should-not-save' },
    });
    assert.equal(settings.statusCode, 200);
    const saved = (
      await server.app.inject({
        url: '/api/bootstrap',
        headers: server.headers,
      })
    ).json().settings;
    assert(!JSON.stringify(saved).includes('should-not-save'));
  } finally {
    await server.close();
  }
});

test('upload, worker process, download, trial-to-full reuse and delete work end to end', async () => {
  const server = await instance(),
    api = await mockApi();
  const config = { ...baseConfig(api.url), trial: true };
  try {
    const data = upload(
      '书籍.txt',
      Array.from({ length: 9 }, (_, i) => `Paragraph ${i + 1}.`).join('\n\n'),
      config,
      'private-key-not-on-disk',
    );
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { ...server.headers, ...data.headers },
      payload: data.payload,
    });
    assert.equal(response.statusCode, 202, response.body);
    const id = response.json().id;
    const list = async () =>
      (
        await server.app.inject({ url: '/api/tasks', headers: server.headers })
      ).json();
    const tasks = await until(
      list,
      (tasks) =>
        tasks[0].status === 'completed' || tasks[0].status === 'failed',
    );
    assert.equal(tasks[0].status, 'completed', tasks[0].error);
    assert.equal(tasks[0].done, 5);
    assert.equal(tasks[0].preview.length, 5);
    assert.equal(tasks[0].preview[4].translation, '译：Paragraph 5.');
    const downloaded = await server.app.inject({
      url: `/api/tasks/${id}/download`,
      headers: server.headers,
    });
    assert.equal(downloaded.statusCode, 200);
    assert.match(downloaded.body, /译：Paragraph 1/);
    assert(!downloaded.body.includes('译：Paragraph 9'));
    const database = await readFile(server.dir + '/studio.sqlite');
    assert(!database.includes('private-key-not-on-disk'));
    const before = api.calls.length;
    const full = await server.app.inject({
      method: 'POST',
      url: `/api/tasks/${id}/full`,
      headers: server.headers,
      payload: { apiKey: 'private-key-not-on-disk' },
    });
    assert.equal(full.statusCode, 200, full.body);
    const finished = await until(
      list,
      (tasks) =>
        tasks.find((t: any) => t.id === full.json().id)?.status === 'completed',
    );
    assert.equal(finished.find((t: any) => t.id === full.json().id).done, 9);
    assert(
      api.calls
        .slice(before)
        .every(
          (call) =>
            !JSON.parse(call.prompt.split('INPUT_SEGMENTS:\n').at(-1)!).some(
              (u: any) => u.text === 'Paragraph 1.',
            ),
        ),
    );
    assert.equal(
      (
        await server.app.inject({
          method: 'DELETE',
          url: `/api/tasks/${id}`,
          headers: server.headers,
        })
      ).statusCode,
      200,
    );
    assert.equal((await list()).length, 1);
  } finally {
    await server.close();
    await api.close();
  }
});

test('stop preserves checkpoints and resume completes without repeating saved batches', async () => {
  const server = await instance(),
    api = await mockApi({ delay: 500 });
  const config = baseConfig(api.url);
  try {
    const data = upload(
      'book.txt',
      Array.from({ length: 20 }, (_, i) => `Paragraph ${i + 1}.`).join('\n\n'),
      config,
    );
    const response = await server.app.inject({
      method: 'POST',
      url: '/api/tasks',
      headers: { ...server.headers, ...data.headers },
      payload: data.payload,
    });
    assert.equal(response.statusCode, 202, response.body);
    const id = response.json().id;
    const list = async () =>
      (
        await server.app.inject({ url: '/api/tasks', headers: server.headers })
      ).json();
    await until(list, (tasks) => tasks[0].done > 0);
    assert.equal(
      (
        await server.app.inject({
          method: 'POST',
          url: `/api/tasks/${id}/stop`,
          headers: server.headers,
          payload: {},
        })
      ).statusCode,
      200,
    );
    const paused = (await list())[0];
    assert.equal(paused.status, 'paused');
    assert(paused.done >= 6 && paused.done < 20);
    const before = api.calls.length;
    assert.equal(
      (
        await server.app.inject({
          method: 'POST',
          url: `/api/tasks/${id}/resume`,
          headers: server.headers,
          payload: {},
        })
      ).statusCode,
      200,
    );
    const finished = await until(
      list,
      (tasks) => tasks[0].status === 'completed',
    );
    assert.equal(finished[0].done, 20);
    assert(
      api.calls
        .slice(before)
        .every(
          (call) =>
            !JSON.parse(call.prompt.split('INPUT_SEGMENTS:\n').at(-1)!).some(
              (u: any) => u.text === 'Paragraph 1.',
            ),
        ),
    );
  } finally {
    await server.close();
    await api.close();
  }
});

test('startup recovers persisted running tasks and resumes saved work after reopening the database', async () => {
  const temp = await tempDir(),
    api = await mockApi();
  const store = new Store(temp.dir),
    id = randomUUID();
  const { hash } = await import('../src/formats.js');
  await mkdir(store.taskDir(id));
  await writeFile(
    store.sourcePath(id),
    'First paragraph.\n\nSecond paragraph.',
  );
  store.create(id, 'book.txt', '.txt', baseConfig(api.url));
  store.saveResult(
    id,
    hash('0\0First paragraph.').slice(0, 24),
    'First paragraph.',
    '已保存的第一段。',
  );
  store.update(id, { status: 'running', done: 1, total: 2 });
  store.close();
  const app = await buildServer({ dataDir: temp.dir });
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const headers = await authenticate(app);
    const list = async () =>
      (await app.inject({ url: '/api/tasks', headers })).json();
    assert.equal((await list())[0].status, 'paused');
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: `/api/tasks/${id}/resume`,
          headers,
          payload: {},
        })
      ).statusCode,
      200,
    );
    const tasks = await until(list, (tasks) => tasks[0].status === 'completed');
    assert.equal(tasks[0].done, 2);
    assert.equal(api.calls.length, 1);
    assert.equal(
      JSON.parse(api.calls[0].prompt.split('INPUT_SEGMENTS:\n').at(-1)!)[0]
        .text,
      'Second paragraph.',
    );
  } finally {
    await app.close();
    await api.close();
    await temp.cleanup();
  }
});

test('upload validation rejects unsupported files and unsafe configuration', async () => {
  const server = await instance();
  try {
    const data = upload('book.pdf', 'not a pdf', baseConfig());
    assert.equal(
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/tasks',
          headers: { ...server.headers, ...data.headers },
          payload: data.payload,
        })
      ).statusCode,
      400,
    );
    const unsafe = {
      ...baseConfig(),
      provider: { ...baseConfig().provider, baseUrl: 'http://example.org/v1' },
    };
    assert.equal(
      (
        await server.app.inject({
          method: 'POST',
          url: '/api/settings',
          headers: server.headers,
          payload: unsafe,
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await server.app.inject({ url: '/api/tasks', headers: server.headers })
      ).json().length,
      0,
    );
  } finally {
    await server.close();
  }
});

test('trial previews include five complete excerpts while full-task previews stay bounded', async () => {
  const temp = await tempDir(),
    store = new Store(temp.dir);
  try {
    const config = { ...baseConfig(), trial: true },
      id = randomUUID();
    store.create(id, 'trial.txt', '.txt', config);
    const source = 'A long paragraph. '.repeat(100);
    for (let i = 0; i < 6; i++) {
      store.saveResult(id, String(i), source, `译文 ${i}: ${source}`);
    }
    const trial = store.get(id)!;
    assert.equal(trial.preview.length, 5);
    assert.equal(trial.preview[4].source, source);
    assert.equal(trial.preview[4].translation, `译文 4: ${source}`);
    const fullId = randomUUID();
    store.create(fullId, 'full.txt', '.txt', { ...config, trial: false });
    for (let i = 0; i < 6; i++) {
      store.saveResult(fullId, String(i), source, source);
    }
    assert.equal(store.get(fullId)!.preview.length, 4);
    assert.equal(store.get(fullId)!.preview[0].source.length, 1200);
  } finally {
    store.close();
    await temp.cleanup();
  }
});

test('runConfig normalizes chapterReview off when workflow is disabled, and report/full endpoints preserve chapterReview', async () => {
  const normalized = runConfig({
    ...baseConfig(),
    workflow: false,
    chapterReview: true,
  });
  assert.equal(normalized.workflow, false);
  assert.equal(normalized.chapterReview, false);

  const server = await instance();
  const store = new Store(server.dir);
  try {
    const id = randomUUID();
    const cfg = {
      ...baseConfig('http://127.0.0.1:9/v1'),
      workflow: true,
      chapterReview: true,
      trial: true,
    };
    store.create(id, 'book.md', '.md', cfg);
    await mkdir(store.taskDir(id), { recursive: true });
    await writeFile(store.sourcePath(id), '# Chapter 1\n\nHello world.');
    store.update(id, {
      status: 'completed',
      hasOutput: true,
      total: 1,
      done: 1,
    });
    store.saveChapterReview(id, {
      chapterKey: 'ch-1',
      chapterLabel: 'Chapter 1',
      status: 'ok',
      summary: '第一章摘要',
      newTerms: [{ source: 'Harbor', translations: ['港口'], strict: false }],
      issues: [{ unitId: 'u1', reason: '修正译法', applied: true }],
      fixesApplied: 1,
      fixesRejected: 0,
      reviewedUnitIds: ['u1'],
    });
    store.saveChapterReview(id, {
      chapterKey: 'ch-2',
      chapterLabel: 'Chapter 2',
      status: 'partial',
      summary: '第二章窗口一',
      fixesApplied: 0,
      fixesRejected: 1,
      reviewedUnitIds: ['u2'],
    });

    const reportRes = await server.app.inject({
      url: `/api/tasks/${id}/report`,
      headers: server.headers,
    });
    assert.equal(reportRes.statusCode, 200);
    const report = reportRes.json();
    assert.equal(report.task.chapterReview, true);
    assert.equal(report.chapterReviews.length, 2);
    assert.deepEqual(report.chapterReviewSummary, {
      reviewedChapters: 1,
      partialChapters: 1,
      skippedChapters: 0,
      failedChapters: 0,
      fixesApplied: 1,
      fixesRejected: 1,
      newTermsCount: 1,
    });

    const fullRes = await server.app.inject({
      method: 'POST',
      url: `/api/tasks/${id}/full`,
      headers: server.headers,
      payload: { apiKey: '' },
    });
    assert.equal(fullRes.statusCode, 200);
    const fullTask = fullRes.json();
    assert.equal(fullTask.config.trial, false);
    assert.equal(fullTask.config.workflow, true);
    assert.equal(fullTask.config.chapterReview, true);
    await server.app.inject({
      method: 'POST',
      url: `/api/tasks/${fullTask.id}/stop`,
      headers: server.headers,
    });
  } finally {
    store.close();
    await server.close();
  }
});
