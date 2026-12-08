/** AI chat only — message composer and thread, no place field (`/chat`). */
import { DiscoverPanel } from '../components/discover/discover-panel';

export function ChatPage() {
  return <DiscoverPanel mode="chat" />;
}
