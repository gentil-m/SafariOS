/**
 * Sync service — the Peg → backend contract (prompt.md §11, "Sync API", R4).
 *
 * The Peg pushes full snapshots and single-row deltas, reads the orders agents created, and
 * reports what it applied. The order lifecycle is the interesting part:
 *
 *   pending ──claim──▶ applied ──(order-result rejected|failed)──▶ rejected | failed
 *
 * `claim` is an explicit endpoint rather than a lease on `GET`, so two open operator tabs can
 * never apply the same order: the first claim wins, the second gets **409** (R4).
 */

import type { CustomerRow, SyncOrder } from '@safarios/shared';
import {
  type AgentOrderRow,
  isTerminalOrderStatus,
  parseOrderPatch,
  TABLE_ALIASES,
  TABLES,
  type TableAlias,
  tableAliasSchema,
  type TripRow,
  toPendingOrder,
} from '@safarios/shared';
import type { OrchestratorClient } from '../do/orchestrator';
import { OrchestratorClient as OrchClient } from '../do/orchestrator';
import { ApiError } from '../lib/errors';
import { safeParseRow } from '../lib/rows';
import { nowIso } from '../lib/time';
import type { EventPublisher } from '../services/events';
import type { ReplicaClient } from '../services/replica-client';

const ORDER_TABLE: TableAlias = 'agent_orders';

/** Default tables exported to Workpeg during bidirectional sync (excludes high-volume agent_logs). */
export const DEFAULT_EXPORT_TABLES: readonly TableAlias[] = [
  'customers',
  'trips',
  'trip_steps',
  'quotes',
  'bookings',
  'invoices',
  'payments',
  'channel_messages',
  'incidents',
  'agent_orders',
  'locations',
  'trajets',
  'parks',
  'permit_types',
  'permit_inventory',
  'activities',
  'accommodations',
  'vehicles',
  'drivers',
  'guides',
  'settings',
];

interface TouristAccountSyncRow {
  account_ref: string;
  email: string;
  full_name: string;
  country_code: string;
  city: string | null;
  phone: string | null;
  onboarding_completed_at: string | null;
  offer_tier: string | null;
  created_at: string;
  updated_at: string;
}

export class SyncService {
  private readonly replica: ReplicaClient;
  private readonly events: EventPublisher;
  private readonly orchestrator: OrchestratorClient;
  private readonly db: D1Database | null;

  constructor(deps: {
    replica: ReplicaClient;
    events: EventPublisher;
    orchestrator?: OrchestratorClient;
    db?: D1Database | null;
  }) {
    this.replica = deps.replica;
    this.events = deps.events;
    this.orchestrator = deps.orchestrator ?? new OrchClient(undefined);
    this.db = deps.db ?? null;
  }

  /**
   * Ensures every registered tourist account in D1 (`tourist_accounts`) is represented in the
   * replica's `customers` table so both Web Admin and Workpeg always display all tourists.
   */
  async reconcileD1Tourists(): Promise<number> {
    if (this.db === null) return 0;
    let accounts: TouristAccountSyncRow[];
    try {
      const res = await this.db
        .prepare(
          `SELECT account_ref, email, full_name, country_code, city, phone,
                  onboarding_completed_at, offer_tier, created_at, updated_at
           FROM tourist_accounts`,
        )
        .all<TouristAccountSyncRow>();
      accounts = res.results;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/no such table:/i.test(msg)) return 0;
      throw error;
    }
    if (accounts.length === 0) return 0;

    const existingCustomers = await this.replica.rows('customers');
    const byRef = new Set<string>();
    const byEmail = new Set<string>();
    for (const row of existingCustomers) {
      if (typeof row['ref'] === 'string') byRef.add(row['ref']);
      if (typeof row['email'] === 'string' && row['email'].trim() !== '') {
        byEmail.add(row['email'].trim().toLowerCase());
      }
    }

    let added = 0;
    for (const acc of accounts) {
      const normEmail = acc.email.trim().toLowerCase();
      if (byRef.has(acc.account_ref) || (normEmail !== '' && byEmail.has(normEmail))) {
        continue;
      }
      const country = [acc.city?.trim(), acc.country_code?.trim()].filter(Boolean).join(', ') || null;
      const notes =
        acc.onboarding_completed_at === null
          ? 'Registered tourist account (onboarding in progress).'
          : `Registered tourist account (${acc.offer_tier ?? 'free'} tier).`;
      const row: CustomerRow = {
        ref: acc.account_ref as CustomerRow['ref'],
        created_at: acc.created_at,
        updated_at: acc.updated_at || nowIso(),
        source: 'tourist',
        name: acc.full_name.trim() || acc.email,
        email: acc.email,
        phone: acc.phone,
        country,
        preferences: null,
        notes,
        first_source: 'web',
      };
      await this.replica.append('customers', row as unknown as Record<string, unknown>, {
        syncState: 'pending',
      });
      byRef.add(acc.account_ref);
      if (normEmail !== '') byEmail.add(normEmail);
      added += 1;
    }
    return added;
  }

  /**
   * Immediately syncs a single D1 tourist account into the replica `customers` table and
   * broadcasts an operator realtime event so both Web Admin and Workpeg update instantly.
   */
  async syncTouristAccount(accountRef: string): Promise<void> {
    if (this.db === null) return;
    let acc: TouristAccountSyncRow | null = null;
    try {
      acc = await this.db
        .prepare(
          `SELECT account_ref, email, full_name, country_code, city, phone,
                  onboarding_completed_at, offer_tier, created_at, updated_at
           FROM tourist_accounts
           WHERE account_ref = ?
           LIMIT 1`,
        )
        .bind(accountRef)
        .first<TouristAccountSyncRow>();
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/no such table:/i.test(msg)) return;
      throw error;
    }
    if (acc === null) return;

    const existing = await this.replica.getRow('customers', acc.account_ref);
    const now = nowIso();
    const country = [acc.city?.trim(), acc.country_code?.trim()].filter(Boolean).join(', ') || null;
    const notes =
      acc.onboarding_completed_at === null
        ? 'Registered tourist account (onboarding in progress).'
        : `Registered tourist account (${acc.offer_tier ?? 'free'} tier).`;
    const row: CustomerRow = {
      ref: acc.account_ref as CustomerRow['ref'],
      created_at:
        typeof existing?.['created_at'] === 'string' ? existing['created_at'] : acc.created_at,
      updated_at: now,
      source: 'tourist',
      name: acc.full_name.trim() || acc.email,
      email: acc.email,
      phone: acc.phone,
      country,
      preferences:
        typeof existing?.['preferences'] === 'string' ? existing['preferences'] : null,
      notes,
      first_source: 'web',
    };
    await this.replica.append('customers', row as unknown as Record<string, unknown>, {
      syncState: 'pending',
    });
    const counts = await this.replica.counts();
    await this.events.emit({
      type: 'sync_status',
      room: 'operator',
      data: {
        table: 'customers',
        mode: 'delta',
        rows: counts['customers'] ?? 0,
        ok: true,
        error: null,
      },
    });
    if (existing === null) {
      await this.events.notifyOperator({
        level: 'info',
        title: 'New tourist registered',
        body: `${row.name} (${acc.email}) joined Safari OS.`,
      });
    }
  }

  /**
   * Exports backend replica tables so the Workpeg Peg can pull new/updated records in a single
   * fast HTTP request (reconciling D1 tourist accounts first when `customers` is included).
   */
  async exportTables(
    options: { tables?: string; includeSeed?: boolean; onlyPending?: boolean } = {},
  ) {
    const requested = parseRequestedTables(options.tables);
    const includeSeed = options.includeSeed ?? true;
    const onlyPending = options.onlyPending ?? false;
    let reconciledTourists = 0;
    if (requested.includes('customers') && !onlyPending) {
      reconciledTourists = await this.reconcileD1Tourists();
    }

    const entries = await Promise.all(
      requested.map(async (alias) => {
        const rows = onlyPending
          ? await this.replica.rows(alias, { syncState: 'pending' })
          : await this.replica.rows(alias);
        const filtered = includeSeed
          ? rows
          : rows.filter((row) => String(row['source'] ?? '') !== 'seed');
        return [alias, filtered] as const;
      }),
    );

    const tables: Record<string, Record<string, unknown>[]> = {};
    const counts: Record<string, number> = {};
    for (const [alias, rows] of entries) {
      tables[alias] = rows;
      counts[alias] = rows.length;
    }

    return {
      tables,
      counts,
      reconciledTourists,
      now: nowIso(),
    };
  }

  /**
   * Direct live read of BOTH ReplicaDO (real non-seed rows) and D1 (`AUTH_DB`) so Workpeg can
   * display 100% of the real backend database in real time — including D1-only collections.
   *
   * Supports optional scoping for fast page loads:
   *  - `replica=trips,customers` returns only those replica tables (default: all 10).
   *  - `db=none` skips all D1 table queries (0 D1 queries).
   *  - `db=summary` runs lightweight COUNT(*) queries for dashboard counters only.
   *  - `db=table1,table2` runs only the named D1 table queries.
   *  - omitted / `db=all` returns all 21 D1 tables + summary.
   */
  async getDbOverview(options: { replica?: string; db?: string } = {}) {
    const defaultAliases: readonly TableAlias[] = [
      'customers',
      'trips',
      'trip_steps',
      'quotes',
      'bookings',
      'invoices',
      'payments',
      'channel_messages',
      'incidents',
      'agent_orders',
    ];
    const requestedAliases =
      options.replica !== undefined && options.replica.trim() !== ''
        ? parseRequestedTables(options.replica)
        : defaultAliases;

    const reconciledTourists = requestedAliases.includes('customers')
      ? await this.reconcileD1Tourists()
      : 0;

    const replicaEntries = await Promise.all(
      requestedAliases.map(async (alias) => {
        const rows = await this.replica.rows(alias);
        const realRows = rows
          .filter((row) => String(row['source'] ?? '') !== 'seed')
          .sort((a, b) =>
            String(b['updated_at'] ?? b['created_at'] ?? '').localeCompare(
              String(a['updated_at'] ?? a['created_at'] ?? ''),
            ),
          );
        return [alias, realRows] as const;
      }),
    );

    const replica: Record<string, Record<string, unknown>[]> = {};
    for (const [alias, rows] of replicaEntries) {
      replica[alias] = rows;
    }

    const queryAll = async (sql: string): Promise<Record<string, unknown>[]> => {
      if (this.db === null) return [];
      try {
        const res = await this.db.prepare(sql).all<Record<string, unknown>>();
        return res.results ?? [];
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/no such table:|no such column:/i.test(msg)) return [];
        throw error;
      }
    };

    const queryCount = async (tableName: string): Promise<number> => {
      if (this.db === null) return 0;
      try {
        const row = await this.db
          .prepare(`SELECT COUNT(*) AS n FROM ${tableName}`)
          .first<{ n: number }>();
        return Number(row?.n ?? 0);
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        if (/no such table:/i.test(msg)) return 0;
        throw error;
      }
    };

    const dbMode = (options.db ?? 'all').trim().toLowerCase();

    if (dbMode === 'none') {
      return {
        replica,
        db: {},
        summary: {
          trips: (replica['trips'] ?? []).length,
          tripSteps: (replica['trip_steps'] ?? []).length,
          customers: (replica['customers'] ?? []).length,
          quotes: (replica['quotes'] ?? []).length,
          bookings: (replica['bookings'] ?? []).length,
          invoices: (replica['invoices'] ?? []).length,
          payments: (replica['payments'] ?? []).length,
          channelMessages: (replica['channel_messages'] ?? []).length,
          incidents: (replica['incidents'] ?? []).length,
          agentOrders: (replica['agent_orders'] ?? []).length,
        },
        reconciledTourists,
        now: nowIso(),
      };
    }

    if (dbMode === 'summary') {
      const [
        touristAccounts,
        assistants,
        assistantEngagements,
        partnerPayouts,
        standalonePayments,
        inquiryForms,
        inquiryResponses,
        communityMessages,
        emergencies,
        claims,
        travelerReports,
        tourismReports,
        travelDocuments,
        blogs,
        notifications,
        telegramChats,
        whatsappChats,
      ] = await Promise.all([
        queryCount('tourist_accounts'),
        queryCount('assistant_accounts'),
        queryCount('assistant_engagement_requests'),
        queryCount('partner_payouts'),
        queryCount('standalone_payment_intents'),
        queryCount('inquiry_forms'),
        queryCount('inquiry_responses'),
        queryCount('community_messages'),
        queryCount('emergency_cases'),
        queryCount('traveler_claims'),
        queryCount('traveler_reports'),
        queryCount('tourism_reports'),
        queryCount('trip_travel_documents'),
        queryCount('blog_posts'),
        queryCount('tourist_notifications'),
        queryCount('telegram_chats'),
        queryCount('whatsapp_chats'),
      ]);
      return {
        replica,
        db: {},
        summary: {
          trips: (replica['trips'] ?? []).length,
          tripSteps: (replica['trip_steps'] ?? []).length,
          customers: (replica['customers'] ?? []).length,
          quotes: (replica['quotes'] ?? []).length,
          bookings: (replica['bookings'] ?? []).length,
          invoices: (replica['invoices'] ?? []).length,
          payments: (replica['payments'] ?? []).length,
          channelMessages: (replica['channel_messages'] ?? []).length,
          incidents: (replica['incidents'] ?? []).length,
          agentOrders: (replica['agent_orders'] ?? []).length,
          touristAccounts,
          assistants,
          assistantEngagements,
          partnerPayouts,
          standalonePayments,
          inquiryForms,
          inquiryResponses,
          communityMessages,
          emergencies,
          claims,
          travelerReports,
          tourismReports,
          travelDocuments,
          blogs,
          notifications,
          telegramChats,
          whatsappChats,
        },
        reconciledTourists,
        now: nowIso(),
      };
    }

    const requestedDb =
      dbMode === 'all' || dbMode === ''
        ? null
        : new Set(
            dbMode
              .split(',')
              .map((s) => s.trim())
              .filter(Boolean),
          );
    const want = (name: string): boolean => requestedDb === null || requestedDb.has(name);

    const [
      touristAccounts,
      tripOperationalState,
      tripTravelDocuments,
      tripClarifications,
      quoteVerifications,
      standalonePayments,
      partnerPayouts,
      walletLedgerEntries,
      assistantAccounts,
      assistantEngagements,
      inquiryForms,
      inquiryResponses,
      communityMessages,
      emergencyCases,
      travelerClaims,
      travelerReports,
      tourismReports,
      blogPosts,
      touristNotifications,
      telegramChats,
      whatsappChats,
    ] = await Promise.all([
      want('tourist_accounts')
        ? queryAll(
            `SELECT account_ref, email, full_name, country_code, city, phone, preferred_language,
                    offer_tier, onboarding_completed_at, created_at, updated_at
             FROM tourist_accounts ORDER BY updated_at DESC LIMIT 500`,
          )
        : Promise.resolve([]),
      want('trip_operational_state')
        ? queryAll(
            `SELECT trip_ref, account_ref, offer_tier, workflow_status, estimated_budget_cents,
                    assigned_operator_ref, created_at, updated_at
             FROM trip_operational_state ORDER BY updated_at DESC LIMIT 500`,
          )
        : Promise.resolve([]),
      want('trip_travel_documents')
        ? queryAll(
            `SELECT doc_ref, trip_ref, kind, confirmation_code, title, generated_by, email_sent_at,
                    created_at, updated_at
             FROM trip_travel_documents ORDER BY created_at DESC LIMIT 500`,
          )
        : Promise.resolve([]),
      want('trip_clarifications')
        ? queryAll(
            `SELECT clarification_ref, trip_ref, author_type, author_name, message, resolved_at, created_at
             FROM trip_clarifications ORDER BY created_at DESC LIMIT 500`,
          )
        : Promise.resolve([]),
      want('quote_verifications')
        ? queryAll(
            `SELECT quote_ref, trip_ref, verification_status, verified_by, verified_at, created_at
             FROM quote_verifications ORDER BY created_at DESC LIMIT 500`,
          )
        : Promise.resolve([]),
      want('standalone_payment_intents')
        ? queryAll(
            `SELECT payment_ref, account_ref, amount_minor, currency, method, reference, provider,
                    provider_tx_ref, status, purpose, created_at, updated_at
             FROM standalone_payment_intents ORDER BY created_at DESC LIMIT 500`,
          )
        : Promise.resolve([]),
      want('partner_payouts')
        ? queryAll(
            `SELECT payout_ref, account_ref, status, amount_minor, currency, country, method,
                    recipient_name, recipient_msisdn, recipient_email, partner_ref, note, provider,
                    provider_environment, created_at, updated_at
             FROM partner_payouts ORDER BY created_at DESC LIMIT 500`,
          )
        : Promise.resolve([]),
      want('wallet_ledger_entries')
        ? queryAll(
            `SELECT entry_ref, account_ref, trip_ref, entry_type, amount_cents, description, created_at
             FROM wallet_ledger_entries ORDER BY created_at DESC LIMIT 500`,
          )
        : Promise.resolve([]),
      want('assistant_accounts')
        ? queryAll(
            `SELECT assistant_ref, email, name, city, status, submitted_at, reviewed_at, created_at, updated_at
             FROM assistant_accounts ORDER BY created_at DESC LIMIT 500`,
          )
        : Promise.resolve([]),
      want('assistant_engagement_requests')
        ? queryAll(
            `SELECT request_ref, trip_ref, account_ref, assistant_ref, city, message, status,
                    assistant_response, created_at, updated_at
             FROM assistant_engagement_requests ORDER BY created_at DESC LIMIT 500`,
          )
        : Promise.resolve([]),
      want('inquiry_forms')
        ? queryAll(
            `SELECT form_ref, account_ref, slug, status, title, description, organization_name,
                    destination_label, trip_ref, contact_email, contact_phone, created_at, updated_at
             FROM inquiry_forms ORDER BY updated_at DESC LIMIT 200`,
          )
        : Promise.resolve([]),
      want('inquiry_responses')
        ? queryAll(
            `SELECT r.response_ref, r.form_ref, f.title AS form_title, r.respondent_name,
                    r.respondent_email, r.submitted_at, r.answers_json, r.language
             FROM inquiry_responses r
             LEFT JOIN inquiry_forms f ON f.form_ref = r.form_ref
             ORDER BY r.submitted_at DESC LIMIT 500`,
          )
        : Promise.resolve([]),
      want('community_messages')
        ? queryAll(
            `SELECT message_ref, author_name, body, created_at
             FROM community_messages ORDER BY created_at DESC LIMIT 200`,
          )
        : Promise.resolve([]),
      want('emergency_cases')
        ? queryAll(
            `SELECT emergency_ref, account_ref, trip_ref, category, severity, status, title,
                    description, city, location_label, contact_phone, created_at, updated_at
             FROM emergency_cases ORDER BY updated_at DESC LIMIT 200`,
          )
        : Promise.resolve([]),
      want('traveler_claims')
        ? queryAll(
            `SELECT claim_ref, account_ref, trip_ref, category, status, title, description,
                    claimed_amount_cents, approved_amount_cents, currency, created_at, updated_at
             FROM traveler_claims ORDER BY updated_at DESC LIMIT 200`,
          )
        : Promise.resolve([]),
      want('traveler_reports')
        ? queryAll(
            `SELECT report_ref, account_ref, trip_ref, site_name, visit_date, status, reward_cents,
                    created_at, updated_at
             FROM traveler_reports ORDER BY created_at DESC LIMIT 200`,
          )
        : Promise.resolve([]),
      want('tourism_reports')
        ? queryAll(
            `SELECT report_ref, account_ref, trip_ref, title, destination, outcome, status, created_at
             FROM tourism_reports ORDER BY created_at DESC LIMIT 200`,
          )
        : Promise.resolve([]),
      want('blog_posts')
        ? queryAll(
            `SELECT blog_ref, account_ref, slug, status, title, excerpt, published_at, created_at
             FROM blog_posts ORDER BY created_at DESC LIMIT 200`,
          )
        : Promise.resolve([]),
      want('tourist_notifications')
        ? queryAll(
            `SELECT id, account_ref, event_type, title, body, email_status, created_at
             FROM tourist_notifications ORDER BY created_at DESC LIMIT 100`,
          )
        : Promise.resolve([]),
      want('telegram_chats')
        ? queryAll(`SELECT chat_id, trip_ref, customer_ref, updated_at FROM telegram_chats ORDER BY updated_at DESC LIMIT 200`)
        : Promise.resolve([]),
      want('whatsapp_chats')
        ? queryAll(`SELECT chat_id, trip_ref, customer_ref, updated_at FROM whatsapp_chats ORDER BY updated_at DESC LIMIT 200`)
        : Promise.resolve([]),
    ]);

    const db = {
      tourist_accounts: touristAccounts,
      trip_operational_state: tripOperationalState,
      trip_travel_documents: tripTravelDocuments,
      trip_clarifications: tripClarifications,
      quote_verifications: quoteVerifications,
      standalone_payment_intents: standalonePayments,
      partner_payouts: partnerPayouts,
      wallet_ledger_entries: walletLedgerEntries,
      assistant_accounts: assistantAccounts,
      assistant_engagement_requests: assistantEngagements,
      inquiry_forms: inquiryForms,
      inquiry_responses: inquiryResponses,
      community_messages: communityMessages,
      emergency_cases: emergencyCases,
      traveler_claims: travelerClaims,
      traveler_reports: travelerReports,
      tourism_reports: tourismReports,
      blog_posts: blogPosts,
      tourist_notifications: touristNotifications,
      telegram_chats: telegramChats,
      whatsapp_chats: whatsappChats,
    };

    const summary = {
      trips: (replica['trips'] ?? []).length,
      tripSteps: (replica['trip_steps'] ?? []).length,
      customers: (replica['customers'] ?? []).length,
      quotes: (replica['quotes'] ?? []).length,
      bookings: (replica['bookings'] ?? []).length,
      invoices: (replica['invoices'] ?? []).length,
      payments: (replica['payments'] ?? []).length,
      channelMessages: (replica['channel_messages'] ?? []).length,
      incidents: (replica['incidents'] ?? []).length,
      agentOrders: (replica['agent_orders'] ?? []).length,
      touristAccounts: touristAccounts.length,
      assistants: assistantAccounts.length,
      assistantEngagements: assistantEngagements.length,
      partnerPayouts: partnerPayouts.length,
      standalonePayments: standalonePayments.length,
      inquiryForms: inquiryForms.length,
      inquiryResponses: inquiryResponses.length,
      communityMessages: communityMessages.length,
      emergencies: emergencyCases.length,
      claims: travelerClaims.length,
      travelerReports: travelerReports.length,
      tourismReports: tourismReports.length,
      travelDocuments: tripTravelDocuments.length,
      blogs: blogPosts.length,
      notifications: touristNotifications.length,
      telegramChats: telegramChats.length,
      whatsappChats: whatsappChats.length,
    };

    return {
      replica,
      db,
      summary,
      reconciledTourists,
      now: nowIso(),
    };
  }

  /** Non-destructive merge of Workpeg rows into the replica. */
  async merge(table: TableAlias, rows: readonly unknown[]) {
    const result = await this.replica.merge(table, rows);
    await this.events.emit({
      type: 'sync_status',
      room: 'operator',
      data: {
        table,
        mode: 'delta',
        rows: result.total,
        ok: true,
        error: result.rejected > 0 ? `${String(result.rejected)} row(s) rejected` : null,
      },
    });
    return { ok: true as const, ...result };
  }

  /** Marks rows pulled by Workpeg as `synced` without broadcasting a self-triggering WS event. */
  async ack(tables: Record<string, readonly string[]>) {
    return this.replica.ack(tables);
  }

  /** Full replace of one table; reports how many rows the replica rejected. */
  async snapshot(table: TableAlias, rows: readonly unknown[]) {
    const result = await this.replica.snapshot(table, rows);
    await this.events.emit({
      type: 'sync_status',
      room: 'operator',
      data: {
        table,
        mode: 'snapshot',
        rows: result.count,
        ok: true,
        error: result.rejected > 0 ? `${String(result.rejected)} row(s) rejected` : null,
      },
    });
    return { ok: true as const, count: result.count, rejected: result.rejected };
  }

  /** One row upserted or deleted. */
  async delta(table: TableAlias, op: 'upsert' | 'delete', row: unknown) {
    await this.replica.delta(table, op, row);
    const counts = await this.replica.counts();
    await this.events.emit({
      type: 'sync_status',
      room: 'operator',
      data: {
        table,
        mode: 'delta',
        rows: counts[table] ?? 0,
        ok: true,
        error: null,
      },
    });
    return { ok: true as const };
  }

  /**
   * Orders for the Peg. A `pending` query also includes `approved` orders (an order the operator
   * approved but the page has not applied yet), matching `isPendingOrder` from the contract.
   */
  async listOrders(status: 'pending' | 'approved' | 'applied' | 'rejected' | 'failed' | 'all') {
    const rows = await this.replica.rows(ORDER_TABLE);
    const orders: SyncOrder[] = [];
    for (const row of rows) {
      const parsed = safeParseRow('agent_orders', row);
      if (!parsed.success) continue;
      const order = parsed.data as AgentOrderRow;
      if (status !== 'all') {
        if (status === 'pending') {
          if (order.status !== 'pending' && order.status !== 'approved') continue;
        } else if (order.status !== status) {
          continue;
        }
      }
      const projected = toSyncOrder(order);
      if (projected !== null) orders.push(projected);
    }
    orders.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
    return { orders };
  }

  /**
   * Claims an order: the first session wins and the order becomes `applied`; a second claim
   * gets **409** with the current status, which is how two tabs are kept from double-applying.
   */
  async claim(orderRef: string, claimedBy: string) {
    const row = await this.replica.getRow(ORDER_TABLE, orderRef);
    if (row === null) throw ApiError.notFound('Order not found.');
    const parsed = safeParseRow('agent_orders', row);
    if (!parsed.success) {
      throw ApiError.conflict('This order row is corrupt and cannot be applied.', { orderRef });
    }
    const order = parsed.data as AgentOrderRow;

    if (isTerminalOrderStatus(order.status)) {
      throw ApiError.conflict('This order has already been claimed or closed.', {
        orderRef,
        status: order.status,
      });
    }

    const now = nowIso();
    const claimed: AgentOrderRow = {
      ...order,
      status: 'applied',
      applied_at: now,
      updated_at: now,
    };
    await this.replica.append(ORDER_TABLE, claimed as unknown as Record<string, unknown>, {
      syncState: 'pending',
    });

    const projected = toSyncOrder(claimed);
    if (projected === null) {
      throw ApiError.conflict('This order cannot be projected for the Peg.', { orderRef });
    }
    await this.events.emit({
      type: 'order_result',
      room: 'operator',
      data: {
        orderRef,
        runId: order.run_id,
        status: 'applied',
        error: null,
      },
    });
    return { order: projected, claimedBy };
  }

  /**
   * The Peg reports the outcome. `applied` is a no-op confirmation (the claim already recorded
   * it); `rejected` and `failed` close the order and feed the orchestrator, so a rejection is
   * visible in the agent log and to the operator (prompt.md §10.1).
   */
  async orderResult(input: {
    orderRef: string;
    status: 'applied' | 'rejected' | 'failed';
    error?: string | undefined;
  }): Promise<{ ok: true }> {
    const row = await this.replica.getRow(ORDER_TABLE, input.orderRef);
    if (row === null) throw ApiError.notFound('Order not found.');
    const parsed = safeParseRow('agent_orders', row);
    if (!parsed.success) throw ApiError.conflict('This order row is corrupt.');
    const order = parsed.data as AgentOrderRow;

    const now = nowIso();
    const updated: AgentOrderRow = {
      ...order,
      status: input.status,
      error: input.error ?? null,
      applied_at: input.status === 'applied' ? (order.applied_at ?? now) : order.applied_at,
      updated_at: now,
    };
    await this.replica.append(ORDER_TABLE, updated as unknown as Record<string, unknown>, {
      syncState: 'pending',
    });

    await this.events.emit({
      type: 'order_result',
      room: 'operator',
      data: {
        orderRef: input.orderRef,
        runId: order.run_id,
        status: input.status,
        error: input.error ?? null,
      },
    });

    if (input.status === 'rejected' || input.status === 'failed') {
      await this.orchestrator.startRun({
        eventId: `order.${input.status}:${input.orderRef}`,
        trigger: input.status === 'rejected' ? 'order.rejected' : 'order.applied',
        tripRef: await this.tripRefForOrder(order),
        payload: {
          orderRef: input.orderRef,
          runId: order.run_id,
          error: input.error ?? null,
        },
      });
      await this.events.notifyOperator({
        level: 'warning',
        title: `Order ${input.status}`,
        body: input.error ?? `${order.agent} order on ${order.table_alias} was ${input.status}.`,
      });
    }
    return { ok: true };
  }

  /** Freshness per table, for the Peg's sync page. */
  async status() {
    return this.replica.syncStatus();
  }

  /** Which trip an order belongs to, for the orchestrator run and the realtime room. */
  private async tripRefForOrder(order: AgentOrderRow): Promise<string | null> {
    if (order.table_alias === 'trips') return order.target_ref;
    if (order.table_alias === 'trip_steps') {
      const row = await this.replica.getRow('trip_steps', order.target_ref);
      if (row === null) return null;
      const parsed = safeParseRow('trip_steps', row);
      return parsed.success ? parsed.data.trip_ref : null;
    }
    for (const table of ['quotes', 'bookings', 'invoices', 'payments', 'incidents'] as const) {
      if (order.table_alias !== table) continue;
      const row = await this.replica.getRow(table, order.target_ref);
      if (row === null) return null;
      const parsed = TABLES[table].rowSchema.safeParse(row);
      if (!parsed.success) return null;
      const tripRef = (parsed.data as { trip_ref?: unknown }).trip_ref;
      return typeof tripRef === 'string' ? tripRef : null;
    }
    return null;
  }

  /** A trip row, for callers that need the full row after a sync. */
  async trip(tripRef: string): Promise<TripRow | null> {
    const row = await this.replica.getRow('trips', tripRef);
    if (row === null) return null;
    const parsed = safeParseRow('trips', row);
    return parsed.success ? (parsed.data as TripRow) : null;
  }
}

/** Projects a stored order row to the API shape; `null` when `patch_json` is corrupt. */
function toSyncOrder(order: AgentOrderRow): SyncOrder | null {
  try {
    const projected = toPendingOrder(order);
    return {
      orderRef: projected.orderRef,
      runId: projected.runId,
      agent: projected.agent,
      op: projected.op,
      tableAlias: projected.tableAlias,
      targetRef: projected.targetRef,
      patch: projected.patch,
      reason: projected.reason,
      risk: projected.risk,
      status: projected.status,
      createdAt: projected.createdAt,
    };
  } catch {
    // A corrupt patch is reported by the order itself when the operator opens it; the Peg must
    // not receive a half-valid order.
    const patch = parseOrderPatch(order);
    void patch;
    return null;
  }
}

/** Validates a row against the table contract before a delta is stored (used by the route). */
export function validateRowForTable(table: TableAlias, row: unknown): unknown {
  const parsed = TABLES[table].rowSchema.safeParse(row);
  if (!parsed.success) {
    throw ApiError.badRequest(`Row does not match the ${table} schema.`, {
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.map((segment) => String(segment)).join('.'),
        message: issue.message,
      })),
    });
  }
  return parsed.data;
}

function parseRequestedTables(raw: string | undefined): readonly TableAlias[] {
  if (raw === undefined || raw.trim() === '') return DEFAULT_EXPORT_TABLES;
  const aliases: TableAlias[] = [];
  for (const part of raw.split(',')) {
    const trimmed = part.trim();
    if (trimmed === '') continue;
    const parsed = tableAliasSchema.safeParse(trimmed);
    if (parsed.success && !aliases.includes(parsed.data)) {
      aliases.push(parsed.data);
    }
  }
  return aliases.length > 0 ? aliases : TABLE_ALIASES;
}
