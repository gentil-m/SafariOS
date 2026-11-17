"""The Inbox: every customer message, on every channel, plus the two demo
buttons that simulate a WhatsApp or an email arriving.

Reads `channel_messages` and `trips`. Writes `channel_messages.processed` and
`trip_ref` through RowEditor. The "message received" button calls the backend
simulator `POST {backend_url}/api/sim/channel-message`; `backend_url` and
`sync_token` come from the `settings` table, never from code, because a compiled
Peg page is public JavaScript (prompt.md §7).

Every network call is guarded: with the backend down the page still renders and
says why the button did nothing.
"""
from workpeg.ui import ( App, Button, Column, Expanded, Input, Modal, Padding,
    Row, Select, Spacer, State, Tab, Table, TableCell, TableHeader, TableRow,
    Tabs, Text, TextArea, TextInput, biz_url, http, navigate, on_table_change,
    set_title, store, toast, workpeg,
)

from components import ( EmptyState, ErrorNote, LoadingState, PageHeader,
    RowEditor, Section, StatusTag, WhenText,
)
LIMIT = 500

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"


class InboxPage(App):
    tables = State({})
    settings = State({})
    messages = State([])
    trips = State([])
    loading = State(True)
    error = State("")
    send_error = State("")
    sending = State(False)

    channel = State("whatsapp")
    sender = State("")
    message_body = State("")

    tab = State(0)

    editing = State(False)
    edit_table = State("")
    edit_row_id = State(0)
    edit_draft = State({})
    edit_label = State("")

    async def on_mount(self):
        store.page_title = "Inbox"
        set_title("Inbox")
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
            self.settings = await self.setting_map()
            self.messages = await self.fetch("channel_messages")
            self.trips = await self.fetch("trips")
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

    # --- backend -----------------------------------------------------------

    def backend(self):
        return self.settings.get("backend_url", "")

    def token(self):
        return self.settings.get("sync_token", "")

    def backend_ready(self):
        return self.backend() != ""

    def set_channel(self, value):
        self.channel = value

    def set_sender(self, value):
        self.sender = value

    def set_body(self, value):
        self.message_body = value

    async def send_message(self):
        if self.sending:
            return
        if not self.backend_ready():
            self.send_error = ("No backend_url in the settings table. Open "
                               "Admin, set the backend URL and the sync token, "
                               "then come back.")
            return
        if self.sender == "" or self.message_body == "":
            self.send_error = "A sender and a message body are both required."
            return
        self.sending = True
        self.send_error = ""
        try:
            await http.post(
                self.backend() + "/api/sim/channel-message",
                {"channel": self.channel, "sender": self.sender,
                 "body": self.message_body},
                auth=self.token(),
            )
            toast("Message received — the orchestrator is handling it",
                  kind="success")
            self.sender = ""
            self.message_body = ""
        except Exception as e:
            self.send_error = self.readable(e.message)
        self.sending = False

    def readable(self, message):
        if message == "":
            return ("The backend did not answer. Check that it is running and "
                    "that its URL is right in Admin.")
        return message

    def go_admin(self):
        navigate(biz_url("/admin"))

    # --- naming ------------------------------------------------------------

    def trip_title(self, ref):
        found = next((t for t in self.trips
                      if t["data"].get("ref", "") == ref), None)
        if found is None:
            return ""
        return found["data"].get("title", "")

    def new_messages(self):
        return [m for m in self.messages
                if not m["data"].get("processed", False)]

    # --- edit --------------------------------------------------------------

    def edit_message(self, row_id, label):
        row = next((m for m in self.messages if m["id"] == row_id), None)
        if row is None:
            return
        draft = {}
        for key in row["data"]:
            draft[key] = row["data"][key]
        self.edit_draft = draft
        self.edit_row_id = row_id
        self.edit_table = self.tables.get("channel_messages", "")
        self.edit_label = label
        self.editing = True

    async def saved(self):
        self.editing = False
        await self.load()

    def close_edit(self):
        self.editing = False

    def trip_choices(self):
        choices = [{"value": "", "label": "— not linked —"}]
        for row in self.trips:
            choices.append({"value": row["data"].get("ref", ""),
                            "label": row["data"].get("title", "")})
        return choices

    def message_fields(self):
        return [
            {"name": "trip_ref", "label": "Linked trip", "kind": "choice",
             "choices": self.trip_choices()},
            {"name": "processed", "label": "Handled", "kind": "boolean"},
        ]

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Inbox",
                    "Website, WhatsApp, email and phone requests in one list.",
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
            return LoadingState("Loading the inbox...")
        elif self.tables.get("channel_messages", "") == "":
            return EmptyState(
                "inbox", "No inbox table in this business",
                "Open Admin and run Table setup once, then load the demo data.",
                Button("Open Admin", variant="outline-gray",
                       on_click=self.go_admin),
            )
        else:
            return Column(
                ErrorNote(self.error),
                Tabs(
                    Tab("Messages", self.message_list()),
                    Tab("Simulate a message", self.simulator_panel()),
                    value=self.tab, on_change=self.set_tab,
                ),
                self.edit_modal(),
                gap=24,
            )

    def message_list(self):
        if len(self.messages) == 0:
            return EmptyState(
                "inbox", "No message yet",
                "A request from the website appears here, and the simulator on "
                "the next tab stands in for WhatsApp and email.",
                Button("Simulate a message", variant="outline-gray",
                       on_click=self.show_simulator),
            )
        else:
            return Table(
                TableHeader(
                    TableCell(title="Received"),
                    TableCell(title="Channel"),
                    TableCell(title="Sender"),
                    TableCell(title="Message"),
                    TableCell(title="Trip"),
                    TableCell(title="Handled"),
                    TableCell(title=""),
                ),
                *[TableRow(
                    TableCell(WhenText(m["data"].get("received_at", ""))),
                    TableCell(StatusTag(m["data"].get("channel", ""))),
                    TableCell(Text(m["data"].get("sender", ""),
                                   weight="medium")),
                    TableCell(Text(m["data"].get("body", ""))),
                    TableCell(Text(self.trip_title(
                        m["data"].get("trip_ref", "")) or "—",
                        variant="muted")),
                    TableCell(self.handled_tag(m)),
                    TableCell(
                        Button("Link", variant="ghost-gray",
                               on_click=lambda: self.edit_message(
                                   m["id"], m["data"].get("sender", "message"))),
                        align="end",
                    ),
                ) for m in self.messages],
                search="Search messages",
                sortable=True,
                page_size=25,
                footer=Text(f"{len(self.messages)} messages, "
                            f"{len(self.new_messages())} not handled",
                            variant="caption"),
            )

    def handled_tag(self, message):
        if message["data"].get("processed", False):
            return StatusTag("done")
        else:
            return StatusTag("pending")

    def set_tab(self, value):
        self.tab = value

    def show_simulator(self):
        # The strip is controlled by `self.tab`, so this really opens the
        # second panel rather than telling the person where to click.
        self.tab = 1

    def simulator_panel(self):
        return Section(
            "Stand in for WhatsApp or email",
            "The demo uses these two channels as simulations: the message goes "
            "to the backend, which appends it to the inbox the way a real "
            "webhook would.",
            Column(
                ErrorNote(self.send_error),
                Row(
                    Select(
                        options=[
                            {"value": "whatsapp", "label": "WhatsApp"},
                            {"value": "email", "label": "Email"},
                        ],
                        value=self.channel, on_change=self.set_channel,
                        label="Channel",
                    ),
                    Expanded(
                        Input(TextInput(value=self.sender,
                                        on_change=self.set_sender),
                              label="Sender",
                              hint="Phone number or email address"),
                    ),
                    gap=16, align="end",
                ),
                Input(TextArea(value=self.message_body, on_change=self.set_body, rows=4),
                      label="Message",
                      hint="What the customer wrote, verbatim."),
                Row(
                    Spacer(),
                    self.send_button(),
                ),
                Text("Backend: " + (self.backend() or "not configured"),
                     variant="caption"),
                gap=16,
            ),
        )

    def send_button(self):
        if self.sending:
            return Button("Sending...", disabled=True)
        elif not self.backend_ready():
            return Button("Set the backend URL first",
                          variant="outline-gray", on_click=self.go_admin)
        else:
            return Button("Message received", icon="send",
                          on_click=self.send_message)

    def edit_modal(self):
        return Modal(
            Column(
                Text(self.edit_label, weight="semibold"),
                Text("Link the message to the trip it produced, and mark it "
                     "handled once somebody has answered it.",
                     variant="muted"),
                RowEditor(
                    table=self.edit_table,
                    row_id=self.edit_row_id,
                    draft=self.edit_draft,
                    fields=self.message_fields(),
                    on_done=self.saved,
                ),
                Row(Spacer(),
                    Button("Cancel", variant="outline-gray",
                           on_click=self.close_edit)),
                gap=16,
            ),
            open=self.editing, on_close=self.close_edit,
            title="Message",
        )
