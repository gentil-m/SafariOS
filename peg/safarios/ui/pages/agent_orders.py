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

Every order needs an explicit operator approval; only allowlisted columns are
written (allowlist on this page).
"""
from workpeg.ui import ( App, Button, Column, Container, Expanded, Icon, Modal,
    Padding, Row, Spacer, State, Table, TableCell, TableHeader, TableRow, Text,
    biz_url, clock, dates, http, json, location, navigate, on_table_change,
    set_interval, set_title, store, toast, workpeg,
)

from components import ( EmptyState, ErrorNote, FieldLine, LoadingState,
    PageHeader, Section, StatusTag, WhenText,
)
DEV_BACKEND_URL = "http://127.0.0.1:8787"
DEV_SYNC_TOKEN = "dev-local"
PROD_BACKEND_URL = ""
PROD_SYNC_TOKEN = ""
LIMIT = 500

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"


class AgentOrdersPage(App):
    tables = State({})
    orders = State([])
    loading = State(True)
    error = State("")
    busy = State(False)
    note = State("")
    handled = State([])

    seen_sync_version = State(0)

    detail_open = State(False)
    detail_ref = State("")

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
        if "lacks the inbound scope" in lower or "page_keys_closed" in lower:
            return ("Inbound access must be allowed in Workpeg Settings "
                    "for this business.")
        return "Something went wrong. Try again or ask an administrator."

    def safe_sync_detail(self, status):
        if status == "applied":
            return ""
        if status == "rejected":
            return "rejected_by_operator"
        if status == "failed":
            return "apply_failed"
        return "unknown"

    def patch_looks_like_money(self, key):
        if key.endswith("_usd"):
            return True
        if key.endswith("prix"):
            return True
        if key.endswith("amount"):
            return True
        if key.endswith("total"):
            return True
        if key.endswith("margin"):
            return True
        if key.endswith("tax"):
            return True
        if key.endswith("deposit"):
            return True
        if key.endswith("commission"):
            return True
        return False

    def field_allowed_on_table(self, table_alias, key):
        if table_alias == "trip_steps":
            if key == "vehicle_ref":
                return True
            if key == "driver_ref":
                return True
            if key == "guide_ref":
                return True
            if key == "start_at":
                return True
            if key == "end_at":
                return True
            if key == "rooms":
                return True
            if key == "activity_ref":
                return True
            if key == "accommodation_ref":
                return True
            if key == "trajet_ref":
                return True
            return False
        if table_alias == "bookings":
            if key == "vehicle_ref":
                return True
            if key == "driver_ref":
                return True
            if key == "guide_ref":
                return True
            if key == "resource_ref":
                return True
            if key == "date_from":
                return True
            if key == "date_to":
                return True
            if key == "qty":
                return True
            return False
        if table_alias == "incidents":
            if key == "explanation":
                return True
            if key == "resolution":
                return True
            return False
        if table_alias == "channel_messages":
            if key == "status":
                return True
            if key == "trip_ref":
                return True
            return False
        return False

    def table_allows_agent_patch(self, table_alias):
        if table_alias == "settings":
            return False
        if table_alias == "invoices":
            return False
        if table_alias == "payments":
            return False
        if table_alias == "quotes":
            return False
        if table_alias == "trajets":
            return False
        if table_alias == "customers":
            return False
        if table_alias == "trips":
            return False
        if table_alias == "trip_steps":
            return True
        if table_alias == "bookings":
            return True
        if table_alias == "incidents":
            return True
        if table_alias == "channel_messages":
            return True
        return False

    def order_patch_error(self, table_alias, patch):
        if not self.table_allows_agent_patch(table_alias):
            if table_alias == "settings" or table_alias == "invoices":
                return "This table cannot be changed through agent orders."
            if table_alias == "payments" or table_alias == "quotes":
                return "This table cannot be changed through agent orders."
            if table_alias == "trajets" or table_alias == "customers":
                return "This table cannot be changed through agent orders."
            if table_alias == "trips":
                return "This table cannot be changed through agent orders."
            return "This table is not approved for agent updates."
        has_field = False
        for key in patch:
            if key == "ref" or key == "created_at" or key == "updated_at":
                pass
            elif key == "source":
                pass
            elif key == "status":
                return "Status cannot be changed through agent orders."
            elif self.patch_looks_like_money(key):
                return "Money columns cannot be changed through agent orders."
            elif not self.field_allowed_on_table(table_alias, key):
                return "Field " + key + " is not allowed on " + table_alias + "."
            else:
                has_field = True
        if not has_field:
            return "The patch has no allowed fields."
        return ""

    def build_order_patch(self, table_alias, patch):
        filtered = {}
        for key in patch:
            value = patch[key]
            if key == "ref" or key == "created_at" or key == "updated_at":
                pass
            elif key == "source":
                pass
            elif key == "status":
                pass
            elif self.patch_looks_like_money(key):
                pass
            elif not self.field_allowed_on_table(table_alias, key):
                pass
            else:
                filtered[key] = value
        return filtered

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

    async def on_mount(self):
        set_title("Agent orders")
        self.seen_sync_version = store.sync_version
        set_interval(self.watch_sync, 2000)
        on_table_change(self.changed)
        await self.load()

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

    async def watch_sync(self):
        if store.sync_version != self.seen_sync_version:
            self.seen_sync_version = store.sync_version
            if not self.busy:
                await self.refresh_orders()

    async def changed(self, event):
        if self.busy:
            return
        changed_uuid = event.get("table", "")
        orders_uuid = self.tables.get("agent_orders", "")
        if orders_uuid != "" and (changed_uuid == "" or changed_uuid == orders_uuid):
            await self.refresh_orders()

    async def load(self):
        try:
            by_alias = {}
            try:
                found = await workpeg.get_tables(NAMESPACE)
                for table in found:
                    by_alias[self.table_alias(table)] = table["uuid"]
            except Exception:
                pass
            self.tables = by_alias
            await self.refresh_orders()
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

    async def refresh(self):
        await self.refresh_orders()

    async def refresh_orders(self):
        try:
            peg_orders = await self.fetch("agent_orders")
            if self.api_ready():
                try:
                    overview = await http.get(
                        self.api_base() + "/sync/db-overview?replica=agent_orders&db=none",
                        auth=self.api_token(),
                    )
                    rep = overview.get("replica", {})
                    self.orders = self.merge_backend_rows(peg_orders, rep.get("agent_orders", []))
                except Exception:
                    self.orders = peg_orders
            else:
                self.orders = peg_orders
            self.error = ""
        except Exception as e:
            self.error = self.friendly_error(e.message)

    def go_admin(self):
        navigate(biz_url("/admin"))

    # --- backend -----------------------------------------------------------

    def backend(self):
        return self.api_base()

    def token(self):
        return self.api_token()

    def backend_ready(self):
        return self.api_ready()

    def readable(self, message):
        if message == "":
            return ("The backend did not answer. The order was not claimed, so "
                    "nothing was changed — check that the backend is running.")
        return self.friendly_error(message)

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
        except Exception:
            extra = " The replica was not updated."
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
        return alias + " · " + ref

    def table_uuid(self, alias):
        return self.tables.get(alias, "")

    # --- applying ----------------------------------------------------------

    async def approve(self, ref):
        order = self.order_by_ref(ref)
        if order is None:
            return
        await self.apply_order(order)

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

    async def apply_order(self, order):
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
        patch_raw = self.patch_of(order)
        if len(patch_raw) == 0:
            await self.fail(order, "patch_invalid")
            self.busy = False
            await self.refresh()
            return
        patch_err = self.order_patch_error(alias, patch_raw)
        if patch_err != "":
            await self.fail(order, "patch_rejected")
            self.busy = False
            self.note = patch_err
            await self.refresh()
            return
        patch = self.build_order_patch(alias, patch_raw)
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
                await self.fail(order, "target_missing")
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
            self.note = "Order applied: " + ref + " on " + alias + "."
            toast(self.note, kind="success")
        except Exception as e:
            await self.fail(order, "apply_failed")
            toast(self.friendly_error(e.message), kind="danger")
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
            self.note = (
                "Backend sync is not configured in this Peg build. "
                "No change was made."
            )
            toast(self.note, kind="warning")
            return False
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
                             "error": self.safe_sync_detail(status)},
                            auth=self.token())
        except Exception:
            self.note = self.note + " The result could not be reported."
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
        except Exception:
            toast("The order's status could not be saved.", kind="danger")
            return None

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Agent orders",
                    "Changes the agents proposed. Nothing is written until a "
                    "operator explicitly approves or rejects it.",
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
                "Open Admin and run Table setup once.",
                Button("Open Admin", variant="outline-gray",
                       on_click=self.go_admin),
            )
        else:
            return Column(
                ErrorNote(self.error),
                self.backend_notice(),
                self.policy_line(),
                ErrorNote(self.note),
                self.pending_section(),
                self.history_section(),
                gap=24,
            )

    def backend_notice(self):
        if self.backend_ready():
            return Text("")
        else:
            return Container(
                Column(
                    Text("Agent orders are read-only", weight="semibold",
                         tone="warning"),
                    Text(
                        "This Peg has no configured backend connection. "
                        "Approve and Reject are disabled; no order will be changed. "
                        "Check Admin → Sync status or ask the deployment owner "
                        "to configure the backend securely.",
                        variant="muted",
                    ),
                    Row(
                        Spacer(),
                        Button("Open Admin", variant="outline-gray",
                               on_click=self.go_admin),
                    ),
                    gap=8,
                ),
                variant="card", padding=16,
            )

    def policy_line(self):
        return Container(
            Row(
                Icon("hand-stop", size=16),
                Expanded(Text(
                    "Every order needs your approval. Only assignment fields "
                    "on steps and bookings can be applied.",
                    variant="muted")),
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
        if not self.backend_ready():
            return Button("Approve", icon="check", disabled=True)
        elif self.busy:
            return Button("Working...", disabled=True)
        else:
            return Button("Approve", icon="check",
                          on_click=lambda: self.approve(
                              order["data"].get("ref", "")))

    def reject_button(self, order):
        if not self.backend_ready():
            return Button("Reject", variant="outline-gray", error=True,
                          disabled=True)
        elif self.busy:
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
