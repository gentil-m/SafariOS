/**
 * Deterministic request extraction (prompt.md §10, Planner `extract_request`).
 *
 * The Planner tool `extract_request` exists so the model does not have to guess numbers: this
 * module parses the tourist's words into pax, days, budget (integer cents) and the places /
 * activities they mentioned. It is deliberately dependency-free and fully deterministic — the
 * same sentence always yields the same structured request, which is what makes the demo
 * reproducible and the fallback path identical to the LLM path.
 *
 * Everything it cannot find is `null`, never a guessed default: the caller decides (and the
 * Planner asks the tourist when a value is truly required).
 */

/** What the extractor understood. Every field is optional-by-null; nothing is invented. */
export interface ExtractedRequest {
  /** Travellers, when stated ("2 people", "we are two", "family of six"). */
  readonly pax: number | null;
  /** Trip length in days, when stated ("6 days", "ten days", "a week"). */
  readonly days: number | null;
  /** Budget in integer US cents, when stated ("$4,000", "4000 USD"). */
  readonly budgetCents: number | null;
  /** Start date (`YYYY-MM-DD`) when stated in an unambiguous form. */
  readonly startDate: string | null;
  /** Place names the tourist used, as written. */
  readonly placeMentions: readonly string[];
  /** Activity interests found, as canonical keys (`gorilla`, `kivu`, `akagera`…). */
  readonly interests: readonly string[];
  /** `true` when the tourist asked to reduce the price ("cheaper", "moins cher", "budget"). */
  readonly wantsCheaper: boolean;
  /** `true` when the tourist asked for a better comfort tier ("upgrade", "luxury"). */
  readonly wantsUpgrade: boolean;
  /** Language of the message, a BCP-47-ish tag the agents echo back (§10: answer in their language). */
  readonly language: string;
  /** Raw text, trimmed, for the trip row. */
  readonly text: string;
}

const WORD_NUMBERS: Readonly<Record<string, number>> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  un: 1,
  une: 1,
  deux: 2,
  trois: 3,
  quatre: 4,
  cinq: 5,
  six_: 6,
  sept: 7,
  huit: 8,
  neuf: 9,
  dix: 10,
  on1: 1,
};

/** Canonical interests and the words that trigger them (English + French). */
const INTEREST_PATTERNS: readonly { readonly key: string; readonly words: readonly string[] }[] = [
  { key: 'gorilla', words: ['gorilla', 'gorille', 'gorilles', 'volcanoes', 'volcans', 'musanze'] },
  {
    key: 'kivu',
    words: ['kivu', 'rubavu', 'gisenyi', 'karongi', 'kibuye', 'lake', 'lac', 'beach'],
  },
  { key: 'akagera', words: ['akagera', 'safari', 'game drive', 'big five', 'ihema'] },
  {
    key: 'nyungwe',
    words: ['nyungwe', 'chimp', 'chimpanzee', 'chimpanzés', 'canopy', 'forest', 'forêt'],
  },
  { key: 'kigali', words: ['kigali', 'memorial', 'city tour', 'genocide'] },
  { key: 'huye', words: ['huye', 'butare', 'museum', 'musée'] },
];

/** Place mentions we can recognise verbatim; resolved to refs later against `locations`. */
const PLACE_PATTERNS: readonly string[] = [
  'kigali international airport',
  'kgl',
  'kigali',
  'musanze',
  'ruhengeri',
  'volcanoes',
  'rubavu',
  'gisenyi',
  'karongi',
  'kibuye',
  'nyungwe',
  'akagera',
  'huye',
  'butare',
  'goma',
];

const CHEAPER_WORDS = [
  'cheaper',
  'cheap',
  'reduce the price',
  'moins cher',
  'économique',
  'economique',
];
const UPGRADE_WORDS = [
  'upgrade',
  'luxury',
  'luxe',
  'better hotel',
  'nicer',
  'meilleur hôtel',
  'premium',
];

function numberFromToken(token: string): number | null {
  const digits = Number(token);
  if (Number.isInteger(digits) && digits > 0) return digits;
  return WORD_NUMBERS[token.toLowerCase()] ?? null;
}

/**
 * Parses a money mention into integer cents.
 *
 * Handles `$4,000`, `4,000 USD`, `4000$`, `4 000 dollars`, `1.5k`, `$4.5k`. A bare number is only
 * read as money when a currency marker is adjacent — otherwise "6 days" would become a budget.
 */
export function parseBudgetCents(text: string): number | null {
  const currencyAfter = /(\d[\d\s,_.]*)\s*(?:k\b)?\s*(?:usd|dollars?|dollar|\\$)/gi;
  const currencyBefore = /(?:usd|\$)\s*(\d[\d\s,_.]*)\s*(k\b)?/gi;

  const read = (raw: string, thousandsSuffix: string | undefined): number | null => {
    const cleaned = raw.replace(/[\s,_]/g, '');
    if (cleaned === '' || cleaned === '.') return null;
    // A single dot followed by exactly three digits is a thousands separator ("4.000").
    const normalised = /^\d+\.\d{3}$/.test(cleaned) ? cleaned.replace('.', '') : cleaned;
    const value = Number(normalised);
    if (!Number.isFinite(value) || value <= 0) return null;
    const scaled = thousandsSuffix === undefined ? value : value * 1000;
    return Math.round(scaled * 100);
  };

  for (const match of text.matchAll(currencyAfter)) {
    const value = read(match[1] ?? '', match[2]);
    if (value !== null) return value;
  }
  for (const match of text.matchAll(currencyBefore)) {
    const value = read(match[1] ?? '', match[2]);
    if (value !== null) return value;
  }
  return null;
}

/** Parses "6 days", "six days", "a week", "10 jours", "two weeks". */
export function parseDays(text: string): number | null {
  const lower = text.toLowerCase();
  const weeks = /(\d+|one|two|three|four|une?|deux|trois)\s*(?:weeks?|semaines?)/.exec(lower);
  if (weeks !== null) {
    const count = numberFromToken(weeks[1] ?? '');
    if (count !== null) return count * 7;
  }
  const explicit =
    /(\d+|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|un|une|deux|trois|quatre|cinq|sept|huit|neuf|dix)\s*(?:days?|jours?|nights?|nuits?)/.exec(
      lower,
    );
  if (explicit !== null) return numberFromToken(explicit[1] ?? '');
  if (/\ba week\b/.test(lower)) return 7;
  return null;
}

/** Parses the party size: "2 people", "two of us", "family of six", "nous sommes deux". */
export function parsePax(text: string): number | null {
  const lower = text.toLowerCase();
  const patterns: readonly RegExp[] = [
    /(\d+)\s*(?:persons?|people|pax|adults?|travell?ers?|guests?|voyageurs?|personnes?|adultes?)/,
    /(?:family|groupe?|group|party)\s+of\s+(\d+|one|two|three|four|five|six|seven|eight|nine|ten)/,
    /(?:famille|groupe)\s+de\s+(\d+|un|une|deux|trois|quatre|cinq|six|sept|huit|neuf|dix)/,
    /(?:we are|we're|nous sommes|on est)\s+(\d+|one|two|three|four|five|six|un|une|deux|trois|quatre|cinq|six)/,
    /(\d+)\s*(?:of us|d'entre nous)/,
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(lower);
    if (match === null) continue;
    const count = numberFromToken(match[1] ?? '');
    if (count !== null && count <= 30) return count;
  }
  return null;
}

/**
 * Parses a start date written as `2026-12-05`, `5 December 2026`, `5 December`, `Dec 5`.
 *
 * A year is optional: when the message omits it, `referenceYear` is used (the caller passes the
 * trip-planning year, so "5 December" means 5 December of the year the tourist is writing). Without
 * a reference year the date is left unparsed rather than guessed.
 */
export function parseStartDate(text: string, referenceYear?: number): string | null {
  const iso = /\b(\d{4}-\d{2}-\d{2})\b/.exec(text);
  if (iso !== null) return iso[1] ?? null;

  const months = [
    'january',
    'february',
    'march',
    'april',
    'may',
    'june',
    'july',
    'august',
    'september',
    'october',
    'november',
    'december',
  ];
  const monthPattern = months
    .map((name, index) => `${name.slice(0, 3)}(?:${name.slice(3)})?|${String(index + 1)}`)
    .join('|');
  const dayFirst = new RegExp(
    `\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?(${monthPattern})[a-z]*\\.?\\s*(\\d{4})?\\b`,
    'i',
  );
  const monthFirst = new RegExp(
    `\\b(${monthPattern})[a-z]*\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b`,
    'i',
  );

  const readMonth = (token: string): number | null => {
    const lower = token.toLowerCase();
    const numeric = Number(lower);
    if (Number.isInteger(numeric) && numeric >= 1 && numeric <= 12) return numeric;
    const index = months.findIndex((name) => name.startsWith(lower.slice(0, 3)));
    return index === -1 ? null : index + 1;
  };

  const dayFirstMatch = dayFirst.exec(text);
  if (dayFirstMatch !== null) {
    const day = Number(dayFirstMatch[1]);
    const month = readMonth(dayFirstMatch[2] ?? '');
    const explicitYear = dayFirstMatch[3] === undefined ? null : Number(dayFirstMatch[3]);
    const year = explicitYear ?? referenceYear ?? null;
    if (month !== null && Number.isInteger(day) && year !== null) {
      return `${String(year)}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  const monthFirstMatch = monthFirst.exec(text);
  if (monthFirstMatch !== null) {
    const month = readMonth(monthFirstMatch[1] ?? '');
    const day = Number(monthFirstMatch[2]);
    if (month !== null && Number.isInteger(day) && referenceYear !== undefined) {
      return `${String(referenceYear)}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
    }
  }
  return null;
}

/** Very small language hint, enough to answer in the tourist's language (§10). */
export function detectLanguage(text: string): string {
  const lower = ` ${text.toLowerCase()} `;
  if (/\b(bonjour|merci|nous|je |vous |avec|pour|voyage|hôtel|cher|jours)\b/.test(lower))
    return 'fr';
  if (/\b(muraho|amahoro|ndashaka|turajya)\b/.test(lower)) return 'rw';
  if (/\b(hola|gracias|viaje|días|somos)\b/.test(lower)) return 'es';
  if (/\b(guten tag|danke|reise|tage|wir)\b/.test(lower)) return 'de';
  return 'en';
}

/**
 * Extracts everything the Planner needs from one message. `text` is the tourist's own words
 * (verbatim) and is never rewritten — the trip row stores it untouched.
 */
export function extractRequest(
  text: string,
  options: { readonly referenceYear?: number } = {},
): ExtractedRequest {
  const lower = text.toLowerCase();
  const interests = INTEREST_PATTERNS.filter((interest) =>
    interest.words.some((word) => lower.includes(word)),
  ).map((interest) => interest.key);

  const places = PLACE_PATTERNS.filter((place) => lower.includes(place));

  return {
    pax: parsePax(text),
    days: parseDays(text),
    budgetCents: parseBudgetCents(text),
    startDate: parseStartDate(text, options.referenceYear),
    placeMentions: [...new Set(places)],
    interests: [...new Set(interests)],
    wantsCheaper: CHEAPER_WORDS.some((word) => lower.includes(word)),
    wantsUpgrade: UPGRADE_WORDS.some((word) => lower.includes(word)),
    language: detectLanguage(text),
    text: text.trim(),
  };
}

/**
 * Merges a follow-up message into a previous extraction (`trip.message`, prompt.md §10.1).
 *
 * A revision only overrides what it actually states: "cheaper hotel in Rubavu" keeps the pax,
 * the dates and the number of days, and only flips the comfort preference. Without this the
 * Planner would rebuild a 2-person trip as an unspecified one.
 */
export function mergeRequests(
  previous: ExtractedRequest,
  update: ExtractedRequest,
): ExtractedRequest {
  return {
    pax: update.pax ?? previous.pax,
    days: update.days ?? previous.days,
    budgetCents: update.budgetCents ?? previous.budgetCents,
    startDate: update.startDate ?? previous.startDate,
    placeMentions:
      update.placeMentions.length === 0 ? previous.placeMentions : update.placeMentions,
    interests: [...new Set([...previous.interests, ...update.interests])],
    wantsCheaper: update.wantsCheaper || previous.wantsCheaper,
    wantsUpgrade: update.wantsUpgrade || previous.wantsUpgrade,
    language: update.language === 'en' ? previous.language : update.language,
    text: `${previous.text}\n${update.text}`.trim(),
  };
}
