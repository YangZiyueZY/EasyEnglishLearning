import { Navigate, Route, Routes, Link } from 'react-router-dom';
import { RequireAuth } from './auth/AuthContext';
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
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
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
