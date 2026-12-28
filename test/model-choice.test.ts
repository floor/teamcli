import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Api } from '../src/api.ts';
import { agy } from '../src/cli/agy.ts';
import { claude } from '../src/cli/claude.ts';
import { codex } from '../src/cli/codex.ts';
import { grok } from '../src/cli/grok.ts';
import { vibe } from '../src/cli/vibe.ts';
import { Config } from '../src/config.ts';
import { paths } from '../src/paths.ts';
import { Post } from '../src/post.ts';
import { Turns } from '../src/runner.ts';
import { Seats, type ModelChangeResult, type ModelChoices, type SeatStatus, type TerminalControl } from '../src/seats.ts';
import type { Launched, Seen } from '../src/terminal.ts';
import { Store } from '../src/store.ts';
import { machine, proveLabs, teamRunner, until } from './sandbox.ts';

const beforeEnv = { ...process.env };
const cleanup: string[] = [];

afterEach(() => {
  for (const key of Object.keys(process.env)) if (!(key in beforeEnv)) delete process.env[key];
  Object.assign(process.env, beforeEnv);
  while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
});

function isolatedEnv() {
  const box = machine();
  const root = realpathSync(mkdtempSync(join(tmpdir(), 't1mc-')));
  const teamHome = join(root, 'team');
  const talkyHome = join(root, 'talky');
  mkdirSync(teamHome);
  mkdirSync(talkyHome);
  cleanup.push(box.home, root);
  const env: Record<string, string> = { ...box.env, TEAM_HOME: teamHome, TALKYAI_HOME: talkyHome };
  return { box, root, teamHome, talkyHome, env, place: paths(env) };
}

describe('model choices, validation, pending switch and permissions', () => {
  test('lists only same-CLI same-account recipes, enforces validation/denials and preserves unrelated YAML', async () => {
    const { box, env, place } = isolatedEnv();
    Object.assign(process.env, env);
    const config = new Config(place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
    writeFileSync(join(place.home, 'cedar/recipes.yaml'), [
      'claude:  { cli: claude, model: claude-opus-5-5, account: anthropic-main }',
      'sonnet:  { cli: claude, model: claude-sonnet-5-5, account: anthropic-main }',
      'haiku:   { cli: claude, model: claude-haiku-5-5, account: anthropic-main }',
      'glm:     { cli: claude, model: glm-5.3, account: zai, endpoint: https://api.z.ai/api/anthropic, key: { store: sops, item: k } }',
      'gpt:     { cli: codex, model: gpt-6, account: openai }',
      'mistral: { cli: vibe, model: devstral-3, account: mistral }',
      'm2:      { cli: vibe, model: mistral-large-2, account: mistral }',
    ].join('\n') + '\n');
    const teamFile = join(place.home, 'cedar/teams/demo.yaml');
    writeFileSync(teamFile, [
      '# keep this comment',
      'host: local',
      `root: ${box.root}`,
      'lead: lead',
      'policies:',
      '  labs: [claude, sonnet]',
      'seats:',
      '  lead: { role: lead, lab: claude, bypass: true, policies: { turn.silent: 30m } }',
      '  viber: { role: builder, lab: mistral }',
      '  term: { role: lead, lab: claude, runner: terminal }',
    ].join('\n') + '\n');

    const store = new Store(place.db);
    const seats = new Seats({ config, store, turns: new Turns(place.turns), paths: place });
    try {
      await seats.open();
      proveLabs(store, config);
      store.clearProof('cedar', 'haiku'); // leave haiku unproved

      const listed = seats.modelChoices(config.team('demo'), 'lead');
      expect(listed.cli).toBe('claude');
      expect(listed.current).toEqual({ recipe: 'claude', model: 'claude-opus-5-5', modelLab: 'anthropic', effort: 'high' });
      expect(listed.efforts).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
      expect(listed.effortLocked).toBe(false);
      // Only same CLI + same account/endpoint recipes appear (no glm, no gpt).
      expect(listed.choices.map((c) => [c.recipe, c.model, c.current, c.proved, c.supported, c.apply, c.restarts])).toEqual([
        ['claude', 'claude-opus-5-5', true, true, true, 'next-turn', false],
        ['sonnet', 'claude-sonnet-5-5', false, true, true, 'next-turn', false],
        ['haiku', 'claude-haiku-5-5', false, false, false, 'next-turn', false],
      ]);

      // Denials: unknown model, wrong CLI, different account/endpoint, unproved recipe, invalid effort.
      await expect(seats.setModel(config.team('demo'), 'lead', 'arbitrary-model')).rejects.toThrow('not a configured model');
      await expect(seats.setModel(config.team('demo'), 'lead', 'gpt-6')).rejects.toThrow('runs on codex, not claude');
      await expect(seats.setModel(config.team('demo'), 'lead', 'glm-5.3')).rejects.toThrow('does not grant a new account or lab');
      await expect(seats.setModel(config.team('demo'), 'lead', 'claude-haiku-5-5')).rejects.toThrow('not proved yet');
      await expect(seats.setModel(config.team('demo'), 'lead', 'claude-sonnet-5-5', 'ultra')).rejects.toThrow('not an effort of claude');

      // Locked effort is refused.
      config.setLock('cedar', 'effort', true);
      expect(seats.modelChoices(config.team('demo'), 'lead').effortLocked).toBe(true);
      await expect(seats.setModel(config.team('demo'), 'lead', 'claude-sonnet-5-5', 'medium')).rejects.toThrow('effort is locked');
      config.setLock('cedar', 'effort', false);

      // Valid atomic update preserves comments and unrelated keys.
      const changed = await seats.setModel(config.team('demo'), 'lead', 'claude-sonnet-5-5', 'medium');
      expect(changed).toMatchObject({
        seat: 'lead', team: 'demo', cli: 'claude',
        from: { recipe: 'claude', model: 'claude-opus-5-5', modelLab: 'anthropic', effort: 'high' },
        to: { recipe: 'sonnet', model: 'claude-sonnet-5-5', modelLab: 'anthropic', effort: 'medium' },
        apply: 'next-turn', history: 'resume', restarts: false, pending: false,
      });
      const yamlAfter = readFileSync(teamFile, 'utf8');
      expect(yamlAfter).toContain('# keep this comment');
      const reloaded = new Config(place).team('demo');
      expect(reloaded.seats.lead).toMatchObject({
        name: 'lead', role: 'lead', lab: 'sonnet', effort: 'medium', bypass: true, policies: { 'turn.silent': '30m' },
      });

      // Terminal seat without tmux/TalkyAI control marks changes unsupported and rejects without mutating YAML.
      const termChoices = seats.modelChoices(config.team('demo'), 'term');
      expect(termChoices.choices[1]).toMatchObject({
        recipe: 'sonnet', apply: 'unsupported', history: 'none', restarts: false, supported: false,
      });
      await expect(seats.setModel(config.team('demo'), 'term', 'claude-sonnet-5-5', 'low')).rejects.toThrow('tmux, TalkyAI');
      expect(new Config(place).team('demo').seats.term!.lab).toBe('claude');

      // Vibe before any conversation can switch; once a conversation exists, model or effort change is refused.
      expect((await seats.setModel(config.team('demo'), 'viber', 'mistral-large-2', 'medium')).to.model).toBe('mistral-large-2');
      store.setConversation('demo', 'viber', 'vibe-conv-1', 'b', { cli: 'vibe', cwd: box.root, realpath: realpathSync(box.root) });
      const vibeList = seats.modelChoices(config.team('demo'), 'viber');
      expect(vibeList.choices.find((c) => c.recipe === 'mistral')).toMatchObject({
        supported: false, apply: 'unsupported', history: 'none',
      });
      await expect(seats.setModel(config.team('demo'), 'viber', 'devstral-3')).rejects.toThrow('vibe cannot change model or effort while resuming');
      await expect(seats.setModel(config.team('demo'), 'viber', 'mistral-large-2', 'high')).rejects.toThrow('vibe cannot change model or effort while resuming');
    } finally {
      seats.close();
      store.close();
    }
  });

  test('never interrupts an active turn and applies model + effort in-place at the next resumed turn', async () => {
    const { box, env, place } = isolatedEnv();
    Object.assign(process.env, env);
    const config = new Config(place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
    writeFileSync(join(place.home, 'cedar/recipes.yaml'), [
      'claude: { cli: claude, model: claude-opus-5-5, account: anthropic-main }',
      'sonnet: { cli: claude, model: claude-sonnet-5-5, account: anthropic-main }',
    ].join('\n') + '\n');

    const store = new Store(place.db);
    const seats = new Seats({ config, store, turns: new Turns(place.turns), paths: place });
    try {
      await seats.open();
      proveLabs(store, config);
      seats.up(config.team('demo'));

      // Start a slow turn on claude-opus-5-5.
      seats.send(config.team('demo'), 'lead', 'owner', 'sleep 600');
      await until('working', () => store.seat('demo', 'lead')?.state === 'working');
      expect(seats.modelChoices(config.team('demo'), 'lead').activeTurn).toBe(true);

      // Change model + effort mid-turn: active turn must NOT be interrupted.
      const pending = await seats.setModel(config.team('demo'), 'lead', 'claude-sonnet-5-5', 'medium');
      expect(pending.pending).toBe(true);
      expect(store.seat('demo', 'lead')?.state).toBe('working');

      // Wait for Turn 1 to finish undisturbed on the original model.
      await until('turn 1 done', () => store.turns('demo', 'lead', 10)[0]?.ended !== null);
      const first = store.turns('demo', 'lead', 10)[0]!;
      expect(first).toMatchObject({ outcome: 'done', lab: 'claude', model: 'claude-opus-5-5', text: 'ok: sleep 600' });
      const convId = store.seat('demo', 'lead')!.conversation!;

      // Turn 2 resumes the exact same conversation with the new model!
      seats.send(config.team('demo'), 'lead', 'owner', 'recall');
      await until('turn 2 done', () => store.turns('demo', 'lead', 10).filter((t) => t.ended !== null).length >= 2);
      const second = store.turns('demo', 'lead', 10)[1]!;
      expect(second).toMatchObject({ outcome: 'done', lab: 'sonnet', model: 'claude-sonnet-5-5', text: '2' });
      expect(store.seat('demo', 'lead')!.conversation).toBe(convId);
    } finally {
      seats.close();
      for (const turn of store.openTurns()) if (turn.pid !== null) try { process.kill(-turn.pid, 'SIGKILL'); } catch { /* ended */ }
      store.close();
    }
  });

  test('enforces caller permissions under security.callers and forwards remote teams over configured SSH', async () => {
    const { box, env, place } = isolatedEnv();
    Object.assign(process.env, env);
    const config = new Config(place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
    writeFileSync(join(place.home, 'cedar/recipes.yaml'), [
      'claude: { cli: claude, model: claude-opus-5-5, account: anthropic-main }',
      'sonnet: { cli: claude, model: claude-sonnet-5-5, account: anthropic-main }',
    ].join('\n') + '\n');
    writeFileSync(join(place.home, 'cedar/entity.yaml'), [
      'machines:',
      '  local: { hostname: ' + JSON.stringify(require('node:os').hostname()) + ' }',
      '  far: { ssh: far.example.test, team: team1 }',
      'teams:',
      '  demo: local',
      '  remote: far',
      'policies:',
      '  security.callers: on',
    ].join('\n') + '\n');
    config.addSeat(config.team('demo'), { name: 'builder', role: 'builder', lab: 'claude' });

    const store = new Store(place.db);
    const turns = new Turns(place.turns);
    const seats = new Seats({ config, store, turns, paths: place });
    const post = new Post({ config, store, seats, hub: null });
    const api = new Api({ config, store, seats, turns, post, paths: place, stop: () => {} });
    try {
      await seats.open();
      proveLabs(store, config);

      // Register a running builder turn so `mark` identifies the caller as non-lead seat builder@demo.
      const builderMark = 'builder-mark-1';
      store.beginTurn({ team: 'demo', seat: 'builder', lab: 'claude', cli: 'claude', account: 'anthropic-main', brief: 'b', mark: builderMark, messages: [] });
      const leadMark = 'lead-mark-1';
      store.beginTurn({ team: 'demo', seat: 'lead', lab: 'claude', cli: 'claude', account: 'anthropic-main', brief: 'b', mark: leadMark, messages: [] });

      // Non-lead seat can list model choices (`right: 'agent'`) but is refused `model` write (`right: 'lead'`).
      const listOk = await api.answer({ command: 'model list', args: { seat: 'builder@demo' }, cwd: box.root, pid: process.pid, mark: builderMark });
      expect(listOk.ok).toBe(true);
      const writeDenied = await api.answer({ command: 'model', args: { seat: 'builder@demo', model: 'claude-sonnet-5-5' }, cwd: box.root, pid: process.pid, mark: builderMark });
      expect(writeDenied.ok).toBe(false);
      if (!writeDenied.ok) expect(writeDenied.error).toContain('refused');

      // Lead seat is allowed `model` write on its team; empty effort is rejected.
      const emptyEffort = await api.answer({ command: 'model', args: { seat: 'builder@demo', model: 'claude-sonnet-5-5', effort: '' }, cwd: box.root, pid: process.pid, mark: leadMark });
      expect(emptyEffort.ok).toBe(false);
      const leadOk = await api.answer({ command: 'model', args: { seat: 'builder@demo', model: 'claude-sonnet-5-5', effort: 'low' }, cwd: box.root, pid: process.pid, mark: leadMark });
      expect(leadOk.ok).toBe(true);

      // Remote team forwards through configured SSH (`fake-ssh.ts` on PATH!).
      const sshLog = join(box.home, 'ssh-calls.log');
      const forwarded = await api.answer({
        command: 'model',
        args: { seat: 'lead@remote', model: 'claude-sonnet-5-5', effort: 'low' },
        cwd: box.root,
        pid: process.pid,
        mark: leadMark,
        argv: ['model', 'lead@remote', 'claude-sonnet-5-5', '--effort', 'low', '--json'],
      });
      // Lead of demo is not lead of remote under security.callers -> refused before SSH.
      expect(forwarded.ok).toBe(false);

      // Local person (via terminal/coordinator) forwards over configured SSH cleanly.
      const fakeSshOut = await api.answer({
        command: 'model list',
        args: { seat: 'lead@remote' },
        cwd: box.root,
        pid: process.pid,
        mark: leadMark,
        argv: ['model', 'lead@remote', '--list', '--json'],
      });
      expect(fakeSshOut.ok).toBe(true);
      if (fakeSshOut.ok) expect(fakeSshOut.forwarded).toBeDefined();
      expect(readFileSync(sshLog, 'utf8')).toContain('team1');
    } finally {
      seats.close();
      store.close();
    }
  });
});

describe('actual CLI-reported context usage in status --json and turn.ended event', () => {
  test('parses actual CLI-reported context without estimating or using billed totals across adapters', () => {
    // Claude: per-step assistant usage + modelUsage.contextWindow (NOT billed result.usage!).
    const step = claude.parse(JSON.stringify({
      type: 'assistant',
      message: { usage: { input_tokens: 1200, cache_creation_input_tokens: 300, cache_read_input_tokens: 18500, output_tokens: 400 } },
    }));
    expect(step).toEqual([{ type: 'activity', contextUsed: 20000 }]);
    const res = claude.parse(JSON.stringify({
      type: 'result', subtype: 'success', is_error: false, result: 'ok',
      usage: { input_tokens: 50000, cache_read_input_tokens: 200000, output_tokens: 5000 },
      modelUsage: { 'claude-opus-5-5': { contextWindow: 200000 } },
    }));
    expect(res).toEqual([{ type: 'ended', outcome: 'done', text: 'ok', tokens: 255000, contextLimit: 200000 }]);

    // Codex: token_count reports last_token_usage + model_context_window; plain turn.completed billed usage reports no context.
    expect(codex.parse(JSON.stringify({
      type: 'event_msg',
      payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 12000, cached_input_tokens: 4000 }, model_context_window: 128000 } },
    }))).toEqual([{ type: 'activity', contextUsed: 16000, contextLimit: 128000 }]);
    expect(codex.parse(JSON.stringify({
      type: 'turn.completed', usage: { input_tokens: 90000, output_tokens: 5000 },
    }))).toEqual([{ type: 'ended', outcome: 'done', text: '', tokens: 95000 }]);

    // Agy: billed total_tokens alone never becomes context; explicit context object does.
    expect(agy.parse(JSON.stringify({
      event: 'result', result: { status: 'SUCCESS', response: 'ok', usage: { total_tokens: 45000 } },
    }))).toEqual([{ type: 'ended', outcome: 'done', text: 'ok', tokens: 45000 }]);
    expect(agy.parse(JSON.stringify({
      event: 'result', result: { status: 'SUCCESS', response: 'ok', usage: { total_tokens: 45000 }, context: { used: 12345, limit: 1000000 } },
    }))).toEqual([{ type: 'ended', outcome: 'done', text: 'ok', tokens: 45000, context: { used: 12345, limit: 1000000 } }]);

    // Grok & Vibe: absent context stays absent; explicit context is preserved.
    expect(grok.parse(JSON.stringify({
      type: 'result', is_error: false, result: 'ok', usage: { inputTokens: 8000, outputTokens: 200 },
    }))).toEqual([{ type: 'ended', outcome: 'done', text: 'ok', tokens: 8200 }]);
    expect(vibe.parse(JSON.stringify([
      { role: 'assistant', content: 'ok', sessionId: 'v1', context: { used: 4000, limit: 64000 } },
    ]))).toEqual([
      { type: 'started', conversation: 'v1', model: null },
      { type: 'ended', outcome: 'done', text: 'ok', tokens: 0, context: { used: 4000, limit: 64000 } },
    ]);
  });

  test('exposes context {used,limit,at} in status --json and turn.ended event, null when absent or cleared by --fresh', async () => {
    const { box, env, place } = isolatedEnv();
    // Install a fake `claude` that supports multi-step context reporting AND no-context turns!
    const customBin = join(box.home, 'ctx-bin');
    mkdirSync(customBin);
    const fakeScript = join(customBin, 'fake-claude-ctx.ts');
    writeFileSync(fakeScript, `
const argv = process.argv.slice(2);
const option = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
if (argv[0] === '--version') { console.log('claude 2.1.352 (Claude Code)'); process.exit(0); }
const id = option('--resume') ?? option('--session-id') ?? 'c1';
const model = option('--model') ?? 'claude-opus-5-5';
const prompt = (await Bun.stdin.text()).trim();
const out = (v: unknown) => process.stdout.write(JSON.stringify(v) + '\\n');
out({ type: 'system', subtype: 'init', session_id: id, model });
if (prompt.includes('with-context')) {
  // Multi-step turn: step 1 has 10k, step 2 has 24.5k; billed total across steps is 85k.
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'step 1' }], usage: { input_tokens: 2000, cache_read_input_tokens: 8000, output_tokens: 300 } } });
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'step 2' }], usage: { input_tokens: 500, cache_creation_input_tokens: 4000, cache_read_input_tokens: 20000, output_tokens: 500 } } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'done-ctx', usage: { input_tokens: 15000, cache_read_input_tokens: 65000, output_tokens: 5000 }, modelUsage: { [model]: { contextWindow: 200000 } } });
} else if (prompt.includes('billed-only')) {
  // Billed total + contextWindow, but NO per-step assistant context usage -> must report null!
  out({ type: 'result', subtype: 'success', is_error: false, result: 'done-billed', usage: { input_tokens: 90000, output_tokens: 1000 }, modelUsage: { [model]: { contextWindow: 200000 } } });
} else {
  // Step usage without contextWindow -> must report null (never estimate a limit!).
  out({ type: 'assistant', message: { content: [{ type: 'text', text: 'step' }], usage: { input_tokens: 5000 } } });
  out({ type: 'result', subtype: 'success', is_error: false, result: 'done-nolimit', usage: { input_tokens: 5000, output_tokens: 100 } });
}
`);
    writeFileSync(join(customBin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });

    const runEnv = { ...env, PATH: `${customBin}:${env.PATH}` };
    Object.assign(process.env, runEnv);
    const config = new Config(place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
    const store = new Store(place.db);
    const seats = new Seats({ config, store, turns: new Turns(place.turns), paths: place });
    try {
      await seats.open();
      proveLabs(store, config);
      expect(seats.status(config.team('demo'))[0]!.context).toBeNull();
      seats.up(config.team('demo'));

      // 1. Turn with actual per-step context + contextWindow -> reports last step (24500 / 200000), NOT billed 85000!
      seats.send(config.team('demo'), 'lead', 'owner', 'with-context');
      await until('turn 1', () => store.turns('demo', 'lead', 10).filter((t) => t.ended !== null).length >= 1);
      const status1 = seats.status(config.team('demo'))[0]!;
      expect(status1.context).toMatchObject({ used: 24500, limit: 200000 });
      expect(typeof status1.context!.at).toBe('number');
      const ended1 = store.events({ type: 'turn.ended' }).at(-1)!;
      expect(ended1.data).toMatchObject({ tokens: 85000, context: status1.context });

      // 2. Turn with billed result.usage ONLY (no assistant step usage) -> context becomes null!
      seats.send(config.team('demo'), 'lead', 'owner', 'billed-only');
      await until('turn 2', () => store.turns('demo', 'lead', 10).filter((t) => t.ended !== null).length >= 2);
      expect(seats.status(config.team('demo'))[0]!.context).toBeNull();
      expect(store.events({ type: 'turn.ended' }).at(-1)!.data.context).toBeNull();

      // 3. Re-populate context, then run a turn with step usage but NO contextWindow -> context becomes null!
      seats.send(config.team('demo'), 'lead', 'owner', 'with-context');
      await until('turn 3', () => store.turns('demo', 'lead', 10).filter((t) => t.ended !== null).length >= 3);
      expect(seats.status(config.team('demo'))[0]!.context).toMatchObject({ used: 24500, limit: 200000 });

      seats.send(config.team('demo'), 'lead', 'owner', 'no-limit');
      await until('turn 4', () => store.turns('demo', 'lead', 10).filter((t) => t.ended !== null).length >= 4);
      expect(seats.status(config.team('demo'))[0]!.context).toBeNull();
      expect(store.events({ type: 'turn.ended' }).at(-1)!.data.context).toBeNull();

      // 4. Re-populate context, then --fresh clears it!
      seats.send(config.team('demo'), 'lead', 'owner', 'with-context');
      await until('turn 5', () => store.turns('demo', 'lead', 10).filter((t) => t.ended !== null).length >= 5);
      expect(seats.status(config.team('demo'))[0]!.context).toMatchObject({ used: 24500, limit: 200000 });
      await seats.restart(config.team('demo'), 'lead', { fresh: true, now: true });
      expect(seats.status(config.team('demo'))[0]!.context).toBeNull();
    } finally {
      seats.close();
      store.close();
    }
  });

  test('real CLI model --list --json, model <seat> <model> --effort and status --json work in isolated TEAM_HOME + TALKYAI_HOME', async () => {
    const { box, teamHome, talkyHome } = isolatedEnv();
    const env = { TEAM_HOME: teamHome, TALKYAI_HOME: talkyHome };
    const run = teamRunner(box);
    try {
      expect((await run(['init', 'demo', '--entity', 'cedar', '--json'], { env })).code).toBe(0);
      writeFileSync(join(teamHome, 'cedar/recipes.yaml'), [
        'claude: { cli: claude, model: claude-opus-5-5, account: anthropic-main }',
        'sonnet: { cli: claude, model: claude-sonnet-5-5, account: anthropic-main }',
      ].join('\n') + '\n');
      expect((await run(['doctor', '--recipes', '--json'], { env })).code).toBe(0);

      const listRun = await run(['model', 'lead@demo', '--list', '--json'], { env });
      expect(listRun.code).toBe(0);
      const listed = JSON.parse(listRun.out) as ModelChoices;
      expect(listed.choices.map((c) => c.model)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5']);

      const setRun = await run(['model', 'lead@demo', 'claude-sonnet-5-5', '--effort', 'medium', '--json'], { env });
      expect(setRun.code).toBe(0);
      const changed = JSON.parse(setRun.out) as ModelChangeResult;
      expect(changed.to).toMatchObject({ recipe: 'sonnet', model: 'claude-sonnet-5-5', effort: 'medium' });

      const statusRun = await run(['status', '@demo', '--json'], { env });
      expect(statusRun.code).toBe(0);
      const statuses = JSON.parse(statusRun.out) as SeatStatus[];
      expect(statuses[0]).toMatchObject({ seat: 'lead', model: 'claude-sonnet-5-5', effort: 'medium', context: null });
    } finally {
      await run(['daemon', 'stop'], { env });
    }
  }, 20_000);
});

function fakeTerminals(initial: Seen = { alive: false, state: null, away: null, unread: 0 }) {
  const seen = { ...initial };
  const launches: Launched[] = [];
  let stops = 0;
  let seeCalls = 0;
  const control: TerminalControl = {
    alive: () => seen.alive,
    launch: (_team, _seat, launch) => {
      launches.push(launch);
      seen.alive = true;
    },
    stop: () => {
      if (seen.alive) stops++;
      seen.alive = false;
    },
    see: async () => {
      seeCalls++;
      return { ...seen };
    },
  };
  return { control, seen, launches, get stops() { return stops; }, get seeCalls() { return seeCalls; } };
}

describe('terminal safe-idle restart-resume and stale-team next-turn launch', () => {
  test('never wakes a stopped terminal seat and applies updated config on explicit up', async () => {
    const { box, env, place } = isolatedEnv();
    Object.assign(process.env, env);
    const config = new Config(place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
    writeFileSync(join(place.home, 'cedar/recipes.yaml'), [
      'claude: { cli: claude, model: claude-opus-5-5, account: anthropic-main }',
      'sonnet: { cli: claude, model: claude-sonnet-5-5, account: anthropic-main }',
    ].join('\n') + '\n');
    config.setSeat(config.team('demo'), 'lead', 'runner', 'terminal');

    const term = fakeTerminals();
    const store = new Store(place.db);
    const seats = new Seats({ config, store, turns: new Turns(place.turns), paths: place, terminals: term.control });
    try {
      await seats.open();
      proveLabs(store, config);
      expect(store.seat('demo', 'lead')?.state).toBe('stopped');

      const changed = await seats.setModel(config.team('demo'), 'lead', 'claude-sonnet-5-5', 'low');
      expect(changed).toMatchObject({ apply: 'restart-resume', history: 'resume', restarts: false, pending: false });
      expect(store.seat('demo', 'lead')?.state).toBe('stopped');
      expect(store.seat('demo', 'lead')?.pending).toBeNull();
      expect(term.launches).toHaveLength(0);
      expect(term.stops).toBe(0);
      expect(term.seeCalls).toBe(0);

      // Ticking must never wake the stopped terminal.
      seats.tick();
      await Bun.sleep(50);
      expect(term.launches).toHaveLength(0);
      expect(store.seat('demo', 'lead')?.state).toBe('stopped');

      // Explicit up launches directly with the updated model and effort, keeping any prior conversation.
      store.setConversation('demo', 'lead', 'saved-term-conv', 'b');
      seats.up(config.team('demo'));
      expect(term.launches).toHaveLength(1);
      expect(term.launches[0]).toMatchObject({
        model: 'claude-sonnet-5-5',
        effort: 'low',
        conversation: { id: 'saved-term-conv', resume: true },
      });
    } finally {
      seats.close();
      store.close();
    }
  });

  test('no-op on live terminal does not restart; safe idle restarts immediately with resume', async () => {
    const { box, env, place } = isolatedEnv();
    Object.assign(process.env, env);
    const config = new Config(place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
    writeFileSync(join(place.home, 'cedar/recipes.yaml'), [
      'claude: { cli: claude, model: claude-opus-5-5, account: anthropic-main }',
      'sonnet: { cli: claude, model: claude-sonnet-5-5, account: anthropic-main }',
    ].join('\n') + '\n');
    config.setSeat(config.team('demo'), 'lead', 'runner', 'terminal');

    const term = fakeTerminals();
    const store = new Store(place.db);
    const seats = new Seats({ config, store, turns: new Turns(place.turns), paths: place, terminals: term.control });
    try {
      await seats.open();
      proveLabs(store, config);
      seats.up(config.team('demo'));
      expect(term.launches).toHaveLength(1);
      const convId = term.launches[0]!.conversation.id;
      expect(term.launches[0]!.conversation.resume).toBe(false);

      // Terminal joins and becomes idle.
      term.seen.state = 'idle';
      seats.tick();
      await until('idle', () => store.seat('demo', 'lead')?.state === 'idle');

      // No-op: same model and effective effort does not stop, launch, or mark pending.
      const noop = await seats.setModel(config.team('demo'), 'lead', 'claude-opus-5-5', 'high');
      expect(noop).toMatchObject({ apply: 'restart-resume', restarts: false, pending: false });
      expect(term.launches).toHaveLength(1);
      expect(term.stops).toBe(0);
      expect(store.seat('demo', 'lead')?.pending).toBeNull();

      // Safe idle model+effort switch: fresh see() confirms idle and restarts immediately keeping conversation.
      const seeBefore = term.seeCalls;
      const switched = await seats.setModel(config.team('demo'), 'lead', 'claude-sonnet-5-5', 'medium');
      expect(term.seeCalls).toBeGreaterThan(seeBefore);
      expect(switched).toMatchObject({ apply: 'restart-resume', history: 'resume', restarts: true, pending: false });
      expect(term.stops).toBe(1);
      expect(term.launches).toHaveLength(2);
      expect(term.launches[1]).toMatchObject({
        model: 'claude-sonnet-5-5',
        effort: 'medium',
        conversation: { id: convId, resume: true },
      });
      expect(store.seat('demo', 'lead')?.pending).toBeNull();
      expect(store.seat('demo', 'lead')?.conversation).toBe(convId);
    } finally {
      seats.close();
      store.close();
    }
  });

  test('uses fresh observation to defer while working, blocked or starting, and persists pending across daemon restart', async () => {
    const { box, env, place } = isolatedEnv();
    Object.assign(process.env, env);
    const config = new Config(place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
    writeFileSync(join(place.home, 'cedar/recipes.yaml'), [
      'claude: { cli: claude, model: claude-opus-5-5, account: anthropic-main }',
      'sonnet: { cli: claude, model: claude-sonnet-5-5, account: anthropic-main }',
      'haiku:  { cli: claude, model: claude-haiku-5-5, account: anthropic-main }',
    ].join('\n') + '\n');
    config.setSeat(config.team('demo'), 'lead', 'runner', 'terminal');

    const term = fakeTerminals();
    const store1 = new Store(place.db);
    const seats1 = new Seats({ config, store: store1, turns: new Turns(place.turns), paths: place, terminals: term.control });
    let convId = '';
    try {
      await seats1.open();
      proveLabs(store1, config);
      seats1.up(config.team('demo'));
      convId = term.launches[0]!.conversation.id;

      // 1. Defer while starting (even before watch marks it idle).
      expect(store1.seat('demo', 'lead')?.state).toBe('starting');
      term.seen.state = null;
      const whileStarting = await seats1.setModel(config.team('demo'), 'lead', 'claude-sonnet-5-5', 'medium');
      expect(whileStarting).toMatchObject({ apply: 'restart-resume', restarts: true, pending: true });
      expect(store1.seat('demo', 'lead')?.pending).toBe('restart');
      expect(term.launches).toHaveLength(1);
      expect(term.stops).toBe(0);

      // Once starting terminal joins and becomes idle, tick applies the deferred restart-resume.
      term.seen.state = 'idle';
      seats1.tick();
      await until('restarted after starting', () => term.launches.length === 2);
      expect(term.launches[1]).toMatchObject({
        model: 'claude-sonnet-5-5',
        effort: 'medium',
        conversation: { id: convId, resume: true },
      });
      expect(store1.seat('demo', 'lead')?.pending).toBeNull();

      // Let the restarted terminal settle to idle.
      term.seen.state = 'idle';
      seats1.tick();
      await until('idle after restart', () => store1.seat('demo', 'lead')?.state === 'idle');

      // 2. Stale store says idle, but fresh see() says working -> MUST defer without interrupting!
      term.seen.state = 'working';
      const whileWorking = await seats1.setModel(config.team('demo'), 'lead', 'claude-haiku-5-5', 'low');
      expect(whileWorking).toMatchObject({ apply: 'restart-resume', restarts: true, pending: true });
      expect(store1.seat('demo', 'lead')?.state).toBe('working');
      expect(store1.seat('demo', 'lead')?.pending).toBe('restart');
      expect(term.launches).toHaveLength(2);

      // Still working on tick -> still deferred.
      seats1.tick();
      await Bun.sleep(50);
      expect(term.launches).toHaveLength(2);

      // Transition to blocked (dialog open) -> still deferred!
      term.seen.state = 'blocked';
      term.seen.away = 'permission prompt';
      seats1.tick();
      await until('blocked', () => store1.seat('demo', 'lead')?.state === 'blocked');
      expect(term.launches).toHaveLength(2);
      expect(store1.seat('demo', 'lead')?.pending).toBe('restart');
    } finally {
      seats1.close();
      store1.close();
    }

    // 3. Simulate daemon restart while blocked/working with persisted pending='restart'.
    const store2 = new Store(place.db);
    const seats2 = new Seats({ config: new Config(place), store: store2, turns: new Turns(place.turns), paths: place, terminals: term.control });
    try {
      await seats2.open();
      await Bun.sleep(50);
      // Still blocked -> daemon restart must NOT interrupt it and must preserve pending + conversation.
      expect(term.launches).toHaveLength(2);
      expect(store2.seat('demo', 'lead')?.pending).toBe('restart');
      expect(store2.seat('demo', 'lead')?.conversation).toBe(convId);

      // Dialog closes and terminal becomes safely idle -> next tick applies restart-resume keeping conversation!
      term.seen.state = 'idle';
      term.seen.away = null;
      seats2.tick();
      await until('restarted after daemon restart', () => term.launches.length === 3);
      expect(term.launches[2]).toMatchObject({
        model: 'claude-haiku-5-5',
        effort: 'low',
        conversation: { id: convId, resume: true },
      });
      expect(store2.seat('demo', 'lead')?.pending).toBeNull();
      expect(store2.seat('demo', 'lead')?.conversation).toBe(convId);
      expect(store2.episode('demo', 'lead')).toBeNull();

      // 4. Daemon restart while working (exercises open() -> alive early-return preserving pending='restart').
      term.seen.state = 'idle';
      seats2.tick();
      await until('idle before working restart', () => store2.seat('demo', 'lead')?.state === 'idle');
      term.seen.state = 'working';
      const workingPending = await seats2.setModel(config.team('demo'), 'lead', 'claude-opus-5-5', 'high');
      expect(workingPending).toMatchObject({ restarts: true, pending: true });
      expect(store2.seat('demo', 'lead')?.state).toBe('working');
      expect(store2.seat('demo', 'lead')?.pending).toBe('restart');
    } finally {
      seats2.close();
      store2.close();
    }

    const store3 = new Store(place.db);
    const seats3 = new Seats({ config: new Config(place), store: store3, turns: new Turns(place.turns), paths: place, terminals: term.control });
    try {
      await seats3.open();
      await Bun.sleep(50);
      // Still working after daemon restart -> NOT interrupted, pending preserved!
      expect(term.launches).toHaveLength(3);
      expect(store3.seat('demo', 'lead')?.state).toBe('working');
      expect(store3.seat('demo', 'lead')?.pending).toBe('restart');

      // Once idle, applies the persisted pending restart-resume keeping conversation.
      term.seen.state = 'idle';
      seats3.tick();
      await until('restarted after working daemon restart', () => term.launches.length === 4);
      expect(term.launches[3]).toMatchObject({
        model: 'claude-opus-5-5',
        effort: 'high',
        conversation: { id: convId, resume: true },
      });
      expect(store3.seat('demo', 'lead')?.pending).toBeNull();

      // 5. If tmux died before setModel, fresh see() marks it failed and does NOT wake it.
      term.seen.state = 'idle';
      seats3.tick();
      await until('idle before crash', () => store3.seat('demo', 'lead')?.state === 'idle');
      term.seen.alive = false;
      term.seen.state = null;
      const dead = await seats3.setModel(config.team('demo'), 'lead', 'claude-sonnet-5-5', 'medium');
      expect(dead).toMatchObject({ restarts: false, pending: false });
      expect(term.launches).toHaveLength(4);
      expect(store3.seat('demo', 'lead')?.state).toBe('failed');
      expect(store3.seat('demo', 'lead')?.pending).toBeNull();
    } finally {
      seats3.close();
      store3.close();
    }
  });

  test('real next-turn fake launch uses updated config from disk with history even when caller holds a stale Team', async () => {
    const { box, env, place } = isolatedEnv();
    const customBin = join(box.home, 'turn-bin');
    mkdirSync(customBin);
    const stateFile = join(box.home, 'turn-history.json');
    const fakeScript = join(customBin, 'fake-claude-turn.ts');
    writeFileSync(fakeScript, `
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
const argv = process.argv.slice(2);
const option = (name: string) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
if (argv[0] === '--version') { console.log('claude 2.1.352 (Claude Code)'); process.exit(0); }
const resume = option('--resume');
const session = option('--session-id');
const id = resume ?? session ?? 'c1';
const model = option('--model') ?? 'unknown';
const effort = option('--effort') ?? 'none';
const statePath = ${JSON.stringify(stateFile)};
const state: Record<string, number> = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')) : {};
state[id] = (state[id] ?? 0) + 1;
writeFileSync(statePath, JSON.stringify(state));
await Bun.stdin.text();
const out = (v: unknown) => process.stdout.write(JSON.stringify(v) + '\\n');
out({ type: 'system', subtype: 'init', session_id: id, model });
out({ type: 'result', subtype: 'success', is_error: false, result: JSON.stringify({ model, effort, resumed: resume !== undefined, count: state[id], id }), usage: { input_tokens: 10, output_tokens: 5 } });
`);
    writeFileSync(join(customBin, 'claude'), `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`, { mode: 0o755 });

    const runEnv = { ...env, PATH: `${customBin}:${env.PATH}` };
    Object.assign(process.env, runEnv);
    const config = new Config(place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude' });
    writeFileSync(join(place.home, 'cedar/recipes.yaml'), [
      'claude: { cli: claude, model: claude-opus-5-5, account: anthropic-main }',
      'sonnet: { cli: claude, model: claude-sonnet-5-5, account: anthropic-main }',
    ].join('\n') + '\n');

    const store = new Store(place.db);
    const seats = new Seats({ config, store, turns: new Turns(place.turns), paths: place });
    try {
      await seats.open();
      proveLabs(store, config);
      // Capture a stale Team snapshot BEFORE setModel.
      const staleTeam = config.team('demo');
      seats.up(staleTeam);

      // Turn 1 launches on original claude-opus-5-5 / high.
      seats.send(staleTeam, 'lead', 'owner', 'first');
      await until('turn 1 done', () => store.turns('demo', 'lead', 10).filter((t) => t.ended !== null).length >= 1);
      const first = JSON.parse(store.turns('demo', 'lead', 10)[0]!.text);
      expect(first).toMatchObject({ model: 'claude-opus-5-5', effort: 'high', resumed: false, count: 1 });

      // Update model+effort while caller continues passing the STALE Team snapshot.
      await seats.setModel(staleTeam, 'lead', 'claude-sonnet-5-5', 'low');
      expect(seats.modelChoices(staleTeam, 'lead').current).toMatchObject({
        recipe: 'sonnet', model: 'claude-sonnet-5-5', effort: 'low',
      });

      // Turn 2 triggered via the STALE Team snapshot must launch with fresh config + resumed conversation!
      seats.send(staleTeam, 'lead', 'owner', 'second');
      await until('turn 2 done', () => store.turns('demo', 'lead', 10).filter((t) => t.ended !== null).length >= 2);
      const second = JSON.parse(store.turns('demo', 'lead', 10)[1]!.text);
      expect(second).toMatchObject({
        model: 'claude-sonnet-5-5',
        effort: 'low',
        resumed: true,
        count: 2,
        id: first.id,
      });
    } finally {
      seats.close();
      store.close();
    }
  });
});
