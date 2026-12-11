/**
 * GENERATED FILE — do not edit. Built from `seed-data/data/templates.json` by
 * `scripts/gen-templates.mjs` (run by `typecheck`, `test` and `pnpm gen:templates`).
 *
 * The four prepared itinerary templates (R12). A Worker cannot read the seed folder at
 * runtime, so they are compiled in; the agents validate each row with `parseTemplates`
 * before a run can use it.
 */

export const TEMPLATES_VERSION = "639649f64bd05bce";

/** Raw template rows, exactly as `seed-data/data/templates.json` declares them. */
export const TEMPLATE_ROWS: readonly Record<string, unknown>[] =
[
  {
    "ref": "tpl_01M3TC5HZ80000000000000001",
    "name": "Gorillas + Lake Kivu",
    "days": 6,
    "summary": "The classic first trip: two nights in Musanze for the gorillas, then Lake Kivu from Rubavu down to Karongi, back to Kigali on day 6.",
    "location_refs": [
      "loc_01M3TC5HZ80000000000000001",
      "loc_01M3TC5KXR0000000000000003",
      "loc_01M3TC5NW80000000000000005",
      "loc_01M3TC5PVG0000000000000006"
    ],
    "activity_refs": [
      "act_01M3TC5HZ80000000000000001",
      "act_01M3TC5RT00000000000000008",
      "act_01M3TC5TRG000000000000000A"
    ],
    "nights": [
      {
        "day": 1,
        "location_ref": "loc_01M3TC5HZ80000000000000001",
        "tier": "mid"
      },
      {
        "day": 2,
        "location_ref": "loc_01M3TC5KXR0000000000000003",
        "tier": "mid"
      },
      {
        "day": 3,
        "location_ref": "loc_01M3TC5KXR0000000000000003",
        "tier": "mid"
      },
      {
        "day": 4,
        "location_ref": "loc_01M3TC5NW80000000000000005",
        "tier": "mid"
      },
      {
        "day": 5,
        "location_ref": "loc_01M3TC5PVG0000000000000006",
        "tier": "mid"
      }
    ],
    "transfers": [
      {
        "day": 1,
        "from": "loc_01M3TC5JYG0000000000000002",
        "to": "loc_01M3TC5HZ80000000000000001"
      },
      {
        "day": 2,
        "from": "loc_01M3TC5HZ80000000000000001",
        "to": "loc_01M3TC5KXR0000000000000003"
      },
      {
        "day": 4,
        "from": "loc_01M3TC5KXR0000000000000003",
        "to": "loc_01M3TC5NW80000000000000005"
      },
      {
        "day": 5,
        "from": "loc_01M3TC5NW80000000000000005",
        "to": "loc_01M3TC5PVG0000000000000006"
      },
      {
        "day": 6,
        "from": "loc_01M3TC5PVG0000000000000006",
        "to": "loc_01M3TC5HZ80000000000000001"
      }
    ],
    "notes": "One gorilla trek per traveller, minimum age 15. Book the permit before the lodges: the daily quota is the constraint."
  },
  {
    "ref": "tpl_01M3TC5JYG0000000000000002",
    "name": "Safari OS Travel",
    "days": 3,
    "summary": "Two nights inside Akagera: a dawn game drive on the northern loop and the Lake Ihema boat trip.",
    "location_refs": [
      "loc_01M3TC5HZ80000000000000001",
      "loc_01M3TC5RT00000000000000008"
    ],
    "activity_refs": [
      "act_01M3TC5PVG0000000000000006",
      "act_01M3TC5QTR0000000000000007"
    ],
    "nights": [
      {
        "day": 1,
        "location_ref": "loc_01M3TC5RT00000000000000008",
        "tier": "mid"
      },
      {
        "day": 2,
        "location_ref": "loc_01M3TC5RT00000000000000008",
        "tier": "mid"
      }
    ],
    "transfers": [
      {
        "day": 1,
        "from": "loc_01M3TC5HZ80000000000000001",
        "to": "loc_01M3TC5RT00000000000000008"
      },
      {
        "day": 3,
        "from": "loc_01M3TC5RT00000000000000008",
        "to": "loc_01M3TC5HZ80000000000000001"
      }
    ],
    "notes": "No minimum age. The game drive needs a 4x4 with a pop-up roof; the boat trip is on the lake at 15:00."
  },
  {
    "ref": "tpl_01M3TC5KXR0000000000000003",
    "name": "Nyungwe Forest",
    "days": 4,
    "summary": "Three nights inside Nyungwe for the chimpanzees and the canopy walkway, with the long drive back to Kigali.",
    "location_refs": [
      "loc_01M3TC5HZ80000000000000001",
      "loc_01M3TC5QTR0000000000000007"
    ],
    "activity_refs": [
      "act_01M3TC5MX00000000000000004",
      "act_01M3TC5NW80000000000000005"
    ],
    "nights": [
      {
        "day": 1,
        "location_ref": "loc_01M3TC5QTR0000000000000007",
        "tier": "mid"
      },
      {
        "day": 2,
        "location_ref": "loc_01M3TC5QTR0000000000000007",
        "tier": "mid"
      },
      {
        "day": 3,
        "location_ref": "loc_01M3TC5QTR0000000000000007",
        "tier": "mid"
      }
    ],
    "transfers": [
      {
        "day": 1,
        "from": "loc_01M3TC5HZ80000000000000001",
        "to": "loc_01M3TC5QTR0000000000000007"
      },
      {
        "day": 4,
        "from": "loc_01M3TC5QTR0000000000000007",
        "to": "loc_01M3TC5HZ80000000000000001"
      }
    ],
    "notes": "Chimpanzee treks leave at 05:30, so the night before must be inside the park. Day 4 is a 5 h 30 drive: two breaks, water, motion-sickness tablets."
  },
  {
    "ref": "tpl_01M3TC5MX00000000000000004",
    "name": "Complete Rwanda",
    "days": 10,
    "summary": "The whole country in ten days: Kigali, Volcanoes, Lake Kivu, Nyungwe and Akagera, ending in Kigali.",
    "location_refs": [
      "loc_01M3TC5HZ80000000000000001",
      "loc_01M3TC5KXR0000000000000003",
      "loc_01M3TC5NW80000000000000005",
      "loc_01M3TC5PVG0000000000000006",
      "loc_01M3TC5QTR0000000000000007",
      "loc_01M3TC5RT00000000000000008"
    ],
    "activity_refs": [
      "act_01M3TC5HZ80000000000000001",
      "act_01M3TC5RT00000000000000008",
      "act_01M3TC5MX00000000000000004",
      "act_01M3TC5NW80000000000000005",
      "act_01M3TC5PVG0000000000000006",
      "act_01M3TC5QTR0000000000000007",
      "act_01M3TC5TRG000000000000000A"
    ],
    "nights": [
      {
        "day": 1,
        "location_ref": "loc_01M3TC5HZ80000000000000001",
        "tier": "mid"
      },
      {
        "day": 2,
        "location_ref": "loc_01M3TC5KXR0000000000000003",
        "tier": "mid"
      },
      {
        "day": 3,
        "location_ref": "loc_01M3TC5KXR0000000000000003",
        "tier": "mid"
      },
      {
        "day": 4,
        "location_ref": "loc_01M3TC5NW80000000000000005",
        "tier": "mid"
      },
      {
        "day": 5,
        "location_ref": "loc_01M3TC5PVG0000000000000006",
        "tier": "mid"
      },
      {
        "day": 6,
        "location_ref": "loc_01M3TC5QTR0000000000000007",
        "tier": "mid"
      },
      {
        "day": 7,
        "location_ref": "loc_01M3TC5QTR0000000000000007",
        "tier": "mid"
      },
      {
        "day": 8,
        "location_ref": "loc_01M3TC5HZ80000000000000001",
        "tier": "mid"
      },
      {
        "day": 9,
        "location_ref": "loc_01M3TC5RT00000000000000008",
        "tier": "mid"
      }
    ],
    "transfers": [
      {
        "day": 1,
        "from": "loc_01M3TC5JYG0000000000000002",
        "to": "loc_01M3TC5HZ80000000000000001"
      },
      {
        "day": 2,
        "from": "loc_01M3TC5HZ80000000000000001",
        "to": "loc_01M3TC5KXR0000000000000003"
      },
      {
        "day": 4,
        "from": "loc_01M3TC5KXR0000000000000003",
        "to": "loc_01M3TC5NW80000000000000005"
      },
      {
        "day": 5,
        "from": "loc_01M3TC5NW80000000000000005",
        "to": "loc_01M3TC5PVG0000000000000006"
      },
      {
        "day": 6,
        "from": "loc_01M3TC5PVG0000000000000006",
        "to": "loc_01M3TC5QTR0000000000000007"
      },
      {
        "day": 8,
        "from": "loc_01M3TC5QTR0000000000000007",
        "to": "loc_01M3TC5HZ80000000000000001"
      },
      {
        "day": 9,
        "from": "loc_01M3TC5HZ80000000000000001",
        "to": "loc_01M3TC5RT00000000000000008"
      },
      {
        "day": 10,
        "from": "loc_01M3TC5RT00000000000000008",
        "to": "loc_01M3TC5HZ80000000000000001"
      }
    ],
    "notes": "Ten days is the minimum for this loop: day 8 (Nyungwe → Kigali) and day 10 (Akagera → Kigali) are long drives. A minibus suits families; gorillas still need a 4x4 for the last track to Kinigi."
  }
];

/** Number of templates compiled in (4); asserted by the backend tests. */
export const TEMPLATE_COUNT = 4;
