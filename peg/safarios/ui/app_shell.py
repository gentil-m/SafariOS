"""The chrome. Scaffold draws sign-in, the rail, Search, Workpeg AI, the business
switcher, the top bar and the phone layout; this file only fills its slots.

Every NavItem here has a matching Route in main.py. The rail is grouped by the
operator's own jobs, so the page a person needs is findable under the job they
are doing rather than under an internal module name.
"""
from workpeg.ui import Shell, Outlet, Text, biz_url, set_color_scheme, store
from workpeg.ui.scaffold import Scaffold, NavItem, NavSection, NavFixed


class AppShell(Shell):

    async def on_mount(self):
        # Follow the device's light or dark setting, live.
        set_color_scheme("system")

    def build(self):
        return Scaffold(
            NavSection(
                "Sales",
                NavItem("Trips", biz_url("/trips"), icon="route"),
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
                NavItem("Simulator", biz_url("/simulator"), icon="flask"),
            ),
            NavSection(
                "Setup",
                NavItem("Admin", biz_url("/admin"), icon="database"),
            ),
            fixed=NavFixed(
                NavItem("Dashboard", biz_url("/"), icon="layout-dashboard"),
            ),
            top_nav=Text(store.page_title, weight="semibold"),
            main=Outlet(),
        )
