/**
 * TanStack Query keys, in one place so an invalidation can never miss a cache entry.
 *
 * `trip` and `today` are per trip ref: the token is not part of the key (it never changes for a
 * given trip during a session, and putting a credential in a cache key invites it into devtools).
 */
export const queryKeys = {
  trip: (tripRef: string) => ['trip', tripRef] as const,
  tripRequests: ['trip-requests'] as const,
  payment: (tripRef: string, paymentRef: string) => ['payment', tripRef, paymentRef] as const,
  today: (tripRef: string) => ['today', tripRef] as const,
  agentLogs: (tripRef: string) => ['agent-logs', tripRef] as const,
  /** Inquiry forms owned by the signed-in account. */
  forms: ['inquiry-forms'] as const,
  /** Durable notifications owned by the signed-in account. */
  notifications: ['account-notifications'] as const,
  form: (formRef: string) => ['inquiry-form', formRef] as const,
  /** A public form by slug; cached so re-opening a shared link does not refetch instantly. */
  publicForm: (slug: string) => ['public-inquiry-form', slug] as const,
  offers: ['economics', 'offers'] as const,
  consent: ['auth', 'consent'] as const,
  wallet: ['wallet', 'summary'] as const,
  reports: (tripRef?: string) => ['traveler-reports', tripRef ?? 'all'] as const,
  operatorTrips: ['operator', 'trips'] as const,
  operatorTrip: (tripRef: string) => ['operator', 'trip', tripRef] as const,
  operatorTourists: ['operator', 'tourists'] as const,
  operatorSyncStatus: ['operator', 'sync-status'] as const,
  operatorEconomics: ['operator', 'economics'] as const,
  operatorPools: ['operator', 'wallet', 'pools'] as const,
  operatorReports: ['operator', 'reports'] as const,
  operatorPilotMetrics: ['operator', 'pilot-metrics'] as const,
  operatorPartnerAggregates: ['operator', 'partner-aggregates'] as const,
  emergencies: ['emergencies'] as const,
  emergency: (emergencyRef: string) => ['emergencies', emergencyRef] as const,
  claims: ['claims'] as const,
  claim: (claimRef: string) => ['claims', claimRef] as const,
  operatorEmergencies: ['operator', 'emergencies'] as const,
  operatorEmergency: (emergencyRef: string) => ['operator', 'emergencies', emergencyRef] as const,
  operatorClaims: ['operator', 'claims'] as const,
  operatorClaim: (claimRef: string) => ['operator', 'claims', claimRef] as const,
  /** Outbound partner payouts (money OUT), scoped to the signed-in account. */
  payouts: ['payouts'] as const,
};
