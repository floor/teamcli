// RS256 JWT signing for GitHub App authentication (#775).
import { createSign } from 'node:crypto';

const APP_ID_PATTERN = /^[1-9][0-9]*$/;
const PEM_HEADER = /^-----BEGIN (?:RSA )?PRIVATE KEY-----/m;

/** Signs a GitHub App JWT (`RS256`, `iat = now - 60` for clock drift, `exp = now + 600` max 10 min).
 *  Never includes key material in thrown error messages. */
export function signAppJwt(appId: string, privateKeyPem: string, nowSec: number = Math.floor(Date.now() / 1000)): string {
  if (!APP_ID_PATTERN.test(appId)) {
    throw new Error('GitHub App id must be a positive integer');
  }
  if (!PEM_HEADER.test(privateKeyPem)) {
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
