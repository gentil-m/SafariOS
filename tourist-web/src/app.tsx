/**
 * Route table.
 *
 * `/chat`, `/quote`, `/pay` and `/trip` are the five pages of the brief; `/` is Home. Pages that
 * need a trip check the session themselves and render `InvalidLink` / an empty state rather than
 * being guarded by a redirect — a redirect would lose the reason the tourist is looking at a
 * dead end, and the brief asks for a clear message, never a blank screen.
 */
import { Route, Routes } from 'react-router';
import { AppShell } from './components/app-shell';
import { ChatPage } from './pages/chat';
import { HomePage } from './pages/home';
import { MyTripPage } from './pages/my-trip';
import { NotFoundPage } from './pages/not-found';
import { PayPage } from './pages/pay';
import { QuotePage } from './pages/quote';

export function AppRoutes() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<HomePage />} />
        <Route path="chat" element={<ChatPage />} />
        <Route path="quote" element={<QuotePage />} />
        <Route path="pay" element={<PayPage />} />
        <Route path="trip" element={<MyTripPage />} />
        <Route path="*" element={<NotFoundPage />} />
      </Route>
    </Routes>
  );
}
