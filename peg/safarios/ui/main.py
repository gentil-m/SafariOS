"""The Peg's Router: every route, the app-wide Store and the brand.

The bare "/" opens the person's last business (or their first) and every real
page sits under the /b/[business_id] shell, so it renders inside the Scaffold.
Read AGENTS.md beside this file before changing anything.

Safari OS operator workspace — one page per job (prompt.md §13 Phase 2). Every
page works without any agent: a phone booking is completable by hand.
"""
from workpeg.ui import (
    App, Router, Route, Shell, State, Store, Theme, Padding, Button,
    Authenticated, cookie, navigate, reload, workpeg,
)

from app_shell import AppShell
from components import EmptyState, ErrorState, LoadingState
from pages.dashboard import DashboardPage
from pages.trips import TripsPage
from pages.inbox import InboxPage
from pages.resources import ResourcesPage
from pages.partners import PartnersPage
from pages.pricing import PricingPage
from pages.finance import FinancePage
from pages.customers import CustomersPage
from pages.agent_log import AgentLogPage
from pages.agent_orders import AgentOrdersPage
from pages.simulator import SimulatorPage
from pages.admin import AdminPage
from pages.not_found import NotFoundPage


class Landing(App):
    """The bare "/": open the person's last business, or their first."""

    no_business = State(False)
    error = State("")

    async def on_mount(self):
        cached = cookie.get("cachedBusiness")
        if cached:
            navigate("/b/" + cached)
        else:
            try:
                biz = await workpeg.first_business()
                if biz:
                    navigate("/b/" + biz)
                else:
                    self.no_business = True
            except Exception as e:
                self.error = e.message

    def again(self):
        reload()

    def build(self):
        return Authenticated(self.body())

    def body(self):
        if self.error != "":
            return Padding(
                ErrorState(self.error,
                           Button("Try again", variant="outline-gray",
                                  icon="refresh", on_click=self.again)),
                all=24,
            )
        elif self.no_business:
            return Padding(
                EmptyState("building", "Not in a business yet",
                           "Ask an owner to add this account to the Safari OS "
                           "business, then check again.",
                           Button("Check again", variant="outline-gray",
                                  icon="refresh", on_click=self.again)),
                all=24,
            )
        else:
            return LoadingState("Opening the operator workspace...")


class Main(Router):
    """page_title is written by each page and shown in the Scaffold's top bar.

    The brand: one green, from the Rwanda hills. A Theme value serves light and
    dark alike, so primary_fg is checked against primary in both schemes.
    """
    store = Store(business="", page_title="")
    theme = Theme(primary="#0a7a4f", primary_fg="#ffffff", radius="10px")
    routes = [
        Route("/", Landing),
        Shell(AppShell, "/b/[business_id]", [
            Route("/", DashboardPage),
            Route("/trips", TripsPage),
            Route("/inbox", InboxPage),
            Route("/resources", ResourcesPage),
            Route("/partners", PartnersPage),
            Route("/pricing", PricingPage),
            Route("/finance", FinancePage),
            Route("/customers", CustomersPage),
            Route("/agent-log", AgentLogPage),
            Route("/agent-orders", AgentOrdersPage),
            Route("/simulator", SimulatorPage),
            Route("/admin", AdminPage),
        ]),
    ]
    not_found = NotFoundPage
