/**
 * The subset of `@safarios/shared` the Durable Objects import.
 *
 * Kept in one module so the replica and the orchestrator share exactly the same contract
 * objects and so the generated seed module can type itself against the table registry.
 */
export {
  newRefForTable,
  type SyncState,
  TABLE_ALIASES,
  TABLES,
  type TableAlias,
  tableAliasSchema,
} from '@safarios/shared';

/** Clock helper local to the DOs: they must never share a mutable clock. */
export function nowIsoSafe(): string {
  return new Date().toISOString();
}
