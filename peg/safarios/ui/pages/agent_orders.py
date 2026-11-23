"""Agent orders: the decisions the agents ask for, and the two ways to answer one.

An agent never writes an existing row. It adds an `agent_orders` row that says
"change this ref like that" (prompt.md R4). This page is the only place those
changes become real:

1. **Claim first.** `POST {backend_url}/sync/orders/{ref}/claim` marks the order
   as taken by this session. A second open operator tab gets **409**, so two tabs
   never apply the same change twice. A 409 is an ordinary answer here, not an
   error: it means somebody else already took it, and the page says so.
2. **Apply, then report.** The patch is parsed, the target row is written with the
   read-modify-write helper, and `POST {backend_url}/sync/order-result` tells the
   backend what happened.

`settings.auto_apply_low_risk_orders = "true"` is the decided demo behaviour (17
Nov): a low-risk order is applied by the open operator page without a click, and
the operator watches the decision land and can undo it. High-risk orders always
wait for a person, whatever the setting says.
"""
from workpeg.ui import ( App, Button, Column, Container, Expanded, Icon, Modal,
    Padding, Row, Spacer, State, Table, TableCell, TableHeader, TableRow, Text,
    biz_url, clock, dates, http, json, navigate, on_table_change, set_title,
    store, toast, workpeg,
)

from components import ( EmptyState, ErrorNote, FieldLine, LoadingState,
    PageHeader, Section, StatusTag, WhenText,
)
LIMIT = 500

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"


class AgentOrdersPage(App):
    tables = State({})
    settings = State({})
    orders = State([])
    trips = State([])
    steps = State([])
    vehicles = State([])
    invoices = State([])
    loading = State(True)
    error = State("")
    busy = State(False)
    note = State("")
    auto_done = State([])
    handled = State([])

    detail_open = State(False)
    detail_ref = State("")

    async def on_mount(self):
        store.page_title = "Agent orders"
        set_title("Agent orders")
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
            self.orders = await self.fetch("agent_orders")
            self.trips = await self.fetch("trips")
            self.steps = await self.fetch("trip_steps")
            self.vehicles = await self.fetch("vehicles")
            self.invoices = await self.fetch("invoices")
            self.error = ""
        except Exception as e:
            self.error = e.message
        self.loading = False
        await self.auto_apply()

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

    async def refresh(self):
        """Re-read the tables without running auto-apply again.

        Called after a decision, so the list shows what the server now holds and
        the page does not treat a just-applied order as new work.
        """
        try:
            self.orders = await self.fetch("agent_orders")
            self.trips = await self.fetch("trips")
            self.steps = await self.fetch("trip_steps")
            self.vehicles = await self.fetch("vehicles")
            self.invoices = await self.fetch("invoices")
            self.error = ""
        except Exception as e:
            self.error = e.message

    def go_admin(self):
        navigate(biz_url("/admin"))

    # --- backend -----------------------------------------------------------

    def backend(self):
        return self.settings.get("backend_url", "")

    def token(self):
        return self.settings.get("sync_token", "")

    def backend_ready(self):
        return self.backend() != ""

    def auto_enabled(self):
        return self.settings.get("auto_apply_low_risk_orders", "") == "true"

    def readable(self, message):
        if message == "":
            return ("The backend did not answer. The order was not claimed, so "
                    "nothing was changed — check that the backend is running.")
        return message

    async def push_delta(self, alias, row_data):
        """Tell the replica about one row the Peg just wrote (POST /sync/delta)."""
        if not self.backend_ready():
            return
        try:
            await http.post(
                self.backend() + "/sync/delta",
                {"table": alias, "op": "upsert", "row": row_data},
                auth=self.token(),
            )
        except Exception as e:
            extra = " The replica was not updated: " + e.message
            if self.note == "":
                self.note = extra.strip()
            else:
                self.note = self.note + extra
            toast("Replica was not updated", kind="warning")

    # --- the order list ----------------------------------------------------

    def pending(self):
        return [o for o in self.orders if o["data"].get("status", "") == "pending"]

    def applied(self):
        return [o for o in self.orders if o["data"].get("status", "") == "applied"]

    def order_by_ref(self, ref):
        return next((o for o in self.orders
                     if o["data"].get("ref", "") == ref), None)

    def open_order(self, ref):
        self.detail_ref = ref
        self.detail_open = True

    def close_order(self):
        self.detail_open = False

    def patch_text(self, order):
        return order["data"].get("patch_json", "{}")

    def patch_of(self, order):
        try:
            parsed = json.loads(order["data"].get("patch_json", "{}"))
            return parsed
        except Exception as e:
            return {}

    def patch_summary(self, order):
        patch = self.patch_of(order)
        parts = []
        for key in patch:
            parts.append(key + " = " + f"{patch[key]}")
        if len(parts) == 0:
            return "Patch could not be read"
        return "; ".join(parts)

    def target_table(self, order):
        return order["data"].get("table_alias", "")

    def target_label(self, order):
        alias = self.target_table(order)
        ref = order["data"].get("target_ref", "")
        if alias == "trips":
            return self.trip_title(ref)
        elif alias == "trip_steps":
            return "Step " + ref
        elif alias == "vehicles":
            return "Vehicle " + self.vehicle_plate(ref)
        elif alias == "invoices":
            return "Invoice " + self.invoice_number(ref)
        else:
            return alias + " " + ref

    def trip_title(self, ref):
        found = next((t for t in self.trips
                      if t["data"].get("ref", "") == ref), None)
        if found is None:
            return ref
        return found["data"].get("title", ref)

    def vehicle_plate(self, ref):
        found = next((v for v in self.vehicles
                      if v["data"].get("ref", "") == ref), None)
        if found is None:
            return ref
        return found["data"].get("plate", ref)

    def invoice_number(self, ref):
        found = next((i for i in self.invoices
                      if i["data"].get("ref", "") == ref), None)
        if found is None:
            return ref
        return found["data"].get("number", ref)

    def rows_of_alias(self, alias):
        if alias == "trips":
            return self.trips
        elif alias == "trip_steps":
            return self.steps
        elif alias == "vehicles":
            return self.vehicles
        elif alias == "invoices":
            return self.invoices
        else:
            return []

    def table_uuid(self, alias):
        return self.tables.get(alias, "")

    # --- applying ----------------------------------------------------------

    async def auto_apply(self):
        """Apply every pending low-risk order, once each, when the setting says so.

        `handled` holds the refs this page has already acted on, so a re-read
        never retries one and the loop below cannot chase its own tail: each
        pass marks the order in the table, and a marked order is no longer
        pending. High-risk orders are never touched here whatever the setting
        says — they always wait for a click.
        """
        if not self.auto_enabled():
            return
        if self.busy:
            return
        for order in self.pending():
            ref = order["data"].get("ref", "")
            if order["data"].get("risk", "high") != "low":
                pass
            elif ref in self.handled:
                pass
            else:
                await self.apply_order(order, True)

    async def approve(self, ref):
        order = self.order_by_ref(ref)
        if order is None:
            return
        await self.apply_order(order, False)

    async def reject(self, ref):
        order = self.order_by_ref(ref)
        if order is None:
            return
        if self.busy:
            return
        self.busy = True
        self.handled = self.handled + [ref]
        claimed = await self.claim(order)
        if not claimed:
            self.busy = False
            await self.refresh()
            return
        order_data = await self.mark(order, "rejected", "Rejected by the operator")
        if order_data is not None:
            await self.push_delta("agent_orders", order_data)
        await self.report(order, "rejected", "")
        self.note = "Order rejected: nothing was changed."
        toast(self.note, kind="info")
        self.busy = False
        await self.refresh()

    async def apply_order(self, order, automatic):
        if self.busy:
            return
        self.busy = True
        self.note = ""
        ref = order["data"].get("ref", "")
        self.handled = self.handled + [ref]
        alias = self.target_table(order)
        target_ref = order["data"].get("target_ref", "")
        # The claim is what makes this safe with two tabs open: a second one
        # gets 409 and stops here.
        claimed = await self.claim(order)
        if not claimed:
            self.busy = False
            await self.refresh()
            return
        patch = self.patch_of(order)
        if len(patch) == 0:
            await self.fail(order, "patch_json is not a JSON object")
            self.busy = False
            await self.refresh()
            return
        uuid = self.table_uuid(alias)
        if uuid == "":
            await self.fail(order, "table " + alias + " does not exist")
            self.busy = False
            await self.refresh()
            return
        try:
            rows = await workpeg.get_rows(uuid, limit=LIMIT)
            target = next((r for r in rows
                           if r["data"].get("ref", "") == target_ref), None)
            if target is None:
                await self.fail(order, "no row with that ref")
                self.busy = False
                await self.refresh()
                return
            # Read-modify-write: copy every column, then the patch on top.
            data = {}
            for key in target["data"]:
                data[key] = target["data"][key]
            for key in patch:
                data[key] = patch[key]
            await workpeg.update_row(uuid, target["id"], {"data": data})
            await self.push_delta(alias, data)
            order_data = await self.mark(order, "applied", "")
            if order_data is not None:
                await self.push_delta("agent_orders", order_data)
            await self.report(order, "applied", "")
            if automatic:
                self.auto_done = self.auto_done + [ref]
                self.note = ("Auto-applied a low-risk order: " + ref
                             + " on " + alias + ".")
                toast("Low-risk order applied automatically", kind="success")
            else:
                self.note = "Order applied: " + ref + " on " + alias + "."
                toast(self.note, kind="success")
        except Exception as e:
            await self.fail(order, e.message)
            toast(e.message, kind="danger")
        self.busy = False
        await self.refresh()

    async def fail(self, order, detail):
        order_data = await self.mark(order, "failed", detail)
        if order_data is not None:
            await self.push_delta("agent_orders", order_data)
        await self.report(order, "failed", detail)
        self.note = "Order " + order["data"].get("ref", "") + " failed: " + detail
        toast(self.note, kind="danger")

    async def claim(self, order):
        """Claim the order on the backend. False means: do not touch it."""
        if not self.backend_ready():
            self.note = ("Applied in Workpeg only: no backend URL is set, so "
                         "the order could not be claimed. Another tab could "
                         "still apply it — set the backend URL in Admin.")
            return True
        ref = order["data"].get("ref", "")
        try:
            await http.post(self.backend() + "/sync/orders/" + ref + "/claim",
                            {"session": "operator-page"},
                            auth=self.token())
            return True
        except Exception as e:
            if "409" in e.message:
                self.note = (ref + " was already claimed by another session, so "
                             "this tab left it alone.")
                toast(self.note, kind="warning")
                return False
            self.note = self.readable(e.message)
            toast(self.note, kind="danger")
            return False

    async def report(self, order, status, detail):
        if not self.backend_ready():
            return
        ref = order["data"].get("ref", "")
        try:
            await http.post(self.backend() + "/sync/order-result",
                            {"orderRef": ref, "status": status,
                             "error": detail},
                            auth=self.token())
        except Exception as e:
            self.note = (self.note + " The result could not be reported: "
                         + e.message)
            return

    def now_iso(self):
        stamp = dates.from_epoch(clock.now(), "UTC")
        if stamp is None:
            return ""
        return stamp + "Z"

    async def mark(self, order, status, detail):
        """Write the order's own status back into the table, read-modify-write."""
        uuid = self.table_uuid("agent_orders")
        if uuid == "":
            return None
        data = {}
        for key in order["data"]:
            data[key] = order["data"][key]
        data["status"] = status
        data["error"] = detail
        if status == "applied":
            data["applied_at"] = self.now_iso()
        try:
            await workpeg.update_row(uuid, order["id"], {"data": data})
            return data
        except Exception as e:
            toast("The order's own status could not be saved: " + e.message,
                  kind="danger")
            return None

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Agent orders",
                    "Changes the agents proposed. Nothing is written until a "
                    "person — or the auto-apply rule — accepts it.",
                    Button("Refresh", variant="outline-gray", icon="refresh",
                           on_click=self.retry),
                ),
                self.body(),
                self.detail_modal(),
                gap=24,
            ),
            all=24,
        )

    def body(self):
        if self.loading:
            return LoadingState("Reading the orders...")
        elif self.tables.get("agent_orders", "") == "":
            return EmptyState(
                "robot", "No agent orders table in this business",
                "Open Admin and run Table setup once, then load the demo data.",
                Button("Open Admin", variant="outline-gray",
                       on_click=self.go_admin),
            )
        else:
            return Column(
                ErrorNote(self.error),
                self.policy_line(),
                ErrorNote(self.note),
                self.pending_section(),
                self.history_section(),
                gap=24,
            )

    def policy_line(self):
        if self.auto_enabled():
            return Container(
                Row(
                    Icon("bolt", size=16),
                    Expanded(Text("Low-risk orders are applied automatically as "
                                  "this page loads. High-risk orders always "
                                  "wait for a click.", variant="muted")),
                    gap=8, align="center",
                ),
                variant="card", padding=16,
            )
        else:
            return Container(
                Row(
                    Icon("hand-stop", size=16),
                    Expanded(Text("Auto-apply is off: every order waits for a "
                                  "click. Turn it on in Admin → Settings with "
                                  "auto_apply_low_risk_orders.", variant="muted")),
                    Button("Open Admin", variant="outline-gray",
                           on_click=self.go_admin),
                    gap=8, align="center",
                ),
                variant="card", padding=16,
            )

    def pending_section(self):
        if len(self.pending()) == 0:
            return Section(
                "Waiting for a decision",
                "Nothing is pending: every order this operator has seen was "
                "applied or rejected.",
                Text("The agents add orders as they work; this list fills on "
                     "its own.", variant="muted"),
            )
        else:
            return Section(
                "Waiting for a decision",
                "Approve applies the change; reject leaves the row as it is.",
                Column(
                    *[self.order_row(order) for order in self.pending()],
                    gap=16,
                ),
            )

    def order_row(self, order):
        return Container(
            Column(
                Row(
                    StatusTag(order["data"].get("risk", "high")),
                    Text(order["data"].get("agent", ""), weight="medium"),
                    Text("· " + self.target_label(order), variant="muted"),
                    Spacer(),
                    WhenText(order["data"].get("created_at", "")),
                    gap=8, align="center",
                ),
                Text(order["data"].get("reason", "") or "No reason given",
                     variant="muted"),
                Text("Patch: " + self.patch_summary(order), variant="caption"),
                Row(
                    Spacer(),
                    Button("Details", variant="ghost-gray",
                           on_click=lambda: self.open_order(
                               order["data"].get("ref", ""))),
                    self.reject_button(order),
                    self.approve_button(order),
                    gap=8,
                ),
                gap=12,
            ),
            variant="card", padding=16,
        )

    def approve_button(self, order):
        if self.busy:
            return Button("Working...", disabled=True)
        else:
            return Button("Approve", icon="check",
                          on_click=lambda: self.approve(
                              order["data"].get("ref", "")))

    def reject_button(self, order):
        if self.busy:
            return Button("Reject", variant="outline-gray", error=True,
                          disabled=True)
        else:
            return Button("Reject", variant="outline-gray", error=True,
                          on_click=lambda: self.reject(
                              order["data"].get("ref", "")))

    def history_section(self):
        return Section(
            "Every order on file",
            "The full list, including the ones a previous session applied.",
            Table(
                TableHeader(
                    TableCell(title="When"),
                    TableCell(title="Agent"),
                    TableCell(title="Target"),
                    TableCell(title="Risk"),
                    TableCell(title="Status"),
                    TableCell(title="Reason"),
                    TableCell(title=""),
                ),
                *[TableRow(
                    TableCell(WhenText(o["data"].get("created_at", ""))),
                    TableCell(Text(o["data"].get("agent", ""),
                                   weight="medium")),
                    TableCell(Text(self.target_label(o))),
                    TableCell(StatusTag(self.risk_tag(o))),
                    TableCell(StatusTag(o["data"].get("status", "pending"))),
                    TableCell(Text(o["data"].get("reason", "") or "—",
                                   variant="muted")),
                    TableCell(
                        Button("", icon="chevron-right", variant="ghost-gray",
                               aria_label="Open order",
                               on_click=lambda: self.open_order(
                                   o["data"].get("ref", ""))),
                        align="end",
                    ),
                ) for o in self.orders],
                search="Search orders",
                sortable=True,
                page_size=25,
            ),
        )

    def risk_tag(self, order):
        if order["data"].get("risk", "high") == "low":
            return "in_progress"
        else:
            return "overdue"

    def detail_modal(self):
        return Modal(
            self.detail_body(),
            open=self.detail_open, on_close=self.close_order,
            title="Agent order",
        )

    def detail_body(self):
        if self.order_by_ref(self.detail_ref) is None:
            return Column(
                Text("This order is no longer in the list.",
                     variant="muted"),
                Row(Spacer(),
                    Button("Close", variant="outline-gray",
                           on_click=self.close_order)),
                gap=16,
            )
        else:
            return self.detail_card()

    def detail_card(self):
        return Column(
            FieldLine("Order", self.detail_data().get("ref", "")),
            FieldLine("Agent", self.detail_data().get("agent", "")),
            FieldLine("Run", self.detail_data().get("run_id", "")),
            FieldLine("Operation", self.detail_data().get("op", "")),
            FieldLine("Table", self.detail_data().get("table_alias", "")),
            FieldLine("Target", self.detail_data().get("target_ref", "")),
            FieldLine("Risk", self.detail_data().get("risk", "")),
            FieldLine("Status", self.detail_data().get("status", "")),
            FieldLine("Applied at",
                      self.detail_data().get("applied_at", "") or "not yet"),
            Text("Reason", variant="muted"),
            Text(self.detail_data().get("reason", "") or "No reason given"),
            Text("Patch", variant="muted"),
            Text(self.detail_data().get("patch_json", "")),
            ErrorNote(self.detail_data().get("error", "") or ""),
            Row(
                Spacer(),
                Button("Close", variant="outline-gray",
                       on_click=self.close_order),
                gap=8,
            ),
            gap=12,
        )

    def detail_data(self):
        if self.order_by_ref(self.detail_ref) is None:
            return {}
        return self.order_by_ref(self.detail_ref)["data"]
