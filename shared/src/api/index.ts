/**
 * API barrel: every request/response schema of prompt.md section 11.
 *
 * Route → schema map (each pair is validated on both sides):
 *  - `POST /api/auth/register`              registerBodySchema → registerResponseSchema
 *  - `POST /api/auth/login`                 loginBodySchema → authSessionResponseSchema
 *  - `GET  /api/auth/me`                    → authUserSchema
 *  - `POST /api/auth/verify-email`          verifyEmailBodySchema → authUserSchema
 *  - `POST /api/auth/logout`                → logoutResponseSchema
 *  - `POST /api/discover`                   discoverRequestSchema → discoverResponseSchema
 *  - `POST /api/trips/request`              tripRequestBodySchema → tripRequestResponseSchema
 *  - `GET  /api/trips/:ref`                 → tripViewSchema
 *  - `POST /api/trips/:ref/messages`        tripMessageBodySchema → tripMessageResponseSchema
 *  - `POST /api/trips/:ref/quote/accept`    acceptQuoteBodySchema → acceptQuoteResponseSchema
 *  - `POST /api/trips/:ref/payments`        createPaymentBodySchema → createPaymentResponseSchema
 *  - `GET  /api/trips/:ref/today`           → todayProgrammeSchema
 *  - `POST /api/trips/:ref/assistant`       assistantQuestionBodySchema → assistantAnswerResponseSchema
 *  - `POST /api/webhooks/flutterwave`       flutterwaveWebhookSchema → webhookAckSchema
 *  - `POST /sync/snapshot`                  snapshotBodySchema → snapshotResponseSchema
 *  - `POST /sync/delta`                     deltaBodySchema → deltaResponseSchema
 *  - `GET  /sync/orders`                    ordersQuerySchema → ordersResponseSchema
 *  - `POST /sync/orders/:ref/claim`         refParamSchema → claimOrderResponseSchema (409 conflict)
 *  - `POST /sync/order-result`              orderResultBodySchema → orderResultResponseSchema
 *  - `GET  /sync/status`                    → syncStatusResponseSchema
 *  - `POST /api/operator/commands`          operatorCommandBodySchema → operatorCommandResponseSchema
 *  - `POST /api/sim/flight-delay`           flightDelayBodySchema → simAckSchema
 *  - `POST /api/sim/vehicle-breakdown`      vehicleBreakdownBodySchema → simAckSchema
 *  - `POST /api/sim/park-closed`            parkClosedBodySchema → simAckSchema
 *  - `POST /api/sim/channel-message`        channelMessageBodySchema → channelMessageResponseSchema
 *  - `GET  /api/agent-logs`                 agentLogsQuerySchema → agentLogsResponseSchema
 *  - `GET  /health`                         → healthResponseSchema
 *  - `GET  /ws`                             realtimeQuerySchema → (events.ts envelope stream)
 */
export * from './auth';
export * from './common';
export * from './discover';
export * from './operator';
export * from './sim';
export * from './sync';
export * from './tourist';
