/**
 * Dashboard shell — portfolio-style raised chrome on a dark canvas; solid panels in routes.
 */
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { useConnection } from '../hooks/use-connection';
import { useAuth } from '../lib/auth-context';
import { DASHBOARD_NAV, NAV_GROUP_LABEL, navItemsForSession } from '../lib/dashboard-nav';
import { useTripSession } from '../lib/trip-session-context';
import { AgentActivityPanel } from './agent-activity-panel';
import { StatusStrip } from './dashboard/status-strip';
import { GlassChrome } from './glass-surface';
import { Banner } from './ui';

function tabGridClass(count: number): string {
  if (count <= 2) return 'grid-cols-2';
  if (count === 3) return 'grid-cols-3';
  if (count === 4) return 'grid-cols-4';
  if (count === 5) return 'grid-cols-5';
  return 'grid-cols-6';
}

function AccountLinks() {
  const { user, logout } = useAuth();
  if (user === null) {
    return (
      <div className="flex items-center gap-2">
        <Link
          to="/login"
          className="inline-flex min-h-9 items-center rounded-[10px] px-3 py-1.5 text-sm font-semibold text-ink-soft hover:text-ink"
        >
          Log in
        </Link>
        <Link
          to="/register"
          className="inline-flex min-h-9 items-center rounded-[2px] border border-brand bg-brand px-3 py-1.5 font-mono text-xs font-medium tracking-wide text-[var(--token-bg-base)] uppercase hover:brightness-110"
        >
          Sign up
        </Link>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <p className="max-w-[12rem] truncate text-sm font-semibold text-ink">
        <span className="sr-only">Signed in as </span>
        {user.fullName}
      </p>
      <button
        type="button"
        className="text-xs font-semibold text-ink-soft hover:text-ink"
        onClick={logout}
      >
        Log out
      </button>
    </div>
  );
}

function breadcrumbLabel(pathname: string): string {
  if (pathname === '/') return 'Overview';
  if (pathname === '/login') return 'Log in';
  if (pathname === '/register') return 'Sign up';
  if (pathname === '/verify-email') return 'Verify email';
  const item = DASHBOARD_NAV.find((nav) => nav.to === pathname);
  return item?.label ?? 'Page';
}

export function AppShell() {
  const { session } = useTripSession();
  const reachable = useConnection();
  const location = useLocation();
  const items = navItemsForSession(session !== null);
  const groups = ['command', 'trip', 'finance', 'live'] as const;

  return (
    <div className="relative isolate min-h-dvh bg-[var(--token-bg-base)]">
      <div className="relative z-10 flex min-h-dvh">
        <GlassChrome
          as="aside"
          className="hidden w-[15.5rem] shrink-0 flex-col border-r lg:flex"
          aria-label="Dashboard navigation"
        >
          <div className="border-b border-line px-4 py-5">
            <NavLink
              to="/"
              className="flex items-center gap-3 text-[15px] font-semibold tracking-tight"
            >
              <span
                aria-hidden="true"
                className="font-display text-lg leading-none text-brand"
              >
                SO
              </span>
              <span className="font-mono text-xs font-bold tracking-[0.14em] uppercase">
                Safari OS
              </span>
            </NavLink>
            <p className="mt-2 font-mono text-[10px] tracking-[0.12em] text-ink-soft uppercase">
              Trip command
            </p>
          </div>
          <nav className="flex flex-1 flex-col gap-5 overflow-y-auto px-3 py-4">
            {groups.map((group) => {
              const groupItems = items.filter((item) => item.group === group);
              if (groupItems.length === 0) return null;
              return (
                <div key={group}>
                  <p className="px-2 pb-1.5 font-mono text-[10px] tracking-[0.14em] text-ink-faint uppercase">
                    {NAV_GROUP_LABEL[group]}
                  </p>
                  <ul className="flex flex-col gap-0.5">
                    {groupItems.map((item) => (
                      <li key={item.to}>
                        <NavLink
                          to={item.to}
                          end={item.to === '/'}
                          className={({ isActive }) =>
                            `block rounded-[2px] border border-transparent px-3 py-2.5 font-mono text-[11px] tracking-[0.08em] uppercase transition-colors active:scale-[0.99] ${
                              isActive
                                ? 'border-brand/40 bg-brand/15 text-brand-strong'
                                : 'text-ink-soft hover:border-line hover:text-ink'
                            }`
                          }
                        >
                          {item.label}
                        </NavLink>
                      </li>
                    ))}
                  </ul>
                </div>
              );
            })}
          </nav>
        </GlassChrome>

        <div className="flex min-w-0 flex-1 flex-col">
          <GlassChrome as="header" className="sticky top-0 z-30 border-b">
            <div className="flex flex-col gap-2.5 px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className="eyebrow text-[10px]">{breadcrumbLabel(location.pathname)}</p>
                  <p className="font-display text-xl font-normal tracking-tight text-ink sm:text-2xl">
                    Safari OS
                  </p>
                </div>
                <div className="flex items-center gap-2">
                  <AccountLinks />
                  <span className="text-xs font-semibold text-ink-soft lg:hidden">Safari OS</span>
                </div>
              </div>
              <StatusStrip />
            </div>
          </GlassChrome>

          {reachable ? null : (
            <div className="px-4 pt-3">
              <Banner tone="warning" title="We cannot reach Safari OS right now">
                Panels show cached data only. Retrying in the background.
              </Banner>
            </div>
          )}

          <div className="flex min-h-0 flex-1">
            <main className="min-w-0 flex-1 px-3 py-4 pb-[calc(5.5rem+env(safe-area-inset-bottom))] sm:px-5 lg:pb-6">
              <div className="mx-auto flex w-full max-w-[120rem] flex-col gap-4">
                <Outlet />
              </div>
            </main>
            {session === null ? null : (
              <GlassChrome
                as="aside"
                className="hidden w-[19rem] shrink-0 border-l px-3 py-4 xl:block"
                aria-label="Agent activity"
              >
                <AgentActivityPanel />
              </GlassChrome>
            )}
          </div>

          <GlassChrome
            as="nav"
            aria-label="Main"
            className="fixed inset-x-3 bottom-[max(0.5rem,env(safe-area-inset-bottom))] z-30 rounded-[2px] border lg:hidden"
          >
            <ul className={`grid ${tabGridClass(items.length)}`}>
              {items.map((item) => (
                <li key={item.to}>
                  <NavLink
                    to={item.to}
                    end={item.to === '/'}
                    className={({ isActive }) =>
                      `flex min-h-[3.25rem] flex-col items-center justify-center gap-0.5 py-2 text-[10px] font-semibold transition active:scale-[0.97] ${
                        isActive ? 'text-brand' : 'text-ink-soft'
                      }`
                    }
                  >
                    {item.shortLabel}
                  </NavLink>
                </li>
              ))}
            </ul>
          </GlassChrome>
        </div>
      </div>
    </div>
  );
}
