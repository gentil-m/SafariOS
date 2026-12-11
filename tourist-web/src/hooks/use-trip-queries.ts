/**
 * Server-state hooks. One hook per endpoint, so a page reads like a list of what it needs.
 *
 * Every hook is disabled (and returns `null`-ish data) when there is no trip session: a page can
 * therefore always call them, and a missing session degrades to the "this link is not valid"
 * screen instead of a request with a missing token.
 */

import type {
  AcceptQuoteResponse,
  ApproveSimulateTripResponse,
  AssistantAnswerResponse,
  CreatePaymentResponse,
  TodayProgramme,
  TripRequestResponse,
  TripRequestsResponse,
  TripView,
} from '@safarios/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  acceptQuote,
  approveSimulateTrip,
  askAssistant,
  createPayment,
  getPaymentStatus,
  getToday,
  getTrip,
  getTripRequests,
  isAccessError,
  requestTrip,
  sendTripMessage,
} from '../lib/api';
import { queryKeys } from '../lib/query-keys';
import { useTripSession } from '../lib/trip-session-context';

/** A missing or rejected trip will not appear on a later poll. */
function tripRefreshInterval(query: { state: { error: unknown } }): number | false {
  return isAccessError(query.state.error) ? false : 30_000;
}

/** The trip view. `enabled` only when both ref and token are known. */
export function useTripQuery(enabled = true) {
  const { session } = useTripSession();
  return useQuery<TripView>({
    queryKey: queryKeys.trip(session?.tripRef ?? 'none'),
    queryFn: ({ signal }) => getTrip(session?.tripRef ?? '', session?.tripToken ?? '', signal),
    enabled: session !== null && enabled,
    // The realtime layer invalidates on events; a slow background refresh covers a dead socket
    // and a lost event, without ever flashing an empty screen (previous data is kept).
    refetchInterval: tripRefreshInterval,
    refetchOnWindowFocus: true,
  });
}

/** Today's programme for MyTrip. */
export function useTodayQuery() {
  const { session } = useTripSession();
  return useQuery<TodayProgramme>({
    queryKey: queryKeys.today(session?.tripRef ?? 'none'),
    queryFn: ({ signal }) => getToday(session?.tripRef ?? '', session?.tripToken ?? '', signal),
    enabled: session !== null,
    refetchInterval: tripRefreshInterval,
  });
}

/** Creates the trip, then hands the session to the caller (which persists it). */
export function useRequestTrip() {
  return useMutation<TripRequestResponse, unknown, Parameters<typeof requestTrip>[0]>({
    mutationFn: requestTrip,
  });
}

/** Lists requests belonging to the signed-in tourist account. */
export function useTripRequestsQuery(enabled = true) {
  return useQuery<TripRequestsResponse>({
    queryKey: queryKeys.tripRequests,
    queryFn: ({ signal }) => getTripRequests(signal),
    enabled,
    refetchOnWindowFocus: true,
  });
}

/** Approves a trip request by simulation (demo/dev mode) and refreshes request & trip views. */
export function useApproveSimulateTrip() {
  const queryClient = useQueryClient();
  return useMutation<ApproveSimulateTripResponse, unknown, string>({
    mutationFn: approveSimulateTrip,
    onSuccess: async (data, tripRef) => {
      queryClient.setQueryData<TripRequestsResponse>(queryKeys.tripRequests, (prev) =>
        prev === undefined
          ? prev
          : {
              ...prev,
              requests: prev.requests.map((item) => (item.tripRef === tripRef ? data.trip : item)),
            },
      );
      queryClient.setQueryData<TripView>(queryKeys.trip(tripRef), data.trip);
      await Promise.all([
        queryClient.invalidateQueries({ queryKey: queryKeys.tripRequests }),
        queryClient.invalidateQueries({ queryKey: queryKeys.trip(tripRef) }),
      ]);
    },
  });
}

/** Sends an adjustment. The trip will change asynchronously, so the cache is refreshed. */
export function useSendMessage() {
  const { session } = useTripSession();
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: async (text: string) => {
      if (session === null) throw new Error('No trip session');
      return sendTripMessage(session.tripRef, session.tripToken, text);
    },
    onSuccess: () => {
      if (session === null) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.trip(session.tripRef) });
    },
  });
}

/** Accepts a quote version, which issues the deposit invoice. */
export function useAcceptQuote() {
  const { session } = useTripSession();
  const queryClient = useQueryClient();
  return useMutation<AcceptQuoteResponse, unknown, string>({
    mutationFn: async (quoteRef: string) => {
      if (session === null) throw new Error('No trip session');
      return acceptQuote(session.tripRef, session.tripToken, { quoteRef });
    },
    onSuccess: () => {
      if (session === null) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.trip(session.tripRef) });
    },
  });
}

/** Starts a deposit payment (Mobile Money or card). */
export function useCreatePayment() {
  const { session } = useTripSession();
  const queryClient = useQueryClient();
  return useMutation<CreatePaymentResponse, unknown, Parameters<typeof createPayment>[2]>({
    mutationFn: async (body) => {
      if (session === null) throw new Error('No trip session');
      return createPayment(session.tripRef, session.tripToken, body);
    },
    onSuccess: () => {
      if (session === null) return;
      void queryClient.invalidateQueries({ queryKey: queryKeys.trip(session.tripRef) });
    },
  });
}

/** Rechecks a payment after SasPay sends the tourist back to the app. */
export function usePaymentStatusQuery(paymentRef: string | null) {
  const { session } = useTripSession();
  return useQuery<CreatePaymentResponse>({
    queryKey: queryKeys.payment(session?.tripRef ?? 'none', paymentRef ?? 'none'),
    queryFn: ({ signal }) => {
      if (session === null || paymentRef === null) throw new Error('No payment session');
      return getPaymentStatus(session.tripRef, session.tripToken, paymentRef, signal);
    },
    enabled: session !== null && paymentRef !== null,
    refetchInterval: (query) => (query.state.data?.status === 'pending' ? 2500 : false),
  });
}

/** Asks the Travel Assistant a question. Not cached: answers are conversational, not state. */
export function useAskAssistant() {
  const { session } = useTripSession();
  return useMutation<AssistantAnswerResponse, unknown, string>({
    mutationFn: async (question: string) => {
      if (session === null) throw new Error('No trip session');
      return askAssistant(session.tripRef, session.tripToken, question);
    },
  });
}
