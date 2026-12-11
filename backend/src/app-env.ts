/**
 * App bindings and the per-request service container.
 *
 * Hono is typed with `AppEnv`, so every route sees `c.var.services` fully typed and no handler
 * ever constructs a Durable Object stub or reads a raw binding.
 */

import type { OrchestratorClient } from './do/orchestrator';
import type { Config, Env } from './env';
import type { PayoutService } from './payments/payout-service';
import type { PaymentService } from './payments/service';
import type { AgentLogService } from './services/agent-logs';
import type { AssistantMarketplaceService } from './services/assistants/marketplace';
import type { AuthService } from './services/auth/service';
import type { BlogService } from './services/blogs';
import type { GoogleCalendarSyncService } from './services/calendar/google-sync';
import type { ClaimService } from './services/claims';
import type { CommunityChatService } from './services/community-chat';
import type { ProposalQuotesService } from './services/discover/proposal-quotes';
import type { DiscoverService } from './services/discover/service';
import type { TripDiscoveryService } from './services/discover/trip-discovery';
import type { EconomicsService } from './services/economics';
import type { EmergencyService } from './services/emergencies';
import type { EventPublisher } from './services/events';
import type { InquiryFormsService } from './services/inquiry-forms';
import type { NotebookService } from './services/notebook';
import type { NotificationService } from './services/notifications';
import type { OperationsService } from './services/operations';
import type { OperatorService } from './services/operator';
import type { OperatorAuthService } from './services/operator-auth';
import type { PilotAnalyticsService } from './services/pilot-analytics';
import type { ReplicaClient } from './services/replica-client';
import type { TravelerReportsService } from './services/reports';
import type { SimulatorService } from './services/simulator';
import type { SyncService } from './services/sync';
import type { TourismReportService } from './services/tourism-reports';
import type { TouristSitesService } from './services/tourist-sites';
import type { TravelReadinessService } from './services/travel-readiness';
import type { TripService } from './services/trips/service';
import type { TripTravelDocumentsService } from './services/trips/travel-documents';
import type { VoiceSessionService } from './services/voice/session';
import type { WalletService } from './services/wallet';

export interface AppServices {
  readonly config: Config;
  readonly replica: ReplicaClient;
  readonly events: EventPublisher;
  readonly trips: TripService;
  readonly travelDocuments: TripTravelDocumentsService;
  readonly travelReadiness: TravelReadinessService;
  readonly touristSites: TouristSitesService;
  readonly discover: DiscoverService;
  readonly tripDiscover: TripDiscoveryService;
  readonly proposalQuotes: ProposalQuotesService;
  readonly sync: SyncService;
  readonly operator: OperatorService;
  readonly operatorAuth: OperatorAuthService;
  readonly economics: EconomicsService;
  readonly operations: OperationsService;
  readonly wallet: WalletService;
  readonly reports: TravelerReportsService;
  readonly analytics: PilotAnalyticsService;
  readonly simulators: SimulatorService;
  readonly agentLogs: AgentLogService;
  readonly payments: PaymentService;
  /** Money OUT to partners: separate lifecycle, separate storage, disabled unless configured. */
  readonly payouts: PayoutService;
  readonly orchestrator: OrchestratorClient;
  readonly auth: AuthService;
  readonly assistants: AssistantMarketplaceService;
  readonly calendar: GoogleCalendarSyncService;
  readonly voice: VoiceSessionService;
  /** Inquiry forms ("Formulaires de renseignement"), stored in D1 with their public responses. */
  readonly forms: InquiryFormsService;
  readonly blogs: BlogService;
  readonly notebook: NotebookService;
  readonly tourismReports: TourismReportService;
  readonly emergencies: EmergencyService;
  readonly claims: ClaimService;
  /** Shared traveller room shown on the overview. */
  readonly community: CommunityChatService;
  readonly notifications: NotificationService;
}

export interface AppEnv {
  Bindings: Env;
  Variables: {
    services: AppServices;
    requestId: string;
  };
}
