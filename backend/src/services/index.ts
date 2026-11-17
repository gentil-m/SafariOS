/**
 * Dependency wiring for one request.
 *
 * One instance per request (never module-level state): a Durable Object stub and the services
 * built on it are cheap, and per-request construction keeps the Worker stateless across isolates.
 */

import type { AppServices } from '../app-env';
import { OrchestratorClient } from '../do/orchestrator';
import { type Env, readConfig, readInboundKeys } from '../env';
import { PaymentService } from '../payments/service';
import { AgentLogService } from './agent-logs';
import { EventPublisher } from './events';
import { OperatorService } from './operator';
import { ReplicaClient } from './replica-client';
import { SimulatorService } from './simulator';
import { SyncService } from './sync';
import { TripService } from './trips/service';

export function buildServices(env: Env): AppServices {
  const config = readConfig(env);
  const replica = new ReplicaClient(env.REPLICA);
  const events = new EventPublisher(env.HUB);
  const orchestrator = new OrchestratorClient(env.ORCHESTRATOR);
  // Reading the inbound keys here validates the secret's shape once per request.
  void readInboundKeys(env);

  return {
    config,
    replica,
    events,
    orchestrator,
    trips: new TripService({ replica, events, config, env }),
    sync: new SyncService({ replica, events, orchestrator }),
    operator: new OperatorService({ replica }),
    simulators: new SimulatorService({ replica, events, orchestrator }),
    agentLogs: new AgentLogService({ replica, namespace: env.REPLICA }),
    payments: new PaymentService({ replica, events, config, orchestrator }),
  };
}
