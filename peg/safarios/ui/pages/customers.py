"""Customers: the CRM list, one customer's profile, their trip history and their
preferences.

Reads `customers`, `trips`, `quotes` and `invoices`. Writes `customers` through
RowEditor (read-modify-write) and creates new customers with NewRecord, which
generates a `cus_` ref of our own so every link keeps addressing by ref.
"""
from workpeg.ui import ( App, Button, Column, Divider, Expanded, Icon, Input,
    Modal, Padding, Row, Spacer, State, Tab, Table, TableCell, TableHeader,
    TableRow, Tabs, Tag, Text, TextInput, biz_url, clock, http, location,
    navigate, on_table_change, set_interval, set_title, store, toast, workpeg,
)

from components import ( EmptyState, ErrorNote, FieldLine, LoadingState,
    MoneyText, NewRecord, PageHeader, RowEditor, StatusTag,
)
DEV_BACKEND_URL = "http://127.0.0.1:8787"
DEV_SYNC_TOKEN = "dev-local"
PROD_BACKEND_URL = ""
PROD_SYNC_TOKEN = ""
LIMIT = 500
RELATED_LIMIT = 1000

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"


class CustomersPage(App):
    tables = State({})
    customers = State([])
    trips = State([])
    invoices = State([])
    trip_counts = State({})
    paid_totals = State({})
    loading = State(True)
    syncing = State(False)
    error = State("")
    query = State("")
    customer_offset = State(0)
    customers_have_more = State(False)

    seen_sync_version = State(0)
    source_filter = State("real")
    real_count = State(0)
    demo_count = State(0)

    open_ref = State("")
    detail_open = State(False)
    tab = State(0)

    editing = State(False)
    edit_table = State("")
    edit_row_id = State(0)
    edit_draft = State({})

    adding = State(False)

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

    def row_for_workpeg(self, backend_row):
        data = {}
        for key in backend_row:
            value = backend_row[key]
            if key != "sync_state" and value is not None:
                data[key] = value
        return data

    def set_source_filter(self, value):
        self.source_filter = value

    def sort_newest(self, rows):
        return sorted(
            rows,
            key=lambda row: row["data"].get("updated_at", "") or row["data"].get("created_at", ""),
            reverse=True,
        )

    def rebuild_metrics(self):
        counts = {}
        trip_to_customer = {}
        for trip in self.trips:
            cref = trip["data"].get("customer_ref", "")
            tref = trip["data"].get("ref", "")
            if cref != "":
                counts[cref] = counts.get(cref, 0) + 1
            if tref != "" and cref != "":
                trip_to_customer[tref] = cref
        paid = {}
        for inv in self.invoices:
            if inv["data"].get("status", "") == "paid":
                tref = inv["data"].get("trip_ref", "")
                cref = trip_to_customer.get(tref, "")
                if cref != "":
                    paid[cref] = paid.get(cref, 0) + inv["data"].get("amount_usd", 0)
        self.trip_counts = counts
        self.paid_totals = paid
        real_c = 0
        demo_c = 0
        for row in self.customers:
            if row["data"].get("source", "") == "seed":
                demo_c = demo_c + 1
                if not store.demo_data_loaded:
                    store.demo_data_loaded = True
            else:
                real_c = real_c + 1
        self.real_count = real_c
        self.demo_count = demo_c

    def merge_backend_rows(self, peg_rows, backend_rows):
        by_ref = {}
        for row in peg_rows:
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

    async def on_mount(self):
        set_title("Tourists & Customers")
        self.seen_sync_version = store.sync_version
        set_interval(self.watch_sync, 2000)
        on_table_change(self.changed)
        await self.load()

    async def watch_sync(self):
        if store.sync_version != self.seen_sync_version:
            self.seen_sync_version = store.sync_version
            if not self.syncing:
                await self.load()

    async def changed(self, event):
        if self.syncing:
            return
        changed_uuid = event.get("table", "")
        if changed_uuid == "":
            await self.load()
        elif changed_uuid == self.tables.get("customers", ""):
            self.customers = await self.fetch("customers", LIMIT, self.customer_offset)
            self.customers_have_more = len(self.customers) == LIMIT
            self.rebuild_metrics()
        elif changed_uuid == self.tables.get("trips", ""):
            self.trips = await self.fetch("trips", RELATED_LIMIT, 0)
            self.rebuild_metrics()
        elif changed_uuid == self.tables.get("invoices", ""):
            self.invoices = await self.fetch("invoices", RELATED_LIMIT, 0)
            self.rebuild_metrics()

    async def load(self):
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
            peg_customers = await self.fetch("customers", LIMIT, self.customer_offset)
            peg_trips = await self.fetch("trips", RELATED_LIMIT, 0)
            peg_invoices = await self.fetch("invoices", RELATED_LIMIT, 0)
            if self.api_ready():
                try:
                    overview = await http.get(
                        self.api_base() + "/sync/db-overview?replica=customers,trips,invoices&db=none",
                        auth=self.api_token(),
                    )
                    rep = overview.get("replica", {})
                    self.customers = self.merge_backend_rows(peg_customers, rep.get("customers", []))
                    self.trips = self.merge_backend_rows(peg_trips, rep.get("trips", []))
                    self.invoices = self.merge_backend_rows(peg_invoices, rep.get("invoices", []))
                except Exception:
                    self.customers = peg_customers
                    self.trips = peg_trips
                    self.invoices = peg_invoices
            else:
                self.customers = peg_customers
                self.trips = peg_trips
                self.invoices = peg_invoices
            self.customers_have_more = len(peg_customers) == LIMIT
            self.rebuild_metrics()
            self.error = ""
        except Exception:
            self.error = "Could not load tourist records. Check your access and try again."
        self.loading = False

    async def sync_now(self):
        if not self.api_ready():
            toast("Backend is not configured for this environment.", kind="warning")
            return
        await self.pull_from_backend(False)

    async def pull_from_backend(self, silent):
        if self.syncing or not self.api_ready():
            return
        self.syncing = True
        try:
            exported = await http.get(
                self.api_base() + "/sync/export?tables=customers&includeSeed=false",
                auth=self.api_token(),
            )
        except Exception:
            if not silent:
                toast(
                    "Could not reach Safari OS backend (" + self.api_base() + ").",
                    kind="danger",
                )
            self.syncing = False
            return

        cust_uuid = self.tables.get("customers", "")
        remote_customers = exported.get("tables", {}).get("customers", [])
        added_count = 0
        updated = 0
        acked_refs = []

        if cust_uuid != "":
            try:
                existing_rows = await workpeg.get_rows(cust_uuid, limit=RELATED_LIMIT)
            except Exception:
                existing_rows = []
            by_ref = {}
            for row in existing_rows:
                rref = row["data"].get("ref", "")
                if rref != "":
                    by_ref[rref] = row
            to_add = []
            pos = clock.now()
            for brow in remote_customers:
                bref = brow.get("ref", "")
                if bref != "":
                    existing = by_ref.get(bref, None)
                    if existing is None:
                        to_add.append({"data": self.row_for_workpeg(brow), "position": pos})
                        pos = pos + 1
                    else:
                        b_upd = brow.get("updated_at", "") or ""
                        p_upd = existing["data"].get("updated_at", "") or ""
                        if b_upd > p_upd:
                            merged = {}
                            for key in existing["data"]:
                                merged[key] = existing["data"][key]
                            cleaned = self.row_for_workpeg(brow)
                            for key in cleaned:
                                merged[key] = cleaned[key]
                            try:
                                await workpeg.update_row(cust_uuid, existing["id"], {"data": merged})
                                updated = updated + 1
                            except Exception:
                                pass
                        acked_refs.append(bref)
            if len(to_add) > 0:
                try:
                    await workpeg.add_rows(cust_uuid, to_add)
                    added_count = len(to_add)
                    for item in to_add:
                        acked_refs.append(item["data"].get("ref", ""))
                except Exception:
                    for item in to_add:
                        try:
                            await workpeg.add_row(cust_uuid, item)
                            added_count = added_count + 1
                            acked_refs.append(item["data"].get("ref", ""))
                        except Exception:
                            pass
            if len(acked_refs) > 0:
                try:
                    await http.post(
                        self.api_base() + "/sync/ack",
                        {"tables": {"customers": acked_refs}},
                        auth=self.api_token(),
                    )
                except Exception:
                    pass

        await self.load()
        if added_count > 0 or updated > 0:
            if not silent:
                toast(
                    f"Synced {added_count} new, {updated} updated tourist(s) from Safari OS",
                    kind="success",
                )
        elif not silent:
            toast("Tourists refreshed from Safari OS", kind="info")
        self.syncing = False

    async def fetch(self, alias, limit, offset):
        if self.tables.get(alias, "") == "":
            return []
        return await workpeg.get_rows(
            self.tables.get(alias, ""), limit=limit, offset=offset
        )

    async def retry(self):
        self.loading = True
        await self.load()

    async def next_customer_page(self):
        if not self.customers_have_more:
            return
        next_offset = self.customer_offset + LIMIT
        self.loading = True
        try:
            rows = await self.fetch("customers", LIMIT, next_offset)
            self.error = ""
            if len(rows) == 0:
                self.customers_have_more = False
            else:
                self.customer_offset = next_offset
                self.customers = rows
                self.customers_have_more = len(rows) == LIMIT
        except Exception:
            self.error = "Could not load this page of tourists. Try again."
        self.loading = False

    async def previous_customer_page(self):
        if self.customer_offset == 0:
            return
        self.customer_offset = self.customer_offset - LIMIT
        await self.load()

    def set_query(self, value):
        self.query = value

    # --- lookups -----------------------------------------------------------

    def customer_by_ref(self, ref):
        return next((c for c in self.customers
                     if c["data"].get("ref", "") == ref), None)

    def trips_of(self, customer_ref):
        return [t for t in self.trips
                if t["data"].get("customer_ref", "") == customer_ref]

    def invoices_of(self, customer_ref):
        trip_refs = []
        for trip in self.trips_of(customer_ref):
            trip_refs.append(trip["data"].get("ref", ""))
        return [i for i in self.invoices
                if i["data"].get("trip_ref", "") in trip_refs]

    def trip_count_of(self, customer_ref):
        return self.trip_counts.get(customer_ref, 0)

    def paid_total(self, customer_ref):
        return self.paid_totals.get(customer_ref, 0)

    def matched(self):
        real_rows = []
        demo_rows = []
        needle = self.query.lower()
        for row in self.customers:
            if needle != "":
                name = row["data"].get("name", "").lower()
                email = row["data"].get("email", "").lower()
                country = row["data"].get("country", "").lower()
                source = row["data"].get("first_source", "").lower()
                if not (needle in name or needle in email or needle in country or needle in source):
                    continue
            if row["data"].get("source", "") == "seed":
                demo_rows.append(row)
            else:
                real_rows.append(row)
        real_sorted = self.sort_newest(real_rows)
        demo_sorted = self.sort_newest(demo_rows)
        if self.source_filter == "real":
            return real_sorted
        elif self.source_filter == "demo":
            return demo_sorted
        else:
            combined = []
            for row in real_sorted:
                combined.append(row)
            for row in demo_sorted:
                combined.append(row)
            return combined

    # --- navigation --------------------------------------------------------

    def open_customer(self, ref):
        self.open_ref = ref
        self.tab = 0
        self.editing = False
        self.detail_open = True

    def close_customer(self):
        self.detail_open = False
        self.editing = False

    def go_admin(self):
        navigate(biz_url("/admin"))

    def set_tab(self, value):
        self.tab = value

    # --- edit --------------------------------------------------------------

    def edit_customer(self):
        row = self.customer_by_ref(self.open_ref)
        if row is None:
            return
        draft = {}
        for key in row["data"]:
            draft[key] = row["data"][key]
        self.edit_draft = draft
        self.edit_row_id = row["id"]
        self.edit_table = self.tables.get("customers", "")
        self.editing = True

    async def saved(self):
        self.editing = False
        self.customers = await self.fetch("customers", LIMIT, self.customer_offset)
        self.customers_have_more = len(self.customers) == LIMIT

    def customer_fields(self):
        return [
            {"name": "name", "label": "Name", "kind": "text"},
            {"name": "email", "label": "Email", "kind": "text"},
            {"name": "phone", "label": "Phone", "kind": "text"},
            {"name": "country", "label": "Country", "kind": "text"},
            {"name": "first_source", "label": "First source", "kind": "choice",
             "choices": self.source_choices()},
            {"name": "preferences", "label": "Preferences", "kind": "longtext"},
            {"name": "notes", "label": "Internal notes", "kind": "longtext"},
        ]

    def source_choices(self):
        return [
            {"value": "web", "label": "Website"},
            {"value": "whatsapp", "label": "WhatsApp"},
            {"value": "email", "label": "Email"},
            {"value": "phone", "label": "Phone"},
            {"value": "telegram", "label": "Telegram"},
        ]

    def new_fields(self):
        return [
            {"name": "name", "label": "Name", "kind": "text"},
            {"name": "email", "label": "Email", "kind": "text"},
            {"name": "phone", "label": "Phone", "kind": "text"},
            {"name": "country", "label": "Country", "kind": "text"},
            {"name": "first_source", "label": "How they reached us",
             "kind": "choice", "choices": self.source_choices(),
             "default": "phone"},
            {"name": "preferences", "label": "Preferences", "kind": "longtext"},
            {"name": "notes", "label": "Internal notes", "kind": "longtext"},
        ]

    def open_add(self):
        self.adding = True

    def close_add(self):
        self.adding = False

    async def created(self):
        self.adding = False
        self.customers = await self.fetch("customers", LIMIT, self.customer_offset)
        self.customers_have_more = len(self.customers) == LIMIT

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Tourists & Customers",
                    "Tourist accounts and direct bookings synchronized with Safari OS.",
                    Row(
                        Button("Sync", variant="outline-gray", icon="refresh",
                               on_click=self.sync_now,
                               disabled=self.syncing,
                               visible=self.tables.get("customers", "") != ""),
                        Button("Refresh", variant="outline-gray", icon="refresh",
                               on_click=self.retry),
                        Button("New tourist", icon="plus", on_click=self.open_add,
                               visible=self.tables.get("customers", "") != ""),
                        gap=8,
                    ),
                ),
                self.body(),
                self.detail_modal(),
                self.add_modal(),
                gap=24,
            ),
            all=24,
        )

    def filter_btn_real(self):
        if self.source_filter == "real":
            return Button(f"Real ({self.real_count})", variant="primary",
                          on_click=lambda: self.set_source_filter("real"))
        else:
            return Button(f"Real ({self.real_count})", variant="outline-gray",
                          on_click=lambda: self.set_source_filter("real"))

    def filter_btn_all(self):
        if self.source_filter == "all":
            return Button(f"All ({self.real_count + self.demo_count})", variant="primary",
                          on_click=lambda: self.set_source_filter("all"))
        else:
            return Button(f"All ({self.real_count + self.demo_count})", variant="outline-gray",
                          on_click=lambda: self.set_source_filter("all"))

    def filter_btn_demo(self):
        if self.source_filter == "demo":
            return Button(f"Demo ({self.demo_count})", variant="primary",
                          on_click=lambda: self.set_source_filter("demo"))
        else:
            return Button(f"Demo ({self.demo_count})", variant="outline-gray",
                          on_click=lambda: self.set_source_filter("demo"))

    def source_filter_bar(self):
        return Row(
            self.filter_btn_real(),
            self.filter_btn_all(),
            self.filter_btn_demo(),
            gap=8,
        )

    def body(self):
        if self.loading:
            return LoadingState("Loading customers...")
        elif self.tables.get("customers", "") == "" and len(self.customers) == 0:
            return EmptyState(
                "users", "No customer table in this business",
                "Open Admin and create the Workpeg tables. Customer records appear here when real tourist accounts are synced.",
                Button("Open Admin", variant="outline-gray",
                       on_click=self.go_admin),
            )
        else:
            return Column(
                ErrorNote(self.error),
                self.source_filter_bar(),
                Input(TextInput(value=self.query, on_change=self.set_query),
                      label="Search",
                      hint="Name, country or source — searches this page"),
                self.customer_table(),
                self.customer_pager(),
                gap=24,
            )

    def customer_pager(self):
        return Row(
            Text(f"Page {self.customer_offset // LIMIT + 1}", variant="caption"),
            Spacer(),
            Button("Previous", icon="chevron-left", variant="outline-gray",
                   disabled=self.customer_offset == 0,
                   on_click=self.previous_customer_page),
            Button("Next", icon="chevron-right", variant="outline-gray",
                   disabled=not self.customers_have_more,
                   on_click=self.next_customer_page),
            gap=8,
            align="center",
        )

    def customer_table(self):
        if len(self.matched()) == 0:
            return EmptyState(
                "users", "No customer matches",
                "Clear the search, browse another page, or add the customer who just called.",
                Button("New customer", variant="outline-gray",
                       on_click=self.open_add),
            )
        else:
            return Table(
                TableHeader(
                    TableCell(title="Customer"),
                    TableCell(title="Contact"),
                    TableCell(title="Country"),
                    TableCell(title="Trips"),
                    TableCell(title="Paid"),
                    TableCell(title=""),
                ),
                *[TableRow(
                    TableCell(title=c["data"].get("name", ""),
                              subtext=c["data"].get("first_source", "")),
                    TableCell(title=c["data"].get("email", "") or "—",
                              subtext=c["data"].get("phone", "") or ""),
                    TableCell(Text(c["data"].get("country", "") or "—")),
                    TableCell(Text(f"{self.trip_count_of(c['data'].get('ref', ''))}"),
                              align="end", nowrap=True),
                    TableCell(MoneyText(self.paid_total(
                        c["data"].get("ref", ""))), align="end", nowrap=True),
                    TableCell(
                        Button("", icon="chevron-right", variant="ghost-gray",
                               aria_label="Open customer",
                               on_click=lambda: self.open_customer(
                                   c["data"].get("ref", ""))),
                        align="end",
                    ),
                ) for c in self.matched()],
                sortable=True,
                page_size=25,
                footer=Text(f"{len(self.matched())} matches on this page",
                            variant="caption"),
            )

    def detail_modal(self):
        return Modal(
            self.detail_body(),
            open=self.detail_open, on_close=self.close_customer,
            title="Customer",
        )

    def detail_body(self):
        return Column(
            Tabs(
                Tab("Profile", self.tab_profile()),
                Tab("Trips", self.tab_trips()),
                Tab("Edit", self.tab_edit()),
                value=self.tab, on_change=self.set_tab,
            ),
            Row(Spacer(),
                Button("Close", variant="outline-gray",
                       on_click=self.close_customer)),
            gap=24,
        )

    def tab_profile(self):
        if self.customer_by_ref(self.open_ref) is None:
            return Text("This customer is no longer in the list — close and "
                        "refresh.", variant="muted")
        else:
            return self.profile_card()

    def profile_card(self):
        return Column(
            FieldLine("Name", self.open_data().get("name", "")),
            FieldLine("Email", self.open_data().get("email", "") or "—"),
            FieldLine("Phone", self.open_data().get("phone", "") or "—"),
            FieldLine("Country", self.open_data().get("country", "") or "—"),
            FieldLine("First source", self.open_data().get("first_source", "")),
            FieldLine("Trips", f"{len(self.trips_of(self.open_ref))}"),
            Row(
                Text("Paid to date", variant="muted"),
                MoneyText(self.paid_total(self.open_ref)),
                gap=16, align="center",
            ),
            Divider(),
            Text("Preferences", weight="semibold"),
            Text(self.open_data().get("preferences", "") or "Nothing recorded.",
                 variant="muted"),
            Text("Internal notes", weight="semibold"),
            Text(self.open_data().get("notes", "") or "Nothing recorded.",
                 variant="muted"),
            gap=12,
        )

    def open_data(self):
        if self.customer_by_ref(self.open_ref) is None:
            return {}
        return self.customer_by_ref(self.open_ref)["data"]

    def tab_trips(self):
        if len(self.trips_of(self.open_ref)) == 0:
            return EmptyState(
                "route", "No trip with this customer yet",
                "A trip file appears here as soon as a request is turned into "
                "one, whatever the channel.",
                Button("Close", variant="outline-gray",
                       on_click=self.close_customer),
            )
        else:
            return Column(
                *[self.trip_line(trip) for trip in self.trips_of(self.open_ref)],
                gap=8,
            )

    def trip_line(self, trip):
        return Row(
            Icon("route", size=16),
            Expanded(
                Column(
                    Text(trip["data"].get("title", ""), weight="medium"),
                    Text(trip["data"].get("channel", "") + " · "
                         + str(trip["data"].get("start_date", "") or "no date"),
                         variant="caption"),
                    gap=4,
                ),
            ),
            StatusTag(trip["data"].get("status", "draft")),
            gap=16, align="center",
        )

    def tab_edit(self):
        if not self.editing:
            return Column(
                Text("Saving rewrites this customer file. Every column the row "
                     "already holds is kept: the editor copies the whole row "
                     "first.", variant="muted"),
                Row(Spacer(),
                    Button("Edit this customer", icon="edit",
                           on_click=self.edit_customer)),
                gap=16,
            )
        else:
            return RowEditor(
                table=self.edit_table,
                row_id=self.edit_row_id,
                draft=self.edit_draft,
                fields=self.customer_fields(),
                on_done=self.saved,
                alias="customers",
            )

    def add_modal(self):
        return Modal(
            Column(
                Text("The customer gets a ref of its own, so every trip, quote "
                     "and invoice can point at it without knowing Workpeg's row "
                     "ids.", variant="muted"),
                NewRecord(
                    table=self.tables.get("customers", ""),
                    prefix="cus",
                    fields=self.new_fields(),
                    on_done=self.created,
                    alias="customers",
                ),
                Row(Spacer(),
                    Button("Cancel", variant="outline-gray",
                           on_click=self.close_add)),
                gap=16,
            ),
            open=self.adding, on_close=self.close_add,
            title="New customer",
        )
