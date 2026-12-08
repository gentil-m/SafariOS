/**
 * `@safarios/agents` — the AI agent layer of Safari OS (prompt.md §10).
 *
 * Pure TypeScript: no Worker API, no Node-only API, only `fetch` and `@safarios/shared`. It runs
 * inside the backend's Cloudflare Worker, and every test in `agents/test` runs it with no Worker,
 * no network and a fixed clock.
 *
 * Layers, from the bottom up:
 *  - `config`   the injected configuration (model ids, timeout, iteration cap) — never `process.env`;
 *  - `ports`    the interfaces the backend implements (reads, writes, events, clock, payments, logs);
 *  - `llm`      the Bedrock Converse client (Mistral) and its tool-calling loop;
 *  - `domain`   deterministic rules: request parsing, templates, itinerary building, pricing, availability;
 *  - `agents`   the six agents (prompt + tools + entry point + deterministic fallback);
 *  - `orchestrator` the event → agent routing table and the resumable state machine.
 */

export {
  BOOKING_INVENTORY_FACT_KEY,
  type BookerOutput,
  type BookingAction,
  type BookingInventory,
  bookDeterministically,
  bookingInventoryFromFacts,
  buildBookingInventory,
  createBooker,
  describeBookings,
  nightsOf,
  permitsOf,
} from './agents/booker';
export { bookerTools } from './agents/booker/tools';
export {
  createFinance,
  describeQuote,
  type FinanceOutput,
  financeDeterministically,
  financeOutputFromToolCalls,
  quoteDeterministically,
} from './agents/finance';
export { financeTools, storeQuoteVersion } from './agents/finance/tools';
/* Agents ----------------------------------------------------------------- */
export {
  type AgentDefinition,
  type AgentFallback,
  type AgentName,
  type AgentRunInput,
  type AgentRunResult,
  type BoundAgent,
  createAgent,
  type FallbackResult,
  type FallbackTrigger,
  failingLlmRunner,
  type LlmRunner,
  parsePromptVersion,
  promptBody,
} from './agents/harness';
export {
  answerCommand,
  answerCommandWithClock,
  createOperatorAssistant,
  draftUnpaid,
  type OperatorAssistantOutput,
  periodReport,
  whoIsFree,
} from './agents/operator-assistant';
export { commandOf, operatorAssistantTools } from './agents/operator-assistant/tools';
export {
  classifyViolations,
  comfortScopeOf,
  createPlanner,
  describeItineraryProse,
  describePlan,
  itineraryMatchesRequest,
  nextMonthStart,
  type PlannerOutput,
  planDeterministically,
  plannerOutputFromToolCalls,
  plannerRefusalFromToolCalls,
  planningRequest,
} from './agents/planner';
export { plannerTools, type ValidateItineraryOutput } from './agents/planner/tools';
export {
  answerTourist,
  createTravelAssistant,
  intentOf,
  languageOf,
  type TouristIntent,
  type TravelAssistantOutput,
} from './agents/travel-assistant';
export { travelAssistantTools } from './agents/travel-assistant/tools';
export {
  createTripMonitor,
  describeMonitor,
  type MonitorDecision,
  type MonitorOutput,
  reorganiseDeterministically,
} from './agents/trip-monitor';
export { tripMonitorTools } from './agents/trip-monitor/tools';
/* Configuration ---------------------------------------------------------- */
export {
  type AgentRuntimeConfig,
  type BedrockConfig,
  type BedrockConfigReadResult,
  type BedrockReasoningEffort,
  type ConfigReadResult,
  DEFAULT_AWS_REGION,
  DEFAULT_BEDROCK_FALLBACK_MODEL_ID,
  DEFAULT_BEDROCK_MODEL_ID,
  DEFAULT_OPENROUTER_BASE_URL,
  isAllowedBedrockModelId,
  isGrokBedrockModelId,
  isMistralBedrockModelId,
  LLM_TIMEOUT_MS,
  LLM_TIMEOUT_RETRIES,
  MAX_TOOL_ITERATIONS,
  type OpenRouterConfig,
  RETRY_AFTER_MAX_MS,
  type ReadBedrockOptions,
  readBedrockConfig,
  readOpenRouterConfig,
} from './config';
/**
 * Narrow addition (integration): the backend's refusal projection resolves the places a tourist
 * named against the catalogue to name the leg it cannot sell (R8). It needs the same resolver the
 * Planner uses, so a refusal and a plan can never disagree about which place "Goma" means.
 */
export { resolveLocation } from './data/rows';
export {
  activityOfStep,
  type BusyWindow,
  bookingDays,
  busyWindowsFor,
  coversDay,
  findFreeDriver,
  findFreeGuide,
  findFreeVehicle,
  isResourceFree,
  liveBookingsOf,
  permitAvailability,
  roomsAvailability,
  tripStepsOf,
} from './domain/availability';
/* Domain ---------------------------------------------------------------- */
export {
  type Catalogue,
  currentQuote,
  itineraryContext,
  latestQuoteVersion,
  loadCatalogue,
  loadTrip,
  type TripBundle,
} from './domain/catalogue';
export {
  type ComfortLocation,
  type ComfortPlan,
  comfortPlan,
  comfortTiers,
  tierByLocationOf,
  tierForPreference,
  tierRank,
} from './domain/comfort';
export {
  type BuildContext,
  type BuildOptions,
  type BuildResult,
  buildItinerary,
  defaultRooms,
  defaultVehicleType,
  pickAccommodation,
  resolveLeg,
} from './domain/itinerary-builder';
export {
  budgetVerdict,
  computeItineraryQuote,
  explainQuoteDeterministically,
  linesOfItinerary,
  money,
  routeNotOfferedMessage,
} from './domain/quote';
export {
  type ExtractedRequest,
  extractedRequestFromFacts,
  extractRequest,
  type FoldedConversation,
  foldConversation,
  hasConversationRequest,
  mergeRequests,
  parseBudgetCents,
  parseDays,
  parseExtractedRequest,
  parseItineraryValue,
  parsePax,
  parseStartDate,
  previousItineraryFromFacts,
  type Revision,
  requestOfRun,
  requestScopeOf,
  revisionOf,
} from './domain/request';
export {
  activityRefsInItinerary,
  buildRevisionBaseline,
  type CarriedItinerary,
  carriedItinerary,
  dropActivityRefsCarried,
  REVISION_BASELINE_FACT_KEY,
  type ResolvedValidateItineraryInput,
  type RevisionBaseline,
  resolveValidateItineraryInput,
  revisedTiers,
  revisionBaselineFromFacts,
} from './domain/revision';
export {
  type AgentTemplate,
  agentTemplateSchema,
  parseTemplates,
  rankTemplates,
  scoreTemplate,
} from './domain/templates';
/* Errors ----------------------------------------------------------------- */
export {
  AgentInvariantError,
  fail,
  type LlmFailureReason,
  succeed,
  type ToolFailure,
  type ToolFailureCode,
  type ToolResult,
  type ToolSuccess,
} from './errors';
/* LLM -------------------------------------------------------------------- */
export {
  BedrockClient,
  type BedrockClientOptions,
  converseEndpoint,
  converseToolConfig,
  parseConverseTurn,
  wireToConverse,
} from './llm/bedrock';
export {
  type AgentTool,
  type FetchLike,
  type LlmTurn,
  type LlmTurnFailure,
  type LlmUsage,
  MAX_TOOL_OUTPUT_CHARS,
  OpenRouterClient,
  type OpenRouterClientOptions,
  parseRetryAfter,
  type ToolCallRecord,
  type ToolDefinition,
  type ToolLoopOutcome,
  type ToolLoopRequest,
  toJsonSchema,
  type WireMessage,
} from './llm/openrouter';
/* Orchestrator ----------------------------------------------------------- */
export {
  AGENT_NAMES,
  type AgentName as RoutedAgentName,
  agentsFor,
  isAgentName,
  isOrchestratorTrigger,
  ORCHESTRATOR_TRIGGERS,
  type OrchestratorEvent,
  type OrchestratorTrigger,
  primaryAgent,
  ROUTES,
  type Route,
  type RoutedStep,
  route,
  type StepKind,
} from './orchestrator/routing';
export {
  type AgentSet,
  agentFor,
  createAgents,
  createStepRunner,
  type OrchestratorStepRunner,
  outcomeOf,
  runStep,
  type StepRunResult,
} from './orchestrator/runner';
export {
  applyStep,
  createMemoryLedger,
  createRunState,
  EMPTY_CARRY,
  type EventLedger,
  effectsOf,
  factsFor,
  inputTextFor,
  type NextStepCommand,
  nextStep,
  parseRunState,
  type RunCarry,
  type RunEffect,
  type RunState,
  type RunStatus,
  resolveRunFacts,
  type StepOutcome,
  type StepRecord,
  serialiseRunState,
  startRun,
} from './orchestrator/state-machine';
/* Ports ------------------------------------------------------------------ */
export type {
  AgentContext,
  AppendedOrder,
  AppendedRecord,
  Clock,
  EventBus,
  ListRowsOptions,
  Logger,
  LogLevel,
  PaymentIntent,
  PaymentIntentInput,
  PaymentProviderPort,
  ReplicaReader,
  RowFilter,
  WorkpegWriter,
} from './ports';
/* Time ------------------------------------------------------------------- */
export {
  addDays,
  addMinutes,
  dayNumber,
  epochMs,
  fixedClock,
  inclusiveDays,
  isBeforeTime,
  isoFromMs,
  KIGALI_OFFSET_MS,
  kigaliDate,
  kigaliLocalToIso,
  kigaliTime,
  minutesBetween,
  overlaps,
} from './time';
/* Tools ------------------------------------------------------------------ */
export {
  bindTools,
  defineTool,
  definitionOf,
  definitionsOf,
  isToolFailure,
  type ToolSpec,
  toolNames,
} from './tools/define';
