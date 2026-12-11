"""Partners: accommodation partners, the national parks, the RDB permit types and
the permit inventory per day.

Reads `accommodations`, `parks`, `permit_types`, `permit_inventory` and
`locations`. Writes `accommodations` and `permit_inventory` through RowEditor —
the room price and the commission are the two numbers the operator renegotiates
most often, and the daily quota is the one that decides whether a trek can be
sold.
"""
from workpeg.ui import ( App, Button, Column, Modal, Padding, Row, Spacer,
    State, Tab, Table, TableCell, TableHeader, TableRow, Tabs, Text, biz_url,
    navigate, on_table_change, set_title, workpeg,
)

from components import ( DateText, EmptyState, ErrorNote, HelpNote,
    LoadingState, MoneyText, PageHeader, RowEditor, Section, StatusTag,
)

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"

# How many rows this page reads. Every read of data people create is windowed.
LIMIT = 500


class PartnersPage(App):
    tables = State({})
    accommodations = State([])
    parks = State([])
    permit_types = State([])
    permit_inventory = State([])
    locations = State([])
    location_names = State({})
    park_names = State({})
    permit_names = State({})
    loading = State(True)
    busy = State(False)
    error = State("")

    editing = State(False)
    edit_table = State("")
    edit_alias = State("")
    edit_row_id = State(0)
    edit_draft = State({})
    edit_kind = State("")
    edit_title = State("")

    adding = State(False)
    add_kind = State("")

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

    def rebuild_indexes(self):
        locs = {}
        for row in self.locations:
            ref = row["data"].get("ref", "")
            if ref != "":
                locs[ref] = row["data"].get("name", ref)
        prks = {}
        for row in self.parks:
            ref = row["data"].get("ref", "")
            if ref != "":
                prks[ref] = row["data"].get("name", ref)
        pmts = {}
        for row in self.permit_types:
            ref = row["data"].get("ref", "")
            if ref != "":
                pmts[ref] = row["data"].get("name", ref)
        self.location_names = locs
        self.park_names = prks
        self.permit_names = pmts

    async def on_mount(self):
        set_title("Partners")
        on_table_change(self.changed)
        await self.load()

    async def changed(self, event):
        if self.busy:
            return
        changed_uuid = event.get("table", "")
        if changed_uuid == "":
            await self.load()
        elif changed_uuid == self.tables.get("accommodations", ""):
            self.accommodations = await self.fetch("accommodations")
        elif changed_uuid == self.tables.get("parks", ""):
            self.parks = await self.fetch("parks")
            self.rebuild_indexes()
        elif changed_uuid == self.tables.get("permit_types", ""):
            self.permit_types = await self.fetch("permit_types")
            self.rebuild_indexes()
        elif changed_uuid == self.tables.get("permit_inventory", ""):
            self.permit_inventory = await self.fetch("permit_inventory")
        elif changed_uuid == self.tables.get("locations", ""):
            self.locations = await self.fetch("locations")
            self.rebuild_indexes()

    async def load(self):
        if self.busy:
            return
        self.busy = True
        try:
            found = await workpeg.get_tables(NAMESPACE)
            by_alias = {}
            for table in found:
                by_alias[self.table_alias(table)] = table["uuid"]
            self.tables = by_alias
            self.accommodations = await self.fetch("accommodations")
            self.parks = await self.fetch("parks")
            self.permit_types = await self.fetch("permit_types")
            self.permit_inventory = await self.fetch("permit_inventory")
            self.locations = await self.fetch("locations")
            self.rebuild_indexes()
            self.error = ""
        except Exception:
            self.error = "Could not load partner records. Check your access and try again."
        self.busy = False
        self.loading = False

    async def fetch(self, alias):
        if self.tables.get(alias, "") == "":
            return []
        return await workpeg.get_rows(self.tables.get(alias, ""), limit=LIMIT)

    async def retry(self):
        self.loading = True
        await self.load()

    def go_admin(self):
        navigate(biz_url("/admin"))

    # --- lookups -----------------------------------------------------------

    def place_name(self, ref):
        if ref == "":
            return "—"
        return self.location_names.get(ref, ref)

    def park_name(self, ref):
        if ref == "":
            return "—"
        return self.park_names.get(ref, ref)

    def permit_name(self, ref):
        if ref == "":
            return "—"
        return self.permit_names.get(ref, ref)

    def inventory_of(self, permit_ref):
        return [r for r in self.permit_inventory
                if r["data"].get("permit_type_ref", "") == permit_ref]

    def remaining(self, row):
        total = row["data"].get("total", 0)
        held = row["data"].get("held", 0)
        sold = row["data"].get("sold", 0)
        left = total - held - sold
        if left < 0:
            return 0
        return left

    def commission_total(self):
        total = 0
        for row in self.accommodations:
            price = row["data"].get("price_per_night_usd", 0)
            rooms = row["data"].get("rooms_total", 0)
            pct = row["data"].get("commission_pct", 0)
            total = total + int(price * rooms * pct / 100)
        return total

    # --- edit --------------------------------------------------------------

    def edit_price(self, row_id, label):
        row = next((r for r in self.accommodations if r["id"] == row_id), None)
        if row is None:
            return
        draft = {}
        for key in row["data"]:
            draft[key] = row["data"][key]
        self.edit_draft = draft
        self.edit_row_id = row_id
        self.edit_table = self.tables.get("accommodations", "")
        self.edit_alias = "accommodations"
        self.edit_kind = "accommodation"
        self.edit_title = label
        self.editing = True

    def edit_inventory(self, row_id, label):
        row = next((r for r in self.permit_inventory if r["id"] == row_id), None)
        if row is None:
            return
        draft = {}
        for key in row["data"]:
            draft[key] = row["data"][key]
        self.edit_draft = draft
        self.edit_row_id = row_id
        self.edit_table = self.tables.get("permit_inventory", "")
        self.edit_alias = "permit_inventory"
        self.edit_kind = "inventory"
        self.edit_title = label
        self.editing = True

    async def saved(self):
        self.editing = False
        if self.edit_kind == "accommodation":
            self.accommodations = await self.fetch("accommodations")
        else:
            self.permit_inventory = await self.fetch("permit_inventory")

    def close_edit(self):
        self.editing = False

    def edit_fields(self):
        if self.edit_kind == "accommodation":
            return [
                {"name": "tier", "label": "Tier", "kind": "choice",
                 "choices": self.tier_choices()},
                {"name": "price_per_night_usd", "label": "Price per night",
                 "kind": "money"},
                {"name": "rooms_total", "label": "Rooms we can sell",
                 "kind": "number"},
                {"name": "commission_pct", "label": "Commission",
                 "kind": "percent"},
                {"name": "contact_email", "label": "Contact email",
                 "kind": "text"},
                {"name": "contact_phone", "label": "Contact phone",
                 "kind": "text"},
            ]
        else:
            return [
                {"name": "total", "label": "Released that day", "kind": "number"},
                {"name": "held", "label": "Held", "kind": "number"},
                {"name": "sold", "label": "Sold", "kind": "number"},
            ]

    def tier_choices(self):
        return [
            {"value": "budget", "label": "Budget"},
            {"value": "mid", "label": "Mid-range"},
            {"value": "luxury", "label": "Luxury"},
        ]

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Partners",
                    "Hotels we sell, parks we visit, and the permits we can hold.",
                    Button("Refresh", variant="outline-gray", icon="refresh",
                           on_click=self.retry),
                ),
                self.body(),
                self.edit_modal(),
                gap=24,
            ),
            all=24,
        )

    def body(self):
        if self.loading:
            return LoadingState("Loading partners...")
        elif self.tables.get("accommodations", "") == "":
            return EmptyState(
                "building", "No partner tables in this business",
                "Open Admin and create the Workpeg tables. Add this business's real partner records to see them here.",
                Button("Open Admin", variant="outline-gray",
                       on_click=self.go_admin),
            )
        else:
            return Column(
                ErrorNote(self.error),
                Tabs(
                    Tab("Accommodations", self.accommodation_table()),
                    Tab("Parks", self.park_table()),
                    Tab("Permits", self.permit_tab()),
                ),
                gap=24,
            )

    def accommodation_table(self):
        return Column(
            Table(
                TableHeader(
                    TableCell(title="Hotel"),
                    TableCell(title="Place"),
                    TableCell(title="Tier"),
                    TableCell(title="Per night"),
                    TableCell(title="Rooms"),
                    TableCell(title="Commission"),
                    TableCell(title=""),
                ),
                *[TableRow(
                    TableCell(title=a["data"].get("name", ""),
                              subtext=a["data"].get("contact_email", "") or ""),
                    TableCell(Text(self.place_name(
                        a["data"].get("location_ref", "")))),
                    TableCell(Text(a["data"].get("tier", ""),
                                   variant="muted")),
                    TableCell(MoneyText(
                        a["data"].get("price_per_night_usd", 0)),
                        align="end", nowrap=True),
                    TableCell(Text(f"{a['data'].get('rooms_total', 0)}"),
                              align="end", nowrap=True),
                    TableCell(Text(f"{a['data'].get('commission_pct', 0)} %"),
                              align="end", nowrap=True),
                    TableCell(
                        Button("Edit", variant="ghost-gray",
                               on_click=lambda: self.edit_price(
                                   a["id"], a["data"].get("name", "hotel"))),
                        align="end",
                    ),
                ) for a in self.accommodations],
                search="Search hotels",
                sortable=True,
                page_size=25,
            ),
            HelpNote("Price per night is what the partner charges us, in US "
                     "cents. The quote adds the margin on top."),
        )

    def park_table(self):
        return Table(
            TableHeader(
                TableCell(title="Park"),
                TableCell(title="Entry fee"),
                TableCell(title="Opening hours"),
                TableCell(title="Status"),
            ),
            *[TableRow(
                TableCell(Text(p["data"].get("name", ""), weight="medium")),
                TableCell(MoneyText(p["data"].get("entry_fee_usd", 0)),
                          align="end", nowrap=True),
                TableCell(Text(p["data"].get("opening_hours", ""),
                               variant="muted")),
                TableCell(Row(
                    StatusTag(p["data"].get("status", "open")),
                    Text(p["data"].get("closure_reason", "") or "",
                         variant="caption"),
                    gap=8, align="center",
                )),
            ) for p in self.parks],
            sortable=True,
        )

    def permit_tab(self):
        return Column(
            self.permit_types_section(),
            Section(
                "Permit inventory",
                "What is released, held and sold for each day. A hold plus a "
                "sale never exceeds the total.",
                Column(
                    Table(
                        TableHeader(
                            TableCell(title="Permit"),
                            TableCell(title="Date"),
                            TableCell(title="Total"),
                            TableCell(title="Held"),
                            TableCell(title="Sold"),
                            TableCell(title="Left"),
                            TableCell(title=""),
                        ),
                        *[TableRow(
                            TableCell(Text(self.permit_name(
                                r["data"].get("permit_type_ref", "")))),
                            TableCell(DateText(r["data"].get("date", ""))),
                            TableCell(Text(f"{r['data'].get('total', 0)}"),
                                      align="end", nowrap=True),
                            TableCell(Text(f"{r['data'].get('held', 0)}"),
                                      align="end", nowrap=True),
                            TableCell(Text(f"{r['data'].get('sold', 0)}"),
                                      align="end", nowrap=True),
                            TableCell(Text(f"{self.remaining(r)}"),
                                      align="end", nowrap=True),
                            TableCell(
                                Button("Edit", variant="ghost-gray",
                                       on_click=lambda: self.edit_inventory(
                                           r["id"],
                                           self.permit_name(
                                               r["data"].get("permit_type_ref", ""))
                                           + " · " + r["data"].get("date", ""))),
                                align="end",
                            ),
                        ) for r in self.permit_inventory],
                        sortable=True,
                        page_size=25,
                    ),
                    Text("No real permit inventory has been added to Workpeg yet.",
                         variant="muted", visible=len(self.permit_inventory) == 0),
                    gap=16,
                ),
            ),
            gap=24,
        )

    def permit_types_section(self):
        return Section(
            "Permit types",
            "The RDB permits we hold: price for a foreign non-resident, the "
            "daily quota, and the minimum age.",
            Table(
                TableHeader(
                    TableCell(title="Permit"),
                    TableCell(title="Park"),
                    TableCell(title="Price"),
                    TableCell(title="Quota/day"),
                    TableCell(title="Min age"),
                    TableCell(title="Days on file"),
                ),
                *[TableRow(
                    TableCell(title=t["data"].get("name", ""),
                              subtext=t["data"].get("notes", "") or ""),
                    TableCell(Text(self.park_name(
                        t["data"].get("park_ref", "")))),
                    TableCell(MoneyText(
                        t["data"].get("price_usd_foreign", 0)),
                        align="end", nowrap=True),
                    TableCell(Text(f"{t['data'].get('daily_quota', 0)}"),
                              align="end", nowrap=True),
                    TableCell(Text(f"{t['data'].get('min_age', 0)}"),
                              align="end", nowrap=True),
                    TableCell(Text(
                        f"{len(self.inventory_of(t['data'].get('ref', '')))}"),
                        align="end", nowrap=True),
                ) for t in self.permit_types],
                search="Search permits",
                sortable=True,
            ),
        )

    def edit_modal(self):
        return Modal(
            Column(
                Text(self.edit_title, weight="semibold"),
                RowEditor(
                    table=self.edit_table,
                    row_id=self.edit_row_id,
                    draft=self.edit_draft,
                    fields=self.edit_fields(),
                    on_done=self.saved,
                    alias=self.edit_alias,
                ),
                Row(Spacer(),
                    Button("Cancel", variant="outline-gray",
                           on_click=self.close_edit)),
                gap=16,
            ),
            open=self.editing, on_close=self.close_edit,
            title="Partner",
        )
