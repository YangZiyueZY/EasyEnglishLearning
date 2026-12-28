// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, render, screen } from '@testing-library/react';
import { SiteProvider, useSite, DEFAULT_PUBLIC_SITE, SITE_LOAD_TIMEOUT_MS } from '../SiteContext';
import { api } from '../../api/client';
import type { PublicSite } from '../../api/types';

function Probe() {
  const { site, loading, error } = useSite();
  return (
    <div>
      <output data-testid="loading">{String(loading)}</output>
      <output data-testid="name">{site?.siteName ?? 'none'}</output>
      <output data-testid="error">{error ?? ''}</output>
    </div>
  );
}

const CUSTOM_SITE: PublicSite = {
  ...DEFAULT_PUBLIC_SITE,
  siteName: '自定义站点',
  siteSubtitle: '内部版',
  updatedAt: '2026-12-29T00:00:00.000Z',
};

beforeEach(() => {
  vi.useFakeTimers();
  document.title = '易学英语';
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('SiteContext 超时与失败兜底', () => {
  it('/api/site 永久挂起时在 10s 内结束 loading 并落回默认站点配置', async () => {
    vi.spyOn(api, 'getSite').mockReturnValue(new Promise(() => {}));
    render(<SiteProvider><Probe /></SiteProvider>);
    expect(screen.getByTestId('loading').textContent).toBe('true');

    // 7.9s 时仍在等待
    await act(async () => { await vi.advanceTimersByTimeAsync(SITE_LOAD_TIMEOUT_MS - 100); });
    expect(screen.getByTestId('loading').textContent).toBe('true');

    await act(async () => { await vi.advanceTimersByTimeAsync(200); });
    expect(screen.getByTestId('loading').textContent).toBe('false');
    expect(screen.getByTestId('name').textContent).toBe(DEFAULT_PUBLIC_SITE.siteName);
    expect(screen.getByTestId('error').textContent).not.toBe('');
    expect(screen.getByTestId('error').textContent).toContain('超时');
    expect(document.title).toBe(`${DEFAULT_PUBLIC_SITE.siteName} · ${DEFAULT_PUBLIC_SITE.siteSubtitle}`);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('/api/site 请求失败时立即用默认值结束 loading', async () => {
    vi.spyOn(api, 'getSite').mockRejectedValue(new Error('服务不可用'));
    render(<SiteProvider><Probe /></SiteProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByTestId('loading').textContent).toBe('false');
    expect(screen.getByTestId('name').textContent).toBe(DEFAULT_PUBLIC_SITE.siteName);
    expect(screen.getByTestId('error').textContent).toBe('服务不可用');
    expect(vi.getTimerCount()).toBe(0);
  });

  it('/api/site 成功返回时写入真实配置并清理兜底定时器', async () => {
    vi.spyOn(api, 'getSite').mockResolvedValue({ site: CUSTOM_SITE });
    render(<SiteProvider><Probe /></SiteProvider>);
    await act(async () => { await vi.advanceTimersByTimeAsync(0); });
    expect(screen.getByTestId('loading').textContent).toBe('false');
    expect(screen.getByTestId('name').textContent).toBe('自定义站点');
    expect(screen.getByTestId('error').textContent).toBe('');
    expect(document.title).toBe('自定义站点 · 内部版');
    expect(vi.getTimerCount()).toBe(0);
  });
});
