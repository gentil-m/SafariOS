/**
 * API barrel: every request/response schema of prompt.md section 11.
 *
 * Route → schema map (each pair is validated on both sides):
 *  - `GET  /api/auth/place`                 lat, lon → accountPlaceSchema
 *  - `GET  /api/auth/google/start`          → redirect
 *  - `GET  /api/auth/google/callback`       → redirect + session
 *  - `GET  /api/auth/me`                    → authUserSchema
 *  - `PATCH /api/auth/onboarding/profile`   onboardingProfileBodySchema → authUserSchema
 *  - `PUT  /api/auth/onboarding/payment`    onboardingPaymentBodySchema → authUserSchema
 *  - `PUT  /api/auth/onboarding/companion`  onboardingCompanionBodySchema → authUserSchema
 *  - `POST /api/auth/onboarding/finish`     onboardingLegalBodySchema → authUserSchema
 *  - `POST /api/auth/logout`                → logoutResponseSchema
 *  - `GET  /api/auth/notifications`          → notificationsResponseSchema
 *  - `POST /api/auth/notifications/:id/read` → markNotificationReadResponseSchema
 *  - `GET  /api/auth/settings`              → clientSettingsSchema
 *  - `PATCH /api/auth/settings`             clientSettingsPatchSchema → clientSettingsSchema
 *  - `POST /api/auth/telegram/link`         → telegramLinkResponseSchema
 *  - `POST /api/auth/telegram/unlink`       → telegramUnlinkResponseSchema
 *  - `POST /api/auth/whatsapp/link`         → whatsappLinkResponseSchema
 *  - `POST /api/auth/whatsapp/unlink`       → whatsappUnlinkResponseSchema
 *  - `POST /api/discover`                   discoverRequestSchema → discoverResponseSchema
 *  - `POST /api/travel-readiness`           travelReadinessRequestSchema → travelReadinessResponseSchema
 *  - `POST /api/trips/request`              tripRequestBodySchema → tripRequestResponseSchema
 *  - `GET  /api/trips/requests`             → tripRequestsResponseSchema
 *  - `POST /api/trips/:ref/approve-simulate` → approveSimulateTripResponseSchema
 *  - `GET  /api/trips/:ref`                 → tripViewSchema
 *  - `POST /api/trips/:ref/messages`        tripMessageBodySchema → tripMessageResponseSchema
 *  - `POST /api/trips/:ref/quote/accept`    acceptQuoteBodySchema → acceptQuoteResponseSchema
 *  - `POST /api/trips/:ref/payments`        createPaymentBodySchema → createPaymentResponseSchema
 *  - `POST /api/payments`                   createPaymentIntentBodySchema → paymentIntentResponseSchema
 *  - `GET  /api/payments/:ref`              → paymentIntentResponseSchema
 *  - `GET  /api/payouts`                    → payoutListResponseSchema
 *  - `POST /api/payouts`                    createPayoutBodySchema → payoutStatusResponseSchema
 *  - `GET  /api/payouts/:ref`               → payoutStatusResponseSchema
 *  - `POST /api/payouts/:ref/approve`       payoutActionBodySchema → payoutStatusResponseSchema
 *  - `POST /api/payouts/:ref/send`          payoutActionBodySchema → payoutStatusResponseSchema
 *  - `POST /api/payouts/:ref/cancel`        payoutActionBodySchema → payoutStatusResponseSchema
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
 *
 * Inquiry forms ("Formulaires de renseignement"), owner side under `/api/forms`, public side
 * under `/api/public/forms`:
 *  - `GET    /api/forms`                    → inquiryFormsResponseSchema
 *  - `POST   /api/forms`                    inquiryFormCreateBodySchema → inquiryFormViewSchema
 *  - `GET    /api/forms/:ref`               → inquiryFormDetailSchema
 *  - `PUT    /api/forms/:ref`               inquiryFormUpdateBodySchema → inquiryFormViewSchema
 *  - `PATCH  /api/forms/:ref`               inquiryFormStatusBodySchema → inquiryFormViewSchema
 *  - `DELETE /api/forms/:ref`               → okSchema
 *  - `GET    /api/public/forms/:slug`       → publicInquiryFormSchema
 *  - `POST   /api/public/forms/:slug/responses` inquirySubmissionBodySchema → inquirySubmissionResponseSchema
 *  - `POST   /api/forms/ai-generate`         inquiryFormAiGenerateBodySchema → inquiryFormAiDraftSchema
 *
 * Blog authoring under `/api/blogs`, public reading under `/api/public/blog`:
 *  - `GET    /api/blogs`                     → blogPostsResponseSchema
 *  - `POST   /api/blogs`                     blogPostDraftSchema → blogPostViewSchema
 *  - `GET    /api/blogs/:blogRef`            → blogPostViewSchema
 *  - `PUT    /api/blogs/:blogRef`            blogPostDraftSchema → blogPostViewSchema
 *  - `POST   /api/blogs/ai-draft`            blogAiDraftRequestSchema → blogAiDraftSchema
 *  - `POST   /api/blogs/media`               multipart image → blogMediaUploadResponseSchema
 *  - `GET    /api/public/blog/:slug`         → publicBlogPostSchema
 *  - `POST   /api/public/blog/:slug/comments` blogCommentCreateBodySchema → blogCommentCreatedSchema
 *
 * Speech & text translator under `/api/translator`:
 *  - `POST   /api/translator/translate`       translateSpeechRequestSchema → translateSpeechResponseSchema
 *  - `POST   /api/translator/translate-audio` translateAudioRequestSchema → translateSpeechResponseSchema
 *
 * Tourist notebook under `/api/notebook`:
 *  - `GET    /api/notebook`                   → notebookListResponseSchema
 *  - `POST   /api/notebook`                   notebookCreateBodySchema → touristNoteSchema
 *  - `PATCH  /api/notebook/:noteRef`          notebookUpdateBodySchema → touristNoteSchema
 *  - `DELETE /api/notebook/:noteRef`          → okSchema
 *  - `POST   /api/notebook/transcribe`        notebookTranscribeRequestSchema → notebookTranscribeResponseSchema
 *
 * Tourism reports under `/api/tourism-reports`:
 *  - `GET    /api/tourism-reports`            → tourismReportsListResponseSchema
 *  - `POST   /api/tourism-reports`            tourismReportCreateBodySchema → tourismReportSchema
 *  - `PATCH  /api/tourism-reports/:reportRef` tourismReportUpdateBodySchema → tourismReportSchema
 *  - `DELETE /api/tourism-reports/:reportRef` → okSchema
 *  - `POST   /api/tourism-reports/ai-draft`   tourismReportAiDraftRequestSchema → tourismReportAiDraftResponseSchema
 */

export * from './accommodations';
export * from './assistants';
export * from './auth';
export * from './blogs';
export * from './common';
export * from './community';
export * from './discover';
export * from './economics';
export * from './emergencies-claims';
export * from './forms';
export * from './notebook';
export * from './notifications';
export * from './onboarding';
export * from './operator';
export * from './payment-card';
export * from './payment-intent';
export * from './payouts';
export * from './settings';
export * from './sim';
export * from './sync';
export * from './tourism-report';
export * from './tourist';
export * from './tourist-sites';
export * from './translator';
export * from './travel-documents';
export * from './travel-readiness';
export * from './voice';
