import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import { Store } from '../src/store.js';
import { runTask, translateBatch } from '../src/engine.js';
import { createTranslator } from '../src/providers.js';
import { baseConfig, epubFixture, mockApi, tempDir } from './helpers.js';

test('completed checkpoints resume after a provider failure without retranslating completed batches', async () => {
  const temporary = await tempDir(),
    api = await mockApi();
  const store = new Store(temporary.dir),
    id = randomUUID(),
    config = baseConfig(api.url);
  await mkdir(store.taskDir(id));
  await writeFile(
    store.sourcePath(id),
    Array.from({ length: 14 }, (_, i) => `Paragraph ${i + 1}.`).join('\n\n'),
  );
  store.create(id, 'book.txt', '.txt', config);
  const { hash } = await import('../src/formats.js');
  const firstId = hash('0\0Paragraph 1.').slice(0, 24);
  store.saveResult(id, firstId, 'Paragraph 1.', '已有译文。');
  try {
    await runTask(
      store,
      id,
      'test-secret-very-sensitive',
      new AbortController().signal,
    );
    assert.equal(store.get(id)?.status, 'completed');
    assert.equal(store.get(id)?.done, 14);
    assert(
      api.calls.every(
        (c) =>
          !JSON.parse(c.prompt.split('INPUT_SEGMENTS:\n').at(-1)!).some(
            (s: any) => s.text === 'Paragraph 1.',
          ),
      ),
    );
    const before = api.calls.length;
    await runTask(
      store,
      id,
      'test-secret-very-sensitive',
      new AbortController().signal,
    );
    assert.equal(api.calls.length, before);
    const output = await readFile(store.outputPath(id), 'utf8');
    assert.match(output, /已有译文/);
    const database = await readFile(temporary.dir + '/studio.sqlite');
    assert(!database.includes('test-secret-very-sensitive'));
  } finally {
    store.close();
    await api.close();
    await temporary.cleanup();
  }
});

test('malformed batches fall back to individual segments and validate identities', async () => {
  const api = await mockApi({ invalidBatch: true });
  const config = baseConfig(api.url),
    signal = new AbortController().signal;
  const translator = await createTranslator(config.provider, '', signal);
  try {
    const result = await translateBatch(
      translator,
      [
        { id: 'one', text: 'First.', label: '' },
        { id: 'two', text: 'Second.', label: '' },
      ],
      config,
      [],
      signal,
    );
    assert.equal(result.get('one'), '译：First.');
    assert.equal(api.calls.length, 3);
  } finally {
    await translator.close();
    await api.close();
  }
});

test('EPUB classification is persisted and skipped signatures are excluded from translation', async () => {
  const temporary = await tempDir(),
    api = await mockApi();
  const store = new Store(temporary.dir),
    id = randomUUID();
  await mkdir(store.taskDir(id));
  await writeFile(store.sourcePath(id), epubFixture());
  store.create(id, 'book.epub', '.epub', baseConfig(api.url));
  try {
    await runTask(store, id, '', new AbortController().signal);
    assert.equal(store.get(id)?.status, 'completed', store.get(id)?.error);
    assert.equal(store.decisions(id).get('p.copyright'), 'skip');
    assert.equal(store.get(id)?.done, 3);
    assert(
      api.calls
        .filter((c) => c.prompt.includes('INPUT_SEGMENTS:'))
        .every((c) => !c.prompt.includes('Copyright 2026')),
    );
  } finally {
    store.close();
    await api.close();
    await temporary.cleanup();
  }
});

test('API 401 fails clearly, without leaking the key into stored task configuration', async () => {
  const temporary = await tempDir(),
    api = await mockApi({ status: 401 });
  const store = new Store(temporary.dir),
    id = randomUUID();
  await mkdir(store.taskDir(id));
  await writeFile(store.sourcePath(id), 'Hello reader.');
  store.create(id, 'book.txt', '.txt', baseConfig(api.url));
  try {
    await runTask(store, id, 'private-api-key', new AbortController().signal);
    const task = store.get(id)!;
    assert.equal(task.status, 'failed');
    assert.match(task.error, /401/);
    assert(!JSON.stringify(task).includes('private-api-key'));
  } finally {
    store.close();
    await api.close();
    await temporary.cleanup();
  }
});
