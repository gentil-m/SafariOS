import { describe, expect, it } from 'vitest';
import { describeItineraryProse, planDeterministically } from '../src/agents/planner';
import { loadCatalogue } from '../src/domain/catalogue';
import { createFixedClock } from './support/memory';
import { DEMO_NOW, loadSeedWorld } from './support/seed';

const GORILLA = 'act_01M3TC5HZ80000000000000001';

describe('describeItineraryProse', () => {
  it('names only activities present on the validated itinerary', async () => {
    const world = loadSeedWorld();
    const context = { ...world.context, clock: createFixedClock(DEMO_NOW) };
    const withoutGorilla = await planDeterministically(
      {
        text: '6 days in Rwanda, gorillas and Lake Kivu, 2 people, $4,000. We arrive in Kigali on 5 December.',
        facts: { budget_cents: 400_000 },
      },
      { ...context, facts: { budget_cents: 400_000 } },
      { dropActivityRefs: [GORILLA] },
    );
    const catalogue = await loadCatalogue(context);
    const prose = describeItineraryProse(withoutGorilla.output, catalogue);
    const [headline, honestyLine, ...days] = prose.split('\n');
    expect(headline?.toLowerCase()).not.toContain('gorilla');
    expect(honestyLine).toMatch(/gorilla trek was removed/i);
    expect(days.join('\n').toLowerCase()).not.toContain('gorilla');
    expect(prose).toContain('Lake');
  });
});
