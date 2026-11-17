/**
 * The chat transcript, kept on the device.
 *
 * The API has no endpoint that returns the tourist's own messages: the trip view carries the
 * *result* (itinerary, quote, status), not the conversation. So the transcript is client state —
 * and it is persisted per trip ref, otherwise a page reload mid-conversation would look like the
 * tourist never said anything (§D: the chat must survive a reload).
 *
 * These messages are a local record only. Nothing here is authoritative: if they are lost, the
 * trip, the quote and the payment are unaffected.
 */
import { z } from 'zod';

const STORAGE_PREFIX = 'safarios.chat.';
const MAX_MESSAGES = 100;

export const chatMessageSchema = z.object({
  id: z.string().min(1),
  role: z.enum(['tourist', 'agent']),
  text: z.string().min(1),
  /** ISO datetime, for ordering and for grouping under a time label. */
  at: z.string().min(1),
});
export type ChatMessage = z.infer<typeof chatMessageSchema>;

const chatLogSchema = z.object({
  tripRef: z.string().min(1),
  messages: z.array(chatMessageSchema).max(MAX_MESSAGES),
});
type ChatLog = z.infer<typeof chatLogSchema>;

/** Reads the transcript of one trip; `[]` when absent or unreadable. */
export function loadChatLog(tripRef: string): ChatMessage[] {
  try {
    const raw = window.localStorage.getItem(`${STORAGE_PREFIX}${tripRef}`);
    if (raw === null || raw === '') return [];
    const parsed = chatLogSchema.safeParse(JSON.parse(raw));
    if (!parsed.success || parsed.data.tripRef !== tripRef) return [];
    return parsed.data.messages;
  } catch {
    return [];
  }
}

export function saveChatLog(tripRef: string, messages: readonly ChatMessage[]): void {
  const log: ChatLog = { tripRef, messages: messages.slice(-MAX_MESSAGES) };
  try {
    window.localStorage.setItem(`${STORAGE_PREFIX}${tripRef}`, JSON.stringify(log));
  } catch {
    // Storage full or disabled: the conversation stays in memory for this tab.
  }
}

/** Ids only need to be unique within one device's transcript. */
export function newChatMessageId(): string {
  return `msg_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}
