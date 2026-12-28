import { afterEach, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { seatTable } from '../src/commands/command.ts';
import { Config } from '../src/config.ts';
import { modelLabOf } from '../src/model-lab.ts';
import { paths } from '../src/paths.ts';
import { Turns } from '../src/runner.ts';
import { Seats, type SeatStatus } from '../src/seats.ts';
import { Store } from '../src/store.ts';
import { machine, proveLabs, teamRunner } from './sandbox.ts';

describe('modelLabOf', () => {
  test('maps known model families case-insensitively across variants and matching providers', () => {
    const cases: readonly [string, string][] = [
      ['gpt', 'openai'],
      ['gpt-5.5', 'openai'],
      ['GPT-6', 'openai'],
      ['gpt-5.4-codex', 'openai'],
      ['gpt4o', 'openai'],
      ['openai/gpt-5.4', 'openai'],
      ['openrouter/openai/gpt-5.4', 'openai'],
      ['claude', 'anthropic'],
      ['claude-opus-5-5', 'anthropic'],
      ['CLAUDE-SONNET-4-6[1m]', 'anthropic'],
      ['anthropic/claude-opus-5-5', 'anthropic'],
      ['gemini', 'google'],
      ['gemini-4-neon', 'google'],
      ['GEMINI-2.5-PRO', 'google'],
      ['google/gemini-3-flash', 'google'],
      ['grok', 'xai'],
      ['grok-4.7', 'xai'],
      ['GROK-3-mini', 'xai'],
      ['xai/grok-4.7', 'xai'],
      ['x-ai/grok-4.7', 'xai'],
      ['deepseek', 'deepseek'],
      ['deepseek-r1', 'deepseek'],
      ['DeepSeek-V3', 'deepseek'],
      ['deepseek/deepseek-r1', 'deepseek'],
      ['glm', 'zhipu'],
      ['glm-5.3', 'zhipu'],
      ['GLM-4.5-Air', 'zhipu'],
      ['zhipu/glm-5.3', 'zhipu'],
      ['zai/glm-5.3', 'zhipu'],
      ['z-ai/glm-5.3', 'zhipu'],
      ['kimi', 'moonshot'],
      ['kimi-k2', 'moonshot'],
      ['KIMI-K2.5', 'moonshot'],
      ['moonshot/kimi-k2', 'moonshot'],
      ['moonshotai/kimi-k2', 'moonshot'],
      ['k3-256k', 'moonshot'],
      ['K3-256K', 'moonshot'],
      ['moonshot/k3-256k', 'moonshot'],
      ['mistral', 'mistral'],
      ['mistral-large-2', 'mistral'],
      ['MISTRAL-SMALL', 'mistral'],
      ['devstral', 'mistral'],
      ['devstral-3', 'mistral'],
      ['codestral', 'mistral'],
      ['codestral-2501', 'mistral'],
      ['mistralai/devstral-3', 'mistral'],
      ['mistral-codestral-2501', 'mistral'],
    ];
    for (const [model, lab] of cases) expect(modelLabOf(model)).toBe(lab);
  });

  test('returns null for non-exact k3-256k, prefix false positives, ambiguous names and unknown models', () => {
    const unknownOrAmbiguous = [
      '', '   ', '?', 'auto', 'default', 'custom-model', 'llama-3.3-70b', 'openai/custom-model',
      '/gpt-5', 'openai/', '__proto__', 'constructor', 'toString',
      'k3-256k-v2', 'k3-256k[1m]', 'k3-128k', 'k3', 'my-k3-256k',
      'gptfoo', 'claudette', 'geminius', 'grokking', 'deepseekx', 'glmfoo', 'kimifoo',
      'mistralx', 'devstralx', 'codestralx', 'not-gpt', 'fake-claude',
      'gpt-claude', 'claude-gpt-5', 'openai/claude-opus-5-5', 'anthropic/gpt-5.4',
      'x-ai/gpt-5', 'z-ai/claude-opus-5-5', 'z.ai/gemini-2.5', 'openai/k3-256k',
      'gpt-k3-256k', 'gemini-grok', 'deepseek-glm', 'kimi-mistral', 'devstral-claude',
    ];
    for (const model of unknownOrAmbiguous) expect(modelLabOf(model)).toBeNull();
  });
});

describe('Seats.status and seatTable', () => {
  const before = { ...process.env };
  const cleanup: string[] = [];

  afterEach(() => {
    Object.assign(process.env, before);
    while (cleanup.length > 0) rmSync(cleanup.pop()!, { recursive: true, force: true });
  });

  test('reports machine, recipe, legacy lab, cli and modelLab for resolved and broken recipes', async () => {
    const box = machine();
    cleanup.push(box.home);
    Object.assign(process.env, box.env);
    const place = paths(box.env);
    const config = new Config(place);
    config.createTeam({ team: 'demo', entity: 'cedar', root: box.root, lab: 'claude', host: 'workstation' });
    writeFileSync(join(place.home, 'cedar/recipes.yaml'), [
      'claude:  { cli: claude, model: claude-opus-5-5, account: a }',
      'glm:     { cli: claude, model: glm-5.3, account: z }',
      'moon:    { cli: claude, model: K3-256K, account: m }',
      'coder:   { cli: vibe, model: devstral-3, account: v }',
      'mystery: { cli: claude, model: openai/claude-opus-5-5, account: x }',
    ].join('\n') + '\n');

    const store = new Store(place.db);
    const seats = new Seats({ config, store, turns: new Turns(place.turns), paths: place });
    try {
      await seats.open();
      proveLabs(store, config);
      let team = config.team('demo');
      for (const [name, lab] of [['builder', 'glm'], ['scout', 'moon'], ['viber', 'coder'], ['unknown', 'mystery']] as const) {
        team = config.addSeat(team, { name, role: 'builder', lab });
      }
      // Also test a seat whose recipe no longer exists in recipes.yaml.
      writeFileSync(join(place.home, 'cedar/teams/demo.yaml'), [
        'host: workstation',
        `root: ${box.root}`,
        'lead: lead',
        'policies:',
        '  labs: [claude]',
        'seats:',
        '  lead:    { role: lead, lab: claude }',
        '  builder: { role: builder, lab: glm }',
        '  scout:   { role: builder, lab: moon }',
        '  viber:   { role: builder, lab: coder }',
        '  unknown: { role: builder, lab: mystery }',
        '  broken:  { role: builder, lab: vanished }',
      ].join('\n') + '\n');

      const statuses = seats.status(config.team('demo'));
      expect(statuses.every(row => row.project === null && row.projectOrchestrator === null)).toBe(true);
      const bySeat = Object.fromEntries(statuses.map((one) => [one.seat, one]));

      expect(bySeat.lead).toMatchObject({
        machine: 'workstation', recipe: 'claude', lab: 'claude', cli: 'claude', model: 'claude-opus-5-5', modelLab: 'anthropic',
      });
      expect(bySeat.builder).toMatchObject({
        machine: 'workstation', recipe: 'glm', lab: 'glm', cli: 'claude', model: 'glm-5.3', modelLab: 'zhipu',
      });
      expect(bySeat.scout).toMatchObject({
        machine: 'workstation', recipe: 'moon', lab: 'moon', cli: 'claude', model: 'K3-256K', modelLab: 'moonshot',
      });
      expect(bySeat.viber).toMatchObject({
        machine: 'workstation', recipe: 'coder', lab: 'coder', cli: 'vibe', model: 'devstral-3', modelLab: 'mistral',
      });
      expect(bySeat.unknown).toMatchObject({
        machine: 'workstation', recipe: 'mystery', lab: 'mystery', cli: 'claude', model: 'openai/claude-opus-5-5', modelLab: null,
      });
      expect(bySeat.broken).toMatchObject({
        machine: 'workstation', recipe: 'vanished', lab: 'vanished', cli: null, model: '?', modelLab: null,
      });
      expect(bySeat.broken!.reason).toContain('vanished');

      const rendered = seatTable(statuses);
      const [header, ...rows] = rendered.split('\n');
      expect(header!.trim().split(/ {2,}/)).toEqual([
        'SEAT', 'MACHINE', 'STATE', 'SINCE', 'ROLE', 'RECIPE', 'CLI', 'MODEL LAB', 'MODEL', 'WAITING',
      ]);
      expect(rows.find((line) => line.startsWith('builder@demo'))).toMatch(/workstation\s+.*\sglm\s+claude\s+zhipu\s+glm-5\.3/);
      expect(rows.find((line) => line.startsWith('unknown@demo'))).toMatch(/workstation\s+.*\smystery\s+claude\s+-\s+openai\/claude-opus-5-5/);
      expect(rows.find((line) => line.startsWith('broken@demo'))).toMatch(/workstation\s+.*\svanished\s+-\s+-\s+\?/);
      expect(seatTable([])).toBe('no seats');
    } finally {
      seats.close();
    }
  });

  test('real CLI status exposes console fields in JSON and text using isolated TEAM_HOME and TALKYAI_HOME under TMPDIR', async () => {
    const box = machine();
    const isolated = realpathSync(mkdtempSync(join(tmpdir(), 't1cs-')));
    const teamHome = join(isolated, 'team');
    const talkyHome = join(isolated, 'talky');
    mkdirSync(teamHome);
    mkdirSync(talkyHome);
    cleanup.push(box.home, isolated);

    const env = { TEAM_HOME: teamHome, TALKYAI_HOME: talkyHome };
    const run = teamRunner(box);
    try {
      const init = await run(['init', 'demo', '--entity', 'cedar', '--project', 'web.app', '--json'], { env });
      expect(init.code).toBe(0);
      const all = await run(['status', '--all', '--json'], { env });
      expect(all.code).toBe(0);
      expect(JSON.parse(all.out)).toMatchObject([{ team: 'demo', project: 'web.app', projectOrchestrator: null }]);

      writeFileSync(join(teamHome, 'cedar/recipes.yaml'), [
        'claude:  { cli: claude, model: claude-opus-5-5, account: a }',
        'glm:     { cli: claude, model: glm-5.3, account: z }',
        'moon:    { cli: claude, model: k3-256k, account: m }',
        'mystery: { cli: claude, model: custom-unknown, account: x }',
      ].join('\n') + '\n');
      writeFileSync(join(teamHome, 'cedar/teams/demo.yaml'), [
        'host: local',
        'project: platform',
        `root: ${box.root}`,
        'lead: lead',
        'policies:',
        '  labs: [claude]',
        'seats:',
        '  lead:    { role: lead, lab: claude }',
        '  builder: { role: builder, lab: glm }',
        '  scout:   { role: builder, lab: moon }',
        '  unknown: { role: builder, lab: mystery }',
      ].join('\n') + '\n');

      mkdirSync(join(teamHome, 'cedar/projects'), { recursive: true });
      const projectFile = join(teamHome, 'cedar/projects/platform.yaml');
      writeFileSync(projectFile, 'orchestrator: core\n');
      const jsonRun = await run(['status', '@demo', '--json'], { env });
      expect(jsonRun.code).toBe(0);
      const parsed = JSON.parse(jsonRun.out) as SeatStatus[];
      expect(parsed.every(row => row.projectOrchestrator === 'core')).toBe(true);
      writeFileSync(projectFile, 'orchestrator: demo\n');
      const changed = await run(['status', '--all', '--json'], { env });
      expect(changed.code).toBe(0);
      expect(JSON.parse(changed.out).map((row: SeatStatus) => row.projectOrchestrator)).toEqual(['demo', 'demo', 'demo', 'demo']);
      expect(parsed.map(row => row.project)).toEqual(['platform', 'platform', 'platform', 'platform']);
      expect(parsed.map(({ seat, machine, recipe, lab, cli, model, modelLab }) => ({
        seat, machine, recipe, lab, cli, model, modelLab,
      }))).toEqual([
        { seat: 'lead', machine: 'local', recipe: 'claude', lab: 'claude', cli: 'claude', model: 'claude-opus-5-5', modelLab: 'anthropic' },
        { seat: 'builder', machine: 'local', recipe: 'glm', lab: 'glm', cli: 'claude', model: 'glm-5.3', modelLab: 'zhipu' },
        { seat: 'scout', machine: 'local', recipe: 'moon', lab: 'moon', cli: 'claude', model: 'k3-256k', modelLab: 'moonshot' },
        { seat: 'unknown', machine: 'local', recipe: 'mystery', lab: 'mystery', cli: 'claude', model: 'custom-unknown', modelLab: null },
      ]);

      const textRun = await run(['status', '@demo'], { env });
      expect(textRun.code).toBe(0);
      const [header, ...rows] = textRun.out.split('\n');
      expect(header).toContain('MACHINE');
      expect(header).toContain('RECIPE');
      expect(header).toContain('CLI');
      expect(header).toContain('MODEL LAB');
      expect(rows.find((line) => line.startsWith('builder@demo'))).toMatch(/local\s+.*\sglm\s+claude\s+zhipu\s+glm-5\.3/);
      expect(rows.find((line) => line.startsWith('scout@demo'))).toMatch(/local\s+.*\smoon\s+claude\s+moonshot\s+k3-256k/);
      expect(rows.find((line) => line.startsWith('unknown@demo'))).toMatch(/local\s+.*\smystery\s+claude\s+-\s+custom-unknown/);
    } finally {
      await run(['daemon', 'stop'], { env });
    }
  }, 20_000);
});
