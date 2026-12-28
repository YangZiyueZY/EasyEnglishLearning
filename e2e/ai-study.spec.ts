import { test, expect, type APIRequestContext } from '@playwright/test';

const BASE = process.env.E2E_BASE_URL || 'http://127.0.0.1:3101';
const HEADERS = { 'X-Requested-With': 'easily-english' };
const AI_CONFIG_KEY = 'ee.ai.config.v1';

interface StudyWord { id: number; headword: string; meaningZh: string }

function uniqueUser(prefix: string): string {
  return prefix + '_' + Date.now().toString(36) + Math.random().toString(36).slice(2, 5);
}

async function register(request: APIRequestContext, prefix: string): Promise<{ username: string; bankId: number }> {
  const username = uniqueUser(prefix);
  const res = await request.post('/api/auth/register', { headers: HEADERS, data: { username, password: 'password123' } });
  expect(res.ok()).toBeTruthy();
  const boot = await res.json();
  return { username, bankId: boot.banks[0].id as number };
}

async function screenUnknownWords(request: APIRequestContext, bankId: number, count: number): Promise<number[]> {
  const create = await request.post('/api/sessions', { headers: HEADERS, data: { kind: 'learn', bankId } });
  expect(create.ok()).toBeTruthy();
  const sessionId = (await create.json()).sessionId as number;
  const snapshot = await (await request.get('/api/sessions/' + sessionId)).json();
  const words = snapshot.screening.items.slice(0, count) as Array<{ id: number }>;
  expect(words.length).toBe(count);
  for (const w of words) {
    expect((await request.post('/api/sessions/' + sessionId + '/screen', { headers: HEADERS, data: { wordId: w.id, decision: 'unknown' } })).ok()).toBeTruthy();
  }
  return words.map((w) => w.id);
}

/** 合法输出：短文只由目标词组成（保证每个目标词都作为完整单词出现），5 道 4 选 1 题。 */
function buildStudyJson(words: StudyWord[], variant = 0): string {
  const list = words.map((w) => w.headword);
  const passage = variant === 0 ? list.join(', ') + '.' : list.map((w) => w.toUpperCase()).join('; ') + '!';
  const questions = [
    { question: 'What is the passage mainly about?', options: ['Daily target words', 'A travel guide', 'A cooking recipe', 'A sports report'], answerIndex: 0, explanation: '短文围绕今日目标词展开。' },
    { question: 'Which word appears in the passage?', options: ['rocket', list[0] ?? 'apple', 'violin', 'banana'], answerIndex: 1, explanation: '第一个目标词出现在短文中。' },
    { question: 'How many target words are mentioned?', options: ['One', 'Two', String(words.length), 'None'], answerIndex: 2, explanation: '短文覆盖全部今日词。' },
    { question: 'What should readers do first?', options: ['Skip the passage', 'Copy the questions', 'Memorise nothing', 'Read and then answer'], answerIndex: 3, explanation: '先读短文再作答。' },
    { question: 'Which skill is NOT practised on this page?', options: ['Reading', 'Vocabulary', 'Listening', 'Comprehension'], answerIndex: 2, explanation: '本页不包含听力练习。' },
  ];
  return JSON.stringify({ passage, questions });
}

test('AI 助学：本地 AI 生成短文与 5 题 → 作答提交判分 → 刷新后读取保存 → 重新生成覆盖', async ({ request, browser }) => {
  test.setTimeout(180000);
  const { bankId } = await register(request, 'e2e_aistudy');
  await screenUnknownWords(request, bankId, 3);
  const study0 = await (await request.get('/api/ai-study?bankId=' + bankId)).json();
  expect(study0.words.length).toBe(3);
  expect(study0.saved).toBeNull();
  const words = study0.words as StudyWord[];
  const state = await request.storageState();

  const context = await browser.newContext({ storageState: state, baseURL: BASE, viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  // 本地 AI 配置：自定义 OpenAI 兼容接口（浏览器直连）。
  await context.addInitScript(([key, config]) => {
    try { window.localStorage.setItem(key as string, JSON.stringify(config)); } catch { /* ignore */ }
  }, [AI_CONFIG_KEY, { activeProvider: 'custom', profiles: { custom: { apiKey: 'sk-e2e-local', baseUrl: 'https://ai.local.test/v1', model: 'mock-model' } } }] as const);
  const page = await context.newPage();

  const upstream: Array<{ url: string; headers: Record<string, string>; body: { model?: string; messages?: Array<{ role: string; content: string }> } }> = [];
  await page.route('https://ai.local.test/**', async (route) => {
    const req = route.request();
    const cors = {
      'access-control-allow-origin': '*',
      'access-control-allow-methods': 'GET, POST, OPTIONS',
      'access-control-allow-headers': 'authorization, content-type, accept',
    };
    if (req.method() === 'OPTIONS') {
      await route.fulfill({ status: 204, headers: cors, body: '' });
      return;
    }
    if (req.method() === 'POST' && new URL(req.url()).pathname.endsWith('/chat/completions')) {
      const body = req.postDataJSON() as { model?: string; messages?: Array<{ role: string; content: string }> };
      upstream.push({ url: req.url(), headers: req.headers(), body });
      const content = buildStudyJson(words, upstream.length === 1 ? 0 : 1);
      await route.fulfill({
        status: 200,
        headers: { ...cors, 'content-type': 'application/json' },
        body: JSON.stringify({ id: 'chatcmpl-e2e', object: 'chat.completion', choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }], model: 'mock-model' }),
      });
      return;
    }
    await route.fulfill({ status: 404, headers: cors, body: '{}' });
  });

  await page.goto('/ai-study');
  await expect(page.locator('.page-heading__title')).toHaveText('AI 助学');
  await expect(page.locator('.topnav__item.is-active')).toContainText('AI 助学');
  await expect(page.locator('.ai-study-word')).toHaveCount(3);
  await expect(page.locator('.ai-study-source')).toContainText('已就绪 · 自定义兼容接口');
  await expect(page.locator('.ai-study-source')).toContainText('mock-model');
  await expect(page.locator('.ai-study-generate')).toContainText('将优先使用本地 AI（自定义兼容接口 · mock-model）');

  // 生成本地 AI 内容并保存。
  await page.getByRole('button', { name: /生成短文与题目/ }).click();
  await expect(page.locator('.ai-study-passage')).toBeVisible({ timeout: 30000 });
  await expect(page.locator('.ai-study-q')).toHaveCount(5);
  expect(upstream.length).toBe(1);
  expect(upstream[0]!.url).toBe('https://ai.local.test/v1/chat/completions');
  expect(upstream[0]!.headers['authorization']).toBe('Bearer sk-e2e-local');
  expect(upstream[0]!.body.model).toBe('mock-model');
  const prompt = upstream[0]!.body.messages?.[0]?.content ?? '';
  for (const w of words) expect(prompt).toContain(w.headword);

  // 来源、红标与今日词。
  const passage = page.locator('.ai-study-passage');
  await expect(passage).toContainText('本地 AI · 浏览器直连');
  await expect(passage).toContainText('自定义兼容接口');
  await expect(passage).toContainText('mock-model');
  await expect(passage.locator('.ai-study-passage__text')).toHaveText(words.map((w) => w.headword).join(', ') + '.');
  const marks = await passage.locator('.ai-study-passage__text .ai-study-mark').allInnerTexts();
  expect(marks.map((m) => m.toLowerCase()).sort()).toEqual(words.map((w) => w.headword.toLowerCase()).sort());
  await expect(page.locator('.ai-study-note')).toContainText('已使用本地 AI（自定义兼容接口 · mock-model）生成并保存今日内容');

  // 按账号+日期保存到服务端。
  const saved1 = await (await request.get('/api/ai-study?bankId=' + bankId)).json();
  expect(saved1.saved.source).toBe('local');
  expect(saved1.saved.providerId).toBe('custom');
  expect(saved1.saved.model).toBe('mock-model');
  expect(saved1.saved.wordIds).toEqual(words.map((w) => w.id));
  expect(saved1.saved.content.questions.length).toBe(5);

  // 作答：未答完不可提交；逐题点选项（0,0,2,3,0 → 3 对 2 错）。
  const submit = page.getByRole('button', { name: /提交答案/ });
  await expect(submit).toBeDisabled();
  const picks = [0, 0, 2, 3, 0];
  const questions = page.locator('.ai-study-q');
  for (let i = 0; i < 5; i++) {
    const option = questions.nth(i).locator('.ai-study-option').nth(picks[i]!);
    await option.click();
    await expect(option.locator('input[type=radio]')).toBeChecked();
  }
  await expect(page.getByText('已全部作答，可以提交。')).toBeVisible();
  await expect(submit).toBeEnabled();
  await submit.click();

  // 判分、对错、正确答案与中文解析。
  await expect(page.locator('.ai-study-score')).toBeVisible();
  expect((await page.locator('.ai-study-score__value').innerText()).replace(/\s+/g, ' ').trim()).toBe('3 / 5');
  await expect(page.getByText('答对 3 题 · 答错 2 题')).toBeVisible();
  await expect(page.locator('.ai-study-q__result.is-correct')).toHaveCount(3);
  await expect(page.locator('.ai-study-q__result.is-wrong')).toHaveCount(2);
  await expect(page.locator('.ai-study-q__answer')).toHaveCount(5);
  await expect(page.locator('.ai-study-option.is-correct')).toHaveCount(5);
  await expect(page.locator('.ai-study-option.is-wrong')).toHaveCount(2);
  await expect(page.getByText('正确答案 · 你的选择')).toHaveCount(3);
  await expect(page.getByText('正确答案', { exact: true })).toHaveCount(2);
  await expect(page.getByText('你的选择', { exact: true })).toHaveCount(2);
  await expect(questions.nth(0).locator('.ai-study-q__answer')).toContainText('正确答案：A. Daily target words');
  await expect(questions.nth(0).locator('.ai-study-q__answer')).toContainText('中文解析：短文围绕今日目标词展开。');
  await expect(questions.nth(1).locator('.ai-study-q__answer')).toContainText('正确答案：B. ' + words[0]!.headword);
  await expect(questions.nth(4).locator('.ai-study-q__answer')).toContainText('正确答案：C. Listening');
  expect(await page.locator('.ai-study-option input[type=radio]').evaluateAll((els) => els.every((el) => el.matches(':disabled'))), '提交后选项禁用').toBe(true);

  // 重新作答：清空选择与分数，不重新请求。
  await page.getByRole('button', { name: /重新作答/ }).click();
  await expect(page.locator('.ai-study-score')).toHaveCount(0);
  expect(await page.locator('.ai-study-option input[type=radio]').evaluateAll((els) => els.every((el) => !(el as HTMLInputElement).checked && !el.matches(':disabled'))), '重新作答后可再选').toBe(true);
  await expect(submit).toBeDisabled();
  expect(upstream.length).toBe(1);

  // 刷新后从账号读取已保存内容（来源/短文/题目仍在，作答清空）。
  await page.reload();
  await expect(page.locator('.ai-study-passage')).toBeVisible();
  await expect(page.locator('.ai-study-passage__text')).toHaveText(words.map((w) => w.headword).join(', ') + '.');
  await expect(page.locator('.ai-study-passage')).toContainText('本地 AI · 浏览器直连');
  await expect(page.locator('.ai-study-q')).toHaveCount(5);
  await expect(page.locator('.ai-study-score')).toHaveCount(0);
  expect(await page.locator('.ai-study-option input[type=radio]:checked').count()).toBe(0);
  await expect(page.getByRole('button', { name: /生成短文与题目/ })).toHaveCount(0);

  // 重新生成：覆盖当天保存内容（第二次本地 AI 输出 → 大写短文）。
  await page.locator('.ai-study-passage__head button').click();
  await expect.poll(() => upstream.length, { timeout: 30000 }).toBe(2);
  const secondPassage = words.map((w) => w.headword.toUpperCase()).join('; ') + '!';
  await expect(page.locator('.ai-study-passage__text')).toHaveText(secondPassage, { timeout: 30000 });
  await expect(page.locator('.ai-study-q')).toHaveCount(5);
  await expect(page.locator('.ai-study-score')).toHaveCount(0);
  await expect(page.locator('.ai-study-note').last()).toContainText('已使用本地 AI');
  const saved2 = await (await request.get('/api/ai-study?bankId=' + bankId)).json();
  expect(saved2.saved.content.passage).toBe(secondPassage);
  expect(saved2.saved.wordIds).toEqual(words.map((w) => w.id));

  await context.close();
});

test('AI 助学引导：无今日词空状态 → 筛词后无本地 AI 且站点未配置时的错误引导', async ({ request, browser }) => {
  test.setTimeout(120000);
  const { bankId } = await register(request, 'e2e_aistudy_guide');

  // 无今日词：站点生成接口返回 NO_STUDY_WORDS。
  const emptyGen = await request.post('/api/ai-study/generate', { headers: HEADERS, data: { bankId } });
  expect(emptyGen.status()).toBe(409);
  expect((await emptyGen.json()).error.code).toBe('NO_STUDY_WORDS');
  // 站点默认 AI 在本临时库未启用：确认兜底接口返回 AI_DEFAULT_NOT_CONFIGURED 的前置条件。
  const state = await request.storageState();
  const context = await browser.newContext({ storageState: state, baseURL: BASE, viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' });
  const page = await context.newPage();
  const external: string[] = [];
  page.on('request', (req) => {
    const host = new URL(req.url()).hostname;
    if (host !== '127.0.0.1' && host !== 'localhost') external.push(req.url());
  });

  await page.goto('/ai-study');
  await expect(page.locator('.page-heading__title')).toHaveText('AI 助学');
  await expect(page.getByRole('heading', { name: '今天还没有筛出的新词' })).toBeVisible();
  await expect(page.getByRole('link', { name: /去学习筛词/ })).toHaveAttribute('href', '/learn');
  await expect(page.getByRole('button', { name: /已筛完，刷新/ })).toBeVisible();
  await expect(page.locator('.ai-study-generate')).toHaveCount(0);

  // 通过 API 完成今日筛词（标记 2 个不认识），刷新后出现今日词与生成入口。
  const ids = await screenUnknownWords(request, bankId, 2);
  expect(ids.length).toBe(2);
  await page.getByRole('button', { name: /已筛完，刷新/ }).click();
  await expect(page.locator('.ai-study-word')).toHaveCount(2);
  await expect(page.locator('.ai-study-generate')).toBeVisible();
  await expect(page.locator('.ai-study-source')).toContainText('未配置完整');
  await expect(page.locator('.ai-study-source')).toContainText('本地尚缺');
  await expect(page.locator('.ai-study-source')).toContainText('站点默认 AI');
  await expect.poll(async () => (await page.locator('.ai-study-source').innerText()).includes('不可用')).toBe(true);
  await expect(page.locator('.ai-study-generate')).toContainText('本地 AI 未配置完整，将使用站点默认 AI 兜底生成');

  // 无本地配置 → 自动走站点默认 AI（未配置 409）→ 同时给出本地与站点的引导。
  const genResponse = page.waitForResponse((res) => res.url().endsWith('/api/ai-study/generate') && res.request().method() === 'POST');
  await page.getByRole('button', { name: /生成短文与题目/ }).click();
  const res = await genResponse;
  expect(res.status()).toBe(409);
  expect((await res.json()).error.code).toBe('AI_DEFAULT_NOT_CONFIGURED');
  const errorBox = page.locator('.ai-study-error');
  await expect(errorBox).toBeVisible();
  await expect(errorBox).toContainText('本地 AI：本地 AI 未配置完整');
  await expect(errorBox).toContainText('站点默认 AI：站点默认 AI 未启用或配置不完整');
  await expect(errorBox.getByRole('link', { name: /去配置 AI/ })).toHaveAttribute('href', '/wordbooks/ai');
  await expect(errorBox.getByRole('link', { name: /去学习筛词/ })).toHaveCount(0);
  await expect(errorBox.getByRole('button', { name: /重试/ })).toBeVisible();
  await expect(page.locator('.ai-study-passage')).toHaveCount(0);
  expect(external, '无本地 AI 时不应有浏览器直连外部 AI 请求').toEqual([]);
  const after = await (await request.get('/api/ai-study?bankId=' + bankId)).json();
  expect(after.saved).toBeNull();

  await context.close();
});
