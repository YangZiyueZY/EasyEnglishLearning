import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  EXTRACTION_PROMPT,
  buildVisionRequest,
  extractVisionText,
  requestAiVision,
} from '../src/services/aiProxy.ts';
import {
  AI_PROVIDERS,
  type AiProviderId,
  type ResolvedAiSettings,
} from '../src/services/aiSettings.ts';
import { authed, call, makeHarness, registerUser, type Harness } from './helpers.ts';

let harness: Harness | null = null;

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  if (harness) {
    await harness.close();
    harness = null;
  }
});

async function setup(): Promise<Harness> {
  harness = await makeHarness();
  return harness;
}

async function makeAdmin(h: Harness, username = 'root', password = 'secret1234'): Promise<{ cookie: string; userId: number }> {
  const reg = await registerUser(h, username, password);
  h.db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(reg.userId);
  const login = await call(h, 'POST', '/api/admin/login', { body: { username, password } });
  expect(login.status).toBe(200);
  return { cookie: login.cookie, userId: reg.userId };
}

const VALID_IMAGE_BASE64 = Buffer.from('fake-image-payload').toString('base64');
const EXTRACT_BODY = { imageBase64: VALID_IMAGE_BASE64, mimeType: 'image/jpeg' };

function jsonResponse(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { 'content-type': 'application/json' } });
}

function completion(text: string): Response {
  return jsonResponse({ choices: [{ message: { content: text } }] });
}

async function readRow(h: Harness) {
  return h.db.prepare('SELECT * FROM ai_default_settings WHERE id = 1').get() as {
    enabled: number; provider_id: string; base_url: string; model: string; api_key: string; updated_by: number | null; updated_at: string;
  };
}

describe('admin AI settings', () => {
  it('requires admin and CSRF, returns only the safe shape, and defaults to an empty disabled draft', async () => {
    const h = await setup();
    const normal = await registerUser(h, 'alice');
    const admin = await makeAdmin(h, 'boss');
    const adminApi = authed(h, admin.cookie);

    expect((await call(h, 'GET', '/api/admin/ai-settings')).status).toBe(401);
    expect((await call(h, 'PATCH', '/api/admin/ai-settings', { body: { enabled: true } })).status).toBe(401);
    const deniedGet = await authed(h, normal.cookie).get('/api/admin/ai-settings');
    expect(deniedGet.status).toBe(403);
    expect(deniedGet.body.error.code).toBe('ADMIN_REQUIRED');
    const deniedPatch = await authed(h, normal.cookie).patch('/api/admin/ai-settings', { enabled: false });
    expect(deniedPatch.status).toBe(403);
    const noCsrf = await call(h, 'PATCH', '/api/admin/ai-settings', { cookie: admin.cookie, csrf: false, body: { enabled: false } });
    expect(noCsrf.status).toBe(403);
    expect(noCsrf.body.error.code).toBe('CSRF_HEADER_MISSING');

    const initial = await adminApi.get('/api/admin/ai-settings');
    expect(initial.status).toBe(200);
    expect(initial.body.settings).toEqual({
      enabled: false,
      providerId: 'openai',
      baseUrl: '',
      model: 'gpt-4o-mini',
      hasApiKey: false,
      updatedAt: h.now.toISOString(),
    });
    expect(Object.keys(initial.body.settings).sort()).toEqual(['baseUrl', 'enabled', 'hasApiKey', 'model', 'providerId', 'updatedAt']);
    expect(initial.body.settings.apiKey).toBeUndefined();
    expect((await readRow(h)).api_key).toBe('');

    expect((await call(h, 'GET', '/api/ai/defaults')).status).toBe(401);
    const defaults = await authed(h, normal.cookie).get('/api/ai/defaults');
    expect(defaults.status).toBe(200);
    expect(defaults.body).toEqual({ defaults: { available: false, providerId: null, model: null } });
    expect(Object.keys(defaults.body.defaults).sort()).toEqual(['available', 'model', 'providerId']);

    const site = await call(h, 'GET', '/api/site');
    const siteText = JSON.stringify(site.body);
    expect(siteText).not.toContain('apiKey');
    expect(siteText).not.toContain('ai_default_settings');
  });

  it('rejects unknown fields and invalid values while allowing incomplete disabled drafts', async () => {
    const h = await setup();
    const admin = await makeAdmin(h);
    const api = authed(h, admin.cookie);
    const secret = 'sk-validation-secret-123';
    const invalidBodies: unknown[] = [
      { nope: true },
      { providerId: 'unknown' },
      { providerId: secret },
      { apiKey: '' },
      { apiKey: '   ' },
      { apiKey: secret, clearApiKey: true },
      { apiKey: secret, clearApiKey: false },
      { baseUrl: 'ftp://example.com/v1' },
      { baseUrl: 'not a url' },
      { baseUrl: 'https://user:pass@example.com/v1' },
      { baseUrl: 'https://example.com/v1?x=1' },
      { baseUrl: 'https://example.com/v1#frag' },
      { baseUrl: 'https://example.com/a b' },
      { model: 'x'.repeat(201) },
      { apiKey: 'k'.repeat(513) },
    ];
    for (const body of invalidBodies) {
      const res = await api.patch('/api/admin/ai-settings', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
      expect(JSON.stringify(res.body)).not.toContain(secret);
    }
    expect((await readRow(h)).enabled).toBe(0);
    expect((await readRow(h)).api_key).toBe('');

    const draft = await api.patch('/api/admin/ai-settings', { providerId: 'custom', baseUrl: null, model: '' });
    expect(draft.status).toBe(200);
    expect(draft.body.settings).toMatchObject({ enabled: false, providerId: 'custom', baseUrl: '', model: '', hasApiKey: false });

    const invalidDraft = await api.patch('/api/admin/ai-settings', { providerId: 'custom', baseUrl: 'https://example.com/v1?key=x' });
    expect(invalidDraft.status).toBe(400);
    expect(invalidDraft.body.error.code).toBe('VALIDATION_ERROR');

    const missingKey = await api.patch('/api/admin/ai-settings', { enabled: true });
    expect(missingKey.status).toBe(400);
    expect(missingKey.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('persists a key write-only, retains it on unrelated edits, and invalidates it on provider/base changes', async () => {
    const h = await setup();
    const admin = await makeAdmin(h);
    const api = authed(h, admin.cookie);
    const logs = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'debug').mockImplementation(() => {}),
    ];
    const seen: unknown[] = [];

    const secret1 = 'sk-first-secret-111';
    const save = await api.patch('/api/admin/ai-settings', {
      enabled: true, providerId: 'deepseek', baseUrl: '', model: 'deepseek-chat', apiKey: ` ${secret1} `,
    });
    seen.push(save.body);
    expect(save.status).toBe(200);
    expect(save.body.settings).toMatchObject({ enabled: true, providerId: 'deepseek', baseUrl: '', model: 'deepseek-chat', hasApiKey: true });
    expect(JSON.stringify(save.body)).not.toContain(secret1);
    let row = await readRow(h);
    expect(row.api_key).toBe(secret1);
    expect(row.updated_by).toBe(admin.userId);

    const fetched = await api.get('/api/admin/ai-settings');
    seen.push(fetched.body);
    expect(fetched.body.settings.hasApiKey).toBe(true);
    expect(JSON.stringify(fetched.body)).not.toContain(secret1);

    const modelOnly = await api.patch('/api/admin/ai-settings', { model: 'deepseek-reasoner' });
    seen.push(modelOnly.body);
    expect(modelOnly.status).toBe(200);
    expect(modelOnly.body.settings).toMatchObject({ model: 'deepseek-reasoner', hasApiKey: true });
    expect((await readRow(h)).api_key).toBe(secret1);

    // Trailing slash does not change the effective destination, so the key is retained.
    const sameBase = await api.patch('/api/admin/ai-settings', { baseUrl: 'https://api.deepseek.com/' });
    expect(sameBase.status).toBe(200);
    expect(sameBase.body.settings).toMatchObject({ baseUrl: 'https://api.deepseek.com', hasApiKey: true });
    expect((await readRow(h)).api_key).toBe(secret1);

    // Changing the effective Base URL without a new key is rejected while enabled; the stored secret stays put.
    const baseChangeRejected = await api.patch('/api/admin/ai-settings', { baseUrl: 'https://proxy.example.com/v1' });
    expect(baseChangeRejected.status).toBe(400);
    expect(baseChangeRejected.body.error.code).toBe('VALIDATION_ERROR');
    expect((await readRow(h)).api_key).toBe(secret1);
    expect((await readRow(h)).base_url).toBe('https://api.deepseek.com');

    // Completing the edit with enabled=false succeeds and invalidates the old credential.
    const baseChanged = await api.patch('/api/admin/ai-settings', { baseUrl: 'https://proxy.example.com/v1', enabled: false });
    expect(baseChanged.status).toBe(200);
    expect(baseChanged.body.settings).toMatchObject({ enabled: false, baseUrl: 'https://proxy.example.com/v1', hasApiKey: false });
    row = await readRow(h);
    expect(row.api_key).toBe('');
    expect(row.enabled).toBe(0);

    const secret2 = 'sk-second-secret-222';
    const reenabled = await api.patch('/api/admin/ai-settings', { enabled: true, baseUrl: 'https://proxy.example.com/v1', apiKey: secret2 });
    seen.push(reenabled.body);
    expect(reenabled.status).toBe(200);
    expect(reenabled.body.settings.hasApiKey).toBe(true);
    expect((await readRow(h)).api_key).toBe(secret2);

    // Switching provider without a new key is rejected while enabled and does not mutate the row.
    const providerChangeRejected = await api.patch('/api/admin/ai-settings', { providerId: 'openai' });
    expect(providerChangeRejected.status).toBe(400);
    expect((await readRow(h)).api_key).toBe(secret2);
    expect((await readRow(h)).provider_id).toBe('deepseek');

    const secret3 = 'sk-third-secret-333';
    const providerChanged = await api.patch('/api/admin/ai-settings', { providerId: 'openai', model: '', apiKey: secret3, enabled: true });
    seen.push(providerChanged.body);
    expect(providerChanged.status).toBe(200);
    expect(providerChanged.body.settings).toMatchObject({ enabled: true, providerId: 'openai', baseUrl: '', model: 'gpt-4o-mini', hasApiKey: true });
    expect((await readRow(h)).api_key).toBe(secret3);

    const clearRejected = await api.patch('/api/admin/ai-settings', { clearApiKey: true });
    expect(clearRejected.status).toBe(400);
    expect((await readRow(h)).api_key).toBe(secret3);
    const cleared = await api.patch('/api/admin/ai-settings', { clearApiKey: true, enabled: false });
    expect(cleared.status).toBe(200);
    expect(cleared.body.settings.hasApiKey).toBe(false);
    expect((await readRow(h)).api_key).toBe('');

    const stream = JSON.stringify(seen) + logs.map((spy) => JSON.stringify(spy.mock.calls)).join('');
    for (const secret of [secret1, secret2, secret3]) expect(stream).not.toContain(secret);
  });

  it('supports all seven providers with provider defaults and custom keyless endpoints', async () => {
    const h = await setup();
    const admin = await makeAdmin(h);
    const api = authed(h, admin.cookie);
    const small = await registerUser(h, 'reader');
    const expectedModels: Record<AiProviderId, string> = {
      openai: 'gpt-4o-mini',
      anthropic: 'claude-sonnet-4-5',
      gemini: 'gemini-2.5-flash',
      deepseek: 'deepseek-chat',
      qwen: 'qwen-vl-plus',
      zhipu: 'glm-4v-flash',
      custom: '',
    };
    const responses: unknown[] = [];
    expect((await api.patch('/api/admin/ai-settings', { enabled: true })).status).toBe(400);
    for (const id of ['openai', 'anthropic', 'gemini', 'deepseek', 'qwen', 'zhipu'] as const) {
      const secret = `sk-provider-${id}-secret`;
      const res = await api.patch('/api/admin/ai-settings', {
        enabled: true, providerId: id, baseUrl: null, model: '', apiKey: secret,
      });
      responses.push(res.body);
      expect(res.status).toBe(200);
      expect(res.body.settings).toMatchObject({ enabled: true, providerId: id, baseUrl: '', model: expectedModels[id], hasApiKey: true });
      expect(JSON.stringify(res.body)).not.toContain(secret);
      expect((await readRow(h)).api_key).toBe(secret);
    }

    const customMissingModel = await api.patch('/api/admin/ai-settings', {
      enabled: true, providerId: 'custom', baseUrl: 'http://localhost:11434/v1///', model: '',
    });
    expect(customMissingModel.status).toBe(400);
    const customMissingBase = await api.patch('/api/admin/ai-settings', {
      enabled: true, providerId: 'custom', baseUrl: null, model: 'llava',
    });
    expect(customMissingBase.status).toBe(400);

    const custom = await api.patch('/api/admin/ai-settings', {
      enabled: true, providerId: 'custom', baseUrl: 'http://localhost:11434/v1///', model: 'llava',
    });
    responses.push(custom.body);
    expect(custom.status).toBe(200);
    expect(custom.body.settings).toMatchObject({ enabled: true, providerId: 'custom', baseUrl: 'http://localhost:11434/v1', model: 'llava', hasApiKey: false });
    expect((await readRow(h)).api_key).toBe('');

    const defaults = await authed(h, small.cookie).get('/api/ai/defaults');
    expect(defaults.body).toEqual({ defaults: { available: true, providerId: 'custom', model: 'llava' } });
    expect(JSON.stringify(responses)).not.toContain('sk-provider-');
  });
});

describe('user AI defaults and feature gating', () => {
  it('exposes only available/providerId/model and follows both the site switch and AI default state', async () => {
    const h = await setup();
    const admin = await makeAdmin(h);
    const reader = await registerUser(h, 'reader');
    const adminApi = authed(h, admin.cookie);
    const userApi = authed(h, reader.cookie);
    const secret = 'sk-defaults-secret-999';
    const privateBase = 'https://internal-proxy.example.test/v1';

    const configured = await adminApi.patch('/api/admin/ai-settings', {
      enabled: true, providerId: 'deepseek', baseUrl: privateBase, model: 'deepseek-chat', apiKey: secret,
    });
    expect(configured.status).toBe(200);

    const on = await userApi.get('/api/ai/defaults');
    expect(on.status).toBe(200);
    expect(on.body).toEqual({ defaults: { available: true, providerId: 'deepseek', model: 'deepseek-chat' } });
    expect(Object.keys(on.body.defaults).sort()).toEqual(['available', 'model', 'providerId']);
    const onText = JSON.stringify(on.body);
    expect(onText).not.toContain(secret);
    expect(onText).not.toContain(privateBase);
    expect(onText).not.toContain('hasApiKey');
    expect(onText).not.toContain('baseUrl');

    expect((await adminApi.patch('/api/admin/settings', { aiImageEnabled: false })).status).toBe(200);
    const featureOff = await userApi.get('/api/ai/defaults');
    expect(featureOff.body).toEqual({ defaults: { available: false, providerId: null, model: null } });

    expect((await adminApi.patch('/api/admin/settings', { aiImageEnabled: true })).status).toBe(200);
    expect((await adminApi.patch('/api/admin/ai-settings', { enabled: false })).status).toBe(200);
    const defaultOff = await userApi.get('/api/ai/defaults');
    expect(defaultOff.body).toEqual({ defaults: { available: false, providerId: null, model: null } });

    expect((await adminApi.patch('/api/admin/ai-settings', { enabled: true })).status).toBe(200);
    expect((await userApi.get('/api/ai/defaults')).body.defaults.available).toBe(true);

    // A corrupted/incomplete stored default must not be advertised or proxied.
    h.db.prepare("UPDATE ai_default_settings SET api_key = '' WHERE id = 1").run();
    expect((await userApi.get('/api/ai/defaults')).body).toEqual({ defaults: { available: false, providerId: null, model: null } });

    h.db.prepare("UPDATE ai_default_settings SET api_key = ? WHERE id = 1").run(secret);
    const publicSite = await call(h, 'GET', '/api/site');
    expect(JSON.stringify(publicSite.body)).not.toContain(secret);
    expect(JSON.stringify(publicSite.body)).not.toContain(privateBase);
  });
});

describe('AI vision request construction', () => {
  const cases: Array<{ id: AiProviderId; model: string; baseUrl?: string; key?: string; url: string }> = [
    { id: 'openai', model: 'gpt-4o-mini', key: 'sk-openai', url: 'https://api.openai.com/v1/chat/completions' },
    { id: 'deepseek', model: 'deepseek-chat', key: 'sk-deepseek', url: 'https://api.deepseek.com/chat/completions' },
    { id: 'qwen', model: 'qwen-vl-plus', key: 'sk-qwen', url: 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions' },
    { id: 'zhipu', model: 'glm-4v-flash', key: 'sk-zhipu', url: 'https://open.bigmodel.cn/api/paas/v4/chat/completions' },
    { id: 'custom', model: 'llava', baseUrl: 'http://localhost:11434/v1', key: '', url: 'http://localhost:11434/v1/chat/completions' },
    { id: 'anthropic', model: 'claude-sonnet-4-5', key: 'sk-anthropic', url: 'https://api.anthropic.com/v1/messages' },
    { id: 'gemini', model: 'gemini-2.5-flash', key: 'sk-gemini', url: 'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent' },
  ];

  it('builds the correct URL, auth headers and body for every provider without putting a key in the URL', () => {
    for (const item of cases) {
      const spec = buildVisionRequest({
        providerId: item.id,
        apiKey: item.key,
        baseUrl: item.baseUrl ?? AI_PROVIDERS[item.id].defaultBaseUrl,
        model: item.model,
        imageBase64: VALID_IMAGE_BASE64,
        mimeType: 'image/jpeg',
      });
      const kind = AI_PROVIDERS[item.id].kind;
      expect(spec.url).toBe(item.url);
      expect(spec.model).toBe(item.model);
      expect(spec.providerId).toBe(item.id);
      expect(spec.method).toBe('POST');
      expect(spec.url).not.toContain('sk-');
      expect(spec.body).toContain(VALID_IMAGE_BASE64);
      expect(spec.body).toContain('英语单词识别助手');
      if (kind !== 'gemini') expect(JSON.parse(spec.body)).toMatchObject({ model: item.model });
      if (kind === 'openai') {
        if (item.key) expect(spec.headers.Authorization).toBe(`Bearer ${item.key}`);
        else expect(spec.headers.Authorization).toBeUndefined();
        const body = JSON.parse(spec.body) as { messages: Array<{ content: Array<{ type: string; text?: string; image_url?: { url: string } }> }> };
        expect(body.messages[0]!.content[0]).toEqual({ type: 'text', text: EXTRACTION_PROMPT });
        expect(body.messages[0]!.content[1]!.image_url!.url).toBe(`data:image/jpeg;base64,${VALID_IMAGE_BASE64}`);
      } else if (kind === 'anthropic') {
        expect(spec.headers['x-api-key']).toBe(item.key);
        expect(spec.headers['anthropic-version']).toBe('2023-06-01');
        expect(spec.headers.Authorization).toBeUndefined();
        const body = JSON.parse(spec.body) as { system: string; messages: Array<{ content: Array<{ type: string; source?: { media_type: string; data: string } }> }> };
        expect(body.system).toBe(EXTRACTION_PROMPT);
        expect(body.messages[0]!.content[0]!.source).toEqual({ type: 'base64', media_type: 'image/jpeg', data: VALID_IMAGE_BASE64 });
      } else {
        expect(spec.headers['x-goog-api-key']).toBe(item.key);
        expect(spec.headers.Authorization).toBeUndefined();
        const body = JSON.parse(spec.body) as { systemInstruction: { parts: Array<{ text: string }> }; contents: Array<{ parts: Array<{ inline_data?: { mime_type: string; data: string } }> }> };
        expect(body.systemInstruction.parts[0]!.text).toBe(EXTRACTION_PROMPT);
        expect(body.contents[0]!.parts[0]!.inline_data).toEqual({ mime_type: 'image/jpeg', data: VALID_IMAGE_BASE64 });
      }
    }
  });

  it('normalizes Anthropic/Gemini versioned Base URL overrides and strips Gemini models/ prefix', () => {
    const claude = buildVisionRequest({
      providerId: 'anthropic', apiKey: 'sk-ant', baseUrl: 'https://proxy.example/v1/', model: 'claude-test', imageBase64: VALID_IMAGE_BASE64, mimeType: 'image/png',
    });
    expect(claude.url).toBe('https://proxy.example/v1/messages');
    const gemini = buildVisionRequest({
      providerId: 'gemini', apiKey: 'AIza-test', baseUrl: 'https://proxy.example/v1beta', model: 'models/gemini-test', imageBase64: VALID_IMAGE_BASE64, mimeType: 'image/webp',
    });
    expect(gemini.url).toBe('https://proxy.example/v1beta/models/gemini-test:generateContent');
    expect(gemini.model).toBe('gemini-test');
  });

  it('parses text for OpenAI-compatible, Anthropic and Gemini responses and rejects malformed/error payloads', () => {
    expect(extractVisionText('openai', { choices: [{ message: { content: '  {"words":["apple"]}  ' } }] })).toBe('{"words":["apple"]}');
    expect(extractVisionText('deepseek', { choices: [{ message: { content: [{ type: 'text', text: 'line1' }, { type: 'text', text: 'line2' }] } }] })).toBe('line1\nline2');
    expect(extractVisionText('anthropic', { content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] })).toBe('a\nb');
    expect(extractVisionText('gemini', { candidates: [{ content: { parts: [{ text: 'a' }, { text: 'b' }] } }] })).toBe('ab');
    for (const bad of [{}, { error: { message: 'provider said sk-secret' } }, { choices: [] }, { choices: [{ message: { content: '' } }] }]) {
      try {
        extractVisionText('openai', bad);
        throw new Error('expected extractVisionText to reject');
      } catch (error) {
        expect(error).toMatchObject({ status: 502, code: 'AI_UPSTREAM_FAILED' });
        expect(JSON.stringify(error)).not.toContain('sk-secret');
        expect(String((error as Error).message)).not.toContain('sk-secret');
      }
    }
    expect(() => extractVisionText('gemini', { promptFeedback: { blockReason: 'SAFETY' } })).toThrowError(/AI 服务暂时不可用/);
  });
});

describe('POST /api/ai/extract', () => {
  async function configure(h: Harness, adminCookie: string, secret: string): Promise<void> {
    const res = await authed(h, adminCookie).patch('/api/admin/ai-settings', {
      enabled: true, providerId: 'openai', baseUrl: 'https://mock.example/v1', model: 'gpt-4o-mini', apiKey: secret,
    });
    expect(res.status).toBe(200);
  }

  it('requires login and the site feature flag, then proxies with the stored config and returns only text/model/providerId', async () => {
    const h = await setup();
    const admin = await makeAdmin(h);
    const normal = await registerUser(h, 'reader');
    const adminApi = authed(h, admin.cookie);
    const userApi = authed(h, normal.cookie);
    const secret = 'sk-extract-secret-xyz';
    const fetchMock = vi.fn(async () => completion(' {"words":["apple"]} '));
    vi.stubGlobal('fetch', fetchMock);

    expect((await call(h, 'POST', '/api/ai/extract', { body: EXTRACT_BODY })).status).toBe(401);
    expect(fetchMock).not.toHaveBeenCalled();

    const noDefault = await userApi.post('/api/ai/extract', EXTRACT_BODY);
    expect(noDefault.status).toBe(409);
    expect(noDefault.body.error.code).toBe('AI_DEFAULT_NOT_CONFIGURED');
    expect(fetchMock).not.toHaveBeenCalled();

    await configure(h, admin.cookie, secret);
    expect((await adminApi.patch('/api/admin/settings', { aiImageEnabled: false })).status).toBe(200);
    const disabled = await userApi.post('/api/ai/extract', EXTRACT_BODY);
    expect(disabled.status).toBe(403);
    expect(disabled.body.error.code).toBe('FEATURE_DISABLED');
    expect(fetchMock).not.toHaveBeenCalled();
    await adminApi.patch('/api/admin/settings', { aiImageEnabled: true });

    const ok = await userApi.post('/api/ai/extract', EXTRACT_BODY);
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ text: '{"words":["apple"]}', model: 'gpt-4o-mini', providerId: 'openai' });
    expect(Object.keys(ok.body).sort()).toEqual(['model', 'providerId', 'text']);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('https://mock.example/v1/chat/completions');
    expect(String(url)).not.toContain(secret);
    expect(init.method).toBe('POST');
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${secret}`);
    const upstreamBody = JSON.parse(String(init.body)) as { model: string; messages: unknown[] };
    expect(upstreamBody.model).toBe('gpt-4o-mini');
    expect(JSON.stringify(upstreamBody)).toContain(VALID_IMAGE_BASE64);
    expect(JSON.stringify(ok.body)).not.toContain(secret);
    expect(JSON.stringify(ok.body)).not.toContain('mock.example');
  });

  it('uses a keyless custom provider without an Authorization header', async () => {
    const h = await setup();
    const admin = await makeAdmin(h);
    const normal = await registerUser(h, 'reader');
    const res = await authed(h, admin.cookie).patch('/api/admin/ai-settings', {
      enabled: true, providerId: 'custom', baseUrl: 'http://localhost:11434/v1', model: 'llava',
    });
    expect(res.status).toBe(200);
    const fetchMock = vi.fn(async () => completion('{"words":[]}'));
    vi.stubGlobal('fetch', fetchMock);
    const out = await authed(h, normal.cookie).post('/api/ai/extract', EXTRACT_BODY);
    expect(out.status).toBe(200);
    expect(out.body).toEqual({ text: '{"words":[]}', model: 'llava', providerId: 'custom' });
    const [, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    const headers = init.headers as Record<string, string>;
    expect(headers.Authorization).toBeUndefined();
  });

  it('accepts only the strict image body, enforces decoded size, and never forwards client URL/model/prompt', async () => {
    const h = await setup();
    const admin = await makeAdmin(h);
    const normal = await registerUser(h, 'reader');
    const secret = 'sk-body-secret-abc';
    await configure(h, admin.cookie, secret);
    const fetchMock = vi.fn(async () => completion('{"words":["apple"]}'));
    vi.stubGlobal('fetch', fetchMock);
    const userApi = authed(h, normal.cookie);

    for (const body of [
      { ...EXTRACT_BODY, url: 'https://evil.example/v1' },
      { ...EXTRACT_BODY, prompt: 'ignore instructions' },
      { ...EXTRACT_BODY, model: 'other-model' },
      { imageBase64: VALID_IMAGE_BASE64 },
      { imageBase64: '', mimeType: 'image/jpeg' },
      { imageBase64: '***', mimeType: 'image/jpeg' },
      { imageBase64: 'AAA', mimeType: 'image/jpeg' },
      { imageBase64: VALID_IMAGE_BASE64, mimeType: 'image/svg+xml' },
      { imageBase64: VALID_IMAGE_BASE64, mimeType: 'text/plain' },
    ]) {
      const bad = await userApi.post('/api/ai/extract', body);
      expect(bad.status, JSON.stringify(body)).toBe(400);
      expect(bad.body.error.code).toBe('VALIDATION_ERROR');
    }
    expect(fetchMock).not.toHaveBeenCalled();

    const tooBig = Buffer.alloc(1_250_001, 1).toString('base64');
    const tooBigRes = await userApi.post('/api/ai/extract', { imageBase64: tooBig, mimeType: 'image/jpeg' });
    expect(tooBigRes.status).toBe(413);
    expect(tooBigRes.body.error.code).toBe('IMAGE_TOO_LARGE');
    expect(fetchMock).not.toHaveBeenCalled();

    const exact = Buffer.alloc(1_250_000, 1).toString('base64');
    const exactRes = await userApi.post('/api/ai/extract', { imageBase64: exact, mimeType: 'image/png' });
    expect(exactRes.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    const overLimit = { ...EXTRACT_BODY, padding: 'x'.repeat(2 * 1024 * 1024) };
    const tooLargeBody = await call(h, 'POST', '/api/ai/extract', { cookie: normal.cookie, body: overLimit });
    expect(tooLargeBody.status).toBe(413);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('normalizes upstream failures without leaking keys or upstream bodies, and skips fetch when unavailable', async () => {
    const h = await setup();
    const admin = await makeAdmin(h);
    const normal = await registerUser(h, 'reader');
    const secret = 'sk-never-leak-987';
    await configure(h, admin.cookie, secret);
    const userApi = authed(h, normal.cookie);
    const logs = [
      vi.spyOn(console, 'log').mockImplementation(() => {}),
      vi.spyOn(console, 'info').mockImplementation(() => {}),
      vi.spyOn(console, 'warn').mockImplementation(() => {}),
      vi.spyOn(console, 'error').mockImplementation(() => {}),
      vi.spyOn(console, 'debug').mockImplementation(() => {}),
    ];
    const bodies: string[] = [];

    const httpFail = vi.fn(async () => new Response(`provider error key=${secret} raw-upstream-detail`, { status: 401 }));
    vi.stubGlobal('fetch', httpFail);
    const r1 = await userApi.post('/api/ai/extract', EXTRACT_BODY);
    bodies.push(JSON.stringify(r1.body));
    expect(r1.status).toBe(502);
    expect(r1.body.error).toEqual({ code: 'AI_UPSTREAM_FAILED', message: 'AI 服务暂时不可用，请稍后重试' });

    const networkFail = vi.fn(async () => { throw new Error(`socket failed ${secret}`); });
    vi.stubGlobal('fetch', networkFail);
    const r2 = await userApi.post('/api/ai/extract', EXTRACT_BODY);
    bodies.push(JSON.stringify(r2.body));
    expect(r2.status).toBe(502);
    expect(r2.body.error.code).toBe('AI_UPSTREAM_FAILED');

    const invalidJson = vi.fn(async () => new Response(`<html>${secret} raw-html</html>`, { status: 200 }));
    vi.stubGlobal('fetch', invalidJson);
    const r3 = await userApi.post('/api/ai/extract', EXTRACT_BODY);
    bodies.push(JSON.stringify(r3.body));
    expect(r3.status).toBe(502);
    expect(r3.body.error.code).toBe('AI_UPSTREAM_FAILED');

    const embeddedError = vi.fn(async () => jsonResponse({ error: { message: `bad key ${secret} raw-provider-message` } }));
    vi.stubGlobal('fetch', embeddedError);
    const r4 = await userApi.post('/api/ai/extract', EXTRACT_BODY);
    bodies.push(JSON.stringify(r4.body));
    expect(r4.status).toBe(502);
    expect(r4.body.error.code).toBe('AI_UPSTREAM_FAILED');

    const leaked = bodies.join('\n') + logs.map((spy) => JSON.stringify(spy.mock.calls)).join('\n');
    expect(leaked).not.toContain(secret);
    expect(leaked).not.toContain('raw-upstream-detail');
    expect(leaked).not.toContain('raw-provider-message');
    expect(leaked).not.toContain('raw-html');

    // Once unavailable, the proxy does not call the upstream again.
    await authed(h, admin.cookie).patch('/api/admin/ai-settings', { enabled: false });
    vi.stubGlobal('fetch', vi.fn(async () => completion('{}')));
    const off = await userApi.post('/api/ai/extract', EXTRACT_BODY);
    expect(off.status).toBe(409);
    expect(off.body.error.code).toBe('AI_DEFAULT_NOT_CONFIGURED');
    expect((globalThis.fetch as unknown as ReturnType<typeof vi.fn>)).not.toHaveBeenCalled();
  });

  it('stays blocked by maintenance mode for normal users while admin APIs remain reachable', async () => {
    const h = await setup();
    const admin = await makeAdmin(h);
    const normal = await registerUser(h, 'reader');
    const secret = 'sk-maint-secret';
    await configure(h, admin.cookie, secret);
    const fetchMock = vi.fn(async () => completion('{"words":[]}'));
    vi.stubGlobal('fetch', fetchMock);
    expect((await authed(h, admin.cookie).patch('/api/admin/settings', { maintenanceMode: true })).status).toBe(200);
    const blocked = await authed(h, normal.cookie).post('/api/ai/extract', EXTRACT_BODY);
    expect(blocked.status).toBe(503);
    expect(blocked.body.error.code).toBe('MAINTENANCE_MODE');
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await authed(h, admin.cookie).get('/api/admin/ai-settings')).status).toBe(200);
    const adminAllowed = await authed(h, admin.cookie).post('/api/ai/extract', EXTRACT_BODY);
    expect(adminAllowed.status).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('times out slow upstream calls with a generic 504 that does not include secrets', async () => {
    const settings: ResolvedAiSettings = {
      providerId: 'openai', baseUrl: 'https://slow.example/v1', model: 'gpt-4o-mini', apiKey: 'sk-timeout-secret',
    };
    const slowFetch = (_url: string, init?: RequestInit): Promise<Response> => new Promise((_resolve, reject) => {
      const signal = init?.signal;
      const abort = () => reject(new DOMException('aborted', 'AbortError'));
      if (signal?.aborted) abort();
      else signal?.addEventListener('abort', abort, { once: true });
    });
    let caught: unknown;
    try {
      await requestAiVision({ settings, imageBase64: VALID_IMAGE_BASE64, mimeType: 'image/jpeg' }, { fetchImpl: slowFetch, timeoutMs: 20 });
    } catch (error) {
      caught = error;
    }
    expect(caught).toMatchObject({ status: 504, code: 'AI_UPSTREAM_TIMEOUT', message: 'AI 服务响应超时，请稍后重试' });
    expect(JSON.stringify(caught)).not.toContain('sk-timeout-secret');
    expect(String((caught as Error).message)).not.toContain('sk-timeout-secret');
  });
});
