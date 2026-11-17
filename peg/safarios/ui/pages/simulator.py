"""Simulator: the four buttons that stand in for the world going wrong.

Each button calls one backend simulator (prompt.md §11). They exist so the demo
can show a flight delay, a breakdown, a park closed by weather and an inbound
WhatsApp without waiting for the real world.

Nothing is written to the tables from here: the backend starts an orchestrator
run, the Trip Monitor proposes orders, and the Agent orders page applies them.
That is the whole option-B loop, visible in two pages.
"""
from workpeg.ui import ( App, Button, Column, Expanded, Icon, Input, Padding,
    Row, Select, Spacer, State, Text, TextArea, TextInput, biz_url, dates,
    http, navigate, on_table_change, set_title, store, toast, workpeg,
)

from components import ( EmptyState, ErrorNote, HelpNote, LoadingState,
    PageHeader, Section,
)
LIMIT = 500

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"


class SimulatorPage(App):
    tables = State({})
    settings = State({})
    trips = State([])
    vehicles = State([])
    parks = State([])
    loading = State(True)
    error = State("")
    busy = State(False)
    report = State("")

    trip_ref = State("")
    delay_hours = State("4")
    vehicle_ref = State("")
    park_ref = State("")
    park_date = State("")
    channel = State("whatsapp")
    sender = State("")
    message_body = State("")

    async def on_mount(self):
        store.page_title = "Simulator"
        set_title("Simulator")
        on_table_change(self.changed)
        self.park_date = dates.today("Africa/Kigali")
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
            self.settings = await self.setting_map()
            self.trips = await self.fetch("trips")
            self.vehicles = await self.fetch("vehicles")
            self.parks = await self.fetch("parks")
            self.error = ""
        except Exception as e:
            self.error = e.message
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

    def backend(self):
        return self.settings.get("backend_url", "")

    def token(self):
        return self.settings.get("sync_token", "")

    def backend_ready(self):
        return self.backend() != ""

    def readable(self, message):
        if message == "":
            return ("The backend did not answer. Nothing was simulated — check "
                    "that it is running and that its URL is right in Admin.")
        return message

    # --- setters -----------------------------------------------------------

    def set_trip(self, value):
        self.trip_ref = value

    def set_delay(self, value):
        self.delay_hours = value

    def set_vehicle(self, value):
        self.vehicle_ref = value

    def set_park(self, value):
        self.park_ref = value

    def set_park_date(self, value):
        self.park_date = value

    def set_channel(self, value):
        self.channel = value

    def set_sender(self, value):
        self.sender = value

    def set_body(self, value):
        self.message_body = value

    # --- calls -------------------------------------------------------------

    async def post(self, path, payload, label):
        if self.busy:
            return
        if not self.backend_ready():
            self.report = ("No backend_url in the settings table. Set it in "
                           "Admin, then try again.")
            return
        self.busy = True
        self.report = ""
        try:
            answer = await http.post(self.backend() + path, payload,
                                     auth=self.token())
            if "runId" in answer:
                run = answer.get("runId", "")
            else:
                run = ""
            self.report = (label + " sent. "
                           + ("Run " + run + " started — watch the Agent log."
                              if run != ""
                              else "The backend accepted it."))
            toast(label + " sent", kind="success")
        except Exception as e:
            self.report = self.readable(e.message)
            toast(self.report, kind="danger")
        self.busy = False
        await self.load()

    async def flight_delay(self):
        if self.trip_ref == "":
            self.report = "Pick the trip whose flight is late."
            return
        await self.post("/api/sim/flight-delay",
                        {"tripRef": self.trip_ref,
                         "hours": float(self.delay_hours)},
                        "Flight delay")

    async def vehicle_breakdown(self):
        if self.vehicle_ref == "":
            self.report = "Pick the vehicle that broke down."
            return
        await self.post("/api/sim/vehicle-breakdown",
                        {"vehicleRef": self.vehicle_ref},
                        "Vehicle breakdown")

    async def park_closed(self):
        if self.park_ref == "":
            self.report = "Pick the park that is closed."
            return
        await self.post("/api/sim/park-closed",
                        {"parkRef": self.park_ref, "date": self.park_date,
                         "reason": "Closed by weather"},
                        "Park closure")

    async def channel_message(self):
        if self.sender == "" or self.message_body == "":
            self.report = "A sender and a message are both required."
            return
        await self.post("/api/sim/channel-message",
                        {"channel": self.channel, "sender": self.sender,
                         "body": self.message_body},
                        "Message")
        self.sender = ""
        self.message_body = ""

    # --- choice lists ------------------------------------------------------

    def trip_choices(self):
        choices = [{"value": "", "label": "— pick a trip —"}]
        for row in self.trips:
            choices.append({"value": row["data"].get("ref", ""),
                            "label": row["data"].get("title", "")})
        return choices

    def vehicle_choices(self):
        choices = [{"value": "", "label": "— pick a vehicle —"}]
        for row in self.vehicles:
            choices.append({"value": row["data"].get("ref", ""),
                            "label": row["data"].get("plate", "") + " · "
                                     + row["data"].get("model", "")})
        return choices

    def park_choices(self):
        choices = [{"value": "", "label": "— pick a park —"}]
        for row in self.parks:
            choices.append({"value": row["data"].get("ref", ""),
                            "label": row["data"].get("name", "")})
        return choices

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Simulator",
                    "Four buttons that make the world misbehave, so the demo "
                    "does not have to wait for it.",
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
            return LoadingState("Loading the demo fixtures...")
        elif not self.backend_ready():
            return Column(
                EmptyState(
                    "flask", "The backend is not configured",
                    "The simulators call the Hono backend, which starts the "
                    "agent run. Set backend_url and sync_token in Admin first.",
                    Button("Open Admin", variant="outline-gray",
                           on_click=self.go_admin),
                ),
                gap=24,
            )
        else:
            return Column(
                ErrorNote(self.error),
                ErrorNote(self.report),
                Section(
                    "Flight delayed",
                    "Shifts the airport transfer, finds the driver who is free "
                    "at the new time, and tells the hotel.",
                    Column(
                        Input(
                            TextInput(value=self.trip_ref,
                                      on_change=self.set_trip),
                            label="Trip",
                            hint="The ref of the trip, e.g. trp_…",
                        ),
                        Input(
                            TextInput(value=self.delay_hours,
                                      on_change=self.set_delay),
                            label="Delay in hours", hint="4 is the demo value",
                        ),
                        Row(
                            Text("Pick from the list to copy a ref:",
                                 variant="caption"),
                            Spacer(),
                            gap=8, align="center",
                        ),
                        Column(
                            *[Row(Icon("route", size=16),
                                  Expanded(Text(t["data"].get("title", ""))),
                                  Button("Use", variant="ghost-gray",
                                         on_click=lambda: self.use_trip(
                                             t["data"].get("ref", ""))),
                                  gap=8, align="center")
                              for t in self.trips],
                            gap=8,
                        ),
                        Row(
                            Spacer(),
                            self.delay_button(),
                        ),
                        gap=16,
                    ),
                ),
                Section(
                    "Vehicle breakdown",
                    "Marks the vehicle broken, reassigns a free vehicle and a "
                    "free driver to the affected steps.",
                    Column(
                        Select(options=self.vehicle_choices(),
                               value=self.vehicle_ref,
                               on_change=self.set_vehicle,
                               label="Vehicle"),
                        Row(
                            Spacer(),
                            self.breakdown_button(),
                        ),
                        gap=16,
                    ),
                ),
                Section(
                    "Park closed by weather",
                    "Replaces the affected activity with an alternative inside "
                    "the same day and area.",
                    Column(
                        Select(options=self.park_choices(), value=self.park_ref,
                               on_change=self.set_park, label="Park"),
                        Input(
                            TextInput(value=self.park_date,
                                      on_change=self.set_park_date),
                            label="Date", hint="YYYY-MM-DD",
                        ),
                        Row(
                            Spacer(),
                            self.park_button(),
                        ),
                        gap=16,
                    ),
                ),
                Section(
                    "Inbound message",
                    "A WhatsApp or an email arriving: the orchestrator reads it "
                    "and drafts a trip.",
                    Column(
                        Row(
                            Select(
                                options=[
                                    {"value": "whatsapp",
                                     "label": "WhatsApp"},
                                    {"value": "email", "label": "Email"},
                                ],
                                value=self.channel, on_change=self.set_channel,
                                label="Channel",
                            ),
                            Expanded(
                                Input(TextInput(value=self.sender,
                                                on_change=self.set_sender),
                                      label="Sender"),
                            ),
                            gap=16, align="end",
                        ),
                        Input(TextArea(value=self.message_body,
                                       on_change=self.set_body, rows=4),
                              label="Message"),
                        Row(
                            Spacer(),
                            self.message_button(),
                        ),
                        gap=16,
                    ),
                ),
                HelpNote("Every one of these is a POST to the backend with the "
                         "sync token. The agent run then writes orders, which "
                         "appear on the Agent orders page for a decision."),
                gap=24,
            )

    def use_trip(self, ref):
        self.trip_ref = ref

    def delay_button(self):
        if self.busy:
            return Button("Sending...", disabled=True)
        else:
            return Button("Delay the flight", icon="plane",
                          on_click=self.flight_delay)

    def breakdown_button(self):
        if self.busy:
            return Button("Sending...", disabled=True)
        else:
            return Button("Break the vehicle", icon="tools",
                          on_click=self.vehicle_breakdown)

    def park_button(self):
        if self.busy:
            return Button("Sending...", disabled=True)
        else:
            return Button("Close the park", icon="alert-triangle",
                          variant="outline-gray",
                          on_click=self.park_closed)

    def message_button(self):
        if self.busy:
            return Button("Sending...", disabled=True)
        else:
            return Button("Send the message", icon="send",
                          variant="outline-gray",
                          on_click=self.channel_message)
