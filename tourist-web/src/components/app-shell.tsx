/**
 * Dashboard shell — portfolio-style raised chrome on a dark canvas; solid panels in routes.
 */
import { type ReactNode, useState } from 'react';
import { Link, NavLink, Outlet, useLocation } from 'react-router';
import { useConnection } from '../hooks/use-connection';
import { useNotificationsQuery } from '../hooks/use-notifications';
import { AI_PETS, petAssetUrl } from '../lib/ai-pet-catalog';
import { useAuth } from '../lib/auth-context';
import { DASHBOARD_NAV, NAV_GROUP_LABEL } from '../lib/dashboard-nav';
import { backdropForPath } from '../lib/page-backdrops';
import { useTripSession } from '../lib/trip-session-context';
import { AgentActivityPanel } from './agent-activity-panel';
import { BrandLockup, BrandLogo } from './brand-logo';
import { GlassChrome } from './glass-surface';
import { PageBackdrop } from './page-backdrop';
import { RightRailChat } from './right-rail-chat';
import { Banner } from './ui';

function AccountLinks() {
  const { user, logout } = useAuth();
  if (user === null) {
    return (
      <div className="flex items-center gap-2">
        <Link
          to="/login"
          className="inline-flex min-h-9 items-center rounded-lg px-3 py-1.5 text-sm font-semibold text-ink-soft hover:text-ink"
        >
          Log in
        </Link>
        <Link
          to="/login"
          className="inline-flex min-h-9 items-center rounded-lg border border-brand bg-brand px-3 py-1.5 font-mono text-xs font-bold tracking-wide text-[#ffffff] uppercase hover:brightness-110"
        >
          Get started
        </Link>
      </div>
    );
  }
  return (
    <div className="flex items-center gap-2">
      <Link
        to="/settings"
        aria-label="Settings"
        className="shrink-0 rounded-lg outline-offset-2 focus-visible:outline-2 focus-visible:outline-brand"
      >
        <img
          src={user.avatarUrl ?? '/avatars/default-tourist.svg'}
          alt=""
          width={32}
          height={32}
          className="size-8 rounded-lg bg-surface-muted object-cover"
        />
      </Link>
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

function NotificationHeaderLink({
  visible,
  unreadCount,
}: {
  visible: boolean;
  unreadCount: number;
}) {
  if (!visible) return null;
  const label = unreadCount > 0 ? `Notifications, ${unreadCount} unread` : 'Notifications';
  return (
    <Link
      to="/notifications"
      aria-label={label}
      className="relative inline-flex size-9 items-center justify-center rounded-lg border border-line text-ink-soft hover:border-brand hover:text-ink"
    >
      <svg aria-hidden="true" focusable="false" viewBox="0 0 24 24" className="size-4" fill="none">
        <path
          d="M18 9a6 6 0 0 0-12 0c0 7-3 7-3 9h18c0-2-3-2-3-9M10 21h4"
          stroke="currentColor"
          strokeLinecap="round"
          strokeLinejoin="round"
          strokeWidth="1.6"
        />
      </svg>
      {unreadCount > 0 ? (
        <span className="absolute -top-1 -right-1 min-w-4 rounded-full bg-brand px-1 text-center text-[9px] font-bold leading-4 text-[#ffffff]">
          {unreadCount > 99 ? '99+' : unreadCount}
        </span>
      ) : null}
    </Link>
  );
}

function HeaderChatLink({ visible }: { visible: boolean }) {
  const { user } = useAuth();
  if (!visible || user === null) return null;
  const pet = AI_PETS.find((entry) => entry.id === user.companion?.petId) ?? AI_PETS[0];
  return (
    <Link
      to="/chat"
      aria-label="AI chat"
      className="inline-flex size-9 items-center justify-center overflow-hidden rounded-lg border border-line xl:hidden"
    >
      {pet === undefined ? (
        <span className="text-xs font-bold text-ink">AI</span>
      ) : (
        <img
          src={petAssetUrl(pet.id, 'face')}
          alt=""
          width={36}
          height={36}
          className="size-9 object-cover"
        />
      )}
    </Link>
  );
}

function breadcrumbLabel(pathname: string): string {
  if (pathname === '/') return 'Overview';
  if (pathname === '/login') return 'Log in';
  if (pathname.startsWith('/onboarding')) return 'Onboarding';
  if (pathname === '/forms/new') return 'New form';
  if (pathname.startsWith('/forms/')) return 'Inquiry form';
  if (pathname === '/chat') return 'AI chat';
  if (pathname === '/notifications') return 'Notifications';
  if (pathname === '/about') return 'About';
  if (pathname === '/terms') return 'Terms of use';
  if (pathname === '/privacy') return 'Privacy policy';
  if (pathname === '/claims') return 'SOS & claims';
  if (pathname === '/settings') return 'Settings';
  if (pathname === '/quote') return 'Quote & itinerary';
  const item = DASHBOARD_NAV.find((nav) => nav.to === pathname);
  return item?.label ?? 'Page';
}

export function AppShell({ children }: { children?: ReactNode }) {
  const { session } = useTripSession();
  const { user } = useAuth();
  const notifications = useNotificationsQuery(user !== null);
  const unreadCount = notifications.data?.unreadCount ?? 0;
  const reachable = useConnection();
  const location = useLocation();
  const items = DASHBOARD_NAV;
  const sidebarItems = items.filter((item) => item.to !== '/deposit');
  const groups = ['command', 'trip', 'finance', 'live', 'account', 'other'] as const;
  const chatRoute = location.pathname === '/chat';
  const fullHeightRoute =
    chatRoute ||
    location.pathname === '/translator' ||
    location.pathname === '/notebook' ||
    location.pathname === '/reports';
  const [planningExpanded, setPlanningExpanded] = useState(false);
  const [commercialExpanded, setCommercialExpanded] = useState(true);
  const [accountExpanded, setAccountExpanded] = useState(true);
  const [otherExpanded, setOtherExpanded] = useState(false);

  const backdrop = backdropForPath(location.pathname);
  const tripCockpit = location.pathname === '/trip';
  const showRailChat = user !== null && location.pathname !== '/chat';
  const showAgentActivity = session !== null && location.pathname !== '/requests';

  return (
    <div
      className={`app-shell relative isolate bg-[var(--token-bg-base)]${tripCockpit ? ' app-shell--trip-cockpit min-h-dvh overflow-visible' : ' h-dvh max-h-dvh overflow-hidden'}${chatRoute ? ' app-shell--chat' : ''}`}
    >
      {tripCockpit ? (
        <PageBackdrop src={backdrop} className="page-backdrop--cockpit" />
      ) : (
        <PageBackdrop src={backdrop} />
      )}
      <div
        className={
          tripCockpit ? 'relative z-10 flex min-h-dvh' : 'relative z-10 flex h-full min-h-0'
        }
      >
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
          </div>
          <nav
            aria-label="Dashboard sidebar"
            className="flex flex-1 flex-col gap-5 overflow-y-auto px-3 py-4"
          >
            {groups.map((group) => {
              const groupItems = sidebarItems.filter((item) => item.group === group);
              if (groupItems.length === 0) return null;
              const isCollapsible =
                group === 'trip' || group === 'finance' || group === 'account' || group === 'other';
              const isExpanded =
                group === 'trip'
                  ? planningExpanded
                  : group === 'finance'
                    ? commercialExpanded
                    : group === 'account'
                      ? accountExpanded
                      : otherExpanded;
              const controlsId = `sidebar-${group}-links`;
              return (
                <div key={group}>
                  {isCollapsible ? (
                    <button
                      type="button"
                      aria-expanded={isExpanded}
                      aria-controls={controlsId}
                      onClick={() => {
                        if (group === 'trip') setPlanningExpanded((expanded) => !expanded);
                        else if (group === 'finance')
                          setCommercialExpanded((expanded) => !expanded);
                        else if (group === 'account') setAccountExpanded((expanded) => !expanded);
                        else setOtherExpanded((expanded) => !expanded);
                      }}
                      className="flex w-full items-center justify-between px-2 pb-1.5 text-left font-mono text-[10px] tracking-[0.14em] text-ink-faint uppercase hover:text-ink-soft"
                    >
                      {NAV_GROUP_LABEL[group]}
                      <svg
                        aria-hidden="true"
                        focusable="false"
                        viewBox="0 0 16 16"
                        className={`size-3 transition-transform ${isExpanded ? '' : 'rotate-180'}`}
                      >
                        <path
                          d="m4 6 4 4 4-4"
                          fill="none"
                          stroke="currentColor"
                          strokeLinecap="round"
                          strokeLinejoin="round"
                          strokeWidth="1.5"
                        />
                      </svg>
                    </button>
                  ) : (
                    <p className="px-2 pb-1.5 font-mono text-[10px] tracking-[0.14em] text-ink-faint uppercase">
                      {NAV_GROUP_LABEL[group]}
                    </p>
                  )}
                  <ul
                    id={isCollapsible ? controlsId : undefined}
                    hidden={isCollapsible && !isExpanded}
                    className="flex flex-col gap-0.5"
                  >
                    {groupItems.map((item) => (
                      <li key={item.to}>
                        <NavLink
                          to={item.to}
                          end={item.to === '/'}
                          className={({ isActive }) =>
                            `block rounded-lg border border-transparent px-3 py-2.5 font-mono text-[11px] tracking-[0.08em] uppercase transition-colors active:scale-[0.99] ${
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

        <div
          className={
            tripCockpit
              ? 'flex min-h-dvh min-w-0 flex-1 flex-col'
              : 'flex h-full min-h-0 min-w-0 flex-1 flex-col'
          }
        >
          <GlassChrome
            as="header"
            className={`z-30 shrink-0 border-b${tripCockpit ? ' trip-cockpit-header' : ''}`}
          >
            <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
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
                {user === null ? null : (
                  <Link
                    to="/emergence"
                    aria-label="Emergency SOS support"
                    className="inline-flex min-h-9 items-center gap-1.5 rounded-lg border border-danger/45 bg-danger-soft px-2.5 py-1.5 font-mono text-[11px] font-bold tracking-[0.08em] text-danger uppercase transition hover:brightness-110"
                  >
                    <span aria-hidden="true" className="size-1.5 rounded-full bg-danger" />
                    SOS
                  </Link>
                )}
                <HeaderChatLink visible={user !== null && location.pathname !== '/chat'} />
                <NotificationHeaderLink visible={user !== null} unreadCount={unreadCount} />
                <AccountLinks />
                <span className="text-xs font-semibold text-ink-soft lg:hidden">Safari OS</span>
              </div>
            </div>
          </GlassChrome>

          {reachable ? null : (
            <div className="shrink-0 px-4 pt-3">
              <Banner tone="warning" title="We cannot reach Safari OS right now">
                Panels show cached data only. Retrying in the background.
              </Banner>
            </div>
          )}

          <div className={tripCockpit ? 'flex flex-1' : 'flex min-h-0 flex-1'}>
            <main
              className={
                tripCockpit
                  ? 'trip-route-main min-w-0 flex-1 overflow-visible px-0 py-0 pb-[calc(4.25rem+env(safe-area-inset-bottom))] lg:pb-0'
                  : fullHeightRoute
                    ? 'chat-route-main min-h-0 min-w-0 flex-1 overflow-hidden px-1.5 py-1.5 pb-[calc(5.5rem+env(safe-area-inset-bottom))] sm:px-2 sm:py-2 lg:pb-2'
                    : 'min-h-0 min-w-0 flex-1 overflow-y-auto overscroll-y-contain px-3 py-4 pb-[calc(5.5rem+env(safe-area-inset-bottom))] sm:px-5 lg:pb-6'
              }
            >
              <div
                className={
                  tripCockpit
                    ? 'flex min-w-0 w-full flex-col'
                    : fullHeightRoute
                      ? 'flex h-full min-h-0 min-w-0 w-full flex-col'
                      : 'mx-auto flex w-full max-w-[120rem] flex-col gap-4'
                }
              >
                {children ?? <Outlet />}
              </div>
            </main>
            {showRailChat || showAgentActivity ? (
              <GlassChrome
                as="aside"
                className="hidden h-full min-h-0 w-[19rem] shrink-0 flex-col overflow-hidden border-l xl:flex"
                aria-label="Context panel"
              >
                {showRailChat ? (
                  <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
                    <RightRailChat />
                  </div>
                ) : null}
                {showAgentActivity ? (
                  <div
                    className={
                      showRailChat
                        ? 'max-h-[40%] shrink-0 overflow-y-auto overscroll-y-contain border-t border-line px-3 py-4'
                        : 'min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-3 py-4'
                    }
                  >
                    <AgentActivityPanel />
                  </div>
                ) : null}
              </GlassChrome>
            ) : null}
          </div>

          <GlassChrome
            as="nav"
            aria-label="Main"
            className="fixed inset-x-3 bottom-[max(0.5rem,env(safe-area-inset-bottom))] z-30 rounded-[10px] border lg:hidden"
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
