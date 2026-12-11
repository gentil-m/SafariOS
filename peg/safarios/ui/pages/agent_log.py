"""Agent log: what the agents are doing right now.

ONE channel per page (prompt.md R5, §11): this page polls
`GET {backend_url}/api/agent-logs?since=` every twenty seconds. It never opens a
WebSocket and an SSE stream at once, and it does not touch a Workpeg host.

The log it shows is the backend's — ReplicaDO is the only source for the live
view; the `agent_logs` table is a lossy audit trail. When the backend is down the
page says so and keeps the last rows it had, so a screen-share never goes blank
in front of a jury.
"""
from workpeg.ui import ( App, Button, Column, Container, Expanded, Icon,
    Padding, Row, State, Table, TableCell, TableHeader, TableRow, Text,
    biz_url, http, location, navigate, set_interval, set_title,
)

from components import ( EmptyState, ErrorNote, LoadingState, LogStatusTag,
    PageHeader, StatusTag, WhenText,
)
DEV_BACKEND_URL = "http://127.0.0.1:8787"
DEV_SYNC_TOKEN = "dev-local"
PROD_BACKEND_URL = ""
PROD_SYNC_TOKEN = ""
POLL_MS = 20000


class AgentLogPage(App):
    logs = State([])
    since = State("")
    loading = State(True)
    error = State("")
    status = State("idle")
    polls = State(0)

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
        set_title("Agent log")
        # The interval is registered BEFORE the first await, so a page left
        # mid-load keeps no timer alive behind the person.
        set_interval(self.poll, POLL_MS)
        await self.load()

    async def load(self):
        self.loading = False
        await self.poll()

    def backend(self):
        return self.api_base()

    def token(self):
        return self.api_token()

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
        except Exception:
            self.status = "down"
            self.error = self.readable("")

    def readable(self, message):
        return "The backend did not answer. Showing the last rows it sent."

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
                    "every twenty seconds.",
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
                    Expanded(Text("The backend is not configured in this Peg build, so "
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
                Text(f"Polling {self.backend()}/api/agent-logs every 20 s "
                     f"({self.polls} polls, {len(self.logs)} entries held)",
                     variant="muted"),
                gap=8, align="center",
            )

    def log_list(self):
        if len(self.logs) == 0:
            return EmptyState(
                "activity", "No agent activity yet",
                "Send a real request from the tourist app, and the tool calls appear here.",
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
