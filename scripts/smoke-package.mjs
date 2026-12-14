import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

if (!process.argv[2]) {
  throw new Error(
    'Usage: node scripts/smoke-package.mjs /path/to/distribution',
  );
}
const distribution = path.resolve(process.argv[2]);
const data = await mkdtemp(path.join(tmpdir(), 'bbm-package-test-'));
const mock = createServer(async (req, res) => {
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(chunk);
  }
  const body = JSON.parse(Buffer.concat(chunks).toString());
  const segments = JSON.parse(
    body.messages.at(-1).content.split('INPUT_SEGMENTS:\n').at(-1),
  );
  res.setHeader('Content-Type', 'application/json');
  res.end(
    JSON.stringify({
      choices: [
        {
          message: {
            content: JSON.stringify({
              translations: segments.map((u) => ({
                id: u.id,
                text: '译：' + u.text,
              })),
            }),
          },
        },
      ],
    }),
  );
});
mock.listen(0, '127.0.0.1');
await once(mock, 'listening');
const spare = createServer();
spare.listen(0, '127.0.0.1');
await once(spare, 'listening');
const port = spare.address().port;
await new Promise((resolve) => spare.close(resolve));
const runtime = path.join(
  distribution,
  'runtime',
  process.platform === 'win32' ? 'node.exe' : 'node',
);
const admin = {
  username: 'package-admin',
  password: randomBytes(32).toString('hex'),
};
const env = {
  ...process.env,
  BBM_DATA_DIR: data,
  BBM_PORT: String(port),
  BBM_NO_OPEN: '1',
  BBM_ADMIN_USERNAME: admin.username,
  BBM_ADMIN_PASSWORD: admin.password,
};
const child =
  process.platform === 'linux'
    ? spawn(path.join(distribution, '启动 BBM Studio.sh'), [], {
        cwd: data,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    : spawn(runtime, [path.join(distribution, 'dist', 'main.js')], {
        cwd: data,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
let logs = '';
child.stdout.on('data', (c) => (logs += c));
child.stderr.on('data', (c) => (logs += c));
const url = `http://127.0.0.1:${port}`;
async function waitFor(check, timeout = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      const result = await check();
      if (result) {
        return result;
      }
    } catch {}
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Package smoke test timed out\n' + logs);
}
try {
  await waitFor(async () => (await fetch(url)).ok);
  if ((await fetch(url + '/api/bootstrap')).status !== 401) {
    throw new Error('Anonymous bootstrap must be rejected');
  }
  const login = await fetch(url + '/api/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(admin),
  });
  if (!login.ok) {
    throw new Error(await login.text());
  }
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const boot = await fetch(url + '/api/bootstrap', {
    headers: { Cookie: cookie },
  });
  if (!boot.ok) {
    throw new Error(await boot.text());
  }
  for (const [asset, type] of [
    ['/', 'text/html'],
    ['/app.js', 'application/javascript'],
    ['/style.css', 'text/css'],
  ]) {
    const response = await fetch(url + asset);
    if (
      !response.ok ||
      !response.headers.get('content-type')?.startsWith(type) ||
      !(await response.text()).trim()
    ) {
      throw new Error(`Packaged browser asset is missing: ${asset}`);
    }
  }
  const token = (await boot.json()).token;
  const headers = { Cookie: cookie, 'X-BBM-Token': token };
  const config = {
    provider: {
      kind: 'openai',
      baseUrl: `http://127.0.0.1:${mock.address().port}/v1`,
      model: 'test',
      binary: '',
    },
    language: '简体中文',
    bilingual: true,
    trial: false,
    classify: false,
    context: true,
    glossary: '',
    prompt: '',
  };
  const form = new FormData();
  form.append('config', JSON.stringify(config));
  form.append('apiKey', 'package-smoke-secret');
  form.append('file', new Blob(['A reader.\n\nA new window.']), 'book.txt');
  const uploaded = await fetch(url + '/api/tasks', {
    method: 'POST',
    headers,
    body: form,
  });
  if (!uploaded.ok) {
    throw new Error(await uploaded.text());
  }
  const task = await uploaded.json();
  await waitFor(async () => {
    const tasks = await (await fetch(url + '/api/tasks', { headers })).json();
    if (tasks[0]?.status === 'failed') {
      throw new Error(tasks[0].error);
    }
    return tasks[0]?.status === 'completed';
  });
  const output = await (
    await fetch(url + `/api/tasks/${task.id}/download`, { headers })
  ).text();
  if (
    !output.includes('译：A reader.') ||
    !output.includes('译：A new window.')
  ) {
    throw new Error('Packaged output is missing translations');
  }
  const ended = once(child, 'exit');
  await fetch(url + '/api/shutdown', { method: 'POST', headers });
  await ended;
  console.log(
    'PASS: packaged launcher, browser assets, administrator login, API, worker, SQLite, bilingual export and graceful shutdown',
  );
} finally {
  if (child.exitCode === null) {
    child.kill('SIGKILL');
  }
  mock.closeAllConnections();
  await new Promise((resolve) => mock.close(resolve));
  await rm(data, { recursive: true, force: true });
}
