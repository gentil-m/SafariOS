"""Dashboard: four key figures and the alerts worth acting on today.

Reads `payments`, `invoices`, `trips`, `vehicles`, `incidents`,
`agent_orders` and `channel_messages`. Writes nothing — every figure here is a
read of the tables the other pages own, so the Dashboard can never disagree with
the page that produced the data.
"""
from workpeg.ui import ( App, Button, Column, Expanded, Icon, Padding, Row,
    State, Text, Wrap, biz_url, dates, navigate, on_table_change, set_title,
    workpeg,
)

from components import ( EmptyState, ErrorNote, HelpNote, LoadingState,
    MoneyStat, PageHeader, Section, Stat, StatusTag,
)
LIMIT = 500

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"


class DashboardPage(App):
    tables = State({})
    subscribed_tables = State([])
    payments = State([])
    invoices = State([])
    trips = State([])
    vehicles = State([])
    incidents = State([])
    orders = State([])
    messages = State([])
    loading = State(True)
    error = State("")

    async def on_mount(self):
        set_title("Dashboard")
        await self.load()

    async def changed(self, event):
        await self.load()

    async def load(self):
        try:
            found = await workpeg.get_tables(NAMESPACE)
            by_alias = {}
            for table in found:
                alias = table.get("name", "").lower().replace(" ", "_")
                if alias == "trajets_(fixed_route_prices)":
                    alias = "trajets"
                elif alias == "permit_types_(rdb)":
                    alias = "permit_types"
                by_alias[alias] = table["uuid"]
            self.tables = by_alias
            for alias in [
                "payments", "invoices", "trips", "vehicles", "incidents",
                "agent_orders", "channel_messages",
            ]:
                uuid = by_alias.get(alias, "")
                if uuid != "" and uuid not in self.subscribed_tables:
                    on_table_change(self.changed, table=uuid)
                    self.subscribed_tables = self.subscribed_tables + [uuid]
            self.payments = await self.fetch("payments")
            self.invoices = await self.fetch("invoices")
            self.trips = await self.fetch("trips")
            self.vehicles = await self.fetch("vehicles")
            self.incidents = await self.fetch("incidents")
            self.orders = await self.fetch("agent_orders")
            self.messages = await self.fetch("channel_messages")
            self.error = ""
        except Exception:
            self.error = "Could not load the dashboard. Check your access and try again."
        self.loading = False

    async def fetch(self, alias):
        if self.tables.get(alias, "") == "":
            return []
        return await workpeg.get_rows(self.tables.get(alias, ""), limit=LIMIT)

    async def retry(self):
        self.loading = True
        await self.load()

    # --- figures -----------------------------------------------------------

    def revenue(self):
        total = 0
        for row in self.payments:
            if row["data"].get("status", "") == "succeeded":
                total = total + row["data"].get("amount_usd", 0)
        return total

    def in_progress(self):
        count = 0
        for row in self.trips:
            status = row["data"].get("status", "")
            if status == "in_progress" or status == "confirmed":
                count = count + 1
        return count

    def unpaid_total(self):
        total = 0
        for row in self.invoices:
            status = row["data"].get("status", "")
            if status == "issued" or status == "partially_paid" or status == "overdue":
                total = total + row["data"].get("amount_usd", 0)
        return total

    def unpaid_count(self):
        count = 0
        for row in self.invoices:
            status = row["data"].get("status", "")
            if status == "issued" or status == "partially_paid" or status == "overdue":
                count = count + 1
        return count

    def vehicles_down(self):
        count = 0
        for row in self.vehicles:
            status = row["data"].get("status", "")
            if status == "maintenance" or status == "broken":
                count = count + 1
        return count

    def fleet_size(self):
        return len(self.vehicles)

    def open_incidents(self):
        return [r for r in self.incidents
                if r["data"].get("status", "") != "resolved"]

    def pending_orders(self):
        return [r for r in self.orders
                if r["data"].get("status", "") == "pending"]

    def unprocessed_messages(self):
        return [r for r in self.messages
                if not r["data"].get("processed", False)]

    def overdue_invoices(self):
        today = dates.today("Africa/Kigali")
        found = []
        for row in self.invoices:
            status = row["data"].get("status", "")
            due = row["data"].get("due_date", "")
            if status == "paid" or status == "draft":
                pass
            elif due != "" and due < today:
                found.append(row)
            elif status == "overdue":
                found.append(row)
        return found

    def trip_title(self, ref):
        found = next((t for t in self.trips
                      if t["data"].get("ref", "") == ref), None)
        if found is None:
            return "Trip " + ref
        return found["data"].get("title", ref)

    def has_tables(self):
        return self.tables.get("trips", "") != ""

    # --- navigation --------------------------------------------------------

    def go_trips(self):
        navigate(biz_url("/trips"))

    def go_finance(self):
        navigate(biz_url("/finance"))

    def go_orders(self):
        navigate(biz_url("/agent-orders"))

    def go_resources(self):
        navigate(biz_url("/resources"))

    def go_admin(self):
        navigate(biz_url("/admin"))

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Today",
                    "The four numbers that matter, then what needs a decision.",
                    Button("Refresh", variant="outline-gray", icon="refresh",
                           on_click=self.retry),
                ),
                self.body(),
                gap=24,
            ),
            all=24,
        )

    def body(self):
        if self.loading:
            return LoadingState("Reading the tables...")
        elif not self.has_tables():
            return EmptyState(
                "database", "This business has no tables yet",
                "Open Admin and create the Workpeg tables. This dashboard fills with this business's real records.",
                Button("Open Admin", variant="outline-gray",
                       on_click=self.go_admin),
            )
        else:
            return Column(
                ErrorNote(self.error),
                self.figures(),
                self.alerts(),
                self.example_questions(),
                gap=24,
            )

    def figures(self):
        return Wrap(
            MoneyStat("Revenue collected", self.revenue(),
                      f"{len(self.payments)} payments recorded", "cash"),
            Stat("Trips live", f"{self.in_progress()}",
                 f"{len(self.trips)} trip files in total", "route"),
            MoneyStat("Unpaid", self.unpaid_total(),
                      f"{self.unpaid_count()} invoices open", "receipt"),
            Stat("Vehicles unavailable", f"{self.vehicles_down()}",
                 f"of {self.fleet_size()} in the fleet", "car"),
            spacing=16, run_spacing=16,
        )

    def alerts(self):
        return Section(
            "Alerts",
            "Everything that is waiting on a person, in one place.",
            Column(
                self.incident_alert(),
                self.order_alert(),
                self.invoice_alert(),
                self.message_alert(),
                gap=8,
            ),
        )

    def incident_alert(self):
        if len(self.open_incidents()) == 0:
            return self.quiet_line("No open incident on any trip.")
        else:
            return Row(
                Icon("alert-triangle", size=16),
                Expanded(Text(f"{len(self.open_incidents())} incident(s) still "
                              f"open on live trips")),
                StatusTag("needs_operator"),
                gap=8, align="center",
            )

    def order_alert(self):
        if len(self.pending_orders()) == 0:
            return self.quiet_line("No agent order waiting for approval.")
        else:
            return Row(
                Icon("robot", size=16),
                Expanded(Text(f"{len(self.pending_orders())} agent order(s) "
                              f"waiting for a decision")),
                Button("Review", variant="outline-gray",
                       on_click=self.go_orders),
                gap=8, align="center",
            )

    def invoice_alert(self):
        if len(self.overdue_invoices()) == 0:
            return self.quiet_line("No invoice is past its due date.")
        else:
            return Row(
                Icon("receipt", size=16),
                Expanded(Text(f"{len(self.overdue_invoices())} invoice(s) past "
                              f"the due date")),
                Button("Open finance", variant="outline-gray",
                       on_click=self.go_finance),
                gap=8, align="center",
            )

    def message_alert(self):
        if len(self.unprocessed_messages()) == 0:
            return self.quiet_line("No customer message left unanswered.")
        else:
            return Row(
                Icon("inbox", size=16),
                Expanded(Text(f"{len(self.unprocessed_messages())} message(s) "
                              f"not processed yet")),
                Button("Open inbox", variant="outline-gray",
                       on_click=self.go_inbox),
                gap=8, align="center",
            )

    def go_inbox(self):
        navigate(biz_url("/inbox"))

    def quiet_line(self, text):
        return Row(
            Icon("circle-check", size=16),
            Expanded(Text(text, variant="muted")),
            gap=8, align="center",
        )

    def example_questions(self):
        return Section(
            "Ask the operator assistant",
            "Open Workpeg AI and pick the skill that matches the question, or "
            "ask one of these questions about this business's real records.",
            Column(
                Row(Icon("message-circle", size=16),
                    Text("who is free tomorrow?"), gap=8, align="center"),
                Row(Icon("message-circle", size=16),
                    Text("remind unpaid invoices"), gap=8, align="center"),
                Row(Icon("message-circle", size=16),
                    Text("weekly report"), gap=8, align="center"),
                HelpNote("The assistant reads the same tables this page reads, "
                         "through the 22 declared actions. It drafts reminders "
                         "and answers questions; every write stays a decision "
                         "of the operator."),
                gap=12,
            ),
        )
