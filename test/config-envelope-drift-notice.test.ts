import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { approvalOf, envelopeApprovalOf } from '../src/approve/approval.ts';
import { approveOwnerAction } from '../src/client/owner-action.ts';
import { runConfig } from '../src/commands/config.ts';
import { validateTeamFile } from '../src/file/validate.ts';
import { storePath, writeApproval } from '../src/store/store.ts';
import { testIo } from './helpers.ts';
import { seatOwner } from './helpers/owner-seat.ts';

const dirs: string[] = [];
const NOW = new Date('2026-12-13T20:20:00Z');
const lead = { kind: 'seat' as const, name: 'lead', pane: 'synthetic-pane', session: 'synthetic-config' };
const owner = { kind: 'owner' as const };
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

function fixture(briefs = false, signed: boolean | 'legacy' = true) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'config-envelope-notice-')));
  dirs.push(base);
  const home = join(base, 'home'); const entity = join(base, 'entity'); const root = join(entity, 'project');
  const lobby = join(home, 'lobby'); const file = join(root, '.agents/team.yaml');
  for (const dir of [join(home, '.config/team'), join(root, '.agents'), lobby, join(entity, 'briefs')]) mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, '.config/team/entities.yaml'), `demo:\n  root: ${entity}\n`);
  const text = `format: 1
project: synthetic-config
entity: demo
session: synthetic-config
coordinator: lead
operator: lead
lobby: ${lobby}
trust: [${root}, ${lobby}]
workspace:
  mode: shared
limits:
  seats: 6
${briefs ? 'briefs: "{root}/briefs"\n' : ''}rules:
  - keep changes small
seats:
  - name: lead
    role: orchestrator
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    cwd: .
    launch: claude --model claude-opus-5-5
  - name: worker
    role: builder
    cli: claude-code
    vendor: anthropic
    model: Claude Sonnet
    version: "5.5"
    cwd: .
    launch: claude --model claude-sonnet-5-5
`;
  writeFileSync(file, text);
  const parsed = validateTeamFile(text, { home, root });
  if (!parsed.ok) throw new Error(JSON.stringify(parsed.errors));
  if (signed) writeApproval(storePath('synthetic-config', root, home), { approval: signed === 'legacy' ? approvalOf(parsed.team, root, NOW) : envelopeApprovalOf(parsed.team, root, NOW), file: text }, [], home, NOW);
  writeFileSync(join(root, '.agents/team.state.json'), JSON.stringify({ format: 1, sessions: { 'synthetic-config': { seats: { lead: { stage: 'ready', pane: lead.pane, workspace: 'synthetic-workspace' } }, worktrees: {} } } }));
  const sources = { home, env: {}, now: () => NOW, agents: () => [] };
  return { home, root, file, text, sources };
}

test('applied envelope set and unset name the drift and owner envelope request exactly once', async () => {
  for (const unset of [false, true]) {
    const f = fixture(unset); const io = testIo(f.root, owner);
    expect(await runConfig(unset ? ['unset', 'briefs'] : ['set', 'briefs', '{root}/briefs'], io, f.sources), io.out + io.err).toBe(0);
    const output = io.out + io.err;
    expect(output).toContain('envelope changed after approval');
    expect(output.match(/team envelope sign --entity demo --request/g)?.length).toBe(1);
    expect(readFileSync(f.file, 'utf8') === f.text).toBe(false);
  }
});

test('a filed owner request warns without writing, and the approved edit warns after applying', async () => {
  const f = fixture(); const store = seatOwner(f.home);
  const sources = { ...f.sources, ownerSeatStore: store, present: false };
  const request = testIo(f.root, lead);
  expect(await runConfig(['set', 'briefs', '{root}/briefs', '--request', '--reason', 'synthetic request', '--json'], request, sources), request.out + request.err).toBe(0);
  const card = JSON.parse(request.out);
  expect(request.err).toContain('will need a new owner envelope signature');
  expect(readFileSync(f.file, 'utf8')).toBe(f.text);
  expect(approveOwnerAction(f.home, card.request_id, 'oui', store, NOW, { signer: 'mac' }).ok).toBe(true);
  const applied = testIo(f.root, lead);
  expect(await runConfig(['set', 'briefs', '{root}/briefs', '--approval', card.request_id], applied, sources), applied.out + applied.err).toBe(0);
  expect(applied.out + applied.err).toContain('envelope changed after approval');
  expect(applied.out + applied.err).toContain('team envelope sign --entity demo --request');
});

test('top-level dry-run keeps its existing refusal and writes nothing', async () => {
  const f = fixture(); const io = testIo(f.root, owner);
  expect(await runConfig(['set', 'briefs', '{root}/briefs', '--dry-run'], io, f.sources)).toBe(2);
  expect(io.err).toContain('--dry-run takes seat model');
  expect(readFileSync(f.file, 'utf8')).toBe(f.text);
});

test('existing protected-seat settings previews warn without writing, and applied settings warn once', async () => {
  for (const args of [
    ['set', 'seats.lead.effort', 'low'],
    ['set', 'seats.lead.version=5.6', 'seats.lead.display=Claude Opus 5.6'],
  ]) {
    const f = fixture(); const preview = testIo(f.root, owner);
    expect(await runConfig([...args, '--dry-run'], preview, f.sources), preview.out + preview.err).toBe(0);
    expect(preview.out + preview.err).toContain('will need a new owner envelope signature');
    expect(readFileSync(f.file, 'utf8')).toBe(f.text);
    const applied = testIo(f.root, owner);
    expect(await runConfig(args, applied, f.sources), applied.out + applied.err).toBe(0);
    expect((applied.out + applied.err).match(/team envelope sign --entity demo --request/g)?.length).toBe(1);
  }
});

test('ordinary seat model and rules edits remain silent, even on an already drifted record', async () => {
  for (const drifted of [false, true]) {
    const f = fixture();
    if (drifted) writeFileSync(f.file, f.text.replace('seats: 6', 'seats: 7'));
    for (const args of [['set', 'seats.worker.model', 'Claude Opus'], ['set', 'rules', '[keep changes focused]']]) {
      // The current envelope gate already refuses a lead's rules edit; this lane keeps it.
      const io = testIo(f.root, drifted || args[1] === 'rules' ? owner : lead);
      expect(await runConfig(args, io, f.sources), io.out + io.err).toBe(0);
      expect(io.out + io.err).not.toContain('envelope');
    }
  }
});

test('a lead rules change retains its existing refusal without an applied notice', async () => {
  const f = fixture(); const io = testIo(f.root, lead);
  expect(await runConfig(['set', 'rules', '[keep changes focused]'], io, f.sources)).not.toBe(0);
  expect(readFileSync(f.file, 'utf8')).toBe(f.text);
  expect(io.out + io.err).not.toContain('team envelope sign');
});

test('unchanged, unsigned, legacy, refused and invalid edits do not claim an applied drift', async () => {
  const f = fixture(true); const unchanged = testIo(f.root, owner);
  expect(await runConfig(['set', 'briefs', '{root}/briefs'], unchanged, f.sources)).toBe(0);
  expect(unchanged.out + unchanged.err).not.toContain('envelope');
  for (const signed of [false, 'legacy'] as const) {
    const unsigned = fixture(false, signed); const io = testIo(unsigned.root, owner);
    expect(await runConfig(['set', 'briefs', '{root}/briefs'], io, unsigned.sources)).toBe(0);
    expect(io.out + io.err).not.toContain('envelope');
  }
  for (const [caller, args] of [[lead, ['unset', 'briefs']], [owner, ['set', 'briefs', '/synthetic-outside']], [lead, ['set', 'briefs', '/synthetic-outside', '--request']], [lead, ['unset', 'briefs', '--request', '--approval', 'synthetic-invalid']]] as const) {
    const refused = testIo(f.root, caller);
    expect(await runConfig([...args], refused, f.sources)).not.toBe(0);
    expect(refused.out + refused.err).not.toContain('envelope changed after approval');
    expect(refused.out + refused.err).not.toContain('team envelope sign');
  }
});
