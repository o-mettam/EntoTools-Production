/**
 * Shared cryptographic, bounded-body-reading, and timeout fetch helpers.
 *
 * Uses Web Crypto symmetric/hash primitives (256-bit CSPRNG + SHA-256) so
 * bearer tokens and request-body boundaries do not depend on UUIDv4 (122 bits)
 * or unbounded JSON parsing.
 */

export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Generate `byteLength` cryptographically random bytes encoded as unpadded
// base64url (32 bytes = 256 bits → 43 URL-safe chars, ~128-bit PQ resistance).
export function generateSecureToken(byteLength = 32) {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Hash a bearer secret with SHA-256 before persisting in D1 so a database
// read or backup leak never exposes live session cookies or recovery links.
export async function hashToken(token) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(token)));
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
  return 'sha256:' + hex;
}

// Bounded JSON body reader: enforces `maxBytes` against both declared
// Content-Length and actual UTF-8 payload length before JSON.parse().
export async function readJsonBody(request, maxBytes) {
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (Number.isFinite(declared) && declared > maxBytes) {
    return { ok: false, status: 413, error: 'Request body is too large.' };
  }
  let raw;
  try {
    raw = await request.text();
  } catch (e) {
    return { ok: false, status: 400, error: 'Invalid request body.' };
  }
  if (new TextEncoder().encode(raw).length > maxBytes) {
    return { ok: false, status: 413, error: 'Request body is too large.' };
  }
  try {
    const data = JSON.parse(raw);
    if (!data || typeof data !== 'object') {
      return { ok: false, status: 400, error: 'Invalid request body — expected JSON.' };
    }
    return { ok: true, data };
  } catch (e) {
    return { ok: false, status: 400, error: 'Invalid request body — expected JSON.' };
  }
}

// Outbound fetch with a strict AbortController timeout so hanging upstream
// services cannot tie up Worker isolates indefinitely.
export async function fetchWithTimeout(url, options = {}, timeoutMs = 10000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
