/**
 * App shell: the connection banner must appear only when the backend is actually unreachable.
 *
 * This is a regression test. The first version consumed `useConnection()` (which returns
 * *reachable*) under the name `offline`, so the "we cannot reach Safari OS" banner showed on every
 * page while the backend was perfectly healthy. Nothing caught it because no test asserted the
 * banner's *absence*.
 */

import { notificationsResponseSchema } from '@safarios/shared';
import { screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Route, Routes } from 'react-router';
import { afterEach, describe, expect, it } from 'vitest';
import { markReachable, markUnreachable } from '../lib/connection';
import { installFetchMock, resetFetchMock } from '../test/fixtures';
import { renderWithProviders } from '../test/render';
import { AppShell } from './app-shell';

/** The shell renders its child route; a stub stands in for whatever page is inside. */
function ShellWithStub() {
  return (
    <Routes>
      <Route element={<AppShell />}>
        <Route index element={<p>stub page</p>} />
        <Route path="requests" element={<p>requests stub</p>} />
      </Route>
    </Routes>
  );
}

afterEach(() => {
  resetFetchMock();
});

describe('AppShell — connection banner', () => {
  it('shows no banner when the backend is reachable', async () => {
    renderWithProviders(<ShellWithStub />, { withSession: false, route: '/' });

    // The shell renders its page, and the offline wording is nowhere to be found.
    expect(await screen.findByText('stub page')).toBeInTheDocument();
    const sidebarNav = screen.getByRole('navigation', { name: 'Dashboard sidebar' });
    const sidebarGroups = Array.from(sidebarNav.children).map((section) =>
      section.firstElementChild?.textContent?.trim(),
    );
    expect(sidebarGroups).toEqual([
      'Command',
      'Planning',
      'Commercial',
      'On trip',
      'Account',
      'Others',
    ]);
    const otherSection = sidebarNav.lastElementChild;
    expect(otherSection).not.toBeNull();
    expect(
      within(otherSection as HTMLElement)
        .getAllByRole('link', { hidden: true })
        .map((link) => link.getAttribute('href')),
    ).toEqual(['/pricing', '/forms', '/blogs', '/translator', '/notebook']);
    const onTripSection = sidebarNav.children[3];
    expect(onTripSection).not.toBeNull();
    expect(onTripSection?.firstElementChild?.textContent?.trim()).toBe('On trip');
    expect(
      within(onTripSection as HTMLElement)
        .getAllByRole('link')
        .map((link) => link.getAttribute('href')),
    ).toEqual(['/live', '/emergence', '/reports']);
    const commandSection = sidebarNav.firstElementChild;
    expect(commandSection).not.toBeNull();
    expect(within(commandSection as HTMLElement).queryByRole('button')).not.toBeInTheDocument();
    expect(
      within(commandSection as HTMLElement).getByRole('link', { name: 'Trip planner' }),
    ).toHaveAttribute('href', '/trip');
    expect(
      within(commandSection as HTMLElement).getByRole('link', { name: 'Current travel' }),
    ).toHaveAttribute('href', '/current-travel');
    expect(screen.getAllByRole('link', { name: 'Settings' }).length).toBeGreaterThan(0);
    expect(screen.getAllByRole('link', { name: 'Sites' }).length).toBeGreaterThan(0);
    const destinations = screen.getAllByRole('link').map((link) => link.getAttribute('href'));
    expect(
      within(sidebarNav).queryByRole('link', { name: 'Deposit', hidden: true }),
    ).not.toBeInTheDocument();
    expect(
      within(screen.getByRole('navigation', { name: 'Main' })).getByRole('link', {
        name: 'Deposit',
      }),
    ).toHaveAttribute('href', '/deposit');
    for (const destination of [
      '/',
      '/trip',
      '/requests',
      '/sites',
      '/forms',
      '/quote',
      '/deposit',
      '/pay',
      '/current-travel',
      '/live',
      '/emergence',
      '/settings',
      '/pricing',
      '/translator',
      '/notebook',
      '/reports',
    ]) {
      expect(destinations).toContain(destination);
    }
    expect(destinations).not.toContain('/about');
    expect(destinations).not.toContain('/terms');
    expect(destinations).not.toContain('/privacy');
    expect(destinations).not.toContain('/notifications');
    expect(destinations).not.toContain('/claims');
    expect(destinations).not.toContain('/chat');
    expect(screen.getByRole('link', { name: 'SOS & claims' })).toHaveAttribute(
      'href',
      '/emergence',
    );
    expect(screen.getByRole('link', { name: 'Pricing' })).toHaveAttribute('href', '/pricing');
    expect(screen.getByRole('link', { name: 'Quote & itinerary' })).toHaveAttribute(
      'href',
      '/quote',
    );
    expect(screen.getAllByRole('link', { name: 'Payouts' })[0]).toHaveAttribute('href', '/pay');
    expect(screen.getAllByRole('link', { name: 'Deposit' })[0]).toHaveAttribute('href', '/deposit');
    expect(screen.getByRole('link', { name: 'Live operations' })).toHaveAttribute('href', '/live');
    expect(
      within(otherSection as HTMLElement).getByRole('link', {
        name: 'Inquiry forms',
        hidden: true,
      }),
    ).toHaveAttribute('href', '/forms');
    expect(destinations).not.toContain('/auth/callback');
    expect(destinations).not.toContain('/onboarding/google');
    expect(destinations).not.toContain('/onboarding/profile');
    expect(destinations).not.toContain('/onboarding/payment');
    expect(destinations).not.toContain('/onboarding/companion');
    expect(destinations).not.toContain('/onboarding/legal');
    expect(destinations).not.toContain('/invalid-link');
    expect(destinations).not.toContain('*');
    await waitFor(() => {
      expect(screen.queryByText('We cannot reach Safari OS right now')).not.toBeInTheDocument();
    });
  });

  it('lets Planning, Commercial, Account, and Others sidebar groups collapse and expand', async () => {
    const user = userEvent.setup();
    renderWithProviders(<ShellWithStub />, { withSession: false, route: '/' });

    const sidebarContent = within(screen.getByRole('navigation', { name: 'Dashboard sidebar' }));
    const planning = sidebarContent.getByRole('button', { name: 'Planning' });
    const commercial = sidebarContent.getByRole('button', { name: 'Commercial' });
    const account = sidebarContent.getByRole('button', { name: 'Account' });
    const other = sidebarContent.getByRole('button', { name: 'Others' });

    expect(planning).toHaveAttribute('aria-controls', 'sidebar-trip-links');
    expect(planning).toHaveAttribute('aria-expanded', 'false');
    expect(sidebarContent.getByRole('link', { name: 'Trip planner' })).toHaveAttribute(
      'href',
      '/trip',
    );
    expect(sidebarContent.queryByRole('link', { name: 'Travel requests' })).not.toBeInTheDocument();
    await user.click(planning);
    expect(planning).toHaveAttribute('aria-expanded', 'true');
    expect(sidebarContent.getByRole('link', { name: 'Travel requests' })).toHaveAttribute(
      'href',
      '/requests',
    );
    await user.click(planning);
    expect(planning).toHaveAttribute('aria-expanded', 'false');
    expect(sidebarContent.queryByRole('link', { name: 'Travel requests' })).not.toBeInTheDocument();

    expect(commercial).toHaveAttribute('aria-controls', 'sidebar-finance-links');
    expect(commercial).toHaveAttribute('aria-expanded', 'true');
    expect(sidebarContent.getByRole('link', { name: 'Quote & itinerary' })).toBeInTheDocument();
    await user.click(commercial);
    expect(commercial).toHaveAttribute('aria-expanded', 'false');
    expect(
      sidebarContent.queryByRole('link', { name: 'Quote & itinerary' }),
    ).not.toBeInTheDocument();
    await user.click(commercial);
    expect(commercial).toHaveAttribute('aria-expanded', 'true');
    expect(sidebarContent.getByRole('link', { name: 'Quote & itinerary' })).toBeInTheDocument();

    expect(account).toHaveAttribute('aria-controls', 'sidebar-account-links');
    expect(account).toHaveAttribute('aria-expanded', 'true');
    expect(sidebarContent.getByRole('link', { name: 'Settings' })).toBeInTheDocument();
    await user.click(account);
    expect(account).toHaveAttribute('aria-expanded', 'false');
    expect(sidebarContent.queryByRole('link', { name: 'Settings' })).not.toBeInTheDocument();

    expect(other).toHaveAttribute('aria-controls', 'sidebar-other-links');
    expect(other).toHaveAttribute('aria-expanded', 'false');
    expect(sidebarContent.queryByRole('link', { name: 'Pricing' })).not.toBeInTheDocument();
    expect(sidebarContent.queryByRole('link', { name: 'Inquiry forms' })).not.toBeInTheDocument();
    await user.click(other);
    expect(other).toHaveAttribute('aria-expanded', 'true');
    expect(sidebarContent.queryByRole('link', { name: 'About' })).not.toBeInTheDocument();
    expect(sidebarContent.queryByRole('link', { name: 'Terms of use' })).not.toBeInTheDocument();
    expect(sidebarContent.queryByRole('link', { name: 'Privacy policy' })).not.toBeInTheDocument();
    expect(sidebarContent.queryByRole('link', { name: 'Notifications' })).not.toBeInTheDocument();
    expect(sidebarContent.queryByRole('link', { name: 'AI chat' })).not.toBeInTheDocument();
    expect(sidebarContent.getByRole('link', { name: 'Pricing' })).toHaveAttribute(
      'href',
      '/pricing',
    );
    expect(sidebarContent.getByRole('link', { name: 'Inquiry forms' })).toHaveAttribute(
      'href',
      '/forms',
    );
    expect(sidebarContent.getByRole('link', { name: 'Translator' })).toHaveAttribute(
      'href',
      '/translator',
    );
    expect(sidebarContent.getByRole('link', { name: 'Notebook' })).toHaveAttribute(
      'href',
      '/notebook',
    );
    await user.click(other);
    expect(other).toHaveAttribute('aria-expanded', 'false');
  });

  it('shows trip-specific destinations when an active trip session exists', async () => {
    renderWithProviders(<ShellWithStub />, { withSession: true, route: '/' });

    expect(await screen.findByRole('link', { name: 'Quote & itinerary' })).toHaveAttribute(
      'href',
      '/quote',
    );
    expect(screen.getAllByRole('link', { name: 'Payouts' })[0]).toHaveAttribute('href', '/pay');
    expect(screen.getAllByRole('link', { name: 'Deposit' })[0]).toHaveAttribute('href', '/deposit');
    expect(screen.getByRole('link', { name: 'Live operations' })).toHaveAttribute('href', '/live');
  });

  it('keeps the requests workspace focused on requests by hiding trip activity', async () => {
    renderWithProviders(<ShellWithStub />, { withSession: true, route: '/requests' });

    expect(await screen.findByText('requests stub')).toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Agents at work' })).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Current travel' })).toHaveAttribute(
      'href',
      '/current-travel',
    );
    expect(screen.getByRole('link', { name: 'Requests' })).toHaveAttribute('href', '/requests');
  });

  it('places the signed-in companion in the right panel', async () => {
    installFetchMock([
      {
        method: 'GET',
        path: '/api/auth/notifications',
        respond: () => ({
          json: notificationsResponseSchema.parse({ notifications: [], unreadCount: 3 }),
        }),
      },
    ]);
    renderWithProviders(<ShellWithStub />, { withSession: false, withAuth: true, route: '/' });

    const sidebarNav = screen.getByRole('navigation', { name: 'Dashboard sidebar' });
    expect(
      within(sidebarNav).queryByRole('link', { name: /chat with ai/i }),
    ).not.toBeInTheDocument();
    expect(within(sidebarNav).queryByRole('link', { name: 'AI chat' })).not.toBeInTheDocument();

    const panel = await screen.findByRole('complementary', { name: 'Context panel' });
    const chat = within(panel).getByRole('region', { name: 'AI chat' });
    expect(within(chat).getByText('Capo')).toBeInTheDocument();
    expect(within(chat).getByText(/chat with ai/i)).toBeInTheDocument();
    expect(chat.querySelector('img')).toHaveAttribute('src', '/ai-pets/001/face.png');
    expect(screen.getByRole('link', { name: 'AI chat' })).toHaveAttribute('href', '/chat');
    expect(await screen.findByRole('link', { name: 'Notifications, 3 unread' })).toHaveAttribute(
      'href',
      '/notifications',
    );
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
