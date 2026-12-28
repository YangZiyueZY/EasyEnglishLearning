// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { PrintPage } from '../PrintPage';
import { AuthProvider } from '../../auth/AuthContext';
import { ToastProvider } from '../../components/Toast';
import { api } from '../../api/client';
import type { PrintWord, Settings, User } from '../../api/types';

vi.mock('../../api/client', async () => {
  const actual = await vi.importActual<typeof import('../../api/client')>('../../api/client');
  return {
    ...actual,
    api: {
      ...actual.api,
      me: vi.fn(),
      getHome: vi.fn(),
      getDailyWords: vi.fn(),
      updateSettings: vi.fn(),
      downloadPdf: vi.fn(),
    },
  };
});

const USER: User = { id: 7, username: 'learner', timezone: 'Asia/Shanghai', role: 'user' };
const SETTINGS: Settings = {
  currentBankId: 1, audioSource: 'auto', explainSource: 'auto', accent: 'us', theme: 'light',
  wordFontScale: 'standard', customFont: null, accentPalette: 'valley', motionLevel: 'standard', contourEnabled: true,
};
const BANK = { id: 1, slug: 'cet4', title: '四级核心', description: '', wordCount: 5000, kind: 'official' as const };

function makeWords(count: number): PrintWord[] {
  return Array.from({ length: count }, (_, i) => ({
    id: i + 1,
    headword: 'word' + (i + 1),
    phoneticUs: 'həˈbɪtʃuəl',
    phoneticUk: i === 0 ? 'həˈbɪtʃʊəl' : 'həˈbɪtʃuəl',
    meaningZh: '释义 ' + (i + 1),
    pos: 'n',
  }));
}

async function renderPrint(words: PrintWord[], search = 'date=2026-12-27&ipa=1') {
  vi.mocked(api.me).mockResolvedValue({ user: USER, settings: SETTINGS, banks: [BANK] });
  vi.mocked(api.getHome).mockResolvedValue({ today: '2026-12-27', bank: BANK } as never);
  vi.mocked(api.getDailyWords).mockResolvedValue({ bank: BANK, date: '2026-12-27', count: words.length, words } as never);
  render(
    <MemoryRouter initialEntries={['/print?' + search]}>
      <ToastProvider><AuthProvider><PrintPage /></AuthProvider></ToastProvider>
    </MemoryRouter>,
  );
  await waitFor(() => expect(document.querySelectorAll('.print-sheet').length).toBeGreaterThan(0));
  return [...document.querySelectorAll('.print-sheet')];
}

beforeEach(() => { vi.restoreAllMocks(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('PrintPage 两列 × 8 行预览', () => {
  it('文案为每行 2 组、每页 16 组 / 80 词', async () => {
    await renderPrint(makeWords(7));
    expect(screen.getByText(/每行 2 组 × 每组 5 词，左英文右中文；每页最多 16 组 \/ 80 词/)).toBeTruthy();
    expect(screen.getByText(/1 页，共 7 个单词/)).toBeTruthy();
    expect(document.querySelectorAll('.print-sheet')).toHaveLength(1);
    expect(document.querySelectorAll('.print-group')).toHaveLength(2);
    expect(document.querySelectorAll('.print-row:not(.print-row--blank)')).toHaveLength(7);
  });

  it('80 词/页分页：81 词为 16+1 组两页，组内固定 5 行且末页保留空行', async () => {
    const sheets = await renderPrint(makeWords(81));
    expect(sheets).toHaveLength(2);
    expect(sheets[0]!.querySelectorAll('.print-group')).toHaveLength(16);
    expect(sheets[1]!.querySelectorAll('.print-group')).toHaveLength(1);
    expect(sheets[0]!.querySelectorAll('.print-row:not(.print-row--blank)')).toHaveLength(80);
    expect(sheets[1]!.querySelectorAll('.print-row:not(.print-row--blank)')).toHaveLength(1);
    expect(sheets[1]!.querySelectorAll('.print-row')).toHaveLength(5);
    expect(sheets[1]!.querySelectorAll('.print-row--blank')).toHaveLength(4);
    expect(screen.getByText(/2 页，共 81 个单词/)).toBeTruthy();
    expect(screen.getByLabelText('打印预览：第 2 页')).toBeTruthy();
    expect(sheets[0]!.querySelector('.print-group')!.getAttribute('aria-label')).toBe('第 1 组');
    expect(sheets[1]!.querySelector('.print-group')!.getAttribute('aria-label')).toBe('第 17 组');
  });

  it('音标只显示所选口音：默认英音，可切换美音，关闭音标时禁用但保留口音', async () => {
    await renderPrint(makeWords(2));
    const ipas = () => [...document.querySelectorAll('.print-ipa')].map((el) => el.textContent);
    expect(ipas()).toEqual(['UK /həˈbɪtʃʊəl/', 'UK /həˈbɪtʃuəl/']);
    expect(screen.getByText('含音标 · 英音')).toBeTruthy();
    const uk = document.querySelector<HTMLInputElement>('input[name="print-accent"][value="uk"]')!;
    const us = document.querySelector<HTMLInputElement>('input[name="print-accent"][value="us"]')!;
    expect(uk.checked).toBe(true);
    expect(us.checked).toBe(false);

    fireEvent.click(screen.getByRole('radio', { name: /美音/ }));
    await waitFor(() => expect(ipas()).toEqual(['US /həˈbɪtʃuəl/', 'US /həˈbɪtʃuəl/']));
    expect(screen.getByText('含音标 · 美音')).toBeTruthy();
    expect(document.querySelector<HTMLInputElement>('input[name="print-accent"][value="us"]')!.checked).toBe(true);

    const ipaCheckbox = document.querySelector<HTMLInputElement>('.print-controls input[type=checkbox]')!;
    fireEvent.click(ipaCheckbox);
    await waitFor(() => expect(document.querySelectorAll('.print-ipa')).toHaveLength(0));
    const disabledRadios = [...document.querySelectorAll<HTMLInputElement>('input[name="print-accent"]')];
    expect(disabledRadios.every((radio) => radio.disabled)).toBe(true);
    // 关闭音标不会丢失已选口音，重新打开后恢复美音。
    expect(disabledRadios.find((radio) => radio.value === 'us')!.checked).toBe(true);

    fireEvent.click(ipaCheckbox);
    await waitFor(() => expect(ipas()).toEqual(['US /həˈbɪtʃuəl/', 'US /həˈbɪtʃuəl/']));
    expect(document.querySelector<HTMLInputElement>('input[name="print-accent"][value="us"]')!.checked).toBe(true);
  });

  it('URL accent=us 初始化为美音，缺失时默认英音', async () => {
    await renderPrint(makeWords(1), 'date=2026-12-27&ipa=1&accent=us');
    expect([...document.querySelectorAll('.print-ipa')].map((el) => el.textContent)).toEqual(['US /həˈbɪtʃuəl/']);
    expect(document.querySelector<HTMLInputElement>('input[name="print-accent"][value="us"]')!.checked).toBe(true);
  });
});

describe('PrintPage PDF 导出队列与打印兜底', () => {
  it('PDF_BUSY / HTTP 429 提示排队重试且不触发 window.print，2000ms 后回收 ObjectURL', async () => {
    vi.mocked(api.me).mockResolvedValue({ user: USER, settings: SETTINGS, banks: [BANK] } as never);
    vi.mocked(api.getHome).mockResolvedValue({ today: '2026-12-27', bank: BANK } as never);
    vi.mocked(api.getDailyWords).mockResolvedValue({ bank: BANK, date: '2026-12-27', count: 2, words: makeWords(2) } as never);
    const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});
    const revokeSpy = vi.fn();
    Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeSpy });
    Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:mock-pdf') });
    
    const clickSpy = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      vi.mocked(api.downloadPdf).mockRejectedValueOnce(new (await import('../../api/client')).ApiError(429, 'PDF_BUSY', 'busy'));
      const { unmount } = render(
        <MemoryRouter initialEntries={['/print?date=2026-12-27&ipa=1']}>
          <ToastProvider><AuthProvider><PrintPage /></AuthProvider></ToastProvider>
        </MemoryRouter>,
      );
      const btn = await screen.findByRole('button', { name: /导出 PDF/ });
      await waitFor(() => expect((btn as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(btn);
      expect(await screen.findByText('PDF 正在排队生成，请稍后重试')).toBeTruthy();
      expect(printSpy).not.toHaveBeenCalled();
      cleanup();
      void unmount;

      // PDF_UNAVAILABLE 走浏览器打印兜底（300ms 定时器），成功导出 2000ms 回收 URL
      vi.mocked(api.downloadPdf).mockRejectedValueOnce(new (await import('../../api/client')).ApiError(503, 'PDF_UNAVAILABLE', 'unavailable'));
      const { unmount: unmount2 } = render(
        <MemoryRouter initialEntries={['/print?date=2026-12-27&ipa=1']}>
          <ToastProvider><AuthProvider><PrintPage /></AuthProvider></ToastProvider>
        </MemoryRouter>,
      );
      const btn2 = await screen.findByRole('button', { name: /导出 PDF/ });
      await waitFor(() => expect((btn2 as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(btn2);
      await new Promise((r) => setTimeout(r, 400));
      expect(printSpy).toHaveBeenCalledTimes(1);
      unmount2();
      printSpy.mockClear();

      vi.mocked(api.downloadPdf).mockResolvedValueOnce(new Blob(['%PDF-1.4'], { type: 'application/pdf' }));
      const { unmount: unmount3 } = render(
        <MemoryRouter initialEntries={['/print?date=2026-12-27&ipa=1']}>
          <ToastProvider><AuthProvider><PrintPage /></AuthProvider></ToastProvider>
        </MemoryRouter>,
      );
      const btn3 = await screen.findByRole('button', { name: /导出 PDF/ });
      await waitFor(() => expect((btn3 as HTMLButtonElement).disabled).toBe(false));
      fireEvent.click(btn3);
      await screen.findByText('PDF 已生成并开始下载');
      expect(revokeSpy).not.toHaveBeenCalled();
      await new Promise((r) => setTimeout(r, 2100));
      expect(revokeSpy).toHaveBeenCalledWith('blob:mock-pdf');
      unmount3();
      void clickSpy;
    } finally {
      printSpy.mockRestore();
      revokeSpy.mockRestore();
    }
  }, 15000);

  it('卸载时 clear 未触发的 window.print 兜底 timer 并立即 revoke PDF URL', async () => {
    try {
      vi.mocked(api.me).mockResolvedValue({ user: USER, settings: SETTINGS, banks: [BANK] } as never);
      vi.mocked(api.getHome).mockResolvedValue({ today: '2026-12-27', bank: BANK } as never);
      vi.mocked(api.getDailyWords).mockResolvedValue({ bank: BANK, date: '2026-12-27', count: 1, words: makeWords(1) } as never);
      const printSpy = vi.spyOn(window, 'print').mockImplementation(() => {});
      const revokeSpy = vi.fn();
      Object.defineProperty(URL, 'revokeObjectURL', { configurable: true, value: revokeSpy });
      Object.defineProperty(URL, 'createObjectURL', { configurable: true, value: vi.fn(() => 'blob:unmount-pdf') });
      
      vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
      vi.mocked(api.downloadPdf).mockResolvedValueOnce(new Blob(['pdf'], { type: 'application/pdf' }));
      render(
        <MemoryRouter initialEntries={['/print?date=2026-12-27&ipa=1']}>
          <ToastProvider><AuthProvider><PrintPage /></AuthProvider></ToastProvider>
        </MemoryRouter>,
      );
      const btn = await screen.findByRole('button', { name: /导出 PDF/ }) as HTMLButtonElement;
      await waitFor(() => expect(btn.disabled).toBe(false));
      vi.useFakeTimers();
      fireEvent.click(btn);
      await vi.advanceTimersByTimeAsync(20);
      expect(revokeSpy).not.toHaveBeenCalled();
      cleanup();
      await vi.advanceTimersByTimeAsync(5000);
      expect(revokeSpy).toHaveBeenCalledWith('blob:unmount-pdf');
      expect(printSpy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
