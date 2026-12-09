/** `/chat` — destination companion with a Bedrock Nova Sonic voice call. */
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
import { useNovaVoiceCall } from '../lib/use-nova-voice-call';
import './css/chat.css';

function clarification(locale: 'en' | 'fr'): string {
  return locale === 'fr'
    ? 'Je peux rechercher une destination et afficher sa carte, ses photos et des informations locales. Quelle ville ou quel lieu voulez-vous découvrir ?'
    : 'I can look up a destination and show its map, photos and local facts. Which city or place would you like to discover?';
}

export function ChatPage() {
  const { user } = useAuth();
  const companion = user?.companion ?? null;
  const locale = user?.preferredLanguage === 'fr' ? 'fr' : 'en';
  const companionName = companion?.displayName ?? 'Safari OS';
  const [chatState, setChatState] = useState<ChatConversationsState>(() => loadChatConversations());
  const chatStateRef = useRef(chatState);
  const activeConversation =
    chatState.conversations.find((item) => item.id === chatState.activeConversationId) ??
    chatState.conversations[0];
  const turns = activeConversation?.turns ?? [];
  const [historyOpen, setHistoryOpen] = useState(false);
  const [draft, setDraft] = useState('');
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const [requestLabel, setRequestLabel] = useState('');
  const [requestIntent, setRequestIntent] = useState<DiscoverIntent | null>(null);
  const requestInFlightRef = useRef(false);
  const threadRef = useRef<HTMLDivElement>(null);

  const commitChatState = useCallback((next: ChatConversationsState) => {
    chatStateRef.current = next;
    setChatState(next);
    saveChatConversations(next);
  }, []);

  const submitMessage = useCallback(
    async (raw: string, source: 'text' | 'voice' = 'text'): Promise<void> => {
      const message = raw.trim();
      if (message.length < 2 || requestInFlightRef.current) return;

      const intent: DiscoverIntent | null = isPlaceDiscoveryRequest(message)
        ? 'discovery'
        : source === 'voice'
          ? null
          : 'conversation';
      const currentState = chatStateRef.current;
      const conversationId = currentState.activeConversationId;
      const previousTurns =
        currentState.conversations.find((item) => item.id === conversationId)?.turns ?? [];
      const userTurn: DiscoverTurn = { id: newDiscoverId(), role: 'user', text: message };
      commitChatState(appendConversationTurn(currentState, conversationId, userTurn));

      if (intent === null) {
        const assistantTurn: DiscoverTurn = {
          id: newDiscoverId(),
          role: 'assistant',
          text: clarification(locale),
        };
        commitChatState(
          appendConversationTurn(chatStateRef.current, conversationId, assistantTurn),
        );
        setFailure(null);
        return;
      }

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
    [commitChatState, companion, locale],
  );

  const voice = useNovaVoiceCall((transcript) => {
    void submitMessage(transcript, 'voice');
  });

  useEffect(() => () => stopChatSpeech(), []);

  const hasTurns = turns.length > 0;
  useEffect(() => {
    const node = threadRef.current;
    if (node === null) return;
    if (!hasTurns && !busy) {
      node.scrollTop = 0;
      return;
    }
    node.scrollTop = node.scrollHeight;
  }, [hasTurns, busy]);

  function handleSubmit(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    const message = draft;
    setDraft('');
    void submitMessage(message);
  }

  function endCall(): void {
    voice.endCall();
    stopChatSpeech();
  }

  function createConversation(): void {
    commitChatState(newConversationState(chatStateRef.current));
    setDraft('');
    setFailure(null);
  }

  function activateConversation(conversationId: string): void {
    commitChatState(selectConversationState(chatStateRef.current, conversationId));
    setDraft('');
    setFailure(null);
  }

  return (
    <section className="chat-console" aria-label="Safari OS destination companion">
      <header className="chat-console__header">
        <div className="chat-console__identity">
          {companion === null ? (
            <div className="chat-console__avatar-fallback" aria-hidden="true">
              S
            </div>
          ) : (
            <img
              className="chat-console__avatar"
              src={petAssetUrl(companion.petId, 'face')}
              alt=""
              width={52}
              height={52}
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
        <div className="chat-console__header-meta">
          <span className="chat-console__secure-dot" aria-hidden="true" />
          <span>Mic stays off until you start</span>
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

      <div className={`chat-console__grid${historyOpen ? '' : ' is-history-hidden'}`}>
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
            {chatState.conversations.map((conversation) => (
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
          <p className="chat-console__history-note">Saved on this device</p>
        </aside>

        <section className="chat-console__main-panel" aria-label="Companion conversation">
          <div className="chat-console__intro">
            <div>
              <p className="chat-console__eyebrow">FIELD COMPANION / 01</p>
              <h2>Where to, next?</h2>
              <p className="chat-console__intro-copy">
                Ask for a place and get a visual brief: map, photos, weather and local context.
              </p>
            </div>
            <span className="chat-console__action-tag">DESTINATION DISCOVERY</span>
          </div>

          <section
            className={`chat-console__call${voice.active || voice.connecting ? ' is-active' : ''}`}
            aria-label="Nova Sonic voice call controls"
          >
            <div
              className="chat-console__voice-orb"
              data-listening={voice.active || voice.connecting}
              data-speaking={voice.assistantSpeaking}
              aria-hidden="true"
            >
              <span className="chat-console__voice-core" />
              <span className="chat-console__voice-bar" />
              <span className="chat-console__voice-bar" />
              <span className="chat-console__voice-bar" />
              <span className="chat-console__voice-bar" />
              <span className="chat-console__voice-bar" />
            </div>
            <div className="chat-console__call-copy">
              <p className="chat-console__eyebrow">NOVA SONIC · LIVE VOICE</p>
              <p
                className="chat-console__call-title"
                role="status"
                aria-label="Voice call status"
                aria-live="polite"
                aria-atomic="true"
              >
                {voice.statusLoading
                  ? 'Checking voice service…'
                  : voice.connecting
                    ? 'Opening secure audio session…'
                    : voice.active
                      ? voice.assistantSpeaking
                        ? 'Nova Sonic is speaking'
                        : 'Call active · listening'
                      : voice.status.available
                        ? 'Nova Sonic ready'
                        : 'Voice call unavailable'}
              </p>
              <p className="chat-console__call-hint">
                {voice.statusLoading
                  ? 'Checking Bedrock model, region and gateway configuration.'
                  : voice.status.available
                    ? `${voice.status.modelId ?? 'Nova Sonic'} · ${voice.status.region ?? 'configured region'} · audio stays in this call`
                    : voice.status.message}
              </p>
              {voice.interimTranscript === '' ? null : (
                <p className="chat-console__interim" aria-live="polite">
                  <span>YOU</span> {voice.interimTranscript}
                </p>
              )}
              {voice.assistantText === '' ? null : (
                <p className="chat-console__live-reply" aria-live="polite">
                  {voice.assistantText}
                </p>
              )}
            </div>
            <div className="chat-console__call-actions">
              <button
                type="button"
                className={`chat-console__call-button${voice.active || voice.connecting ? ' is-ending' : ''}`}
                onClick={() => {
                  if (voice.active || voice.connecting) endCall();
                  else void voice.startCall(locale);
                }}
                disabled={
                  !(voice.active || voice.connecting) &&
                  (voice.statusLoading || !voice.status.available || busy)
                }
                aria-label={
                  voice.statusLoading
                    ? 'Checking Nova Sonic voice call availability'
                    : voice.connecting
                      ? 'Cancel voice call connection'
                      : voice.active
                        ? 'End voice call'
                        : voice.status.available
                          ? 'Start voice call'
                          : `Bedrock voice call unavailable: ${voice.status.reason.replaceAll('_', ' ')}`
                }
                aria-pressed={voice.active}
                title={
                  voice.connecting
                    ? 'Cancel voice call connection'
                    : voice.active
                      ? 'End voice call'
                      : voice.status.available
                        ? 'Start voice call'
                        : 'Voice call unavailable'
                }
              >
                {voice.active || voice.connecting ? <EndCallGlyph /> : <MicrophoneGlyph />}
              </button>
              <span className="chat-console__mic-state">
                {voice.connecting ? 'CONNECTING' : voice.active ? 'MIC ON · LIVE' : 'MIC OFF'}
              </span>
            </div>
          </section>

          {voice.error === null ? null : (
            <p className="chat-console__voice-error" role="alert">
              {voice.error}
            </p>
          )}
          {voice.active && voice.assistantSpeaking ? (
            <button type="button" className="chat-console__interrupt" onClick={voice.interrupt}>
              <StopPlaybackGlyph /> Stop current reply
            </button>
          ) : null}

          <div
            className="chat-console__thread"
            ref={threadRef}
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
                  <p>Say or type a place. I’ll bring its useful details into this conversation.</p>
                  <p className="chat-console__example">“Show me Kigali from Nairobi”</p>
                </div>
              </div>
            ) : (
              <ol className="chat-console__turn-list">
                {turns.map((turn) => (
                  <li
                    key={turn.id}
                    className={`chat-console__turn ${turn.role === 'user' ? 'is-user' : 'is-assistant'}`}
                  >
                    <p className="chat-console__turn-label">
                      {turn.role === 'user' ? 'YOU' : companionName.toUpperCase()}
                    </p>
                    <p className="chat-console__turn-copy">{turn.text}</p>
                    {turn.role === 'assistant' && turn.cards !== undefined ? (
                      <ChatResultCards cards={turn.cards} />
                    ) : null}
                  </li>
                ))}
              </ol>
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
            <p className="chat-console__failure" role="alert">
              {failure}
            </p>
          )}

          <form className="chat-console__composer" onSubmit={handleSubmit}>
            <label htmlFor="chat-message" className="chat-console__composer-label">
              Text fallback <span>· works in every browser</span>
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
            <p className="chat-console__privacy-note">
              Audio streams to the configured Nova Sonic service; destination requests use Safari OS
              discovery.
            </p>
          </form>
        </section>

        <aside className="chat-console__side-panel" aria-label="Voice capabilities">
          <div className="chat-console__side-top">
            <p className="chat-console__eyebrow">SUPPORTED IN THIS CALL</p>
            <span className="chat-console__side-number">01 / 01</span>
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
          <div className="chat-console__architecture">
            <p className="chat-console__eyebrow">HOW VOICE WORKS</p>
            <p>
              Live microphone audio streams to Nova 2 Sonic through the private server gateway.
              Destination requests are sent to Safari OS discovery and appear here as cards.
            </p>
          </div>
          <p className="chat-console__not-supported">
            No device controls, booking or payment actions.
          </p>
        </aside>
      </div>
    </section>
  );
}

function MicrophoneGlyph() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="9" y="3" width="6" height="12" rx="3" stroke="currentColor" strokeWidth="1.8" />
      <path
        d="M5.5 11.5a6.5 6.5 0 0 0 13 0M12 18v3m-4 0h8"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function EndCallGlyph() {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <path
        d="M4.6 14.2a13.6 13.6 0 0 1 14.8 0l1.2.8v3.2a1.5 1.5 0 0 1-1.8 1.5l-3.1-.7a1.5 1.5 0 0 1-1.2-1.5v-1.2a10.5 10.5 0 0 0-5 0v1.2a1.5 1.5 0 0 1-1.2 1.5l-3.1.7a1.5 1.5 0 0 1-1.8-1.5V15l1.2-.8Z"
        stroke="currentColor"
        strokeWidth="1.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path d="m5 5 14 14" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}

function StopPlaybackGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
      <rect x="5" y="5" width="14" height="14" rx="3" stroke="currentColor" strokeWidth="1.8" />
    </svg>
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
