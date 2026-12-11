/**
 * Route table: public pages, Google onboarding wizard, then the trip shell.
 */
import { Navigate, Route, Routes } from 'react-router';
import { AppShell } from './components/app-shell';
import {
  GuestRoute,
  OnboardingRoute,
  OperatorRoute,
  ProtectedRoute,
} from './components/auth-route-guards';
import { AboutPage } from './pages/about';
import { AssistantAdminReviewPage } from './pages/assistant-admin-review';
import { AssistantWorkspaceApp } from './pages/assistant-workspace';
import { AuthGoogleCallbackPage } from './pages/auth-google-callback';
import { BlogEditPage } from './pages/blog-edit';
import { BlogsPage } from './pages/blogs';
import { ChatPage } from './pages/chat';
import { ClaimsPage } from './pages/claims';
import { CurrentTravelPage } from './pages/current-travel';
import { DashboardPage } from './pages/dashboard';
import { DepositPage } from './pages/deposit';
import { EmergencePage } from './pages/emergence';
import { FormDetailPage } from './pages/form-detail';
import { NewFormPage } from './pages/form-new';
import { FormsPage } from './pages/forms';
import { LoginPage } from './pages/login';
import { MyTripPage } from './pages/my-trip';
import { NotFoundPage } from './pages/not-found';
import { NotebookPage } from './pages/notebook';
import { NotificationsPage } from './pages/notifications';
import { OnboardingCompanionPage } from './pages/onboarding/companion';
import { OnboardingGooglePage } from './pages/onboarding/google';
import { OnboardingLegalPage } from './pages/onboarding/legal';
import { OnboardingPaymentPage } from './pages/onboarding/payment';
import { OnboardingProfilePage } from './pages/onboarding/profile';
import { OperatorLoginPage } from './pages/operator-login';
import { OperatorWorkspacePage } from './pages/operator-workspace';
import { PayoutsPage } from './pages/payouts';
import { PricingPage } from './pages/pricing';
import { PrivacyPage } from './pages/privacy';
import { PublicBlogPage } from './pages/public-blog';
import { PublicFormPage } from './pages/public-form';
import { QuotePage } from './pages/quote';
import { SettingsPage } from './pages/settings';
import { SitesPage } from './pages/sites';
import { TermsPage } from './pages/terms';
import { TourismReportsPage } from './pages/tourism-reports';
import { TranslatorPage } from './pages/translator';
import { TripPage } from './pages/trip';
import { TripRequestsPage } from './pages/trip-requests';
import { WalletPage } from './pages/wallet';

export function AppRoutes() {
  const hostname = window.location.hostname.toLowerCase();
  const rootDomain =
    import.meta.env.VITE_PUBLIC_ROOT_DOMAIN?.trim().toLowerCase().replace(/\.$/, '') ?? '';
  if (
    hostname === 'assistant.localhost' ||
    (rootDomain !== '' && hostname === `assistant.${rootDomain}`)
  ) {
    return <AssistantWorkspaceApp />;
  }

  return (
    <Routes>
      <Route path="about" element={<AboutPage />} />
      <Route path="terms" element={<TermsPage />} />
      <Route path="privacy" element={<PrivacyPage />} />
      <Route path="auth/callback" element={<AuthGoogleCallbackPage />} />
      {/*
        Public inquiry form: no shell, no account, no guard. A stranger opens it from a shared
        link and must not be redirected to sign in.
      */}
      <Route path="f/:slug" element={<PublicFormPage />} />
      <Route path="blog/:slug" element={<PublicBlogPage />} />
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
        <Route path="pricing" element={<PricingPage />} />
        <Route element={<ProtectedRoute />}>
          <Route index element={<DashboardPage />} />
          <Route path="trip" element={<TripPage />} />
          <Route path="requests" element={<TripRequestsPage />} />
          <Route path="notifications" element={<NotificationsPage />} />
          <Route path="current-travel" element={<CurrentTravelPage />} />
          <Route path="sites" element={<SitesPage />} />
          <Route path="chat" element={<ChatPage />} />
          <Route path="forms" element={<FormsPage />} />
          <Route path="forms/new" element={<NewFormPage />} />
          <Route path="forms/:formRef" element={<FormDetailPage />} />
          <Route path="blogs" element={<BlogsPage />} />
          <Route path="blogs/new" element={<BlogEditPage />} />
          <Route path="blogs/:blogRef" element={<BlogEditPage />} />
          <Route path="translator" element={<TranslatorPage />} />
          <Route path="notebook" element={<NotebookPage />} />
          <Route path="reports" element={<TourismReportsPage />} />
          <Route path="quote" element={<QuotePage />} />
          <Route path="deposit" element={<DepositPage />} />
          <Route path="pay" element={<PayoutsPage />} />
          <Route path="wallet" element={<WalletPage />} />
          <Route path="live" element={<MyTripPage />} />
          <Route path="emergence" element={<EmergencePage />} />
          <Route path="emergency" element={<Navigate to="/emergence" replace />} />
          <Route path="claims" element={<ClaimsPage />} />
          <Route path="settings" element={<SettingsPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Route>
      <Route path="operator/login" element={<OperatorLoginPage />} />
      <Route element={<OperatorRoute />}>
        <Route path="operator" element={<OperatorWorkspacePage />} />
        <Route path="admin/assistants" element={<AssistantAdminReviewPage />} />
      </Route>
    </Routes>
  );
}
