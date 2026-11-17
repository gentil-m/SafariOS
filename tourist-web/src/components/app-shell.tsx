/**
 * App shell: header, the connection banner, the routed page, and the mobile bottom nav.
 *
 * The nav only shows the pages that make sense right now: Quote/Pay/MyTrip are meaningless
 * without a trip, so they appear once a session exists — a tourist should never tap a tab that
 * answers "invalid link".
 */
import { NavLink, Outlet } from 'react-router';
import { useConnection } from '../hooks/use-connection';
import { useTripSession } from '../lib/trip-session-context';
import { Banner } from './ui';

interface NavItem {
  to: string;
  label: string;
  /** Requires a trip session. */
  needsTrip: boolean;
  /** Shown for a quoted-or-later trip only (payment has nothing to do before the quote). */
  needsQuote?: boolean;
}

const NAV_ITEMS: NavItem[] = [
  { to: '/chat', label: 'Plan', needsTrip: false },
  { to: '/quote', label: 'Quote', needsTrip: true, needsQuote: true },
  { to: '/pay', label: 'Pay', needsTrip: true, needsQuote: true },
  { to: '/trip', label: 'My trip', needsTrip: true },
];

export function AppShell() {
  const { session } = useTripSession();
  const reachable = useConnection();
  const items = NAV_ITEMS.filter((item) => !item.needsTrip || session !== null);

  return (
    <div className="flex min-h-dvh flex-col">
      <header className="sticky top-0 z-20 border-b border-line bg-surface/95 backdrop-blur">
        <div className="mx-auto flex w-full max-w-3xl items-center justify-between gap-3 px-4 py-3">
          <NavLink to="/" className="flex items-center gap-2 text-base font-bold tracking-tight">
            <span
              aria-hidden="true"
              className="grid size-8 place-items-center rounded-lg bg-brand text-sm font-black text-white"
            >
              SO
            </span>
            Safari OS
          </NavLink>
          <nav aria-label="Main" className="hidden gap-1 sm:flex">
            {items.map((item) => (
              <NavLink
                key={item.to}
                to={item.to}
                className={({ isActive }) =>
                  `rounded-lg px-3 py-2 text-sm font-medium ${
                    isActive
                      ? 'bg-brand-soft text-brand-strong'
                      : 'text-ink-soft hover:bg-surface-muted'
                  }`
                }
              >
                {item.label}
              </NavLink>
            ))}
          </nav>
        </div>
      </header>

      {reachable ? null : (
        <div className="mx-auto w-full max-w-3xl px-4 pt-3">
          <Banner tone="warning" title="We cannot reach Safari OS right now">
            The page shows what we already know. We keep trying every few seconds.
          </Banner>
        </div>
      )}

      <main className="mx-auto w-full max-w-3xl flex-1 px-4 py-4 pb-24 sm:pb-8">
        <Outlet />
      </main>

      {/* Mobile-first: the tab bar is the primary navigation on a phone. */}
      <nav
        aria-label="Main"
        className="fixed inset-x-0 bottom-0 z-20 border-t border-line bg-surface/95 pb-[env(safe-area-inset-bottom)] backdrop-blur sm:hidden"
      >
        <ul className="mx-auto flex w-full max-w-3xl">
          {items.map((item) => (
            <li key={item.to} className="flex-1">
              <NavLink
                to={item.to}
                className={({ isActive }) =>
                  `flex min-h-14 flex-col items-center justify-center gap-0.5 py-2 text-xs font-semibold ${
                    isActive ? 'text-brand-strong' : 'text-ink-soft'
                  }`
                }
              >
                {item.label}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
    </div>
  );
}
