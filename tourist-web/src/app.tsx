/**
 * Route table.
 *
 * `/chat`, `/quote`, `/pay` and `/trip` are the five pages of the brief; `/` is Home. Trip-less
 * states stay on those URLs (empty states, not redirects). Every shell route except
 * `/login`, `/register`, and `/verify-email` requires an account session.
 */
import { Route, Routes } from 'react-router';
import { GuestRoute, ProtectedRoute } from './components/auth-route-guards';
import { AppShell } from './components/app-shell';
import { AboutPage } from './pages/about';
import { ChatPage } from './pages/chat';
import { DashboardPage } from './pages/dashboard';
import { LoginPage } from './pages/login';
import { MyTripPage } from './pages/my-trip';
import { NotFoundPage } from './pages/not-found';
import { PayPage } from './pages/pay';
import { QuotePage } from './pages/quote';
import { RegisterPage } from './pages/register';
import { VerifyEmailPage } from './pages/verify-email';

export function AppRoutes() {
  return (
    <Routes>
      <Route path="about" element={<AboutPage />} />
      <Route element={<AppShell />}>
        <Route element={<GuestRoute />}>
          <Route path="login" element={<LoginPage />} />
        </Route>
        <Route path="register" element={<RegisterPage />} />
        <Route path="verify-email" element={<VerifyEmailPage />} />
        <Route element={<ProtectedRoute />}>
          <Route index element={<DashboardPage />} />
          <Route path="chat" element={<ChatPage />} />
          <Route path="quote" element={<QuotePage />} />
          <Route path="pay" element={<PayPage />} />
          <Route path="trip" element={<MyTripPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Route>
    </Routes>
  );
}
