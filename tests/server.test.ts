import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile, mkdir, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { Store } from '../src/store.js';
import { buildServer } from '../src/server.js';
import { baseConfig, mockApi, tempDir, until } from './helpers.js';

async function instance() {
  const temp = await tempDir();
  const app = await buildServer({ dataDir: temp.dir });
  await app.listen({ host: '127.0.0.1', port: 0 });
  const bootstrap = await app.inject({ url: '/api/bootstrap' });
  const headers = { 'x-bbm-token': bootstrap.json().token, cookie: String(bootstrap.headers['set-cookie']).split(';')[0] };
  return { app, dir: temp.dir, headers, close: async () => { await app.close(); await temp.cleanup(); } };
}
function upload(name: string, source: string, config: unknown, key = '') {
  const boundary = 'bbm-test-boundary';
  const body = `--${boundary}\r\nContent-Disposition: form-data; name="config"\r\n\r\n${JSON.stringify(config)}\r\n--${boundary}\r\nContent-Disposition: form-data; name="apiKey"\r\n\r\n${key}\r\n--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n${source}\r\n--${boundary}--\r\n`;
  return { payload: body, headers: { 'content-type': `multipart/form-data; boundary=${boundary}` } };
}

test('API rejects missing session, cross-origin calls and DNS rebinding', async () => {
  const server = await instance();
  try {
    assert.equal((await server.app.inject({ url: '/' })).statusCode, 200);
    assert.equal((await server.app.inject({ url: '/api/tasks' })).statusCode, 401);
    assert.equal((await server.app.inject({ url: '/api/tasks', headers: { ...server.headers, origin: 'https://evil.example' } })).statusCode, 403);
    assert.equal((await server.app.inject({ url: '/api/bootstrap', headers: { host: 'evil.example' } })).statusCode, 403);
    assert.equal((await server.app.inject({ url: '/api/tasks', headers: server.headers })).statusCode, 200);
    const settings = await server.app.inject({ method: 'POST', url: '/api/settings', headers: server.headers, payload: { ...baseConfig(), apiKey: 'should-not-save' } });
    assert.equal(settings.statusCode, 200);
    const saved = (await server.app.inject({ url: '/api/bootstrap' })).json().settings;
    assert(!JSON.stringify(saved).includes('should-not-save'));
  } finally { await server.close(); }
});

test('upload, worker process, download, trial-to-full reuse and delete work end to end', async () => {
  const server = await instance(), api = await mockApi();
  const config = { ...baseConfig(api.url), trial: true };
  try {
    const data = upload('书籍.txt', Array.from({ length: 9 }, (_, i) => `Paragraph ${i + 1}.`).join('\n\n'), config, 'private-key-not-on-disk');
    const response = await server.app.inject({ method: 'POST', url: '/api/tasks', headers: { ...server.headers, ...data.headers }, payload: data.payload });
    assert.equal(response.statusCode, 202, response.body);
    const id = response.json().id;
    const list = async () => (await server.app.inject({ url: '/api/tasks', headers: server.headers })).json();
    const tasks = await until(list, tasks => tasks[0].status === 'completed' || tasks[0].status === 'failed');
    assert.equal(tasks[0].status, 'completed', tasks[0].error); assert.equal(tasks[0].done, 5);
    const downloaded = await server.app.inject({ url: `/api/tasks/${id}/download`, headers: server.headers });
    assert.equal(downloaded.statusCode, 200); assert.match(downloaded.body, /译：Paragraph 1/); assert(!downloaded.body.includes('译：Paragraph 9'));
    const database = await readFile(server.dir + '/studio.sqlite'); assert(!database.includes('private-key-not-on-disk'));
    const before = api.calls.length;
    const full = await server.app.inject({ method: 'POST', url: `/api/tasks/${id}/full`, headers: server.headers, payload: { apiKey: 'private-key-not-on-disk' } });
    assert.equal(full.statusCode, 200, full.body);
    const finished = await until(list, tasks => tasks.find((t: any) => t.id === full.json().id)?.status === 'completed');
    assert.equal(finished.find((t: any) => t.id === full.json().id).done, 9);
    assert(api.calls.slice(before).every(call => !JSON.parse(call.prompt.split('INPUT_SEGMENTS:\n').at(-1)!).some((u: any) => u.text === 'Paragraph 1.')));
    assert.equal((await server.app.inject({ method: 'DELETE', url: `/api/tasks/${id}`, headers: server.headers })).statusCode, 200);
    assert.equal((await list()).length, 1);
  } finally { await server.close(); await api.close(); }
});

test('stop preserves checkpoints and resume completes without repeating saved batches', async () => {
  const server = await instance(), api = await mockApi({ delay: 500 });
  const config = baseConfig(api.url);
  try {
    const data = upload('book.txt', Array.from({ length: 20 }, (_, i) => `Paragraph ${i + 1}.`).join('\n\n'), config);
    const response = await server.app.inject({ method: 'POST', url: '/api/tasks', headers: { ...server.headers, ...data.headers }, payload: data.payload });
    assert.equal(response.statusCode, 202, response.body); const id = response.json().id;
    const list = async () => (await server.app.inject({ url: '/api/tasks', headers: server.headers })).json();
    await until(list, tasks => tasks[0].done > 0);
    assert.equal((await server.app.inject({ method: 'POST', url: `/api/tasks/${id}/stop`, headers: server.headers, payload: {} })).statusCode, 200);
    const paused = (await list())[0]; assert.equal(paused.status, 'paused'); assert(paused.done >= 6 && paused.done < 20);
    const before = api.calls.length;
    assert.equal((await server.app.inject({ method: 'POST', url: `/api/tasks/${id}/resume`, headers: server.headers, payload: {} })).statusCode, 200);
    const finished = await until(list, tasks => tasks[0].status === 'completed'); assert.equal(finished[0].done, 20);
    assert(api.calls.slice(before).every(call => !JSON.parse(call.prompt.split('INPUT_SEGMENTS:\n').at(-1)!).some((u: any) => u.text === 'Paragraph 1.')));
  } finally { await server.close(); await api.close(); }
});

test('startup recovers persisted running tasks and resumes saved work after reopening the database', async () => {
  const temp = await tempDir(), api = await mockApi();
  const store = new Store(temp.dir), id = randomUUID();
  const { hash } = await import('../src/formats.js');
  await mkdir(store.taskDir(id)); await writeFile(store.sourcePath(id), 'First paragraph.\n\nSecond paragraph.');
  store.create(id, 'book.txt', '.txt', baseConfig(api.url));
  store.saveResult(id, hash('0\0First paragraph.').slice(0, 24), 'First paragraph.', '已保存的第一段。');
  store.update(id, { status: 'running', done: 1, total: 2 }); store.close();
  const app = await buildServer({ dataDir: temp.dir });
  try {
    await app.listen({ host: '127.0.0.1', port: 0 });
    const boot = await app.inject({ url: '/api/bootstrap' });
    const headers = { 'x-bbm-token': boot.json().token, cookie: String(boot.headers['set-cookie']).split(';')[0] };
    const list = async () => (await app.inject({ url: '/api/tasks', headers })).json();
    assert.equal((await list())[0].status, 'paused');
    assert.equal((await app.inject({ method: 'POST', url: `/api/tasks/${id}/resume`, headers, payload: {} })).statusCode, 200);
    const tasks = await until(list, tasks => tasks[0].status === 'completed');
    assert.equal(tasks[0].done, 2); assert.equal(api.calls.length, 1);
    assert.equal(JSON.parse(api.calls[0].prompt.split('INPUT_SEGMENTS:\n').at(-1)!)[0].text, 'Second paragraph.');
  } finally { await app.close(); await api.close(); await temp.cleanup(); }
});

test('upload validation rejects unsupported files and unsafe configuration', async () => {
  const server = await instance();
  try {
    const data = upload('book.pdf', 'not a pdf', baseConfig());
    assert.equal((await server.app.inject({ method: 'POST', url: '/api/tasks', headers: { ...server.headers, ...data.headers }, payload: data.payload })).statusCode, 400);
    const unsafe = { ...baseConfig(), provider: { ...baseConfig().provider, baseUrl: 'http://example.org/v1' } };
    assert.equal((await server.app.inject({ method: 'POST', url: '/api/settings', headers: server.headers, payload: unsafe })).statusCode, 400);
    assert.equal((await server.app.inject({ url: '/api/tasks', headers: server.headers })).json().length, 0);
  } finally { await server.close(); }
});
