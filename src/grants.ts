// The owner's grant for the move from 0.5 (design questions, decision 71). Until the coordinator
// moves, 1.0 has no seat that may start a team, so the first teams cannot move. A grant lets an
// agent outside TeamCLI run a few named commands on named teams until a date. 1.0 writes its card;
// the owner signs it on 0.5's owner page, with the signers already enrolled; 1.0 checks that
// signature here. The requester is written down but not proved. That suits 1.0's model, which
// guards against mistakes rather than hostile programs. The grant ends at its date, or as soon as
// the entity names a coordinator. It goes, with the import script, when the last team has moved.
//
//   <entity>/grants/g1_<24 hex>.json               the card, written by 1.0
//   <entity>/grants/g1_<24 hex>.seat-answer.json   the owner's signed answer, written by 0.5's page
import { createHash, createPublicKey, randomBytes, verify } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join } from 'node:path';
import { NAME, type Config } from './config.ts';
import { UserError } from './errors.ts';

/** The commands a grant may name: what the first teams need, and nothing else. */
export const GRANTABLE = ['doctor', 'down', 'send', 'up'];
const ID = /^g1_[0-9a-f]{24}$/;
const PARAMS_DOMAIN = 'team1-grant-params-v1\n';
/** 0.5's owner-seat answer: its domain and canonical form (0.5, src/client/owner-signature.ts). */
const ANSWER_DOMAIN = 'team-owner-seat-answer-v2\n';
const ANSWER_WINDOW_MS = 24 * 3600_000;
const LONGEST_MS = 8 * 24 * 3600_000;

function withinWindow(start: number, end: number, max: number): boolean {
  const duration = end - start;
  return duration > 0 && duration <= max;
}

export interface GrantCard {
  format: 1;
  kind: 'v1-grant';
  request_id: string;
  entity: string;
  /** Who asked, as they said: not proved. */
  requester: string;
  commands: string[];
  teams: string[];
  /** When the grant ends. */
  until: string;
  created: string;
  /** The card's answer window: an answer signed after it grants nothing. */
  expires_at: string;
  params_sha256: string;
  /** Display only: not part of the hash. */
  note?: string;
}

interface Answer {
  kind: string; request_id: string; params_sha256: string; choice: string; team: string; seat: string; at: string; scope?: string;
}

export function paramsHash(card: Omit<GrantCard, 'params_sha256'>): string {
  const { request_id, entity, requester, commands, teams, until, created, expires_at } = card;
  return createHash('sha256').update(PARAMS_DOMAIN + JSON.stringify({ request_id, entity, requester, commands, teams, until, created, expires_at }), 'utf8').digest('hex');
}

export function answerBytes(answer: Answer): Buffer {
  const { kind, request_id, params_sha256, choice, team, seat, at } = answer;
  return Buffer.from(ANSWER_DOMAIN + JSON.stringify({ kind, request_id, params_sha256, choice, team, seat, at, scope: answer.scope ?? null }), 'utf8');
}

export function newCard(input: { entity: string; requester: string; commands: string[]; teams: string[]; until: string; note?: string }, now: Date = new Date()): GrantCard {
  const commands = [...new Set(input.commands)].sort();
  if (commands.length === 0 || commands.some((command) => !GRANTABLE.includes(command))) throw new UserError(`a grant names only ${GRANTABLE.join(', ')}`);
  const until = new Date(input.until);
  if (!withinWindow(now.getTime(), until.getTime(), LONGEST_MS)) throw new UserError('a grant ends after it is asked, and at most 8 days later');
  const body = {
    format: 1 as const, kind: 'v1-grant' as const, request_id: `g1_${randomBytes(12).toString('hex')}`, entity: input.entity, requester: input.requester,
    commands, teams: [...new Set(input.teams)].sort(), until: until.toISOString(), created: now.toISOString(),
    expires_at: new Date(now.getTime() + ANSWER_WINDOW_MS).toISOString(),
  };
  return { ...body, params_sha256: paramsHash(body), ...(input.note ? { note: input.note } : {}) };
}

export function writeCard(entityDir: string, card: GrantCard): string {
  const dir = join(entityDir, 'grants');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, `${card.request_id}.json`);
  writeFileSync(file, `${JSON.stringify(card, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
  return file;
}

const P256_SPKI = Buffer.from('3059301306072a8648ce3d020106082a8648ce3d030107034200', 'hex');

function ecdsaOk(publicHex: string, data: Buffer, signature: string): boolean {
  if (!/^04[0-9a-f]{128}$/.test(publicHex) || !/^[0-9a-f]+$/.test(signature)) return false;
  try {
    const key = createPublicKey({ key: Buffer.concat([P256_SPKI, Buffer.from(publicHex, 'hex')]), format: 'der', type: 'spki' });
    return verify('sha256', data, { key, dsaEncoding: 'der' }, Buffer.from(signature, 'hex'));
  } catch {
    return false;
  }
}

/** 0.5's rule for one signature, by a device key or a passkey assertion (0.5, `signatureOk`). */
function signatureOk(signer: { type: string; rp_id?: string }, publicHex: string, answer: Answer, signature: string, webauthn?: { authenticator_data: string; client_data_json: string }): boolean {
  const bytes = answerBytes(answer);
  if (signer.type === 'mac-keystore') return ecdsaOk(publicHex, bytes, signature);
  if (signer.type !== 'webauthn' || webauthn === undefined) return false;
  const challenge = createHash('sha256').update(bytes).digest('base64url');
  const auth = Buffer.from(webauthn.authenticator_data, 'base64url');
  const client = Buffer.from(webauthn.client_data_json, 'base64url');
  let data: { type?: string; challenge?: string };
  try {
    data = JSON.parse(client.toString('utf8'));
  } catch {
    return false;
  }
  if (data.type !== 'webauthn.get' || data.challenge !== challenge) return false;
  if (auth.length < 37 || !auth.subarray(0, 32).equals(createHash('sha256').update(signer.rp_id ?? '').digest()) || (auth[32]! & 0x01) === 0) return false;
  return ecdsaOk(publicHex, Buffer.concat([auth, createHash('sha256').update(client).digest()]), signature);
}

export class Grants {
  readonly #config: Pick<Config, 'entityOf'>;
  readonly #user: string;
  readonly #now: () => Date;

  constructor(config: Pick<Config, 'entityOf'>, env: Record<string, string | undefined> = process.env, now: () => Date = () => new Date()) {
    this.#config = config;
    this.#user = env.HOME ?? homedir();
    this.#now = now;
  }

  /** The signed grant that lets an agent outside TeamCLI run `command` on `team` now, if any. */
  admits(command: string, team: string): GrantCard | null {
    const word = command.split(' ')[0]!;
    let entity;
    try {
      entity = this.#config.entityOf(team);
    } catch {
      return null;
    }
    if (entity.coordinator !== undefined || !Object.hasOwn(entity.teams, team)) return null;
    const dir = join(entity.dir, 'grants');
    if (!existsSync(dir)) return null;
    const now = this.#now().getTime();
    if (!Number.isFinite(now)) return null;
    for (const name of readdirSync(dir).filter((one) => /^g1_[0-9a-f]{24}\.json$/.test(one)).sort()) {
      const card = this.#card(join(dir, name));
      if (card === null || card.entity !== entity.name || !card.commands.includes(word) || !card.teams.includes(team)) continue;
      if (now < Date.parse(card.created) || now > Date.parse(card.until)) continue;
      if (this.#signed(dir, card)) return card;
    }
    return null;
  }

  #card(file: string): GrantCard | null {
    try {
      const card = JSON.parse(readFileSync(file, 'utf8')) as GrantCard;
      if (card.format !== 1 || card.kind !== 'v1-grant') return null;
      if (typeof card.request_id !== 'string' || !ID.test(card.request_id) || `${card.request_id}.json` !== basename(file)) return null;
      if (typeof card.entity !== 'string' || !NAME.test(card.entity)) return null;
      if (typeof card.requester !== 'string' || card.requester.trim() === '') return null;
      if (card.note !== undefined && typeof card.note !== 'string') return null;
      if (!Array.isArray(card.commands) || card.commands.length === 0) return null;
      if (!card.commands.every((command) => GRANTABLE.includes(command))) return null;
      if (!Array.isArray(card.teams) || card.teams.length === 0) return null;
      if (!card.teams.every((team) => typeof team === 'string' && NAME.test(team))) return null;
      if (typeof card.created !== 'string' || typeof card.expires_at !== 'string' || typeof card.until !== 'string') return null;
      const created = Date.parse(card.created);
      if (!withinWindow(created, Date.parse(card.expires_at), ANSWER_WINDOW_MS)) return null;
      if (!withinWindow(created, Date.parse(card.until), LONGEST_MS)) return null;
      return paramsHash(card) === card.params_sha256 ? card : null;
    } catch {
      return null;
    }
  }

  #signed(dir: string, card: GrantCard): boolean {
    try {
      const text = readFileSync(join(dir, `${card.request_id}.seat-answer.json`), 'utf8');
      const signed = JSON.parse(text) as { owner_seat_answer?: Answer; signer?: string; signature?: string; webauthn?: { authenticator_data: string; client_data_json: string } };
      const answer = signed.owner_seat_answer;
      if (answer === undefined || typeof signed.signer !== 'string' || typeof signed.signature !== 'string') return false;
      if (answer.kind !== 'v1-grant' || answer.choice !== 'once' || answer.seat !== 'owner') return false;
      if (answer.request_id !== card.request_id || answer.params_sha256 !== card.params_sha256) return false;
      if (typeof answer.at !== 'string' || typeof answer.team !== 'string' || answer.team === '') return false;
      const at = Date.parse(answer.at);
      const deadline = Math.min(Date.parse(card.expires_at), Date.parse(card.until));
      if (!Number.isFinite(at) || at < Date.parse(card.created) || at > deadline) return false;
      const seat = JSON.parse(readFileSync(join(this.#user, '.config/team/owner-seat.json'), 'utf8')) as { team?: string; signers?: { name: string; type: string; public_key: string; label: string; rp_id?: string }[] };
      if (answer.team !== seat.team) return false;
      const signer = seat.signers?.find((one) => one.name === signed.signer);
      // owner-seat.json is a file anyone running as this user can write: the key must also be the
      // one the credential store holds, read back through 0.5's own helper.
      if (signer === undefined || this.#held(signer) !== signer.public_key) return false;
      return signatureOk(signer, signer.public_key, answer, signed.signature, signed.webauthn);
    } catch {
      return false;
    }
  }

  /** The signer's key as the credential store holds it: a device key read back, or a passkey's pin. */
  #held(signer: { type: string; label: string }): string | null {
    const helper = join(this.#user, '.config/team-owner-seat/owner-seat-keystore');
    if (!existsSync(helper)) return null;
    const out = spawnSync(helper, [signer.type === 'mac-keystore' ? 'public' : 'pin-get', signer.label], { encoding: 'utf8', timeout: 30_000, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.status === 0 ? out.stdout.trim() : null;
  }
}
