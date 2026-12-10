// RS256 JWT signing for GitHub App authentication (#775).
import { createSign } from 'node:crypto';

const APP_ID_PATTERN = /^[1-9][0-9]*$/;
const PEM_HEADER = /^-----BEGIN (?:RSA )?PRIVATE KEY-----/m;
const BASE64_SINGLE_LINE = /^[A-Za-z0-9+/]+=*$/;

/** Accepts either a raw multi-line PEM or a single-line base64-encoded PEM (the single-line
 *  ASCII form accepted by the system credential store adapters). Decodes strictly in memory. */
export function decodeAppPrivateKey(rawKey: string): string | null {
  const trimmed = rawKey.trim();
  if (PEM_HEADER.test(trimmed)) return trimmed;
  if (BASE64_SINGLE_LINE.test(trimmed) && trimmed.length >= 64) {
    const decoded = Buffer.from(trimmed, 'base64').toString('utf8');
    if (PEM_HEADER.test(decoded)) return decoded;
  }
  return null;
}

/** Signs a GitHub App JWT (`RS256`, `iat = now - 60` for clock drift, `exp = now + 600` max 10 min).
 *  Never includes key material in thrown error messages. */
export function signAppJwt(appId: string, privateKeyInput: string, nowSec: number = Math.floor(Date.now() / 1000)): string {
  if (!APP_ID_PATTERN.test(appId)) {
    throw new Error('GitHub App id must be a positive integer');
  }
  const privateKeyPem = decodeAppPrivateKey(privateKeyInput);
  if (privateKeyPem === null) {
    throw new Error('GitHub App private key is not a valid PEM private key');
  }
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(JSON.stringify({
    iat: nowSec - 60,
    exp: nowSec + 600,
    iss: appId,
  })).toString('base64url');
  const signingInput = `${header}.${payload}`;
  try {
    const signer = createSign('RSA-SHA256');
    signer.update(signingInput);
    signer.end();
    const signature = signer.sign(privateKeyPem).toString('base64url');
    return `${signingInput}.${signature}`;
  } catch {
    throw new Error('GitHub App JWT signing failed');
  }
}
