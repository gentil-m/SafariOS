"""Pricing: the `trajets` table — the operator's fixed route prices.

This is pricing level 1 (prompt.md R8): one row per route and vehicle type, a
fixed price **per vehicle** in integer US cents, plus `notes_touriste` shown to
the tourist beside the route. A route missing from this table is not offered, and
the Pricing engine refuses to invent a price for it.

The three toggles that matter, and what each one does:
  - `actif`    — false means the route is no longer sold at all.
  - `sur_devis` — level 3: quoted case by case (a border crossing, say), never
                 priced automatically.
  - `duree_minutes` — the drive time the itinerary validator uses against
                 `settings.max_driving_minutes_per_day`.
"""
from workpeg.ui import ( App, Button, Column, Icon, Modal, Padding, Row,
    Spacer, State, Switch, Table, TableCell, TableHeader, TableRow, Text,
    biz_url, navigate, on_table_change, set_title, workpeg,
)

from components import ( DriveTime, EmptyState, ErrorNote, HelpNote,
    LoadingState, MoneyText, NewRecord, PageHeader, RouteFlag, RowEditor,
)

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"

# How many rows this page reads. Every read of data people create is windowed.
LIMIT = 500


class PricingPage(App):
    tables = State({})
    trajets = State([])
    locations = State([])
    location_names = State({})
    settings = State({})
    loading = State(True)
    busy = State(False)
    error = State("")
    show_inactive = State(False)

    editing = State(False)
    edit_table = State("")
    edit_row_id = State(0)
    edit_draft = State({})
    edit_label = State("")

    adding = State(False)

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

    def rebuild_location_names(self):
        names = {}
        for row in self.locations:
            ref = row["data"].get("ref", "")
            if ref != "":
                names[ref] = row["data"].get("name", ref)
        self.location_names = names

    async def on_mount(self):
        set_title("Pricing")
        on_table_change(self.changed)
        await self.load()

    async def changed(self, event):
        if self.busy:
            return
        changed_uuid = event.get("table", "")
        if changed_uuid == "":
            await self.load()
        elif changed_uuid == self.tables.get("trajets", ""):
            self.trajets = await self.fetch("trajets")
        elif changed_uuid == self.tables.get("locations", ""):
            self.locations = await self.fetch("locations")
            self.rebuild_location_names()
        elif changed_uuid == self.tables.get("settings", ""):
            self.settings = await self.setting_map()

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
            self.trajets = await self.fetch("trajets")
            self.locations = await self.fetch("locations")
            self.rebuild_location_names()
            self.settings = await self.setting_map()
            self.error = ""
        except Exception:
            self.error = "Could not load route prices. Check your access and try again."
        self.busy = False
        self.loading = False

    async def fetch(self, alias):
        if self.tables.get(alias, "") == "":
            return []
        return await workpeg.get_rows(self.tables.get(alias, ""), limit=LIMIT)

    async def setting_map(self):
        if self.tables.get("settings", "") == "":
            return {}
        rows = await workpeg.get_rows(self.tables.get("settings", ""), limit=LIMIT)
        values = {}
        for row in rows:
            values[row["data"].get("key", "")] = row["data"].get("value", "")
        return values

    async def retry(self):
        self.loading = True
        await self.load()

    def go_admin(self):
        navigate(biz_url("/admin"))

    def set_show_inactive(self, value):
        self.show_inactive = value

    # --- lookups -----------------------------------------------------------

    def place_name(self, value):
        if value == "":
            return "—"
        return self.location_names.get(value, value)

    def visible(self):
        if self.show_inactive:
            return self.trajets
        else:
            return [t for t in self.trajets if t["data"].get("actif", False)]

    def active_count(self):
        count = 0
        for row in self.trajets:
            if row["data"].get("actif", False):
                count = count + 1
        return count

    def on_quote_count(self):
        count = 0
        for row in self.trajets:
            if row["data"].get("sur_devis", False):
                count = count + 1
        return count

    def driving_limit(self):
        return self.settings.get("max_driving_minutes_per_day", "360")

    def driving_limit_number(self):
        value = int(self.settings.get("max_driving_minutes_per_day", "360"))
        if value != value:
            return 360
        if value <= 0:
            return 360
        return value

    # --- edit --------------------------------------------------------------

    def edit_route(self, row_id):
        row = next((t for t in self.trajets if t["id"] == row_id), None)
        if row is None:
            return
        draft = {}
        for key in row["data"]:
            draft[key] = row["data"][key]
        self.edit_draft = draft
        self.edit_row_id = row_id
        self.edit_table = self.tables.get("trajets", "")
        self.edit_label = (row["data"].get("depart", "") + " → "
                           + row["data"].get("arrivee", ""))
        self.editing = True

    async def saved(self):
        self.editing = False
        self.trajets = await self.fetch("trajets")

    def close_edit(self):
        self.editing = False

    def edit_fields(self):
        return [
            {"name": "actif", "label": "Route is sold", "kind": "boolean"},
            {"name": "sur_devis", "label": "Price on request only",
             "kind": "boolean"},
            {"name": "prix_usd", "label": "Price per vehicle", "kind": "money"},
            {"name": "duree_minutes", "label": "Drive time (minutes)",
             "kind": "number"},
            {"name": "type_vehicule", "label": "Vehicle type", "kind": "choice",
             "choices": self.vehicle_choices()},
            {"name": "notes_touriste", "label": "Tourist notes",
             "kind": "longtext"},
        ]

    def vehicle_choices(self):
        return [
            {"value": "4x4", "label": "4x4"},
            {"value": "minibus", "label": "Minibus"},
        ]

    def open_add(self):
        self.adding = True

    def close_add(self):
        self.adding = False

    async def created(self):
        self.adding = False
        self.trajets = await self.fetch("trajets")

    def new_fields(self):
        return [
            {"name": "depart", "label": "Departure", "kind": "text"},
            {"name": "arrivee", "label": "Arrival", "kind": "text"},
            {"name": "duree_minutes", "label": "Drive time (minutes)",
             "kind": "number", "default": 60},
            {"name": "type_vehicule", "label": "Vehicle type", "kind": "choice",
             "choices": self.vehicle_choices(), "default": "4x4"},
            {"name": "prix_usd", "label": "Price per vehicle", "kind": "money"},
            {"name": "actif", "label": "Route is sold", "kind": "boolean",
             "default": True},
            {"name": "sur_devis", "label": "Price on request only",
             "kind": "boolean", "default": False},
            {"name": "notes_touriste", "label": "Tourist notes",
             "kind": "longtext"},
        ]

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Pricing",
                    "The fixed route prices this operator sells, per vehicle.",
                    Button("New route", icon="plus", on_click=self.open_add,
                           visible=self.tables.get("trajets", "") != ""),
                ),
                self.body(),
                self.edit_modal(),
                self.add_modal(),
                gap=24,
            ),
            all=24,
        )

    def body(self):
        if self.loading:
            return LoadingState("Loading route prices...")
        elif self.tables.get("trajets", "") == "":
            return EmptyState(
                "tag", "No route prices in this business",
                "Open Admin and create the Workpeg tables. Add this business's real route prices to see them here.",
                Button("Open Admin", variant="outline-gray",
                       on_click=self.go_admin),
            )
        else:
            return Column(
                ErrorNote(self.error),
                self.summary(),
                Row(
                    Switch(checked=self.show_inactive,
                           on_change=self.set_show_inactive,
                           label="Show the routes that are not sold"),
                    Spacer(),
                    gap=16, align="center",
                ),
                self.route_table(),
                gap=24,
            )

    def summary(self):
        return Row(
            Icon("tag", size=16),
            Text(f"{self.active_count()} routes sold", weight="medium"),
            Text("·", variant="muted"),
            Text(f"{self.on_quote_count()} priced on request", variant="muted"),
            Text("·", variant="muted"),
            Text(f"driving limit {self.driving_limit()} min/day",
                 variant="muted"),
            gap=8, align="center",
        )

    def route_table(self):
        if len(self.visible()) == 0:
            return EmptyState(
                "tag", "No route matches",
                "Turn the switch on to see the routes that are not sold, or add "
                "a new one.",
                Button("New route", variant="outline-gray",
                       on_click=self.open_add),
            )
        else:
            return Table(
                TableHeader(
                    TableCell(title="Route"),
                    TableCell(title="Vehicle"),
                    TableCell(title="Drive time"),
                    TableCell(title="Price / vehicle"),
                    TableCell(title="Tourist notes"),
                    TableCell(title="Flags"),
                    TableCell(title=""),
                ),
                *[TableRow(
                    TableCell(title=self.place_name(t["data"].get("depart", "")),
                              subtext="→ " + self.place_name(
                                  t["data"].get("arrivee", ""))),
                    TableCell(Text(t["data"].get("type_vehicule", ""),
                                   variant="muted")),
                    TableCell(DriveTime(t["data"].get("duree_minutes", 0),
                                        self.driving_limit_number())),
                    TableCell(MoneyText(t["data"].get("prix_usd", 0)),
                              align="end", nowrap=True),
                    TableCell(Text(self.notes_preview(
                        t["data"].get("notes_touriste", "")))),
                    TableCell(self.flags(t)),
                    TableCell(
                        Button("Edit", variant="ghost-gray",
                               on_click=lambda: self.edit_route(t["id"])),
                        align="end",
                    ),
                ) for t in self.visible()],
                search="Search routes",
                sortable=True,
                page_size=25,
                footer=Text(f"{len(self.visible())} of {len(self.trajets)} "
                            f"routes", variant="caption"),
            )

    def notes_preview(self, text):
        if text == "":
            return "No tourist note yet"
        elif len(text) > 90:
            return text[:87] + "…"
        else:
            return text

    def flags(self, row):
        return RouteFlag(row["data"].get("actif", False),
                         row["data"].get("sur_devis", False))

    def edit_modal(self):
        return Modal(
            Column(
                Text(self.edit_label, weight="semibold"),
                RowEditor(
                    table=self.edit_table,
                    row_id=self.edit_row_id,
                    draft=self.edit_draft,
                    fields=self.edit_fields(),
                    on_done=self.saved,
                    alias="trajets",
                ),
                Row(Spacer(),
                    Button("Cancel", variant="outline-gray",
                           on_click=self.close_edit)),
                HelpNote("The price is per vehicle, not per person, and it is "
                         "stored in US cents: 12000 is $120.00."),
                gap=16,
            ),
            open=self.editing, on_close=self.close_edit,
            title="Route price",
        )

    def add_modal(self):
        return Modal(
            Column(
                Text("Write the tourist notes as the tourist will read them: "
                     "the drive length, the stops, the documents to bring.",
                     variant="muted"),
                NewRecord(
                    table=self.tables.get("trajets", ""),
                    prefix="tjt",
                    fields=self.new_fields(),
                    on_done=self.created,
                    alias="trajets",
                ),
                Row(Spacer(),
                    Button("Cancel", variant="outline-gray",
                           on_click=self.close_add)),
                gap=16,
            ),
            open=self.adding, on_close=self.close_add,
            title="New route price",
        )
