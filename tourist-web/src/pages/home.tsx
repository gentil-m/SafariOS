/**
 * Home — the promise in one screen and one call to action (§B.1 of the brief).
 *
 * Deliberately short: this is not a marketing site. One sentence on what happens, the three
 * concrete things the tourist gets, and a single button into the chat. Everything else (quote,
 * payment, live trip) is behind the button, because a phone user wants to start, not browse.
 */
import { Link } from 'react-router';

export function HomePage() {
  return (
    <div className="flex flex-col gap-8 py-6">
      <section className="flex flex-col gap-4">
        <p className="text-xs font-bold uppercase tracking-[0.18em] text-brand">
          Rwanda, planned for you
        </p>
        <h1 className="text-3xl font-black leading-tight tracking-tight sm:text-4xl">
          Tell us the trip you are dreaming of.
          <br />
          We build it, price it and follow it with you.
        </h1>
        <p className="max-w-prose text-base text-ink-soft">
          Write it in your own words — “six days in Rwanda, gorillas and Lake Kivu, two of us,
          $4,000”. You get a day-by-day itinerary, a priced quote with nothing hidden, and a travel
          assistant who knows your trip while you are on it.
        </p>
        <div>
          <Link
            to="/chat"
            className="inline-flex min-h-12 items-center justify-center rounded-xl bg-brand px-6 py-3 text-base font-semibold text-white hover:bg-brand-strong focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-brand"
          >
            Describe my trip
          </Link>
        </div>
      </section>

      <section aria-labelledby="how-it-works" className="flex flex-col gap-3">
        <h2 id="how-it-works" className="text-sm font-bold uppercase tracking-wide text-ink-soft">
          How it works
        </h2>
        <ol className="grid gap-3 sm:grid-cols-3">
          {[
            {
              step: '1',
              title: 'Say what you want',
              body: 'One message. Dates, people, places, budget — whatever you already know.',
            },
            {
              step: '2',
              title: 'See the real trip',
              body: 'Each day, each night, each drive, with the tourist notes that matter on the road.',
            },
            {
              step: '3',
              title: 'Pay the deposit',
              body: 'Mobile Money or card. Then the trip stays live: today’s programme and alerts.',
            },
          ].map((item) => (
            <li
              key={item.step}
              className="rounded-card border border-line bg-surface p-4 shadow-sm"
            >
              <span
                aria-hidden="true"
                className="mb-2 grid size-7 place-items-center rounded-full bg-brand-soft text-sm font-bold text-brand-strong"
              >
                {item.step}
              </span>
              <p className="font-semibold">{item.title}</p>
              <p className="mt-1 text-sm text-ink-soft">{item.body}</p>
            </li>
          ))}
        </ol>
      </section>

      <section className="rounded-card border border-line bg-surface p-4">
        <p className="text-sm text-ink-soft">
          Every price comes from our own route catalogue and is shown in US dollars. If a route is
          not one we operate yet, we say so and put you in touch with an operator rather than
          inventing a number.
        </p>
      </section>
    </div>
  );
}
