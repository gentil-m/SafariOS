"""The chrome. Scaffold draws sign-in, the rail, Search, Workpeg AI, the business
switcher, the top bar and the phone layout; this file only fills its slots.

Every NavItem here has a matching Route in main.py. The rail is grouped by the
operator's own jobs, so the page a person needs is findable under the job they
are doing rather than under an internal module name.
"""
from workpeg.ui import (
    Shell, Outlet, Text, Column, biz_url, set_color_scheme, store, workpeg,
)
from workpeg.ui.scaffold import Scaffold, NavItem, NavSection, NavFixed


class AppShell(Shell):
    async def on_mount(self):
        # Follow the device's light or dark setting, live.
        set_color_scheme("system")
        if not store.demo_data_loaded:
            try:
                tables = await workpeg.get_tables("safari-os")
                for alias in ["customers", "trips", "request_reviews"]:
                    table = next(
                        (t for t in tables
                         if t.get("alias", "") == alias
                         or t.get("name", "").lower().replace(" ", "_") == alias),
                        None,
                    )
                    if table is not None:
                        rows = await workpeg.get_rows(table["uuid"], limit=1000)
                        has_seed = False
                        for row in rows:
                            if row["data"].get("source", "") == "seed":
                                has_seed = True
                        if has_seed:
                            store.demo_data_loaded = True
                            break
            except Exception:
                pass

    def demo_banner(self):
        return Text(
            "DEMO DATA — Synthetic people, trips, suppliers and payments for testing only.",
            tone="warning",
            visible=store.demo_data_loaded,
        )

    def build(self):
        return Scaffold(
            NavSection(
                "Sales",
                NavItem("Trips", biz_url("/trips"), icon="route"),
                NavItem("Requests", biz_url("/requests"), icon="inbox"),
                NavItem("Inbox", biz_url("/inbox"), icon="inbox"),
                NavItem("Customers", biz_url("/customers"), icon="users"),
                NavItem("Finance", biz_url("/finance"), icon="cash"),
            ),
            NavSection(
                "Operations",
                NavItem("Resources", biz_url("/resources"), icon="car"),
                NavItem("Partners", biz_url("/partners"), icon="building"),
                NavItem("Pricing", biz_url("/pricing"), icon="tag"),
            ),
            NavSection(
                "Agents",
                NavItem("Agent log", biz_url("/agent-log"), icon="activity"),
                NavItem("Agent orders", biz_url("/agent-orders"),
                        icon="robot"),
            ),
            NavSection(
                "Setup",
                NavItem("Admin", biz_url("/admin"), icon="database"),
            ),
            fixed=NavFixed(
                NavItem("Dashboard", biz_url("/"), icon="layout-dashboard"),
            ),
            top_nav=Text("Safari OS", weight="semibold"),
            main=Column(self.demo_banner(), Outlet(), gap=12),
        )
