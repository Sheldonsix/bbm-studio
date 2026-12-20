import { test, expect } from '@playwright/test';
import { buildServer } from '../../src/server.js';
import { baseConfig, mockApi, tempDir, testAdmin } from '../helpers.js';
import type { Task } from '../../src/types.js';
import type { FastifyInstance } from 'fastify';

let app: FastifyInstance, url: string, cleanup: () => Promise<void>;
test.beforeEach(async ({ page }) => {
  process.env.BBM_ADMIN_USERNAME = testAdmin.username;
  process.env.BBM_ADMIN_PASSWORD = testAdmin.password;
  const temp = await tempDir();
  cleanup = temp.cleanup;
  app = await buildServer({ dataDir: temp.dir });
  url = await app.listen({ host: '127.0.0.1', port: 0 });
  const login = await page.request.post(url + '/api/login', {
    data: testAdmin,
  });
  expect(login.status()).toBe(200);
});
test.afterEach(async () => {
  await app.close();
  await cleanup();
});

test('administrator login, reload, logout and expired sessions protect the workspace', async ({
  page,
}, testInfo) => {
  await page.context().clearCookies();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url);
  await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible();
  await expect(page.locator('#source')).toHaveCount(0);
  expect((await page.request.get(url + '/api/bootstrap')).status()).toBe(401);
  expect((await page.request.get(url + '/api/tasks')).status()).toBe(401);
  await page.getByLabel('管理员账号', { exact: true }).fill(testAdmin.username);
  await page.getByLabel('密码', { exact: true }).fill('wrong-password');
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('alert')).toHaveText('管理员账号或密码错误');
  await expect(page.locator('#source')).toHaveCount(0);
  await page.screenshot({
    path: testInfo.outputPath('admin-login-mobile.png'),
    fullPage: true,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.getByLabel('密码', { exact: true }).fill(testAdmin.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: '翻译工作台.' }),
  ).toBeVisible();
  expect(await page.evaluate(() => document.cookie)).not.toContain(
    'bbm_session',
  );
  expect(
    await page.evaluate(() => localStorage.length + sessionStorage.length),
  ).toBe(0);
  const boot = await (await page.request.get(url + '/api/bootstrap')).json();
  const cookies = await page.context().cookies(url);
  const session = cookies.find((cookie) => cookie.name === 'bbm_session')!;
  expect(session.httpOnly).toBe(true);
  expect(session.sameSite).toBe('Strict');
  await page.reload();
  await expect(
    page.getByRole('heading', { name: '翻译工作台.' }),
  ).toBeVisible();
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  await page.getByRole('button', { name: '退出登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible();
  expect(
    (
      await page.request.get(url + '/api/tasks', {
        headers: {
          cookie: `${session.name}=${session.value}`,
          'x-bbm-token': boot.token,
        },
      })
    ).status(),
  ).toBe(401);
  await page.reload();
  await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible();
  await page.getByLabel('管理员账号', { exact: true }).fill(testAdmin.username);
  await page.getByLabel('密码', { exact: true }).fill(testAdmin.password);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(
    page.getByRole('heading', { name: '翻译工作台.' }),
  ).toBeVisible();
  await page.context().clearCookies();
  await expect(page.getByRole('heading', { name: '管理员登录' })).toBeVisible();
  await expect(page.getByTestId('task-card')).toHaveCount(0);
});

test('desktop workflow: configure API, trial, preview, download and continue whole book', async ({
  page,
}, testInfo) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (
      /TWIND_|Content Security Policy|violates.*directive/i.test(message.text())
    ) {
      errors.push(message.text());
    }
  });
  const api = await mockApi();
  try {
    await page.setViewportSize({ width: 1440, height: 1100 });
    await page.goto(url);
    await expect(
      page.getByRole('heading', { name: '翻译工作台.' }),
    ).toBeVisible();
    expect(
      await page.evaluate(() =>
        document.adoptedStyleSheets.some(
          (sheet) => sheet.cssRules.length > 100,
        ),
      ),
    ).toBe(true);
    await expect(page.locator('#translate')).toHaveCSS(
      'background-color',
      'rgb(49, 92, 73)',
    );
    await expect(page.locator('#new-title').locator('..')).toHaveCSS(
      'border-bottom-style',
      'solid',
    );
    await expect(page.locator('#test-connection')).toHaveCSS(
      'min-height',
      '36px',
    );
    const readability = await page
      .locator('#connection-status, #model-hint, #file-description')
      .evaluateAll((elements) =>
        elements.map((element) => {
          const style = getComputedStyle(element);
          const numbers = (value: string) =>
            (value.match(/[\d.]+/g) || []).map(Number);
          let parent: Element | null = element,
            background = 'rgb(255, 255, 255)';
          while (parent) {
            const color = getComputedStyle(parent).backgroundColor;
            const components = numbers(color);
            if (components.length === 3 || components[3] > 0) {
              background = color;
              break;
            }
            parent = parent.parentElement;
          }
          const luminance = (value: string) =>
            numbers(value)
              .slice(0, 3)
              .map((n) => n / 255)
              .map((n) =>
                n <= 0.04045 ? n / 12.92 : ((n + 0.055) / 1.055) ** 2.4,
              )
              .reduce((sum, n, i) => sum + n * [0.2126, 0.7152, 0.0722][i], 0);
          const [lo, hi] = [luminance(style.color), luminance(background)].sort(
            (a, b) => a - b,
          );
          return {
            id: element.id,
            fontSize: parseFloat(style.fontSize),
            contrast: (hi + 0.05) / (lo + 0.05),
          };
        }),
      );
    for (const sample of readability) {
      expect(sample.fontSize, sample.id).toBeGreaterThanOrEqual(12);
      expect(sample.contrast, sample.id).toBeGreaterThanOrEqual(4.5);
    }
    await page.screenshot({
      path: testInfo.outputPath('workspace-empty.png'),
      fullPage: true,
    });
    await page.locator('#source').selectOption('api');
    await page.locator('#preset').selectOption('custom');
    await page.locator('#base-url').fill(api.url);
    await page.locator('#model').fill('test-model');
    await page.locator('#key').fill('browser-test-secret');
    await page.getByRole('button', { name: '检测连接', exact: true }).click();
    await expect(page.locator('#connection-status')).toHaveText(
      '连接成功，模型可用',
    );
    await page.locator('#file').setInputFiles({
      name: 'reading.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from(
        Array.from({ length: 9 }, (_, i) => `Paragraph ${i + 1}.`).join('\n\n'),
      ),
    });
    await page
      .getByRole('button', { name: '先试译 5 个片段', exact: true })
      .click();
    await expect(
      page.locator('[data-testid=task-status][data-status=completed]'),
    ).toHaveCount(1, { timeout: 15000 });
    await page.getByText('查看译文预览', { exact: true }).click();
    await expect(page.getByTestId('translation')).toHaveCount(5);
    await expect(page.getByTestId('translation').first()).toContainText(
      '译：Paragraph 1.',
    );
    await expect(page.getByTestId('translation').last()).toContainText(
      '译：Paragraph 5.',
    );
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({
      path: testInfo.outputPath('workspace-translated.png'),
      fullPage: true,
    });
    const downloadPromise = page.waitForEvent('download');
    await page.getByRole('button', { name: '下载译本 ↓：reading.txt' }).click();
    const download = await downloadPromise;
    expect(download.suggestedFilename()).toBe('reading_试译.txt');
    await page.getByTestId('advanced').locator('summary').click();
    await page.locator('#prompt').fill('尚未提交的风格草稿');
    await page
      .getByRole('button', { name: '继续翻译全书：reading.txt' })
      .click();
    await expect(
      page.locator('[data-testid=task-status][data-status=completed]'),
    ).toHaveCount(2, { timeout: 15000 });
    await expect(page.locator('[data-testid=preview][open]')).toHaveCount(1);
    await expect(page.locator('#prompt')).toHaveValue('尚未提交的风格草稿');
    expect(errors).toEqual([]);
    expect(await page.evaluate(() => localStorage.length)).toBe(0);
  } finally {
    await api.close();
  }
});

test('React confirmation dialog cancels safely and deletes only after confirmation', async ({
  page,
}) => {
  const api = await mockApi();
  try {
    await page.goto(url);
    await page.locator('#source').selectOption('api');
    await page.locator('#preset').selectOption('custom');
    await page.locator('#base-url').fill(api.url);
    await page.locator('#model').fill('test-model');
    await page.locator('#key').fill('session-only-secret');
    await page.locator('#file').setInputFiles({
      name: 'delete.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('A paragraph.'),
    });
    await page.getByRole('button', { name: '开始翻译' }).click();
    await expect(
      page.locator('[data-testid=task-status][data-status=completed]'),
    ).toHaveCount(1, { timeout: 15000 });
    await page.getByRole('button', { name: '删除：delete.txt' }).click();
    await expect(
      page.getByRole('dialog', { name: '删除这个任务？' }),
    ).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('dialog')).not.toBeVisible();
    await expect(page.getByTestId('task-card')).toHaveCount(1);
    await page.getByRole('button', { name: '删除：delete.txt' }).click();
    await page.getByRole('button', { name: '确定', exact: true }).click();
    await expect(page.getByTestId('task-card')).toHaveCount(0);
    await page.reload();
    await expect(page.locator('#key')).toHaveValue('');
    await expect(page.locator('#model')).toHaveValue('test-model');
  } finally {
    await api.close();
  }
});

test('mobile layout is usable, rejects unsupported uploads, and preserves local settings', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url);
  await expect(page.getByRole('button', { name: '开始翻译' })).toBeVisible();
  await page.locator('#file').setInputFiles({
    name: 'book.pdf',
    mimeType: 'application/pdf',
    buffer: Buffer.from('bad'),
  });
  await expect(page.locator('#notice')).toContainText('请选择 EPUB');
  await page.screenshot({
    path: testInfo.outputPath('workspace-mobile.png'),
    fullPage: true,
  });
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  for (const width of [650, 821, 859, 860, 1100]) {
    await page.setViewportSize({ width, height: 900 });
    expect(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= window.innerWidth,
      ),
      `overflow at ${width}px`,
    ).toBe(true);
  }
  const response = await page.request.get(url + '/api/bootstrap');
  const boot = await response.json();
  const config = {
    ...baseConfig(),
    provider: { kind: 'codex', baseUrl: '', binary: '/my/codex', model: '' },
  };
  await page.request.post(url + '/api/settings', {
    headers: { 'x-bbm-token': boot.token },
    data: config,
  });
  await page.reload();
  await expect(page.locator('#binary')).toHaveValue('/my/codex');
});

test('mobile submission errors stay visible and a file can be cleared then selected again', async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(url);
  await page.getByRole('button', { name: '开始翻译' }).click();
  await expect(page.locator('#submit-error')).toContainText('请先选择');
  await expect(page.locator('#submit-error')).toBeFocused();
  await expect(page.locator('#submit-error')).toBeInViewport();
  const file = {
    name: 'retry.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('A paragraph.'),
  };
  await page.locator('#file').setInputFiles(file);
  await expect(page.locator('#submit-error')).not.toBeVisible();
  await page.getByRole('button', { name: '清除文件', exact: true }).click();
  await expect(page.locator('#file-title')).toHaveText('把文件拖到这里');
  await expect(page.locator('#file')).toHaveValue('');
  await page.locator('#file').setInputFiles(file);
  await expect(page.locator('#file-title')).toHaveText('retry.txt');
  await page.route('**/api/tasks', (route) =>
    route.request().method() === 'POST'
      ? route.fulfill({
          status: 400,
          json: { error: '模拟上传失败，请重试。' },
        })
      : route.continue(),
  );
  await page.getByRole('button', { name: '开始翻译' }).click();
  await expect(page.locator('#submit-error')).toHaveText(
    '模拟上传失败，请重试。',
  );
  await expect(page.locator('#submit-error')).toBeFocused();
  await expect(page.locator('#submit-error')).toBeInViewport();
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.screenshot({
    path: testInfo.outputPath('workspace-submit-error.png'),
    fullPage: true,
  });
});

test('API task setup isolates provider keys, guides cloud authentication and permits keyless local services', async ({
  page,
}) => {
  const task = (id: string, baseUrl: string): Task => ({
    id,
    name: `${id}.txt`,
    ext: '.txt',
    config: { ...baseConfig(baseUrl), trial: true },
    status: 'completed',
    stage: '试译完成',
    done: 5,
    total: 5,
    error: '',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    warnings: [],
    hasOutput: true,
    preview: [],
  });
  const tasks = [
    task('cloud', 'https://api.openai.com/v1'),
    task('local', 'http://localhost:11434/v1'),
  ];
  const requests: { url: string; key: string }[] = [];
  await page.route('**/api/tasks', (route) => route.fulfill({ json: tasks }));
  await page.route('**/api/tasks/*/full', (route) => {
    requests.push({
      url: route.request().url(),
      key: route.request().postDataJSON().apiKey,
    });
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto(url);
  await page.locator('#source').selectOption('api');
  await page.locator('#preset').selectOption('custom');
  await page.locator('#base-url').fill('https://another-provider.example/v1');
  await page.locator('#key').fill('key-for-another-provider');
  await page
    .getByRole('button', { name: '配置此任务的 API：cloud.txt', exact: true })
    .click();
  await expect(page.locator('#key')).toHaveValue('');
  await expect(page.locator('#key')).toBeFocused();
  await expect(page.locator('#base-url')).toHaveValue(
    'https://api.openai.com/v1',
  );
  await expect(page.locator('#model')).toHaveValue('test-model');
  await page
    .getByRole('button', { name: '继续翻译全书：cloud.txt', exact: true })
    .click();
  await expect(page.locator('#notice')).toContainText('需要 API 密钥');
  await expect(page.locator('#key')).toBeFocused();
  expect(requests).toHaveLength(0);
  await page.locator('#key').fill('cloud-key');
  await page
    .getByRole('button', { name: '继续翻译全书：cloud.txt', exact: true })
    .click();
  await expect.poll(() => requests.length).toBe(1);
  expect(requests[0].key).toBe('cloud-key');
  await page
    .getByRole('button', { name: '配置此任务的 API：local.txt', exact: true })
    .click();
  await expect(page.locator('#key')).toHaveValue('');
  await page
    .getByRole('button', { name: '继续翻译全书：local.txt', exact: true })
    .click();
  await expect.poll(() => requests.length).toBe(2);
  expect(requests[1].key).toBe('');
  await page.locator('#preset').selectOption('openai');
  await expect(page.locator('#model')).toHaveValue('');
  await expect(page.locator('#model-help')).toContainText('提供商控制台');
});

test('HITL plan review modal, source-preserved warning, estimated usage badge and quality report modal', async ({
  page,
}) => {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (
      /TWIND_|Content Security Policy|violates.*directive/i.test(message.text())
    ) {
      errors.push(message.text());
    }
  });
  const now = new Date().toISOString();
  const waitingTask: Task = {
    id: 'wf-ui-1',
    name: 'chronicle.md',
    ext: '.md',
    config: {
      ...baseConfig('http://127.0.0.1:9999/v1'),
      workflow: true,
      chapterReview: true,
    },
    status: 'waiting_for_user',
    stage: '等待确认翻译策略与样章',
    done: 0,
    total: 4,
    error: '',
    createdAt: now,
    updatedAt: now,
    warnings: [],
    hasOutput: false,
    preview: [],
    waitReason: 'plan_review',
    planVersion: 1,
    callSummary: {
      totalCalls: 2,
      okCalls: 2,
      errorCalls: 0,
      unknownCalls: 0,
      pendingCalls: 0,
      byPurpose: { pre_read: 1, sample: 1 },
      reportedInputTokens: 0,
      reportedOutputTokens: 0,
      estimatedInputTokens: 420,
      estimatedOutputTokens: 210,
      partialUsageCalls: 0,
      unknownUsageCalls: 0,
      totalLatencyMs: 320,
    },
  };
  const completedTask: Task = {
    ...waitingTask,
    status: 'completed',
    stage: '翻译完成',
    done: 4,
    hasOutput: true,
    waitReason: '',
    sourcePreservedCount: 1,
  };
  let approved = false;
  let approveBody: any = null;
  await page.route('**/api/tasks', (route) =>
    route.fulfill({ json: [approved ? completedTask : waitingTask] }),
  );
  await page.route('**/api/tasks/wf-ui-1/plan', (route) =>
    route.fulfill({
      json: {
        task: {
          id: 'wf-ui-1',
          name: 'chronicle.md',
          status: 'waiting_for_user',
          stage: '等待确认翻译策略与样章',
          provider: waitingTask.config.provider,
          language: 'Simplified Chinese',
        },
        workflowState: {
          phase: 'plan_review',
          waitReason: 'plan_review',
          resumeStage: 'plan_review',
          planVersion: 1,
          candidatePlan: {
            styleGuide: {
              genre: 'Technical Chronicle',
              tone: 'Clear',
              register: 'Formal',
              notes: ['Keep terminology consistent'],
            },
            glossary: [
              {
                source: 'Aether Core',
                translations: ['以太核心'],
                strict: true,
              },
            ],
            sampledUnitIds: ['b0'],
            samplePreview: [
              {
                id: 'b0',
                source: 'Check the Aether Core.',
                translation: '检查以太核心。',
              },
            ],
            sampleStale: false,
          },
          approvedPlan: null,
          callLimit: 50,
          softTokenLimit: null,
          updatedAt: now,
        },
      },
    }),
  );
  await page.route('**/api/tasks/wf-ui-1/approve', (route) => {
    approveBody = route.request().postDataJSON();
    approved = true;
    return route.fulfill({
      json: { ok: true, alreadyApproved: false, planVersion: 1 },
    });
  });
  await page.route('**/api/tasks/wf-ui-1/report', (route) =>
    route.fulfill({
      json: {
        task: {
          id: 'wf-ui-1',
          name: 'chronicle.md',
          ext: '.md',
          status: 'completed',
          stage: '翻译完成',
          total: 4,
          done: 4,
          provider: completedTask.config.provider,
          language: 'Simplified Chinese',
          workflow: true,
          chapterReview: true,
        },
        coverage: {
          translatedChars: 120,
          totalChars: 160,
          excludedChars: 0,
          actualCoverage: 0.75,
          sourcePreservedCount: 1,
          skippedRefusalCount: 1,
          repairedUnitsCount: 1,
          warningsCount: 0,
        },
        preservedUnits: [
          {
            unit: 'b3',
            disposition: 'skipped_refusal',
            repairUsed: 0,
            reason: 'SKIPPED_REFUSAL: 检测到模型拒答模板',
            warnings: [],
          },
        ],
        warningUnits: [],
        callSummary: completedTask.callSummary,
        chapterReviews: [
          {
            task: 'wf-ui-1',
            chapterKey: 'ch-1',
            chapterLabel: 'Chapter 1',
            status: 'ok',
            summary: '第一章介绍了以太核心。',
            newTerms: [
              { source: 'Harbor', translations: ['港口'], strict: false },
            ],
            fixesApplied: 1,
            fixesRejected: 0,
            issues: [{ unitId: 'b0', reason: '修正术语', applied: true }],
            updatedAt: now,
          },
        ],
        chapterReviewSummary: {
          reviewedChapters: 1,
          partialChapters: 0,
          skippedChapters: 0,
          failedChapters: 0,
          fixesApplied: 1,
          fixesRejected: 0,
          newTermsCount: 1,
        },
        workflowState: null,
      },
    }),
  );

  await page.setViewportSize({ width: 1440, height: 1100 });
  await page.goto(url);
  await page.getByTestId('advanced').locator('summary').click();
  await expect(page.locator('#chapter-review')).toHaveCount(0);
  await page.locator('#workflow').check();
  await expect(page.locator('#chapter-review')).toBeVisible();
  await expect(page.getByTestId('task-card')).toContainText('章末审校');
  await expect(
    page.locator('[data-testid=task-status][data-status=waiting_for_user]'),
  ).toHaveText('待确认');
  await expect(page.getByTestId('task-usage')).toContainText('估算用量');
  await page
    .getByRole('button', { name: '审阅策略并继续：chronicle.md', exact: true })
    .click();
  await expect(page.getByTestId('plan-review-dialog')).toBeVisible();
  await page.locator('#plan-tone').fill('Crisp Technical');
  await page.locator('#plan-api-key').fill('sk-modal-key');
  await page.getByTestId('approve-plan-submit').click();
  await expect.poll(() => approveBody).not.toBeNull();
  expect(approveBody.planVersion).toBe(1);
  expect(approveBody.styleGuide.tone).toBe('Crisp Technical');
  expect(approveBody.apiKey).toBe('sk-modal-key');

  await expect(page.getByTestId('source-preserved-warning')).toContainText(
    '含原文保留，需复核',
  );
  await page
    .getByRole('button', { name: '查看报告：chronicle.md', exact: true })
    .click();
  await expect(page.getByTestId('report-dialog')).toBeVisible();
  await expect(page.getByTestId('estimated-usage-badge')).toContainText(
    '估算用量',
  );
  await expect(page.getByTestId('preserved-unit-item')).toContainText(
    'SKIPPED_REFUSAL',
  );
  await expect(page.getByTestId('chapter-review-item')).toContainText(
    '第一章介绍了以太核心。',
  );
  await expect(page.getByTestId('chapter-review-item')).toContainText(
    'Harbor = 港口',
  );
  await expect(page.getByTestId('chapter-review-item')).toContainText(
    '修正术语',
  );
  expect(
    await page.evaluate(
      () => document.documentElement.scrollWidth <= window.innerWidth,
    ),
  ).toBe(true);
  expect(errors).toEqual([]);
});
