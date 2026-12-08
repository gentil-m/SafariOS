/**
 * "This link is not valid" — the no-auth access failure (§B of the brief).
 *
 * There is no login: the trip token *is* the access. When it is missing, wrong, expired or the
 * trip is gone, every per-trip page renders this instead of a blank screen or a stack trace.
 * The wording avoids blaming the tourist and always gives a way forward.
 */
import { useTripSession } from '../lib/trip-session-context';
import { Button, Card } from './ui';

export function InvalidLink({ reason }: { reason?: string }) {
  const { clear } = useTripSession();
  return (
    <Card className="mx-auto flex max-w-xl flex-col gap-3">
      <h1 className="text-xl font-bold tracking-tight">This link is not valid</h1>
      <p className="text-sm text-ink-soft">
        {reason ??
          'We could not open this trip. The link may have been copied incorrectly, or it belongs to another browser.'}
      </p>
      <p className="text-sm text-ink-soft">
        Nothing is lost: your quote and deposit stay with Safari OS. Start again below, or contact
        us and we will pick the trip up by hand.
      </p>
      <div className="flex flex-wrap gap-2 pt-1">
        <Button onClick={() => window.location.assign('/trip')}>Start a new request</Button>
        <Button variant="secondary" onClick={clear}>
          Forget this trip on this device
        </Button>
      </div>
      <p className="text-xs text-ink-soft">
        Safari OS ·{' '}
        <a className="underline" href="mailto:hello@safarios.example">
          hello@safarios.example
        </a>
      </p>
    </Card>
  );
}
