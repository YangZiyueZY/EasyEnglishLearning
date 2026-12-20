// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { WordbooksPage } from '../WordbooksPage';
import { AuthProvider } from '../../auth/AuthContext';
import { SiteProvider } from '../../site/SiteContext';
import { ToastProvider } from '../../components/Toast';
import { D1_BOOKMARK_HEADER, getD1Bookmark } from '../../api/client';
import type { Bank, WordbookCatalogItem, WordbookListResponse } from '../../api/types';

function json(body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json', ...headers } });
}

const bootstrap = {
  user: { id: 1, username: 'learner', timezone: 'Asia/Shanghai', role: 'user' },
  settings: { currentBankId: 1, audioSource: 'auto', explainSource: 'auto', accent: 'us', theme: 'light' },
  banks: [{ id: 1, slug: 'cet4', title: '四级核心', description: '', wordCount: 100, kind: 'official' }],
};

const site = {
  site: {
    siteName: '易学英语',
    siteSubtitle: '单词背诵系统',
    announcement: '',
    registrationOpen: true,
    inviteRequired: false,
    maintenanceMode: false,
    defaultTheme: 'light',
    features: { customBanks: true, aiImageRecognition: true },
    updatedAt: '2026-12-19T00:00:00.000Z',
  },
};

function catalogItem(overrides: Partial<WordbookCatalogItem> & { slug: string; title: string }): WordbookCatalogItem {
  return {
    description: '',
    sourceBookId: null,
    sortOrder: 0,
    version: '1.0.0',
    zipUrl: '',
    sha256: null,
    fileSize: null,
    wordCount: 100,
    status: 'ready',
    bankId: null,
    downloadedAt: '2026-12-19T00:00:00.000Z',
    lastError: null,
    updateAvailable: false,
    bankWordCount: null,
    ...overrides,
  };
}

function listResponse(catalog: WordbookCatalogItem[]): WordbookListResponse {
  return {
    manifest: { source: 'remote', fetchedAt: '2026-12-19T00:00:00.000Z', stale: false, error: null },
    catalog,
    customBanks: [],
  };
}

function bankFor(item: WordbookCatalogItem): Bank {
  return {
    id: item.bankId ?? 1,
    slug: item.slug,
    title: item.title,
    description: item.description,
    wordCount: item.bankWordCount ?? item.wordCount,
    kind: 'official',
  };
}

interface StubOptions {
  bookmarkList?: string;
  bookmarkRefresh?: string;
  bookmarkSelect?: string;
}

function stubApi(catalog: WordbookCatalogItem[], options: StubOptions = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (url === '/api/auth/me') return json(bootstrap);
    if (url === '/api/site') return json(site);
    if (url === '/api/wordbooks') {
      return json(listResponse(catalog), options.bookmarkList ? { [D1_BOOKMARK_HEADER]: options.bookmarkList } : {});
    }
    if (url === '/api/wordbooks/refresh' && method === 'POST') {
      return json(listResponse(catalog), options.bookmarkRefresh ? { [D1_BOOKMARK_HEADER]: options.bookmarkRefresh } : {});
    }
    if (url.startsWith('/api/wordbooks/catalog/') && url.endsWith('/select') && method === 'POST') {
      const slug = decodeURIComponent(url.slice('/api/wordbooks/catalog/'.length, -'/select'.length));
      const item = catalog.find((candidate) => candidate.slug === slug);
      if (!item) throw new Error(`unknown catalog slug: ${slug}`);
      return json(
        { bank: bankFor(item), catalog: item },
        options.bookmarkSelect ? { [D1_BOOKMARK_HEADER]: options.bookmarkSelect } : {},
      );
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

function renderPage() {
  return render(
    <MemoryRouter>
      <ToastProvider>
        <SiteProvider>
          <AuthProvider>
            <WordbooksPage />
          </AuthProvider>
        </SiteProvider>
      </ToastProvider>
    </MemoryRouter>,
  );
}

function cardFor(title: string): HTMLElement {
  const heading = screen.getByText(title, { selector: 'h3' });
  const article = heading.closest('article');
  if (!article) throw new Error(`card not found for ${title}`);
  return article;
}

function buttonIn(title: string, name: string): HTMLButtonElement {
  return within(cardFor(title)).getByRole('button', { name }) as HTMLButtonElement;
}

function headerOf(call: unknown[], name: string): string | null {
  return new Headers(((call[1] ?? {}) as RequestInit).headers).get(name);
}

const FIND = { timeout: 15000 };
const TEST_TIMEOUT = 30000;

beforeEach(() => {
  window.sessionStorage.clear();
  vi.restoreAllMocks();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.sessionStorage.clear();
});

describe('WordbooksPage 异步词库语义', () => {
  it('按实际 catalog 状态显示，后台更新不阻塞选择，且不出现同步下载/更新按钮', async () => {
    const catalog = [
      catalogItem({ slug: 'cet4', title: '四级核心', bankId: 1, bankWordCount: 100 }),
      catalogItem({ slug: 'ielts', title: '雅思核心', bankId: 2, status: 'downloading', updateAvailable: true, version: '2.0.0', bankWordCount: 100 }),
      catalogItem({ slug: 'toefl', title: '托福核心', bankId: 3, bankWordCount: 100 }),
      catalogItem({ slug: 'nce', title: '新概念核心', bankId: 4, updateAvailable: true, version: '2.0.0', bankWordCount: 100 }),
      catalogItem({ slug: 'kaoyan', title: '考研核心', status: 'idle', bankId: null }),
      catalogItem({ slug: 'gre', title: 'GRE核心', status: 'failed', bankId: null, lastError: 'SHA-256 校验失败' }),
    ];
    stubApi(catalog);
    renderPage();

    await screen.findByText('四级核心', { selector: 'h3' }, FIND);
    expect(screen.queryByText('更新并使用')).toBeNull();
    expect(screen.queryByText('下载并使用')).toBeNull();

    expect(buttonIn('四级核心', '当前使用中').disabled).toBe(true);

    const ieltsCard = cardFor('雅思核心');
    expect(within(ieltsCard).getByText('后台更新中')).toBeTruthy();
    expect(within(ieltsCard).getByText('新版本导入中')).toBeTruthy();
    expect(within(ieltsCard).getByText('后台正在导入新版本，旧版本仍可使用，不影响选择词库。')).toBeTruthy();
    const ieltsButton = buttonIn('雅思核心', '设为当前');
    expect(ieltsButton.disabled).toBe(false);

    const nceCard = cardFor('新概念核心');
    expect(within(nceCard).getByText('有新版本')).toBeTruthy();
    expect(within(nceCard).getByText('新版本已发布，将由后台按计划导入；当前版本仍可使用。')).toBeTruthy();
    expect(buttonIn('新概念核心', '设为当前').disabled).toBe(false);

    // 默认“已就绪”范围只展示有可用 bank 的词库，未导入的待后台处理。
    expect(screen.queryByText('考研核心', { selector: 'h3' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: '全部' }));
    await screen.findByText('考研核心', { selector: 'h3' }, FIND);
    expect(buttonIn('考研核心', '等待后台导入').disabled).toBe(true);
    expect(buttonIn('GRE核心', '暂不可用').disabled).toBe(true);
    expect(within(cardFor('GRE核心')).getByText('SHA-256 校验失败')).toBeTruthy();
  }, TEST_TIMEOUT);

  it('检查更新只调用 POST /api/wordbooks/refresh 并提示后台异步处理', async () => {
    const catalog = [catalogItem({ slug: 'cet4', title: '四级核心', bankId: 1, bankWordCount: 100 })];
    const fetchMock = stubApi(catalog, { bookmarkList: 'bm-list', bookmarkRefresh: 'bm-refresh' });
    renderPage();

    await screen.findByText('四级核心', { selector: 'h3' }, FIND);
    fireEvent.click(screen.getByRole('button', { name: '检查更新' }));

    await screen.findByText('已检查更新，目录已校准；新版本将由后台按计划导入', undefined, FIND);
    expect(screen.queryByText('词库清单已刷新')).toBeNull();

    const refreshCall = fetchMock.mock.calls.find((call) => String(call[0]) === '/api/wordbooks/refresh') as unknown[] | undefined;
    expect(refreshCall).toBeTruthy();
    expect(((refreshCall![1] ?? {}) as RequestInit).method).toBe('POST');
    expect(headerOf(refreshCall!, 'X-Requested-With')).toBe('easily-english');
    expect(headerOf(refreshCall!, D1_BOOKMARK_HEADER)).toBe('bm-list');
    expect(getD1Bookmark()).toBe('bm-refresh');
  }, TEST_TIMEOUT);

  it('后台更新中的已就绪词库可直接设为当前，选择请求不等待导入', async () => {
    const catalog = [
      catalogItem({ slug: 'cet4', title: '四级核心', bankId: 1, bankWordCount: 100 }),
      catalogItem({ slug: 'ielts', title: '雅思核心', bankId: 2, status: 'downloading', updateAvailable: true, version: '2.0.0', bankWordCount: 100 }),
    ];
    const fetchMock = stubApi(catalog, { bookmarkList: 'bm-list', bookmarkSelect: 'bm-select' });
    renderPage();

    await screen.findByText('雅思核心', { selector: 'h3' }, FIND);
    fireEvent.click(buttonIn('雅思核心', '设为当前'));

    await screen.findByText('已启用官方词库「雅思核心」；新版本将由后台继续导入', undefined, FIND);
    const selectCall = fetchMock.mock.calls.find((call) => String(call[0]) === '/api/wordbooks/catalog/ielts/select') as unknown[] | undefined;
    expect(selectCall).toBeTruthy();
    expect(((selectCall![1] ?? {}) as RequestInit).method).toBe('POST');
    expect(headerOf(selectCall!, 'X-Requested-With')).toBe('easily-english');
    expect(headerOf(selectCall!, D1_BOOKMARK_HEADER)).toBe('bm-list');
    expect(fetchMock.mock.calls.some((call) => String(call[0]) === '/api/wordbooks/refresh')).toBe(false);

    // select 响应里的 bookmark 会透明传给紧随其后的 /api/auth/me 与 /api/wordbooks。
    await waitFor(() => {
      expect(fetchMock.mock.calls.some((call) => String(call[0]) === '/api/wordbooks' && headerOf(call, D1_BOOKMARK_HEADER) === 'bm-select')).toBe(true);
    }, FIND);
  }, TEST_TIMEOUT);
});
