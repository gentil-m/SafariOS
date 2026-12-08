/**
 * Two states every trip-scoped page needs, in one place so they read the same everywhere.
 *
 * The three failure shapes are genuinely different (§B of the brief):
 *  - **access** (401/403/404): the token is missing, wrong, or the trip is gone. No retry can
 *    help, so the tourist gets `InvalidLink` — never a spinner and never a stack trace.
 *  - **unreachable** (no response at all): say so and offer a retry. If the page still holds
 *    previous data it keeps rendering it (the shell also shows a global banner).
 *  - **anything else**: a real backend error, shown with its own message.
 */
import { ApiError, isAccessError, isUnreachable } from '../lib/api';
import { InvalidLink } from './invalid-link';
import { Banner, Button, Card, LoadingBlock } from './ui';

/** The shape both `TripView` and `TodayProgramme` queries satisfy. */
interface LoadableQuery {
  error: unknown;
  refetch: () => Promise<unknown>;
}

/** Loading placeholder for a whole page. */
export function TripLoading({ label }: { label: string }) {
  return (
    <Card>
      <LoadingBlock label={label} />
    </Card>
  );
}

function unreachableCopy(): string {
  const base =
    'Safari OS is not answering right now. Nothing is lost — your trip is still with us and this page keeps trying.';
  if (import.meta.env.DEV) {
    return `${base} From the repo root, start the Worker with npm run dev:api (port 8787), or npm run dev to run the API and this app together.`;
  }
  return base;
}

/** Error state: the invalid-link page for access failures, a retryable banner otherwise. */
export function TripError({ query, title }: { query: LoadableQuery; title: string }) {
  if (isAccessError(query.error)) return <InvalidLink />;

  const message = isUnreachable(query.error)
    ? unreachableCopy()
    : query.error instanceof ApiError
      ? query.error.message
      : 'Something unexpected happened while loading this page.';

  return (
    <Banner
      tone="error"
      title={title}
      action={
        <Button
          variant="secondary"
          onClick={() => {
            void query.refetch();
          }}
        >
          Try again
        </Button>
      }
    >
      {message}
    </Banner>
  );
}
