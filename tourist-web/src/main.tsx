/**
 * Entry point.
 *
 * Provider order: query, router, account session, trip session, realtime. An account is optional;
 * trip pages still use the trip token. Realtime sits inside the trip session (one socket per
 * trip), and TanStack Query wraps the tree so the realtime hook can invalidate its cache.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { BrowserRouter } from 'react-router';
import { AppRoutes } from './app';
import { ErrorBoundary } from './components/error-boundary';
import { ApiError } from './lib/api';
import { AuthProvider } from './lib/auth-context';
import { OperatorAuthProvider } from './lib/operator-auth-context';
import { RealtimeProvider } from './lib/realtime-context';
import { TripSessionProvider } from './lib/trip-session-context';
import './styles/index.css';
import './styles/onboarding.css';

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      // A trip view is cheap and is the demo's single source of truth: refetch it, do not sit on
      // it. `retry` is deliberately gentle — the banner, not a retry storm, is the UX for an
      // unreachable backend.
      staleTime: 5_000,
      retry: (failureCount, error) => {
        // Never retry an access failure (403/404): the token is wrong and retrying cannot help.
        if (
          error instanceof ApiError &&
          (error.code === 'forbidden' || error.code === 'not_found')
        ) {
          return false;
        }
        return failureCount < 2;
      },
    },
    mutations: { retry: 0 },
  },
});

const rootElement = document.getElementById('root');
if (rootElement === null) throw new Error('Missing #root element');

createRoot(rootElement).render(
  <StrictMode>
    <ErrorBoundary>
      <QueryClientProvider client={queryClient}>
        <BrowserRouter>
          <AuthProvider>
            <OperatorAuthProvider>
              <TripSessionProvider>
                <RealtimeProvider>
                  <AppRoutes />
                </RealtimeProvider>
              </TripSessionProvider>
            </OperatorAuthProvider>
          </AuthProvider>
        </BrowserRouter>
      </QueryClientProvider>
    </ErrorBoundary>
  </StrictMode>,
);
