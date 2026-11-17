"""Agent log: what the agents are doing right now.

ONE channel per page (prompt.md R5, §11): this page polls
`GET {backend_url}/api/agent-logs?since=` every two seconds. It never opens a
WebSocket and an SSE stream at once, and it does not touch a Workpeg host.

The log it shows is the backend's — ReplicaDO is the only source for the live
view; the `agent_logs` table is a lossy audit trail. When the backend is down the
page says so and keeps the last rows it had, so a screen-share never goes blank
in front of a jury.
"""
from workpeg.ui import ( App, Button, Column, Container, Expanded, Icon,
    Padding, Row, State, Table, TableCell, TableHeader, TableRow, Text,
    biz_url, http, navigate, set_interval, set_title, store, workpeg,
)

from components import ( EmptyState, ErrorNote, LoadingState, LogStatusTag,
    PageHeader, StatusTag, WhenText,
)

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"

# How many rows this page reads. Every read of data people create is windowed.
LIMIT = 500
POLL_MS = 2000


class AgentLogPage(App):
    tables = State({})
    settings = State({})
    logs = State([])
    since = State("")
    loading = State(True)
    error = State("")
    status = State("idle")
    polls = State(0)

    async def on_mount(self):
        store.page_title = "Agent log"
        set_title("Agent log")
        # The interval is registered BEFORE the first await, so a page left
        # mid-load keeps no timer alive behind the person.
        set_interval(self.poll, POLL_MS)
        await self.load()

    async def load(self):
        try:
            found = await workpeg.get_tables(NAMESPACE)
            by_alias = {}
            for table in found:
                by_alias[table.get("alias", "")] = table["uuid"]
            self.tables = by_alias
            self.settings = await self.setting_map()
        except Exception as e:
            self.error = e.message
        self.loading = False
        await self.poll()

    async def setting_map(self):
        if self.tables.get("settings", "") == "":
            return {}
        rows = await workpeg.get_rows(self.tables.get("settings", ""), limit=LIMIT)
        values = {}
        for row in rows:
            values[row["data"].get("key", "")] = row["data"].get("value", "")
        return values

    def backend(self):
        return self.settings.get("backend_url", "")

    def token(self):
        return self.settings.get("sync_token", "")

    async def poll(self):
        if self.backend() == "":
            self.status = "no-backend"
            return
        self.polls = self.polls + 1
        try:
            url = self.backend() + "/api/agent-logs?limit=100"
            if self.since != "":
                url = url + "&since=" + self.since
            answer = await http.get(url, auth=self.token())
            fresh = answer.get("logs", [])
            if len(fresh) > 0:
                merged = []
                for row in fresh:
                    merged.append(row)
                for row in self.logs:
                    merged.append(row)
                self.logs = merged[:200]
            cursor = answer.get("nextSince", None)
            if cursor is None:
                pass
            else:
                self.since = cursor
            self.status = "live"
            self.error = ""
        except Exception as e:
            self.status = "down"
            self.error = self.readable(e.message)

    def readable(self, message):
        if message == "":
            return ("The backend did not answer. The rows below are the last "
                    "ones it sent; check that it is running.")
        return message

    async def retry(self):
        self.loading = True
        await self.load()

    def go_admin(self):
        navigate(biz_url("/admin"))

    def clear(self):
        self.logs = []
        self.since = ""

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Agent log",
                    "Every tool call the agents make, newest first, refreshed "
                    "every two seconds.",
                    Button("Clear", variant="outline-gray", icon="trash",
                           on_click=self.clear),
                ),
                self.body(),
                gap=24,
            ),
            all=24,
        )

    def body(self):
        if self.loading:
            return LoadingState("Connecting to the backend...")
        else:
            return Column(
                self.status_line(),
                ErrorNote(self.error),
                self.log_list(),
                gap=24,
            )

    def status_line(self):
        if self.status == "no-backend":
            return Container(
                Row(
                    Icon("alert-triangle", size=16),
                    Expanded(Text("No backend URL in the settings table, so "
                                  "the log cannot be read. The agents write "
                                  "into the backend's read copy, not into "
                                  "Workpeg.", variant="muted")),
                    Button("Open Admin", variant="outline-gray",
                           on_click=self.go_admin),
                    gap=8, align="center",
                ),
                variant="card", padding=16,
            )
        elif self.status == "down":
            return Container(
                Row(
                    Icon("alert-triangle", size=16),
                    Expanded(Text("The backend is not answering. Showing the "
                                  "last rows it sent.", variant="muted")),
                    Button("Retry", variant="outline-gray", icon="refresh",
                           on_click=self.retry),
                    gap=8, align="center",
                ),
                variant="card", padding=16,
            )
        else:
            return Row(
                StatusTag("available"),
                Text(f"Polling {self.backend()}/api/agent-logs every 2 s "
                     f"({self.polls} polls, {len(self.logs)} entries held)",
                     variant="muted"),
                gap=8, align="center",
            )

    def log_list(self):
        if len(self.logs) == 0:
            return EmptyState(
                "activity", "No agent activity yet",
                "Send a request from the tourist app, or press a button on the "
                "Simulator page, and the tool calls appear here.",
                Button("Open Simulator", variant="outline-gray",
                       on_click=self.go_simulator),
            )
        else:
            return Table(
                TableHeader(
                    TableCell(title="When"),
                    TableCell(title="Agent"),
                    TableCell(title="Tool"),
                    TableCell(title="Status"),
                    TableCell(title="Duration"),
                    TableCell(title="Trip"),
                ),
                *[TableRow(
                    TableCell(WhenText(row.get("ts", ""))),
                    TableCell(Text(row.get("agent", ""), weight="medium")),
                    TableCell(Text(row.get("tool", ""))),
                    TableCell(LogStatusTag(row.get("status", ""))),
                    TableCell(Text(f"{row.get('durationMs', 0)} ms"),
                              align="end", nowrap=True),
                    TableCell(Text(row.get("tripRef", "") or "—",
                                   variant="muted")),
                ) for row in self.logs],
                search="Search the log",
                sortable=True,
                page_size=25,
                footer=Text(f"{len(self.logs)} entries, newest first",
                            variant="caption"),
            )

    def go_simulator(self):
        navigate(biz_url("/simulator"))
