/**
 * A failed render must never show a blank screen in front of a jury (§B of the brief).
 *
 * This boundary is intentionally dumb: it shows what kind of error happened, offers a reload, and
 * offers a way back to a safe page. It does not try to recover automatically — a render crash
 * usually means the data is wrong, and reloading is the honest fix.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { Button } from './ui';

interface Props {
  children: ReactNode;
}

interface State {
  error: Error | null;
}

export class ErrorBoundary extends Component<Props, State> {
  override state: State = { error: null };

  static getDerivedStateFromError(error: Error): State {
    return { error };
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    // Kept as a single line: the demo console should stay readable.
    console.error('[tourist-web] render error', error.message, info.componentStack);
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (error === null) return this.props.children;
    return (
      <main className="mx-auto flex min-h-dvh w-full max-w-xl flex-col justify-center gap-4 px-5 py-10">
        <h1 className="text-2xl font-bold tracking-tight">Something went wrong on this screen</h1>
        <p className="text-ink-soft">
          Your trip is safe — nothing was lost. Reload the page to continue, or go back to the start
          and open your trip again.
        </p>
        <p className="rounded-lg border border-line bg-surface p-3 font-mono text-xs text-ink-soft">
          {error.message}
        </p>
        <div className="flex flex-wrap gap-2">
          <Button onClick={() => window.location.reload()}>Reload the page</Button>
          <Button variant="secondary" onClick={() => window.location.assign('/')}>
            Back to the start
          </Button>
        </div>
      </main>
    );
  }
}
