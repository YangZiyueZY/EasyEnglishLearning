import { Navigate, Route, Routes, Link, useLocation } from 'react-router-dom';
import { RequireAuth, useAuth } from './auth/AuthContext';
import { useSite } from './site/SiteContext';
import { MainLayout } from './components/MainLayout';
import { LoginPage } from './pages/LoginPage';
import { LearnHomePage } from './pages/LearnHomePage';
import { LearnSessionPage } from './pages/LearnSessionPage';
import { ReviewSessionPage } from './pages/ReviewSessionPage';
import { AntiHomePage } from './pages/AntiHomePage';
import { AntiSessionPage } from './pages/AntiSessionPage';
import { ProfilePage } from './pages/ProfilePage';
import { PrintPage } from './pages/PrintPage';
import { SettingsPage } from './pages/SettingsPage';
import { WordbooksPage } from './pages/WordbooksPage';
import { CustomWordbankPage } from './pages/CustomWordbankPage';
import { AiSettingsPage } from './pages/AiSettingsPage';
import { MaintenancePage } from './pages/MaintenancePage';
import { AdminLoginPage } from './pages/admin/AdminLoginPage';
import { AdminOverviewPage } from './pages/admin/AdminOverviewPage';
import { AdminUsersPage } from './pages/admin/AdminUsersPage';
import { AdminSettingsPage } from './pages/admin/AdminSettingsPage';
import { AdminUserProgressPage } from './pages/admin/AdminUserProgressPage';
import { AdminAiSettingsPage } from './pages/admin/AdminAiSettingsPage';
import { RequireAdmin } from './admin/RequireAdmin';
import { AdminLayout } from './admin/AdminLayout';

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

  // 站点配置尚未返回时先等待，避免维护模式/注册开关闪烁。
  if (siteLoading && !site) {
    return <div className="boot-screen"><div className="eyebrow">// LOADING</div><p>正在读取站点信息…</p></div>;
  }

  const isAdminPath = location.pathname === '/admin' || location.pathname.startsWith('/admin/');
  if (site?.maintenanceMode && !isAdminPath) {
    if (authLoading) {
      return <div className="boot-screen"><div className="eyebrow">// LOADING</div><p>正在确认账号权限…</p></div>;
    }
    if (user?.role !== 'admin') {
      return <MaintenancePage site={site} />;
    }
  }

  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/admin/login" element={<AdminLoginPage />} />
      <Route element={<RequireAdmin />}>
        <Route element={<AdminLayout />}>
          <Route path="/admin" element={<AdminOverviewPage />} />
          <Route path="/admin/users" element={<AdminUsersPage />} />
          <Route path="/admin/users/:userId/progress" element={<AdminUserProgressPage />} />
          <Route path="/admin/settings" element={<AdminSettingsPage />} />
          <Route path="/admin/ai" element={<AdminAiSettingsPage />} />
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
        </Route>
        <Route path="/learn/session/:sessionId" element={<LearnSessionPage />} />
        <Route path="/review/session/:sessionId" element={<ReviewSessionPage />} />
        <Route path="/anti/session/:sessionId" element={<AntiSessionPage />} />
      </Route>
      <Route path="/" element={<Navigate to="/learn" replace />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}
