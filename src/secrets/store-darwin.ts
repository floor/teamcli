// The local secret-store adapter for the system's Keychain. Every platform-specific word and
// command of that store lives here; the neutral interface in store.ts prints none of them. The
// lookup is the one it has always been — `find-generic-password` by service name, `-w` for the
// password alone on standard output — shared by `team git`, `team gh`, `team release check`
// and `team broker`. GitHub reads also match the local account from the entity wrapper. The key
// comes from standard output and never becomes part of the lookup arguments or its diagnostic.
import { spawnSync } from 'node:child_process';
import { hostedCommit } from '../host/request-scope.ts';
import { realSecretRun, SECRET_NAME, type SecretRunner, type SecretRunResult } from './run.ts';
import { systemProbeAllowed, type SecretLookup, type SecretName, type SecretRead, type SecretStore, type SecretStoreOptions } from './store.ts';

export type KeyResult = { ok: true; key: string } | { ok: false; reason: string };

/** The Keychain lookup by service name alone, so a test can stand in for it without running it. */
export type SecurityRun = (service: string) => Promise<SecretRunResult>;

/** The lookup's deadline: at expiry the lookup is terminated and reads unknown. */
export const KEYCHAIN_TIMEOUT_MS = 5_000;
const KEYCHAIN_RETRY_TIMEOUT_MS = 15_000;

/** A bound on what the lookup may print before it is cut off: a key is a short ASCII string. */
const STDOUT_CAP = 4096;
/** Higher cap for multi-line PEM keys (macOS `security -w` hex-encodes items containing newlines). */
const MULTILINE_STDOUT_CAP = 16384;

/** The system tool and its words, as one argv. */
const SECURITY = '/usr/bin/security';
const KEYCHAIN_ACCOUNT = /^[A-Za-z0-9_][A-Za-z0-9._@-]*$/;
function findArgs(service: string, account?: string): string[] {
  return ['find-generic-password', '-s', service, ...(account === undefined ? [] : ['-a', account])];
}

function securityRead(
  run: SecretRunner,
  service: string,
  account?: string,
  timeoutMs = KEYCHAIN_TIMEOUT_MS,
  cap = STDOUT_CAP,
): Promise<SecretRunResult> {
  return run(SECURITY, [...findArgs(service, account), '-w'], { cap, timeoutMs });
}

/** The production wiring of the service-only lookup, with its deadline. */
export const realSecurityRun: SecurityRun = (service) => securityRead(realSecretRun, service);

/**
 * The key as the contract reads it: exactly one trailing line feed removed, then one or more
 * ASCII bytes 0x21 through 0x7e. Empty or any other output is a failure before any request is
 * formed. The output is never echoed into the failure.
 */
export function keyOf(stdout: string): KeyResult {
  const key = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  if (key.length === 0) return { ok: false, reason: 'the lookup printed nothing' };
  for (let index = 0; index < key.length; index++) {
    const code = key.charCodeAt(index);
    if (code < 0x21 || code > 0x7e) return { ok: false, reason: 'the lookup printed an illegal key' };
  }
  return { ok: true, key };
}

/** Multi-line printable ASCII secret (such as a pasted PEM private key, or hex-encoded PEM from
 *  `security -w`): strips one trailing line feed and allows spaces, CR, LF, and 0x21..0x7e. */
export function multilineKeyOf(stdout: string): KeyResult {
  const key = stdout.endsWith('\n') ? stdout.slice(0, -1) : stdout;
  if (key.trim().length === 0) return { ok: false, reason: 'the lookup printed nothing' };
  for (let index = 0; index < key.length; index++) {
    const code = key.charCodeAt(index);
    const ok = (code >= 0x20 && code <= 0x7e) || code === 0x0a || code === 0x0d;
    if (!ok) return { ok: false, reason: 'the lookup printed an illegal key' };
  }
  return { ok: true, key };
}

/** The lookup a launch line runs for one item: the same words `read` runs, as the pane's shell
 *  reads them. The name is a plain word (`SECRET_NAME`), so nothing in it needs quoting. */
export function keychainLookupCommand(service: string, account?: string): string {
  return `${SECURITY} ${findArgs(service, account).join(' ')} -w`;
}

/** A Keychain selector. The generic name and value prefix belong to the other stores. */
function entryOf(name: SecretName): { service: string; account?: string } | null {
  if (typeof name === 'string') return { service: name };
  const account = name.keychainAccount;
  if (account === undefined) return { service: name.keychain };
  return KEYCHAIN_ACCOUNT.test(account) ? { service: name.keychain, account } : null;
}

/** The system tool's exit status when it holds no item by that name. */
const NOT_FOUND = 44;

/** The presence probe: the same lookup without `-w`, so the tool prints the item's attributes and
 *  never its password, and every stream is discarded; only the exit status is read. */
function realProbe(command: string, args: string[]): number | null {
  hostedCommit('node:child_process.spawnSync');
  const result = spawnSync(command, args, { stdio: 'ignore', timeout: KEYCHAIN_TIMEOUT_MS });
  return result.error ? null : result.status;
}

export function darwinSecretStore(options: SecretStoreOptions = {}): SecretStore {
  const run = options.runner ?? realSecretRun;
  const probe = options.probe ?? (systemProbeAllowed(options.env ?? process.env) ? realProbe : null);
  return {
    holds(asked: SecretName): boolean | null {
      const entry = entryOf(asked);
      if (entry === null || !SECRET_NAME.test(entry.service) || probe === null) return null;
      const status = probe(SECURITY, findArgs(entry.service, entry.account));
      return status === 0 ? true : status === NOT_FOUND ? false : null;
    },
    async read(asked: SecretName): Promise<SecretRead> {
      const entry = entryOf(asked);
      if (entry === null) return { ok: false, reason: 'the local Keychain account could not be determined' };
      const multiline = typeof asked !== 'string' && asked.multiline === true;
      const cap = multiline ? MULTILINE_STDOUT_CAP : STDOUT_CAP;
      let out = await securityRead(run, entry.service, entry.account, KEYCHAIN_TIMEOUT_MS, cap);
      if (entry.account !== undefined && !out.ok && out.timeoutMs !== undefined) {
        out = await securityRead(run, entry.service, entry.account, KEYCHAIN_RETRY_TIMEOUT_MS, cap);
      }
      if (!out.ok) {
        const reason = out.timeoutMs === undefined
          ? 'the lookup failed'
          : `the credential store did not answer within ${out.timeoutMs / 1000} s`;
        return { ok: false, reason };
      }
      const key = multiline ? multilineKeyOf(out.stdout) : keyOf(out.stdout);
      return key.ok ? { ok: true, value: key.key } : key;
    },
    lookupCommand(asked: SecretName): SecretLookup {
      const entry = entryOf(asked);
      if (entry === null) return { ok: false, reason: 'the local Keychain account could not be determined' };
      if (!SECRET_NAME.test(entry.service)) return { ok: false, reason: 'the entry name is not a plain word' };
      return { ok: true, command: keychainLookupCommand(entry.service, entry.account) };
    },
  };
}
