/**
 * `/chat` is the place conversation. The quote, the trip form and the adjustment composer
 * are not on this page.
 */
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
  it('shows a place field above the message and no trip quote', () => {
    installFetchMock([]);
    renderWithProviders(<ChatPage />, { route: '/chat' });

    const place = screen.getByPlaceholderText('Kigali');
    const message = screen.getByPlaceholderText('je veux aller à Kigali');
    expect(place.compareDocumentPosition(message) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.queryByLabelText('Your trip')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Ask for a change')).not.toBeInTheDocument();
    expect(screen.queryByText(/Quote v/)).not.toBeInTheDocument();
    resetFetchMock();
  });

  it('sends the place and answers in the transcript', async () => {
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

    await user.type(screen.getByPlaceholderText('Kigali'), 'Kigali');
    await user.click(screen.getByRole('button', { name: 'Send' }));

    expect(await screen.findByText('Kigali est la capitale du Rwanda.')).toBeInTheDocument();
    expect(screen.getByText('Kigali')).toBeInTheDocument();
    resetFetchMock();
  });

  it('shows the locating HUD while a lookup is in flight', () => {
    renderWithProviders(<JarvisStatus />);
    expect(screen.getByText('Locating')).toBeInTheDocument();
    expect(screen.getByText('Map')).toBeInTheDocument();
    expect(screen.getByText('Photos')).toBeInTheDocument();
  });
});
