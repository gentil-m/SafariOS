/**
 * Travel assistant — the tourist's live assistant (prompt.md §10, agent 6).
 *
 * Phase 1 answers deterministically from the trip projection: the question is classified into a
 * small set of intents (today's programme, contacts, price, notes, incidents) and answered from
 * data. That keeps R7 ("the AI never invents a price") true before any LLM exists, and the same
 * projection is what the real Travel Assistant's read tools will use.
 *
 * When the question matches nothing, the answer says so and offers the operator contact rather
 * than inventing content.
 */
import type { AssistantAnswerResponse, Itinerary } from '@safarios/shared';
import { formatUsd } from '@safarios/shared';
import { buildTripView, type TripProjectionInput } from './projection';

type Intent =
  | 'today'
  | 'contacts'
  | 'price'
  | 'notes'
  | 'incident'
  | 'itinerary'
  | 'payment'
  | 'unknown';

const KEYWORDS: readonly { intent: Intent; pattern: RegExp }[] = [
  { intent: 'today', pattern: /\b(today|now|next|programme|program|schedule|ce matin|aujourd)/i },
  { intent: 'contacts', pattern: /\b(driver|guide|phone|contact|call|chauffeur|numero)/i },
  { intent: 'price', pattern: /\b(price|cost|quote|how much|total|pay|deposit|prix|combien)/i },
  { intent: 'notes', pattern: /\b(note|visa|passport|document|bring|water|advice)/i },
  { intent: 'incident', pattern: /\b(delay|late|broken|closed|cancel|problem|retard|panne)/i },
  { intent: 'itinerary', pattern: /\b(itinerary|plan|day|days|trip|voyage|programme)/i },
  { intent: 'payment', pattern: /\b(paid|payment|invoice|receipt|paiement|facture)/i },
];

function classify(question: string): Intent {
  for (const entry of KEYWORDS) {
    if (entry.pattern.test(question)) return entry.intent;
  }
  return 'unknown';
}

/** Best-effort language tag from the question, so the client can render accordingly. */
function detectLanguage(question: string): string {
  if (/\b(le|la|les|mon|ma|merci|bonjour|quel|combien|aujourd)\b/i.test(question)) return 'fr';
  if (/\b(der|die|das|mein|danke|wie)\b/i.test(question)) return 'de';
  if (/\b(hola|gracias|cuando|donde)\b/i.test(question)) return 'es';
  return 'en';
}

/** Answers one question from the projection. Pure: same input, same answer. */
export function answerQuestion(
  input: TripProjectionInput,
  question: string,
): AssistantAnswerResponse {
  const view = buildTripView(input);
  const intent = classify(question);
  const language = detectLanguage(question);

  switch (intent) {
    case 'price': {
      if (view.quote === null) {
        return {
          answer:
            'Your quote is still being prepared. I will show the exact total here as soon as it is ready.',
          language,
          usedTools: ['get_trip'],
        };
      }
      const notes =
        view.touristNotes.length === 0 ? '' : ` Please note: ${view.touristNotes.join(' ')}`;
      const paymentTerms =
        view.quote.depositCents >= view.quote.totalCents
          ? 'The full amount is due before travel preparation opens.'
          : `The deposit is ${formatUsd(view.quote.depositCents)}.`;
      return {
        answer: `Your trip totals ${formatUsd(view.quote.totalCents)} (${view.quote.status}). ${paymentTerms}${notes}`,
        language,
        usedTools: ['get_trip', 'get_tourist_notes'],
      };
    }
    case 'today': {
      const day = view.steps.filter((step) => step.day === 1);
      if (day.length === 0) {
        return {
          answer: 'Your day-by-day programme is not finalised yet. Nothing is planned for today.',
          language,
          usedTools: ['get_today_schedule'],
        };
      }
      const lines = day.map(
        (step) => `${step.startAt === null ? '' : `${step.startAt.slice(11, 16)} `}${step.title}`,
      );
      return {
        answer: `Here is your first day: ${lines.join('; ')}.`,
        language,
        usedTools: ['get_today_schedule'],
      };
    }
    case 'contacts': {
      const parts: string[] = [];
      if (view.contacts.driver !== null) {
        parts.push(`your driver ${view.contacts.driver.name} (${view.contacts.driver.phone})`);
      }
      if (view.contacts.guide !== null) {
        parts.push(`your guide ${view.contacts.guide.name} (${view.contacts.guide.phone})`);
      }
      const operator = view.contacts.operatorPhone ?? view.contacts.operatorEmail ?? 'the operator';
      return {
        answer:
          parts.length === 0
            ? `No driver is assigned yet. You can reach ${view.contacts.operatorName} at ${operator}.`
            : `You can reach ${parts.join(' and ')}. ${view.contacts.operatorName}: ${operator}.`,
        language,
        usedTools: ['get_contacts'],
      };
    }
    case 'notes': {
      return {
        answer:
          view.touristNotes.length === 0
            ? 'There are no special notes on this itinerary yet.'
            : `Notes from the operator: ${view.touristNotes.join(' ')}`,
        language,
        usedTools: ['get_tourist_notes'],
      };
    }
    case 'incident': {
      const open = view.incidents.filter((incident) => incident.status !== 'resolved');
      return {
        answer:
          open.length === 0
            ? 'Everything is on track: no incident is open on your trip.'
            : `We are handling: ${open.map((incident) => incident.summary).join(' ')}`,
        language,
        usedTools: ['get_trip'],
      };
    }
    case 'payment': {
      const paid =
        view.status === 'confirmed' ||
        view.status === 'in_progress' ||
        view.status === 'completed' ||
        view.workflowStatus === 'awaiting_supplier_confirmation' ||
        view.workflowStatus === 'partially_confirmed' ||
        view.workflowStatus === 'supplier_declined';
      return {
        answer: paid
          ? 'Your full payment is recorded. Supplier reservations are being confirmed.'
          : 'No payment is recorded yet. You can pay the full approved amount from your trip page.',
        language,
        usedTools: ['get_trip'],
      };
    }
    case 'itinerary': {
      const itinerary = view.itinerary as Itinerary | null;
      if (itinerary === null) {
        return {
          answer: 'Your itinerary is being built. I will show it as soon as it is ready.',
          language,
          usedTools: ['get_trip'],
        };
      }
      const days = itinerary.days.map(
        (day) => `Day ${String(day.day)} (${day.date}): ${String(day.steps.length)} step(s)`,
      );
      return {
        answer: `Your ${String(itinerary.days.length)}-day trip: ${days.join('; ')}.`,
        language,
        usedTools: ['get_trip'],
      };
    }
    case 'unknown':
      return {
        answer: `I can answer questions about your programme, your driver, your quote and your payment. For anything else, ${view.contacts.operatorName} is happy to help.`,
        language,
        usedTools: [],
      };
  }
}
