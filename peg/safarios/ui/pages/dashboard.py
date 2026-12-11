"""Dashboard: four key figures and the alerts worth acting on today.

Reads `payments`, `invoices`, `trips`, `vehicles`, `incidents`,
`agent_orders` and `channel_messages`. Writes nothing — every figure here is a
read of the tables the other pages own, so the Dashboard can never disagree with
the page that produced the data.
"""
from workpeg.ui import ( App, Button, Column, Expanded, Icon, Padding, Row,
    State, Text, Wrap, biz_url, dates, http, location, navigate,
    on_table_change, set_interval, set_title, store, workpeg,
)

from components import ( EmptyState, ErrorNote, HelpNote, LoadingState,
    MoneyStat, PageHeader, Section, Stat, StatusTag,
)
DEV_BACKEND_URL = "http://127.0.0.1:8787"
DEV_SYNC_TOKEN = "dev-local"
PROD_BACKEND_URL = ""
PROD_SYNC_TOKEN = ""
LIMIT = 500

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"


class DashboardPage(App):
    tables = State({})
    payments = State([])
    invoices = State([])
    trips = State([])
    vehicles = State([])
    incidents = State([])
    orders = State([])
    messages = State([])
    loading = State(True)
    busy = State(False)
    error = State("")
    seen_sync_version = State(0)
    db_summary = State({})
    db_connected = State(False)

    def is_dev_host(self):
        host = location.hostname
        return "dev.workpeg.com" in host or host == "localhost" or host == "127.0.0.1"

    def api_base(self):
        if self.is_dev_host():
            return DEV_BACKEND_URL.rstrip("/")
        return PROD_BACKEND_URL.rstrip("/")

    def api_token(self):
        if self.is_dev_host():
            return DEV_SYNC_TOKEN
        return PROD_SYNC_TOKEN

    def api_ready(self):
        return self.api_base() != "" and self.api_token() != ""

    def merge_backend_rows(self, peg_rows, backend_rows):
        by_ref = {}
        for row in peg_rows:
            if row["data"].get("source", "") != "seed":
                rref = row["data"].get("ref", "")
                if rref != "":
                    by_ref[rref] = row
        for brow in backend_rows:
            bref = brow.get("ref", "")
            if bref != "":
                existing = by_ref.get(bref, None)
                if existing is None:
                    by_ref[bref] = {"id": 0, "data": brow}
                else:
                    b_upd = brow.get("updated_at", "") or ""
                    p_upd = existing["data"].get("updated_at", "") or ""
                    if b_upd >= p_upd:
                        by_ref[bref] = {"id": existing["id"], "data": brow}
        out = []
        for key in by_ref:
            out.append(by_ref[key])
        return out

    def table_alias(self, table):
        alias = table.get("declared_alias", "")
        if alias == "":
            alias = table.get("alias", "")
        if alias != "":
            return alias
        name = table.get("name", "").lower().replace(" ", "_")
        if name == "trajets_(fixed_route_prices)":
            return "trajets"
        elif name == "permit_types_(rdb)":
            return "permit_types"
        return name

    async def on_mount(self):
        set_title("Dashboard")
        self.seen_sync_version = store.sync_version
        set_interval(self.watch_sync, 2000)
        on_table_change(self.changed)
        await self.load()

    async def watch_sync(self):
        if store.sync_version != self.seen_sync_version:
            self.seen_sync_version = store.sync_version
            if not self.busy:
                await self.load()

    async def changed(self, event):
        if self.busy:
            return
        changed_uuid = event.get("table", "")
        if changed_uuid == "":
            await self.load()
        elif changed_uuid == self.tables.get("payments", ""):
            self.payments = await self.fetch_all("payments")
        elif changed_uuid == self.tables.get("invoices", ""):
            self.invoices = await self.fetch_all("invoices")
        elif changed_uuid == self.tables.get("trips", ""):
            self.trips = await self.fetch("trips")
        elif changed_uuid == self.tables.get("vehicles", ""):
            self.vehicles = await self.fetch("vehicles")
        elif changed_uuid == self.tables.get("incidents", ""):
            self.incidents = await self.fetch("incidents")
        elif changed_uuid == self.tables.get("agent_orders", ""):
            self.orders = await self.fetch("agent_orders")
        elif changed_uuid == self.tables.get("channel_messages", ""):
            self.messages = await self.fetch("channel_messages")

    async def load(self):
        if self.busy:
            return
        self.busy = True
        try:
            if len(self.tables) == 0:
                by_alias = {}
                try:
                    found = await workpeg.get_tables(NAMESPACE)
                    for table in found:
                        by_alias[self.table_alias(table)] = table["uuid"]
                except Exception:
                    pass
                self.tables = by_alias
            peg_payments = await self.fetch_all("payments")
            peg_invoices = await self.fetch_all("invoices")
            peg_trips = await self.fetch("trips")
            self.vehicles = await self.fetch("vehicles")
            peg_incidents = await self.fetch("incidents")
            peg_orders = await self.fetch("agent_orders")
            peg_messages = await self.fetch("channel_messages")

            if self.api_ready():
                try:
                    overview = await http.get(
                        self.api_base()
                        + "/sync/db-overview?replica=payments,invoices,trips,incidents,agent_orders,channel_messages&db=summary",
                        auth=self.api_token(),
                    )
                    rep = overview.get("replica", {})
                    self.db_summary = overview.get("summary", {})
                    self.db_connected = True
                    self.payments = self.merge_backend_rows(peg_payments, rep.get("payments", []))
                    self.invoices = self.merge_backend_rows(peg_invoices, rep.get("invoices", []))
                    self.trips = self.merge_backend_rows(peg_trips, rep.get("trips", []))
                    self.incidents = self.merge_backend_rows(peg_incidents, rep.get("incidents", []))
                    self.orders = self.merge_backend_rows(peg_orders, rep.get("agent_orders", []))
                    self.messages = self.merge_backend_rows(peg_messages, rep.get("channel_messages", []))
                except Exception:
                    self.payments = peg_payments
                    self.invoices = peg_invoices
                    self.trips = peg_trips
                    self.incidents = peg_incidents
                    self.orders = peg_orders
                    self.messages = peg_messages
            else:
                self.payments = peg_payments
                self.invoices = peg_invoices
                self.trips = peg_trips
                self.incidents = peg_incidents
                self.orders = peg_orders
                self.messages = peg_messages
            self.error = ""
        except Exception:
            self.error = "Could not load the dashboard. Check your access and try again."
        self.busy = False
        self.loading = False

    async def fetch(self, alias):
        if self.tables.get(alias, "") == "":
            return []
        return await workpeg.get_rows(self.tables.get(alias, ""), limit=LIMIT)

    async def fetch_all(self, alias):
        # Money totals must cover every row, not only the newest window.
        uuid = self.tables.get(alias, "")
        if uuid == "":
            return []
        rows = []
        offset = 0
        while True:
            page = await workpeg.get_rows(uuid, limit=LIMIT, offset=offset)
            for row in page:
                rows.append(row)
            if len(page) < LIMIT:
                break
            offset = offset + LIMIT
        return rows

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
        return self.tables.get("trips", "") != "" or self.db_connected

    def go_live_db(self):
        navigate(biz_url("/live-db"))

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
                      f"{len(self.payments)} payment(s) · {self.db_summary.get('standalonePayments', 0)} deposit(s)", "cash"),
            Stat("Real trips (DB)", f"{len(self.trips)}",
                 f"{self.in_progress()} live · {self.db_summary.get('quotes', 0)} quote(s)", "route"),
            MoneyStat("Unpaid", self.unpaid_total(),
                      f"{self.unpaid_count()} invoice(s) open · {self.db_summary.get('partnerPayouts', 0)} payout(s)", "receipt"),
            Stat("Database records", f"{self.db_summary.get('assistants', 0)} assistants",
                 f"{self.db_summary.get('inquiryResponses', 0)} form responses · {self.db_summary.get('travelDocuments', 0)} docs", "database"),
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
