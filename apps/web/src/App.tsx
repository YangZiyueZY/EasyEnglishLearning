import { lazy, Suspense, useEffect, type ReactNode } from 'react';
import { Navigate, Route, Routes, Link, useLocation } from 'react-router-dom';
import { RequireAuth, useAuth } from './auth/AuthContext';
import { useSite } from './site/SiteContext';
import { MainLayout } from './components/MainLayout';
import { LoginPage } from './pages/LoginPage';
import { MaintenancePage } from './pages/MaintenancePage';
import { AdminLoginPage } from './pages/admin/AdminLoginPage';
import { RequireAdmin } from './admin/RequireAdmin';
import { AdminLayout } from './admin/AdminLayout';

// Route-level code splitting keeps the first screen (usually login or /learn)
// from parsing the admin console, wordbook manager and print/AI pages.
const LearnHomePage = lazy(() => import('./pages/LearnHomePage').then((m) => ({ default: m.LearnHomePage })));
const LearnSessionPage = lazy(() => import('./pages/LearnSessionPage').then((m) => ({ default: m.LearnSessionPage })));
const ReviewSessionPage = lazy(() => import('./pages/ReviewSessionPage').then((m) => ({ default: m.ReviewSessionPage })));
const AntiHomePage = lazy(() => import('./pages/AntiHomePage').then((m) => ({ default: m.AntiHomePage })));
const AntiSessionPage = lazy(() => import('./pages/AntiSessionPage').then((m) => ({ default: m.AntiSessionPage })));
const ProfilePage = lazy(() => import('./pages/ProfilePage').then((m) => ({ default: m.ProfilePage })));
const PrintPage = lazy(() => import('./pages/PrintPage').then((m) => ({ default: m.PrintPage })));
const SettingsPage = lazy(() => import('./pages/SettingsPage').then((m) => ({ default: m.SettingsPage })));
const WordbooksPage = lazy(() => import('./pages/WordbooksPage').then((m) => ({ default: m.WordbooksPage })));
const CustomWordbankPage = lazy(() => import('./pages/CustomWordbankPage').then((m) => ({ default: m.CustomWordbankPage })));
const AiSettingsPage = lazy(() => import('./pages/AiSettingsPage').then((m) => ({ default: m.AiSettingsPage })));
const AiStudyPage = lazy(() => import('./pages/AiStudyPage').then((m) => ({ default: m.AiStudyPage })));
const AdminOverviewPage = lazy(() => import('./pages/admin/AdminOverviewPage').then((m) => ({ default: m.AdminOverviewPage })));
const AdminUsersPage = lazy(() => import('./pages/admin/AdminUsersPage').then((m) => ({ default: m.AdminUsersPage })));
const AdminSettingsPage = lazy(() => import('./pages/admin/AdminSettingsPage').then((m) => ({ default: m.AdminSettingsPage })));
const AdminUserProgressPage = lazy(() => import('./pages/admin/AdminUserProgressPage').then((m) => ({ default: m.AdminUserProgressPage })));
const AdminAiSettingsPage = lazy(() => import('./pages/admin/AdminAiSettingsPage').then((m) => ({ default: m.AdminAiSettingsPage })));

function BootFallback({ label = '正在加载页面…' }: { label?: string }) {
  return <div className="boot-screen"><div className="eyebrow">// LOADING</div><p>{label}</p></div>;
}

function InlineFallback() {
  return <div className="route-loading" role="status"><div className="eyebrow">// LOADING</div><p>正在加载页面…</p></div>;
}

function withInlineSuspense(node: ReactNode) {
  return <Suspense fallback={<InlineFallback />}>{node}</Suspense>;
}

function withScreenSuspense(node: ReactNode) {
  return <Suspense fallback={<BootFallback />}>{node}</Suspense>;
}

type IdleWindow = Window & {
  requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
  cancelIdleCallback?: (handle: number) => void;
};

/** Warm the most likely next routes in browser idle time without competing with first paint. */
function prefetchLearnChunks() {
  void import('./pages/LearnHomePage')
    .then(() => import('./pages/LearnSessionPage'))
    .catch(() => { /* ignore offline / transient chunk fetch failures */ });
}

function NotFound() {
  return (
    <div className="boot-screen">
      <div className="eyebrow">// 404</div>
      <h1>这一页不存在的</h1>
      <p>链接可能已经失效，回到学习首页继续。</p>
      <Link to="/learn" className="btn btn--primary">返回学习首页</Link>
    </div>
  );
}

export function App() {
  const location = useLocation();
  const { user, loading: authLoading } = useAuth();
  const { site, loading: siteLoading } = useSite();
  const userId = user?.id;

  useEffect(() => {
    if (!userId) return;
    const w = window as IdleWindow;
    if (typeof w.requestIdleCallback === 'function') {
      const handle = w.requestIdleCallback(prefetchLearnChunks, { timeout: 3000 });
      return () => w.cancelIdleCallback?.(handle);
    }
    const timer = window.setTimeout(prefetchLearnChunks, 1500);
    return () => window.clearTimeout(timer);
  }, [userId]);

  // 站点配置尚未返回时先等待，避免维护模式/注册开关闪烁（SiteProvider 有超时兜底）。
  if (siteLoading && !site) {
    return <BootFallback label="正在读取站点信息…" />;
  }

  const isAdminPath = location.pathname === '/admin' || location.pathname.startsWith('/admin/');
  if (site?.maintenanceMode && !isAdminPath) {
    if (authLoading) {
      return <BootFallback label="正在确认账号权限…" />;
    }
    if (user?.role !== 'admin') {
      return <MaintenancePage site={site} />;
    }
  }

  // Suspense boundaries live around route elements / MainLayout's Outlet so
  // MainLayout and AdminLayout chrome stay mounted across lazy navigations.
  return (
    <Suspense fallback={<BootFallback />}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/admin/login" element={<AdminLoginPage />} />
        <Route element={<RequireAdmin />}>
          <Route element={<AdminLayout />}>
            <Route path="/admin" element={withInlineSuspense(<AdminOverviewPage />)} />
            <Route path="/admin/users" element={withInlineSuspense(<AdminUsersPage />)} />
            <Route path="/admin/users/:userId/progress" element={withInlineSuspense(<AdminUserProgressPage />)} />
            <Route path="/admin/settings" element={withInlineSuspense(<AdminSettingsPage />)} />
            <Route path="/admin/ai" element={withInlineSuspense(<AdminAiSettingsPage />)} />
          </Route>
        </Route>
        <Route element={<RequireAuth />}>
          <Route element={<MainLayout />}>
            <Route path="/learn" element={<LearnHomePage />} />
            <Route path="/anti" element={<AntiHomePage />} />
            <Route path="/profile" element={<ProfilePage />} />
            <Route path="/print" element={<PrintPage />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="/wordbooks" element={<WordbooksPage />} />
            <Route path="/wordbooks/ai" element={<AiSettingsPage />} />
            <Route path="/wordbooks/:bankId" element={<CustomWordbankPage />} />
            <Route path="/ai-study" element={<AiStudyPage />} />
          </Route>
          <Route path="/learn/session/:sessionId" element={withScreenSuspense(<LearnSessionPage />)} />
          <Route path="/review/session/:sessionId" element={withScreenSuspense(<ReviewSessionPage />)} />
          <Route path="/anti/session/:sessionId" element={withScreenSuspense(<AntiSessionPage />)} />
        </Route>
        <Route path="/" element={<Navigate to="/learn" replace />} />
        <Route path="*" element={<NotFound />} />
      </Routes>
    </Suspense>
  );
}
