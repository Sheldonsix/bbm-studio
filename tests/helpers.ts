import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { zipSync, strToU8 } from 'fflate';
import type { RunConfig } from '../src/types.js';
import type { FastifyInstance } from 'fastify';
import assert from 'node:assert/strict';

export const testAdmin = {
  username: 'test-admin',
  password: 'test-admin-password',
};
export async function authenticate(app: FastifyInstance) {
  const login = await app.inject({
    method: 'POST',
    url: '/api/login',
    payload: testAdmin,
  });
  assert.equal(login.statusCode, 200, login.body);
  const cookie = String(login.headers['set-cookie']).split(';')[0];
  const bootstrap = await app.inject({
    url: '/api/bootstrap',
    headers: { cookie },
  });
  assert.equal(bootstrap.statusCode, 200, bootstrap.body);
  return { cookie, 'x-bbm-token': bootstrap.json().token as string };
}

export async function tempDir(): Promise<{
  dir: string;
  cleanup: () => Promise<void>;
}> {
  const dir = await mkdtemp(path.join(tmpdir(), 'bbm-test-'));
  return { dir, cleanup: () => rm(dir, { recursive: true, force: true }) };
}
export function baseConfig(baseUrl = 'http://127.0.0.1:1/v1'): RunConfig {
  return {
    provider: { kind: 'openai', baseUrl, model: 'test-model', binary: '' },
    language: '简体中文',
    bilingual: true,
    trial: false,
    classify: true,
    context: true,
    prompt: '',
    glossary: '',
  };
}
export function responseFor(prompt: string): string {
  if (prompt.includes('INPUT_SEGMENTS:\n')) {
    const segments = JSON.parse(prompt.split('INPUT_SEGMENTS:\n').at(-1)!);
    return JSON.stringify({
      translations: segments.map((segment: any) => ({
        id: segment.id,
        text: `译：${segment.text}`,
      })),
    });
  }
  if (prompt.includes('CANDIDATES:\n')) {
    const candidates = JSON.parse(prompt.split('CANDIDATES:\n').at(-1)!);
    return JSON.stringify({
      decisions: candidates.map((candidate: any) => ({
        key: candidate.key,
        action: candidate.key.includes('copyright') ? 'skip' : 'translate',
      })),
    });
  }
  return 'OK';
}
export async function mockApi(
  options: {
    delay?: number;
    status?: number;
    invalidBatch?: boolean;
    anthropic?: boolean;
  } = {},
) {
  const calls: { prompt: string; body: any; headers: any }[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) {
      chunks.push(Buffer.from(chunk));
    }
    const body = JSON.parse(Buffer.concat(chunks).toString());
    const prompt = body.messages.at(-1).content;
    calls.push({ prompt, body, headers: request.headers });
    if (options.delay) {
      await new Promise((resolve) => setTimeout(resolve, options.delay));
    }
    if (response.destroyed) {
      return;
    }
    if (options.status) {
      response.writeHead(options.status);
      response.end('{"error":"test"}');
      return;
    }
    let content = responseFor(prompt);
    if (
      options.invalidBatch &&
      prompt.includes('INPUT_SEGMENTS:') &&
      JSON.parse(prompt.split('INPUT_SEGMENTS:\n').at(-1)).length > 1
    ) {
      content = '{"translations":[]}';
    }
    response.setHeader('Content-Type', 'application/json');
    response.end(
      JSON.stringify(
        options.anthropic
          ? {
              content: [
                { type: 'thinking', thinking: 'hidden' },
                { type: 'text', text: content },
              ],
              stop_reason: 'end_turn',
            }
          : { choices: [{ message: { content }, finish_reason: 'stop' }] },
      ),
    );
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address() as { port: number };
  return {
    url: `http://127.0.0.1:${address.port}/v1`,
    calls,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
export function epubFixture(
  body = '<h1 id="chapter">A title</h1><p class="body">Hello <em>dear</em> reader<a href="#note"><sup>1</sup></a>.</p><p class="copyright">Copyright 2026 Publisher</p><p id="note">A footnote.</p>',
  extra: Record<string, Uint8Array> = {},
): Buffer {
  return Buffer.from(
    zipSync({
      mimetype: [strToU8('application/epub+zip'), { level: 0 }],
      'META-INF/container.xml': strToU8(
        '<?xml version="1.0"?><container xmlns="urn:oasis:names:tc:opendocument:xmlns:container" version="1.0"><rootfiles><rootfile full-path="OPS/book.opf" media-type="application/oebps-package+xml"/></rootfiles></container>',
      ),
      'OPS/book.opf': strToU8(
        '<?xml version="1.0"?><package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="uid"><metadata xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:identifier id="uid">urn:uuid:12345678-1234-1234-1234-123456789abc</dc:identifier><dc:title>Test Book</dc:title><dc:language>en</dc:language><meta property="dcterms:modified">2026-01-01T00:00:00Z</meta></metadata><manifest><item id="c" href="chapter.xhtml" media-type="application/xhtml+xml"/><item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/><item id="css" href="style.css" media-type="text/css"/></manifest><spine><itemref idref="c"/></spine></package>',
      ),
      'OPS/chapter.xhtml': strToU8(
        `<?xml version="1.0"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Test</title><link rel="stylesheet" href="style.css"/></head><body>${body}</body></html>`,
      ),
      'OPS/nav.xhtml': strToU8(
        '<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Contents</title></head><body><nav epub:type="toc"><ol><li><a href="chapter.xhtml#chapter">A title</a></li></ol></nav></body></html>',
      ),
      'OPS/style.css': strToU8(
        '.hidden { display: none; } em { font-style: italic; }',
      ),
      ...extra,
    }),
  );
}
export async function until<T>(
  read: () => T | Promise<T>,
  predicate: (value: T) => boolean,
  timeout = 15000,
): Promise<T> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const value = await read();
    if (predicate(value)) {
      return value;
    }
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error('等待任务状态超时');
}
