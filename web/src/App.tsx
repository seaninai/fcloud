import { Route, Routes } from 'react-router-dom';
import { LandingPage } from './pages/Landing.js';
import { LoginPage } from './pages/Login.js';
import { RegisterPage } from './pages/Register.js';
import { AppPage } from './pages/AppPage.js';
import { AdminPage } from './pages/Admin.js';
import { SecurityAuditPage } from './pages/SecurityAudit.js';

/**
 * 路由：
 *   /          落地页
 *   /login     登录
 *   /register  邀请码注册
 *   /app       工作台
 *   /admin     管理后台（仅 admin；未登录跳 /login，非管理员显示「没有权限」）
 */
export default function App(): React.JSX.Element {
  return (
    <Routes>
      <Route path="/" element={<LandingPage />} />
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route path="/app" element={<AppPage />} />
      <Route path="/security" element={<SecurityAuditPage />} />
      <Route path="/admin" element={<AdminPage />} />
      <Route path="*" element={<LandingPage />} />
    </Routes>
  );
}
