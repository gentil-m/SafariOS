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
import { PaymentService } from '../payments/service';
import { loadInboundKeys } from '../workpeg/inbound-keys';
import { AgentLogService } from './agent-logs';
import { AuthService } from './auth/service';
import { DiscoverService } from './discover/service';
import { EventPublisher } from './events';
import { GoogleCalendarSyncService } from './calendar/google-sync';
import { OperatorService } from './operator';
import { ReplicaClient } from './replica-client';
import { SimulatorService } from './simulator';
import { SyncService } from './sync';
import { TripService } from './trips/service';

const DEFAULT_PUBLIC_APP_ORIGIN = 'http://localhost:5173';

function publicAppOrigin(env: Env): string {
  const value = env.PUBLIC_APP_ORIGIN?.trim();
  return value === undefined || value === '' ? DEFAULT_PUBLIC_APP_ORIGIN : value;
}

function jwtSecret(env: Env): string | null {
  const value = env.AUTH_JWT_SECRET?.trim();
  return value === undefined || value === '' ? null : value;
}

export async function buildServices(env: Env): Promise<AppServices> {
  const config = readConfig(env);
  const replica = new ReplicaClient(env.REPLICA);
  const events = new EventPublisher(env.HUB);
  const orchestrator = new OrchestratorClient(env.ORCHESTRATOR);
  const inboundKeys = await loadInboundKeys(env);
  void readInboundKeys(env);

  const writer =
    config.dataMode === 'workpeg'
      ? (await import('../agents/adapters/writer')).createOutboundWriter({
          env,
          config,
          replica,
          inboundKeys,
        })
      : null;

  const auth = new AuthService(
    env.AUTH_DB,
    jwtSecret(env),
    publicAppOrigin(env),
    readGoogleOAuthConfig(env),
    readGoogleTokenEncryptionKey(env),
  );
  const calendar = new GoogleCalendarSyncService(
    env.AUTH_DB,
    auth,
    readGoogleOAuthConfig(env),
    replica,
    publicAppOrigin(env),
  );

  return {
    config,
    replica,
    events,
    orchestrator,
    trips: new TripService({ replica, events, config, env, writer, calendar }),
    discover: new DiscoverService(config),
    sync: new SyncService({ replica, events, orchestrator }),
    operator: new OperatorService({ replica }),
    simulators: new SimulatorService({ replica, events, orchestrator }),
    agentLogs: new AgentLogService({ replica, namespace: env.REPLICA }),
    payments: new PaymentService({ replica, events, config, orchestrator }),
    auth,
    calendar,
  };
}
