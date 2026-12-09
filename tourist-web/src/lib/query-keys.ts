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
};
