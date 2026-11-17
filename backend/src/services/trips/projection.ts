/**
 * Trip view projection.
 *
 * `GET /api/trips/:ref` and `GET /api/trips/:ref/today` return projections, not table rows
 * (prompt.md §11). Building them is pure logic over replica rows, so it lives here rather than in
 * a route handler: given the same rows it always produces the same `TripView`.
 *
 * Field names follow the API (camelCase), money stays in integer cents, and a missing optional
 * table row degrades to an empty list or `null` — a projection never throws because a demo row
 * is incomplete.
 */
import {
  type AccommodationRow,
  type ActivityRow,
  type BookingRow,
  type Cents,
  type ContactsView,
  type DriverRow,
  type GuideRow,
  type IncidentRow,
  type Itinerary,
  itinerarySchema,
  parseItinerary,
  type QuoteLine,
  type QuoteRow,
  type QuoteUnavailableReason,
  type QuoteView,
  type StepKind,
  type TrajetRow,
  type TripBookingView,
  type TripIncidentView,
  type TripRow,
  type TripStepRow,
  type TripStepView,
  type TripView,
  type UnroutableRoute,
} from '@safarios/shared';

/** The rows a trip view is built from. Every list may be empty. */
export interface TripProjectionInput {
  readonly trip: TripRow;
  readonly steps: readonly TripStepRow[];
  readonly quotes: readonly QuoteRow[];
  readonly bookings: readonly BookingRow[];
  readonly incidents: readonly IncidentRow[];
  readonly trajets: readonly TrajetRow[];
  readonly activities: readonly ActivityRow[];
  readonly accommodations: readonly AccommodationRow[];
  readonly drivers: readonly DriverRow[];
  readonly guides: readonly GuideRow[];
  /** Operator contact block; from `settings` when the operator filled it in. */
  readonly operator: {
    readonly name: string;
    readonly phone: string | null;
    readonly email: string | null;
  };
}

/** Parses `itinerary_json` defensively; `null` when absent or invalid. */
export function readItinerary(raw: string | null): Itinerary | null {
  if (raw === null || raw.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    const result = itinerarySchema.safeParse(parsed);
    return result.success ? parseItinerary(result.data) : null;
  } catch {
    return null;
  }
}

function parseJsonArray(raw: string | null): unknown[] {
  if (raw === null || raw.trim() === '') return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function isQuoteLine(value: unknown): value is QuoteLine {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<QuoteLine>;
  return (
    typeof candidate.kind === 'string' &&
    typeof candidate.label === 'string' &&
    typeof candidate.partnerCostCents === 'number'
  );
}

/**
 * Projects one `quotes` row into the API shape. `tourist_notes_json` and `lines_json` are
 * stringified in the table (§7), so they are parsed here — and a corrupt value yields empty
 * lists rather than a 500.
 */
export function toQuoteView(quote: QuoteRow): QuoteView {
  const lines = parseJsonArray(quote.lines_json)
    .filter(isQuoteLine)
    .map((line) => ({
      kind: line.kind,
      label: line.label,
      partnerCostCents: line.partnerCostCents,
      detail: line.detail,
      touristNotes: [...line.touristNotes],
      ...(line.day === undefined ? {} : { day: line.day }),
    }));
  const notes = parseJsonArray(quote.tourist_notes_json).filter(
    (note): note is string => typeof note === 'string',
  );
  return {
    quoteRef: quote.ref,
    version: quote.version,
    status: quote.status,
    currency: 'USD',
    subtotalCents: quote.subtotal_usd as Cents,
    marginCents: quote.margin_usd as Cents,
    taxCents: quote.tax_usd as Cents,
    totalCents: quote.total_usd as Cents,
    depositCents: quote.deposit_usd as Cents,
    lines,
    touristNotes: notes,
    explanation: quote.explanation,
  };
}

/** The newest non-superseded quote of a trip (`current_quote_ref` wins when it resolves). */
export function selectQuote(trip: TripRow, quotes: readonly QuoteRow[]): QuoteRow | null {
  if (trip.current_quote_ref !== null) {
    const current = quotes.find((quote) => quote.ref === trip.current_quote_ref);
    if (current !== undefined) return current;
  }
  const usable = quotes.filter((quote) => quote.status !== 'superseded');
  return usable.sort((a, b) => b.version - a.version)[0] ?? null;
}

/** A step's title/description, resolved from the catalogue row it points at. */
function describeStep(
  step: TripStepRow,
  input: Pick<TripProjectionInput, 'trajets' | 'activities' | 'accommodations'>,
): { title: string; description: string | null; touristNotes: string[] } {
  switch (step.kind) {
    case 'transfer': {
      const trajet = input.trajets.find((row) => row.ref === step.trajet_ref);
      if (trajet === undefined) {
        return { title: 'Transfer', description: null, touristNotes: [] };
      }
      return {
        title: `${trajet.depart} → ${trajet.arrivee}`,
        description: `${String(trajet.duree_minutes)} min by ${trajet.type_vehicule}`,
        touristNotes: trajet.notes_touriste === null ? [] : [trajet.notes_touriste],
      };
    }
    case 'activity': {
      const activity = input.activities.find((row) => row.ref === step.activity_ref);
      return activity === undefined
        ? { title: 'Activity', description: null, touristNotes: [] }
        : { title: activity.name, description: activity.start_time, touristNotes: [] };
    }
    case 'night': {
      const accommodation = input.accommodations.find((row) => row.ref === step.accommodation_ref);
      return accommodation === undefined
        ? { title: 'Night', description: null, touristNotes: [] }
        : {
            title: accommodation.name,
            description: step.rooms === null ? null : `${String(step.rooms)} room(s)`,
            touristNotes: [],
          };
    }
  }
}

export function toStepViews(
  steps: readonly TripStepRow[],
  input: Pick<TripProjectionInput, 'trajets' | 'activities' | 'accommodations'>,
): TripStepView[] {
  return [...steps]
    .sort((a, b) => (a.day === b.day ? a.seq - b.seq : a.day - b.day))
    .map((step) => {
      const described = describeStep(step, input);
      return {
        stepRef: step.ref,
        day: step.day,
        seq: step.seq,
        kind: step.kind as StepKind,
        startAt: step.start_at,
        endAt: step.end_at,
        title: described.title,
        description: described.description,
        status: step.status,
        touristNotes: described.touristNotes,
      };
    });
}

function bookingLabel(booking: BookingRow, input: TripProjectionInput): string {
  switch (booking.kind) {
    case 'vehicle': {
      const vehicle = input.steps.find((step) => step.vehicle_ref === booking.resource_ref);
      return vehicle === undefined ? 'Vehicle' : 'Vehicle';
    }
    case 'driver':
      return input.drivers.find((row) => row.ref === booking.resource_ref)?.name ?? 'Driver';
    case 'guide':
      return input.guides.find((row) => row.ref === booking.resource_ref)?.name ?? 'Guide';
    case 'room':
      return input.accommodations.find((row) => row.ref === booking.resource_ref)?.name ?? 'Room';
    case 'permit':
      return 'Park permit';
  }
}

export function toBookingViews(
  bookings: readonly BookingRow[],
  input: TripProjectionInput,
): TripBookingView[] {
  return bookings.map((booking) => ({
    bookingRef: booking.ref,
    kind: booking.kind,
    label: bookingLabel(booking, input),
    status: booking.status,
    dateFrom: booking.date_from,
    dateTo: booking.date_to,
  }));
}

export function toIncidentViews(incidents: readonly IncidentRow[]): TripIncidentView[] {
  return incidents.map((incident) => ({
    incidentRef: incident.ref,
    type: incident.type,
    status: incident.status,
    summary:
      incident.resolution_summary ??
      (incident.status === 'open' ? 'Being handled by the Trip Monitor.' : 'Handled.'),
    openedAt: incident.created_at,
  }));
}

/** Contacts of a trip: the operator block plus the assigned driver and guide of the trip. */
export function toContacts(input: TripProjectionInput): ContactsView {
  const driverRef = input.steps.find((step) => step.driver_ref !== null)?.driver_ref ?? null;
  const guideRef = input.steps.find((step) => step.guide_ref !== null)?.guide_ref ?? null;
  const driver = input.drivers.find((row) => row.ref === driverRef) ?? null;
  const guide = input.guides.find((row) => row.ref === guideRef) ?? null;
  return {
    operatorName: input.operator.name,
    operatorPhone: input.operator.phone,
    operatorEmail: input.operator.email,
    driver: driver === null ? null : { name: driver.name, phone: driver.phone },
    guide: guide === null ? null : { name: guide.name, phone: guide.phone },
  };
}

/** Builds the full `TripView`. */
export function buildTripView(input: TripProjectionInput): TripView {
  const quote = selectQuote(input.trip, input.quotes);
  const quoteView = quote === null ? null : toQuoteView(quote);
  const itinerary = readItinerary(input.trip.itinerary_json);
  const steps = toStepViews(input.steps, input);
  // Only meaningful when there is no quote: the tourist app must be able to say "we do not sell
  // this route" (R8) instead of showing a generic spinner or a bare error.
  const unavailable = quote === null ? explainMissingQuote(input, itinerary) : null;
  return {
    tripRef: input.trip.ref,
    title: input.trip.title,
    status: input.trip.status,
    pax: input.trip.pax,
    startDate: input.trip.start_date,
    endDate: input.trip.end_date,
    budgetCents: input.trip.budget_usd,
    // `itinerarySchema` is mutable by contract; the parsed `Itinerary` is readonly by design.
    itinerary: itinerary === null ? null : (itinerary as unknown as TripView['itinerary']),
    quote: quoteView,
    quoteUnavailableReason: unavailable?.reason ?? null,
    unroutable: unavailable?.unroutable ?? [],
    touristNotes: quoteView?.touristNotes ?? collectStepNotes(steps),
    steps,
    contacts: toContacts(input),
    bookings: toBookingViews(input.bookings, input),
    incidents: toIncidentViews(input.incidents),
    updatedAt: input.trip.updated_at,
  };
}

/**
 * Why a trip has no quote yet.
 *
 * Deterministic and derived from rows only — never from the LLM's opinion. The important case is
 * `route_not_offered`: we check every transfer of the itinerary against the **active** `trajets`
 * rows, exactly as `computeQuote` does, so the tourist is told "we do not sell this route" rather
 * than being left waiting for a quote that will never come (R8).
 */
function explainMissingQuote(
  input: TripProjectionInput,
  itinerary: Itinerary | null,
): { reason: QuoteUnavailableReason; unroutable: UnroutableRoute[] } | null {
  if (itinerary === null) {
    // No itinerary yet: either an agent run is in flight, or the trip was just created.
    return {
      reason: input.trip.status === 'draft' ? 'pending' : 'no_template',
      unroutable: [],
    };
  }

  const unroutable = findUnroutableRoutes(itinerary, input.trajets);
  if (unroutable.length > 0) return { reason: 'route_not_offered', unroutable };

  const priced = priceableTotalCents(itinerary, input);
  if (
    priced !== null &&
    input.trip.budget_usd !== null &&
    priced > input.trip.budget_usd
  ) {
    return { reason: 'over_budget', unroutable: [] };
  }

  return { reason: 'pending', unroutable: [] };
}

/** Transfers of the itinerary that no active `trajets` row prices. Mirrors `computeQuote`. */
function findUnroutableRoutes(
  itinerary: Itinerary,
  trajets: readonly TrajetRow[],
): UnroutableRoute[] {
  const result: UnroutableRoute[] = [];
  const same = (a: string, b: string): boolean =>
    a.trim().toLowerCase() === b.trim().toLowerCase();

  for (const day of itinerary.days) {
    for (const step of day.steps) {
      if (step.kind !== 'transfer') continue;
      const matches = trajets.filter(
        (row) =>
          same(row.depart, step.from) &&
          same(row.arrivee, step.to) &&
          row.type_vehicule === step.vehicleType,
      );
      const active = matches.find((row) => row.actif && !row.sur_devis);
      if (active !== undefined) continue;
      const onQuote = matches.some((row) => row.sur_devis);
      result.push({
        from: step.from,
        to: step.to,
        why: onQuote ? 'on_quote' : matches.length > 0 ? 'inactive' : 'missing',
        day: day.day,
      });
    }
  }
  return result;
}

/**
 * Sum of the transfer prices only, or `null` when a transfer is unpriced.
 *
 * Deliberately partial: this exists to tell the tourist "your budget will not cover this", which
 * the transfers alone already answer. The authoritative total is `computeQuote`, owned by the
 * Finance agent — never duplicated here.
 */
function priceableTotalCents(
  itinerary: Itinerary,
  input: TripProjectionInput,
): Cents | null {
  const same = (a: string, b: string): boolean =>
    a.trim().toLowerCase() === b.trim().toLowerCase();
  let total = 0;
  for (const day of itinerary.days) {
    for (const step of day.steps) {
      if (step.kind !== 'transfer') continue;
      const row = input.trajets.find(
        (candidate) =>
          same(candidate.depart, step.from) &&
          same(candidate.arrivee, step.to) &&
          candidate.type_vehicule === step.vehicleType &&
          candidate.actif &&
          !candidate.sur_devis,
      );
      if (row === undefined) return null;
      total += row.prix_usd * (step.vehicles ?? 1);
    }
  }
  return Object.is(total, 0) ? null : (total as Cents);
}

/** Fallback tourist notes when there is no quote yet: the notes of the routes in use. */
function collectStepNotes(steps: readonly TripStepView[]): string[] {
  const notes: string[] = [];
  for (const step of steps) {
    for (const note of step.touristNotes) {
      if (!notes.includes(note)) notes.push(note);
    }
  }
  return notes;
}
