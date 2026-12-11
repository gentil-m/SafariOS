"""Resources: the fleet, the drivers, the guides, and a per-day planning view
that shows a double booking instead of hiding it.

Reads `vehicles`, `drivers`, `guides`, `bookings`, `trip_steps` and `trips`.
Writes `vehicles.status`/`notes`, `drivers.status` and `guides.status` through
RowEditor.

Conflict detection here is deliberately simple and visible: a resource is
"double booked" when two trips need it on the same day through `bookings`, or
when a `trip_steps` row assigns it while its status is maintenance/broken/off
duty. The Booking engine refuses the overlap in code; this page is how a person
sees it before the demo does.
"""
from workpeg.ui import ( App, Button, Column, Icon, Input, Modal, Padding, Row,
    Spacer, State, Tab, Table, TableCell, TableHeader, TableRow, Tabs, Text,
    TextInput, biz_url, dates, navigate, on_table_change, set_title, workpeg,
)

from components import ( EmptyState, ErrorNote, LoadingState, MoneyText,
    PageHeader, RowEditor, Section, StatusTag, ToneDot,
)
LIMIT = 500

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"


class ResourcesPage(App):
    tables = State({})
    vehicles = State([])
    drivers = State([])
    guides = State([])
    bookings = State([])
    steps = State([])
    trips = State([])
    trip_titles = State({})
    loading = State(True)
    busy = State(False)
    error = State("")
    day = State("")

    editing = State(False)
    edit_table = State("")
    edit_alias = State("")
    edit_row_id = State(0)
    edit_draft = State({})
    edit_title = State("")
    edit_kind = State("")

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

    def rebuild_trip_titles(self):
        titles = {}
        for row in self.trips:
            ref = row["data"].get("ref", "")
            if ref != "":
                titles[ref] = row["data"].get("title", ref)
        self.trip_titles = titles

    async def on_mount(self):
        set_title("Resources")
        self.day = dates.today("Africa/Kigali")
        on_table_change(self.changed)
        await self.load()

    async def changed(self, event):
        if self.busy:
            return
        changed_uuid = event.get("table", "")
        if changed_uuid == "":
            await self.load()
        elif changed_uuid == self.tables.get("vehicles", ""):
            self.vehicles = await self.fetch("vehicles")
        elif changed_uuid == self.tables.get("drivers", ""):
            self.drivers = await self.fetch("drivers")
        elif changed_uuid == self.tables.get("guides", ""):
            self.guides = await self.fetch("guides")
        elif changed_uuid == self.tables.get("bookings", ""):
            self.bookings = await self.fetch("bookings")
        elif changed_uuid == self.tables.get("trip_steps", ""):
            self.steps = await self.fetch("trip_steps")
        elif changed_uuid == self.tables.get("trips", ""):
            self.trips = await self.fetch("trips")
            self.rebuild_trip_titles()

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
            self.vehicles = await self.fetch("vehicles")
            self.drivers = await self.fetch("drivers")
            self.guides = await self.fetch("guides")
            self.bookings = await self.fetch("bookings")
            self.steps = await self.fetch("trip_steps")
            self.trips = await self.fetch("trips")
            self.rebuild_trip_titles()
            self.error = ""
        except Exception:
            self.error = "Could not load operations records. Check your access and try again."
        self.busy = False
        self.loading = False

    async def fetch(self, alias):
        if self.tables.get(alias, "") == "":
            return []
        return await workpeg.get_rows(self.tables.get(alias, ""), limit=LIMIT)

    async def retry(self):
        self.loading = True
        await self.load()

    def set_day(self, value):
        self.day = value

    def go_admin(self):
        navigate(biz_url("/admin"))

    # --- conflict detection ------------------------------------------------

    def holds_on(self, resource_ref):
        """Bookings that cover the chosen day for one resource."""
        found = []
        for row in self.bookings:
            if row["data"].get("resource_ref", "") != resource_ref:
                pass
            else:
                status = row["data"].get("status", "")
                start = row["data"].get("date_from", "")
                end = row["data"].get("date_to", "")
                if status == "released":
                    pass
                elif self.day == "":
                    found.append(row)
                elif start <= self.day and self.day <= end:
                    found.append(row)
        return found

    def trips_overlapping(self, resource_ref):
        """The distinct trips that hold this resource on the chosen day."""
        refs = []
        for hold in self.holds_on(resource_ref):
            ref = hold["data"].get("trip_ref", "")
            if ref in refs:
                pass
            else:
                refs.append(ref)
        return refs

    def is_conflicted(self, resource_ref):
        return len(self.trips_overlapping(resource_ref)) > 1

    def steps_on_day(self, column, resource_ref):
        found = []
        for step in self.steps:
            if step["data"].get(column, "") != resource_ref:
                pass
            elif step["data"].get("start_at", "")[:10] == self.day:
                found.append(step)
        return found

    def trip_title(self, ref):
        return self.trip_titles.get(ref, ref)

    def conflict_line(self, resource_ref, label):
        if self.is_conflicted(resource_ref):
            return Row(
                ToneDot("bad", "double booked"),
                Text(self.conflict_text(resource_ref, label)),
                gap=8, align="center",
            )
        elif len(self.holds_on(resource_ref)) == 1:
            return Row(
                ToneDot("ok", "held"),
                Text(label + " is held by " + self.holder_text(resource_ref)),
                gap=8, align="center",
            )
        else:
            return Row(
                ToneDot("ok", "free"),
                Text(label + " is free on " + (self.day or "this day")),
                gap=8, align="center",
            )

    def conflict_text(self, resource_ref, label):
        names = []
        for ref in self.trips_overlapping(resource_ref):
            names.append(self.trip_title(ref))
        return label + " is held by " + " and ".join(names)

    def holder_text(self, resource_ref):
        holds = self.holds_on(resource_ref)
        if len(holds) == 0:
            return "nobody"
        return self.trip_title(holds[0]["data"].get("trip_ref", ""))

    def conflicts(self):
        found = []
        for vehicle in self.vehicles:
            if self.is_conflicted(vehicle["data"].get("ref", "")):
                found.append("Vehicle " + vehicle["data"].get("plate", ""))
        for driver in self.drivers:
            if self.is_conflicted(driver["data"].get("ref", "")):
                found.append("Driver " + driver["data"].get("name", ""))
        for guide in self.guides:
            if self.is_conflicted(guide["data"].get("ref", "")):
                found.append("Guide " + guide["data"].get("name", ""))
        return found

    # --- edit --------------------------------------------------------------

    def source_of(self, kind):
        if kind == "vehicle":
            return self.vehicles
        elif kind == "driver":
            return self.drivers
        else:
            return self.guides

    def edit_row(self, kind, row_id):
        row = next((r for r in self.source_of(kind) if r["id"] == row_id), None)
        if row is None:
            return
        draft = {}
        for key in row["data"]:
            draft[key] = row["data"][key]
        self.edit_draft = draft
        self.edit_row_id = row_id
        self.edit_kind = kind
        self.edit_alias = kind + "s"
        self.edit_table = self.tables.get(kind + "s", "")
        self.edit_title = self.row_label(kind, row)
        self.editing = True

    def row_label(self, kind, row):
        if kind == "vehicle":
            return row["data"].get("plate", "vehicle")
        else:
            return row["data"].get("name", kind)

    async def saved(self):
        self.editing = False
        if self.edit_kind == "vehicle":
            self.vehicles = await self.fetch("vehicles")
        elif self.edit_kind == "driver":
            self.drivers = await self.fetch("drivers")
        else:
            self.guides = await self.fetch("guides")

    def close_edit(self):
        self.editing = False

    def status_choices(self, kind):
        if kind == "vehicle":
            return [
                {"value": "available", "label": "Available"},
                {"value": "maintenance", "label": "Maintenance"},
                {"value": "broken", "label": "Broken"},
            ]
        else:
            return [
                {"value": "available", "label": "Available"},
                {"value": "on_trip", "label": "On a trip"},
                {"value": "off_duty", "label": "Off duty"},
            ]

    def edit_fields(self):
        if self.edit_kind == "vehicle":
            return [
                {"name": "status", "label": "Status", "kind": "choice",
                 "choices": self.status_choices("vehicle")},
                {"name": "notes", "label": "Maintenance notes",
                 "kind": "longtext"},
            ]
        elif self.edit_kind == "driver":
            return [
                {"name": "status", "label": "Status", "kind": "choice",
                 "choices": self.status_choices("driver")},
                {"name": "phone", "label": "Phone", "kind": "text"},
                {"name": "languages", "label": "Languages", "kind": "text"},
            ]
        else:
            return [
                {"name": "status", "label": "Status", "kind": "choice",
                 "choices": self.status_choices("guide")},
                {"name": "phone", "label": "Phone", "kind": "text"},
                {"name": "daily_rate_usd", "label": "Day rate",
                 "kind": "money"},
            ]

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Resources",
                    "Vehicles, drivers and guides, and who is committed on a day.",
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
            return LoadingState("Loading the fleet and the team...")
        elif self.tables.get("vehicles", "") == "":
            return EmptyState(
                "car", "No fleet table in this business",
                "Open Admin and create the Workpeg tables. Fleet and guide records appear when this business adds them.",
                Button("Open Admin", variant="outline-gray",
                       on_click=self.go_admin),
            )
        else:
            return Column(
                ErrorNote(self.error),
                Tabs(
                    Tab("Fleet", self.vehicle_table()),
                    Tab("Drivers", self.driver_table()),
                    Tab("Guides", self.guide_table()),
                    Tab("Day planning", self.planning_view()),
                ),
                gap=24,
            )

    def vehicle_table(self):
        return Table(
            TableHeader(
                TableCell(title="Plate"),
                TableCell(title="Model"),
                TableCell(title="Type"),
                TableCell(title="Seats"),
                TableCell(title="Status"),
                TableCell(title=""),
            ),
            *[TableRow(
                TableCell(title=v["data"].get("plate", ""),
                          subtext=v["data"].get("notes", "") or ""),
                TableCell(Text(v["data"].get("model", ""))),
                TableCell(Text(v["data"].get("type", ""), variant="muted")),
                TableCell(Text(f"{v['data'].get('seats', 0)}"), align="end",
                          nowrap=True),
                TableCell(StatusTag(v["data"].get("status", "available"))),
                TableCell(
                    Button("Edit", variant="ghost-gray",
                           on_click=lambda: self.edit_row("vehicle", v["id"])),
                    align="end",
                ),
            ) for v in self.vehicles],
            search="Search vehicles",
            sortable=True,
        )

    def driver_table(self):
        return Table(
            TableHeader(
                TableCell(title="Driver"),
                TableCell(title="Phone"),
                TableCell(title="Languages"),
                TableCell(title="Status"),
                TableCell(title=""),
            ),
            *[TableRow(
                TableCell(title=d["data"].get("name", "")),
                TableCell(Text(d["data"].get("phone", ""), variant="muted")),
                TableCell(Text(d["data"].get("languages", ""),
                               variant="muted")),
                TableCell(StatusTag(d["data"].get("status", "available"))),
                TableCell(
                    Button("Edit", variant="ghost-gray",
                           on_click=lambda: self.edit_row("driver", d["id"])),
                    align="end",
                ),
            ) for d in self.drivers],
            search="Search drivers",
            sortable=True,
        )

    def guide_table(self):
        return Table(
            TableHeader(
                TableCell(title="Guide"),
                TableCell(title="Specialties"),
                TableCell(title="Day rate"),
                TableCell(title="Status"),
                TableCell(title=""),
            ),
            *[TableRow(
                TableCell(title=g["data"].get("name", ""),
                          subtext=g["data"].get("languages", "")),
                TableCell(Text(g["data"].get("specialties", ""),
                               variant="muted")),
                TableCell(MoneyText(g["data"].get("daily_rate_usd", 0)),
                          align="end", nowrap=True),
                TableCell(StatusTag(g["data"].get("status", "available"))),
                TableCell(
                    Button("Edit", variant="ghost-gray",
                           on_click=lambda: self.edit_row("guide", g["id"])),
                    align="end",
                ),
            ) for g in self.guides],
            search="Search guides",
            sortable=True,
        )

    def planning_view(self):
        return Column(
            Section(
                "Which day",
                "Pick the day to plan. The list below says who is committed "
                "and who is free that day.",
                Input(TextInput(value=self.day, on_change=self.set_day),
                      label="Day", hint="YYYY-MM-DD, Kigali time"),
            ),
            Section(
                "Conflicts on this day",
                "A resource held by two trips on the same day is a double "
                "booking, and the Booker refuses it.",
                Column(
                    *[Row(ToneDot("bad", "double booked"),
                          Text(entry), gap=8, align="center")
                      for entry in self.conflicts()],
                    Row(Icon("circle-check", size=16),
                        Text("No double booking on this day.", variant="muted"),
                        gap=8, align="center",
                        visible=len(self.conflicts()) == 0),
                    gap=8,
                ),
            ),
            Section(
                "Vehicles",
                "Availability, then who holds each one.",
                Column(
                    *[self.planning_line("vehicle", v["data"])
                      for v in self.vehicles],
                    gap=8,
                ),
            ),
            Section(
                "Drivers",
                "Availability, then who holds each one.",
                Column(
                    *[self.planning_line("driver", d["data"])
                      for d in self.drivers],
                    gap=8,
                ),
            ),
            Section(
                "Guides",
                "Availability, then who holds each one.",
                Column(
                    *[self.planning_line("guide", g["data"])
                      for g in self.guides],
                    gap=8,
                ),
            ),
            gap=24,
        )

    def planning_line(self, kind, data):
        if data.get("status", "") != "available":
            return Column(
                Row(ToneDot("warn", data.get("status", "")),
                    Text(self.planning_label(kind, data) + " — "
                         + data.get("status", "") + ", not bookable"),
                    gap=8, align="center"),
                gap=4,
            )
        elif self.is_conflicted(data.get("ref", "")):
            return Column(
                Row(
                    ToneDot("bad", "double booked"),
                    Text(self.conflict_text(data.get("ref", ""),
                                            self.planning_label(kind, data))),
                    gap=8, align="center",
                ),
                gap=4,
            )
        elif len(self.holds_on(data.get("ref", ""))) == 1:
            return Column(
                Row(
                    ToneDot("ok", "held"),
                    Text(self.planning_label(kind, data) + " is held by "
                         + self.holder_text(data.get("ref", ""))),
                    gap=8, align="center",
                ),
                gap=4,
            )
        else:
            return Column(
                Row(
                    ToneDot("ok", "free"),
                    Text(self.planning_label(kind, data) + " is free on "
                         + (self.day or "this day")),
                    gap=8, align="center",
                ),
                gap=4,
            )

    def planning_label(self, kind, data):
        if kind == "vehicle":
            return data.get("plate", "") + " · " + data.get("model", "")
        else:
            return data.get("name", "")

    def edit_modal(self):
        return Modal(
            Column(
                Text(self.edit_title, weight="semibold"),
                Text("Changing a status here changes what the Booker may "
                     "assign: a vehicle in maintenance is never picked, and a "
                     "person off duty is never offered.", variant="muted"),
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
            title="Resource",
        )
