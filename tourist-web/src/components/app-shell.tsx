/**
 * Dashboard shell — portfolio-style raised chrome on a dark canvas; solid panels in routes.
 */
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { useConnection } from '../hooks/use-connection';
import { useAuth } from '../lib/auth-context';
import { AI_PETS, petAssetUrl } from '../lib/ai-pet-catalog';
import { DASHBOARD_NAV, NAV_GROUP_LABEL, navItemsForSession } from '../lib/dashboard-nav';
import { useTripSession } from '../lib/trip-session-context';
import { BrandLockup, BrandLogo } from './brand-logo';
import { AgentActivityPanel } from './agent-activity-panel';
import { StatusStrip } from './dashboard/status-strip';
import { GlassChrome } from './glass-surface';
import { backdropForPath } from '../lib/page-backdrops';
import { PageBackdrop } from './page-backdrop';
import { Banner } from './ui';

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
          to="/login"
          className="inline-flex min-h-9 items-center rounded-[2px] border border-brand bg-brand px-3 py-1.5 font-mono text-xs font-medium tracking-wide text-[var(--token-bg-base)] uppercase hover:brightness-110"
        >
          Get started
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

function SidebarAgentLink() {
  const { user } = useAuth();
  if (user === null) return null;
  const pet = AI_PETS.find((entry) => entry.id === user.companion?.petId) ?? AI_PETS[0];
  if (pet === undefined) return null;
  const name = user.companion?.displayName ?? pet.names.en;

  return (
    <div className="shrink-0 border-t border-line p-3">
      <NavLink
        to="/chat"
        className={({ isActive }) =>
          `flex items-center gap-3 rounded-[2px] border px-2.5 py-2.5 transition-colors active:scale-[0.99] ${
            isActive ? 'border-brand/40 bg-brand/15' : 'border-transparent hover:border-line'
          }`
        }
      >
        <img
          src={petAssetUrl(pet.id, 'face')}
          alt=""
          width={48}
          height={48}
          className="size-12 shrink-0 rounded-[2px] bg-surface-muted object-cover"
        />
        <span className="min-w-0">
          <span className="block truncate text-sm font-semibold text-ink">{name}</span>
          <span className="font-mono text-[10px] tracking-[0.12em] text-ink-soft uppercase">
            Chat With AI
          </span>
        </span>
      </NavLink>
    </div>
  );
}

function breadcrumbLabel(pathname: string): string {
  if (pathname === '/') return 'Overview';
  if (pathname === '/login') return 'Log in';
  if (pathname.startsWith('/onboarding')) return 'Onboarding';
  const item = DASHBOARD_NAV.find((nav) => nav.to === pathname);
  return item?.label ?? 'Page';
}

export function AppShell() {
  const { session } = useTripSession();
  const reachable = useConnection();
  const location = useLocation();
  const items = navItemsForSession(session !== null);
  const groups = ['command', 'trip', 'finance', 'live', 'account'] as const;

  const backdrop = backdropForPath(location.pathname);
  const tripCockpit = location.pathname === '/trip';

  return (
    <div
      className={`app-shell relative isolate h-dvh max-h-dvh overflow-hidden bg-[var(--token-bg-base)]${tripCockpit ? ' app-shell--trip-cockpit' : ''}`}
    >
      {tripCockpit ? (
        <PageBackdrop src={backdrop} className="page-backdrop--cockpit" />
      ) : (
        <PageBackdrop src={backdrop} />
      )}
      <div className="relative z-10 flex h-full min-h-0">
        <GlassChrome
          as="aside"
          className="hidden h-full min-h-0 w-[15.5rem] shrink-0 flex-col border-r lg:flex"
          aria-label="Dashboard navigation"
        >
          <div className="border-b border-line px-4 py-5">
            <NavLink
              to="/"
              className="text-[15px] font-semibold tracking-tight"
              aria-label="Safari OS home"
            >
              <BrandLockup size="md" />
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
          <SidebarAgentLink />
        </GlassChrome>

        <div className="flex h-full min-h-0 min-w-0 flex-1 flex-col">
          <GlassChrome
            as="header"
            className={`z-30 shrink-0 border-b${tripCockpit ? ' trip-cockpit-header' : ''}`}
          >
            <div className="flex flex-col gap-2.5 px-4 py-3">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex min-w-0 items-center gap-3">
                  <BrandLogo size="sm" className="lg:hidden" />
                  <div className="min-w-0">
                    <p className="eyebrow text-[10px]">{breadcrumbLabel(location.pathname)}</p>
                    <p className="font-display text-xl font-normal tracking-tight text-ink sm:text-2xl">
                      Safari OS
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-2">
                  <AccountLinks />
                  <span className="text-xs font-semibold text-ink-soft lg:hidden">Safari OS</span>
                </div>
              </div>
              {location.pathname === '/chat' || location.pathname === '/trip' ? null : (
                <StatusStrip />
              )}
            </div>
          </GlassChrome>

          {reachable ? null : (
            <div className="shrink-0 px-4 pt-3">
              <Banner tone="warning" title="We cannot reach Safari OS right now">
                Panels show cached data only. Retrying in the background.
              </Banner>
            </div>
          )}

          <div className="flex min-h-0 flex-1">
            <main
              className={
                tripCockpit
                  ? 'trip-route-main min-h-0 min-w-0 flex-1 overflow-hidden px-0 py-0 pb-[calc(4.25rem+env(safe-area-inset-bottom))] lg:pb-0'
                  : 'min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-y-contain px-3 py-4 pb-[calc(5.5rem+env(safe-area-inset-bottom))] sm:px-5 lg:pb-6'
              }
            >
              <div
                className={
                  tripCockpit
                    ? 'flex h-full min-h-0 w-full flex-col'
                    : 'mx-auto flex w-full max-w-[120rem] flex-col gap-4'
                }
              >
                <Outlet />
              </div>
            </main>
            {session === null ? null : (
              <GlassChrome
                as="aside"
                className="hidden h-full min-h-0 w-[19rem] shrink-0 flex-col overflow-y-auto overscroll-y-contain border-l px-3 py-4 xl:flex"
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
            <ul className="flex overflow-x-auto">
              {items.map((item) => (
                <li key={item.to} className="min-w-[4.5rem] flex-1">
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
