"""Admin: the tables, the demo data, the inbound keys, the settings and the sync
status. Everything the operator needs once, and then only to change a number.

Three things here are load-bearing and none of them may be "improved" back:

1. **The 22 table definitions are inline literals.** The compiler only inlines
   module-level constants that are a string, number or boolean; a module-level
   list or dict fails with `Unknown name in expression` (ADR 002). So the column
   dicts live in `table_definitions()` as literal dicts and nowhere else.
2. **Table creation is idempotent.** `ensure_tables()` reads the business's
   tables first, maps them by alias, and only creates the aliases it did not
   find. A second press changes nothing.
3. **The seed load upserts by `ref`.** `via.key = "ref"` addressing is refused on
   an ambiguous value, so a duplicate ref would break Workpeg AI. Every
   `seed_rows_*()` list is filtered against the refs already in the table.
"""
from workpeg.ui import ( App, Button, Column, Expanded, Icon, Input, Modal,
    Padding, Row, Spacer, State, Tab, Table, TableCell, TableHeader, TableRow,
    Tabs, Text, TextInput, copy, http, on_table_change, set_title, store,
    toast, workpeg,
)

from components import (
    ErrorNote, HelpNote, KeyPanel, LoadingState, PageHeader, Section,
)
from generated.seed import SeedData

LIMIT = 1000

# The table namespace every table of this Peg is created with (the Admin page's
# definitions). Scoping the read to it keeps another Peg's table of the same
# alias out of this business's list.
NAMESPACE = "safari-os"


class AdminPage(App):
    tables = State({})
    found = State([])
    setting_rows = State([])
    loading = State(True)
    error = State("")
    creating = State(False)
    created_count = State(0)
    create_note = State("")

    key_alias = State("trips")
    key_secret = State("")
    key_label = State("")
    key_list = State([])
    key_busy = State(False)
    key_error = State("")

    sync_rows = State([])
    sync_error = State("")
    sync_at = State("")
    syncing = State(False)
    pushing = State(False)
    push_note = State("")

    settings_open = State(False)
    setting_key = State("")
    setting_draft = State("")

    tab = State(0)

    async def on_mount(self):
        store.page_title = "Admin"
        set_title("Admin")
        on_table_change(self.changed)
        await self.load()

    async def changed(self, event):
        await self.load()

    async def load(self):
        try:
            self.found = await workpeg.get_tables(NAMESPACE)
            by_alias = {}
            for table in self.found:
                by_alias[table.get("alias", "")] = table["uuid"]
            self.tables = by_alias
            self.setting_rows = await self.setting_rows_now()
            self.error = ""
        except Exception as e:
            self.error = e.message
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

    # --- 22 tables ---------------------------------------------------------

    def table_definitions(self):
        return [
            {
                "name": "Locations",
                "alias": "locations",
                "namespace": "safari-os",
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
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
                "permission": "760",
                "columns": [
                    {"id": "ref", "name": "Ref", "type": "text", "position": 1, "required": True},
                    {"id": "created_at", "name": "Created at", "type": "datetime", "position": 2, "required": True},
                    {"id": "updated_at", "name": "Updated at", "type": "datetime", "position": 3, "required": True},
                    {"id": "source", "name": "Source", "type": "text", "position": 4, "required": True},
                    {"id": "key", "name": "Key", "type": "text", "position": 10, "required": True},
                    {"id": "value", "name": "Value", "type": "text", "position": 11, "required": True},
                ],
            },
        ]

    async def ensure_tables(self):
        if self.creating:
            return
        self.creating = True
        self.create_note = ""
        try:
            found = await workpeg.get_tables(NAMESPACE)
            by_alias = {}
            for table in found:
                by_alias[table.get("alias", "")] = table["uuid"]
            made = 0
            for spec in self.table_definitions():
                if spec["alias"] in by_alias:
                    pass
                else:
                    fresh = await workpeg.create_table(spec)
                    by_alias[spec["alias"]] = fresh["uuid"]
                    made = made + 1
            self.tables = by_alias
            self.found = found
            self.created_count = made
            if made == 0:
                self.create_note = ("All 22 tables are already here — nothing "
                                    "was created.")
            else:
                self.create_note = f"Created {made} table(s)."
            toast(self.create_note, kind="success")
            await self.load()
        except Exception as e:
            self.error = e.message
            toast(e.message, kind="danger")
        self.creating = False

    def alias_list(self):
        defs = self.table_definitions()
        names = []
        for spec in defs:
            names.append(spec["alias"])
        return names

    # --- inbound keys ------------------------------------------------------

    def set_key_alias(self, value):
        self.key_alias = value
        self.key_list = []

    async def mint_key(self):
        if self.key_busy:
            return
        if self.tables.get(self.key_alias, "") == "":
            self.key_error = ("That table does not exist yet. Run Table setup "
                              "first.")
            return
        self.key_busy = True
        self.key_error = ""
        try:
            made = await workpeg.create_inbound_key(
                self.tables.get(self.key_alias, ""),
                "backend-" + self.key_alias,
            )
            self.key_secret = made["key"]
            self.key_label = self.key_alias
            toast("Inbound key created — it is shown once", kind="success")
        except Exception as e:
            self.key_secret = ""
            self.key_error = self.scope_hint(e.message)
        self.key_busy = False

    def scope_hint(self, message):
        if message == "":
            return ("The platform refused to create the key. Workpeg must grant "
                    "the inbound scope to this business before keys can be "
                    "minted; the declaration in workpeg.json is only half of it.")
        return (message + " — if this is a 403, Workpeg has to grant the "
                "inbound scope to the business before keys can be minted.")

    async def list_keys(self):
        if self.tables.get(self.key_alias, "") == "":
            self.key_error = "That table does not exist yet."
            return
        try:
            self.key_list = await workpeg.get_inbound_keys(
                self.tables.get(self.key_alias, ""))
            self.key_error = ""
        except Exception as e:
            self.key_error = self.scope_hint(e.message)

    async def revoke_key(self, key_id, label):
        try:
            await workpeg.revoke_inbound_key(self.tables.get(self.key_alias, ""),
                                             key_id)
            toast(f"Key {label} revoked", kind="success")
            await self.list_keys()
        except Exception as e:
            self.key_error = e.message

    def hide_key(self):
        self.key_secret = ""

    def copy_key(self):
        copy(self.key_secret)
        toast("Key copied to the clipboard", kind="success")

    def inbound_choices(self):
        choices = []
        for alias in self.inbound_alias_list():
            choices.append({"value": alias, "label": alias})
        return choices

    def inbound_alias_list(self):
        return [
            "trips", "customers", "quotes", "bookings", "invoices",
            "payments", "channel_messages", "incidents", "agent_orders",
            "agent_logs", "trip_steps",
        ]

    # --- settings ----------------------------------------------------------

    def editable_setting_keys(self):
        return [
            "margin_pct", "tax_pct", "deposit_pct",
            "auto_apply_low_risk_orders", "max_driving_minutes_per_day",
            "early_trek_before",
        ]

    def setting_label(self, key):
        if key == "margin_pct":
            return "Margin (percent)"
        elif key == "tax_pct":
            return "Tax / VAT (percent)"
        elif key == "deposit_pct":
            return "Deposit (percent)"
        elif key == "auto_apply_low_risk_orders":
            return "Auto-apply low-risk agent orders"
        elif key == "max_driving_minutes_per_day":
            return "Max driving minutes per day"
        elif key == "early_trek_before":
            return "Early trek before"
        elif key == "backend_url":
            return "Backend URL"
        elif key == "sync_token":
            return "Sync token"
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
            toast("That setting is not in the table yet — load the demo data "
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
            toast("Setting saved", kind="success")
            self.settings_open = False
            await self.load()
        except Exception as e:
            toast(e.message, kind="danger")

    def now_iso(self):
        value = dates.from_epoch(clock.now(), "UTC")
        if value is None:
            return ""
        return value + ".000Z"

    # --- sync --------------------------------------------------------------

    def backend(self):
        return self.setting_value("backend_url")

    def token(self):
        return self.setting_value("sync_token")

    async def check_sync(self):
        if self.syncing:
            return
        if self.backend() == "":
            self.sync_error = ("No backend_url in the settings table yet. Set "
                               "it below, then check again.")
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
        if message == "":
            return ("The backend did not answer. Check that it is running, "
                    "that its URL is right, and that the sync token matches.")
        return message

    def row_for_sync(self, row):
        """One table row as the backend expects it: the `data` dict, without replica-only fields."""
        data = {}
        for key in row["data"]:
            if key != "sync_state":
                data[key] = row["data"][key]
        return data

    async def push_to_backend(self):
        """Push every Workpeg table to the backend read replica (option B, phase 1).

        One full snapshot per table, in alias order. The operator can repeat this any time; the
        backend replaces each replica table wholesale. Tables that do not exist yet are skipped.
        """
        if self.pushing or self.syncing:
            return
        if self.backend() == "":
            self.push_note = ""
            self.sync_error = ("No backend_url in the settings table yet. Set it in Settings, "
                               "then push again.")
            return
        if self.token() == "":
            self.push_note = ""
            self.sync_error = ("No sync_token in the settings table yet. It must match the "
                               "Worker SYNC_TOKEN secret.")
            return
        self.pushing = True
        self.push_note = ""
        self.sync_error = ""
        tables_pushed = 0
        rows_pushed = 0
        rows_rejected = 0
        try:
            for alias in self.alias_list():
                uuid = self.tables.get(alias, "")
                if uuid == "":
                    pass
                else:
                    peg_rows = await workpeg.get_rows(uuid, limit=LIMIT)
                    payload = []
                    for row in peg_rows:
                        payload.append(self.row_for_sync(row))
                    answer = await http.post(
                        self.backend() + "/sync/snapshot",
                        {"table": alias, "rows": payload},
                        auth=self.token(),
                    )
                    tables_pushed = tables_pushed + 1
                    rows_pushed = rows_pushed + answer.get("count", len(payload))
                    rows_rejected = rows_rejected + answer.get("rejected", 0)
            self.push_note = (
                f"Pushed {tables_pushed} table(s), {rows_pushed} row(s) accepted"
                + (f", {rows_rejected} rejected" if rows_rejected > 0 else "")
                + "."
            )
            toast("Read replica updated", kind="success")
            await self.check_sync()
        except Exception as e:
            self.sync_error = self.readable(e.message)
            toast(self.sync_error, kind="danger")
        self.pushing = False

    # --- render ------------------------------------------------------------

    def build(self):
        return Padding(
            Column(
                PageHeader(
                    "Admin",
                    "Tables, demo data, inbound keys, settings and sync.",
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
                    Tab("Tables and demo data", self.setup_tab()),
                    Tab("Inbound keys", self.keys_tab()),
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
                "Creates the 22 tables this Peg needs, skipping any that already "
                "exist. Running it twice changes nothing.",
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
                "Demo data",
                "Loads the Rwanda demo dataset from seed-data: 10 locations, 22 "
                "route prices, 8 trips, 64 steps, invoices, payments, incidents "
                "and agent logs. Every row is matched by its ref, so a second "
                "load adds only what is missing.",
                SeedData(),
            ),
            Section(
                "Table inventory",
                "What this business holds right now.",
                Column(
                    *[self.inventory_line(alias) for alias in self.alias_list()],
                    gap=4,
                ),
            ),
            gap=24,
        )

    def setup_button(self):
        if self.creating:
            return Button("Creating...", disabled=True)
        else:
            return Button("Create the 22 tables", icon="database",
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

    def keys_tab(self):
        return Column(
            Section(
                "Inbound keys",
                "A write-only key lets the backend ADD rows to one table, and do "
                "nothing else. Eleven tables need one; the backend keeps them in "
                "its secret store.",
                Column(
                    ErrorNote(self.key_error),
                    Row(
                        Input(
                            TextInput(value=self.key_alias,
                                      on_change=self.set_key_alias),
                            label="Table alias",
                            hint="trips, bookings, invoices…",
                        ),
                        Spacer(),
                        self.mint_button(),
                        Button("List keys", variant="outline-gray",
                               icon="list", on_click=self.list_keys),
                        gap=8, align="end",
                    ),
                    HelpNote("Minting a key needs the inbound scope, declared "
                             "once in workpeg.json and granted to this business "
                             "by Workpeg. Without the grant the platform answers "
                             "403 and no key exists."),
                    gap=16,
                ),
            ),
            self.key_panel(),
            Section(
                "The eleven tables that need a key",
                "One per table the backend writes into. Workpeg allows at most 20 "
                "keys on a table.",
                Column(
                    *[self.key_line(alias) for alias in self.inbound_alias_list()],
                    gap=8,
                ),
            ),
            Section(
                "Existing keys for this table",
                "A key's secret is never shown again — only its name, its dates "
                "and its use count.",
                Column(
                    *[self.key_row(row) for row in self.key_list],
                    Text("Press 'List keys' to read them.", variant="muted",
                         visible=len(self.key_list) == 0),
                    gap=8,
                ),
            ),
            gap=24,
        )

    def mint_button(self):
        if self.key_busy:
            return Button("Minting...", disabled=True)
        else:
            return Button("Create key", icon="key", on_click=self.mint_key)

    def key_panel(self):
        if self.key_secret == "":
            return HelpNote("A key is shown once, right here, the moment it is "
                            "created. Nothing in this page keeps it afterwards.")
        else:
            return KeyPanel(self.key_label, self.key_secret,
                            self.hide_key, self.copy_key)

    def key_line(self, alias):
        if self.tables.get(alias, "") == "":
            return Row(
                Icon("x", size=16),
                Text(alias),
                Spacer(),
                Text("no table yet", variant="muted"),
                gap=8, align="center",
            )
        else:
            return Row(
                Icon("key", size=16),
                Text(alias),
                Spacer(),
                Button("Mint", variant="ghost-gray",
                       on_click=lambda: self.mint_for(alias)),
                gap=8, align="center",
            )

    def mint_for(self, alias):
        self.key_alias = alias
        self.key_list = []

    def key_row(self, row):
        return Row(
            Icon("key", size=16),
            Expanded(
                Column(
                    Text(row.get("name", "")),
                    Text("Created " + row.get("created_at", "")[:10]
                         + " · used " + f"{row.get('uses', 0)}" + " time(s)",
                         variant="caption"),
                    gap=4,
                ),
            ),
            Button("Revoke", variant="ghost-gray", error=True,
                   on_click=lambda: self.revoke_key(row.get("id", ""),
                                                    row.get("name", ""))),
            gap=16, align="center",
        )

    def settings_tab(self):
        return Column(
            Section(
                "Operator settings",
                "The numbers the quote uses, and the two addresses the Peg talks "
                "to. Stored in the settings table, so nothing here is compiled "
                "into the page.",
                Column(
                    *[self.setting_line(key)
                      for key in self.editable_setting_keys()],
                    gap=12,
                ),
            ),
            Section(
                "Backend connection",
                "The Peg calls the Hono backend with these two values. The token "
                "is compared against the Worker's SYNC_TOKEN secret.",
                Column(
                    self.setting_line("backend_url"),
                    self.setting_line("sync_token"),
                    gap=12,
                ),
            ),
            Section(
                "Demo commands",
                "Three questions the operator assistant answers from these "
                "tables. Open Workpeg AI and pick a skill, or type them.",
                Column(
                    Row(Icon("message-circle", size=16),
                        Text("who is free tomorrow?"), gap=8, align="center"),
                    Row(Icon("message-circle", size=16),
                        Text("remind unpaid invoices"), gap=8, align="center"),
                    Row(Icon("message-circle", size=16),
                        Text("weekly report"), gap=8, align="center"),
                    gap=8,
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
                "Push to backend",
                "Send a full snapshot of every Workpeg table to the backend read "
                "replica. Use this after loading demo data, or whenever the Peg "
                "changed and the agents should see it.",
                Column(
                    HelpNote("This is the honest first version of option-B sync: "
                             "the operator pushes when they choose. Automatic "
                             "on_table_change deltas can come later."),
                    Text(self.push_note, tone="success",
                         visible=self.push_note != ""),
                    Row(
                        Spacer(),
                        self.push_button(),
                    ),
                    gap=16,
                ),
            ),
            Section(
                "Sync status",
                "What the backend's read copy holds, and when each table last "
                "reached it.",
                Column(
                    ErrorNote(self.sync_error),
                    Row(
                        Text("Backend: " + (self.backend() or "not configured"),
                             variant="muted"),
                        Spacer(),
                        self.sync_button(),
                    ),
                    Text("Checked at " + self.sync_at, variant="caption",
                         visible=self.sync_at != ""),
                    gap=16,
                ),
            ),
            self.sync_table(),
            gap=24,
        )

    def push_button(self):
        if self.pushing:
            return Button("Pushing...", disabled=True)
        else:
            return Button("Push to backend", icon="upload",
                          on_click=self.push_to_backend)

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
                    TableCell(title="Last sync"),
                    TableCell(title="Mode"),
                ),
                *[TableRow(
                    TableCell(Text(row.get("table", ""), weight="medium")),
                    TableCell(Text(f"{row.get('rows', 0)}"), align="end",
                              nowrap=True),
                    TableCell(Text(row.get("lastSyncAt", "") or "never",
                                   variant="muted")),
                    TableCell(Text(row.get("lastMode", "") or "—",
                                   variant="muted")),
                ) for row in self.sync_rows],
                sortable=True,
            )
