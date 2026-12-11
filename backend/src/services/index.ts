/**
 * Dependency wiring for one request.
 *
 * One instance per request (never module-level state): a Durable Object stub and the services
 * built on it are cheap, and per-request construction keeps the Worker stateless across isolates.
 */

import type { AppServices } from '../app-env';
import { OrchestratorClient } from '../do/orchestrator';
import {
  type Env,
  readConfig,
  readGoogleOAuthConfig,
  readGoogleTokenEncryptionKey,
  readInboundKeys,
} from '../env';
import { PayoutService } from '../payments/payout-service';
import { PaymentService } from '../payments/service';
import { loadInboundKeys } from '../workpeg/inbound-keys';
import { AgentLogService } from './agent-logs';
import { AssistantMarketplaceService } from './assistants/marketplace';
import { AuthService } from './auth/service';
import { BlogService } from './blogs';
import { GoogleCalendarSyncService } from './calendar/google-sync';
import { ClaimService } from './claims';
import { CommunityChatService } from './community-chat';
import { ProposalQuotesService } from './discover/proposal-quotes';
import { DiscoverService } from './discover/service';
import { TripDiscoveryService } from './discover/trip-discovery';
import { EconomicsService } from './economics';
import { EmergencyService } from './emergencies';
import { EventPublisher } from './events';
import { InquiryFormsService } from './inquiry-forms';
import { readMailConfig } from './mail';
import { NotebookService } from './notebook';
import { type NotificationBackground, NotificationService } from './notifications';
import { OperationsService } from './operations';
import { OperatorService } from './operator';
import { OperatorAuthService } from './operator-auth';
import { PilotAnalyticsService } from './pilot-analytics';
import { ReplicaClient } from './replica-client';
import { TravelerReportsService } from './reports';
import { SimulatorService } from './simulator';
import { SyncService } from './sync';
import { TourismReportService } from './tourism-reports';
import { TouristSitesService } from './tourist-sites';
import { TravelReadinessService } from './travel-readiness';
import { TripService } from './trips/service';
import { TripTravelDocumentsService } from './trips/travel-documents';
import { VoiceSessionService } from './voice/session';
import { WalletService } from './wallet';

const DEFAULT_PUBLIC_APP_ORIGIN = 'http://localhost:5173';

function publicAppOrigin(env: Env): string {
  const value = env.PUBLIC_APP_ORIGIN?.trim();
  return value === undefined || value === '' ? DEFAULT_PUBLIC_APP_ORIGIN : value;
}

function jwtSecret(env: Env): string | null {
  const value = env.AUTH_JWT_SECRET?.trim();
  return value === undefined || value === '' ? null : value;
}

export async function buildServices(
  env: Env,
  background?: NotificationBackground,
): Promise<AppServices> {
  const config = readConfig(env);
  const replica = new ReplicaClient(env.REPLICA);
  const events = new EventPublisher(env.HUB);
  const orchestrator = new OrchestratorClient(env.ORCHESTRATOR);
  // Only scan WORKPEG_KV when outbound Workpeg writing is enabled; avoids KV list I/O on every request in local dev.
  const inboundKeys =
    config.dataMode === 'workpeg' ? await loadInboundKeys(env) : readInboundKeys(env);

  const writer =
    config.dataMode === 'workpeg'
      ? (await import('../agents/adapters/writer')).createOutboundWriter({
          env,
          config,
          replica,
          inboundKeys,
        })
      : null;

  const mail = readMailConfig(env);
  const notifications = new NotificationService(
    env.AUTH_DB,
    mail,
    publicAppOrigin(env),
    background,
  );
  const auth = new AuthService(
    env.AUTH_DB,
    jwtSecret(env),
    publicAppOrigin(env),
    readGoogleOAuthConfig(env),
    readGoogleTokenEncryptionKey(env),
    notifications,
  );
  const calendar = new GoogleCalendarSyncService(
    env.AUTH_DB,
    auth,
    readGoogleOAuthConfig(env),
    replica,
    publicAppOrigin(env),
  );
  const economics = new EconomicsService(env.AUTH_DB);
  const operatorAuth = new OperatorAuthService(env.AUTH_DB, jwtSecret(env), config, auth);
  const operations = new OperationsService(
    env.AUTH_DB,
    replica,
    events,
    economics,
    operatorAuth,
    writer,
  );
  const wallet = new WalletService(env.AUTH_DB);
  const analytics = new PilotAnalyticsService(env.AUTH_DB, replica);

  const travelDocuments = new TripTravelDocumentsService(
    env.AUTH_DB,
    config,
    notifications,
    publicAppOrigin(env),
  );
  const trips = new TripService({
    replica,
    events,
    config,
    env,
    writer,
    calendar,
    notifications,
    operations,
    travelDocuments,
  });
  const reports = new TravelerReportsService(
    env.AUTH_DB,
    trips,
    economics,
    wallet,
    analytics,
    operatorAuth,
  );
  const assistants = new AssistantMarketplaceService(
    env.AUTH_DB,
    env.IDENTITY_DOCS,
    jwtSecret(env),
    config,
    auth,
    replica,
    trips,
  );
  const emergencies = new EmergencyService(env.AUTH_DB, notifications);
  const claims = new ClaimService(
    env.AUTH_DB,
    env.IDENTITY_DOCS,
    wallet,
    notifications,
    emergencies,
  );

  return {
    config,
    replica,
    events,
    orchestrator,
    trips,
    travelDocuments,
    travelReadiness: new TravelReadinessService(env.AUTH_DB, config.amadeus),
    touristSites: new TouristSitesService(config.geoapifyApiKey),
    discover: new DiscoverService(config),
    tripDiscover: new TripDiscoveryService(config),
    proposalQuotes: new ProposalQuotesService(config, economics, replica),
    sync: new SyncService({ replica, events, orchestrator, db: env.AUTH_DB }),
    operator: new OperatorService({ replica }),
    operatorAuth,
    economics,
    operations,
    wallet,
    reports,
    analytics,
    simulators: new SimulatorService({ replica, events, orchestrator }),
    agentLogs: new AgentLogService({ replica, namespace: env.REPLICA }),
    payments: new PaymentService({
      replica,
      events,
      config,
      orchestrator,
      notifications,
      operations,
      wallet,
      authDb: env.AUTH_DB,
    }),
    payouts: new PayoutService({ db: env.AUTH_DB, config }),
    auth,
    assistants,
    calendar,
    voice: new VoiceSessionService(config),
    notifications,
    forms: new InquiryFormsService({
      db: env.AUTH_DB,
      mail,
      publicAppOrigin: publicAppOrigin(env),
    }),
    blogs: new BlogService({
      db: env.AUTH_DB,
      ...(env.BLOG_MEDIA === undefined ? {} : { bucket: env.BLOG_MEDIA }),
      publicAppOrigin: publicAppOrigin(env),
    }),
    notebook: new NotebookService(env.AUTH_DB),
    tourismReports: new TourismReportService(env.AUTH_DB),
    emergencies,
    claims,
    community: new CommunityChatService(env.AUTH_DB),
  };
}
