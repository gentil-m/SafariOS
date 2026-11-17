/**
 * Operator API (prompt.md section 11, "Operator API"): the documented fallback for the
 * operator assistant when Workpeg AI cannot run a command (section 10.3).
 *
 * `POST /api/operator/commands` with `{ command, args }` → `{ text, data }`. The three MVP
 * commands are the ones of section 19: who is free, remind unpaid, weekly report.
 */
import { z } from 'zod';
import { centsSchema } from '../money';
import { isoDateSchema } from '../schema/common';

/* ------------------------------------------------------------------------- */
/* Commands                                                                  */
/* ------------------------------------------------------------------------- */

export const OPERATOR_COMMANDS = ['who_is_free', 'remind_unpaid', 'report'] as const;
export const operatorCommandSchema = z.enum(OPERATOR_COMMANDS);
export type OperatorCommand = z.infer<typeof operatorCommandSchema>;

/** Arguments per command. `who_is_free` needs a date; the others take an optional window. */
export const whoIsFreeArgsSchema = z.object({
  command: z.literal('who_is_free'),
  args: z.object({
    date: isoDateSchema,
    /** Restrict to one resource family; all three are reported when omitted. */
    kind: z.enum(['vehicles', 'drivers', 'guides', 'all']).default('all'),
  }),
});
export type WhoIsFreeArgs = z.infer<typeof whoIsFreeArgsSchema>;

export const remindUnpaidArgsSchema = z.object({
  command: z.literal('remind_unpaid'),
  args: z
    .object({
      /** Only invoices due before this date (defaults to today in the backend). */
      asOf: isoDateSchema.optional(),
    })
    .default({}),
});
export type RemindUnpaidArgs = z.infer<typeof remindUnpaidArgsSchema>;

export const reportArgsSchema = z.object({
  command: z.literal('report'),
  args: z.object({
    period: z.enum(['today', 'week', 'month', 'all']).default('week'),
  }),
});
export type ReportArgs = z.infer<typeof reportArgsSchema>;

export const operatorCommandBodySchema = z.discriminatedUnion('command', [
  whoIsFreeArgsSchema,
  remindUnpaidArgsSchema,
  reportArgsSchema,
]);
export type OperatorCommandBody = z.infer<typeof operatorCommandBodySchema>;

/* ------------------------------------------------------------------------- */
/* Results                                                                   */
/* ------------------------------------------------------------------------- */

/** Free resources for a date, as the assistant reports them. */
export const freeResourcesSchema = z.object({
  date: isoDateSchema,
  vehicles: z.array(z.object({ ref: z.string().min(1), label: z.string().min(1) })).default([]),
  drivers: z.array(z.object({ ref: z.string().min(1), label: z.string().min(1) })).default([]),
  guides: z.array(z.object({ ref: z.string().min(1), label: z.string().min(1) })).default([]),
});
export type FreeResources = z.infer<typeof freeResourcesSchema>;

/** One unpaid invoice with its reminder draft (never sent by the backend). */
export const unpaidInvoiceSchema = z.object({
  invoiceRef: z.string().min(1),
  number: z.string().min(1),
  tripRef: z.string().min(1),
  customerName: z.string().min(1),
  amountCents: centsSchema,
  amountPaidCents: centsSchema,
  dueDate: isoDateSchema,
  daysLate: z.number().int().min(0),
  draftReminder: z.string().min(1),
});
export type UnpaidInvoice = z.infer<typeof unpaidInvoiceSchema>;

/** Weekly report figures. */
export const reportSchema = z.object({
  period: z.enum(['today', 'week', 'month', 'all']),
  tripsCount: z.number().int().min(0),
  confirmedTrips: z.number().int().min(0),
  revenueCents: centsSchema,
  unpaidCents: centsSchema,
  occupancyPct: z.number().min(0).max(100),
  alerts: z.array(z.string()).default([]),
});
export type Report = z.infer<typeof reportSchema>;

/** `data` is command-specific; the discriminant keeps it typed. */
export const operatorCommandResponseSchema = z.object({
  text: z.string().min(1),
  data: z.discriminatedUnion('command', [
    whoIsFreeArgsSchema.pick({ command: true }).extend({ free: freeResourcesSchema }),
    remindUnpaidArgsSchema
      .pick({ command: true })
      .extend({ invoices: z.array(unpaidInvoiceSchema) }),
    reportArgsSchema.pick({ command: true }).extend({ report: reportSchema }),
  ]),
});
export type OperatorCommandResponse = z.infer<typeof operatorCommandResponseSchema>;
