// The caller with security.callers on: identification is strict, and each command needs its right or an owner grant.
import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { authorize, identify, type Caller, type Right } from '../src/caller.ts';
import type { Config } from '../src/config.ts';
import type { ProcessFacts } from '../src/process.ts';
import type { ClientRow, Store, TurnRow } from '../src/store.ts';

const process_ = (name: string, terminal: boolean): ProcessFacts => ({ pid: 9, ppid: 1, start: '1', names: [name], terminal });
const N8N = createHash('sha256').update('n8n-token').digest('hex');
const store: Pick<Store, 'turnByMark' | 'clientByToken'> = {
  turnByMark: (mark) => (mark === 'good' ? { team: 'demo', seat: 'builder' } as TurnRow : null),
  clientByToken: (hash) => (hash === N8N ? { name: 'n8n', allow: ['send', 'status', 'restart'], teams: ['demo'] } as ClientRow : null),
};
const who = (chain: ProcessFacts[] | null, mark?: string) => identify({ pid: 9, ...(mark ? { mark } : {}) }, store, () => chain, true);

describe('who runs a command', () => {
  test('a mark is a seat, whatever its parents are; an old mark is nobody', () => {
    expect(who(null, 'good')).toEqual({ kind: 'seat', team: 'demo', seat: 'builder' });
    expect(() => who([process_('zsh', true)], 'old')).toThrow('belongs to no running turn');
  });

  test('a terminal is a person, unless an agent is among the parents', () => {
    expect(who([process_('team', true), process_('zsh', true)])).toEqual({ kind: 'person' });
    expect(who([process_('zsh', true), process_('claude', true)])).toEqual({ kind: 'agent' });
  });

  test('--from is taken only from a command that came in through sshd', () => {
    const from = (chain: ProcessFacts[], word: string) => identify({ pid: 9, from: word }, store, () => chain, true);
    const ssh = [process_('team', false), process_('zsh', false), process_('sshd: me@notty', false), process_('/usr/sbin/sshd', false)];
    expect(from(ssh, 'lead@demo')).toEqual({ kind: 'remote', as: { kind: 'seat', team: 'demo', seat: 'lead' } });
    expect(from(ssh, 'person')).toEqual({ kind: 'remote', as: { kind: 'person' } });
    expect(from([process_('team', false), process_('/usr/libexec/sshd-session', false)], 'agent')).toEqual({ kind: 'remote', as: { kind: 'agent' } });
    expect(() => from(ssh, 'lead@demo@x')).toThrow('names no caller');
    // Here, without sshd, it is refused; an agent among the parents stays an agent; a terminal is a person.
    expect(() => from([process_('team', false), process_('launchd', false)], 'chief@main')).toThrow('only for a command that came in by ssh');
    expect(from([...ssh, process_('codex', false)], 'chief@main')).toEqual({ kind: 'agent' });
    expect(from([process_('team', true), process_('sshd: me@ttys001', false)], 'agent')).toEqual({ kind: 'person' });
  });

  test('anything else is refused, and told what is missing', () => {
    expect(() => who([process_('cron', false)])).toThrow('no mark in TEAM_TURN, and no terminal');
    expect(() => who(null)).toThrow('cannot be read');
  });
});

describe('what each may do', () => {
  const config = {
    entityOf: () => ({ name: 'cedar', dir: '', machines: {}, coordinator: 'chief@main', teams: { demo: 'local', main: 'local' } }),
    team: () => ({ lead: 'lead' }),
  } as unknown as Pick<Config, 'entityOf' | 'team'>;
  const seat = (name: string, team = 'demo'): Caller => ({ kind: 'seat', team, seat: name });
  test('a command that came by ssh has the rights of the caller it names, but never the right of a person alone', () => {
    const remote = (as: Caller): Caller => ({ kind: 'remote', as } as Caller);
    expect(may(remote(seat('chief', 'main')), 'lead', 'swap', { team: 'demo', seat: 'builder' })).toBe(true);
    expect(may(remote(seat('builder', 'main')), 'lead', 'swap', { team: 'demo', seat: 'builder' })).toBe(false);
    expect(may(remote({ kind: 'person' }), 'coordinator', 'init', {})).toBe(true);
    expect(may(remote({ kind: 'person' }), 'person', 'daemon install', {})).toBe(false);
    expect(may(remote({ kind: 'agent' }), 'agent', 'status', { team: 'demo' })).toBe(true);
  });
  const may = (caller: Caller, right: Right, command: string, target: { team?: string; seat?: string }): boolean => {
    try {
      authorize(caller, right, command, target, config);
      return true;
    } catch (error) {
      expect((error as Error).message).toStartWith('refused: ');
      return false;
    }
  };

  test.each([
    ['a person', { kind: 'person' } as Caller, 'coordinator', 'init', {}, true],
    ['the coordinator on any team', seat('chief', 'main'), 'lead', 'swap', { team: 'demo', seat: 'builder' }, true],
    ['the coordinator in another entity', seat('chief', 'main'), 'lead', 'swap', { team: 'elsewhere', seat: 'x' }, false],
    ['a lead on its team', seat('lead'), 'lead', 'down', { team: 'demo' }, true],
    ['a lead on another team', seat('lead'), 'lead', 'down', { team: 'main' }, false],
    ['a lead creating a team', seat('lead'), 'coordinator', 'init', {}, false],
    ['a seat reading the log', seat('builder'), 'seat', 'log', { team: 'demo' }, true],
    ['a seat stopping another', seat('builder'), 'lead', 'down', { team: 'demo', seat: 'lead' }, false],
    ['a seat restarting itself', seat('builder'), 'lead', 'restart', { team: 'demo', seat: 'builder' }, true],
    ['a seat restarting another', seat('builder'), 'lead', 'restart', { team: 'demo', seat: 'lead' }, false],
    ['a foreign agent sending', { kind: 'agent' } as Caller, 'agent', 'send', { team: 'demo', seat: 'lead' }, true],
    ['a foreign agent reading the log', { kind: 'agent' } as Caller, 'seat', 'log', { team: 'demo' }, false],
  ] as const)('%s', (_, caller, right, command, target, allowed) => {
    expect(may(caller, right, command, target)).toBe(allowed);
  });
});

describe('an outside program', () => {
  const config = {
    entityOf: () => ({ name: 'cedar', teams: { demo: 'local', other: 'local' }, coordinator: undefined }),
    team: () => ({ lead: 'lead' }),
  } as unknown as Config;
  const client = identify({ pid: 9, client: 'n8n-token' }, store, () => null, true);

  test('is known by its token, which wins over the process chain', () => {
    expect(client).toEqual({ kind: 'client', name: 'n8n', allow: ['send', 'status', 'restart'], teams: ['demo'] });
    expect(() => identify({ pid: 9, client: 'made-up' }, store, () => null, true)).toThrow('refused: the token in TEAM_CLIENT belongs to no client');
  });

  test('runs the commands of its entry, on its teams, and never config, client, approve or daemon', () => {
    const may = (command: string, right: Right, team?: string) => {
      try {
        authorize(client, right, command, team ? { team } : {}, config);
        return true;
      } catch {
        return false;
      }
    };
    expect([may('send', 'seat', 'demo'), may('restart', 'lead', 'demo'), may('status', 'agent')]).toEqual([true, true, true]);
    expect([may('send', 'seat', 'other'), may('swap', 'lead', 'demo'), may('open', 'person', 'demo')]).toEqual([false, false, false]);
    const both = { ...client, allow: ['config', 'daemon'] } as Caller;
    expect(() => authorize(both, 'agent', 'daemon status', {}, config)).toThrow('refused: the client n8n may not run "daemon status"');
    expect(() => authorize(both, 'lead', 'config set', { team: 'demo' }, config)).toThrow('refused: the client n8n may not run "config set" on demo');
  });
});

describe('an agent outside TeamCLI with the owner grant', () => {
  const config = {
    entityOf: () => ({ name: 'cedar', teams: { demo: 'local' }, coordinator: undefined }),
    team: () => ({ lead: 'lead' }),
  } as unknown as Config;
  const agent: Caller = { kind: 'agent' };
  const granted = (command: string, team: string) => team === 'demo' && ['up', 'doctor recipes'].includes(command);

  test('runs what the grant names on its teams, never a person-only command, nothing without a team', () => {
    expect(() => authorize(agent, 'lead', 'up', { team: 'demo' }, config, granted)).not.toThrow();
    expect(() => authorize(agent, 'coordinator', 'doctor recipes', { team: 'demo' }, config, granted)).not.toThrow();
    expect(() => authorize({ kind: 'remote', as: agent }, 'coordinator', 'doctor recipes', { team: 'demo' }, config, granted)).not.toThrow();
    expect(() => authorize(agent, 'lead', 'up', { team: 'demo' }, config)).toThrow('refused: an agent outside TeamCLI may not run "up" on demo');
    expect(() => authorize(agent, 'lead', 'swap', { team: 'demo' }, config, granted)).toThrow('may not run "swap"');
    expect(() => authorize(agent, 'person', 'up', { team: 'demo' }, config, () => true)).toThrow('may not run "up" on demo');
    expect(() => authorize(agent, 'coordinator', 'doctor recipes', {}, config, () => true)).toThrow('may not run "doctor recipes"');
  });
});
