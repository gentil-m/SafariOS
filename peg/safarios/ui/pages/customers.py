"""Customers: the CRM list, one customer's profile, their trip history and their
preferences.

Reads `customers`, `trips`, `quotes` and `invoices`. Writes `customers` through
RowEditor (read-modify-write) and creates new customers with NewRecord, which
generates a `cus_` ref of our own so every link keeps addressing by ref.
"""
from workpeg.ui import ( App, Button, Column, Divider, Expanded, Icon, Input,
    Modal, Padding, Row, Spacer, State, Tab, Table, TableCell, TableHeader,
    TableRow, Tabs, Text, TextInput, biz_url, navigate, on_table_change,
    set_title, store, workpeg,
)

from components import ( EmptyState, ErrorNote, FieldLine, LoadingState,
    MoneyText, NewRecord, PageHeader, RowEditor, StatusTag,
)
LIMIT = 500

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"


class CustomersPage(App):
    tables = State({})
    customers = State([])
    trips = State([])
    quotes = State([])
    invoices = State([])
    loading = State(True)
    error = State("")
    query = State("")

    open_ref = State("")
    detail_open = State(False)
    tab = State(0)

    editing = State(False)
    edit_table = State("")
    edit_row_id = State(0)
    edit_draft = State({})

    adding = State(False)

    async def on_mount(self):
        store.page_title = "Customers"
        set_title("Customers")
        on_table_change(self.changed)
        await self.load()

    async def changed(self, event):
        await self.load()

    async def load(self):
        try:
            found = await workpeg.get_tables(NAMESPACE)
            by_alias = {}
            for table in found:
                by_alias[table.get("alias", "")] = table["uuid"]
            self.tables = by_alias
            self.customers = await self.fetch("customers")
            self.trips = await self.fetch("trips")
            self.quotes = await self.fetch("quotes")
            self.invoices = await self.fetch("invoices")
            self.error = ""
        except Exception as e:
            self.error = e.message
        self.loading = False

    async def fetch(self, alias):
        if self.tables.get(alias, "") == "":
            return []
        return await workpeg.get_rows(self.tables.get(alias, ""), limit=LIMIT)

    async def retry(self):
        self.loading = True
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

    def paid_total(self, customer_ref):
        total = 0
        for invoice in self.invoices_of(customer_ref):
            if invoice["data"].get("status", "") == "paid":
                total = total + invoice["data"].get("amount_usd", 0)
        return total

    def matched(self):
        if self.query == "":
            return self.customers
        else:
            needle = self.query.lower()
            found = []
            for row in self.customers:
                name = row["data"].get("name", "").lower()
                email = row["data"].get("email", "").lower()
                country = row["data"].get("country", "").lower()
                if needle in name or needle in email or needle in country:
                    found.append(row)
            return found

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
        await self.load()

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
        await self.load()

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Customers",
                    "Everyone who travels with Safari OS, and what they asked for.",
                    Button("New customer", icon="plus", on_click=self.open_add,
                           visible=self.tables.get("customers", "") != ""),
                ),
                self.body(),
                self.detail_modal(),
                self.add_modal(),
                gap=24,
            ),
            all=24,
        )

    def body(self):
        if self.loading:
            return LoadingState("Loading customers...")
        elif self.tables.get("customers", "") == "":
            return EmptyState(
                "users", "No customer table in this business",
                "Open Admin and run Table setup once, then load the demo data.",
                Button("Open Admin", variant="outline-gray",
                       on_click=self.go_admin),
            )
        else:
            return Column(
                ErrorNote(self.error),
                Input(TextInput(value=self.query, on_change=self.set_query),
                      label="Search",
                      hint="Name, email or country — filters the rows already "
                           "loaded"),
                self.customer_table(),
                gap=24,
            )

    def customer_table(self):
        if len(self.matched()) == 0:
            return EmptyState(
                "users", "No customer matches",
                "Clear the search, or add the customer who just called.",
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
                    TableCell(Text(f"{len(self.trips_of(c['data'].get('ref', '')))}"),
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
                footer=Text(f"{len(self.matched())} of {len(self.customers)} "
                            f"customers", variant="caption"),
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
                ),
                Row(Spacer(),
                    Button("Cancel", variant="outline-gray",
                           on_click=self.close_add)),
                gap=16,
            ),
            open=self.adding, on_close=self.close_add,
            title="New customer",
        )
