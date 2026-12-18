import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { api, ApiError } from '../api/client';
import type { Bank, Settings, User } from '../api/types';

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
  refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthContextValue | null>(null);

function applyTheme(theme: string | undefined | null) {
  document.documentElement.dataset.theme = theme === 'dark' ? 'dark' : 'light';
}

export function AuthProvider({ children }: { children: ReactNode }) {
  const [user, setUser] = useState<User | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [banks, setBanks] = useState<Bank[]>([]);
  const [loading, setLoading] = useState(true);
  const [bootError, setBootError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setBootError(null);
    try {
      const data = await api.me();
      setUser(data.user);
      setSettings(data.settings);
      setBanks(data.banks);
      applyTheme(data.settings.theme);
    } catch (e) {
      // 维护模式下 /api/auth/me 对未登录/普通用户返回 503 MAINTENANCE_MODE：
      // 按未登录处理，让 App 展示维护页、RequireAdmin 跳转 /admin/login，而不是误报“无法连接服务”。
      if (e instanceof ApiError && (e.status === 401 || e.code === 'MAINTENANCE_MODE')) {
        setUser(null); setSettings(null); setBanks([]);
        setBootError(null);
      } else {
        setBootError(e instanceof Error ? e.message : '无法连接服务器');
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  const acceptBootstrap = useCallback((data: { user: User; settings: Settings; banks: Bank[] }) => {
    setUser(data.user); setSettings(data.settings); setBanks(data.banks);
    applyTheme(data.settings.theme);
  }, []);

  const login = useCallback(async (username: string, password: string) => {
    acceptBootstrap(await api.login(username, password));
  }, [acceptBootstrap]);

  const register = useCallback(async (username: string, password: string, inviteCode?: string) => {
    acceptBootstrap(await api.register(username, password, inviteCode));
  }, [acceptBootstrap]);

  const logout = useCallback(async () => {
    try { await api.logout(); } finally {
      setUser(null); setSettings(null); setBanks([]); applyTheme('light');
    }
  }, []);

  const updateSettings = useCallback(async (patch: Partial<Settings>) => {
    const data = await api.updateSettings(patch);
    setSettings(data.settings);
    if (patch.theme) applyTheme(data.settings.theme);
    return data.settings;
  }, []);

  const value = useMemo<AuthContextValue>(() => ({
    user, settings, banks, loading, bootError, login, register, logout, updateSettings, refresh,
  }), [user, settings, banks, loading, bootError, login, register, logout, updateSettings, refresh]);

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
