// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AuthProvider } from '../../auth/AuthContext';
import { ToastProvider } from '../Toast';
import { WordAudioButton } from '../WordAudioButton';
import { playWordAudio } from '../../lib/audio';
import type { Settings, User } from '../../api/types';

const glyphRender = vi.fn();
vi.mock('../Glyph', () => ({
  Glyph: (props: { name: string; size?: number }) => { glyphRender(props); return <svg data-testid="glyph" />; },
}));
vi.mock('../../lib/audio', () => ({
  playWordAudio: vi.fn(async () => 'audio'),
  PlaybackCancelledError: class PlaybackCancelledError extends Error {},
}));

const USER: User = { id: 1, username: 'learner', timezone: 'Asia/Shanghai', role: 'user' };
const BASE_SETTINGS: Settings = {
  currentBankId: 1, audioSource: 'auto', explainSource: 'auto', accent: 'uk', theme: 'light',
  wordFontScale: 'standard', customFont: null,
  accentPalette: 'valley', motionLevel: 'standard', contourEnabled: true,
};

function fontBlob(): Response {
  return new Response(new Uint8Array([1, 2, 3, 4]), { status: 200, headers: { 'Content-Type': 'font/ttf' } });
}

beforeEach(() => {
  glyphRender.mockClear();
  vi.stubGlobal('FontFace', class { constructor() {} load() { return Promise.resolve(this); } });
  Object.defineProperty(document, 'fonts', {
    configurable: true,
    value: { add: vi.fn(), delete: vi.fn(() => true) },
  });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  document.documentElement.style.removeProperty('--font-word');
});

describe('WordAudioButton 重渲染收敛与契约兼容', () => {
  it('fontLoading 切换时不重渲染内部图标按钮，仍按 settings 选择音源与口音播放', async () => {
    let releaseFont!: () => void;
    const fontGate = new Promise<void>((res) => { releaseFont = res; });
    const settings: Settings = {
      ...BASE_SETTINGS,
      customFont: { fileName: 'F.ttf', format: 'ttf', sizeBytes: 4, updatedAt: '2026-12-29T00:00:00Z' },
    };
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const path = String(input);
      if (path === '/api/auth/me') {
        return new Response(JSON.stringify({ user: USER, settings, banks: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      if (path === '/api/settings/font/file') {
        await fontGate;
        return fontBlob();
      }
      throw new Error('Unexpected fetch ' + path);
    }));

    render(<ToastProvider><AuthProvider><WordAudioButton word="apple" /></AuthProvider></ToastProvider>);
    const btn = await screen.findByRole('button', { name: '播放 apple 的读音' });
    await waitFor(() => expect(glyphRender).toHaveBeenCalled());
    const rendersAfterMount = glyphRender.mock.calls.length;

    // fontLoading flips true -> false while font downloads & registers, plus fontError state clears.
    releaseFont();
    await waitFor(() => expect(document.documentElement.style.getPropertyValue('--font-word')).toContain('eeCustomFont'));
    expect(glyphRender.mock.calls.length).toBe(rendersAfterMount);

    fireEvent.click(btn);
    await waitFor(() => expect(playWordAudio).toHaveBeenCalledWith('apple', { audioSource: 'auto', accent: 'uk' }));
  });
});
