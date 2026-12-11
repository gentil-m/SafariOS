"""Admin: table setup, inbound access, settings and sync status.

Two things here are load-bearing and none of them may be "improved" back:

1. **The 23 table definitions are inline literals.** The compiler only inlines
   module-level constants that are a string, number or boolean; a module-level
   list or dict fails with `Unknown name in expression` (ADR 002). So the column
   dicts live in `table_definitions()` as literal dicts and nowhere else.
2. **Table creation is idempotent.** `ensure_tables()` reads the business's
   tables first, maps them by alias, and only creates the aliases it did not
   find. A second press changes nothing.
"""
from workpeg.ui import ( App, Button, Column, Expanded, Icon, Input, Modal,
    Padding, Row, Spacer, State, Tab, Table, TableCell, TableHeader, TableRow,
    Tabs, Text, TextInput, clock, dates, http, location, on_table_change,
    set_title, store, toast, workpeg,
)

from components import (
    ErrorNote, HelpNote, LoadingState, PageHeader, Section,
)
from demo_seed import SeedData
DEV_BACKEND_URL = "http://127.0.0.1:8787"
DEV_SYNC_TOKEN = "dev-local"
PROD_BACKEND_URL = ""
PROD_SYNC_TOKEN = ""
LIMIT = 1000

# The table namespace every table of this Peg is created with (the Admin page's
# definitions). Scoping the read to it keeps another Peg's table of the same
# alias out of this business's list.
NAMESPACE = "safari-os"
# Keep this version aligned with the next Peg project version submitted to Workpeg.
REQUEST_REVIEW_POST_SAVE_HOOK = "custom.safari-os:0.2.2"


class AdminPage(App):
    tables = State({})
    found = State([])
    setting_rows = State([])
    loading = State(True)
    error = State("")
    creating = State(False)
    created_count = State(0)
    create_note = State("")

    inbound_status = State("")
    inbound_busy = State(False)

    is_owner = State(False)
    cleaning_demo = State(False)
    demo_clean_note = State("")

    sync_rows = State([])
    sync_error = State("")
    sync_at = State("")
    syncing = State(False)
    pushing = State(False)
    push_note = State("")

    settings_open = State(False)
    setting_key = State("")
    setting_draft = State("")
    ref_counter = State(0)

    tab = State(0)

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

    def env_label(self):
        if self.is_dev_host():
            return "Development (auto-connected to local backend)"
        return "Production"

    async def remove_demo_data(self):
        if self.cleaning_demo:
            return
        if not self.is_owner:
            toast("Only a business owner or admin can remove demo records.", kind="danger")
            return
        self.cleaning_demo = True
        self.demo_clean_note = ""
        removed = 0
        try:
            for alias in self.demo_removable_aliases():
                uuid = self.tables.get(alias, "")
                if uuid != "":
                    rows = await workpeg.get_rows(uuid, limit=LIMIT)
                    for row in rows:
                        if row["data"].get("source", "") == "seed":
                            try:
                                await workpeg.delete_row(uuid, row["id"])
                                removed = removed + 1
                            except Exception:
                                pass
            store.demo_data_loaded = False
            store.sync_version = store.sync_version + 1
            self.demo_clean_note = f"Removed {removed} demo (seed) row(s) from Workpeg."
            toast(self.demo_clean_note, kind="success")
        except Exception:
            self.demo_clean_note = "Could not finish removing demo records."
            toast(self.demo_clean_note, kind="danger")
        self.cleaning_demo = False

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
        return "Something went wrong. Check your access and try again."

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
        set_title("Admin & Sync")
        on_table_change(self.changed)
        await self.check_owner()
        await self.load()
        await self.refresh_inbound_status()
        if self.api_ready():
            await self.check_sync()

    async def check_owner(self):
        # Workpeg's own word for the signed-in person's role in this business.
        me = await workpeg.me()
        role = me.get("role", "")
        self.is_owner = role == "owner" or role == "admin"

    async def changed(self, event):
        if self.pushing or self.creating:
            return
        changed_uuid = event.get("table", "")
        if changed_uuid != "" and changed_uuid == self.tables.get("settings", ""):
            self.setting_rows = await self.setting_rows_now()

    async def load(self):
        try:
            self.found = await workpeg.get_tables(NAMESPACE)
            by_alias = {}
            for table in self.found:
                by_alias[self.table_alias(table)] = table["uuid"]
            self.tables = by_alias
            self.setting_rows = await self.setting_rows_now()
            self.error = ""
        except Exception as e:
            self.error = self.friendly_error(e.message)
        self.loading = False

    async def setting_rows_now(self):
        if self.tables.get("settings", "") == "":
            return []
        return await workpeg.get_rows(self.tables.get("settings", ""), limit=LIMIT)

    async def retry(self):
        self.loading = True
        await self.load()

    def set_tab(self, value):
        self.tab = value

    # --- 23 tables ---------------------------------------------------------

    def table_permission(self, alias):
        if alias == "settings":
            return "700"
        # 740: only the owner changes these (money, prices, catalogue).
        # Everything else is 760 so staff can do day-to-day work.
        if alias in (
            "activities", "accommodations", "guides", "invoices", "parks",
            "payments", "permit_types", "quotes", "trajets",
        ):
            return "740"
        return "760"

    def table_definitions(self):
        return [
            {
                "name": "Locations",
                "alias": "locations",
                "namespace": "safari-os",
                "permission": self.table_permission("locations"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "name", "name": "Name", "type": "text", "position": 10, "required": True},
                    {"id": "region", "name": "Region", "type": "text", "position": 11, "required": True},
                    {"id": "kind", "name": "Kind", "type": "text", "position": 12, "required": True},
                    {"id": "lat", "name": "Latitude", "type": "number", "position": 13, "required": False, "options": {"decimal_places": 6}},
                    {"id": "lng", "name": "Longitude", "type": "number", "position": 14, "required": False, "options": {"decimal_places": 6}},
                    {"id": "description", "name": "Description", "type": "text", "position": 15, "required": False},
                ],
            },
            {
                "name": "Trajets (fixed route prices)",
                "alias": "trajets",
                "namespace": "safari-os",
                "permission": self.table_permission("trajets"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "depart", "name": "Depart", "type": "text", "position": 10, "required": True},
                    {"id": "arrivee", "name": "Arrivee", "type": "text", "position": 11, "required": True},
                    {"id": "duree_minutes", "name": "Drive time (minutes)", "type": "number", "position": 12, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "type_vehicule", "name": "Vehicle type", "type": "text", "position": 13, "required": True},
                    {"id": "prix_usd", "name": "Price per vehicle (US cents)", "type": "number", "position": 14, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "notes_touriste", "name": "Tourist notes", "type": "text", "position": 15, "required": False},
                    {"id": "actif", "name": "Active", "type": "boolean", "position": 16, "required": True},
                    {"id": "sur_devis", "name": "On quote", "type": "boolean", "position": 17, "required": True},
                ],
            },
            {
                "name": "Parks",
                "alias": "parks",
                "namespace": "safari-os",
                "permission": self.table_permission("parks"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "name", "name": "Name", "type": "text", "position": 10, "required": True},
                    {"id": "location_ref", "name": "Location", "type": "text", "position": 11, "required": True},
                    {"id": "entry_fee_usd", "name": "Entry fee (US cents)", "type": "number", "position": 12, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "opening_hours", "name": "Opening hours", "type": "text", "position": 13, "required": True},
                    {"id": "status", "name": "Status", "type": "text", "position": 14, "required": True},
                    {"id": "closure_reason", "name": "Closure reason", "type": "text", "position": 15, "required": False},
                ],
            },
            {
                "name": "Permit types (RDB)",
                "alias": "permit_types",
                "namespace": "safari-os",
                "permission": self.table_permission("permit_types"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "name", "name": "Name", "type": "text", "position": 10, "required": True},
                    {"id": "park_ref", "name": "Park", "type": "text", "position": 11, "required": True},
                    {"id": "price_usd_foreign", "name": "Foreign price (US cents)", "type": "number", "position": 12, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "daily_quota", "name": "Daily quota", "type": "number", "position": 13, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "min_age", "name": "Minimum age", "type": "number", "position": 14, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "notes", "name": "Notes", "type": "text", "position": 15, "required": False},
                ],
            },
            {
                "name": "Permit inventory",
                "alias": "permit_inventory",
                "namespace": "safari-os",
                "permission": self.table_permission("permit_inventory"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "permit_type_ref", "name": "Permit type", "type": "text", "position": 10, "required": True},
                    {"id": "date", "name": "Date", "type": "text", "position": 11, "required": True},
                    {"id": "total", "name": "Total", "type": "number", "position": 12, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "held", "name": "Held", "type": "number", "position": 13, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "sold", "name": "Sold", "type": "number", "position": 14, "required": True, "options": {"min": 0, "decimal_places": 0}},
                ],
            },
            {
                "name": "Activities",
                "alias": "activities",
                "namespace": "safari-os",
                "permission": self.table_permission("activities"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "name", "name": "Name", "type": "text", "position": 10, "required": True},
                    {"id": "park_ref", "name": "Park", "type": "text", "position": 11, "required": False},
                    {"id": "location_ref", "name": "Location", "type": "text", "position": 12, "required": False},
                    {"id": "start_time", "name": "Start time", "type": "text", "position": 13, "required": True},
                    {"id": "duration_minutes", "name": "Duration (minutes)", "type": "number", "position": 14, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "price_usd_per_person", "name": "Cost per person (US cents)", "type": "number", "position": 15, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "permit_type_ref", "name": "Permit type", "type": "text", "position": 16, "required": False},
                    {"id": "requires_guide", "name": "Requires a guide", "type": "boolean", "position": 17, "required": True},
                ],
            },
            {
                "name": "Accommodations",
                "alias": "accommodations",
                "namespace": "safari-os",
                "permission": self.table_permission("accommodations"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "name", "name": "Name", "type": "text", "position": 10, "required": True},
                    {"id": "location_ref", "name": "Location", "type": "text", "position": 11, "required": True},
                    {"id": "tier", "name": "Tier", "type": "text", "position": 12, "required": True},
                    {"id": "price_per_night_usd", "name": "Price per night (US cents)", "type": "number", "position": 13, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "rooms_total", "name": "Rooms", "type": "number", "position": 14, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "commission_pct", "name": "Commission (percent)", "type": "number", "position": 15, "required": True, "options": {"min": 0, "max": 100, "decimal_places": 1}},
                    {"id": "contact_email", "name": "Contact email", "type": "text", "position": 16, "required": False},
                    {"id": "contact_phone", "name": "Contact phone", "type": "text", "position": 17, "required": False},
                ],
            },
            {
                "name": "Vehicles",
                "alias": "vehicles",
                "namespace": "safari-os",
                "permission": self.table_permission("vehicles"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "plate", "name": "Plate", "type": "text", "position": 10, "required": True},
                    {"id": "model", "name": "Model", "type": "text", "position": 11, "required": True},
                    {"id": "type", "name": "Type", "type": "text", "position": 12, "required": True},
                    {"id": "seats", "name": "Seats", "type": "number", "position": 13, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "status", "name": "Status", "type": "text", "position": 14, "required": True},
                    {"id": "notes", "name": "Notes", "type": "text", "position": 15, "required": False},
                ],
            },
            {
                "name": "Drivers",
                "alias": "drivers",
                "namespace": "safari-os",
                "permission": self.table_permission("drivers"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "name", "name": "Name", "type": "text", "position": 10, "required": True},
                    {"id": "phone", "name": "Phone", "type": "text", "position": 11, "required": True},
                    {"id": "languages", "name": "Languages", "type": "text", "position": 12, "required": True},
                    {"id": "status", "name": "Status", "type": "text", "position": 13, "required": True},
                    {"id": "home_base", "name": "Home base", "type": "text", "position": 14, "required": False},
                ],
            },
            {
                "name": "Guides",
                "alias": "guides",
                "namespace": "safari-os",
                "permission": self.table_permission("guides"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "name", "name": "Name", "type": "text", "position": 10, "required": True},
                    {"id": "phone", "name": "Phone", "type": "text", "position": 11, "required": True},
                    {"id": "languages", "name": "Languages", "type": "text", "position": 12, "required": True},
                    {"id": "specialties", "name": "Specialties", "type": "text", "position": 13, "required": True},
                    {"id": "parks_certified", "name": "Parks certified", "type": "text", "position": 14, "required": True},
                    {"id": "daily_rate_usd", "name": "Daily rate (US cents)", "type": "number", "position": 15, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "status", "name": "Status", "type": "text", "position": 16, "required": True},
                ],
            },
            {
                "name": "Customers",
                "alias": "customers",
                "namespace": "safari-os",
                "permission": self.table_permission("customers"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "name", "name": "Name", "type": "text", "position": 10, "required": True},
                    {"id": "email", "name": "Email", "type": "text", "position": 11, "required": False},
                    {"id": "phone", "name": "Phone", "type": "text", "position": 12, "required": False},
                    {"id": "country", "name": "Country", "type": "text", "position": 13, "required": False},
                    {"id": "preferences", "name": "Preferences", "type": "text", "position": 14, "required": False},
                    {"id": "notes", "name": "Internal notes", "type": "text", "position": 15, "required": False},
                    {"id": "first_source", "name": "First source", "type": "text", "position": 16, "required": True},
                ],
            },
            {
                "name": "Trips",
                "alias": "trips",
                "namespace": "safari-os",
                "permission": self.table_permission("trips"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "customer_ref", "name": "Customer", "type": "text", "position": 10, "required": True},
                    {"id": "title", "name": "Title", "type": "text", "position": 11, "required": True},
                    {"id": "status", "name": "Status", "type": "text", "position": 12, "required": True},
                    {"id": "start_date", "name": "Start date", "type": "text", "position": 13, "required": False},
                    {"id": "end_date", "name": "End date", "type": "text", "position": 14, "required": False},
                    {"id": "pax", "name": "Travellers", "type": "number", "position": 15, "required": True, "options": {"min": 1, "decimal_places": 0}},
                    {"id": "budget_usd", "name": "Budget (US cents)", "type": "number", "position": 16, "required": False, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "channel", "name": "Channel", "type": "text", "position": 17, "required": True},
                    {"id": "request_text", "name": "Request", "type": "text", "position": 18, "required": False},
                    {"id": "itinerary_json", "name": "Itinerary JSON", "type": "text", "position": 19, "required": False},
                    {"id": "current_quote_ref", "name": "Current quote", "type": "text", "position": 20, "required": False},
                    {"id": "flight_number", "name": "Flight number", "type": "text", "position": 21, "required": False},
                    {"id": "arrival_at", "name": "Arrival at", "type": "text", "position": 22, "required": False},
                ],
            },
            {
                "name": "Trip steps",
                "alias": "trip_steps",
                "namespace": "safari-os",
                "permission": self.table_permission("trip_steps"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "trip_ref", "name": "Trip", "type": "text", "position": 10, "required": True},
                    {"id": "day", "name": "Day", "type": "number", "position": 11, "required": True, "options": {"min": 1, "decimal_places": 0}},
                    {"id": "seq", "name": "Sequence", "type": "number", "position": 12, "required": True, "options": {"min": 1, "decimal_places": 0}},
                    {"id": "kind", "name": "Kind", "type": "text", "position": 13, "required": True},
                    {"id": "start_at", "name": "Start at", "type": "text", "position": 14, "required": False},
                    {"id": "end_at", "name": "End at", "type": "text", "position": 15, "required": False},
                    {"id": "trajet_ref", "name": "Trajet", "type": "text", "position": 16, "required": False},
                    {"id": "activity_ref", "name": "Activity", "type": "text", "position": 17, "required": False},
                    {"id": "accommodation_ref", "name": "Accommodation", "type": "text", "position": 18, "required": False},
                    {"id": "vehicle_ref", "name": "Vehicle", "type": "text", "position": 19, "required": False},
                    {"id": "driver_ref", "name": "Driver", "type": "text", "position": 20, "required": False},
                    {"id": "guide_ref", "name": "Guide", "type": "text", "position": 21, "required": False},
                    {"id": "rooms", "name": "Rooms", "type": "number", "position": 22, "required": False, "options": {"min": 1, "decimal_places": 0}},
                    {"id": "status", "name": "Status", "type": "text", "position": 23, "required": True},
                ],
            },
            {
                "name": "Quotes",
                "alias": "quotes",
                "namespace": "safari-os",
                "permission": self.table_permission("quotes"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "trip_ref", "name": "Trip", "type": "text", "position": 10, "required": True},
                    {"id": "version", "name": "Version", "type": "number", "position": 11, "required": True, "options": {"min": 1, "decimal_places": 0}},
                    {"id": "lines_json", "name": "Lines JSON", "type": "text", "position": 12, "required": True},
                    {"id": "subtotal_usd", "name": "Partner costs (US cents)", "type": "number", "position": 13, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "margin_usd", "name": "Margin (US cents)", "type": "number", "position": 14, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "tax_usd", "name": "Tax (US cents)", "type": "number", "position": 15, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "total_usd", "name": "Total (US cents)", "type": "number", "position": 16, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "deposit_usd", "name": "Deposit (US cents)", "type": "number", "position": 17, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "tourist_notes_json", "name": "Tourist notes JSON", "type": "text", "position": 18, "required": False},
                    {"id": "explanation", "name": "Explanation", "type": "text", "position": 19, "required": False},
                    {"id": "status", "name": "Status", "type": "text", "position": 20, "required": True},
                ],
            },
            {
                "name": "Bookings",
                "alias": "bookings",
                "namespace": "safari-os",
                "permission": self.table_permission("bookings"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "trip_ref", "name": "Trip", "type": "text", "position": 10, "required": True},
                    {"id": "kind", "name": "Kind", "type": "text", "position": 11, "required": True},
                    {"id": "resource_ref", "name": "Resource", "type": "text", "position": 12, "required": True},
                    {"id": "date_from", "name": "From", "type": "text", "position": 13, "required": True},
                    {"id": "date_to", "name": "To", "type": "text", "position": 14, "required": True},
                    {"id": "qty", "name": "Quantity", "type": "number", "position": 15, "required": True, "options": {"min": 1, "decimal_places": 0}},
                    {"id": "status", "name": "Status", "type": "text", "position": 16, "required": True},
                    {"id": "partner_cost_usd", "name": "Partner cost (US cents)", "type": "number", "position": 17, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "commission_usd", "name": "Commission (US cents)", "type": "number", "position": 18, "required": True, "options": {"min": 0, "decimal_places": 0}},
                ],
            },
            {
                "name": "Invoices",
                "alias": "invoices",
                "namespace": "safari-os",
                "permission": self.table_permission("invoices"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "trip_ref", "name": "Trip", "type": "text", "position": 10, "required": True},
                    {"id": "quote_ref", "name": "Quote", "type": "text", "position": 11, "required": True},
                    {"id": "number", "name": "Number", "type": "text", "position": 12, "required": True},
                    {"id": "amount_usd", "name": "Amount (US cents)", "type": "number", "position": 13, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "due_date", "name": "Due date", "type": "text", "position": 14, "required": True},
                    {"id": "status", "name": "Status", "type": "text", "position": 15, "required": True},
                ],
            },
            {
                "name": "Payments",
                "alias": "payments",
                "namespace": "safari-os",
                "permission": self.table_permission("payments"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "trip_ref", "name": "Trip", "type": "text", "position": 10, "required": True},
                    {"id": "invoice_ref", "name": "Invoice", "type": "text", "position": 11, "required": True},
                    {"id": "amount_usd", "name": "Amount (US cents)", "type": "number", "position": 12, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "method", "name": "Method", "type": "text", "position": 13, "required": True},
                    {"id": "provider", "name": "Provider", "type": "text", "position": 14, "required": True},
                    {"id": "provider_tx_ref", "name": "Provider reference", "type": "text", "position": 15, "required": False},
                    {"id": "status", "name": "Status", "type": "text", "position": 16, "required": True},
                ],
            },
            {
                "name": "Channel messages",
                "alias": "channel_messages",
                "namespace": "safari-os",
                "permission": self.table_permission("channel_messages"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "channel", "name": "Channel", "type": "text", "position": 10, "required": True},
                    {"id": "sender", "name": "Sender", "type": "text", "position": 11, "required": True},
                    {"id": "body", "name": "Message", "type": "text", "position": 12, "required": True},
                    {"id": "received_at", "name": "Received at", "type": "text", "position": 13, "required": True},
                    {"id": "trip_ref", "name": "Trip", "type": "text", "position": 14, "required": False},
                    {"id": "processed", "name": "Processed", "type": "boolean", "position": 15, "required": True},
                ],
            },
            {
                "name": "Incidents",
                "alias": "incidents",
                "namespace": "safari-os",
                "permission": self.table_permission("incidents"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "trip_ref", "name": "Trip", "type": "text", "position": 10, "required": True},
                    {"id": "type", "name": "Type", "type": "text", "position": 11, "required": True},
                    {"id": "payload_json", "name": "Payload JSON", "type": "text", "position": 12, "required": True},
                    {"id": "status", "name": "Status", "type": "text", "position": 13, "required": True},
                    {"id": "resolution_summary", "name": "Resolution", "type": "text", "position": 14, "required": False},
                ],
            },
            {
                "name": "Agent orders",
                "alias": "agent_orders",
                "namespace": "safari-os",
                "permission": self.table_permission("agent_orders"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "run_id", "name": "Run", "type": "text", "position": 10, "required": True},
                    {"id": "agent", "name": "Agent", "type": "text", "position": 11, "required": True},
                    {"id": "op", "name": "Operation", "type": "text", "position": 12, "required": True},
                    {"id": "table_alias", "name": "Target table", "type": "text", "position": 13, "required": True},
                    {"id": "target_ref", "name": "Target ref", "type": "text", "position": 14, "required": True},
                    {"id": "patch_json", "name": "Patch JSON", "type": "text", "position": 15, "required": True},
                    {"id": "reason", "name": "Reason", "type": "text", "position": 16, "required": False},
                    {"id": "risk", "name": "Risk", "type": "text", "position": 17, "required": True},
                    {"id": "status", "name": "Status", "type": "text", "position": 18, "required": True},
                    {"id": "error", "name": "Error", "type": "text", "position": 19, "required": False},
                    {"id": "applied_at", "name": "Applied at", "type": "text", "position": 20, "required": False},
                ],
            },
            {
                "name": "Agent logs",
                "alias": "agent_logs",
                "namespace": "safari-os",
                "permission": self.table_permission("agent_logs"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "run_id", "name": "Run", "type": "text", "position": 10, "required": True},
                    {"id": "agent", "name": "Agent", "type": "text", "position": 11, "required": True},
                    {"id": "tool", "name": "Tool", "type": "text", "position": 12, "required": True},
                    {"id": "input_json", "name": "Input JSON", "type": "text", "position": 13, "required": False},
                    {"id": "output_json", "name": "Output JSON", "type": "text", "position": 14, "required": False},
                    {"id": "status", "name": "Status", "type": "text", "position": 15, "required": True},
                    {"id": "duration_ms", "name": "Duration (ms)", "type": "number", "position": 16, "required": True, "options": {"min": 0, "decimal_places": 0}},
                    {"id": "ts", "name": "Timestamp", "type": "text", "position": 17, "required": True},
                ],
            },
            {
                "name": "Settings",
                "alias": "settings",
                "namespace": "safari-os",
                "permission": self.table_permission("settings"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "key", "name": "Key", "type": "text", "position": 10, "required": True},
                    {"id": "value", "name": "Value", "type": "text", "position": 11, "required": True},
                ],
            },
            {
                "name": "Request reviews",
                "alias": "request_reviews",
                "namespace": "safari-os",
                "permission": self.table_permission("request_reviews"),
                "post_save_hook": REQUEST_REVIEW_POST_SAVE_HOOK,
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "trip_ref", "name": "Trip ref", "type": "text", "position": 10, "required": True},
                    {"id": "status", "name": "Review status", "type": "text", "position": 11, "required": True},
                    {"id": "assigned_to", "name": "Assigned operator", "type": "text", "position": 12, "required": False},
                    {"id": "operator_note", "name": "Internal note", "type": "text", "position": 13, "required": False},
                    {"id": "reviewed_at", "name": "Reviewed at", "type": "datetime", "position": 14, "required": False},
                ],
            },
            {
                "name": "Intake",
                "alias": "intake",
                "namespace": "safari-os",
                "permission": self.table_permission("intake"),
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "target", "name": "Target table", "type": "text", "position": 10, "required": True},
                    {"id": "target_ref", "name": "Target ref", "type": "text", "position": 11, "required": True},
                    {"id": "summary", "name": "Summary", "type": "text", "position": 12, "required": True},
                    {"id": "payload", "name": "Payload (JSON)", "type": "text", "position": 13, "required": True},
                    {"id": "status", "name": "Status", "type": "text", "position": 14, "required": True},
                    {"id": "applied_at", "name": "Applied at", "type": "datetime", "position": 15, "required": False},
                ],
            },
        ]

    async def ensure_tables(self):
        if self.creating:
            return
        self.creating = True
        self.create_note = ""
        try:
            # Workpeg authorizes every table write itself; this check only keeps
            # the setup button for people who are able to use it.
            await self.check_owner()
            if not self.is_owner:
                toast("Only a business owner or admin can create tables.",
                      kind="danger")
                self.creating = False
                return
            found = await workpeg.get_tables(NAMESPACE)
            existing_by_alias = {}
            for table in found:
                existing_by_alias[self.table_alias(table)] = table
            by_alias = {}
            made = 0
            tightened = 0
            hook_installed = 0
            hook_conflict = ""
            for spec in self.table_definitions():
                existing = existing_by_alias.get(spec["alias"], None)
                if existing is not None:
                    uuid = existing["uuid"]
                    by_alias[spec["alias"]] = uuid
                    current_permission = str(existing.get("permission", ""))
                    target_permission = spec["permission"]
                    patch = {}
                    if self.permission_is_too_open(
                        current_permission, target_permission
                    ):
                        patch["permission"] = target_permission
                        tightened = tightened + 1
                    if spec["alias"] == "request_reviews":
                        details = await workpeg.get_table(uuid)
                        current_hook = (details.get("post_save_hook", "") or "").strip()
                        if current_hook == "" or current_hook == REQUEST_REVIEW_POST_SAVE_HOOK:
                            if current_hook != REQUEST_REVIEW_POST_SAVE_HOOK:
                                patch["post_save_hook"] = REQUEST_REVIEW_POST_SAVE_HOOK
                            hook_installed = 1
                        else:
                            hook_conflict = current_hook
                    if len(patch) > 0:
                        await workpeg.update_table(uuid, patch)
                else:
                    fresh = await workpeg.create_table(spec)
                    by_alias[spec["alias"]] = fresh["uuid"]
                    made = made + 1
                    if spec["alias"] == "request_reviews":
                        hook_installed = 1
            self.tables = by_alias
            self.found = found
            self.created_count = made
            await self.ensure_settings_defaults(by_alias.get("settings", ""))
            self.create_note = (
                f"Created {made} table(s); tightened permissions on "
                f"{tightened}; checked default settings."
            )
            if hook_conflict != "":
                self.create_note = (
                    self.create_note + " Existing request-review hook kept unchanged: "
                    + hook_conflict + "."
                )
            elif hook_installed == 1:
                self.create_note = (
                    self.create_note + " Request accepted-email hook configured."
                )
            toast(self.create_note, kind="success")
            await self.load()
            await self.refresh_inbound_status()
        except Exception as e:
            msg = self.friendly_error(e.message)
            self.error = msg
            toast(msg, kind="danger")
        self.creating = False

    def permission_is_too_open(self, current, target):
        if len(current) != 3 or len(target) != 3:
            return False
        more_permissive = False
        for index in range(3):
            current_digit = int(current[index])
            target_digit = int(target[index])
            if current_digit < target_digit:
                return False
            if current_digit > target_digit:
                more_permissive = True
        return more_permissive

    def default_settings(self):
        return [
            {"key": "margin_pct", "value": "15"},
            {"key": "tax_pct", "value": "18"},
            {"key": "deposit_pct", "value": "30"},
            {"key": "auto_apply_low_risk_orders", "value": "false"},
            {"key": "max_driving_minutes_per_day", "value": "360"},
            {"key": "early_trek_before", "value": "08:00"},
        ]

    async def ensure_settings_defaults(self, settings_uuid):
        if settings_uuid == "":
            return
        rows = await workpeg.get_rows(settings_uuid, limit=LIMIT)
        existing = {}
        for row in rows:
            existing[row["data"].get("key", "")] = row
        for setting in self.default_settings():
            row = existing.get(setting["key"], None)
            if row is None:
                self.ref_counter = self.ref_counter + 1
                now = self.now_iso()
                data = {
                    "ref": self.new_ref("set"),
                    "created_at": now,
                    "updated_at": now,
                    "source": "operator",
                    "key": setting["key"],
                    "value": setting["value"],
                }
                await workpeg.add_row(
                    settings_uuid, {"data": data, "position": clock.now()}
                )
            elif (
                setting["key"] == "auto_apply_low_risk_orders"
                and row["data"].get("value", "").lower() == "true"
            ):
                data = {}
                for key in row["data"]:
                    data[key] = row["data"][key]
                data["value"] = "false"
                data["updated_at"] = self.now_iso()
                await workpeg.update_row(settings_uuid, row["id"], {"data": data})

    def new_ref(self, prefix):
        alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
        stamp = ""
        value = clock.now()
        for i in range(10):
            stamp = alphabet[value % 32] + stamp
            value = value // 32
        mixed = clock.now() + self.ref_counter * 7919
        tail = ""
        for i in range(16):
            tail = alphabet[mixed % 32] + tail
            mixed = mixed // 32 + i
        return prefix + "_" + stamp + tail

    def alias_list(self):
        defs = self.table_definitions()
        names = []
        for spec in defs:
            names.append(spec["alias"])
        return names

    # --- inbound permission ------------------------------------------------

    async def connect_inbound(self):
        if self.inbound_busy:
            return
        self.inbound_busy = True
        outcome = await workpeg.request_permission("agent_writes")
        if outcome == "allowed":
            self.inbound_status = (
                "Allowed. The backend receives its inbound key automatically.")
            toast("Inbound access allowed", kind="success")
        elif outcome == "denied":
            self.inbound_status = (
                "Denied. Change this under Workpeg Settings → Permissions.")
        elif outcome == "needs_admin":
            self.inbound_status = (
                "Ask an owner or admin to allow inbound access.")
        elif outcome == "dismissed":
            self.inbound_status = "Not now — try again later or use Settings."
        else:
            self.inbound_status = (
                "Unavailable on this page. Use Settings → Permissions.")
        self.inbound_busy = False

    async def refresh_inbound_status(self):
        status = await workpeg.permission_status("agent_writes")
        if status == "allowed":
            self.inbound_status = "Allowed for this business."
        elif status == "denied":
            self.inbound_status = "Denied."
        elif status == "not_set":
            self.inbound_status = "Not allowed yet."
        else:
            self.inbound_status = ""

    # --- settings ----------------------------------------------------------

    def editable_setting_keys(self):
        return [
            "margin_pct", "tax_pct", "deposit_pct",
            "max_driving_minutes_per_day",
            "early_trek_before",
        ]

    def setting_label(self, key):
        if key == "margin_pct":
            return "Margin (percent)"
        elif key == "tax_pct":
            return "Tax / VAT (percent)"
        elif key == "deposit_pct":
            return "Deposit (percent)"
        elif key == "max_driving_minutes_per_day":
            return "Max driving minutes per day"
        elif key == "early_trek_before":
            return "Early trek before"
        else:
            return key

    def setting_value(self, key):
        found = next((r for r in self.setting_rows
                      if r["data"].get("key", "") == key), None)
        if found is None:
            return ""
        return found["data"].get("value", "")

    def open_setting(self, key):
        self.setting_key = key
        self.setting_draft = self.setting_value(key)
        self.settings_open = True

    def close_setting(self):
        self.settings_open = False

    def set_setting_value(self, value):
        self.setting_draft = value

    async def save_setting(self):
        if self.tables.get("settings", "") == "":
            toast("Create the tables first", kind="danger")
            return
        row = next((r for r in self.setting_rows
                    if r["data"].get("key", "") == self.setting_key), None)
        if row is None:
            toast("That setting is not in the table yet — create the tables "
                  "first.", kind="danger")
            return
        # Read-modify-write: copy every column, change `value`, send it all.
        data = {}
        for key in row["data"]:
            data[key] = row["data"][key]
        data["value"] = self.setting_draft
        data["updated_at"] = self.now_iso()
        try:
            await workpeg.update_row(self.tables.get("settings", ""),
                                     row["id"], {"data": data})
            if self.api_ready():
                try:
                    await http.post(
                        self.backend() + "/sync/delta",
                        {"table": "settings", "op": "upsert", "row": data},
                        auth=self.token(),
                    )
                except Exception:
                    pass
            toast("Setting saved", kind="success")
            self.settings_open = False
            await self.load()
        except Exception:
            toast("The setting could not be saved. Check your access and try again.", kind="danger")

    def now_iso(self):
        value = dates.from_epoch(clock.now(), "UTC")
        if value is None:
            return ""
        return value + ".000Z"

    # --- sync --------------------------------------------------------------

    def backend(self):
        return self.api_base()

    def token(self):
        return self.api_token()

    async def check_sync(self):
        if self.syncing:
            return
        if not self.api_ready():
            self.sync_error = "Backend sync is not configured in this Peg build."
            return
        self.syncing = True
        self.sync_error = ""
        try:
            answer = await http.get(self.backend() + "/sync/status",
                                    auth=self.token())
            rows = []
            for table in answer.get("tables", []):
                rows.append(table)
            self.sync_rows = rows
            self.sync_at = answer.get("now", "")
        except Exception as e:
            self.sync_rows = []
            self.sync_error = self.readable(e.message)
        self.syncing = False

    def readable(self, message):
        return "The backend could not complete this request. Check its configuration and try again."

    def row_for_sync(self, row):
        """One table row as the backend expects it: the `data` dict, without replica-only fields."""
        data = {}
        for key in row["data"]:
            if key != "sync_state":
                data[key] = row["data"][key]
        return data

    def row_for_workpeg(self, backend_row):
        """Clean one backend row for Workpeg Tables: omit None optional columns & sync_state."""
        data = {}
        for key in backend_row:
            value = backend_row[key]
            if key != "sync_state" and value is not None:
                data[key] = value
        return data

    def sync_table_aliases(self):
        return [
            "customers", "trips", "trip_steps", "quotes", "bookings",
            "invoices", "payments", "channel_messages", "incidents",
            "agent_orders", "locations", "trajets", "parks",
            "permit_types", "permit_inventory", "activities",
            "accommodations", "vehicles", "drivers", "guides", "settings",
        ]

    def demo_removable_aliases(self):
        # Money records are never deleted by the demo cleanup.
        names = []
        for alias in self.sync_table_aliases():
            if alias != "invoices" and alias != "payments":
                names.append(alias)
        return names

    async def sync_with_backend(self):
        """Fast, non-destructive bidirectional sync between SafariOS backend and Workpeg.

        1. Single GET /sync/export pulls all SafariOS tables (and reconciles D1 tourists).
        2. Missing rows are batch-inserted into Workpeg via workpeg.add_rows; newer backend
           rows update Workpeg in place (deduplicated by `ref`, never duplicating).
        3. Any Workpeg-only or newer Workpeg rows are pushed back to SafariOS via non-destructive
           POST /sync/merge (so SafariOS trips/tourists are never wiped).
        """
        if self.pushing or self.syncing:
            return
        if not self.api_ready():
            self.push_note = ""
            self.sync_error = "Backend is not configured for this environment."
            return
        self.pushing = True
        self.push_note = ""
        self.sync_error = ""
        pulled_new = 0
        pulled_updated = 0
        pushed_merged = 0
        tables_synced = 0
        acked = {}
        try:
            exported = await http.get(
                self.backend() + "/sync/export?includeSeed=false",
                auth=self.token(),
            )
            remote_tables = exported.get("tables", {})
            for alias in self.sync_table_aliases():
                uuid = self.tables.get(alias, "")
                if uuid == "":
                    pass
                else:
                    peg_rows = await workpeg.get_rows(uuid, limit=LIMIT)
                    peg_by_ref = {}
                    for prow in peg_rows:
                        pref = prow["data"].get("ref", "")
                        if pref != "":
                            peg_by_ref[pref] = prow

                    backend_rows = remote_tables.get(alias, [])
                    backend_by_ref = {}
                    to_add = []
                    table_acked = []
                    pos = clock.now()
                    for brow in backend_rows:
                        bref = brow.get("ref", "")
                        if bref != "":
                            backend_by_ref[bref] = brow
                            existing = peg_by_ref.get(bref, None)
                            if existing is None:
                                cleaned = self.row_for_workpeg(brow)
                                to_add.append({"data": cleaned, "position": pos})
                                pos = pos + 1
                            else:
                                b_upd = brow.get("updated_at", "") or ""
                                p_upd = existing["data"].get("updated_at", "") or ""
                                if b_upd > p_upd:
                                    merged = {}
                                    for key in existing["data"]:
                                        merged[key] = existing["data"][key]
                                    cleaned_upd = self.row_for_workpeg(brow)
                                    for key in cleaned_upd:
                                        merged[key] = cleaned_upd[key]
                                    await workpeg.update_row(
                                        uuid, existing["id"], {"data": merged}
                                    )
                                    pulled_updated = pulled_updated + 1
                                table_acked.append(bref)

                    if len(to_add) > 0:
                        try:
                            await workpeg.add_rows(uuid, to_add)
                            pulled_new = pulled_new + len(to_add)
                            for item in to_add:
                                table_acked.append(item["data"].get("ref", ""))
                        except Exception:
                            for item in to_add:
                                try:
                                    await workpeg.add_row(uuid, item)
                                    pulled_new = pulled_new + 1
                                    table_acked.append(item["data"].get("ref", ""))
                                except Exception:
                                    pass
                    if len(table_acked) > 0:
                        acked[alias] = table_acked

                    # Push Workpeg-only or newer Workpeg non-seed rows back to SafariOS non-destructively.
                    to_push = []
                    for prow in peg_rows:
                        pref = prow["data"].get("ref", "")
                        psrc = prow["data"].get("source", "")
                        if pref != "" and psrc != "seed":
                            b_existing = backend_by_ref.get(pref, None)
                            if b_existing is None:
                                to_push.append(self.row_for_sync(prow))
                            else:
                                p_upd = prow["data"].get("updated_at", "") or ""
                                b_upd = b_existing.get("updated_at", "") or ""
                                if p_upd > b_upd:
                                    to_push.append(self.row_for_sync(prow))
                    if len(to_push) > 0:
                        res = await http.post(
                            self.backend() + "/sync/merge",
                            {"table": alias, "rows": to_push},
                            auth=self.token(),
                        )
                        pushed_merged = pushed_merged + res.get("merged", 0)
                    tables_synced = tables_synced + 1

            if len(acked) > 0:
                try:
                    await http.post(
                        self.backend() + "/sync/ack",
                        {"tables": acked},
                        auth=self.token(),
                    )
                except Exception:
                    pass

            store.sync_version = store.sync_version + 1
            self.push_note = (
                f"Synced {tables_synced} table(s): {pulled_new} real record(s) added & "
                f"{pulled_updated} updated in Workpeg, {pushed_merged} merged to SafariOS."
            )
            toast("Bidirectional sync complete", kind="success")
            await self.check_sync()
        except Exception as e:
            self.sync_error = self.readable(e.message)
            toast(self.sync_error, kind="danger")
        self.pushing = False

    async def push_to_backend(self):
        await self.sync_with_backend()

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Admin",
                    "Tables, operator settings, backend sync and inbound access.",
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
            return LoadingState("Reading this business's tables...")
        else:
            return Column(
                ErrorNote(self.error),
                Tabs(
                    Tab("Tables", self.setup_tab()),
                    Tab("Settings", self.settings_tab()),
                    Tab("Sync status", self.sync_tab()),
                    value=self.tab, on_change=self.set_tab,
                ),
                self.setting_modal(),
                gap=24,
            )

    def setup_tab(self):
        return Column(
            Section(
                "Table setup",
                "Creates the 23 tables this Peg needs (owner only), skipping any "
                "that already exist.",
                Column(
                    Row(
                        Text(f"{len(self.found)} tables in this business",
                             variant="muted"),
                        Spacer(),
                        self.setup_button(),
                    ),
                    Text(self.create_note, tone="success",
                         visible=self.create_note != ""),
                    HelpNote("A table is created with its alias and its columns "
                             "once. Column changes are an update to a table that "
                             "already holds rows, which this page never does "
                             "silently."),
                    gap=16,
                ),
            ),
            Section(
                "Table inventory",
                "What this business holds right now.",
                Column(
                    *[self.inventory_line(alias) for alias in self.alias_list()],
                    gap=4,
                ),
            ),
            Section(
                "Synthetic development data",
                "Opt-in sample records for this development business only. "
                "They are labelled as demo data and never replace existing records.",
                self.demo_seed_panel(),
            ),
            gap=24,
        )

    def demo_seed_panel(self):
        if self.is_owner:
            return Column(
                SeedData(True),
                Row(
                    Text("Remove all synthetic (source=seed) demo rows while keeping real Safari OS records.",
                         variant="muted"),
                    Spacer(),
                    Button(
                        "Removing..." if self.cleaning_demo else "Remove demo data",
                        variant="outline-gray",
                        error=True,
                        disabled=self.cleaning_demo,
                        on_click=self.remove_demo_data,
                    ),
                    gap=12, align="center",
                ),
                Text(self.demo_clean_note, tone="success",
                     visible=self.demo_clean_note != ""),
                gap=16,
            )
        else:
            return HelpNote(
                "Only a business owner or admin can load or remove synthetic development data."
            )

    def setup_button(self):
        if self.creating:
            return Button("Creating...", disabled=True)
        else:
            return Button("Create the 23 tables", icon="database",
                          on_click=self.ensure_tables)

    def inventory_line(self, alias):
        if self.tables.get(alias, "") == "":
            return Row(
                Icon("x", size=16),
                Text(alias, variant="muted"),
                Spacer(),
                Text("not created", variant="muted"),
                gap=8, align="center",
            )
        else:
            return Row(
                Icon("check", size=16),
                Text(alias),
                Spacer(),
                Text("ready", tone="success"),
                gap=8, align="center",
            )

    def settings_tab(self):
        return Column(
            Section(
                "Operator settings",
                "Pricing and planner limits stored in the settings table.",
                Column(
                    *[self.setting_line(key)
                      for key in self.editable_setting_keys()],
                    gap=12,
                ),
            ),
            gap=24,
        )

    def setting_line(self, key):
        return Row(
            Expanded(
                Column(
                    Text(self.setting_label(key)),
                    Text(self.setting_value(key) or "not set", variant="muted"),
                    gap=4,
                ),
            ),
            Button("Edit", variant="outline-gray",
                   on_click=lambda: self.open_setting(key)),
            gap=16, align="center",
        )

    def setting_modal(self):
        return Modal(
            Column(
                Text(self.setting_label(self.setting_key), weight="semibold"),
                Input(TextInput(value=self.setting_draft,
                                on_change=self.set_setting_value),
                      label="Value",
                      hint="Stored as a string in the settings table"),
                Row(
                    Spacer(),
                    Button("Cancel", variant="outline-gray",
                           on_click=self.close_setting),
                    Button("Save", on_click=self.save_setting),
                    gap=8,
                ),
                gap=16,
            ),
            open=self.settings_open, on_close=self.close_setting,
            title="Setting",
        )

    def sync_tab(self):
        return Column(
            Section(
                "Bidirectional sync (Safari OS ↔ Workpeg)",
                "Real-time sync runs automatically in the background. Press Sync now to force "
                "a full check of all real Safari OS records and merge Workpeg edits back.",
                Column(
                    Text("Environment: " + self.env_label(), variant="muted"),
                    Text("Backend: " + (self.backend() or "not configured"),
                         variant="muted"),
                    Text(self.push_note, tone="success",
                         visible=self.push_note != ""),
                    Row(
                        Spacer(),
                        self.push_button(),
                    ),
                    gap=12,
                ),
            ),
            Section(
                "Sync status",
                "What the backend holds right now, and how many rows are pending pull into Workpeg.",
                Column(
                    ErrorNote(self.sync_error),
                    Row(
                        Text("Checked at " + (self.sync_at or "—"), variant="muted"),
                        Spacer(),
                        self.sync_button(),
                    ),
                    gap=16,
                ),
            ),
            self.sync_table(),
            self.inbound_section(),
            gap=24,
        )

    def inbound_section(self):
        # Hidden until a production backend exists: nothing can use the key before.
        if PROD_BACKEND_URL == "" or not self.is_owner:
            return Column()
        else:
            return Section(
                "Inbound access for the backend",
                "Lets the Cloudflare Worker add rows to the Intake table only. "
                "Staff apply each row from the Intake page.",
                Column(
                    Text(self.inbound_status, variant="muted"),
                    Row(
                        Spacer(),
                        Button("Allow backend writes", icon="key",
                               on_click=self.connect_inbound),
                    ),
                    gap=16,
                ),
            )

    def push_button(self):
        if self.pushing:
            return Button("Syncing...", disabled=True)
        else:
            return Button("Sync now (Safari OS ↔ Workpeg)", icon="refresh",
                          on_click=self.sync_with_backend)

    def sync_button(self):
        if self.syncing:
            return Button("Checking...", disabled=True)
        else:
            return Button("Check now", icon="refresh", on_click=self.check_sync)

    def sync_table(self):
        if len(self.sync_rows) == 0:
            return Text("Press 'Check now' to read /sync/status from the "
                        "backend.", variant="muted")
        else:
            return Table(
                TableHeader(
                    TableCell(title="Table"),
                    TableCell(title="Rows"),
                    TableCell(title="Pending"),
                    TableCell(title="Last sync"),
                    TableCell(title="Mode"),
                ),
                *[TableRow(
                    TableCell(Text(row.get("table", ""), weight="medium")),
                    TableCell(Text(f"{row.get('rows', 0)}"), align="end",
                              nowrap=True),
                    TableCell(Text(f"{row.get('pendingRows', 0)}"), align="end",
                              nowrap=True),
                    TableCell(Text(row.get("lastSyncAt", "") or "never",
                                   variant="muted")),
                    TableCell(Text(row.get("lastMode", "") or "—",
                                   variant="muted")),
                ) for row in self.sync_rows],
                sortable=True,
            )
