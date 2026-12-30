import { test, expect, type Page } from '@playwright/test';

async function waitForClient(page: Page): Promise<void> {
  // VitePress 在异步加载首个页面后才挂载 Vue；load 事件并不保证按钮已绑定事件。
  // 等待锁定版本 Vue 的挂载标记，避免公网首次加载时点击到静态 HTML。
  await page.waitForFunction(() => {
    const app = document.querySelector('#app');
    return app !== null && '__vue_app__' in app;
  });
}

function collectErrors(page: Page): string[] {
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text());
  });
  return errors;
}

async function expectNoHorizontalOverflow(page: Page): Promise<void> {
  const overflow = await page.evaluate(
    () => document.documentElement.scrollWidth > window.innerWidth + 1,
  );
  expect(overflow).toBe(false);
}

test('首页、快速开始、主题切换与手机导航', async ({ page, isMobile }) => {
  const errors = collectErrors(page);
  await page.goto('./');
  await waitForClient(page);
  await expect(page).toHaveTitle(/dou-bot/);
  await expect(page.locator('h1')).toContainText('一个轻量化的机器人框架');
  await page.locator('.VPHero').getByRole('link', { name: '快速开始', exact: true }).click();
  await expect(page.locator('h1')).toHaveText('快速开始');
  if (isMobile) {
    await page.getByRole('button', { name: '目录', exact: true }).click();
    await page.locator('.VPSidebar').getByRole('link', { name: '命令与帮助', exact: true }).click();
    await expect(page.locator('h1')).toHaveText('命令与帮助');
    await page.locator('.VPNavBarHamburger').click();
  }
  const appearance = page.getByRole('switch').filter({ visible: true }).first();
  const initial = (await page.locator('html').getAttribute('class')) ?? '';
  await appearance.click();
  await expect
    .poll(async () => (await page.locator('html').getAttribute('class')) ?? '')
    .not.toBe(initial);
  await page.reload();
  await waitForClient(page);
  await expect
    .poll(async () => (await page.locator('html').getAttribute('class')) ?? '')
    .not.toBe(initial);
  await expectNoHorizontalOverflow(page);
  expect(errors).toEqual([]);
});

for (const query of [
  '二次输入',
  '管理员',
  'UseGuards',
  'Slot',
  'OnAttachment',
  'UseMiddleware',
  'ContextValue',
]) {
  const tag = query === '二次输入' || query === 'UseGuards' ? [] : '@desktop-only';
  test(`本地搜索：${query}`, { tag }, async ({ page }) => {
    await page.goto('./');
    await waitForClient(page);
    await page.getByRole('button', { name: '搜索文档' }).click();
    const input = page.locator('.VPLocalSearchBox input');
    await input.fill(query);
    const result = page.locator('.VPLocalSearchBox .result').first();
    await expect(result).toBeVisible();
    await expect(result).toContainText(new RegExp(query === '管理员' ? '管理' : query));
    await result.click();
    await expect(page).toHaveURL(/\/dou-bot\/(?:guide|api|examples)\//);
    await expect(page.locator('h1')).toBeVisible();
  });
}

test('附件和身份指南可以进入可运行示例', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('guide/attachments.html');
  await waitForClient(page);
  await expect(page.locator('h1')).toHaveText('接收图片与文件');
  await page.getByRole('link', { name: '运行完整附件示例', exact: true }).click();
  await expect(page).toHaveURL(/examples\/attachments/);
  await page.waitForLoadState('networkidle');
  await expect(page.locator('h1')).toBeInViewport();
  await expect(page.locator('.vp-doc')).toContainText('@OnAttachment');
  await page.goto('guide/identity.html');
  await waitForClient(page);
  await page.getByRole('link', { name: '运行身份与按钮示例', exact: true }).click();
  await expect(page).toHaveURL(/examples\/identity/);
  await expect(page.locator('.vp-doc')).toContainText('@UserId');
  await expectNoHorizontalOverflow(page);
  expect(errors).toEqual([]);
});

test('深层页面直接刷新、页内目录与代码复制', async ({ page, context, isMobile }) => {
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  const response = await page.goto('guide/quick-start.html');
  expect(response?.status()).toBe(200);
  await page.reload();
  await waitForClient(page);
  await expect(page.locator('h1')).toHaveText('快速开始');
  await expect(page.getByRole('link', { name: '在 GitHub 上编辑此页' })).toHaveAttribute(
    'href',
    'https://github.com/abandon-jw3/dou-bot/edit/main/website/docs/guide/quick-start.md',
  );
  const code = page.locator('div[class*="language-sh"]').first();
  if (!isMobile) await code.hover();
  await code.locator('button.copy').click({ force: true });
  await expect
    .poll(() => page.evaluate(() => navigator.clipboard.readText()))
    .toContain('dou-bot@2.16.1');
  await page.goto('guide/guards.html#模块统一配置');
  await waitForClient(page);
  await expect(page.locator('#模块统一配置')).toBeInViewport();
  await expectNoHorizontalOverflow(page);
  await page.goto('guide/project.html');
  await waitForClient(page);
  await expect(page.getByRole('link', { name: '完整 hello 示例', exact: true })).toHaveAttribute(
    'href',
    /examples\/hello\.html$/,
  );
});

test('上下文与容量指南使用当前公开 API', async ({ page }) => {
  const errors = collectErrors(page);
  await page.goto('guide/context.html');
  await waitForClient(page);
  await expect(page.locator('h1')).toHaveText('上下文中间件');
  await page.getByRole('link', { name: '上下文示例', exact: true }).click();
  await expect(page).toHaveURL(/examples\/context/);
  await expect(page.locator('.vp-doc')).toContainText('@ContextValue');
  await page.goto('guide/capacity.html');
  await waitForClient(page);
  await expect(page.locator('h1')).toHaveText('容量与运行监测');
  await expect(page.locator('.vp-doc')).toContainText('snapshot.inbound');
  await expectNoHorizontalOverflow(page);
  expect(errors).toEqual([]);
});

test('新版本导航、多机器人、数据库和诊断索引', async ({ page, isMobile }) => {
  await page.goto('./');
  await waitForClient(page);
  await expect(page.locator('.vp-doc')).toContainText('2.16.1');
  await page.goto('guide/multi-bot.html');
  await waitForClient(page);
  await expect(page.locator('h1')).toHaveText('多机器人与主动发送');
  await page.getByRole('link', { name: '多机器人通知示例', exact: true }).click();
  await expect(page).toHaveURL(/\/examples\/multi-bot\.html$/);
  await expect(page.locator('.vp-doc')).toContainText('NotificationsModule');
  await page.goto('guide/events.html');
  await waitForClient(page);
  await expect(page.locator('.vp-doc')).toContainText('getGroupInfo');
  await expect(page.locator('#on-message')).toBeVisible();
  await expect(page.locator('#event-info')).toBeVisible();
  await expect(page.locator('.vp-doc')).toContainText('@OnMessage');
  await expect(page.locator('#readonly-qq-client')).toBeVisible();
  await expect(page.locator('.vp-doc')).toContainText('createReadonlyQQClients');
  await expect(page.locator('.vp-doc')).toContainText('client.getSelf');
  await expect(page.locator('#group-sync')).toBeVisible();
  await expect(page.locator('.vp-doc')).toContainText('GroupSyncModule');
  await expect(page.locator('.vp-doc')).toContainText('mergeGroupPermissions');
  await expect(page.locator('.vp-doc')).toContainText('unionGroupOpenId');
  await expect(page.locator('.vp-doc')).toContainText('adminPermissions');
  await page.goto('guide/identity.html');
  await waitForClient(page);
  await expect(page.locator('.vp-doc')).toContainText('getUserAddresses');
  await expect(page.locator('#mention-targets')).toBeVisible();
  await expect(page.locator('.vp-doc')).toContainText('resolveMentions');
  await expect(page.locator('#group-lifecycle')).toBeVisible();
  await expect(page.locator('.vp-doc')).toContainText('confirmPostgresGroup');
  await expect(page.locator('.vp-doc')).toContainText('recordGroupDeparture');
  await expect(page.locator('#batch-identity')).toBeVisible();
  await expect(page.locator('.vp-doc')).toContainText('getGroupAddressesByIds');
  await expect(page.locator('.vp-doc')).toContainText('lockPostgresIdentities');
  await expect(page.locator('#domain-identity')).toBeVisible();
  await expect(page.locator('.vp-doc')).toContainText('postgresIdentityDomainSources');
  await expect(page.locator('.vp-doc')).toContainText('postgresIdentityAuditSources');
  await expect(page.locator('.vp-doc')).toContainText('lockPostgresIdentitySnapshot');
  await page.goto('api/errors.html#qq-error-classification');
  await waitForClient(page);
  await expect(page.locator('#qq-error-classification')).toBeVisible();
  await expect(page.locator('.vp-doc')).toContainText('classifyQQError');
  await expect(page.locator('.vp-doc')).toContainText('classifyQQResponse');
  await expectNoHorizontalOverflow(page);
  await page.goto('guide/database.html');
  await waitForClient(page);
  await expect(page.locator('.vp-doc')).toContainText('migrateDatabase');
  await page.goto('guide/lifecycle.html');
  await waitForClient(page);
  await expect(page.locator('#background-tasks')).toBeVisible();
  await expect(page.locator('#init-bindings')).toBeVisible();
  await expect(page.locator('.vp-doc')).toContainText('BackgroundTasks');
  await expect(page.locator('.vp-doc')).toContainText('bindOnInit');
  await expectNoHorizontalOverflow(page);
  await page.goto('guide/diagnostics.html');
  await waitForClient(page);
  await expect(page.locator('#task-metrics')).toBeVisible();
  await expect(page.locator('.vp-doc')).toContainText('background.run');
  await expect(page.locator('.vp-doc')).toContainText('p95UpperMs');
  await page.getByRole('link', { name: '类型索引', exact: true }).click();
  await expect(page.locator('#root-DiagnosticsOptions')).toBeInViewport();
  if (!isMobile) await expect(page.locator('.VPNavBar')).toContainText('2.16.1');
  await expectNoHorizontalOverflow(page);
});
