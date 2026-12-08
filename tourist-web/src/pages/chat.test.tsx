/** `/chat` — AI-only thread (no place field or trip starters). */
import { screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it } from 'vitest';
import { JarvisStatus } from '../components/discover/jarvis-status';
import { installFetchMock, resetFetchMock } from '../test/fixtures';
import { renderWithProviders } from '../test/render';
import { ChatPage } from './chat';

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
  it('has only the message composer (no place field)', () => {
    installFetchMock([]);
    renderWithProviders(<ChatPage />, { route: '/chat' });

    expect(screen.queryByPlaceholderText('Kigali')).not.toBeInTheDocument();
    expect(screen.queryByText('Start with a place and a wish')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText(/compagnon/i)).toBeInTheDocument();
    resetFetchMock();
  });

  it('sends a message and answers in the transcript', async () => {
    installFetchMock([
      {
        method: 'POST',
        path: '/api/discover',
        respond: () => ({ json: discoverReply }),
      },
    ]);
    Object.defineProperty(navigator, 'geolocation', {
      configurable: true,
      value: {
        getCurrentPosition: (_ok: unknown, error: (reason: Error) => void) => {
          error(new Error('denied'));
        },
      },
    });
    const user = userEvent.setup();
    renderWithProviders(<ChatPage />, { withSession: false, route: '/chat' });

    await user.type(screen.getByPlaceholderText(/compagnon/i), 'Bonjour Kigali');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('Kigali est la capitale du Rwanda.')).toBeInTheDocument();
    expect(screen.getByText('Bonjour Kigali')).toBeInTheDocument();
    resetFetchMock();
  });

  it('shows the locating HUD while a lookup is in flight', () => {
    renderWithProviders(<JarvisStatus />);
    expect(screen.getByText('Locating')).toBeInTheDocument();
    expect(screen.getByText('Map')).toBeInTheDocument();
    expect(screen.getByText('Photos')).toBeInTheDocument();
  });
});
