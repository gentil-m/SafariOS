"""Trips: the list of trip files, and one trip's day-by-day detail.

Reads `trips`, `trip_steps`, `customers`, `trajets`, `activities`,
`accommodations`, `vehicles`, `drivers` and `guides` to name what a step refers
to. Writes the trip file and each step's assignments through RowEditor, which
copies every column of the row before changing one (prompt.md §7: update_row
replaces the whole `data` payload).

The detail is a Modal rather than a second route: the work here is "look at this
trip, fix a step, go back to the list", which a dialog does without a
navigation, and a Peg page may hold only one managed socket anyway.
"""
from workpeg.ui import ( App, Button, Column, Container, Divider, Expanded,
    Input, Modal, Padding, Row, Select, SizedBox, Spacer, State, Tab, Table,
    TableCell, TableHeader, TableRow, Tabs, Text, TextArea, TextInput, biz_url,
    clock, dates, navigate, on_table_change, set_title, toast, workpeg,
)

from components import ( BudgetValue, DateText, EmptyState, ErrorNote,
    ErrorState, FieldLine, HelpNote, LoadingState, PageHeader, RowEditor,
    StatusTag, TimeText,
)
# How many rows this page reads. Every read of data people create is windowed.
LIMIT = 500

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"


class TripsPage(App):
    tables = State({})
    subscribed_tables = State([])
    trips = State([])
    steps = State([])
    customers = State([])
    trajets = State([])
    activities = State([])
    accommodations = State([])
    vehicles = State([])
    drivers = State([])
    guides = State([])
    loading = State(True)
    error = State("")
    busy = State(False)
    ready = State(False)

    open_ref = State("")
    detail_open = State(False)
    tab = State(0)

    # The phone-booking form: a trip and its customer, made by hand.
    new_open = State(False)
    new_saving = State(False)
    new_error = State("")
    new_customer = State("")
    new_title = State("")
    new_channel = State("phone")
    new_start = State("")
    new_end = State("")
    new_pax = State("2")
    new_budget = State("")
    new_request = State("")
    ref_counter = State(0)

    editing = State(False)
    edit_table = State("")
    edit_row_id = State(0)
    edit_draft = State({})

    step_open = State(False)
    step_row_id = State(0)
    step_draft = State({})
    step_label = State("")

    # The "add a step" form, for a trip whose days are built by hand.
    step_new_open = State(False)
    step_new_saving = State(False)
    step_new_error = State("")
    step_new_day = State("1")
    step_new_seq = State("1")
    step_new_kind = State("transfer")
    step_new_trajet = State("")
    step_new_activity = State("")
    step_new_night = State("")
    step_new_rooms = State("1")
    step_new_start = State("")
    step_new_vehicle = State("")
    step_new_driver = State("")
    step_new_guide = State("")

    async def on_mount(self):
        set_title("Trips")
        await self.load()

    async def changed(self, event):
        await self.load()

    async def load(self):
        if self.busy:
            return
        self.busy = True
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
                "trips", "trip_steps", "customers", "trajets", "activities",
                "accommodations", "vehicles", "drivers", "guides",
            ]:
                uuid = by_alias.get(alias, "")
                if uuid != "" and uuid not in self.subscribed_tables:
                    on_table_change(self.changed, table=uuid)
                    self.subscribed_tables = self.subscribed_tables + [uuid]
            self.trips = await self.fetch("trips")
            self.steps = await self.fetch("trip_steps")
            self.customers = await self.fetch("customers")
            self.trajets = await self.fetch("trajets")
            self.activities = await self.fetch("activities")
            self.accommodations = await self.fetch("accommodations")
            self.vehicles = await self.fetch("vehicles")
            self.drivers = await self.fetch("drivers")
            self.guides = await self.fetch("guides")
            self.ready = len(by_alias) > 0
            self.error = ""
        except Exception:
            self.error = "Could not load trip records. Check your access and try again."
        self.busy = False
        self.loading = False

    async def fetch(self, alias):
        if self.tables.get(alias, "") == "":
            return []
        return await workpeg.get_rows(self.tables.get(alias, ""), limit=LIMIT)

    async def retry(self):
        self.loading = True
        await self.load()

    async def reload_now(self):
        await self.load()

    # --- naming ------------------------------------------------------------

    def label_of(self, rows, ref, column):
        found = next((r for r in rows
                      if r["data"].get("ref", "") == ref), None)
        if found is None:
            return ""
        return found["data"].get(column, "")

    def customer_name(self, ref):
        label = self.label_of(self.customers, ref, "name")
        if label == "":
            return "—"
        return label

    def vehicle_label(self, ref):
        label = self.label_of(self.vehicles, ref, "plate")
        if label == "":
            return "—"
        return label

    def driver_name(self, ref):
        label = self.label_of(self.drivers, ref, "name")
        if label == "":
            return "—"
        return label

    def guide_name(self, ref):
        label = self.label_of(self.guides, ref, "name")
        if label == "":
            return "—"
        return label

    def place_name(self, locations, ref):
        return self.label_of(locations, ref, "name")

    def trajet_label(self, ref):
        found = next((r for r in self.trajets
                      if r["data"].get("ref", "") == ref), None)
        if found is None:
            return "Transfer (route deleted)"
        depart = found["data"].get("depart", "")
        arrivee = found["data"].get("arrivee", "")
        return depart + " → " + arrivee

    def activity_name(self, ref):
        label = self.label_of(self.activities, ref, "name")
        if label == "":
            return "Activity (deleted)"
        return label

    def accommodation_name(self, ref):
        label = self.label_of(self.accommodations, ref, "name")
        if label == "":
            return "Night (accommodation deleted)"
        return label

    # --- step grouping -----------------------------------------------------

    def steps_of(self, trip_ref):
        return [s for s in self.steps
                if s["data"].get("trip_ref", "") == trip_ref]

    def days_of(self, trip_ref):
        days = []
        for step in self.steps_of(trip_ref):
            day = step["data"].get("day", 0)
            if day in days:
                pass
            else:
                days.append(day)
        return sorted(days)

    def steps_of_day(self, trip_ref, day):
        return [s for s in self.steps_of(trip_ref)
                if s["data"].get("day", 0) == day]

    def trip_by_ref(self, ref):
        return next((t for t in self.trips
                     if t["data"].get("ref", "") == ref), None)

    # --- navigation --------------------------------------------------------

    def open_trip(self, ref):
        self.open_ref = ref
        self.tab = 0
        self.editing = False
        self.step_open = False
        self.detail_open = True

    def close_trip(self):
        self.detail_open = False
        self.editing = False
        self.step_open = False

    def go_admin(self):
        navigate(biz_url("/admin"))

    def set_tab(self, value):
        self.tab = value

    # --- a booking taken by phone -----------------------------------------

    def open_new_trip(self):
        """Start a trip by hand: a customer who called, no agent involved.

        The brief's hard requirement is that a phone booking is completable end
        to end in this Peg, so this exists next to the agents rather than as a
        fallback behind them.
        """
        self.new_customer = ""
        self.new_title = ""
        self.new_channel = "phone"
        self.new_start = ""
        self.new_end = ""
        self.new_pax = "2"
        self.new_budget = ""
        self.new_request = ""
        self.new_open = True
        self.new_error = ""

    def close_new_trip(self):
        self.new_open = False

    def set_new_title(self, value):
        self.new_title = value

    def set_new_channel(self, value):
        self.new_channel = value

    def set_new_start(self, value):
        self.new_start = value

    def set_new_end(self, value):
        self.new_end = value

    def set_new_pax(self, value):
        self.new_pax = value

    def set_new_budget(self, value):
        self.new_budget = value

    def set_new_request(self, value):
        self.new_request = value

    async def create_trip(self):
        if self.new_saving:
            return
        if self.new_title == "":
            self.new_error = ("A title is the one thing a trip file cannot be "
                              "without.")
            return
        if self.tables.get("trips", "") == "":
            self.new_error = "Create the tables in Admin first."
            return
        self.new_saving = True
        self.new_error = ""
        now = self.now_iso()
        data = {}
        data["ref"] = self.new_ref("trp")
        data["created_at"] = now
        data["updated_at"] = now
        data["source"] = "operator"
        data["title"] = self.new_title
        data["status"] = "draft"
        data["channel"] = self.new_channel
        data["pax"] = self.as_int(self.new_pax, 1)
        data["start_date"] = self.new_start
        data["end_date"] = self.new_end
        data["request_text"] = self.new_request
        data["flight_number"] = ""
        data["itinerary_json"] = ""
        data["current_quote_ref"] = ""
        data["arrival_at"] = ""
        if self.new_budget != "":
            data["budget_usd"] = self.as_cents(self.new_budget)
        if self.new_customer == "":
            # A phone booking has no customer row yet; it gets one with the
            # trip, so the CRM is complete without a second trip through Admin.
            data["customer_ref"] = await self.create_customer_for(self.new_title)
        else:
            data["customer_ref"] = self.new_customer
        try:
            await workpeg.add_row(self.tables.get("trips", ""),
                                  {"data": data, "position": clock.now()})
            toast("Trip created — add its days below", kind="success")
            self.new_open = False
            await self.load()
            self.open_trip(data["ref"])
        except Exception:
            self.new_error = "The trip could not be created. Check your access and try again."
        self.new_saving = False

    async def create_customer_for(self, title):
        prefix = "cus"
        now = self.now_iso()
        ref = self.new_ref(prefix)
        data = {}
        data["ref"] = ref
        data["created_at"] = now
        data["updated_at"] = now
        data["source"] = "operator"
        data["name"] = title
        data["email"] = ""
        data["phone"] = ""
        data["country"] = ""
        data["preferences"] = ""
        data["notes"] = "Created with a phone booking, details to fill in."
        data["first_source"] = "phone"
        if self.tables.get("customers", "") == "":
            return ""
        try:
            await workpeg.add_row(self.tables.get("customers", ""),
                                  {"data": data, "position": clock.now()})
            return ref
        except Exception:
            self.new_error = "The trip could not be saved. Check your access and try again."
            return ""

    def customer_choices(self):
        choices = [{"value": "", "label": "— new caller —"}]
        for row in self.customers:
            choices.append({"value": row["data"].get("ref", ""),
                            "label": row["data"].get("name", "")})
        return choices

    def set_new_customer(self, value):
        self.new_customer = value

    def new_trip_modal(self):
        return Modal(
            Column(
                Text("A customer who calls needs no agent: the trip file, the "
                     "customer record and its days can all be made here.",
                     variant="muted"),
                ErrorNote(self.new_error),
                Select(options=self.customer_choices(), value=self.new_customer,
                       on_change=self.set_new_customer, label="Customer",
                       placeholder="Pick one, or leave it on a new caller"),
                Input(TextInput(value=self.new_title,
                                on_change=self.set_new_title),
                      label="Trip title",
                      hint="e.g. Gorillas + Lake Kivu, Miller party"),
                Row(
                    Select(
                        options=[
                            {"value": "phone", "label": "Phone"},
                            {"value": "whatsapp", "label": "WhatsApp"},
                            {"value": "email", "label": "Email"},
                            {"value": "web", "label": "Website"},
                        ],
                        value=self.new_channel, on_change=self.set_new_channel,
                        label="Channel",
                    ),
                    Expanded(
                        Input(TextInput(value=self.new_pax,
                                        on_change=self.set_new_pax),
                              label="Travellers"),
                    ),
                    gap=16, align="end",
                ),
                Row(
                    Expanded(
                        Input(TextInput(value=self.new_start,
                                        on_change=self.set_new_start),
                              label="First day", hint="YYYY-MM-DD"),
                    ),
                    Expanded(
                        Input(TextInput(value=self.new_end,
                                        on_change=self.set_new_end),
                              label="Last day", hint="YYYY-MM-DD"),
                    ),
                    gap=16,
                ),
                Input(TextInput(value=self.new_budget,
                                on_change=self.set_new_budget),
                      label="Budget", hint="US dollars, blank if none"),
                Input(TextArea(value=self.new_request,
                               on_change=self.set_new_request, rows=3),
                      label="What the customer asked for"),
                Row(
                    Spacer(),
                    Button("Cancel", variant="outline-gray",
                           on_click=self.close_new_trip),
                    self.create_button(),
                    gap=8,
                ),
                gap=16,
            ),
            open=self.new_open, on_close=self.close_new_trip,
            title="New trip (phone booking)",
        )

    def create_button(self):
        if self.new_saving:
            return Button("Creating...", disabled=True)
        else:
            return Button("Create the trip", icon="plus",
                          on_click=self.create_trip)

    def as_int(self, raw, fallback):
        value = int(float(raw))
        if value != value:
            return fallback
        if value < 1:
            return fallback
        return value

    def as_cents(self, raw):
        value = float(raw)
        if value != value:
            return 0
        return int(round(value * 100))

    def now_iso(self):
        value = dates.from_epoch(clock.now(), "UTC")
        if value is None:
            return ""
        return value + ".000Z"

    def new_ref(self, prefix):
        alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
        stamp = ""
        value = clock.now()
        for i in range(10):
            stamp = alphabet[value % 32] + stamp
            value = value // 32
        tail = ""
        mixed = clock.now() + self.ref_counter * 7919
        self.ref_counter = self.ref_counter + 1
        for i in range(16):
            tail = alphabet[mixed % 32] + tail
            mixed = mixed // 32 + i
        return prefix + "_" + stamp + tail

    # --- trip editor -------------------------------------------------------

    def edit_trip(self):
        row = self.trip_by_ref(self.open_ref)
        if row is None:
            return
        draft = {}
        for key in row["data"]:
            draft[key] = row["data"][key]
        self.edit_draft = draft
        self.edit_row_id = row["id"]
        self.edit_table = self.tables.get("trips", "")
        self.editing = True

    async def trip_saved(self):
        self.editing = False
        await self.load()

    def trip_fields(self):
        return [
            {"name": "title", "label": "Title", "kind": "text"},
            {"name": "status", "label": "Status", "kind": "choice",
             "choices": self.status_choices()},
            {"name": "start_date", "label": "Start date", "kind": "date"},
            {"name": "end_date", "label": "End date", "kind": "date"},
            {"name": "pax", "label": "Travellers", "kind": "number"},
            {"name": "budget_usd", "label": "Budget", "kind": "money"},
            {"name": "flight_number", "label": "Arrival flight", "kind": "text"},
            {"name": "arrival_at", "label": "Scheduled arrival (UTC)", "kind": "text"},
            {"name": "request_text", "label": "Original request",
             "kind": "longtext"},
        ]

    # --- step editor -------------------------------------------------------

    def edit_step(self, row_id, label):
        row = next((s for s in self.steps if s["id"] == row_id), None)
        if row is None:
            return
        draft = {}
        for key in row["data"]:
            draft[key] = row["data"][key]
        self.step_draft = draft
        self.step_row_id = row_id
        self.step_label = label
        self.step_open = True

    async def step_saved(self):
        self.step_open = False
        await self.load()

    def close_step(self):
        self.step_open = False

    def step_fields(self):
        return [
            {"name": "status", "label": "Status", "kind": "choice",
             "choices": self.step_status_choices()},
            {"name": "vehicle_ref", "label": "Vehicle", "kind": "choice",
             "choices": self.vehicle_choices()},
            {"name": "driver_ref", "label": "Driver", "kind": "choice",
             "choices": self.driver_choices()},
            {"name": "guide_ref", "label": "Guide", "kind": "choice",
             "choices": self.guide_choices()},
            {"name": "rooms", "label": "Rooms (night steps)", "kind": "number"},
        ]

    # --- choice lists (literal dicts, as the compiler requires) ------------

    def status_choices(self):
        return [
            {"value": "draft", "label": "Draft"},
            {"value": "quoted", "label": "Quoted"},
            {"value": "accepted", "label": "Accepted"},
            {"value": "confirmed", "label": "Confirmed"},
            {"value": "in_progress", "label": "In progress"},
            {"value": "completed", "label": "Completed"},
            {"value": "cancelled", "label": "Cancelled"},
        ]

    def step_status_choices(self):
        return [
            {"value": "planned", "label": "Planned"},
            {"value": "confirmed", "label": "Confirmed"},
            {"value": "done", "label": "Done"},
            {"value": "cancelled", "label": "Cancelled"},
        ]

    def vehicle_choices(self):
        choices = [{"value": "", "label": "— none —"}]
        for row in self.vehicles:
            choices.append({"value": row["data"].get("ref", ""),
                            "label": row["data"].get("plate", "") + " · " +
                                     row["data"].get("model", "")})
        return choices

    def driver_choices(self):
        choices = [{"value": "", "label": "— none —"}]
        for row in self.drivers:
            choices.append({"value": row["data"].get("ref", ""),
                            "label": row["data"].get("name", "")})
        return choices

    def guide_choices(self):
        choices = [{"value": "", "label": "— none —"}]
        for row in self.guides:
            choices.append({"value": row["data"].get("ref", ""),
                            "label": row["data"].get("name", "")})
        return choices

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Trips",
                    "Every trip file, whatever channel it came from.",
                    Button("Book by phone", icon="plus",
                           on_click=self.open_new_trip,
                           visible=self.ready),
                ),
                self.body(),
                self.detail_modal(),
                self.step_modal(),
                self.new_step_modal(),
                self.new_trip_modal(),
                gap=24,
            ),
            all=24,
        )

    def body(self):
        if self.loading:
            return LoadingState("Loading trips...")
        elif self.error != "":
            return ErrorState(
                self.error,
                Button("Try again", variant="outline-gray", icon="refresh",
                       on_click=self.retry),
            )
        elif not self.ready:
            return EmptyState(
                "route", "No tables in this business yet",
                "Open Admin and run Table setup once, then come back here.",
                Button("Open Admin", variant="outline-gray",
                       on_click=self.go_admin),
            )
        elif len(self.trips) == 0:
            return EmptyState(
                "route", "No trips yet",
                "A trip appears here as soon as a request arrives from the "
                "web, WhatsApp, email or the phone — or take one by hand now.",
                Button("Book by phone", icon="plus",
                       on_click=self.open_new_trip),
            )
        else:
            return Column(
                Table(
                    TableHeader(
                        TableCell(title="Trip"),
                        TableCell(title="Status"),
                        TableCell(title="Channel"),
                        TableCell(title="Customer"),
                        TableCell(title="Dates"),
                        TableCell(title="Pax"),
                        TableCell(title=""),
                    ),
                    *[TableRow(
                        TableCell(Text(t["data"].get("title", "Untitled"),
                                       weight="medium")),
                        TableCell(StatusTag(t["data"].get("status", "draft"))),
                        TableCell(Text(t["data"].get("channel", ""),
                                       variant="muted")),
                        TableCell(Text(self.customer_name(
                            t["data"].get("customer_ref", "")))),
                        TableCell(Row(
                            DateText(t["data"].get("start_date", "")),
                            Text("→", variant="muted"),
                            DateText(t["data"].get("end_date", "")),
                            gap=8, align="center",
                        )),
                        TableCell(Text(f"{t['data'].get('pax', 1)}"),
                                  align="end", nowrap=True),
                        TableCell(
                            Button("", icon="chevron-right",
                                   variant="ghost-gray",
                                   aria_label="Open trip",
                                   on_click=lambda: self.open_trip(
                                       t["data"].get("ref", ""))),
                            align="end",
                        ),
                    ) for t in self.trips],
                    search="Search trips",
                    sortable=True,
                    page_size=25,
                    footer=Text(f"{len(self.trips)} trip files",
                                variant="caption"),
                ),
                gap=24,
            )

    def detail_modal(self):
        return Modal(
            self.detail_body(),
            open=self.detail_open, on_close=self.close_trip,
            title="Trip file",
        )

    def detail_body(self):
        return Column(
            Tabs(
                Tab("Days", self.tab_days()),
                Tab("Details", self.tab_details()),
                Tab("Edit trip", self.tab_edit()),
                value=self.tab, on_change=self.set_tab,
            ),
            Row(
                Spacer(),
                Button("Close", variant="outline-gray",
                       on_click=self.close_trip),
            ),
            gap=24,
        )

    def tab_days(self):
        if len(self.days_of(self.open_ref)) == 0:
            return Column(
                EmptyState(
                    "calendar", "No steps on this trip yet",
                    "The Planner fills the days when a request is processed. A "
                    "trip taken by phone gets its days added here.",
                    Button("Add a step", icon="plus",
                           on_click=self.open_new_step),
                ),
                gap=24,
            )
        else:
            return Column(
                *[self.day_block(day) for day in self.days_of(self.open_ref)],
                Row(Spacer(),
                    Button("Add a step", icon="plus", variant="outline-gray",
                           on_click=self.open_new_step)),
                gap=24,
            )

    def day_block(self, day):
        return Container(
            Column(
                Text(f"Day {day}", weight="semibold"),
                Divider(),
                Column(
                    *[self.step_row(step)
                      for step in self.steps_of_day(self.open_ref, day)],
                    gap=8,
                ),
                gap=16,
            ),
            variant="card", padding=24,
        )

    def step_row(self, step):
        return Row(
            Text(f"{step['data'].get('seq', 0)}.", variant="muted"),
            TimeText(step["data"].get("start_at", "")),
            Expanded(
                Column(
                    Text(self.step_title(step), weight="medium"),
                    Text(self.step_detail(step), variant="muted"),
                    gap=4,
                ),
            ),
            StatusTag(step["data"].get("status", "planned")),
            Button("Edit", variant="ghost-gray",
                   on_click=lambda: self.edit_step(step["id"],
                                                   self.step_title(step))),
            gap=16, align="center",
        )

    def step_title(self, step):
        if step["data"].get("kind", "") == "transfer":
            return "Transfer · " + self.trajet_label(
                step["data"].get("trajet_ref", ""))
        elif step["data"].get("kind", "") == "activity":
            return "Activity · " + self.activity_name(
                step["data"].get("activity_ref", ""))
        elif step["data"].get("kind", "") == "night":
            return "Night · " + self.accommodation_name(
                step["data"].get("accommodation_ref", ""))
        else:
            return step["data"].get("kind", "Step")

    def step_detail(self, step):
        parts = []
        vehicle = self.vehicle_label(step["data"].get("vehicle_ref", ""))
        driver = self.driver_name(step["data"].get("driver_ref", ""))
        guide = self.guide_name(step["data"].get("guide_ref", ""))
        if vehicle != "—":
            parts.append("Vehicle " + vehicle)
        if driver != "—":
            parts.append("Driver " + driver)
        if guide != "—":
            parts.append("Guide " + guide)
        rooms = step["data"].get("rooms", None)
        if rooms is not None:
            parts.append(f"{rooms} rooms")
        if len(parts) == 0:
            return "Nothing assigned yet"
        return " · ".join(parts)

    def tab_details(self):
        if self.trip_by_ref(self.open_ref) is None:
            return Text("This trip is no longer in the list — close the panel "
                        "and refresh.", variant="muted")
        else:
            return self.details_card()

    def details_card(self):
        return Column(
            FieldLine("Title", self.trip_by_ref(self.open_ref)["data"].get("title", "")),
            FieldLine("Status", self.trip_by_ref(self.open_ref)["data"].get("status", "")),
            FieldLine("Customer", self.customer_name(
                self.trip_by_ref(self.open_ref)["data"].get("customer_ref", ""))),
            FieldLine("Channel", self.trip_by_ref(self.open_ref)["data"].get("channel", "")),
            FieldLine("Travellers", f"{self.trip_by_ref(self.open_ref)['data'].get('pax', 1)}"),
            FieldLine("Start", self.trip_by_ref(self.open_ref)["data"].get("start_date", "") or "—"),
            FieldLine("End", self.trip_by_ref(self.open_ref)["data"].get("end_date", "") or "—"),
            FieldLine("Arrival flight",
                      self.trip_by_ref(self.open_ref)["data"].get("flight_number", "") or "—"),
            FieldLine("Scheduled arrival (UTC)",
                      self.trip_by_ref(self.open_ref)["data"].get("arrival_at", "") or "—"),
            FieldLine("Current quote",
                      self.trip_by_ref(self.open_ref)["data"].get("current_quote_ref", "") or "—"),
            Row(
                SizedBox(Text("Budget", variant="muted"), width=180),
                Expanded(BudgetValue(self.trip_by_ref(self.open_ref)["data"].get("budget_usd", None))),
                gap=16, align="center",
            ),
            HelpNote("Amounts are stored as integer US cents and shown in "
                     "dollars: 600000 in the table is $6,000.00 here."),
            HelpNote("Before confirming airport pickup, verify the flight number and arrival time "
                     "with the airline. Safari OS does not determine visa eligibility or transit "
                     "rules; direct the traveller to the official immigration authority and escalate "
                     "uncertain cases."),
            gap=12,
        )


    def tab_edit(self):
        if self.trip_by_ref(self.open_ref) is None:
            return Text("This trip is no longer in the list — close the panel "
                        "and refresh.", variant="muted")
        elif not self.editing:
            return Column(
                Text("Saving rewrites this trip file. Every column the row "
                     "already holds is kept: the editor copies the whole row "
                     "first, because update_row replaces the payload.",
                     variant="muted"),
                Row(Spacer(),
                    Button("Edit this trip", icon="edit",
                           on_click=self.edit_trip)),
                gap=16,
            )
        else:
            return RowEditor(
                table=self.edit_table,
                row_id=self.edit_row_id,
                draft=self.edit_draft,
                fields=self.trip_fields(),
                on_done=self.trip_saved,
            )

    def step_modal(self):
        return Modal(
            Column(
                Text(self.step_label, weight="semibold"),
                Text("Assign a vehicle, a driver or a guide, or move the step "
                     "to another status.", variant="muted"),
                RowEditor(
                    table=self.tables.get("trip_steps", ""),
                    row_id=self.step_row_id,
                    draft=self.step_draft,
                    fields=self.step_fields(),
                    on_done=self.step_saved,
                ),
                Row(Spacer(),
                    Button("Cancel", variant="outline-gray",
                           on_click=self.close_step)),
                gap=16,
            ),
            open=self.step_open, on_close=self.close_step,
            title="Edit step",
        )

    # --- adding a day ------------------------------------------------------

    def open_new_step(self):
        self.step_new_open = True
        self.step_new_error = ""
        self.step_new_day = f"{len(self.days_of(self.open_ref)) + 1}"
        self.step_new_seq = "1"
        self.step_new_kind = "transfer"
        self.step_new_trajet = ""
        self.step_new_activity = ""
        self.step_new_night = ""
        self.step_new_rooms = "1"
        self.step_new_start = ""
        self.step_new_vehicle = ""
        self.step_new_driver = ""
        self.step_new_guide = ""

    def close_new_step(self):
        self.step_new_open = False

    def set_step_new_day(self, value):
        self.step_new_day = value

    def set_step_new_seq(self, value):
        self.step_new_seq = value

    def set_step_new_kind(self, value):
        self.step_new_kind = value

    def set_step_new_trajet(self, value):
        self.step_new_trajet = value

    def set_step_new_activity(self, value):
        self.step_new_activity = value

    def set_step_new_night(self, value):
        self.step_new_night = value

    def set_step_new_rooms(self, value):
        self.step_new_rooms = value

    def set_step_new_start(self, value):
        self.step_new_start = value

    def set_step_new_vehicle(self, value):
        self.step_new_vehicle = value

    def set_step_new_driver(self, value):
        self.step_new_driver = value

    def set_step_new_guide(self, value):
        self.step_new_guide = value

    async def create_step(self):
        if self.step_new_saving:
            return
        if self.open_ref == "":
            self.step_new_error = "Open a trip first."
            return
        if self.tables.get("trip_steps", "") == "":
            self.step_new_error = "Create the tables in Admin first."
            return
        self.step_new_saving = True
        self.step_new_error = ""
        now = self.now_iso()
        data = {}
        data["ref"] = self.new_ref("stp")
        data["created_at"] = now
        data["updated_at"] = now
        data["source"] = "operator"
        data["trip_ref"] = self.open_ref
        data["day"] = self.as_int(self.step_new_day, 1)
        data["seq"] = self.as_int(self.step_new_seq, 1)
        data["kind"] = self.step_new_kind
        data["status"] = "planned"
        if self.step_new_start != "":
            data["start_at"] = self.step_new_start
        if self.step_new_kind == "transfer":
            data["trajet_ref"] = self.step_new_trajet
        elif self.step_new_kind == "activity":
            data["activity_ref"] = self.step_new_activity
        else:
            data["accommodation_ref"] = self.step_new_night
            data["rooms"] = self.as_int(self.step_new_rooms, 1)
        if self.step_new_vehicle != "":
            data["vehicle_ref"] = self.step_new_vehicle
        if self.step_new_driver != "":
            data["driver_ref"] = self.step_new_driver
        if self.step_new_guide != "":
            data["guide_ref"] = self.step_new_guide
        try:
            await workpeg.add_row(self.tables.get("trip_steps", ""),
                                  {"data": data, "position": clock.now()})
            toast("Step added", kind="success")
            self.step_new_open = False
            await self.load()
        except Exception:
            self.step_new_error = "The trip step could not be created. Check your access and try again."
        self.step_new_saving = False

    def new_step_button(self):
        if self.step_new_saving:
            return Button("Adding...", disabled=True)
        else:
            return Button("Add the step", icon="plus",
                          on_click=self.create_step)

    def trajet_choices(self):
        choices = [{"value": "", "label": "— pick a route —"}]
        for row in self.trajets:
            choices.append({"value": row["data"].get("ref", ""),
                            "label": row["data"].get("depart", "") + " → "
                                     + row["data"].get("arrivee", "")})
        return choices

    def activity_choices(self):
        choices = [{"value": "", "label": "— pick an activity —"}]
        for row in self.activities:
            choices.append({"value": row["data"].get("ref", ""),
                            "label": row["data"].get("name", "")})
        return choices

    def accommodation_choices(self):
        choices = [{"value": "", "label": "— pick a hotel —"}]
        for row in self.accommodations:
            choices.append({"value": row["data"].get("ref", ""),
                            "label": row["data"].get("name", "")})
        return choices

    def new_step_modal(self):
        return Modal(
            Column(
                Text("A day in a trip is a sequence of steps: a transfer, an "
                     "activity, or a night. Add them in order.", variant="muted"),
                ErrorNote(self.step_new_error),
                Row(
                    Expanded(
                        Input(TextInput(value=self.step_new_day,
                                        on_change=self.set_step_new_day),
                              label="Day"),
                    ),
                    Expanded(
                        Input(TextInput(value=self.step_new_seq,
                                        on_change=self.set_step_new_seq),
                              label="Sequence in the day"),
                    ),
                    Expanded(
                        Select(
                            options=[
                                {"value": "transfer", "label": "Transfer"},
                                {"value": "activity", "label": "Activity"},
                                {"value": "night", "label": "Night"},
                            ],
                            value=self.step_new_kind,
                            on_change=self.set_step_new_kind,
                            label="Kind",
                        ),
                    ),
                    gap=16, align="end",
                ),
                Select(options=self.trajet_choices(), value=self.step_new_trajet,
                       on_change=self.set_step_new_trajet, label="Route"),
                Select(options=self.activity_choices(),
                       value=self.step_new_activity,
                       on_change=self.set_step_new_activity, label="Activity"),
                Row(
                    Expanded(
                        Select(options=self.accommodation_choices(),
                               value=self.step_new_night,
                               on_change=self.set_step_new_night,
                               label="Hotel"),
                    ),
                    Expanded(
                        Input(TextInput(value=self.step_new_rooms,
                                        on_change=self.set_step_new_rooms),
                              label="Rooms"),
                    ),
                    gap=16, align="end",
                ),
                Input(TextInput(value=self.step_new_start,
                                on_change=self.set_step_new_start),
                      label="Starts at", hint="2026-12-05T11:20:00.000Z (UTC)"),
                Row(
                    Select(options=self.vehicle_choices(),
                           value=self.step_new_vehicle,
                           on_change=self.set_step_new_vehicle,
                           label="Vehicle"),
                    Select(options=self.driver_choices(),
                           value=self.step_new_driver,
                           on_change=self.set_step_new_driver,
                           label="Driver"),
                    Select(options=self.guide_choices(),
                           value=self.step_new_guide,
                           on_change=self.set_step_new_guide,
                           label="Guide"),
                    gap=16, align="end",
                ),
                HelpNote("Only the field that matches the kind is stored: a "
                         "transfer keeps the route, an activity the activity, "
                         "a night the hotel and the room count."),
                Row(
                    Spacer(),
                    Button("Cancel", variant="outline-gray",
                           on_click=self.close_new_step),
                    self.new_step_button(),
                    gap=8,
                ),
                gap=16,
            ),
            open=self.step_new_open, on_close=self.close_new_step,
            title="Add a step",
        )
