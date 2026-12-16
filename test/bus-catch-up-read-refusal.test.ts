import { expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendEvent, eventLogPath } from '../src/bus/log.ts';
import { startBus, subscribeBusOnce } from '../src/bus/server.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { enableSignedHistory } from './signed-history-fixture.ts';

const TEAM = `format: 1
project: synthetic
session: synthetic
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex
`;

for (const shape of ['directory', 'symlink'] as const) {
  test(`catch-up still refuses a ${shape} source and rejects an unknown subscriber before reading`, async () => {
    const base = mkdtempSync(join(tmpdir(), 'catch-up-refusal-')), root = join(base, 'repo'), home = join(base, 'home');
    mkdirSync(root); mkdirSync(home); enableSignedHistory(root, home, TEAM);
    const team = validateTeamFile(TEAM); if (!team.ok) throw new Error('synthetic team did not validate');
    const seed = appendEvent('synthetic', root, home, { kind: 'message.arrived', record_id: 'seed', session: 'synthetic', ts: '2026-12-16T00:00:00.000Z' });
    if (!seed.ok) throw new Error(seed.reason);
    const started = await startBus({ root, home, team: team.team, stderr: () => {}, reconcileIntervalMs: 0 });
    if (started.kind !== 'serving') { rmSync(base, { recursive: true, force: true }); throw new Error(`synthetic bus ${started.kind}`); }
    try {
      const path = eventLogPath('synthetic', root, home), target = join(base, 'target');
      unlinkSync(path);
      if (shape === 'directory') mkdirSync(path);
      else { writeFileSync(target, 'untouched'); symlinkSync(target, path); }
      const answer = await subscribeBusOnce(root, { seat: 'lead', cursor: 0 }, { home, deadlineMs: 5000 });
      expect(answer).toMatchObject({ kind: 'refused', at: 'write' });
      if (answer.kind === 'refused') expect(answer.message).toContain(shape === 'directory' ? 'directory' : 'symbolic link');
      expect(await subscribeBusOnce(root, { seat: 'unknown-subscriber', cursor: 0 }, { home, deadlineMs: 5000 }))
        .toMatchObject({ kind: 'refused', at: 'caller' });
      if (shape === 'symlink') expect(readFileSync(target, 'utf8')).toBe('untouched');
    } finally { await started.handle.close(); rmSync(base, { recursive: true, force: true }); }
  });
}
