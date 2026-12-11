"""Finance: quotes, invoices, payments, the unpaid list and commissions.

Reads `quotes`, `invoices`, `payments`, `trips`, `customers` and `bookings`.
Writes `invoices.due_date`/`status` and `payments.status` through RowEditor —
never an amount: money is computed by `shared/pricing` in the backend and by the
Finance agent, and a person editing a total by hand is how a quote stops being
defensible. An invoice that has to change its amount gets a new quote version.

The unpaid list is the one the "remind unpaid invoices" skill reads, so the
definition here and there must agree: overdue, issued or partially paid, with a
due date on or before today.
"""
from workpeg.ui import ( App, Button, Column, Expanded, Input, Modal, Padding,
    Row, Select, Spacer, State, Tab, Table, TableCell, TableHeader, TableRow,
    Tabs, Text, TextInput, Wrap, biz_url, clock, dates, http, location,
    navigate, on_table_change, set_interval, set_title, store, toast, workpeg,
)

from components import ( DateText, EmptyState, ErrorNote, HelpNote,
    LoadingState, MoneyStat, MoneyText, PageHeader, RowEditor,
    StatusTag,
)
DEV_BACKEND_URL = "http://127.0.0.1:8787"
DEV_SYNC_TOKEN = "dev-local"
PROD_BACKEND_URL = ""
PROD_SYNC_TOKEN = ""

# The table namespace every table of this Peg is created with (Admin page).
# Scoping the read to it keeps another Peg's table of the same alias out.
NAMESPACE = "safari-os"

# How many rows this page reads. Every read of data people create is windowed.
LIMIT = 500


class FinancePage(App):
    tables = State({})
    quotes = State([])
    invoices = State([])
    payments = State([])
    trips = State([])
    customers = State([])
    bookings = State([])
    trip_titles = State({})
    customer_by_trip = State({})
    paid_by_invoice = State({})
    loading = State(True)
    busy = State(False)
    error = State("")

    seen_sync_version = State(0)

    editing = State(False)
    edit_table = State("")
    edit_alias = State("")
    edit_row_id = State(0)
    edit_draft = State({})
    edit_kind = State("")
    edit_label = State("")

    # The invoice form, for a trip taken by phone with no quote behind it.
    inv_open = State(False)
    inv_saving = State(False)
    inv_error = State("")
    inv_trip = State("")
    inv_amount = State("")
    inv_due = State("")
    inv_number = State("")
    ref_counter = State(0)

    # The payment form: money taken over the counter.
    pay_open = State(False)
    pay_saving = State(False)
    pay_error = State("")
    pay_invoice = State("")
    pay_amount = State("")
    pay_method = State("cash")
    pay_ref = State("")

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

    async def push_delta(self, alias, data):
        base = self.api_base()
        token = self.api_token()
        if base == "" or token == "":
            return
        try:
            await http.post(
                base + "/sync/delta",
                {"table": alias, "op": "upsert", "row": data},
                auth=token,
            )
        except Exception:
            pass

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

    def rebuild_indexes(self):
        cust_names = {}
        for row in self.customers:
            ref = row["data"].get("ref", "")
            if ref != "":
                cust_names[ref] = row["data"].get("name", "")
        titles = {}
        cust_map = {}
        for row in self.trips:
            ref = row["data"].get("ref", "")
            if ref != "":
                titles[ref] = row["data"].get("title", ref)
                cref = row["data"].get("customer_ref", "")
                cust_map[ref] = cust_names.get(cref, cref or "—")
        paid_map = {}
        for row in self.payments:
            if row["data"].get("status", "") == "succeeded":
                iref = row["data"].get("invoice_ref", "")
                if iref != "":
                    paid_map[iref] = paid_map.get(iref, 0) + row["data"].get("amount_usd", 0)
        self.trip_titles = titles
        self.customer_by_trip = cust_map
        self.paid_by_invoice = paid_map

    async def on_mount(self):
        set_title("Finance")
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
                await self.load()

    async def changed(self, event):
        if self.busy:
            return
        changed_uuid = event.get("table", "")
        if changed_uuid == "":
            await self.load()
        elif changed_uuid == self.tables.get("quotes", ""):
            self.quotes = await self.fetch("quotes")
        elif changed_uuid == self.tables.get("invoices", ""):
            self.invoices = await self.fetch_all("invoices")
        elif changed_uuid == self.tables.get("payments", ""):
            self.payments = await self.fetch_all("payments")
            self.rebuild_indexes()
        elif changed_uuid == self.tables.get("trips", ""):
            self.trips = await self.fetch("trips")
            self.rebuild_indexes()
        elif changed_uuid == self.tables.get("customers", ""):
            self.customers = await self.fetch("customers")
            self.rebuild_indexes()
        elif changed_uuid == self.tables.get("bookings", ""):
            self.bookings = await self.fetch("bookings")

    async def load(self):
        if self.busy:
            return
        self.busy = True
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
            peg_quotes = await self.fetch("quotes")
            peg_invoices = await self.fetch_all("invoices")
            peg_payments = await self.fetch_all("payments")
            peg_trips = await self.fetch("trips")
            peg_customers = await self.fetch("customers")
            peg_bookings = await self.fetch("bookings")

            base = self.api_base()
            token = self.api_token()
            if base != "" and token != "":
                try:
                    overview = await http.get(
                        base
                        + "/sync/db-overview?replica=quotes,invoices,payments,trips,customers,bookings&db=standalone_payment_intents",
                        auth=token,
                    )
                    rep = overview.get("replica", {})
                    db = overview.get("db", {})
                    self.quotes = self.merge_backend_rows(peg_quotes, rep.get("quotes", []))
                    self.invoices = self.merge_backend_rows(peg_invoices, rep.get("invoices", []))
                    # Include both ReplicaDO payments and D1 standalone deposit intents.
                    all_payments = []
                    for p in rep.get("payments", []):
                        all_payments.append(p)
                    for d in db.get("standalone_payment_intents", []):
                        all_payments.append({
                            "ref": d.get("payment_ref", ""),
                            "trip_ref": d.get("reference", "") or "deposit",
                            "invoice_ref": d.get("purpose", "") or "deposit",
                            "amount_usd": d.get("amount_minor", 0) or 0,
                            "method": d.get("method", "") or "momo",
                            "provider": d.get("provider", "") or "saspay",
                            "provider_tx_ref": d.get("provider_tx_ref", "") or "",
                            "status": d.get("status", "") or "pending",
                            "created_at": d.get("created_at", "") or "",
                            "updated_at": d.get("updated_at", "") or "",
                            "source": "tourist",
                        })
                    self.payments = self.merge_backend_rows(peg_payments, all_payments)
                    self.trips = self.merge_backend_rows(peg_trips, rep.get("trips", []))
                    self.customers = self.merge_backend_rows(peg_customers, rep.get("customers", []))
                    self.bookings = self.merge_backend_rows(peg_bookings, rep.get("bookings", []))
                except Exception:
                    self.quotes = peg_quotes
                    self.invoices = peg_invoices
                    self.payments = peg_payments
                    self.trips = peg_trips
                    self.customers = peg_customers
                    self.bookings = peg_bookings
            else:
                self.quotes = peg_quotes
                self.invoices = peg_invoices
                self.payments = peg_payments
                self.trips = peg_trips
                self.customers = peg_customers
                self.bookings = peg_bookings
            self.rebuild_indexes()
            self.error = ""
        except Exception:
            self.error = "Could not load finance records. Check your access and try again."
        self.busy = False
        self.loading = False

    async def fetch(self, alias):
        if self.tables.get(alias, "") == "":
            return []
        return await workpeg.get_rows(self.tables.get(alias, ""), limit=LIMIT)

    async def fetch_all(self, alias):
        uuid = self.tables.get(alias, "")
        if uuid == "":
            return []
        rows = []
        offset = 0
        while True:
            page = await workpeg.get_rows(uuid, limit=LIMIT, offset=offset)
            for row in page:
                rows.append(row)
            if len(page) < LIMIT:
                break
            offset = offset + LIMIT
        return rows

    async def retry(self):
        self.loading = True
        await self.load()

    def go_admin(self):
        navigate(biz_url("/admin"))

    # --- raising an invoice by hand ---------------------------------------

    def open_new_invoice(self):
        """Raise an invoice for a trip that was taken by phone.

        The amount is typed here because there is no quote behind a hand-made
        trip yet; once Finance has quoted it, the amount comes from the quote
        and this form is only for the demo path where the operator agrees a
        price on the phone.
        """
        self.inv_open = True
        self.inv_error = ""
        self.inv_trip = ""
        self.inv_amount = ""
        self.inv_due = ""
        self.inv_number = ""

    def close_new_invoice(self):
        self.inv_open = False

    def set_inv_trip(self, value):
        self.inv_trip = value

    def set_inv_amount(self, value):
        self.inv_amount = value

    def set_inv_due(self, value):
        self.inv_due = value

    def set_inv_number(self, value):
        self.inv_number = value

    def trip_choices(self):
        choices = [{"value": "", "label": "— pick a trip —"}]
        for row in self.trips:
            choices.append({"value": row["data"].get("ref", ""),
                            "label": row["data"].get("title", "")})
        return choices

    async def create_invoice(self):
        if self.inv_saving:
            return
        if self.inv_trip == "":
            self.inv_error = "Pick the trip this invoice belongs to."
            return
        if self.inv_amount == "":
            self.inv_error = "An amount is required, in US dollars."
            return
        if self.tables.get("invoices", "") == "":
            self.inv_error = "Create the tables in Admin first."
            return
        self.inv_saving = True
        self.inv_error = ""
        now = self.now_iso()
        data = {}
        data["ref"] = self.new_ref("inv")
        data["created_at"] = now
        data["updated_at"] = now
        data["source"] = "operator"
        data["trip_ref"] = self.inv_trip
        data["quote_ref"] = ""
        data["number"] = self.inv_number or self.next_number()
        data["amount_usd"] = self.as_cents(self.inv_amount)
        data["due_date"] = self.inv_due
        data["status"] = "issued"
        try:
            await workpeg.add_row(self.tables.get("invoices", ""),
                                  {"data": data, "position": clock.now()})
            await self.push_delta("invoices", data)
            toast("Invoice issued", kind="success")
            self.inv_open = False
            self.invoices = await self.fetch_all("invoices")
        except Exception:
            self.inv_error = "The invoice could not be issued. Check your access and try again."
        self.inv_saving = False

    def next_number(self):
        return "INV-2026-" + f"{len(self.invoices) + 1}"

    def as_cents(self, raw):
        value = float(raw)
        if value != value:
            return 0
        return int(round(value * 100))

    def now_iso(self):
        value = dates.from_epoch(clock.now(), "UTC")
        if value is None:
            return ""
        return value + ".000Z"

    def new_ref(self, prefix):
        alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
        stamp = ""
        value = clock.now()
        for i in range(10):
            stamp = alphabet[value % 32] + stamp
            value = value // 32
        self.ref_counter = self.ref_counter + 1
        mixed = clock.now() + self.ref_counter * 7919
        tail = ""
        for i in range(16):
            tail = alphabet[mixed % 32] + tail
            mixed = mixed // 32 + i
        return prefix + "_" + stamp + tail

    def invoice_button(self):
        if self.inv_saving:
            return Button("Issuing...", disabled=True)
        else:
            return Button("Issue the invoice", icon="receipt",
                          on_click=self.create_invoice)

    def new_invoice_modal(self):
        return Modal(
            Column(
                Text("An invoice raised here is issued immediately: it appears "
                     "in the unpaid list and the reminder skill can draft for "
                     "it.", variant="muted"),
                ErrorNote(self.inv_error),
                Select(options=self.trip_choices(), value=self.inv_trip,
                       on_change=self.set_inv_trip, label="Trip"),
                Row(
                    Expanded(
                        Input(TextInput(value=self.inv_amount,
                                        on_change=self.set_inv_amount),
                              label="Amount", hint="US dollars"),
                    ),
                    Expanded(
                        Input(TextInput(value=self.inv_due,
                                        on_change=self.set_inv_due),
                              label="Due date", hint="YYYY-MM-DD"),
                    ),
                    gap=16,
                ),
                Input(TextInput(value=self.inv_number,
                                on_change=self.set_inv_number),
                      label="Number",
                      hint="Leave blank to number it automatically"),
                Row(
                    Spacer(),
                    Button("Cancel", variant="outline-gray",
                           on_click=self.close_new_invoice),
                    self.invoice_button(),
                    gap=8,
                ),
                gap=16,
            ),
            open=self.inv_open, on_close=self.close_new_invoice,
            title="New invoice",
        )

    # --- taking a payment --------------------------------------------------

    def open_new_payment(self):
        """Record a payment against an invoice — cash, bank, MoMo or card.

        A payment taken over the counter has no provider behind it, so this
        writes `provider = "manual"` and `status = "succeeded"` in one go: the
        operator has the money. A simulated or Flutterwave payment arrives
        through the backend instead and is only edited here.
        """
        self.pay_open = True
        self.pay_error = ""
        self.pay_invoice = ""
        self.pay_amount = ""
        self.pay_method = "cash"
        self.pay_ref = ""

    def close_new_payment(self):
        self.pay_open = False

    def set_pay_invoice(self, value):
        self.pay_invoice = value
        self.pay_amount = self.invoice_balance_text(value)

    def set_pay_amount(self, value):
        self.pay_amount = value

    def set_pay_method(self, value):
        self.pay_method = value

    def set_pay_ref(self, value):
        self.pay_ref = value

    def invoice_choices(self):
        choices = [{"value": "", "label": "— pick an invoice —"}]
        for row in self.invoices:
            choices.append({"value": row["data"].get("ref", ""),
                            "label": row["data"].get("number", "") + " · "
                                     + self.trip_label(
                                         row["data"].get("trip_ref", ""))})
        return choices

    def invoice_balance_text(self, invoice_ref):
        row = next((i for i in self.invoices
                    if i["data"].get("ref", "") == invoice_ref), None)
        if row is None:
            return ""
        left = row["data"].get("amount_usd", 0) - self.paid_of(invoice_ref)
        if left < 0:
            left = 0
        return f"{left / 100}"

    async def record_payment(self):
        if self.pay_saving:
            return
        if self.pay_invoice == "":
            self.pay_error = "Pick the invoice this payment settles."
            return
        if self.pay_amount == "":
            self.pay_error = "An amount is required, in US dollars."
            return
        if self.tables.get("payments", "") == "":
            self.pay_error = "Create the tables in Admin first."
            return
        self.pay_saving = True
        self.pay_error = ""
        invoice = next((i for i in self.invoices
                        if i["data"].get("ref", "") == self.pay_invoice), None)
        if invoice is None:
            self.pay_error = "That invoice is no longer available. Refresh and try again."
            self.pay_saving = False
            return
        now = self.now_iso()
        data = {}
        data["ref"] = self.new_ref("pay")
        data["created_at"] = now
        data["updated_at"] = now
        data["source"] = "operator"
        data["trip_ref"] = invoice["data"].get("trip_ref", "")
        data["invoice_ref"] = self.pay_invoice
        data["amount_usd"] = self.as_cents(self.pay_amount)
        data["method"] = self.pay_method
        data["provider"] = "manual"
        data["provider_tx_ref"] = self.pay_ref
        data["status"] = "succeeded"
        try:
            await workpeg.add_row(self.tables.get("payments", ""),
                                  {"data": data, "position": clock.now()})
            await self.push_delta("payments", data)
            await self.settle_invoice(self.pay_invoice, invoice["id"])
            toast("Payment recorded", kind="success")
            self.pay_open = False
            self.payments = await self.fetch_all("payments")
            self.invoices = await self.fetch_all("invoices")
            self.rebuild_indexes()
        except Exception:
            self.pay_error = "The payment could not be recorded. Check your access and try again."
        self.pay_saving = False

    async def settle_invoice(self, invoice_ref, invoice_id):
        """Mark paid from all succeeded payments, then re-read the invoice before writing."""
        inv_uuid = self.tables.get("invoices", "")
        if inv_uuid == "":
            return
        paid = 0
        for payment in await self.fetch_all("payments"):
            if payment["data"].get("invoice_ref", "") == invoice_ref:
                if payment["data"].get("status", "") == "succeeded":
                    paid = paid + payment["data"].get("amount_usd", 0)
        invoice = await workpeg.get_row(inv_uuid, invoice_id)
        if invoice is None:
            return
        amount = invoice["data"].get("amount_usd", 0)
        if paid < amount:
            return
        if invoice["data"].get("status", "") == "paid":
            return
        data = {}
        for key in invoice["data"]:
            data[key] = invoice["data"][key]
        data["status"] = "paid"
        data["updated_at"] = self.now_iso()
        try:
            await workpeg.update_row(inv_uuid, invoice["id"], {"data": data})
            await self.push_delta("invoices", data)
        except Exception:
            toast("The invoice status could not be updated.", kind="warning")

    def payment_button(self):
        if self.pay_saving:
            return Button("Recording...", disabled=True)
        else:
            return Button("Record the payment", icon="cash",
                          on_click=self.record_payment)

    def new_payment_modal(self):
        return Modal(
            Column(
                Text("A payment recorded here is money the operator has already "
                     "taken: it is written as succeeded and the invoice moves to "
                     "paid when the total is covered.", variant="muted"),
                ErrorNote(self.pay_error),
                Select(options=self.invoice_choices(), value=self.pay_invoice,
                       on_change=self.set_pay_invoice, label="Invoice"),
                Row(
                    Expanded(
                        Input(TextInput(value=self.pay_amount,
                                        on_change=self.set_pay_amount),
                              label="Amount", hint="US dollars, the balance by default"),
                    ),
                    Expanded(
                        Select(
                            options=[
                                {"value": "cash", "label": "Cash"},
                                {"value": "bank", "label": "Bank transfer"},
                                {"value": "momo", "label": "Mobile Money"},
                                {"value": "card", "label": "Card"},
                            ],
                            value=self.pay_method,
                            on_change=self.set_pay_method,
                            label="Method",
                        ),
                    ),
                    gap=16, align="end",
                ),
                Input(TextInput(value=self.pay_ref, on_change=self.set_pay_ref),
                      label="Reference", hint="Receipt or transaction number"),
                Row(
                    Spacer(),
                    Button("Cancel", variant="outline-gray",
                           on_click=self.close_new_payment),
                    self.payment_button(),
                    gap=8,
                ),
                gap=16,
            ),
            open=self.pay_open, on_close=self.close_new_payment,
            title="Record a payment",
        )

    # --- lookups -----------------------------------------------------------

    def trip_label(self, ref):
        if ref == "":
            return "—"
        return self.trip_titles.get(ref, ref)

    def customer_of_trip(self, trip_ref):
        return self.customer_by_trip.get(trip_ref, "—")

    # --- figures -----------------------------------------------------------

    def collected(self):
        total = 0
        for row in self.payments:
            if row["data"].get("status", "") == "succeeded":
                total = total + row["data"].get("amount_usd", 0)
        return total

    def quoted(self):
        total = 0
        for row in self.quotes:
            if row["data"].get("status", "") == "accepted":
                total = total + row["data"].get("total_usd", 0)
        return total

    def unpaid(self):
        total = 0
        for row in self.invoices:
            status = row["data"].get("status", "")
            if status == "issued" or status == "partially_paid" or status == "overdue":
                total = total + row["data"].get("amount_usd", 0)
        return total

    def commissions(self):
        total = 0
        for row in self.bookings:
            total = total + row["data"].get("commission_usd", 0)
        return total

    def overdue_rows(self):
        today = dates.today("Africa/Kigali")
        found = []
        for row in self.invoices:
            status = row["data"].get("status", "")
            due = row["data"].get("due_date", "")
            if status == "paid" or status == "draft":
                pass
            elif status == "overdue":
                found.append(row)
            elif due != "" and due <= today:
                found.append(row)
        return found

    def paid_of(self, invoice_ref):
        return self.paid_by_invoice.get(invoice_ref, 0)

    def latest_quote(self, trip_ref):
        best = None
        for row in self.quotes:
            if row["data"].get("trip_ref", "") != trip_ref:
                pass
            elif best is None:
                best = row
            elif row["data"].get("version", 0) > best["data"].get("version", 0):
                best = row
        return best

    # --- edit --------------------------------------------------------------

    def edit_invoice(self, row_id):
        row = next((r for r in self.invoices if r["id"] == row_id), None)
        if row is None:
            return
        draft = {}
        for key in row["data"]:
            draft[key] = row["data"][key]
        self.edit_draft = draft
        self.edit_row_id = row_id
        self.edit_table = self.tables.get("invoices", "")
        self.edit_alias = "invoices"
        self.edit_kind = "invoice"
        self.edit_label = "Invoice " + row["data"].get("number", "")
        self.editing = True

    def edit_payment(self, row_id):
        row = next((r for r in self.payments if r["id"] == row_id), None)
        if row is None:
            return
        draft = {}
        for key in row["data"]:
            draft[key] = row["data"][key]
        self.edit_draft = draft
        self.edit_row_id = row_id
        self.edit_table = self.tables.get("payments", "")
        self.edit_alias = "payments"
        self.edit_kind = "payment"
        self.edit_label = ("Payment "
                           + row["data"].get("provider_tx_ref", "")
                           + " on " + self.trip_label(
                               row["data"].get("trip_ref", "")))
        self.editing = True

    async def saved(self):
        self.editing = False
        if self.edit_kind == "invoice":
            self.invoices = await self.fetch_all("invoices")
        else:
            self.payments = await self.fetch_all("payments")
        self.rebuild_indexes()

    def close_edit(self):
        self.editing = False

    def edit_fields(self):
        if self.edit_kind == "invoice":
            return [
                {"name": "status", "label": "Status", "kind": "choice",
                 "choices": self.invoice_status_choices()},
                {"name": "due_date", "label": "Due date", "kind": "date"},
            ]
        else:
            return [
                {"name": "status", "label": "Status", "kind": "choice",
                 "choices": self.payment_status_choices()},
                {"name": "provider_tx_ref", "label": "Provider reference",
                 "kind": "text"},
            ]

    def invoice_status_choices(self):
        return [
            {"value": "draft", "label": "Draft"},
            {"value": "issued", "label": "Issued"},
            {"value": "partially_paid", "label": "Partially paid"},
            {"value": "paid", "label": "Paid"},
            {"value": "overdue", "label": "Overdue"},
        ]

    def payment_status_choices(self):
        return [
            {"value": "pending", "label": "Pending"},
            {"value": "succeeded", "label": "Succeeded"},
            {"value": "failed", "label": "Failed"},
        ]

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Finance",
                    "Quotes, invoices, payments and what we owe the partners.",
                    Button("Record a payment", icon="cash",
                           on_click=self.open_new_payment,
                           visible=self.tables.get("payments", "") != ""),
                ),
                self.body(),
                self.edit_modal(),
                self.new_invoice_modal(),
                self.new_payment_modal(),
                gap=24,
            ),
            all=24,
        )

    def body(self):
        if self.loading:
            return LoadingState("Reading the money tables...")
        elif self.tables.get("invoices", "") == "":
            return EmptyState(
                "cash", "No finance tables in this business",
                "Open Admin and create the Workpeg tables. Finance records appear here when real bookings and payments exist.",
                Button("Open Admin", variant="outline-gray",
                       on_click=self.go_admin),
            )
        else:
            return Column(
                ErrorNote(self.error),
                self.figures(),
                Tabs(
                    Tab("Unpaid", self.unpaid_table()),
                    Tab("Invoices", self.invoice_table()),
                    Tab("Payments", self.payment_table()),
                    Tab("Quotes", self.quote_table()),
                    Tab("Commissions", self.commission_table()),
                ),
                gap=24,
            )

    def figures(self):
        return Wrap(
            MoneyStat("Collected", self.collected(),
                      f"{len(self.payments)} payments recorded", "cash"),
            MoneyStat("Unpaid", self.unpaid(),
                      f"{len(self.overdue_rows())} invoice(s) past due",
                      "receipt"),
            MoneyStat("Accepted quotes", self.quoted(),
                      f"{len(self.quotes)} quote versions", "file-invoice"),
            MoneyStat("Partner commission", self.commissions(),
                      f"{len(self.bookings)} bookings", "coins"),
            spacing=16, run_spacing=16,
        )

    def unpaid_table(self):
        if len(self.overdue_rows()) == 0:
            return EmptyState(
                "circle-check", "Nothing is past due",
                "Every issued invoice is either paid or still inside its due "
                "date.",
                Button("Refresh", variant="outline-gray", on_click=self.retry),
            )
        else:
            return Column(
                Table(
                    TableHeader(
                        TableCell(title="Invoice"),
                        TableCell(title="Customer"),
                        TableCell(title="Trip"),
                        TableCell(title="Amount"),
                        TableCell(title="Paid"),
                        TableCell(title="Due"),
                        TableCell(title="Status"),
                        TableCell(title=""),
                    ),
                    *[TableRow(
                        TableCell(title=i["data"].get("number", "")),
                        TableCell(Text(self.customer_of_trip(
                            i["data"].get("trip_ref", "")))),
                        TableCell(Text(self.trip_label(
                            i["data"].get("trip_ref", "")))),
                        TableCell(MoneyText(i["data"].get("amount_usd", 0)),
                                  align="end", nowrap=True),
                        TableCell(MoneyText(self.paid_of(
                            i["data"].get("ref", ""))), align="end",
                            nowrap=True),
                        TableCell(DateText(i["data"].get("due_date", ""))),
                        TableCell(StatusTag(i["data"].get("status", "issued"))),
                        TableCell(
                            Button("Edit", variant="ghost-gray",
                                   on_click=lambda: self.edit_invoice(i["id"])),
                            align="end",
                        ),
                    ) for i in self.overdue_rows()],
                    sortable=True,
                ),
                HelpNote("Reminders are drafted by the operator assistant: open "
                         "Workpeg AI, choose the 'remind-unpaid' skill and ask "
                         "for the reminders. Nothing is sent from here."),
                gap=16,
            )

    def invoice_table(self):
        return Column(
            Row(
                Text(f"{len(self.invoices)} invoices on file", variant="muted"),
                Spacer(),
                Button("New invoice", icon="plus", variant="outline-gray",
                       on_click=self.open_new_invoice),
                gap=8, align="center",
            ),
            Table(
            TableHeader(
                TableCell(title="Number"),
                TableCell(title="Trip"),
                TableCell(title="Amount"),
                TableCell(title="Paid"),
                TableCell(title="Due"),
                TableCell(title="Status"),
                TableCell(title=""),
            ),
            *[TableRow(
                TableCell(title=i["data"].get("number", ""),
                          subtext=i["data"].get("quote_ref", "")),
                TableCell(Text(self.trip_label(
                    i["data"].get("trip_ref", "")))),
                TableCell(MoneyText(i["data"].get("amount_usd", 0)),
                          align="end", nowrap=True),
                TableCell(MoneyText(self.paid_of(i["data"].get("ref", ""))),
                          align="end", nowrap=True),
                TableCell(DateText(i["data"].get("due_date", ""))),
                TableCell(StatusTag(i["data"].get("status", "draft"))),
                TableCell(
                    Button("Edit", variant="ghost-gray",
                           on_click=lambda: self.edit_invoice(i["id"])),
                    align="end",
                ),
            ) for i in self.invoices],
            search="Search invoices",
            sortable=True,
            page_size=25,
            ),
        )

    def payment_table(self):
        return Table(
            TableHeader(
                TableCell(title="Trip"),
                TableCell(title="Amount"),
                TableCell(title="Method"),
                TableCell(title="Provider"),
                TableCell(title="Reference"),
                TableCell(title="Status"),
                TableCell(title=""),
            ),
            *[TableRow(
                TableCell(Text(self.trip_label(p["data"].get("trip_ref", "")))),
                TableCell(MoneyText(p["data"].get("amount_usd", 0)),
                          align="end", nowrap=True),
                TableCell(Text(p["data"].get("method", ""), variant="muted")),
                TableCell(Text(p["data"].get("provider", ""), variant="muted")),
                TableCell(Text(p["data"].get("provider_tx_ref", "") or "—",
                               variant="muted")),
                TableCell(StatusTag(p["data"].get("status", "pending"))),
                TableCell(
                    Button("Edit", variant="ghost-gray",
                           on_click=lambda: self.edit_payment(p["id"])),
                    align="end",
                ),
            ) for p in self.payments],
            search="Search payments",
            sortable=True,
            page_size=25,
        )

    def quote_table(self):
        return Table(
            TableHeader(
                TableCell(title="Trip"),
                TableCell(title="Version"),
                TableCell(title="Total"),
                TableCell(title="Deposit"),
                TableCell(title="Status"),
            ),
            *[TableRow(
                TableCell(Text(self.trip_label(q["data"].get("trip_ref", "")))),
                TableCell(Text(f"v{q['data'].get('version', 1)}"),
                          nowrap=True),
                TableCell(MoneyText(q["data"].get("total_usd", 0)),
                          align="end", nowrap=True),
                TableCell(MoneyText(q["data"].get("deposit_usd", 0)),
                          align="end", nowrap=True),
                TableCell(StatusTag(q["data"].get("status", "draft"))),
            ) for q in self.quotes],
            sortable=True,
            page_size=25,
        )

    def commission_table(self):
        return Column(
            Table(
                TableHeader(
                    TableCell(title="Trip"),
                    TableCell(title="Kind"),
                    TableCell(title="Partner cost"),
                    TableCell(title="Commission"),
                    TableCell(title="Status"),
                ),
                *[TableRow(
                    TableCell(Text(self.trip_label(
                        b["data"].get("trip_ref", "")))),
                    TableCell(Text(b["data"].get("kind", ""), variant="muted")),
                    TableCell(MoneyText(b["data"].get("partner_cost_usd", 0)),
                              align="end", nowrap=True),
                    TableCell(MoneyText(b["data"].get("commission_usd", 0)),
                              align="end", nowrap=True),
                    TableCell(StatusTag(b["data"].get("status", "held"))),
                ) for b in self.bookings],
                sortable=True,
                page_size=25,
            ),
            HelpNote("Commission is what the partner pays us on that booking, "
                     "in US cents. It is computed in code, never typed by hand."),
        )

    def edit_modal(self):
        return Modal(
            Column(
                Text(self.edit_label, weight="semibold"),
                Text("Only the status and the dates change here. An amount is "
                     "computed by the pricing code from a quote version.",
                     variant="muted"),
                RowEditor(
                    table=self.edit_table,
                    row_id=self.edit_row_id,
                    draft=self.edit_draft,
                    fields=self.edit_fields(),
                    on_done=self.saved,
                    alias=self.edit_alias,
                ),
                Row(Spacer(),
                    Button("Cancel", variant="outline-gray",
                           on_click=self.close_edit)),
                gap=16,
            ),
            open=self.editing, on_close=self.close_edit,
            title="Money record",
        )
