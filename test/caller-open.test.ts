// The caller with security.callers off, the default: named for the record, and refused only as a client.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { authorizeOpen, identify, ownersOnly, type Caller } from '../src/caller.ts';
import type { ProcessFacts } from '../src/process.ts';
import type { ClientRow, Store, TurnRow } from '../src/store.ts';

const process_ = (name: string, terminal: boolean): ProcessFacts => ({ pid: 9, ppid: 1, start: '1', names: [name], terminal });
const N8N = createHash('sha256').update('n8n-token').digest('hex');
const store: Pick<Store, 'turnByMark' | 'clientByToken'> = {
  turnByMark: (mark) => (mark === 'good' ? { team: 'demo', seat: 'builder' } as TurnRow : null),
  clientByToken: (hash) => (hash === N8N ? { name: 'n8n', allow: ['send', 'status', 'restart'], teams: ['demo'] } as ClientRow : null),
};
const who = (chain: ProcessFacts[] | null, mark?: string) => identify({ pid: 9, ...(mark ? { mark } : {}) }, store, () => chain);

describe('who runs a command, for the record', () => {
  test('a mark is a seat, whatever its parents are; an old mark leaves the parents to tell', () => {
    expect(who(null, 'good')).toEqual({ kind: 'seat', team: 'demo', seat: 'builder' });
    expect(who([process_('zsh', true)], 'old')).toEqual({ kind: 'person' });
  });

  test('a terminal is a person, unless an agent is among the parents; anything else is an agent', () => {
    expect(who([process_('team', true), process_('zsh', true)])).toEqual({ kind: 'person' });
    expect(who([process_('zsh', true), process_('claude', true)])).toEqual({ kind: 'agent' });
    expect(who([process_('cron', false)])).toEqual({ kind: 'agent' });
    expect(who(null)).toEqual({ kind: 'agent' });
  });

  test('--from names the caller only of a command that came in through sshd', () => {
    const from = (chain: ProcessFacts[], word: string) => identify({ pid: 9, from: word }, store, () => chain);
    const ssh = [process_('team', false), process_('zsh', false), process_('sshd: me@notty', false), process_('/usr/sbin/sshd', false)];
    expect(from(ssh, 'lead@demo')).toEqual({ kind: 'remote', as: { kind: 'seat', team: 'demo', seat: 'lead' } });
    expect(from(ssh, 'person')).toEqual({ kind: 'remote', as: { kind: 'person' } });
    expect(from([process_('team', false), process_('/usr/libexec/sshd-session', false)], 'agent')).toEqual({ kind: 'remote', as: { kind: 'agent' } });
    expect(() => from(ssh, 'lead@demo@x')).toThrow('names no caller');
    // Without sshd the claim is ignored; an agent among the parents stays an agent; a terminal is a person.
    expect(from([process_('team', false), process_('launchd', false)], 'chief@main')).toEqual({ kind: 'agent' });
    expect(from([...ssh, process_('codex', false)], 'chief@main')).toEqual({ kind: 'agent' });
    expect(from([process_('team', true), process_('sshd: me@ttys001', false)], 'agent')).toEqual({ kind: 'person' });
  });
});

describe('what each may run', () => {
  const runs = (caller: Caller, command: string, target: { team?: string } = {}): boolean => {
    try {
      authorizeOpen(caller, command, target);
      return true;
    } catch (error) {
      expect((error as Error).message).toStartWith('refused: ');
      return false;
    }
  };

  test.each([
    ['a person', { kind: 'person' } as Caller],
    ['a seat on another team', { kind: 'seat', team: 'main', seat: 'builder' } as Caller],
    ['an agent outside TeamCLI', { kind: 'agent' } as Caller],
    ['a command that came by ssh', { kind: 'remote', as: { kind: 'agent' } } as Caller],
  ] as const)('%s runs every command, on every team', (_, caller) => {
    for (const command of ['init', 'up', 'down', 'swap', 'doctor recipes', 'config set', 'client add', 'daemon stop', 'open']) {
      expect(runs(caller, command, { team: 'demo' })).toBe(true);
    }
  });

  test('an outside program is known by its token, which wins over the process chain', () => {
    expect(identify({ pid: 9, client: 'n8n-token' }, store, () => null)).toEqual({ kind: 'client', name: 'n8n', allow: ['send', 'status', 'restart'], teams: ['demo'] });
    expect(() => identify({ pid: 9, client: 'made-up' }, store, () => null)).toThrow('refused: the token in TEAM_CLIENT belongs to no client');
  });

  test('an outside program runs only the commands and the teams of its entry', () => {
    const client = identify({ pid: 9, client: 'n8n-token' }, store, () => null);
    expect([runs(client, 'send', { team: 'demo' }), runs(client, 'restart', { team: 'demo' }), runs(client, 'status')]).toEqual([true, true, true]);
    expect([runs(client, 'send', { team: 'other' }), runs(client, 'swap', { team: 'demo' }), runs(client, 'config set', { team: 'demo' })]).toEqual([false, false, false]);
    expect(() => authorizeOpen({ kind: 'client', name: 'stale', allow: ['daemon'], teams: ['demo'] }, 'daemon stop', {})).toThrow('refused:');
    expect(() => authorizeOpen(client, 'swap', { team: 'demo' })).toThrow('refused: the client n8n may not run "swap" on demo');
  });

  test('the owner reserved scope needs a person at a terminal of this machine', () => {
    expect(() => ownersOnly({ kind: 'person' }, 'paid overage')).not.toThrow();
    for (const caller of [{ kind: 'agent' }, { kind: 'seat', team: 'main', seat: 'lead' }, { kind: 'remote', as: { kind: 'person' } }] as Caller[]) {
      expect(() => ownersOnly(caller, 'paid overage')).toThrow("refused: paid overage is the owner's: a person at a terminal of this machine");
    }
  });
});
