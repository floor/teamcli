import { describe, expect, test } from 'bun:test';
import { admitSend, senderHeader, type AdmitTeams } from '../src/send/admit.ts';
import { admissionOf } from '../src/commands/send.ts';
import type { TeamFile } from '../src/file/types.ts';

function withLiteEnv<T>(value: string | undefined, fn: () => T): T {
  const prev = process.env.TEAMCLI_LITE;
  if (value === undefined) delete process.env.TEAMCLI_LITE;
  else process.env.TEAMCLI_LITE = value;
  try {
    return fn();
  } finally {
    if (prev === undefined) delete process.env.TEAMCLI_LITE;
    else process.env.TEAMCLI_LITE = prev;
  }
}

const TEAMS: AdmitTeams = {
  alpha: {
    entity: 'acme',
    project: 'alpha',
    orchestrator: 'orchestrator',
    roster: [
      { agent: 'a-lead', seat: 'orchestrator', role: 'orchestrator', leads: true },
      { agent: 'a-op3', seat: 'operator-3', role: 'operator' },
      { agent: 'a-b1', seat: 'builder-1', role: 'builder' },
    ],
  },
  beta: {
    entity: 'acme',
    project: 'beta',
    orchestrator: 'orchestrator',
    roster: [
      { agent: 'b-lead', seat: 'orchestrator', role: 'orchestrator', leads: true },
      { agent: 'b-r1', seat: 'reviewer-1', role: 'reviewer' },
    ],
  },
  other: {
    entity: 'other-org',
    project: 'other',
    orchestrator: 'orchestrator',
    roster: [
      { agent: 'o-lead', seat: 'orchestrator', role: 'orchestrator', leads: true },
    ],
  },
  unaffiliated: {
    entity: null,
    project: 'unaffiliated',
    orchestrator: 'orchestrator',
    roster: [
      { agent: 'u-lead', seat: 'orchestrator', role: 'orchestrator', leads: true },
    ],
  },
};

describe('same-entity cross-team send under lite', () => {
  test('admits any seat to any seat of the same entity under lite, and refuses when lite is off', () => {
    const op3 = { seat: 'operator-3', team: 'alpha' };
    const betaLead = { seat: 'orchestrator', team: 'beta' };
    const betaRev = { seat: 'reviewer-1', team: 'beta' };

    const offLead = withLiteEnv(undefined, () => admitSend(op3, betaLead, TEAMS));
    expect(offLead.ok).toBe(false);
    if (!offLead.ok) expect(offLead.why).toContain('no rule admits it');

    const offPeer = withLiteEnv(undefined, () => admitSend(betaRev, op3, TEAMS));
    expect(offPeer.ok).toBe(false);
    if (!offPeer.ok) expect(offPeer.why).toContain('no rule admits it');

    const onLead = withLiteEnv('1', () => admitSend(op3, betaLead, TEAMS));
    expect(onLead.ok).toBe(true);
    if (onLead.ok) expect(onLead.rule).toBe('same-entity send under lite');

    const onPeer = withLiteEnv('1', () => admitSend(betaRev, op3, TEAMS));
    expect(onPeer.ok).toBe(true);
    if (onPeer.ok) expect(onPeer.rule).toBe('same-entity send under lite');
  });

  test('still refuses cross-entity and entity-less sends under lite', () => {
    const op3 = { seat: 'operator-3', team: 'alpha' };
    const otherLead = { seat: 'orchestrator', team: 'other' };
    const unaffiliatedLead = { seat: 'orchestrator', team: 'unaffiliated' };

    const crossEntity = withLiteEnv('1', () => admitSend(op3, otherLead, TEAMS));
    expect(crossEntity.ok).toBe(false);
    if (!crossEntity.ok) expect(crossEntity.why).toContain('no rule admits it');

    const noEntity = withLiteEnv('1', () => admitSend(op3, unaffiliatedLead, TEAMS));
    expect(noEntity.ok).toBe(false);
    if (!noEntity.ok) expect(noEntity.why).toContain('no rule admits it');
  });

  test('admits an unplaced terminal caller inside a team folder to that team under lite, showing as the terminal', () => {
    const team = { project: 'alpha', session: 'alpha', orchestrator: 'orchestrator', seats: [] } as unknown as TeamFile;
    const unplaced = { kind: 'unplaced' as const, reason: 'no pane' };
    const standing = { session: 'alpha', seats: {} };

    const off = withLiteEnv(undefined, () =>
      admissionOf(unplaced, team, null, 'builder-1', '/tmp/no-home', 'alpha', () => new Date(), standing),
    );
    expect(off.ok).toBe(false);
    if (!off.ok) expect(off.why).toContain('has no agent record on this machine');

    const on = withLiteEnv('1', () =>
      admissionOf(unplaced, team, null, 'builder-1', '/tmp/no-home', 'alpha', () => new Date(), standing),
    );
    expect(on).toEqual({ ok: true, rule: 'the terminal under lite', sender: 'terminal' });
    if (on.ok) {
      expect(senderHeader(on.sender, on.rule)).toBe('from the terminal — admitted by: the terminal under lite\n');
    }
  });
});
