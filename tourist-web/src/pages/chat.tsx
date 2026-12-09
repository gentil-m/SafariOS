/** `/chat` — destination companion with a scrollable text transcript. */
import type { DiscoverIntent } from '@safarios/shared';
import { type FormEvent, useCallback, useEffect, useRef, useState } from 'react';
import { ChatResultCards, stopChatSpeech } from '../components/chat/chat-result-cards';
import { TextArea } from '../components/ui';
import { petAssetUrl } from '../lib/ai-pet-catalog';
import { discoverPlace, isApiError } from '../lib/api';
import { useAuth } from '../lib/auth-context';
import {
  appendConversationTurn,
  type ChatConversationsState,
  loadChatConversations,
  newConversationState,
  saveChatConversations,
  selectConversationState,
} from '../lib/chat-conversations';
import { isPlaceDiscoveryRequest } from '../lib/chat-place-intent';
import { type DiscoverTurn, newDiscoverId } from '../lib/discover-log';
import './css/chat.css';

const MESSAGE_PART_LENGTH = 220;

function splitMessage(text: string): string[] {
  const parts: string[] = [];
  let remainder = text;

  while (remainder.length > MESSAGE_PART_LENGTH) {
    let breakAt = remainder.lastIndexOf(' ', MESSAGE_PART_LENGTH);
    if (breakAt < MESSAGE_PART_LENGTH * 0.55) breakAt = MESSAGE_PART_LENGTH;
    parts.push(remainder.slice(0, breakAt).trim());
    remainder = remainder.slice(breakAt).trimStart();
  }

  if (remainder !== '' || parts.length === 0) parts.push(remainder);
  return parts;
}

function PaginatedMessage({ text }: { readonly text: string }) {
  const parts = splitMessage(text);
  const [partIndex, setPartIndex] = useState(0);
  const currentPart = Math.min(partIndex, parts.length - 1);

  return (
    <div className="chat-console__message-copy">
      <p className="chat-console__turn-copy">{parts[currentPart]}</p>
      {parts.length <= 1 ? null : (
        <nav className="chat-console__message-pager" aria-label="Message parts">
          <button
            type="button"
            aria-label="Previous part"
            disabled={currentPart === 0}
            onClick={() => setPartIndex((index) => Math.max(0, index - 1))}
          >
            ‹
          </button>
          <span>
            Part {currentPart + 1} of {parts.length}
          </span>
          <button
            type="button"
            aria-label="Next part"
            disabled={currentPart === parts.length - 1}
            onClick={() => setPartIndex((index) => Math.min(parts.length - 1, index + 1))}
          >
            ›
          </button>
        </nav>
      )}
    </div>
  );
}

export function ChatPage() {
  const { user } = useAuth();
  const companion = user?.companion ?? null;
  const companionName = companion?.displayName ?? 'Safari OS';
  const [chatState, setChatState] = useState<ChatConversationsState>(() => loadChatConversations());
  const chatStateRef = useRef(chatState);
  const activeConversation =
    chatState.conversations.find((item) => item.id === chatState.activeConversationId) ??
    chatState.conversations[0];
  const turns = activeConversation?.turns ?? [];
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyPage, setHistoryPage] = useState(0);
  const [historyPageSize, setHistoryPageSize] = useState(3);
  const [turnPage, setTurnPage] = useState(0);
  const [turnPageSize, setTurnPageSize] = useState(2);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [requestLabel, setRequestLabel] = useState('');
  const [requestIntent, setRequestIntent] = useState<DiscoverIntent | null>(null);
  const requestInFlightRef = useRef(false);
  const turnPageCount = Math.max(1, Math.ceil(turns.length / turnPageSize));
  const visibleTurnPage = Math.min(turnPage, turnPageCount - 1);
  const visibleTurns = turns.slice(
    visibleTurnPage * turnPageSize,
    (visibleTurnPage + 1) * turnPageSize,
  );
  const historyPageCount = Math.max(1, Math.ceil(chatState.conversations.length / historyPageSize));
  const visibleHistoryPage = Math.min(historyPage, historyPageCount - 1);
  const visibleConversations = chatState.conversations.slice(
    visibleHistoryPage * historyPageSize,
    (visibleHistoryPage + 1) * historyPageSize,
  );

  const commitChatState = useCallback((next: ChatConversationsState) => {
    chatStateRef.current = next;
    setChatState(next);
    saveChatConversations(next);
  }, []);

  const submitMessage = useCallback(
    async (raw: string): Promise<void> => {
      const message = raw.trim();
      if (message.length < 2 || requestInFlightRef.current) return;

      const intent: DiscoverIntent = isPlaceDiscoveryRequest(message)
        ? 'discovery'
        : 'conversation';
      const currentState = chatStateRef.current;
      const conversationId = currentState.activeConversationId;
      const previousTurns =
        currentState.conversations.find((item) => item.id === conversationId)?.turns ?? [];
      const userTurn: DiscoverTurn = { id: newDiscoverId(), role: 'user', text: message };
      commitChatState(appendConversationTurn(currentState, conversationId, userTurn));

      requestInFlightRef.current = true;
      setFailure(null);
      setBusy(true);
      setRequestIntent(intent);
      setRequestLabel(intent === 'discovery' ? 'Looking up your destination' : 'Thinking with you');
      try {
        const response = await discoverPlace({
          text: message,
          intent,
          ...(companion === null
            ? {}
            : { companion: { displayName: companion.displayName, mood: companion.mood } }),
          origin: null,
          originText: null,
          history: previousTurns.slice(-6).map((turn) => ({ role: turn.role, text: turn.text })),
        });
        const assistantTurn: DiscoverTurn = {
          id: newDiscoverId(),
          role: 'assistant',
          text: response.reply,
          cards: response.cards,
        };
        commitChatState(
          appendConversationTurn(chatStateRef.current, conversationId, assistantTurn),
        );
      } catch (error) {
        setFailure(
          isApiError(error)
            ? error.message
            : 'The companion could not answer. Please try again or use the text field.',
        );
      } finally {
        requestInFlightRef.current = false;
        setBusy(false);
        setRequestIntent(null);
        setRequestLabel('');
      }
    },
    [commitChatState, companion],
  );

  useEffect(() => {
    const shortViewport = window.matchMedia?.('(max-height: 520px)');
    if (shortViewport === undefined) return;
    const updatePageSizes = () => {
      setTurnPageSize(shortViewport.matches ? 1 : 2);
      setHistoryPageSize(shortViewport.matches ? 2 : 3);
    };
    updatePageSizes();
    shortViewport.addEventListener('change', updatePageSizes);
    return () => shortViewport.removeEventListener('change', updatePageSizes);
  }, []);

  useEffect(() => () => stopChatSpeech(), []);

  useEffect(() => {
    setTurnPage(Math.max(0, Math.ceil(turns.length / turnPageSize) - 1));
  }, [turns.length, turnPageSize]);

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const message = draft;
    setDraft('');
    void submitMessage(message);
  }

  function createConversation(): void {
    commitChatState(newConversationState(chatStateRef.current));
    setDraft('');
    setFailure(null);
    setTurnPage(0);
    setHistoryPage(0);
  }

  function activateConversation(conversationId: string): void {
    commitChatState(selectConversationState(chatStateRef.current, conversationId));
    setDraft('');
    setFailure(null);
    setTurnPage(0);
    setHistoryPage(0);
  }

  return (
    <section className="chat-console" aria-label="Safari OS destination companion">
      <header className="chat-console__topbar">
        <div className="chat-console__companion-identity">
          {companion === null ? (
            <div className="chat-console__avatar-fallback" aria-hidden="true">
              S
            </div>
          ) : (
            <img
              className="chat-console__avatar"
              src={petAssetUrl(companion.petId, 'face')}
              alt=""
              width={42}
              height={42}
            />
          )}
          <div className="chat-console__heading">
            <p className="chat-console__eyebrow">SAFARI OS · DESTINATION DESK</p>
            <h1>
              {companionName}
              <span> / travel companion</span>
            </h1>
          </div>
        </div>
        <div className="chat-console__topbar-actions">
          <button
            type="button"
            className="chat-console__history-toggle"
            aria-controls="chat-history"
            aria-expanded={historyOpen}
            onClick={() => setHistoryOpen((open) => !open)}
          >
            {historyOpen ? 'Hide history' : 'Show history'}
          </button>
        </div>
      </header>
      <div
        className={`chat-console__grid${historyOpen ? ' is-history-open' : ' is-history-hidden'}`}
      >
        <aside
          className="chat-console__history"
          id="chat-history"
          aria-label="Conversation history"
          hidden={!historyOpen}
        >
          <div className="chat-console__history-heading">
            <div>
              <p className="chat-console__eyebrow">YOUR SPACE</p>
              <h2>Conversations</h2>
            </div>
            <span>{chatState.conversations.length.toString().padStart(2, '0')}</span>
          </div>
          <button type="button" className="chat-console__new-chat" onClick={createConversation}>
            <span aria-hidden="true">＋</span> New conversation
          </button>
          <ol className="chat-console__history-list">
            {visibleConversations.map((conversation) => (
              <li key={conversation.id}>
                <button
                  type="button"
                  className="chat-console__history-item"
                  aria-pressed={conversation.id === chatState.activeConversationId}
                  onClick={() => activateConversation(conversation.id)}
                >
                  <span className="chat-console__history-item-title">{conversation.title}</span>
                  <span className="chat-console__history-item-meta">
                    {new Date(conversation.updatedAt).toLocaleDateString(undefined, {
                      month: 'short',
                      day: 'numeric',
                    })}
                    <span aria-hidden="true"> · </span>
                    {conversation.turns.length}{' '}
                    {conversation.turns.length === 1 ? 'message' : 'messages'}
                  </span>
                </button>
              </li>
            ))}
          </ol>
          {historyPageCount > 1 ? (
            <nav className="chat-console__history-pager" aria-label="History pages">
              <button
                type="button"
                aria-label="Previous history page"
                disabled={visibleHistoryPage === 0}
                onClick={() => setHistoryPage((page) => Math.max(0, page - 1))}
              >
                ‹
              </button>
              <span>
                {visibleHistoryPage + 1} / {historyPageCount}
              </span>
              <button
                type="button"
                aria-label="Next history page"
                disabled={visibleHistoryPage === historyPageCount - 1}
                onClick={() => setHistoryPage((page) => Math.min(historyPageCount - 1, page + 1))}
              >
                ›
              </button>
            </nav>
          ) : null}
          <p className="chat-console__history-note">Saved on this device</p>
        </aside>

        <section className="chat-console__main-panel" aria-label="Companion conversation">
          <div
            className="chat-console__thread"
            role="log"
            aria-live="polite"
            aria-label="Conversation"
          >
            {turns.length === 0 ? (
              <div className="chat-console__empty">
                <span className="chat-console__empty-mark" aria-hidden="true">
                  ↘
                </span>
                <div>
                  <p className="chat-console__eyebrow">READY WHEN YOU ARE</p>
                  <p>Type a place. I’ll bring its useful details into this conversation.</p>
                  <p className="chat-console__example">“Show me Kigali from Nairobi”</p>
                </div>
              </div>
            ) : (
              <>
                <ol className="chat-console__turn-list">
                  {visibleTurns.map((turn) => (
                    <li
                      key={turn.id}
                      className={`chat-console__turn ${turn.role === 'user' ? 'is-user' : 'is-assistant'}`}
                    >
                      <p className="chat-console__turn-label">
                        {turn.role === 'user' ? 'YOU' : companionName.toUpperCase()}
                      </p>
                      <PaginatedMessage text={turn.text} />
                      {turn.role === 'assistant' && turn.cards !== undefined ? (
                        <ChatResultCards cards={turn.cards} />
                      ) : null}
                    </li>
                  ))}
                </ol>
                {turnPageCount > 1 ? (
                  <nav className="chat-console__turn-pager" aria-label="Conversation messages">
                    <button
                      type="button"
                      aria-label="Newer messages"
                      disabled={visibleTurnPage === turnPageCount - 1}
                      onClick={() => setTurnPage((page) => Math.min(turnPageCount - 1, page + 1))}
                    >
                      Newer
                    </button>
                    <span>
                      {visibleTurnPage + 1} / {turnPageCount}
                    </span>
                    <button
                      type="button"
                      aria-label="Older messages"
                      disabled={visibleTurnPage === 0}
                      onClick={() => setTurnPage((page) => Math.max(0, page - 1))}
                    >
                      Older
                    </button>
                  </nav>
                ) : null}
              </>
            )}
            {busy && requestIntent === 'discovery' ? (
              <div className="chat-console__search-status" role="status">
                <span className="chat-console__search-glint" aria-hidden="true" />
                <span>{requestLabel || 'Working on your request'}</span>
                <span className="chat-console__search-scope">MAP · PHOTOS · LOCAL CONTEXT</span>
              </div>
            ) : null}
            {busy && requestIntent === 'conversation' ? (
              <p className="chat-console__reply-status" role="status">
                <span aria-hidden="true" /> {requestLabel || 'Thinking with you'}
              </p>
            ) : null}
          </div>

          {failure === null ? null : (
            <div className="chat-console__failure" role="alert">
              <PaginatedMessage text={failure} />
            </div>
          )}

          <form className="chat-console__composer" onSubmit={handleSubmit}>
            <label htmlFor="chat-message" className="sr-only">
              Message to {companionName}
            </label>
            <div className="chat-console__composer-row">
              <div className="chat-console__composer-field">
                <TextArea
                  id="chat-message"
                  name="message"
                  className="chat-console__textarea"
                  value={draft}
                  placeholder="Ask about a destination or type a message…"
                  onChange={(event) => setDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === 'Enter' && !event.shiftKey) {
                      event.preventDefault();
                      event.currentTarget.form?.requestSubmit();
                    }
                  }}
                />
                <button
                  type="submit"
                  className="chat-console__send"
                  disabled={busy || draft.trim().length < 2}
                  aria-label="Send message"
                  title="Send message"
                >
                  <SendPlaneGlyph />
                </button>
              </div>
            </div>
          </form>
        </section>

        <aside className="chat-console__side-panel" aria-label="Destination discovery capabilities">
          <div className="chat-console__side-top">
            <p className="chat-console__eyebrow">DESTINATION TOOLS</p>
          </div>
          <div className="chat-console__capability-icon" aria-hidden="true">
            ⌖
          </div>
          <h2>Find a destination</h2>
          <p>
            Ask to see a city or country. Your result arrives here with a map, licensed imagery and
            local facts.
          </p>
          <div className="chat-console__capability-list">
            <span>Map &amp; route context</span>
            <span>Photos with attribution</span>
            <span>Weather &amp; country facts</span>
          </div>
          <p className="chat-console__not-supported">
            No device controls, booking or payment actions.
          </p>
        </aside>
      </div>
    </section>
  );
}

function SendPlaneGlyph() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="m21.5 2.5-7.2 19-3.9-8.3-8.3-3.9 19.4-6.8Zm0 0L10.4 13.2"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}
