// Reads one key from the machine's secret store: the Keychain on macOS, a sops file on Linux.
// A settings file only names the key. The value goes into the memory of the caller, for the
// environment of one turn; it is never an argument, never written and never part of a reason.
// Ported from 0.5's secrets/, without the shell lookups that its terminal panes needed.
import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';

export interface KeyRef {
  store: 'keychain' | 'sops';
  item: string;
}

export type Key = { ok: true; value: string } | { ok: false; reason: string };
export type Run = (command: string, args: string[], env?: Record<string, string>) => Promise<string | null>;

export const KEY_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const TIMEOUT_MS = 10_000;
const OUTPUT_CAP = 65_536;
/** Seats run on subscriptions. These two would bill each use, so they are never handed out. */
const PAY_PER_USE = new Set(['ANTHROPIC_API_KEY', 'GEMINI_API_KEY']);

const run: Run = (command, args, env) =>
  new Promise((resolve) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'ignore'], timeout: TIMEOUT_MS, ...(env ? { env } : {}) });
    let out = '';
    child.stdout.on('data', (chunk) => {
      out += chunk;
      if (out.length > OUTPUT_CAP) child.kill();
    });
    child.on('error', () => resolve(null));
    child.on('close', (code) => resolve(code === 0 ? out : null));
  });

function checked(value: string, item: string): Key {
  if (value === '') return { ok: false, reason: `key ${item}: its entry is empty` };
  if (!/^[\x21-\x7e]+$/.test(value)) return { ok: false, reason: `key ${item}: its entry is not one plain key` };
  return { ok: true, value };
}

function sopsTool(env: Record<string, string | undefined>, home: string): string | null {
  const places = [...(env.PATH ?? '').split(':').filter((dir) => isAbsolute(dir)), join(home, '.local/bin'), '/usr/local/bin'];
  for (const place of places) {
    try {
      accessSync(join(place, 'sops'), constants.X_OK);
      return join(place, 'sops');
    } catch { /* next place */ }
  }
  return null;
}

export async function readKey(
  ref: KeyRef,
  entity: string,
  options: { run?: Run; env?: Record<string, string | undefined> } = {},
): Promise<Key> {
  const exec = options.run ?? run;
  const env = options.env ?? process.env;
  // Tests run real daemons: with this, none of them can reach a real secret store.
  if (env.TEAM_NO_SECRETS === '1' && options.run === undefined) return { ok: false, reason: 'secret stores are switched off here (TEAM_NO_SECRETS=1)' };
  const { item } = ref;
  if (!KEY_NAME.test(item)) return { ok: false, reason: 'the key name is not a plain word' };
  if (ref.store === 'keychain') {
    const out = await exec('/usr/bin/security', ['find-generic-password', '-s', item, '-w']);
    // An item that does not trust /usr/bin/security asks a person on screen; nobody answers a daemon,
    // so the lookup ends at its time limit, and the seat waits, blocked, with this reason.
    return out === null
      ? { ok: false, reason: `key ${item}: the keychain lookup failed, or waited for a person to allow it; run team doctor --recipes in a terminal, and allow it there` }
      : checked(out.replace(/\n$/, ''), item);
  }
  const name = item.toUpperCase().replaceAll('-', '_').replaceAll('.', '_');
  if (PAY_PER_USE.has(name)) return { ok: false, reason: `key ${item}: a pay-per-use key; seats run on subscriptions` };
  const home = env.HOME ?? homedir();
  const file = env.TEAMCLI_SECRETS_FILE ?? join(home, '.config/sops', `${entity}.env.sops`);
  if (!existsSync(file)) return { ok: false, reason: `key ${item}: the secret store is not set up on this machine` };
  const tool = sopsTool(env, home);
  if (tool === null) return { ok: false, reason: `key ${item}: sops is not installed` };
  const out = await exec(tool, ['decrypt', '--input-type', 'dotenv', '--output-type', 'dotenv', file], {
    HOME: home,
    PATH: env.PATH ?? '',
    SOPS_AGE_KEY_FILE: env.SOPS_AGE_KEY_FILE ?? join(home, '.config/sops/age/keys.txt'),
  });
  if (out === null) return { ok: false, reason: `key ${item}: the secret store could not be opened` };
  const lines = out.split('\n').filter((line) => line.startsWith(`${name}=`));
  if (lines.length !== 1) return { ok: false, reason: `key ${item}: the secret store holds ${lines.length} entries by that name` };
  return checked(lines[0]!.slice(name.length + 1), item);
}
