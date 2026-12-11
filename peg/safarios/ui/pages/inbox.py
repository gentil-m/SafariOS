"""Inbox: real customer messages linked to their trips.

Reads `channel_messages` and `trips`. Writes `trip_ref` and `processed` through
RowEditor.
"""
from workpeg.ui import ( App, Button, Column, Expanded, Input, Modal, Padding,
    Row, Spacer, State, Table, TableCell, TableHeader, TableRow, Text,
    TextInput, biz_url, navigate, on_table_change, set_title, workpeg,
)

from components import ( EmptyState, ErrorNote, LoadingState, PageHeader,
    RowEditor, StatusTag, WhenText,
)

LIMIT = 500

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"


class InboxPage(App):
    tables = State({})
    subscribed_tables = State([])
    messages = State([])
    trips = State([])
    loading = State(True)
    error = State("")

    editing = State(False)
    edit_table = State("")
    edit_row_id = State(0)
    edit_draft = State({})
    edit_label = State("")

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
                alias = table.get("name", "").lower().replace(" ", "_")
                if alias == "trajets_(fixed_route_prices)":
                    alias = "trajets"
                elif alias == "permit_types_(rdb)":
                    alias = "permit_types"
                by_alias[alias] = table["uuid"]
            self.tables = by_alias
            msg_uuid = by_alias.get("channel_messages", "")
            if msg_uuid != "" and msg_uuid not in self.subscribed_tables:
                on_table_change(self.changed, table=msg_uuid)
                self.subscribed_tables = self.subscribed_tables + [msg_uuid]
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
                "Open Admin and create the Workpeg tables. Messages appear here when real tourist requests arrive.",
                Button("Open Admin", variant="outline-gray",
                       on_click=self.go_admin),
            )
        else:
            return Column(
                ErrorNote(self.error),
                self.message_list(),
                self.edit_modal(),
                gap=24,
            )

    def message_list(self):
        if len(self.messages) == 0:
            return EmptyState(
                "inbox", "No message yet",
                "Real customer messages appear here after the website or channel webhook sends them.",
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
