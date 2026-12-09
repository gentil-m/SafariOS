/**
 * App bindings and the per-request service container.
 *
 * Hono is typed with `AppEnv`, so every route sees `c.var.services` fully typed and no handler
 * ever constructs a Durable Object stub or reads a raw binding.
 */

import type { OrchestratorClient } from './do/orchestrator';
import type { Config, Env } from './env';
import type { PaymentService } from './payments/service';
import type { AgentLogService } from './services/agent-logs';
import type { AuthService } from './services/auth/service';
import type { GoogleCalendarSyncService } from './services/calendar/google-sync';
import type { DiscoverService } from './services/discover/service';
import type { TripDiscoveryService } from './services/discover/trip-discovery';
import type { EventPublisher } from './services/events';
import type { OperatorService } from './services/operator';
import type { ReplicaClient } from './services/replica-client';
import type { SimulatorService } from './services/simulator';
import type { SyncService } from './services/sync';
import type { TouristSitesService } from './services/tourist-sites';
import type { TravelReadinessService } from './services/travel-readiness';
import type { TripService } from './services/trips/service';
import type { VoiceSessionService } from './services/voice/session';

export interface AppServices {
  readonly config: Config;
  readonly replica: ReplicaClient;
  readonly events: EventPublisher;
  readonly trips: TripService;
  readonly travelReadiness: TravelReadinessService;
  readonly touristSites: TouristSitesService;
  readonly discover: DiscoverService;
  readonly tripDiscover: TripDiscoveryService;
  readonly sync: SyncService;
  readonly operator: OperatorService;
  readonly simulators: SimulatorService;
  readonly agentLogs: AgentLogService;
  readonly payments: PaymentService;
  readonly orchestrator: OrchestratorClient;
  readonly auth: AuthService;
  readonly calendar: GoogleCalendarSyncService;
  readonly voice: VoiceSessionService;
}

export interface AppEnv {
  Bindings: Env;
  Variables: {
    services: AppServices;
    requestId: string;
  };
}
