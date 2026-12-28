import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { api, ApiError } from '../api/client';
import type { AccentPalette, Bank, MotionLevel, Settings, User, WordFontScale } from '../api/types';

const WORD_FONT_SCALES: readonly WordFontScale[] = ['standard', 'large', 'xlarge', 'xxlarge'];
const ACCENT_PALETTES: readonly AccentPalette[] = ['valley', 'wuling', 'ember', 'abyss', 'foundation'];
const MOTION_LEVELS: readonly MotionLevel[] = ['off', 'soft', 'standard', 'lively'];
/** CSS Font Loading family name for the account's uploaded font (see styles/settings.css). */
const CUSTOM_FONT_FAMILY = 'eeCustomFont';
const DEFAULT_WORD_FONT_SCALE: WordFontScale = 'standard';
const DEFAULT_ACCENT_PALETTE: AccentPalette = 'valley';
const DEFAULT_MOTION_LEVEL: MotionLevel = 'standard';

interface AuthContextValue {
  user: User | null;
  settings: Settings | null;
  banks: Bank[];
  loading: boolean;
  bootError: string | null;
  login: (username: string, password: string) => Promise<void>;
  register: (username: string, password: string, inviteCode?: string) => Promise<void>;
  logout: () => Promise<void>;
  updateSettings: (patch: Partial<Settings>) => Promise<Settings>;
  uploadFont: (fileName: string, dataBase64: string) => Promise<Settings>;
  deleteFont: () => Promise<Settings>;
  /** Set when the account font exists but could not be loaded; the UI falls back to the default font. */
  fontError: string | null;
  fontLoading: boolean;
  /** Last settings PATCH failure message; cleared on the next update attempt or success. */
  settingsError: string | null;
  reloadFont: () => void;
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function applyTheme(theme: string | undefined | null) {
  document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
}

function normalizeFontScale(value: unknown): WordFontScale {
  return WORD_FONT_SCALES.includes(value as WordFontScale) ? (value as WordFontScale) : DEFAULT_WORD_FONT_SCALE;
}

function normalizeAccentPalette(value: unknown): AccentPalette {
  return ACCENT_PALETTES.includes(value as AccentPalette) ? (value as AccentPalette) : DEFAULT_ACCENT_PALETTE;
}

function normalizeMotionLevel(value: unknown): MotionLevel {
  return MOTION_LEVELS.includes(value as MotionLevel) ? (value as MotionLevel) : DEFAULT_MOTION_LEVEL;
}

/** Old API responses may omit the new appearance fields; always hand the UI complete Settings. */
function normalizeSettings(raw: Settings | null | undefined): Settings | null {
  if (!raw) return null;
  return {
    ...raw,
    wordFontScale: normalizeFontScale(raw.wordFontScale),
    customFont: raw.customFont ?? null,
    accentPalette: normalizeAccentPalette(raw.accentPalette),
    motionLevel: normalizeMotionLevel(raw.motionLevel),
    // Only an explicit false disables the contour backdrop; old rows default to on.
    contourEnabled: raw.contourEnabled !== false,
  };
}

function applyWordFontScale(scale: WordFontScale | undefined | null) {
  document.documentElement.dataset.wordFont = normalizeFontScale(scale);
}

/** theme.css switches palette colors, motion and the contour backdrop from these root attributes. */
function applyAppearanceAttributes(palette: AccentPalette | undefined | null, motion: MotionLevel | undefined | null, contour: boolean | undefined | null) {
  const root = document.documentElement;
  root.dataset.palette = normalizeAccentPalette(palette);
  root.dataset.motion = normalizeMotionLevel(motion);
  root.dataset.contour = contour === false ? 'off' : 'on';
}

/** FontFace needs binary data; Blob.arrayBuffer is missing in some environments (e.g. jsdom). */
function readBlobBytes(blob: Blob): Promise<ArrayBuffer> {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('字体文件读取失败'));
    reader.onload = () => {
      const result = reader.result;
      if (result && typeof (result as ArrayBuffer).byteLength === 'number') resolve(result as ArrayBuffer);
      else reject(new Error('字体文件读取失败'));
    };
    reader.readAsArrayBuffer(blob);
  });
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [banks, setBanks] = useState<Bank[]>([]);
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);
  const [fontError, setFontError] = useState<string | null>(null);
  const [fontLoading, setFontLoading] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [fontReloadTick, setFontReloadTick] = useState(0);
  const fontFaceRef = useRef<FontFace | null>(null);
  const fontRequestRef = useRef(0);
  /** Monotonic counter for settings writes: only the newest in-flight PATCH may commit/rollback. */
  const settingsSeqRef = useRef(0);
  /** Last settings object confirmed by the server (boot / login / last applied PATCH). */
  const lastConfirmedRef = useRef<Settings | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      settingsSeqRef.current += 1;
      fontRequestRef.current += 1;
    };
  }, []);

  /** Detach the account font and fall back to the default font stack. */
  const clearCustomFont = useCallback(() => {
    const face = fontFaceRef.current;
    fontFaceRef.current = null;
    if (face) {
      try { document.fonts.delete(face); } catch { /* environment without FontFaceSet */ }
    }
    document.documentElement.style.removeProperty('--font-word');
  }, []);

  const refresh = useCallback(async () => {
    const seq = settingsSeqRef.current;
    setBootError(null);
    try {
      const data = await api.me();
      if (!mountedRef.current) return;
      const nextSettings = normalizeSettings(data.settings);
      // Avoid clobbering optimistic changes made while /api/auth/me was in flight.
      if (settingsSeqRef.current === seq) {
        lastConfirmedRef.current = nextSettings;
        setSettings(nextSettings);
      }
      setUser(data.user);
      setBanks(data.banks);
      applyTheme(nextSettings?.theme ?? data.settings.theme);
    } catch (e) {
      if (!mountedRef.current) return;
      // 维护模式下 /api/auth/me 对未登录/普通用户返回 503 MAINTENANCE_MODE：
      // 按未登录处理，让 App 展示维护页、RequireAdmin 跳转 /admin/login，而不是误报“无法连接服务”。
      if (e instanceof ApiError && (e.status === 401 || e.code === 'MAINTENANCE_MODE')) {
        settingsSeqRef.current += 1;
        lastConfirmedRef.current = null;
        setUser(null); setSettings(null); setBanks([]);
        setBootError(null);
      } else {
        setBootError(e instanceof Error ? e.message : '无法连接服务器');
      }
    } finally {
      if (mountedRef.current) setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  // Word font scale: always expose data-word-font (including the default standard).
  const wordFontScale = settings?.wordFontScale;
  useEffect(() => { applyWordFontScale(wordFontScale); }, [wordFontScale]);

  // Palette / motion / contour: always present, falling back to valley / standard / on.
  const accentPalette = settings?.accentPalette;
  const motionLevel = settings?.motionLevel;
  const contourEnabled = settings?.contourEnabled;
  useEffect(() => {
    applyAppearanceAttributes(accentPalette, motionLevel, contourEnabled);
  }, [accentPalette, motionLevel, contourEnabled]);

  // Account custom font: fetch once per (user, font metadata), register as FontFace,
  // and expose --font-word for word cards / dictionary / quick lookup / previews.
  const customFontKey = settings?.customFont && user
    ? [user.id, settings.customFont.fileName, settings.customFont.format, settings.customFont.sizeBytes, settings.customFont.updatedAt].join('|')
    : null;

  useEffect(() => {
    const requestId = ++fontRequestRef.current;
    if (!customFontKey) {
      clearCustomFont();
      setFontError(null);
      setFontLoading(false);
      return;
    }
    let cancelled = false;
    setFontError(null);
    setFontLoading(true);
    void (async () => {
      try {
        const blob = await api.getFontFile();
        if (cancelled || requestId !== fontRequestRef.current) return;
        // FontFace takes binary data rather than a Blob; decode the downloaded font once.
        const bytes = await readBlobBytes(blob);
        if (cancelled || requestId !== fontRequestRef.current) return;
        const face = new FontFace(CUSTOM_FONT_FAMILY, bytes);
        await face.load();
        if (cancelled || requestId !== fontRequestRef.current) return;
        const previous = fontFaceRef.current;
        if (previous) {
          try { document.fonts.delete(previous); } catch { /* ignore */ }
        }
        document.fonts.add(face);
        fontFaceRef.current = face;
        document.documentElement.style.setProperty('--font-word', "'" + CUSTOM_FONT_FAMILY + "', var(--font-ui)");
      } catch (e) {
        if (cancelled || requestId !== fontRequestRef.current) return;
        clearCustomFont();
        setFontError(e instanceof Error ? e.message : '自定义字体加载失败');
      } finally {
        if (!cancelled && requestId === fontRequestRef.current) setFontLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, [customFontKey, fontReloadTick, clearCustomFont]);

  const acceptBootstrap = useCallback((data: { user: User; settings: Settings; banks: Bank[] }) => {
    settingsSeqRef.current += 1;
    const nextSettings = normalizeSettings(data.settings);
    lastConfirmedRef.current = nextSettings;
    setUser(data.user); setSettings(nextSettings); setBanks(data.banks);
    setSettingsError(null);
    applyTheme(data.settings.theme);
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    acceptBootstrap(await api.login(username, password));
  }, [acceptBootstrap]);

  const register = useCallback(async (username: string, password: string, inviteCode?: string) => {
    acceptBootstrap(await api.register(username, password, inviteCode));
  }, [acceptBootstrap]);

  const logout = useCallback(async () => {
    settingsSeqRef.current += 1;
    lastConfirmedRef.current = null;
    try { await api.logout(); } finally {
      if (mountedRef.current) {
        setUser(null); setSettings(null); setBanks([]); applyTheme('light');
        applyWordFontScale(DEFAULT_WORD_FONT_SCALE);
        clearCustomFont();
        setFontError(null); setFontLoading(false); setSettingsError(null);
      }
    }
  }, [clearCustomFont]);

  const updateSettings = useCallback(async (patch: Partial<Settings>) => {
    const seq = ++settingsSeqRef.current;
    const rollback = lastConfirmedRef.current;
    setSettingsError(null);
    // Optimistic apply: reflect appearance / settings immediately before the PATCH resolves.
    setSettings((prev) => {
      const base = prev ?? rollback;
      if (!base) return prev;
      return normalizeSettings({ ...base, ...patch }) ?? base;
    });
    if (patch.theme) applyTheme(patch.theme);

    try {
      const data = await api.updateSettings(patch);
      const next = normalizeSettings(data.settings) ?? data.settings;
      if (mountedRef.current && seq === settingsSeqRef.current) {
        lastConfirmedRef.current = next;
        setSettings(next);
        if (patch.theme) applyTheme(next.theme);
      }
      return next;
    } catch (e) {
      if (mountedRef.current && seq === settingsSeqRef.current) {
        // Roll back only if no newer optimistic change superseded this PATCH.
        setSettings(rollback);
        applyTheme(rollback?.theme);
        setSettingsError(e instanceof Error ? e.message : '设置保存失败，已恢复原设置');
      }
      throw e;
    }
  }, []);

  const uploadFont = useCallback(async (fileName: string, dataBase64: string) => {
    const data = await api.uploadFont(fileName, dataBase64);
    const next = normalizeSettings(data.settings) ?? data.settings;
    if (mountedRef.current) {
      lastConfirmedRef.current = next;
      setSettings(next);
      setFontReloadTick((n) => n + 1);
    }
    return next;
  }, []);

  const deleteFont = useCallback(async () => {
    const data = await api.deleteFont();
    const next = normalizeSettings(data.settings) ?? data.settings;
    if (mountedRef.current) {
      lastConfirmedRef.current = next;
      setSettings(next);
      clearCustomFont();
      setFontError(null);
    }
    return next;
  }, [clearCustomFont]);

  const reloadFont = useCallback(() => { setFontReloadTick((n) => n + 1); }, []);

  const value = useMemo<AuthContextValue>(() => ({
    user, settings, banks, loading, bootError, login, register, logout, updateSettings,
    uploadFont, deleteFont, fontError, fontLoading, settingsError, reloadFont, refresh,
  }), [user, settings, banks, loading, bootError, login, register, logout, updateSettings,
    uploadFont, deleteFont, fontError, fontLoading, settingsError, reloadFont, refresh]);

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthContextValue {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error('useAuth must be used inside AuthProvider');
  return ctx;
}

export function RequireAuth() {
  const { user, loading, bootError, refresh } = useAuth();
  const location = useLocation();
  if (loading) return <div className="boot-screen"><div className="eyebrow">// LOADING</div><p>正在载入学习档案…</p></div>;
  if (bootError) {
    return (
      <div className="boot-screen">
        <div className="eyebrow">// CONNECTION FAILED</div>
        <h1>无法连接学习服务</h1>
        <p role="alert">{bootError}</p>
        <button className="btn btn--primary" onClick={() => void refresh()}>重试</button>
      </div>
    );
  }
  if (!user) return <Navigate to="/login" replace state={{ from: location.pathname }} />;
  return <Outlet />;
}
