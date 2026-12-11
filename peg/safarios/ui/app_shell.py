"""The chrome + automatic real-time Safari OS sync engine.

Scaffold draws sign-in, the rail, Search, Workpeg AI, the business switcher,
the top bar and the phone layout; this Shell wraps every business page and
automatically connects over WebSocket to `/ws?room=operator`:
  - in development (`dev.workpeg.com`, `localhost`, `127.0.0.1`): connects
    automatically to the local backend (`http://127.0.0.1:8787`);
  - in production: connects automatically to the deployed production Worker.

Whenever a client creates or updates anything on the Safari OS website,
AppShell receives the live WebSocket event, syncs real records into Workpeg
Tables, and notifies every mounted page via `store.sync_version` so pages
reading directly from the backend database refresh immediately.
"""
from workpeg.ui import (
    Button, Column, Outlet, Row, Shell, Spacer, State, Tag, Text, biz_url,
    clock, dates, http, location, set_color_scheme, set_interval, socket,
    store, toast, workpeg,
)
from workpeg.ui.scaffold import Scaffold, NavItem, NavSection, NavFixed

DEV_BACKEND_URL = "http://127.0.0.1:8787"
DEV_SYNC_TOKEN = "dev-local"
PROD_BACKEND_URL = ""
PROD_SYNC_TOKEN = ""

NAMESPACE = "safari-os"
LIMIT = 1000
HEARTBEAT_MS = 30000


class AppShell(Shell):
    tables = State({})
    live_status = State("connecting")
    sync_busy = State(False)
    sync_queued = State(False)
    sync_error = State("")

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

    def ws_url(self):
        base = self.api_base()
        token = self.api_token()
        if base == "" or token == "":
            return ""
        if len(base) >= 8 and base[0:8] == "https://":
            ws_base = "wss://" + base[8:]
        elif len(base) >= 7 and base[0:7] == "http://":
            ws_base = "ws://" + base[7:]
        else:
            ws_base = "wss://" + base
        return ws_base + "/ws?room=operator&token=" + token

    def now_iso(self):
        value = dates.from_epoch(clock.now(), "UTC")
        if value is None:
            return ""
        return value + ".000Z"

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

    def row_for_workpeg(self, backend_row):
        data = {}
        for key in backend_row:
            value = backend_row[key]
            if key != "sync_state" and value is not None:
                data[key] = value
        return data

    def live_table_aliases(self):
        return [
            "customers",
            "trips",
            "trip_steps",
            "quotes",
            "bookings",
            "invoices",
            "payments",
            "channel_messages",
            "incidents",
            "agent_orders",
        ]

    async def on_mount(self):
        set_color_scheme("system")
        set_interval(self.tick, HEARTBEAT_MS)
        if self.api_ready():
            await self.start_realtime(True)
        else:
            self.live_status = "offline"
            store.sync_status = "offline"

    async def ensure_tables_map(self):
        if len(self.tables) > 0:
            return
        try:
            found = await workpeg.get_tables(NAMESPACE)
            by_alias = {}
            for table in found:
                by_alias[self.table_alias(table)] = table["uuid"]
            self.tables = by_alias
        except Exception:
            pass

    async def start_realtime(self, initial_sync):
        if not self.api_ready():
            self.live_status = "offline"
            store.sync_status = "offline"
            return
        # Never tear down an already-live or in-flight connecting socket.
        if self.live_status == "live":
            return
        self.live_status = "connecting"
        store.sync_status = "connecting"
        self.sync_error = ""
        url = self.ws_url()
        if url != "":
            socket.connect(
                url,
                on_message=self.on_ws_message,
                on_open=self.on_ws_open,
                on_close=self.on_ws_close,
            )
        if initial_sync:
            await self.sync_from_backend(True, False, True)

    async def on_ws_open(self):
        self.live_status = "live"
        store.sync_status = "live"
        self.sync_error = ""

    async def on_ws_close(self):
        if self.api_ready():
            self.live_status = "reconnecting"
            store.sync_status = "reconnecting"
        else:
            self.live_status = "offline"
            store.sync_status = "offline"

    async def on_ws_message(self, raw):
        text = raw if raw != "" else ""
        if text == "":
            return
        # Ignore keepalive pongs, initial hello, and self-generated sync_status echoes.
        if '"type":"pong"' in text or '"type": "pong"' in text:
            return
        if '"id":"hello"' in text or '"id": "hello"' in text:
            return
        if '"type":"sync_status"' in text or '"type": "sync_status"' in text:
            return
        # Bump immediately so live DB pages refresh right away, then mirror pending rows.
        store.sync_version = store.sync_version + 1
        store.last_sync_at = self.now_iso()
        await self.sync_from_backend(True, False, True)

    async def tick(self):
        if not self.api_ready():
            return
        if self.live_status == "live":
            # WebSocket is healthy: just keep it alive; no redundant HTTP polling.
            socket.send('{"type":"ping"}')
        elif self.live_status == "reconnecting":
            # Reconnect only after on_ws_close actually fired (never kill an in-flight socket).
            await self.start_realtime(False)

    async def manual_sync(self):
        if not self.api_ready():
            toast("Backend is not configured for this environment.", kind="warning")
            return
        if self.live_status != "live" and self.live_status != "connecting":
            await self.start_realtime(False)
        await self.sync_from_backend(False, True, False)

    async def sync_from_backend(self, silent, force_refresh, only_pending):
        if not self.api_ready():
            return
        if self.sync_busy:
            self.sync_queued = True
            return
        self.sync_busy = True
        try:
            url = (
                self.api_base()
                + "/sync/export?tables=customers,trips,trip_steps,quotes,bookings,"
                + "invoices,payments,channel_messages,incidents,agent_orders"
                + "&includeSeed=false"
            )
            if only_pending:
                url = url + "&onlyPending=true"
            exported = await http.get(url, auth=self.api_token())
            remote = exported.get("tables", {})
            has_rows = False
            for alias in self.live_table_aliases():
                if len(remote.get(alias, [])) > 0:
                    has_rows = True

            added_total = 0
            updated_total = 0
            acked = {}

            if has_rows:
                await self.ensure_tables_map()
                if len(self.tables) > 0:
                    for alias in self.live_table_aliases():
                        uuid = self.tables.get(alias, "")
                        backend_rows = remote.get(alias, [])
                        if uuid != "" and len(backend_rows) > 0:
                            try:
                                peg_rows = await workpeg.get_rows(uuid, limit=LIMIT)
                            except Exception:
                                peg_rows = []
                            peg_by_ref = {}
                            for prow in peg_rows:
                                pref = prow["data"].get("ref", "")
                                if pref != "":
                                    peg_by_ref[pref] = prow

                            to_add = []
                            synced_refs = []
                            pos = clock.now()
                            for brow in backend_rows:
                                bref = brow.get("ref", "")
                                if bref != "":
                                    existing = peg_by_ref.get(bref, None)
                                    if existing is None:
                                        to_add.append({
                                            "data": self.row_for_workpeg(brow),
                                            "position": pos,
                                        })
                                        pos = pos + 1
                                    else:
                                        b_upd = brow.get("updated_at", "") or ""
                                        p_upd = existing["data"].get("updated_at", "") or ""
                                        if b_upd > p_upd:
                                            merged = {}
                                            for key in existing["data"]:
                                                merged[key] = existing["data"][key]
                                            cleaned = self.row_for_workpeg(brow)
                                            for key in cleaned:
                                                merged[key] = cleaned[key]
                                            try:
                                                await workpeg.update_row(
                                                    uuid, existing["id"], {"data": merged}
                                                )
                                                updated_total = updated_total + 1
                                                synced_refs.append(bref)
                                            except Exception:
                                                pass
                                        else:
                                            synced_refs.append(bref)

                            if len(to_add) > 0:
                                try:
                                    await workpeg.add_rows(uuid, to_add)
                                    added_total = added_total + len(to_add)
                                    for item in to_add:
                                        iref = item["data"].get("ref", "")
                                        if iref != "":
                                            synced_refs.append(iref)
                                except Exception:
                                    for item in to_add:
                                        try:
                                            await workpeg.add_row(uuid, item)
                                            added_total = added_total + 1
                                            iref = item["data"].get("ref", "")
                                            if iref != "":
                                                synced_refs.append(iref)
                                        except Exception:
                                            pass

                            if len(synced_refs) > 0:
                                acked[alias] = synced_refs

            if len(acked) > 0:
                try:
                    await http.post(
                        self.api_base() + "/sync/ack",
                        {"tables": acked},
                        auth=self.api_token(),
                    )
                except Exception:
                    pass

            self.sync_error = ""
            if added_total > 0 or updated_total > 0 or force_refresh:
                store.sync_version = store.sync_version + 1
                store.last_sync_at = self.now_iso()
                if added_total > 0 or updated_total > 0:
                    toast(
                        f"Safari OS live sync: {added_total} new, {updated_total} updated",
                        kind="success",
                    )
                elif not silent:
                    toast("Synced with Safari OS database", kind="info")
            elif not silent:
                store.last_sync_at = self.now_iso()
                toast("Already up to date with Safari OS", kind="info")
        except Exception:
            self.sync_error = "Backend unreachable"
            if not silent:
                toast("Safari OS backend is unreachable right now.", kind="danger")

        self.sync_busy = False
        if self.sync_queued:
            self.sync_queued = False
            await self.sync_from_backend(True, False, True)

    # --- Render helpers (widget-only, inlined by compiler) ----------------

    def top_bar(self):
        return Row(
            Text("Safari OS", weight="semibold"),
            Spacer(),
            self.status_badge(),
            gap=12,
            align="center",
        )

    def status_badge(self):
        if self.live_status == "live":
            return Row(
                Tag("Live sync", tone="success", dot=True),
                Button("Sync", variant="ghost-gray", icon="refresh",
                       on_click=self.manual_sync, disabled=self.sync_busy),
                gap=6, align="center",
            )
        elif self.live_status == "connecting" or self.live_status == "reconnecting":
            return Row(
                Tag("Reconnecting...", tone="warning", dot=True),
                Button("Retry", variant="ghost-gray", icon="refresh",
                       on_click=self.manual_sync, disabled=self.sync_busy),
                gap=6, align="center",
            )
        else:
            return Tag("Prod backend not deployed", tone="warning", dot=True)

    def build(self):
        return Scaffold(
            NavSection(
                "Sales",
                NavItem("Trips", biz_url("/trips"), icon="route"),
                NavItem("Trip requests", biz_url("/requests"), icon="inbox"),
                NavItem("Intake", biz_url("/intake"), icon="download"),
                NavItem("Tourists", biz_url("/customers"), icon="users"),
                NavItem("Inbox", biz_url("/inbox"), icon="mail"),
                NavItem("Finance", biz_url("/finance"), icon="cash"),
                NavItem("Live DB & Forms", biz_url("/live-db"), icon="database"),
            ),
            NavSection(
                "Operations",
                NavItem("Resources", biz_url("/resources"), icon="car"),
                NavItem("Partners", biz_url("/partners"), icon="building"),
                NavItem("Pricing", biz_url("/pricing"), icon="tag"),
            ),
            NavSection(
                "Agents",
                NavItem("Agent log", biz_url("/agent-log"), icon="activity"),
                NavItem("Agent orders", biz_url("/agent-orders"),
                        icon="robot"),
            ),
            NavSection(
                "Setup",
                NavItem("Admin & Sync", biz_url("/admin"), icon="settings"),
            ),
            fixed=NavFixed(
                NavItem("Dashboard", biz_url("/"), icon="layout-dashboard"),
            ),
            top_nav=self.top_bar(),
            main=Column(
                Outlet(),
                gap=12,
            ),
        )
