/**
 * Rendering of trip steps, shared by the Quote page (whole itinerary) and MyTrip (today only).
 *
 * A step is whatever the backend already resolved for display: `title`, `description` and the
 * `touristNotes` attached to its route (long-drive fatigue, passport/visa…). The UI never derives
 * a title from a ref and never invents a note: if the API did not send it, it is not shown.
 */
import type { TripStepView } from '@safarios/shared';
import { timeRange, touristFacingLabel } from '../lib/format';
import { Pill } from './ui';

const KIND_LABEL: Record<TripStepView['kind'], string> = {
  transfer: 'Drive',
  activity: 'Activity',
  night: 'Night',
};

const KIND_TONE = {
  transfer: 'neutral',
  activity: 'brand',
  night: 'accent',
} as const;

/** One step: time, kind, title, description and its tourist notes. */
export function StepItem({ step }: { step: TripStepView }) {
  const range = timeRange(step.startAt, step.endAt);
  return (
    <li className="flex gap-3 py-3">
      <div className="w-14 shrink-0 pt-0.5 text-xs font-semibold tabular-nums text-ink-soft">
        {range === '' ? '—' : range}
      </div>
      <div className="min-w-0 flex-1">
        <div className="flex flex-wrap items-center gap-2">
          <Pill tone={KIND_TONE[step.kind]}>{KIND_LABEL[step.kind]}</Pill>
          <p className="font-semibold leading-snug text-ink">{touristFacingLabel(step.title)}</p>
        </div>
        {step.description === null ? null : (
          <p className="mt-0.5 text-sm text-ink-soft">{step.description}</p>
        )}
        {step.touristNotes.length === 0 ? null : (
          <ul className="mt-2 flex flex-col gap-1">
            {step.touristNotes.map((note) => (
              <li
                key={note}
                className="rounded-lg border border-accent/25 bg-accent-soft px-2.5 py-1.5 text-xs text-accent"
              >
                <span className="font-semibold">Note for you: </span>
                {note}
              </li>
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

/** Every step, grouped by day, in the order the API sent them. */
export function ItineraryDays({ steps }: { steps: readonly TripStepView[] }) {
  if (steps.length === 0) {
    return (
      <p className="text-sm text-ink-soft">
        The itinerary is not ready yet. The planner is still working on it.
      </p>
    );
  }
  const days = new Map<number, TripStepView[]>();
  for (const step of steps) {
    const existing = days.get(step.day);
    if (existing === undefined) days.set(step.day, [step]);
    else existing.push(step);
  }
  return (
    <ol className="flex flex-col gap-4">
      {[...days.entries()].map(([day, daySteps]) => (
        <li key={day}>
          <h3 className="mb-1 text-sm font-bold uppercase tracking-wide text-ink-soft">
            Day {String(day)}
          </h3>
          <ol className="divide-y divide-line rounded-card border border-line bg-surface px-3">
            {daySteps.map((step) => (
              <StepItem key={step.stepRef} step={step} />
            ))}
          </ol>
        </li>
      ))}
    </ol>
  );
}
