import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { api } from '../api/client';
import type { PublicSite } from '../api/types';

/** 站点接口不可用时的兜底值：维持主站可用，不误触发维护模式。 */
export const DEFAULT_PUBLIC_SITE: PublicSite = {
  siteName: '易学英语',
  siteSubtitle: '单词背诵系统',
  announcement: '',
  registrationOpen: true,
  inviteRequired: false,
  maintenanceMode: false,
  defaultTheme: 'light',
  features: { customBanks: true, aiImageRecognition: true },
  updatedAt: '',
};

interface SiteContextValue {
  site: PublicSite | null;
  loading: boolean;
  error: string | null;
  refresh: () => Promise<void>;
}

// 默认值让未包 SiteProvider 的单元测试/独立组件渲染仍可工作（按默认开启处理）。
const SiteContext = createContext<SiteContextValue>({
  site: null,
  loading: false,
  error: null,
  refresh: async () => {},
});

export function SiteProvider({ children }: { children: ReactNode }) {
  const [site, setSite] = useState<PublicSite | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    setError(null);
    try {
      const data = await api.getSite();
      setSite(data.site);
    } catch (e) {
      setError(e instanceof Error ? e.message : '无法读取站点配置');
      setSite((prev) => prev ?? DEFAULT_PUBLIC_SITE);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { void refresh(); }, [refresh]);

  useEffect(() => {
    if (!site) return;
    const name = site.siteName || DEFAULT_PUBLIC_SITE.siteName;
    const subtitle = site.siteSubtitle?.trim();
    document.title = subtitle ? `${name} · ${subtitle}` : name;
  }, [site]);

  const value = useMemo<SiteContextValue>(() => ({ site, loading, error, refresh }), [site, loading, error, refresh]);
  return <SiteContext.Provider value={value}>{children}</SiteContext.Provider>;
}

export function useSite(): SiteContextValue {
  return useContext(SiteContext);
}