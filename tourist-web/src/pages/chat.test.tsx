/** `/chat` — companion chat with optional voice input. */

import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it } from 'vitest';
import { JarvisStatus } from '../components/discover/jarvis-status';
import { CHAT_CONVERSATIONS_STORAGE_KEY, loadChatConversations } from '../lib/chat-conversations';
import { installFetchMock, type MockRoute, resetFetchMock } from '../test/fixtures';
import { renderWithProviders } from '../test/render';
import { ChatPage } from './chat';

function installChatFetchMock(routes: readonly MockRoute[]) {
  return installFetchMock(routes);
}

afterEach(() => resetFetchMock());

const discoverReply = {
  reply: 'Kigali est la capitale du Rwanda.',
  language: 'fr',
  cards: [
    {
      type: 'speech',
      text: 'Kigali est la capitale du Rwanda.',
      language: 'fr',
      engine: 'browser',
      voiceId: null,
      contentType: null,
      audioBase64: null,
    },
  ],
};

describe('ChatPage', () => {
  it('keeps a visible text composer and does not add a separate place field', async () => {
    installChatFetchMock([]);
    renderWithProviders(<ChatPage />, { route: '/chat' });

    const chat = screen.getByRole('region', {
      name: 'Safari OS destination companion',
    });
    expect(chat.querySelector('.chat-console__topbar')).toBeInTheDocument();
    expect(within(chat).getByText('SAFARI OS · DESTINATION DESK')).toBeInTheDocument();
    expect(within(chat).getByRole('heading', { level: 1 })).toHaveTextContent(/travel companion/);
    expect(within(chat).getByRole('button', { name: 'Show history' })).toHaveAttribute(
      'aria-controls',
      'chat-history',
    );
    expect(screen.queryByPlaceholderText('Kigali')).not.toBeInTheDocument();
    expect(screen.queryByText('Start with a place and a wish')).not.toBeInTheDocument();
    expect(screen.queryByText('FIELD COMPANION / 01')).not.toBeInTheDocument();
    expect(screen.queryByText('Where to, next?')).not.toBeInTheDocument();
    expect(screen.queryByText('DESTINATION DISCOVERY')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Ask about a destination/i)).toBeInTheDocument();
    expect(screen.queryByText(/text fallback · works in every browser/i)).not.toBeInTheDocument();
    expect(
      screen.queryByText(
        /audio streams to the configured Nova Sonic service; destination requests use Safari OS discovery/i,
      ),
    ).not.toBeInTheDocument();
    expect(screen.queryByText('MIC OFF')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', { name: /voice|call|microphone/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Nova Sonic|voice call/i)).not.toBeInTheDocument();
    expect(chat.querySelector('.chat-console__call')).toBeNull();
    expect(
      screen.getByRole('button', { name: 'Send message' }).querySelector('svg'),
    ).toBeInTheDocument();
  });

  it('sends a message and answers in the transcript', async () => {
    installChatFetchMock([
      {
        method: 'POST',
        path: '/api/discover',
        respond: () => ({ json: discoverReply }),
      },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });

    await user.type(screen.getByPlaceholderText(/Ask about a destination/i), 'Bonjour Kigali');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    expect(await screen.findByText('Kigali est la capitale du Rwanda.')).toBeInTheDocument();
    expect(screen.getByRole('log')).toHaveTextContent('Bonjour Kigali');
    expect(document.querySelector('.chat-console__voice-reply')).toBeNull();
    expect(screen.queryByText('AUDIO SUMMARY')).not.toBeInTheDocument();
    expect(screen.queryByText('Replay the companion’s spoken summary.')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Replay' })).not.toBeInTheDocument();
    expect(
      screen.queryByText('Spoken playback stopped. The reply is available as text.'),
    ).not.toBeInTheDocument();
  });

  it('answers greetings and sends the stored conversation context on the next turn', async () => {
    let responseCount = 0;
    const fetch = installChatFetchMock([
      {
        method: 'POST',
        path: '/api/discover',
        respond: () => {
          const reply = responseCount++ === 0 ? 'Salut !' : 'Oui, je me souviens de notre échange.';
          return { json: { reply, language: 'fr', cards: [] } };
        },
      },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });
    const composer = screen.getByPlaceholderText(/Ask about a destination/i);

    await user.type(composer, 'Salut');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByText('Salut !')).toBeInTheDocument();

    await user.type(composer, 'Et toi ?');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByText('Oui, je me souviens de notre échange.')).toBeInTheDocument();

    const calls = fetch.callsTo('/api/discover');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.body).toMatchObject({ text: 'Salut', intent: 'conversation' });
    expect(calls[1]?.body).toMatchObject({
      text: 'Et toi ?',
      intent: 'conversation',
      history: [
        { role: 'user', text: 'Salut' },
        { role: 'assistant', text: 'Salut !' },
      ],
    });
    expect(screen.queryByText(/Name a city or country to explore/i)).not.toBeInTheDocument();
  });

  it('sends the reported Paris people question as a freeform conversation', async () => {
    const fetch = installChatFetchMock([
      {
        method: 'POST',
        path: '/api/discover',
        respond: () => ({
          json: {
            reply: 'Paris has local guides and many international visitors.',
            language: 'en',
            cards: [],
          },
        }),
      },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });
    const text =
      'Hello, I will go to paris, but i dont have any infos about peoples (Personnal Assistants and Tourists there)';

    await user.type(screen.getByPlaceholderText(/Ask about a destination/i), text);
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    expect(
      await screen.findByText('Paris has local guides and many international visitors.'),
    ).toBeInTheDocument();
    expect(fetch.callsTo('/api/discover')).toHaveLength(1);
    expect(fetch.callsTo('/api/discover')[0]?.body).toMatchObject({
      text,
      intent: 'conversation',
    });
  });

  it('shows actionable Bedrock configuration errors without inventing a chat reply', async () => {
    const setupMessage =
      'Bedrock chat is unavailable because its server configuration is missing or invalid. Missing Bedrock credentials: set AWS_BEARER_TOKEN_BEDROCK.';
    installChatFetchMock([
      {
        method: 'POST',
        path: '/api/discover',
        respond: () => ({
          status: 502,
          json: { error: { code: 'upstream_error', message: setupMessage } },
        }),
      },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });

    await user.type(screen.getByPlaceholderText(/Ask about a destination/i), 'Salut');
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    expect(await screen.findByRole('alert')).toHaveTextContent('AWS_BEARER_TOKEN_BEDROCK');
    expect(screen.queryByText(/Name a city or country to explore/i)).not.toBeInTheDocument();
  });

  it('routes “I want to go to london” to destination discovery exactly once', async () => {
    const fetch = installChatFetchMock([
      {
        method: 'POST',
        path: '/api/discover',
        respond: () => ({
          json: {
            reply: 'Here is London, with its destination details.',
            language: 'en',
            cards: [],
          },
        }),
      },
    ]);
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });

    await user.type(
      screen.getByPlaceholderText(/Ask about a destination/i),
      'I want to go to london',
    );
    await user.click(screen.getByRole('button', { name: 'Send message' }));

    expect(
      await screen.findByText('Here is London, with its destination details.'),
    ).toBeInTheDocument();
    expect(screen.getAllByText('Here is London, with its destination details.')).toHaveLength(1);
    expect(fetch.callsTo('/api/discover')).toHaveLength(1);
    expect(fetch.callsTo('/api/discover')[0]?.body).toMatchObject({
      text: 'I want to go to london',
      intent: 'discovery',
    });
  });

  it('creates, hides, shows and selects locally saved conversations', async () => {
    installChatFetchMock([
      {
        method: 'POST',
        path: '/api/discover',
        respond: (body) => {
          const message = (body as { text: string }).text;
          return {
            json: {
              reply: `Answer to ${message}`,
              language: 'en',
              cards: [],
            },
          };
        },
      },
    ]);
    const user = userEvent.setup();
    const view = renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });

    expect(
      screen.queryByRole('complementary', { name: 'Conversation history' }),
    ).not.toBeInTheDocument();
    const showHistory = screen.getByRole('button', { name: 'Show history' });
    expect(showHistory).toHaveAttribute('aria-expanded', 'false');
    expect(showHistory).toHaveAttribute('aria-controls', 'chat-history');
    await user.click(showHistory);
    expect(screen.getByRole('complementary', { name: 'Conversation history' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Hide history' })).toHaveAttribute(
      'aria-expanded',
      'true',
    );

    await user.type(screen.getByPlaceholderText(/Ask about a destination/i), 'First topic');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByText('Answer to First topic')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'New conversation' }));
    await user.type(screen.getByPlaceholderText(/Ask about a destination/i), 'Second topic');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByText('Answer to Second topic')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Hide history' }));
    expect(
      screen.queryByRole('complementary', { name: 'Conversation history' }),
    ).not.toBeInTheDocument();
    const showAgain = screen.getByRole('button', { name: 'Show history' });
    showAgain.focus();
    await user.keyboard('{Enter}');
    expect(screen.getByRole('complementary', { name: 'Conversation history' })).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: /First topic/ }));

    expect(screen.getByText('Answer to First topic')).toBeInTheDocument();
    expect(screen.queryByText('Answer to Second topic')).not.toBeInTheDocument();
    await user.type(screen.getByPlaceholderText(/Ask about a destination/i), 'Follow-up in first');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await screen.findByText('Answer to Follow-up in first')).toBeInTheDocument();
    expect(screen.queryByText('Answer to Second topic')).not.toBeInTheDocument();

    const stored = loadChatConversations();
    expect(stored.conversations).toHaveLength(2);
    expect(stored.activeConversationId).toBe(
      stored.conversations.find((conversation) => conversation.title === 'First topic')?.id,
    );
    expect(
      stored.conversations
        .find((conversation) => conversation.title === 'First topic')
        ?.turns.map((turn) => turn.text),
    ).toEqual([
      'First topic',
      'Answer to First topic',
      'Follow-up in first',
      'Answer to Follow-up in first',
    ]);
    expect(
      stored.conversations
        .find((conversation) => conversation.title === 'Second topic')
        ?.turns.map((turn) => turn.text),
    ).toEqual(['Second topic', 'Answer to Second topic']);

    view.unmount();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });
    expect(screen.getByText('Answer to Follow-up in first')).toBeInTheDocument();
    expect(screen.queryByText('Answer to Second topic')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Show history' })).toHaveAttribute(
      'aria-expanded',
      'false',
    );
    await user.click(screen.getByRole('button', { name: 'Show history' }));
    expect(screen.getByRole('button', { name: /First topic/ })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Second topic/ })).toBeInTheDocument();
  });

  it('renders every turn and full card details in one auto-scrolling transcript', async () => {
    const longAnswer = `${'This complete earlier answer remains in the transcript. '.repeat(8)}The final sentence is intact.`;
    const longSummary = `${'Kigali has rich culture, welcoming neighborhoods, and a lively local scene. '.repeat(5)}The complete summary ends here.`;
    const facts = {
      type: 'facts',
      place: 'Kigali',
      country: 'Rwanda',
      countryCode: 'RW',
      summary: longSummary,
      summaryUrl: null,
      weather: { tempC: 24, label: 'Mild', timezone: 'Africa/Kigali' },
      languages: ['Kinyarwanda', 'English'],
      currency: { code: 'RWF', name: 'Rwandan franc', symbol: 'RF' },
      facts: Array.from({ length: 8 }, (_, index) => ({
        label: `Place detail ${index + 1}`,
        value: `Full detail ${index + 1}`,
      })),
    };
    installChatFetchMock([
      {
        method: 'POST',
        path: '/api/discover',
        respond: () => ({ json: { reply: 'Follow-up answer', language: 'en', cards: [] } }),
      },
    ]);
    localStorage.setItem(
      CHAT_CONVERSATIONS_STORAGE_KEY,
      JSON.stringify({
        activeConversationId: 'continuous-chat-test',
        conversations: [
          {
            id: 'continuous-chat-test',
            title: 'Kigali planning',
            createdAt: '2026-12-09T12:00:00.000Z',
            updatedAt: '2026-12-09T12:00:00.000Z',
            turns: [
              { id: 'turn-1', role: 'user', text: 'Earlier question' },
              { id: 'turn-2', role: 'assistant', text: longAnswer, cards: [facts] },
              { id: 'turn-3', role: 'user', text: 'Latest question' },
              { id: 'turn-4', role: 'assistant', text: 'Latest answer' },
            ],
          },
        ],
      }),
    );
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });

    const transcript = screen.getByRole('log', { name: 'Conversation' });
    Object.defineProperty(transcript, 'scrollHeight', { configurable: true, value: 900 });
    expect(within(transcript).getByText('Earlier question')).toBeInTheDocument();
    expect(within(transcript).getByText(longAnswer)).toBeInTheDocument();
    expect(within(transcript).getByText('Latest question')).toBeInTheDocument();
    expect(within(transcript).getByText('Latest answer')).toBeInTheDocument();
    expect(within(transcript).getByText(longSummary)).toBeInTheDocument();
    expect(within(transcript).getByText('Full detail 8')).toBeInTheDocument();
    expect(transcript.querySelectorAll('.chat-console__turn')).toHaveLength(4);
    expect(transcript.querySelector('.chat-console__message-pager')).toBeNull();
    expect(transcript.querySelector('.chat-console__turn-pager')).toBeNull();
    expect(
      within(transcript).queryByRole('button', { name: /Newer|Older/ }),
    ).not.toBeInTheDocument();
    expect(within(transcript).queryByText(/\b\d+\s*\/\s*\d+\b/)).not.toBeInTheDocument();

    await user.type(screen.getByPlaceholderText(/Ask about a destination/i), 'Follow-up');
    await user.click(screen.getByRole('button', { name: 'Send message' }));
    expect(await within(transcript).findByText('Follow-up answer')).toBeInTheDocument();
    expect(transcript.querySelectorAll('.chat-console__turn')).toHaveLength(6);
    expect(transcript.scrollTop).toBe(900);
    expect(transcript).toHaveTextContent('Latest question');
    expect(transcript).toHaveTextContent('Latest answer');
    expect(transcript).toHaveTextContent('Earlier question');
  });

  it('shows the locating HUD while a lookup is in flight', () => {
    renderWithProviders(<JarvisStatus />);
    expect(screen.getByText('Locating')).toBeInTheDocument();
    expect(screen.getByText('Map')).toBeInTheDocument();
    expect(screen.getByText('Photos')).toBeInTheDocument();
  });

  it('keeps the call feature hidden and text chat available', () => {
    const fetch = installChatFetchMock([]);
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });

    expect(
      screen.queryByRole('button', { name: /voice|call|microphone/i }),
    ).not.toBeInTheDocument();
    expect(screen.queryByText(/Nova Sonic|MIC OFF|voice call/i)).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Ask about a destination/i)).toBeInTheDocument();
    expect(fetch.callsTo('/api/voice/status')).toHaveLength(0);
    expect(fetch.callsTo('/api/voice/session')).toHaveLength(0);
  });
});
