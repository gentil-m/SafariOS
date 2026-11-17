/**
 * The wire message shape the scripted model reads. Declared here (rather than importing the
 * agents' internal `WireMessage`) so the test support code depends on the *contract* the provider
 * speaks, not on the client's internals: if the client changed its transcript shape, this file
 * would keep compiling and the test would fail for the right reason instead of a type error.
 */
export interface WireMessageLike {
  readonly role: 'system' | 'user' | 'assistant' | 'tool';
  readonly content: string | null;
}
