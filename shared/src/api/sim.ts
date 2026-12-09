/**
 * Simulators and logs/health contracts (prompt.md section 11, "Simulators" and "Logs/health").
 *
 * The simulators are the demo's plot twists: a 4-hour flight delay, a vehicle breakdown, a
 * park closed by weather, and an inbound WhatsApp/email message. All four are demo-only and
 * gated by `DEMO_MODE` / the sync token.
 */
import { z } from 'zod';
import { isoDateSchema, isoDateTimeSchema } from '../schema/common';
import { tableAliasSchema } from '../schema/tables';
import { okSchema } from './common';

/* ------------------------------------------------------------------------- */
/* POST /api/sim/flight-delay                                                */
/* ------------------------------------------------------------------------- */

export const flightDelayBodySchema = z.object({
  tripRef: z.string().min(1),
  /** Hours of delay; 4 in the demo script. */
  hours: z.number().min(0).max(48),
  /** Optional flight number, when the simulator should also correct the trip row. */
  flightNumber: z.string().min(1).optional(),
});
export type FlightDelayBody = z.infer<typeof flightDelayBodySchema>;

export const simAckSchema = z.object({
  ok: z.literal(true),
  /** Run started by the orchestrator, so the caller can follow the agent log. */
  runId: z.string().min(1).nullable(),
  incidentRef: z.string().min(1),
});
export type SimAck = z.infer<typeof simAckSchema>;

/* ------------------------------------------------------------------------- */
/* POST /api/sim/vehicle-breakdown                                           */
/* ------------------------------------------------------------------------- */

export const vehicleBreakdownBodySchema = z.object({
  vehicleRef: z.string().min(1),
  /** Trip affected; when omitted the backend resolves the trip using the vehicle. */
  tripRef: z.string().min(1).optional(),
});
export type VehicleBreakdownBody = z.infer<typeof vehicleBreakdownBodySchema>;

/* ------------------------------------------------------------------------- */
/* POST /api/sim/park-closed                                                 */
/* ------------------------------------------------------------------------- */

export const parkClosedBodySchema = z.object({
  parkRef: z.string().min(1),
  date: isoDateSchema,
  reason: z.string().min(1).default('Closed by weather'),
});
export type ParkClosedBody = z.infer<typeof parkClosedBodySchema>;

/* ------------------------------------------------------------------------- */
/* POST /api/sim/channel-message                                             */
/* ------------------------------------------------------------------------- */

export const channelMessageBodySchema = z.object({
  channel: z.enum(['whatsapp', 'email']),
  sender: z.string().min(1),
  body: z.string().min(1).max(4000),
});
export type ChannelMessageBody = z.infer<typeof channelMessageBodySchema>;

export const channelMessageResponseSchema = z.object({
  ok: z.literal(true),
  messageRef: z.string().min(1),
  tripRef: z.string().min(1),
  runId: z.string().min(1).nullable(),
});
export type ChannelMessageResponse = z.infer<typeof channelMessageResponseSchema>;

/* ------------------------------------------------------------------------- */
/* GET /api/agent-logs                                                       */
/* ------------------------------------------------------------------------- */

export const agentLogsQuerySchema = z.object({
  since: isoDateTimeSchema.optional(),
  tripRef: z.string().min(1).optional(),
  runId: z.string().min(1).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type AgentLogsQuery = z.infer<typeof agentLogsQuerySchema>;

/** One log entry as served by the API (the live view is the replica, not Workpeg). */
export const agentLogEntrySchema = z.object({
  logRef: z.string().min(1),
  runId: z.string().min(1),
  agent: z.string().min(1),
  tool: z.string().min(1),
  status: z.enum(['ok', 'error', 'timeout']),
  durationMs: z.number().int().min(0),
  input: z.unknown().optional(),
  output: z.unknown().optional(),
  tripRef: z.string().nullable(),
  ts: isoDateTimeSchema,
});
export type AgentLogEntry = z.infer<typeof agentLogEntrySchema>;

export const agentLogsResponseSchema = z.object({
  logs: z.array(agentLogEntrySchema),
  /** Cursor for the next poll (`?since=`), equal to the newest `ts` served. */
  nextSince: isoDateTimeSchema.nullable(),
});
export type AgentLogsResponse = z.infer<typeof agentLogsResponseSchema>;

/* ------------------------------------------------------------------------- */
/* GET /health                                                               */
/* ------------------------------------------------------------------------- */

export const healthResponseSchema = z.object({
  ok: z.literal(true),
  version: z.string().min(1),
  /** Data mode the Worker is running in. */
  dataMode: z.enum(['local-seed', 'workpeg']),
  /** Whether the simulators are enabled (`DEMO_MODE`). */
  demoMode: z.boolean(),
  paymentProvider: z.enum(['simulator', 'flutterwave', 'saspay']),
  /** Per-table replica freshness, so the demo can spot a stale sync at a glance. */
  tables: z.array(
    z.object({
      table: tableAliasSchema,
      rows: z.number().int().min(0),
      lastSyncAt: isoDateTimeSchema.nullable(),
    }),
  ),
  now: isoDateTimeSchema,
});
export type HealthResponse = z.infer<typeof healthResponseSchema>;

/* ------------------------------------------------------------------------- */
/* Realtime handshake                                                        */
/* ------------------------------------------------------------------------- */

/**
 * `GET /ws?room=operator&token=<sync token>` or `?room=trip:<ref>&token=<tripToken>`.
 * Declared here so the tourist app and the Peg share one validator.
 */
export const realtimeQuerySchema = z.object({
  room: z.string().min(1),
  token: z.string().min(1),
});
export type RealtimeQuery = z.infer<typeof realtimeQuerySchema>;

export const realtimeAckSchema = okSchema;
export type RealtimeAck = z.infer<typeof realtimeAckSchema>;
