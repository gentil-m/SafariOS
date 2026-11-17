/**
 * Constant-time comparison of two secrets.
 *
 * Both `X-Sync-Token` and the trip token are compared with this, so a wrong token leaking
 * length or prefix information through response timing is not possible. Length is compared
 * first (a length difference is not secret: the expected token's length is fixed), then the
 * bytes are folded in a loop that always runs over the same number of characters.
 */

/** Byte length of the longer string, so the loop runs a constant number of iterations. */
function maxLength(a: string, b: string): number {
  return a.length > b.length ? a.length : b.length;
}

export function constantTimeEquals(a: string, b: string): boolean {
  // Different lengths can never be equal; comparing them first keeps the loop below simple.
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let index = 0; index < a.length; index += 1) {
    difference |= a.charCodeAt(index) ^ b.charCodeAt(index);
  }
  return difference === 0;
}

/**
 * Comparison that also hides the length of the expected secret: the loop always runs
 * `maxLength` iterations and a length mismatch is folded into the accumulator.
 */
export function constantTimeEqualsVariable(a: string, b: string): boolean {
  const length = maxLength(a, b);
  let difference = a.length ^ b.length;
  for (let index = 0; index < length; index += 1) {
    difference |= (a.charCodeAt(index) || 0) ^ (b.charCodeAt(index) || 0);
  }
  return difference === 0;
}

/** SHA-256 hex of a string, used to store trip tokens (never the token itself). */
export async function sha256Hex(value: string): Promise<string> {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** Opaque, URL-safe random token (32 bytes → 43 base64url chars). */
export function randomToken(byteLength = 32): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
