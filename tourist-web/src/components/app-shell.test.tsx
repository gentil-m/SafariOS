/**
 * App shell: the connection banner must appear only when the backend is actually unreachable.
 *
 * This is a regression test. The first version consumed `useConnection()` (which returns
 * *reachable*) under the name `offline`, so the "we cannot reach Safari OS" banner showed on every
 * page while the backend was perfectly healthy. Nothing caught it because no test asserted the
 * banner's *absence*.
 */

import { screen, waitFor } from '@testing-library/react';
import { Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { markReachable, markUnreachable } from '../lib/connection';
import { renderWithProviders } from '../test/render';
import { AppShell } from './app-shell';

/** The shell renders its child route; a stub stands in for whatever page is inside. */
function ShellWithStub() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<p>stub page</p>} />
      </Route>
    </Routes>
  );
}

describe('AppShell — connection banner', () => {
  it('shows no banner when the backend is reachable', async () => {
    renderWithProviders(<ShellWithStub />, { withSession: false, route: '/' });

    // The shell renders its page, and the offline wording is nowhere to be found.
    expect(await screen.findByText('stub page')).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Settings' }).length).toBeGreaterThan(0);
    await waitFor(() => {
      expect(screen.queryByText('We cannot reach Safari OS right now')).not.toBeInTheDocument();
    });
  });

  it('pins the signed-in companion at the bottom of the sidebar', async () => {
    renderWithProviders(<ShellWithStub />, { withSession: false, withAuth: true, route: '/' });

    const chat = await screen.findByRole('link', { name: /chat with ai/i });
    expect(chat).toHaveAttribute('href', '/chat');
    expect(chat).toHaveTextContent('Capo');
    expect(chat.querySelector('img')).toHaveAttribute('src', '/ai-pets/001/face.png');
  });

  it('shows the banner once the API client reports an unreachable backend', async () => {
    renderWithProviders(<ShellWithStub />, { withSession: false, route: '/' });

    markUnreachable();

    expect(await screen.findByText('We cannot reach Safari OS right now')).toBeInTheDocument();
    markReachable();
    await waitFor(() => {
      expect(screen.queryByText('We cannot reach Safari OS right now')).not.toBeInTheDocument();
    });
  });
});
