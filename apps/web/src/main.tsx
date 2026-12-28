import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router-dom';
import './styles/app.css';
import './styles/refine.css';
import './styles/wordbooks.css';
import './styles/controls.css';
import './styles/admin.css';
import './styles/learning.css';
import './styles/lookup.css';
import './styles/settings.css';
import './styles/theme.css';
import './styles/ai-study.css';
import { App } from './App';
import { AuthProvider } from './auth/AuthContext';
import { ToastProvider } from './components/Toast';
import { SiteProvider } from './site/SiteContext';

const root = document.getElementById('root');
if (!root) throw new Error('Root element missing');

// Pause decorative CSS animations while the tab is backgrounded (theme.css reads data-page-hidden).
function syncPageVisibility() {
  document.documentElement.dataset.pageHidden = document.hidden ? 'true' : 'false';
}
document.addEventListener('visibilitychange', syncPageVisibility);
syncPageVisibility();

createRoot(root).render(
  <StrictMode>
    <BrowserRouter>
      <ToastProvider>
        <SiteProvider>
          <AuthProvider>
            <App />
          </AuthProvider>
        </SiteProvider>
      </ToastProvider>
    </BrowserRouter>
  </StrictMode>,
);
