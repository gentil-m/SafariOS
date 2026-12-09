/** `/chat` — companion chat and explicit Bedrock Nova Sonic voice call. */

import type { VoiceStatusResponse } from '@safarios/shared';
import { act, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { JarvisStatus } from '../components/discover/jarvis-status';
import { CHAT_CONVERSATIONS_STORAGE_KEY } from '../lib/chat-conversations';
import { installFetchMock, type MockRoute, resetFetchMock } from '../test/fixtures';
import { renderWithProviders } from '../test/render';
import { ChatPage } from './chat';

const unavailableVoice: VoiceStatusResponse = {
  available: false,
  reason: 'model_not_configured',
  message: 'Bedrock voice call is unavailable: BEDROCK_VOICE_MODEL_ID is not set.',
  modelId: null,
  region: null,
};

const availableVoice: VoiceStatusResponse = {
  available: true,
  reason: 'ready',
  message: 'Amazon Nova 2 Sonic is configured.',
  modelId: 'amazon.nova-2-sonic-v1:0',
  region: 'us-east-1',
};

const voiceSession = {
  websocketUrl: 'wss://voice.example.test/session',
  token: 'short-lived-test-token',
  expiresAt: '2026-12-09T12:00:00.000Z',
};

function installChatFetchMock(
  routes: readonly MockRoute[],
  voiceStatus: VoiceStatusResponse = unavailableVoice,
) {
  return installFetchMock([
    {
      method: 'GET',
      path: '/api/voice/status',
      respond: () => ({ json: voiceStatus }),
    },
    ...routes,
  ]);
}

class MockWebSocket extends EventTarget {
  static OPEN = 1;
  static instances: MockWebSocket[] = [];
  static failNextConnection = false;
  readyState = 0;
  binaryType = '';
  sent: (string | ArrayBuffer)[] = [];
  constructor(readonly url: string | URL) {
    super();
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (MockWebSocket.failNextConnection) {
        MockWebSocket.failNextConnection = false;
        this.dispatchEvent(new Event('error'));
        this.dispatchEvent(new Event('close'));
        return;
      }
      this.readyState = MockWebSocket.OPEN;
      this.dispatchEvent(new Event('open'));
    });
  }

  send(data: string | ArrayBuffer): void {
    this.sent.push(data);
    if (typeof data === 'string') {
      const command = JSON.parse(data) as { type?: string };
      if (command.type === 'start') {
        queueMicrotask(() => {
          this.emit('message', {
            data: JSON.stringify({
              type: 'state',
              state: 'active',
              message: 'Amazon Nova 2 Sonic audio session is active.',
            }),
          });
        });
      }
    }
  }

  close(): void {
    this.readyState = 3;
    this.dispatchEvent(new Event('close'));
  }

  emit(type: string, event: { data?: unknown } = {}): void {
    if (type === 'message') {
      this.dispatchEvent(new MessageEvent(type, { data: event.data }));
    } else {
      this.dispatchEvent(new Event(type));
    }
  }
}

const audioTrack = { stop: vi.fn() };
const mockMediaStream = { getTracks: () => [audioTrack] };
let originalMediaDevices: PropertyDescriptor | undefined;

class MockAudioContext {
  state: AudioContextState = 'running';
  currentTime = 0;
  destination = {};
  audioWorklet = { addModule: vi.fn(async () => undefined) };

  async resume(): Promise<void> {}

  async close(): Promise<void> {
    this.state = 'closed';
  }

  createMediaStreamSource() {
    return { connect: vi.fn(), disconnect: vi.fn() };
  }
}

class MockAudioWorkletNode {
  port = { close: vi.fn(), onmessage: null as ((event: MessageEvent<ArrayBuffer>) => void) | null };
  connect = vi.fn();
  disconnect = vi.fn();
}

function installNovaVoiceBrowserMocks(): void {
  MockWebSocket.instances = [];
  MockWebSocket.failNextConnection = false;
  audioTrack.stop.mockClear();
  originalMediaDevices = Object.getOwnPropertyDescriptor(navigator, 'mediaDevices');
  Object.defineProperty(navigator, 'mediaDevices', {
    configurable: true,
    value: { getUserMedia: vi.fn(async () => mockMediaStream as unknown as MediaStream) },
  });
  vi.stubGlobal('AudioContext', MockAudioContext);
  vi.stubGlobal('AudioWorkletNode', MockAudioWorkletNode);
  vi.stubGlobal('WebSocket', MockWebSocket);
}

function useMockVoiceGateway(): void {
  // The shared provider test harness installs its own failing socket during render.
  vi.stubGlobal('WebSocket', MockWebSocket);
}

function emitRecognizedTranscript(socket: MockWebSocket, transcript: string): void {
  act(() => {
    socket.emit('message', {
      data: JSON.stringify({
        type: 'model_event',
        event: {
          contentStart: {
            type: 'TEXT',
            role: 'USER',
            contentId: 'transcript-1',
            additionalModelFields: '{"generationStage":"FINAL"}',
          },
        },
      }),
    });
    socket.emit('message', {
      data: JSON.stringify({
        type: 'model_event',
        event: {
          textOutput: {
            contentId: 'transcript-1',
            content: transcript,
          },
        },
      }),
    });
    socket.emit('message', {
      data: JSON.stringify({
        type: 'model_event',
        event: {
          contentEnd: {
            contentId: 'transcript-1',
          },
        },
      }),
    });
  });
}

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

afterEach(() => {
  resetFetchMock();
  if (originalMediaDevices === undefined) {
    Reflect.deleteProperty(navigator, 'mediaDevices');
  } else {
    Object.defineProperty(navigator, 'mediaDevices', originalMediaDevices);
  }
});

describe('ChatPage', () => {
  it('keeps a visible text composer and does not add a separate place field', async () => {
    installChatFetchMock([]);
    renderWithProviders(<ChatPage />, { route: '/chat' });

    expect(screen.queryByPlaceholderText('Kigali')).not.toBeInTheDocument();
    expect(screen.queryByText('Start with a place and a wish')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/Ask about a destination/i)).toBeInTheDocument();
    expect(screen.getByText(/text fallback/i)).toBeInTheDocument();
    expect(await screen.findByText(unavailableVoice.message)).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Bedrock voice call unavailable: model not configured' }),
    ).toBeDisabled();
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
  });

  it('answers greetings and sends the stored conversation context on the next turn', async () => {
    let responseCount = 0;
    const fetch = installChatFetchMock([
      {
        method: 'POST',
        path: '/api/discover',
        respond: () => {
          const reply =
            responseCount++ === 0 ? 'Salut !' : 'Oui, je me souviens de notre échange.';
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
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });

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
    const stored = JSON.parse(localStorage.getItem(CHAT_CONVERSATIONS_STORAGE_KEY) ?? 'null') as {
      conversations: unknown[];
    };
    expect(stored.conversations).toHaveLength(2);
  });

  it('shows the locating HUD while a lookup is in flight', () => {
    renderWithProviders(<JarvisStatus />);
    expect(screen.getByText('Locating')).toBeInTheDocument();
    expect(screen.getByText('Map')).toBeInTheDocument();
    expect(screen.getByText('Photos')).toBeInTheDocument();
  });

  it('sends a spoken place request to discovery and shows the returned cards', async () => {
    installNovaVoiceBrowserMocks();
    const fetch = installChatFetchMock(
      [
        {
          method: 'POST',
          path: '/api/voice/session',
          respond: () => ({ json: voiceSession }),
        },
        {
          method: 'POST',
          path: '/api/discover',
          respond: () => ({
            json: {
              reply: 'Here is Kigali, with its local context.',
              language: 'en',
              cards: [
                {
                  type: 'facts',
                  place: 'Kigali',
                  country: 'Rwanda',
                  countryCode: 'RW',
                  summary: 'A green city set across a series of hills.',
                  summaryUrl: null,
                  weather: null,
                  languages: ['Kinyarwanda', 'English'],
                  currency: null,
                  facts: [{ label: 'Region', value: 'East Africa' }],
                },
              ],
            },
          }),
        },
      ],
      availableVoice,
    );
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });
    useMockVoiceGateway();

    expect(await screen.findByText('Nova Sonic ready')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start voice call' })).toHaveAccessibleName(
      'Start voice call',
    );
    await user.click(screen.getByRole('button', { name: 'Start voice call' }));
    expect(await screen.findByText('Call active · listening')).toBeInTheDocument();
    const socket = MockWebSocket.instances[0];
    expect(socket).toBeDefined();
    expect(fetch.callsTo('/api/voice/session')).toHaveLength(1);
    expect(vi.mocked(navigator.mediaDevices.getUserMedia)).toHaveBeenCalledTimes(1);
    emitRecognizedTranscript(socket as MockWebSocket, 'Show me Kigali from Nairobi');

    expect(await screen.findByText('Here is Kigali, with its local context.')).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Highlights for Kigali' })).toBeInTheDocument();
    expect(fetch.callsTo('/api/discover')).toHaveLength(1);
    expect(fetch.callsTo('/api/discover')[0]?.body).toMatchObject({
      text: 'Show me Kigali from Nairobi',
      intent: 'discovery',
    });
    expect(fetch.callsTo('/api/discover')[0]?.body).not.toHaveProperty('audio');
  });

  it('asks for clarification on unsupported spoken intents without calling the API', async () => {
    installNovaVoiceBrowserMocks();
    const fetch = installChatFetchMock(
      [
        {
          method: 'POST',
          path: '/api/voice/session',
          respond: () => ({ json: voiceSession }),
        },
      ],
      availableVoice,
    );
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });
    useMockVoiceGateway();

    expect(await screen.findByText('Nova Sonic ready')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Start voice call' }));
    expect(await screen.findByText('Call active · listening')).toBeInTheDocument();
    emitRecognizedTranscript(MockWebSocket.instances[0] as MockWebSocket, 'Turn on the lights');

    expect(
      await screen.findByText(/I can look up a destination and show its map/i),
    ).toBeInTheDocument();
    expect(fetch.callsTo('/api/discover')).toHaveLength(0);
  });

  it('ends a call and releases the microphone stream', async () => {
    installNovaVoiceBrowserMocks();
    installChatFetchMock(
      [
        {
          method: 'POST',
          path: '/api/voice/session',
          respond: () => ({ json: voiceSession }),
        },
      ],
      availableVoice,
    );
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });
    useMockVoiceGateway();

    expect(await screen.findByText('Nova Sonic ready')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Start voice call' }));
    expect(await screen.findByText('Call active · listening')).toBeInTheDocument();
    const socket = MockWebSocket.instances[0];
    await user.click(screen.getByRole('button', { name: 'End voice call' }));

    expect(audioTrack.stop).toHaveBeenCalledTimes(1);
    expect(
      socket?.sent.map((message) => (typeof message === 'string' ? JSON.parse(message) : null)),
    ).toContainEqual({ type: 'stop' });
    expect(screen.getByText('MIC OFF')).toBeInTheDocument();
  });

  it('shows a gateway connection error and keeps text chat usable', async () => {
    installNovaVoiceBrowserMocks();
    MockWebSocket.failNextConnection = true;
    installChatFetchMock(
      [
        {
          method: 'POST',
          path: '/api/voice/session',
          respond: () => ({ json: voiceSession }),
        },
      ],
      availableVoice,
    );
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });
    useMockVoiceGateway();

    expect(await screen.findByText('Nova Sonic ready')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Start voice call' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      /Could not connect to the Nova Sonic voice gateway/i,
    );
    expect(screen.getByPlaceholderText(/Ask about a destination/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Start voice call' })).toBeEnabled();
    expect(screen.getByText('MIC OFF')).toBeInTheDocument();
    expect(audioTrack.stop).toHaveBeenCalledTimes(1);
  });
});
