"""Inbox: real customer messages linked to their trips.

Reads `channel_messages` and `trips`. Writes `trip_ref` and `processed` through
RowEditor.
"""
from workpeg.ui import ( App, Button, Column, Expanded, Input, Modal, Padding,
    Row, Spacer, State, Table, TableCell, TableHeader, TableRow, Text,
    TextInput, biz_url, http, location, navigate, on_table_change,
    set_interval, set_title, store, workpeg,
)

from components import ( EmptyState, ErrorNote, LoadingState, PageHeader,
    RowEditor, StatusTag, WhenText,
)

DEV_BACKEND_URL = "http://127.0.0.1:8787"
DEV_SYNC_TOKEN = "dev-local"
PROD_BACKEND_URL = ""
PROD_SYNC_TOKEN = ""
LIMIT = 500

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"


class InboxPage(App):
    tables = State({})
    messages = State([])
    trips = State([])
    trip_titles = State({})
    loading = State(True)
    error = State("")
    seen_sync_version = State(0)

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
                titles[ref] = row["data"].get("title", "")
        self.trip_titles = titles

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

    def merge_backend_rows(self, peg_rows, backend_rows):
        by_ref = {}
        for row in peg_rows:
            if row["data"].get("source", "") != "seed":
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
        set_title("Inbox")
        self.seen_sync_version = store.sync_version
        set_interval(self.watch_sync, 2000)
        on_table_change(self.changed)
        await self.load()

    async def watch_sync(self):
        if store.sync_version != self.seen_sync_version:
            self.seen_sync_version = store.sync_version
            await self.refresh_messages()

    async def changed(self, event):
        changed_uuid = event.get("table", "")
        msg_uuid = self.tables.get("channel_messages", "")
        if changed_uuid == "" or (msg_uuid != "" and changed_uuid == msg_uuid):
            await self.refresh_messages()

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
            await self.refresh_messages()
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
            peg_msgs = await self.fetch("channel_messages")
            peg_trips = await self.fetch("trips")
            if self.api_ready():
                try:
                    overview = await http.get(
                        self.api_base()
                        + "/sync/db-overview?replica=channel_messages,trips&db=inquiry_responses,community_messages",
                        auth=self.api_token(),
                    )
                    rep = overview.get("replica", {})
                    db = overview.get("db", {})
                    combined = []
                    for row in rep.get("channel_messages", []):
                        combined.append(row)
                    for r in db.get("inquiry_responses", []):
                        combined.append({
                            "ref": r.get("response_ref", ""),
                            "channel": "form",
                            "sender": r.get("respondent_name", "") or r.get("respondent_email", "") or "Form",
                            "body": "[" + (r.get("form_title", "") or "Inquiry Form") + "] " + (r.get("answers_json", "") or ""),
                            "received_at": r.get("submitted_at", "") or "",
                            "created_at": r.get("submitted_at", "") or "",
                            "updated_at": r.get("submitted_at", "") or "",
                            "trip_ref": "",
                            "processed": False,
                            "source": "tourist",
                        })
                    for cm in db.get("community_messages", []):
                        combined.append({
                            "ref": cm.get("message_ref", ""),
                            "channel": "community",
                            "sender": cm.get("author_name", "") or "Traveler",
                            "body": cm.get("body", "") or "",
                            "received_at": cm.get("created_at", "") or "",
                            "created_at": cm.get("created_at", "") or "",
                            "updated_at": cm.get("created_at", "") or "",
                            "trip_ref": "",
                            "processed": True,
                            "source": "tourist",
                        })
                    merged_msgs = self.merge_backend_rows(peg_msgs, combined)
                    self.messages = sorted(
                        merged_msgs,
                        key=lambda row: row["data"].get("received_at", "") or row["data"].get("created_at", ""),
                        reverse=True,
                    )
                    self.trips = self.merge_backend_rows(peg_trips, rep.get("trips", []))
                except Exception:
                    self.messages = sorted(
                        peg_msgs,
                        key=lambda row: row["data"].get("received_at", "") or row["data"].get("created_at", ""),
                        reverse=True,
                    )
                    self.trips = peg_trips
            else:
                self.messages = sorted(
                    peg_msgs,
                    key=lambda row: row["data"].get("received_at", "") or row["data"].get("created_at", ""),
                    reverse=True,
                )
                self.trips = peg_trips
            self.rebuild_trip_titles()
            self.error = ""
        except Exception as e:
            self.error = self.friendly_error(e.message)

    def go_admin(self):
        navigate(biz_url("/admin"))

    # --- naming ------------------------------------------------------------

    def trip_title(self, ref):
        return self.trip_titles.get(ref, "")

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
                    alias="channel_messages",
                ),
                Row(Spacer(),
                    Button("Cancel", variant="outline-gray",
                           on_click=self.close_edit)),
                gap=16,
            ),
            open=self.editing, on_close=self.close_edit,
            title="Message",
        )
