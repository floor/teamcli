// RS256 JWT signing for GitHub App authentication (#775).
import { createSign } from 'node:crypto';

const APP_ID_PATTERN = /^[1-9][0-9]*$/;
const PEM_BLOCK = /^-----BEGIN (RSA )?PRIVATE KEY-----([\sA-Za-z0-9+/=]+)-----END \1PRIVATE KEY-----$/;
const BASE64_SINGLE_LINE = /^[A-Za-z0-9+/]+=*$/;

function normalizePem(text: string): string | null {
  const trimmed = text.trim();
  const block = PEM_BLOCK.exec(trimmed);
  if (!block) return null;
  const label = block[1] ?? '';
  const body = block[2]!.replace(/\s+/g, '');
  if (body.length < 64 || !BASE64_SINGLE_LINE.test(body)) return null;
  return `-----BEGIN ${label}PRIVATE KEY-----\n${body.replace(/.{1,64}/g, '$&\n')}-----END ${label}PRIVATE KEY-----`;
}

/** Accepts a complete PEM private-key block (raw multi-line, space-collapsed, or single-line
 *  base64-encoded PEM) and returns a strictly normalized PEM, or null on any other input.
 *  Decodes strictly in memory. */
export function decodeAppPrivateKey(rawKey: string): string | null {
  const trimmed = rawKey.trim();
  const direct = normalizePem(trimmed);
  if (direct !== null) return direct;
  if (BASE64_SINGLE_LINE.test(trimmed) && trimmed.length >= 64) {
    return normalizePem(Buffer.from(trimmed, 'base64').toString('utf8'));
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
