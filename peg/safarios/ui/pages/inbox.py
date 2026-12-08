"""Inbox: customer messages on every channel.

Reads `channel_messages` and `trips`. Writes `trip_ref` and `processed` through
RowEditor. The test tab posts to `POST {BACKEND_URL}/api/sim/channel-message`
using `BACKEND_URL` / `SYNC_TOKEN` compiled with the page (see config.py).
"""
from workpeg.ui import ( App, Button, Column, Expanded, Input, Modal, Padding,
    Row, Select, Spacer, State, Tab, Table, TableCell, TableHeader, TableRow,
    Tabs, Text, TextArea, TextInput, biz_url, http, navigate, on_table_change,
    set_title, store, toast, workpeg,
)

from components import ( EmptyState, ErrorNote, LoadingState, PageHeader,
    RowEditor, Section, StatusTag, WhenText,
)
# Must match config.py (same file constants are required by the Peg compiler).
BACKEND_URL = "http://localhost:8787"
SYNC_TOKEN = "dev-sync-change-me"

LIMIT = 500

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"


class InboxPage(App):
    tables = State({})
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

    def api_base(self):
        return BACKEND_URL

    def api_token(self):
        return SYNC_TOKEN

    def api_ready(self):
        return BACKEND_URL != "" and SYNC_TOKEN != ""

    def api_label(self):
        if BACKEND_URL == "":
            return "not configured"
        return BACKEND_URL

    def friendly_error(self, message):
        text = message if message != "" else ""
        if text == "":
            return ("Something went wrong. Check your connection and try again.")
        lower = text.lower()
        if "http 401" in lower or "http 403" in lower:
            return "You do not have permission for this action."
        if "http 404" in lower:
            return "The server could not find that resource."
        if "http 409" in lower:
            return "Another session already handled this item."
        if "http 4" in lower or "http 5" in lower:
            return "The server could not complete the request. Try again later."
        return "Something went wrong. Try again or ask an administrator."

    async def on_mount(self):
        store.page_title = "Inbox"
        set_title("Inbox")
        await self.load()

    async def changed(self, event):
        alias = event.get("alias", "")
        if alias == "channel_messages" or alias == "":
            await self.refresh_messages()

    async def load(self):
        try:
            found = await workpeg.get_tables(NAMESPACE)
            by_alias = {}
            for table in found:
                by_alias[table.get("alias", "")] = table["uuid"]
            self.tables = by_alias
            msg_uuid = by_alias.get("channel_messages", "")
            if msg_uuid != "":
                on_table_change(self.changed, table=msg_uuid)
            self.messages = await self.fetch("channel_messages")
            self.trips = await self.fetch("trips")
            self.error = ""
        except Exception as e:
            self.error = self.friendly_error(e.message)
        self.loading = False

    async def fetch(self, alias):
        if self.tables.get(alias, "") == "":
            return []
        return await workpeg.get_rows(self.tables.get(alias, ""), limit=LIMIT)

    async def retry(self):
        self.loading = True
        await self.load()

    async def refresh_messages(self):
        try:
            self.messages = await self.fetch("channel_messages")
            self.trips = await self.fetch("trips")
            self.error = ""
        except Exception as e:
            self.error = self.friendly_error(e.message)

    # --- backend -----------------------------------------------------------

    def backend(self):
        return self.api_base()

    def token(self):
        return self.api_token()

    def backend_ready(self):
        return self.api_ready()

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
            self.send_error = (
                "The backend is not configured in this Peg build yet.")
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
                    "that BACKEND_URL in config.py matches the Worker.")
        return self.friendly_error(message)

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
                Text("Backend: " + self.api_label(), variant="caption"),
                gap=16,
            ),
        )

    def send_button(self):
        if self.sending:
            return Button("Sending...", disabled=True)
        elif not self.backend_ready():
            return Button("Configure config.py first",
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
