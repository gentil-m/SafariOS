/**
 * Test harness: the real provider stack around a component, with `fetch` mocked.
 *
 * The providers are the production ones (session, realtime, query) so a test exercises the same
 * wiring the app uses — including the single WebSocket, which is stubbed to fail here so the
 * polling fallback runs and no test depends on a socket.
 */

import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { type RenderResult, render } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router';
import { vi } from 'vitest';
import { AuthProvider } from '../lib/auth-context';
import { clearAuthSession, saveAuthSession } from '../lib/auth-session';
import { resetConnectionState } from '../lib/connection';
import { OperatorAuthProvider } from '../lib/operator-auth-context';
import { RealtimeProvider } from '../lib/realtime-context';
import { clearTripSession, saveTripSession } from '../lib/session';
import { TripSessionProvider } from '../lib/trip-session-context';
import { AUTH_TEST_TOKEN, buildAuthUser, TRIP_REF, TRIP_TOKEN } from './fixtures';

/** A `WebSocket` that always refuses to connect, so the polling fallback is the live transport. */
class UnavailableWebSocket {
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  static readonly CLOSING = 2;
  static readonly CLOSED = 3;
  readonly url: string;

  constructor(url: string) {
    this.url = url;
    // Fail asynchronously, like a real socket, so the hook's `connecting` state is exercised.
    setTimeout(() => {
      for (const listener of this.listeners.get('close') ?? []) listener(new Event('close'));
    }, 0);
  }

  private readonly listeners = new Map<string, ((event: Event) => void)[]>();

  addEventListener(type: string, listener: (event: Event) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(listener);
    this.listeners.set(type, list);
  }

  removeEventListener(): void {
    // No-op: the tests never unsubscribe individually.
  }

  close(): void {
    // No-op: the socket never opened.
  }

  send(): void {
    // No-op.
  }
}

/** Installs the always-failing WebSocket; call from `beforeEach`. */
export function stubUnavailableWebSocket(): void {
  vi.stubGlobal('WebSocket', UnavailableWebSocket);
}

/** Seeds a valid session in `localStorage` before the tree mounts. */
export function seedTripSession(): void {
  saveTripSession({ tripRef: TRIP_REF, tripToken: TRIP_TOKEN, clientOwned: true });
}

/** Seeds a tourist account in `localStorage` before the tree mounts. */
export function seedAuthSession(): void {
  saveAuthSession({ token: AUTH_TEST_TOKEN, user: buildAuthUser() });
}

interface RenderOptions {
  /** Router entry; defaults to the page under test. */
  route?: string;
  /** Pre-seed a trip session (default true: most pages only make sense with one). */
  withSession?: boolean;
  /** Pre-seed an account session (default false: auth guards are not on every test page). */
  withAuth?: boolean;
  /** When false, omit `MemoryRouter` (use when `ui` already includes `RouterProvider`). */
  withMemoryRouter?: boolean;
}

/**
 * Renders `ui` inside the production providers.
 *
 * `retry: false` and no `refetchInterval`: a test must fail on the first error and must not keep
 * refetching in the background after the assertions.
 */
export function renderWithProviders(ui: ReactNode, options: RenderOptions = {}): RenderResult {
  const { route = '/', withSession = true, withAuth = false, withMemoryRouter = true } = options;
  resetConnectionState();
  stubUnavailableWebSocket();
  if (withSession) seedTripSession();
  else clearTripSession();
  if (withAuth) seedAuthSession();
  else clearAuthSession();

  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, staleTime: 0, gcTime: 0, refetchInterval: false },
      mutations: { retry: 0 },
    },
  });

  const tree = (
    <AuthProvider>
      <OperatorAuthProvider>
        <TripSessionProvider>
          <RealtimeProvider>{ui}</RealtimeProvider>
        </TripSessionProvider>
      </OperatorAuthProvider>
    </AuthProvider>
  );

  return render(
    <QueryClientProvider client={queryClient}>
      {withMemoryRouter ? <MemoryRouter initialEntries={[route]}>{tree}</MemoryRouter> : tree}
    </QueryClientProvider>,
  );
}
