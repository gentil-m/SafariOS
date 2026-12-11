"""Reusable pieces every page draws its states with.

A group of widgets used twice becomes a Component here, so a page never copies
a style dict. Each one is built from the SDK's own widgets, variants and tokens:
change the look by changing a variant, not by adding style=.

The compiler's Python subset forbids module-level lists, dicts and functions
(ADR 002), so every reusable piece below is a class rather than a helper: a
class's methods are compiled to JavaScript, a module-level function is not.

Money rule (ADR 001): every `*_usd` column stores an INTEGER NUMBER OF US CENTS.
`MoneyText` is the only place that divides by 100 for display, and `RowEditor`
and `NewRecord` are the only places that multiply back.
"""
from workpeg.ui import (
    Component, State, Center, Column, Row, Container, Divider, Expanded,
    Icon, Input, Spacer, Spinner, Tag, Text, TextInput, TextArea, Select,
    Switch, Button, SizedBox, clock, toast, workpeg, dates, http, location,
)
DEV_BACKEND_URL = "http://127.0.0.1:8787"
DEV_SYNC_TOKEN = "dev-local"
PROD_BACKEND_URL = ""
PROD_SYNC_TOKEN = ""


class PageHeader(Component):
    """A page's title, one line under it, and its single action."""

    def __init__(self, title, subtitle, action):
        self.title = title
        self.subtitle = subtitle
        self.action = action

    def build(self):
        return Row(
            Expanded(
                Column(
                    Text(self.title, variant="heading"),
                    Text(self.subtitle, variant="muted"),
                    gap=4,
                ),
            ),
            self.action,
            align="center", gap=16,
        )


class LoadingState(Component):
    """While a page waits for its first answer."""

    def __init__(self, label):
        self.label = label

    def build(self):
        return Center(
            Column(
                Spinner(size=24),
                Text(self.label, variant="muted"),
                gap=16, align="center",
            ),
        )


class EmptyState(Component):
    """Nothing here yet: an icon, a line, a hint and one action."""

    def __init__(self, icon, title, detail, action):
        self.icon = icon
        self.title = title
        self.detail = detail
        self.action = action

    def build(self):
        return Container(
            Column(
                Icon(self.icon, size=32),
                Text(self.title, weight="semibold"),
                Text(self.detail, variant="muted"),
                self.action,
                gap=8, align="center",
            ),
            variant="card", padding=40,
        )


class ErrorState(Component):
    """A read failed: say what the server said and offer a way on."""

    def __init__(self, message, action):
        self.message = message
        self.action = action

    def build(self):
        return Container(
            Column(
                Icon("alert-triangle", size=32),
                Text("Something went wrong", weight="semibold"),
                Text(self.message, tone="danger"),
                self.action,
                gap=8, align="center",
            ),
            variant="card", padding=40,
        )


class ErrorNote(Component):
    """An error shown beside content that still rendered, not instead of it."""

    def __init__(self, message):
        self.message = message

    def build(self):
        return Container(
            Row(
                Icon("alert-triangle", size=16),
                Expanded(Text(self.message, tone="danger")),
                gap=8, align="center",
            ),
            variant="card", padding=16,
            visible=self.message != "",
        )


class MoneyText(Component):
    """Integer US cents -> "$1,234.00" (ADR 001: the tables store cents).

    Grouping is written out by hand because the Peg subset has no Intl access,
    and the operator reads dollars on every page. A negative amount keeps a
    leading minus so a credit is never mistaken for a charge.
    """

    def __init__(self, cents, tone="default"):
        self.cents = cents
        self.tone = tone

    def money(self, cents):
        total = int(cents)
        sign = ""
        if total < 0:
            sign = "-"
            total = 0 - total
        dollars = total // 100
        rest = total % 100
        rest_text = f"0{rest}" if rest < 10 else f"{rest}"
        groups = []
        for i in range(4):
            groups.insert(0, dollars % 1000)
            dollars = dollars // 1000
        texts = []
        started = False
        for group in groups:
            if started:
                if group < 10:
                    texts.append(f"00{group}")
                elif group < 100:
                    texts.append(f"0{group}")
                else:
                    texts.append(f"{group}")
            elif group > 0:
                texts.append(f"{group}")
                started = True
        if len(texts) == 0:
            texts.append("0")
        return sign + "$" + ",".join(texts) + "." + rest_text

    def build(self):
        if self.tone == "danger":
            return Text(self.money(self.cents), tone="danger")
        elif self.tone == "success":
            return Text(self.money(self.cents), tone="success")
        elif self.tone == "warning":
            return Text(self.money(self.cents), tone="warning")
        elif self.tone == "muted":
            return Text(self.money(self.cents), variant="muted")
        else:
            return Text(self.money(self.cents))


class BudgetValue(Component):
    """A budget that may be unset, shown as money or as "Not set"."""

    def __init__(self, cents):
        self.cents = cents

    def build(self):
        if self.cents is None:
            return Text("Not set", variant="muted")
        else:
            return MoneyText(self.cents)


class DateText(Component):
    """An ISO date or datetime -> "Dec 5, 2026"; empty reads as an em dash.

    A `YYYY-MM-DD` date is formatted as it is; an ISO 8601 UTC datetime is
    truncated to its date first, because that is what an operator reads.
    """

    def __init__(self, value, style="medium"):
        self.value = value
        self.style = style

    def build(self):
        if self.value is None:
            return Text("—", variant="muted")
        elif self.value == "":
            return Text("—", variant="muted")
        elif len(self.value) < 10:
            return Text(self.value, variant="muted")
        elif self.style == "short":
            return Text(dates.format(self.value[:10], "short"))
        elif self.style == "long":
            return Text(dates.format(self.value[:10], "long"))
        else:
            return Text(dates.format(self.value[:10], "medium"))


class TimeText(Component):
    """An ISO 8601 UTC datetime -> "13:20 CAT" (Africa/Kigali, UTC+2).

    Workpeg stores UTC; the operator thinks in Kigali clock time (prompt.md §18).
    """

    def __init__(self, value):
        self.value = value

    def build(self):
        if self.value is None:
            return Text("—", variant="muted")
        elif len(self.value) < 16:
            return Text(self.value, variant="muted")
        else:
            return Text(self.clock_text(self.value))

    def clock_text(self, value):
        stamp = dates.from_epoch(dates.to_epoch(value[:19], "UTC"),
                                 "Africa/Kigali")
        if stamp is None:
            return "—"
        return f"{stamp[11:16]} CAT"


class WhenText(Component):
    """An ISO 8601 UTC datetime -> "Dec 5, 2026 · 13:20 CAT"."""

    def __init__(self, value):
        self.value = value

    def build(self):
        if self.value is None:
            return Text("—", variant="muted")
        elif self.value == "":
            return Text("—", variant="muted")
        elif len(self.value) < 16:
            return Text(self.value, variant="muted")
        else:
            return Text(self.full(self.value))

    def full(self, value):
        stamp = dates.from_epoch(dates.to_epoch(value[:19], "UTC"),
                                 "Africa/Kigali")
        if stamp is None:
            return "—"
        return dates.format(stamp[:10], "medium") + " · " + stamp[11:16] + " CAT"


class StatusTag(Component):
    """A row status as a toned Tag.

    Tag(tone=) takes a literal, so each status is its own branch; an unknown
    value falls through to a neutral tag rather than guessing a colour.
    """

    def __init__(self, status):
        self.status = status

    def build(self):
        if self.status == "confirmed" or self.status == "paid":
            return Tag(self.status, tone="success", dot=True)
        elif self.status == "succeeded" or self.status == "applied":
            return Tag(self.status, tone="success", dot=True)
        elif self.status == "available" or self.status == "resolved":
            return Tag(self.status, tone="success", dot=True)
        elif self.status == "in_progress" or self.status == "sent":
            return Tag(self.status, tone="info", dot=True)
        elif self.status == "quoted" or self.status == "held":
            return Tag(self.status, tone="info", dot=True)
        elif self.status == "accepted" or self.status == "approved":
            return Tag(self.status, tone="accent", dot=True)
        elif self.status == "on_trip" or self.status == "done":
            return Tag(self.status, tone="accent", dot=True)
        elif self.status == "overdue" or self.status == "failed":
            return Tag(self.status, tone="critical", dot=True)
        elif self.status == "broken" or self.status == "needs_operator":
            return Tag(self.status, tone="critical", dot=True)
        elif self.status == "maintenance" or self.status == "off_duty":
            return Tag(self.status, tone="warning", dot=True)
        elif self.status == "pending" or self.status == "open":
            return Tag(self.status, tone="warning", dot=True)
        elif self.status == "draft" or self.status == "planned":
            return Tag(self.status, tone="neutral")
        else:
            return Tag(self.status, tone="neutral")


class LogStatusTag(Component):
    """An agent log entry's outcome, toned like every other status."""

    def __init__(self, status):
        self.status = status

    def build(self):
        if self.status == "ok":
            return Tag("ok", tone="success", dot=True)
        elif self.status == "timeout":
            return Tag("timeout", tone="warning", dot=True)
        elif self.status == "error":
            return Tag("error", tone="critical", dot=True)
        else:
            return Tag(self.status, tone="neutral")


class DriveTime(Component):
    """A route's drive time, flagged when it is over the daily driving budget.

    The itinerary validator refuses a day over `max_driving_minutes_per_day`, so
    a route that alone exceeds it can never be planned — worth seeing here, in
    the pricing table, rather than at validation time.
    """

    def __init__(self, minutes, limit):
        self.minutes = minutes
        self.limit = limit

    def build(self):
        if self.minutes > self.limit:
            return Row(
                Text(f"{self.minutes} min"),
                Tag("long", tone="warning", dot=True),
                gap=8, align="center",
            )
        else:
            return Text(f"{self.minutes} min")


class RouteFlag(Component):
    """A route price's state: sold, on request, or retired."""

    def __init__(self, actif, on_quote):
        self.actif = actif
        self.on_quote = on_quote

    def build(self):
        if not self.actif:
            return Tag("not sold", tone="neutral", dot=True)
        elif self.on_quote:
            return Tag("on request", tone="warning", dot=True)
        else:
            return Tag("sold", tone="success", dot=True)


class ToneDot(Component):
    """A small status dot plus the word, for a conflict line."""

    def __init__(self, tone, label):
        self.tone = tone
        self.label = label

    def build(self):
        if self.tone == "bad":
            return Tag(self.label, tone="critical", dot=True)
        elif self.tone == "warn":
            return Tag(self.label, tone="warning", dot=True)
        else:
            return Tag(self.label, tone="success", dot=True)


class Stat(Component):
    """One key figure: an icon, a label, a big value, one line under it."""

    def __init__(self, label, value, detail, icon):
        self.label = label
        self.value = value
        self.detail = detail
        self.icon = icon

    def build(self):
        return Container(
            Column(
                Row(Icon(self.icon, size=16),
                    Text(self.label, variant="muted"), gap=8, align="center"),
                Text(self.value, variant="heading"),
                Text(self.detail, variant="caption"),
                gap=8,
            ),
            variant="card", padding=24,
        )


class MoneyStat(Component):
    """A key figure whose value is money: the same card, formatted from cents."""

    def __init__(self, label, cents, detail, icon):
        self.label = label
        self.cents = cents
        self.detail = detail
        self.icon = icon

    def build(self):
        return Container(
            Column(
                Row(Icon(self.icon, size=16),
                    Text(self.label, variant="muted"), gap=8, align="center"),
                MoneyText(self.cents),
                Text(self.detail, variant="caption"),
                gap=8,
            ),
            variant="card", padding=24,
        )


class Section(Component):
    """A titled card holding one group of fields, rows or controls."""

    def __init__(self, title, detail, body):
        self.title = title
        self.detail = detail
        self.body = body

    def build(self):
        return Container(
            Column(
                Text(self.title, weight="semibold"),
                Text(self.detail, variant="muted", visible=self.detail != ""),
                Divider(),
                self.body,
                gap=16,
            ),
            variant="card", padding=24,
        )


class FieldLine(Component):
    """One label/value pair, for a profile or a detail panel."""

    def __init__(self, label, value):
        self.label = label
        self.value = value

    def build(self):
        return Row(
            SizedBox(Text(self.label, variant="muted"), width=180),
            Expanded(Text(self.value)),
            gap=16, align="start",
        )


class HelpNote(Component):
    """One muted paragraph of operator guidance, kept inside the design."""

    def __init__(self, text):
        self.text = text

    def build(self):
        return Row(
            Icon("info-circle", size=16),
            Expanded(Text(self.text, variant="muted")),
            gap=8, align="start",
        )


class RowEditor(Component):
    """The read-modify-write editor. Every update in this Peg goes through it.

    `workpeg.update_row` REPLACES the whole `data` payload (prompt.md §7), so an
    edit that sends only the touched columns wipes every other one. This
    Component therefore starts from a full copy of the row's own `data` and only
    overlays the edited values — the only safe shape.

    The page does the READ half, once, when it opens the editor:

        draft = {}
        for key in row["data"]:
            draft[key] = row["data"][key]
        self.draft = draft
        self.row_id = row["id"]
        self.editing = True

    `fields` is a list of literal dicts the page declares in its own method:
    {name, label, kind}, where kind is one of text, longtext, number, money,
    percent, date, boolean, choice. A choice also carries `choices`.
    """

    saving = State(False)
    error = State("")

    def __init__(self, table, row_id, draft, fields, on_done, alias=""):
        self.table = table
        self.row_id = row_id
        self.draft = draft
        self.fields = fields
        self.on_done = on_done
        self.alias = alias

    def is_dev_host(self):
        host = location.hostname
        return "dev.workpeg.com" in host or host == "localhost" or host == "127.0.0.1"

    def resolved_backend(self):
        if self.is_dev_host():
            return DEV_BACKEND_URL.rstrip("/")
        return PROD_BACKEND_URL.rstrip("/")

    def resolved_token(self):
        if self.is_dev_host():
            return DEV_SYNC_TOKEN
        return PROD_SYNC_TOKEN

    def stamp_now(self):
        value = dates.from_epoch(clock.now(), "UTC")
        if value is None:
            return ""
        return value + ".000Z"

    async def push_delta_if_ready(self, data):
        base = self.resolved_backend()
        token = self.resolved_token()
        if self.alias == "" or base == "" or token == "":
            return
        try:
            await http.post(
                base + "/sync/delta",
                {"table": self.alias, "op": "upsert", "row": data},
                auth=token,
            )
        except Exception:
            pass

    def set_value(self, name, value):
        self.draft[name] = value

    def as_number(self, raw):
        value = float(raw)
        if value != value:
            return 0
        return int(value)

    def as_cents(self, raw):
        value = float(raw)
        if value != value:
            return 0
        return int(round(value * 100))

    def money_raw(self, cents):
        total = int(cents)
        dollars = total // 100
        rest = total % 100
        if rest < 10:
            return f"{dollars}.0{rest}"
        return f"{dollars}.{rest}"

    async def commit(self):
        if self.saving:
            return
        self.saving = True
        self.error = ""
        # Every column the row already holds, then the edited ones: update_row
        # replaces `data` whole, it never merges.
        data = {}
        for key in self.draft:
            data[key] = self.draft[key]
        now = self.stamp_now()
        if now != "":
            data["updated_at"] = now
        try:
            await workpeg.update_row(self.table, self.row_id, {"data": data})
            await self.push_delta_if_ready(data)
            toast("Saved", kind="success")
            self.on_done()
        except Exception:
            self.error = "Could not save this record. Check your access and try again."
        self.saving = False

    def editor_for(self, field):
        if field["kind"] == "money":
            return Input(
                TextInput(
                    value=self.money_raw(self.draft.get(field["name"], 0)),
                    on_change=lambda v: self.set_value(
                        field["name"], self.as_cents(v)),
                ),
                label=field["label"], hint="US dollars — stored as cents",
            )
        elif field["kind"] == "percent":
            return Input(
                TextInput(
                    value=f"{self.draft.get(field['name'], field.get('default', 0))}",
                    on_change=lambda v: self.set_value(
                        field["name"], self.as_number(v)),
                ),
                label=field["label"], hint="Percent points, e.g. 15",
            )
        elif field["kind"] == "number":
            return Input(
                TextInput(
                    value=f"{self.draft.get(field['name'], 0)}",
                    on_change=lambda v: self.set_value(
                        field["name"], self.as_number(v)),
                ),
                label=field["label"],
            )
        elif field["kind"] == "longtext":
            return Input(
                TextArea(
                    value=self.draft.get(field["name"], ""), rows=4,
                    on_change=lambda v: self.set_value(field["name"], v),
                ),
                label=field["label"],
            )
        elif field["kind"] == "date":
            return Input(
                TextInput(
                    value=self.draft.get(field["name"], None) or "",
                    on_change=lambda v: self.set_value(field["name"], v),
                ),
                label=field["label"], hint="YYYY-MM-DD",
            )
        elif field["kind"] == "boolean":
            return Switch(
                checked=self.draft.get(field["name"], False),
                on_change=lambda v: self.set_value(field["name"], v),
                label=field["label"],
            )
        elif field["kind"] == "choice":
            return Select(
                options=field["choices"],
                value=self.draft.get(field["name"], ""),
                on_change=lambda v: self.set_value(field["name"], v),
                label=field["label"],
            )
        else:
            return Input(
                TextInput(
                    value=self.draft.get(field["name"], ""),
                    on_change=lambda v: self.set_value(field["name"], v),
                ),
                label=field["label"],
            )

    def build(self):
        return Column(
            *[self.editor_for(field) for field in self.fields],
            ErrorNote(self.error),
            Row(Spacer(), self.button()),
            gap=16,
        )

    def button(self):
        if self.saving:
            return Button("Saving...", disabled=True)
        else:
            return Button("Save", on_click=self.commit)


class NewRecord(Component):
    """Create one row from a blank form, with a valid ref and timestamps.

    `ref` is ours, not Workpeg's (prompt.md §4 correlation IDs): every cross-table
    link uses it, and `via.key` addressing refuses an ambiguous value, so the
    generator below keeps the prefix plus 26 Crockford base32 characters that the
    shared contract's pattern accepts (<prefix>_<26 chars>).

    `fields` uses the same literal shape as RowEditor's. Creation only needs the
    columns the operator filled; Workpeg keeps the rest absent.
    """

    saving = State(False)
    error = State("")
    counter = State(0)

    def __init__(self, table, prefix, fields, on_done, alias=""):
        self.table = table
        self.prefix = prefix
        self.fields = fields
        self.on_done = on_done
        self.alias = alias
        self.draft = {}

    def is_dev_host(self):
        host = location.hostname
        return "dev.workpeg.com" in host or host == "localhost" or host == "127.0.0.1"

    def resolved_backend(self):
        if self.is_dev_host():
            return DEV_BACKEND_URL.rstrip("/")
        return PROD_BACKEND_URL.rstrip("/")

    def resolved_token(self):
        if self.is_dev_host():
            return DEV_SYNC_TOKEN
        return PROD_SYNC_TOKEN

    async def push_delta_if_ready(self, data):
        base = self.resolved_backend()
        token = self.resolved_token()
        if self.alias == "" or base == "" or token == "":
            return
        try:
            await http.post(
                base + "/sync/delta",
                {"table": self.alias, "op": "upsert", "row": data},
                auth=token,
            )
        except Exception:
            pass

    def default_of(self, field):
        """The value a required column gets when the operator leaves it alone.

        Workpeg rejects a row missing a required column, and a create has no
        existing row to copy from, so every declared field is written with its
        kind's neutral value unless the operator changed it.
        """
        if field["kind"] == "boolean":
            return field.get("default", False)
        elif field["kind"] == "choice":
            return field.get("default", "")
        elif field["kind"] == "number":
            return field.get("default", 1)
        elif field["kind"] == "percent":
            return field.get("default", 0)
        elif field["kind"] == "money":
            return field.get("default", 0)
        else:
            return field.get("default", "")

    def set_value(self, name, value):
        self.draft[name] = value

    def as_number(self, raw):
        value = float(raw)
        if value != value:
            return 0
        return int(value)

    def as_cents(self, raw):
        value = float(raw)
        if value != value:
            return 0
        return int(round(value * 100))

    def money_text(self, cents):
        total = int(cents)
        dollars = total // 100
        rest = total % 100
        if rest < 10:
            return f"{dollars}.0{rest}"
        return f"{dollars}.{rest}"

    def new_ref(self):
        """A `<prefix>_<26 Crockford base32 chars>` ref, ULID-shaped.

        The first ten characters carry the millisecond clock (the way a ULID
        does), so refs sort by creation, and the last sixteen mix the clock with
        a counter so two refs made in the same millisecond still differ. The
        shape is what `shared/src/schema/common.ts` accepts, and uniqueness is
        what `via.key = "ref"` needs — an ambiguous value is refused.
        """
        alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
        stamp = ""
        value = clock.now()
        for i in range(10):
            stamp = alphabet[value % 32] + stamp
            value = value // 32
        tail = ""
        mixed = clock.now() + self.counter * 7919
        for i in range(16):
            tail = alphabet[mixed % 32] + tail
            mixed = mixed // 32 + i
        return self.prefix + "_" + stamp + tail

    def stamp(self):
        """Now, as the ISO 8601 UTC string a `datetime` column wants."""
        value = dates.from_epoch(clock.now(), "UTC")
        if value is None:
            return ""
        return value + ".000Z"

    async def commit(self):
        if self.saving:
            return
        self.saving = True
        self.error = ""
        now = self.stamp()
        self.counter = self.counter + 1
        data = {}
        data["ref"] = self.new_ref()
        data["created_at"] = now
        data["updated_at"] = now
        data["source"] = "operator"
        for field in self.fields:
            data[field["name"]] = self.default_of(field)
        for key in self.draft:
            data[key] = self.draft[key]
        try:
            await workpeg.add_row(self.table, {
                "data": data,
                "position": clock.now(),
            })
            await self.push_delta_if_ready(data)
            toast("Created", kind="success")
            self.draft = {}
            self.on_done()
        except Exception:
            self.error = "Could not create this record. Check your access and try again."
        self.saving = False

    def editor_for(self, field):
        if field["kind"] == "money":
            return Input(
                TextInput(
                    value=self.money_text(self.draft.get(field["name"], 0)),
                    on_change=lambda v: self.set_value(
                        field["name"], self.as_cents(v)),
                ),
                label=field["label"], hint="US dollars — stored as cents",
            )
        elif field["kind"] == "percent":
            return Input(
                TextInput(
                    value=f"{self.draft.get(field['name'], field.get('default', 0))}",
                    on_change=lambda v: self.set_value(
                        field["name"], self.as_number(v)),
                ),
                label=field["label"], hint="Percent points, e.g. 15",
            )
        elif field["kind"] == "number":
            return Input(
                TextInput(
                    value=f"{self.draft.get(field['name'], field.get('default', 1))}",
                    on_change=lambda v: self.set_value(
                        field["name"], self.as_number(v)),
                ),
                label=field["label"],
            )
        elif field["kind"] == "longtext":
            return Input(
                TextArea(
                    value=self.draft.get(field["name"], ""), rows=4,
                    on_change=lambda v: self.set_value(field["name"], v),
                ),
                label=field["label"],
            )
        elif field["kind"] == "date":
            return Input(
                TextInput(
                    value=self.draft.get(field["name"], ""),
                    on_change=lambda v: self.set_value(field["name"], v),
                ),
                label=field["label"], hint="YYYY-MM-DD",
            )
        elif field["kind"] == "boolean":
            return Switch(
                checked=self.draft.get(field["name"], False),
                on_change=lambda v: self.set_value(field["name"], v),
                label=field["label"],
            )
        elif field["kind"] == "choice":
            return Select(
                options=field["choices"],
                value=self.draft.get(field["name"], ""),
                on_change=lambda v: self.set_value(field["name"], v),
                label=field["label"],
            )
        else:
            return Input(
                TextInput(
                    value=self.draft.get(field["name"], ""),
                    on_change=lambda v: self.set_value(field["name"], v),
                ),
                label=field["label"],
            )

    def build(self):
        return Column(
            *[self.editor_for(field) for field in self.fields],
            ErrorNote(self.error),
            Row(Spacer(), self.button()),
            gap=16,
        )

    def button(self):
        if self.saving:
            return Button("Creating...", disabled=True)
        else:
            return Button("Create", on_click=self.commit)
