// floor/teamcli#765: a general grant that lists entities is refused up front, before any owner
// request is filed, any approval is claimed, any signer is called or any grant is published —
// on every issuance route (`--request`, `--approval`, a holder's `--via`, and the pinned
// machine's door), with the one current sentence. The wildcard still issues, and an entity list
// mixed with the wildcard is still a list. Synthetic homes only; where a credential store is in
// play it is a counting fake, so a scene proves no signing call was made.
import { afterAll, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Caller } from '../src/caller.ts';
import { generalGrantsFolder, SCOPED_GRANT_REFUSAL } from '../src/client/general-grant.ts';
import { actionRequestsFolder } from '../src/client/team-create.ts';
import type { OwnerSeatKeyStore } from '../src/client/owner-seat.ts';
import { runClient } from '../src/commands/client.ts';
import { fixtureBase, gitEnv, testIo } from './helpers.ts';

const homes: string[] = [];
afterAll(() => { for (const h of homes) rmSync(h, { recursive: true, force: true }); });

// A caller that is no team's pane, so the pane guard never enters the scene.
const OUTSIDE: Caller = { kind: 'unplaced', reason: "its parent processes can't be read to the top" };

function world(): { home: string; root: string; pub: string } {
  const base = fixtureBase('.gg-list-refusal-');
  homes.push(base);
  const home = join(base, 'home');
  const root = join(base, 'repo');
  mkdirSync(home, { recursive: true });
  mkdirSync(root, { recursive: true });
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root, env: gitEnv(), stdio: 'ignore' });
  const pub = join(base, 'client.pub');
  writeFileSync(pub, JSON.stringify({ public_key: 'ed25519:abc' }));
  return { home, root, pub };
}

/** A credential store that counts every call: the refusal must land before any of them. */
function countingStore(): OwnerSeatKeyStore & { calls: number } {
  const store = {
    calls: 0,
    name: 'counting-fake-store',
    available: () => { store.calls++; return true; },
    create: () => { store.calls++; return { ok: false as const, why: 'never called in these scenes' }; },
    publicKey: () => { store.calls++; return { ok: false as const, why: 'never called in these scenes' }; },
    sign: () => { store.calls++; return { ok: false as const, why: 'never called in these scenes' }; },
    pinSet: () => { store.calls++; return { ok: false as const, why: 'never called in these scenes' }; },
    pinGet: () => { store.calls++; return { ok: false as const, why: 'never called in these scenes' }; },
  };
  return store;
}

function requestFiles(home: string): string[] {
  const folder = actionRequestsFolder(home);
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((name) => name.endsWith('.json'));
}

function grantFiles(home: string): string[] {
  const folder = generalGrantsFolder(home);
  if (!existsSync(folder)) return [];
  return readdirSync(folder).filter((name) => name.endsWith('.json'));
}

const LIST = ['--entities', 'floor'];

test('--request with an entity list files no request, calls no signer and writes no grant', () => {
  const { home, root, pub } = world();
  const store = countingStore();
  const io = testIo(root, OUTSIDE);
  io.env = { HOME: home };
  const code = runClient(['general-grant', '--to', 'worker', '--public-key', pub, ...LIST, '--ops', 'send,reply', '--request'], io, home, store);
  expect(code).toBe(1);
  expect(io.err).toContain(SCOPED_GRANT_REFUSAL);
  expect(io.out).not.toContain('requested');
  expect(requestFiles(home)).toEqual([]);
  expect(grantFiles(home)).toEqual([]);
  expect(store.calls).toBe(0);
});

test('--approval with an entity list never looks at the approval, calls no signer and writes no grant', () => {
  const { home, root, pub } = world();
  const store = countingStore();
  const io = testIo(root, OUTSIDE);
  io.env = { HOME: home };
  // The id names no record: a run that even read the approval would answer with that error
  // instead, so the sentence itself proves the approval was never touched.
  const code = runClient(['general-grant', '--to', 'worker', '--public-key', pub, ...LIST, '--approval', 'oa_000000000000000000000001'], io, home, store);
  expect(code).toBe(1);
  expect(io.err).toContain(SCOPED_GRANT_REFUSAL);
  expect(io.err).not.toContain('oa_000000000000000000000001');
  expect(requestFiles(home)).toEqual([]);
  expect(grantFiles(home)).toEqual([]);
  expect(store.calls).toBe(0);
});

test('a holder --via with an entity list is refused before the held grant is even opened', () => {
  const { home, root, pub } = world();
  const store = countingStore();
  const io = testIo(root, OUTSIDE);
  io.env = { HOME: home };
  // Both files are missing: any later refusal would name the unreadable parent grant, so the
  // sentence proves the refusal landed first.
  const code = runClient(['general-grant', '--to', 'worker', '--public-key', pub, ...LIST, '--via', 'missing-grant.json', '--key', 'missing.key'], io, home, store);
  expect(code).toBe(1);
  expect(io.err).toContain(SCOPED_GRANT_REFUSAL);
  expect(io.err).not.toContain('cannot be read as a general grant');
  expect(grantFiles(home)).toEqual([]);
  expect(store.calls).toBe(0);
});

test('the pinned machine door refuses an entity list before its request is filed', () => {
  const { home, root, pub } = world();
  // Anything at the pin path marks the machine pinned (src/client/owner-pin-path.ts): the owner
  // signs on another machine, and the grant's words would be what she signs.
  mkdirSync(join(home, '.config', 'team'), { recursive: true });
  writeFileSync(join(home, '.config', 'team', 'owner-seat-pin.json'), '{}\n');
  const store = countingStore();
  const io = testIo(root, OUTSIDE);
  io.env = { HOME: home };
  const code = runClient(['general-grant', '--to', 'worker', '--public-key', pub, ...LIST, '--ops', 'send', '--request'], io, home, store);
  expect(code).toBe(1);
  expect(io.err).toContain(SCOPED_GRANT_REFUSAL);
  expect(requestFiles(home)).toEqual([]);
  expect(grantFiles(home)).toEqual([]);
  expect(store.calls).toBe(0);
});

test('the wildcard still takes the ordinary path, and a wildcard word inside a list is a usage error', () => {
  const { home, root, pub } = world();
  // Wildcard, held route with a missing parent: the run reaches the held-grant read, proving the
  // entity guard passed it through. `all` is the same wildcard.
  for (const word of ['*', 'all']) {
    const wild = testIo(root, OUTSIDE);
    wild.env = { HOME: home };
    const code = runClient(['general-grant', '--to', 'worker', '--public-key', pub, '--entities', word, '--via', 'missing-grant.json', '--key', 'missing.key'], wild, home);
    expect(code).toBe(1);
    expect(wild.err).toContain('cannot be read as a general grant');
    expect(wild.err).not.toContain(SCOPED_GRANT_REFUSAL);
  }
  // The wildcard never mixes into a list: `parseEntities` refuses it as a usage error before the
  // entity guard is reached.
  const mixed = testIo(root, OUTSIDE);
  mixed.env = { HOME: home };
  const mixedCode = runClient(['general-grant', '--to', 'worker', '--public-key', pub, '--entities', '*,floor', '--via', 'missing-grant.json', '--key', 'missing.key'], mixed, home);
  expect(mixedCode).toBe(2);
  expect(mixed.err).toContain('"*" is not an entity slug');
});
