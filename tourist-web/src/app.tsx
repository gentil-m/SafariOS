/**
 * Route table: public pages, Google onboarding wizard, then the trip shell.
 */
import { Route, Routes } from 'react-router';
import { AppShell } from './components/app-shell';
import { GuestRoute, OnboardingRoute, ProtectedRoute } from './components/auth-route-guards';
import { AboutPage } from './pages/about';
import { AuthGoogleCallbackPage } from './pages/auth-google-callback';
import { ChatPage } from './pages/chat';
import { CurrentTravelPage } from './pages/current-travel';
import { DashboardPage } from './pages/dashboard';
import { LoginPage } from './pages/login';
import { MyTripPage } from './pages/my-trip';
import { NotFoundPage } from './pages/not-found';
import { OnboardingCompanionPage } from './pages/onboarding/companion';
import { OnboardingGooglePage } from './pages/onboarding/google';
import { OnboardingLegalPage } from './pages/onboarding/legal';
import { OnboardingPaymentPage } from './pages/onboarding/payment';
import { OnboardingProfilePage } from './pages/onboarding/profile';
import { PayPage } from './pages/pay';
import { PrivacyPage } from './pages/privacy';
import { QuotePage } from './pages/quote';
import { SettingsPage } from './pages/settings';
import { SitesPage } from './pages/sites';
import { TermsPage } from './pages/terms';
import { TripPage } from './pages/trip';
import { TripRequestsPage } from './pages/trip-requests';

export function AppRoutes() {
  return (
    <Routes>
      <Route path="about" element={<AboutPage />} />
      <Route path="terms" element={<TermsPage />} />
      <Route path="privacy" element={<PrivacyPage />} />
      <Route path="auth/callback" element={<AuthGoogleCallbackPage />} />
      <Route element={<GuestRoute />}>
        <Route path="login" element={<LoginPage />} />
      </Route>
      <Route element={<OnboardingRoute />}>
        <Route path="onboarding/google" element={<OnboardingGooglePage />} />
        <Route path="onboarding/profile" element={<OnboardingProfilePage />} />
        <Route path="onboarding/payment" element={<OnboardingPaymentPage />} />
        <Route path="onboarding/companion" element={<OnboardingCompanionPage />} />
        <Route path="onboarding/legal" element={<OnboardingLegalPage />} />
      </Route>
      <Route element={<AppShell />}>
        <Route element={<ProtectedRoute />}>
          <Route index element={<DashboardPage />} />
          <Route path="trip" element={<TripPage />} />
          <Route path="requests" element={<TripRequestsPage />} />
          <Route path="current-travel" element={<CurrentTravelPage />} />
          <Route path="sites" element={<SitesPage />} />
          <Route path="chat" element={<ChatPage />} />
          <Route path="quote" element={<QuotePage />} />
          <Route path="pay" element={<PayPage />} />
          <Route path="live" element={<MyTripPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Route>
    </Routes>
  );
}
