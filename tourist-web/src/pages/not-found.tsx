/** Unknown route: a real 404 for the tourist, not a blank page. */
import { Link } from 'react-router';
import { EmptyState } from '../components/ui';

export function NotFoundPage() {
  return (
    <EmptyState title="That page does not exist">
      <p>The link may be old or mistyped. Everything about your trip starts here.</p>
      <Link className="font-semibold text-brand underline" to="/">
        Back to the start →
      </Link>
    </EmptyState>
  );
}
