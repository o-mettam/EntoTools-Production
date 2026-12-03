/**
 * WebAuthn relying-party config for accounts (#35).
 *
 * A passkey's RP ID is bound to the exact domain it was registered under —
 * this is a WebAuthn spec constraint, not a config choice (see issue #35,
 * "Open decision #1"). entotools.org is the canonical account domain:
 * entotools.com/www.entotools.com now 301-redirect every path to the bare
 * https://entotools.org/ root (verified live — not just the homepage, every
 * path), so nobody ever actually loads a page with the browser at .com
 * anymore. A credential registered under RP ID "entotools.org" cannot be
 * used to log in on .com, but that's moot given .com never renders a page to
 * register or log in from in the first place.
 *
 * Local dev is a genuine WebAuthn exception (the spec allows http://localhost
 * for testing), so it gets its own RP ID rather than trying to force
 * "entotools.org" to work over plain HTTP.
 */
import { COSEALG } from '@simplewebauthn/server/helpers';

export function rpConfigFor(url) {
  const host = url.hostname;
  if (host === 'localhost' || host === '127.0.0.1') {
    return { rpID: 'localhost', origin: 'http://localhost:8788' };
  }
  return {
    rpID: 'entotools.org',
    origin: ['https://entotools.org', 'https://www.entotools.org'],
  };
}

// Allowed public-key algorithms for NEW passkey registrations.
// Excludes RSA (COSEALG.RS256) so new credentials use Ed25519 / ECDSA P-256 /
// P-384, and opts into higher-margin ML-DSA (65/87) if the Workers runtime
// exposes SubtleCrypto support for them. Existing credentials still verify on
// login regardless of key type so existing users are never locked out.
export function supportedRegistrationAlgorithms() {
  const algs = [COSEALG.EdDSA, COSEALG.ES256, COSEALG.ES384];
  const supports = globalThis.SubtleCrypto && typeof globalThis.SubtleCrypto.supports === 'function'
    ? (name) => { try { return globalThis.SubtleCrypto.supports('verify', name); } catch (e) { return false; } }
    : () => false;
  if (supports('ML-DSA-65')) algs.unshift(COSEALG.ML_DSA_65);
  if (supports('ML-DSA-87')) algs.unshift(COSEALG.ML_DSA_87);
  return algs;
}

// Decode the challenge embedded in a WebAuthn response's clientDataJSON,
// without needing to run full verification first — used to look up which
// pending challenge (and its stashed registration/login context) this
// response is answering.
export function decodeClientDataChallenge(credential) {
  const clientDataJSON = credential && credential.response && credential.response.clientDataJSON;
  if (!clientDataJSON) return null;
  try {
    const json = JSON.parse(base64UrlDecodeToString(clientDataJSON));
    return json.challenge || null;
  } catch (e) {
    return null;
  }
}

function base64UrlDecodeToString(b64url) {
  const b64 = b64url.replace(/-/g, '+').replace(/_/g, '/');
  const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
  const binary = atob(padded);
  return binary;
}
