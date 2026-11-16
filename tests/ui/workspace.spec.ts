import { test, expect } from '@playwright/test';
import { buildServer } from '../../src/server.js';
import { baseConfig, mockApi, tempDir } from '../helpers.js';
import type { FastifyInstance } from 'fastify';

let app: FastifyInstance, url: string, cleanup: () => Promise<void>;
test.beforeEach(async () => {
  const temp = await tempDir(); cleanup = temp.cleanup;
  app = await buildServer({ dataDir: temp.dir });
  url = await app.listen({ host: '127.0.0.1', port: 0 });
});
test.afterEach(async () => { await app.close(); await cleanup(); });

test('desktop workflow: configure API, trial, preview, download and continue whole book', async ({ page }, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  const api = await mockApi();
  try {
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.goto(url);
    await expect(page.getByRole('heading', { name: '翻译工作台.' })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath('workspace-empty.png'), fullPage: true });
    await page.locator('#source').selectOption('api');
    await page.locator('#preset').selectOption('custom');
    await page.locator('#base-url').fill(api.url);
    await page.locator('#model').fill('test-model');
    await page.locator('#key').fill('browser-test-secret');
    await page.getByRole('button', { name: '检测连接', exact: true }).click();
    await expect(page.locator('#connection-status')).toHaveText('连接成功，模型可用');
    await page.locator('#file').setInputFiles({ name: 'reading.txt', mimeType: 'text/plain', buffer: Buffer.from(Array.from({ length: 9 }, (_, i) => `Paragraph ${i + 1}.`).join('\n\n')) });
    await page.getByRole('button', { name: '先试译 5 个片段', exact: true }).click();
    await expect(page.locator('.status.completed')).toHaveCount(1, { timeout: 15000 });
    await page.getByText('查看译文预览', { exact: true }).click();
    await expect(page.locator('.preview-text.translation').first()).toContainText('译：Paragraph 1.');
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: testInfo.outputPath('workspace-translated.png'), fullPage: true });
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: '下载译本 ↓：reading.txt' }).click();
    const download = await downloadPromise; expect(download.suggestedFilename()).toBe('reading_试译.txt');
    await page.locator('.advanced summary').click();
    await page.locator('#prompt').fill('尚未提交的风格草稿');
    await page.getByRole('button', { name: '继续翻译全书：reading.txt' }).click();
    await expect(page.locator('.status.completed')).toHaveCount(2, { timeout: 15000 });
    await expect(page.locator('.preview[open]')).toHaveCount(1);
    await expect(page.locator('#prompt')).toHaveValue('尚未提交的风格草稿');
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => localStorage.length)).toBe(0);
  } finally { await api.close(); }
});

test('React confirmation dialog cancels safely and deletes only after confirmation', async ({ page }) => {
  const api = await mockApi();
  try {
    await page.goto(url);
    await page.locator('#source').selectOption('api');
    await page.locator('#preset').selectOption('custom');
    await page.locator('#base-url').fill(api.url);
    await page.locator('#model').fill('test-model');
    await page.locator('#key').fill('session-only-secret');
    await page.locator('#file').setInputFiles({ name: 'delete.txt', mimeType: 'text/plain', buffer: Buffer.from('A paragraph.') });
    await page.getByRole('button', { name: '开始翻译' }).click();
    await expect(page.locator('.status.completed')).toHaveCount(1, { timeout: 15000 });
    await page.getByRole('button', { name: '删除：delete.txt' }).click();
    await expect(page.getByRole('dialog', { name: '删除这个任务？' })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).not.toBeVisible();
    await expect(page.locator('.task-card')).toHaveCount(1);
    await page.getByRole('button', { name: '删除：delete.txt' }).click();
    await page.getByRole('button', { name: '确定', exact: true }).click();
    await expect(page.locator('.task-card')).toHaveCount(0);
    await page.reload();
    await expect(page.locator('#key')).toHaveValue('');
    await expect(page.locator('#model')).toHaveValue('test-model');
  } finally { await api.close(); }
});

test('mobile layout is usable, rejects unsupported uploads, and preserves local settings', async ({ page }, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url);
  await expect(page.getByRole('button', { name: '开始翻译' })).toBeVisible();
  await page.locator('#file').setInputFiles({ name: 'book.pdf', mimeType: 'application/pdf', buffer: Buffer.from('bad') });
  await expect(page.locator('#notice')).toContainText('请选择 EPUB');
  await page.screenshot({ path: testInfo.outputPath('workspace-mobile.png'), fullPage: true });
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
  const response = await page.request.get(url + '/api/bootstrap');
  const boot = await response.json();
  const config = { ...baseConfig(), provider: { kind: 'codex', baseUrl: '', binary: '/my/codex', model: '' } };
  await page.request.post(url + '/api/settings', { headers: { 'x-bbm-token': boot.token }, data: config });
  await page.reload(); await expect(page.locator('#binary')).toHaveValue('/my/codex');
});
