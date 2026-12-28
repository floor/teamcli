// Deterministic isolated tests for non-interactive per-CLI runner lifecycle state hooks
// (`working`, `needs_attention`, `done`, `exited` -> `idle`), Kimi/DeepSeek `claude`-adapter
// aliases, unsupported CLI reporting (`cursor`, `vibe` mid-turn attention), no early `idle`
// before kernel exit, zero duplicate renewals while TalkyAI-bound, privacy stripping, and
// untouched owner CLI settings strictly inside temporary HOME/TEAM_HOME/TALKYAI_HOME.
import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, sep } from 'node:path';
import { Api } from '../src/api.ts';
import { agy } from '../src/cli/agy.ts';
import { claude } from '../src/cli/claude.ts';
import { codex } from '../src/cli/codex.ts';
import { grok } from '../src/cli/grok.ts';
import { ADAPTERS } from '../src/cli/index.ts';
import { vibe } from '../src/cli/vibe.ts';
import { Config } from '../src/config.ts';
import type { Clock, TimerHandle } from '../src/deadlines.ts';
import { modelLabOf } from '../src/model-lab.ts';
import { paths } from '../src/paths.ts';
import { Post, PRESENCE_LEASE_MS } from '../src/post.ts';
import { Turns } from '../src/runner.ts';
import { Seats } from '../src/seats.ts';
import {
  ALLOWED_HOOK_DETAILS, CLI_STATE_AUTHORITY, describeCliStateAuthority,
  UNSUPPORTED_CLI_STATE_AUTHORITY, type HookDetail, type RunnerStateHook, type SupportedCli,
} from '../src/state-hooks.ts';
import { Store } from '../src/store.ts';
import { Hub } from '../src/talky.ts';
import type { TurnWatcher } from '../src/turn-watch.ts';
import { machine, proveLabs, until } from './sandbox.ts';

class FakeClock implements Clock {
  #now: number;
  #nextId = 1;
  readonly #timers = new Map<number, { id: number; at: number; fn: () => void }>();

  constructor(startMs = Date.now()) {
    this.#now = startMs;
  }

  now(): number { return this.#now; }
  setTimeout(fn: () => void, ms: number): TimerHandle {
    const id = this.#nextId++;
    this.#timers.set(id, { id, at: this.#now + Math.max(0, ms), fn });
    return id;
  }
  clearTimeout(handle: TimerHandle): void { this.#timers.delete(handle as number); }

  async advance(ms: number): Promise<void> {
    const target = this.#now + ms;
    for (;;) {
      let next: { id: number; at: number; fn: () => void } | null = null;
      for (const t of this.#timers.values()) {
        if (t.at <= target && (next === null || t.at < next.at || (t.at === next.at && t.id < next.id))) next = t;
      }
      if (next === null) break;
      this.#timers.delete(next.id);
      this.#now = Math.max(this.#now, next.at);
      next.fn();
      await Bun.sleep(10);
    }
    this.#now = target;
    await Bun.sleep(10);
  }
}

class MiniBoundHub {
  readonly socket: string;
  #server: ReturnType<typeof Bun.serve> | null = null;
  #epoch = 1;
  readonly seats = new Map<string, { epoch: number; state: string; away: string | null; binding: { sessionId: string; close: () => void } | null }>();
  readonly presenceWrites: Array<{ seat: string; state: string; sessionId: string | null; status: number }> = [];

  constructor(talkyHome: string) {
    this.socket = join(talkyHome, 'hub.sock');
  }

  start(): void {
    const enc = new TextEncoder();
    this.#server = Bun.serve({
      unix: this.socket,
      idleTimeout: 0,
      fetch: async (req: Request, server: Bun.Server<undefined>) => {
        server.timeout(req, 0);
        const url = new URL(req.url);
        if (req.method === 'GET' && url.pathname === '/v0/health') {
          return Response.json({ protocol: 0, capabilities: { connection_bound_presence: true } });
        }
        if (req.method === 'POST' && url.pathname === '/v0/join') {
          const body = await req.json() as { seat: string };
          const epoch = this.#epoch++;
          this.seats.get(body.seat)?.binding?.close();
          this.seats.set(body.seat, { epoch, state: 'idle', away: null, binding: null });
          return Response.json({ epoch });
        }
        if (req.method === 'POST' && url.pathname === '/v0/leave') {
          const body = await req.json() as { seat: string };
          this.seats.get(body.seat)?.binding?.close();
          this.seats.delete(body.seat);
          return new Response(null, { status: 204 });
        }
        if (req.method === 'GET' && url.pathname === '/v0/unread') return Response.json({ messages: [] });
        if (req.method === 'POST' && url.pathname === '/v0/receipt') return new Response(null, { status: 204 });
        if (req.method === 'POST' && url.pathname === '/v0/away') {
          const body = await req.json() as { seat: string; reason: string | null };
          const rec = this.seats.get(body.seat);
          if (rec) rec.away = body.reason;
          return new Response(null, { status: 204 });
        }
        if (req.method === 'GET' && url.pathname === '/v0/events') {
          const stream = new ReadableStream<Uint8Array>({
            start: (ctrl) => { ctrl.enqueue(enc.encode(`${JSON.stringify({ type: 'ready' })}\n`)); },
          });
          return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } });
        }
        if (req.method === 'GET' && url.pathname === '/v0/presence/stream') {
          const seat = url.searchParams.get('seat') ?? '';
          const epoch = Number(url.searchParams.get('epoch'));
          const sessionId = url.searchParams.get('session_id') ?? '';
          const rec = this.seats.get(seat);
          if (!rec || rec.epoch !== epoch) return Response.json({ error: { code: 'stale_epoch', message: 'stale' } }, { status: 409 });
          let closeSelf!: () => void;
          const stream = new ReadableStream<Uint8Array>({
            start: (ctrl) => {
              closeSelf = () => { try { ctrl.close(); } catch { /* closed */ } };
              rec.binding?.close();
              const binding = { sessionId, close: closeSelf };
              rec.binding = binding;
              ctrl.enqueue(enc.encode(`${JSON.stringify({ type: 'bound', seat, epoch, session_id: sessionId })}\n`));
              req.signal.addEventListener('abort', () => {
                if (rec.binding === binding) { rec.binding = null; rec.state = 'unknown'; }
                closeSelf();
              }, { once: true });
            },
            cancel: () => {
              if (rec.binding?.sessionId === sessionId) { rec.binding = null; rec.state = 'unknown'; }
            },
          });
          return new Response(stream, { headers: { 'content-type': 'application/x-ndjson' } });
        }
        if (req.method === 'POST' && url.pathname === '/v0/presence') {
          const body = await req.json() as { seat: string; state: string; session_id?: string };
          const rec = this.seats.get(body.seat);
          const sessionId = body.session_id ?? null;
          if (!rec) return Response.json({ error: { code: 'unknown_address', message: 'unknown' } }, { status: 404 });
          if (rec.binding !== null && sessionId !== rec.binding.sessionId) {
            this.presenceWrites.push({ seat: body.seat, state: body.state, sessionId, status: 409 });
            return Response.json({ error: { code: 'stale_session', message: 'stale' } }, { status: 409 });
          }
          if (rec.binding === null && sessionId !== null) {
            this.presenceWrites.push({ seat: body.seat, state: body.state, sessionId, status: 409 });
            return Response.json({ error: { code: 'stale_session', message: 'stale' } }, { status: 409 });
          }
          rec.state = body.state;
          this.presenceWrites.push({ seat: body.seat, state: body.state, sessionId, status: 204 });
          return new Response(null, { status: 204 });
        }
        return new Response('not found', { status: 404 });
      },
    } as unknown as Bun.Serve.Options<undefined>);
  }

  stop(): void {
    for (const rec of this.seats.values()) rec.binding?.close();
    this.#server?.stop(true);
    this.#server = null;
  }
}

const beforeEnv = { ...process.env };
const cleanups: Array<() => void | Promise<void>> = [];

// A failed assertion must also let the fake CLI exit before its store closes.
function releaseOnFailure(seats: Seats, gateFile: string): void {
  cleanups.push(async () => {
    if (!seats.running('demo', 'lead')) return;
    writeFileSync(gateFile, 'go\n');
    await until('gated test process exited', () => seats.running('demo', 'lead') === null);
  });
}

afterEach(async () => {
  const failures: unknown[] = [];
  while (cleanups.length > 0) {
    try { await cleanups.pop()!(); } catch (error) { failures.push(error); }
  }
  for (const k of Object.keys(process.env)) if (!(k in beforeEnv)) delete process.env[k];
  Object.assign(process.env, beforeEnv);
  if (failures.length) throw new AggregateError(failures, "adapter fixture cleanup failed");
});

function createIsolatedEnv(prefix = 't1ae-') {
  const box = machine();
  const root = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  const teamHome = join(root, 'team');
  const talkyHome = join(root, 'talky');
  mkdirSync(teamHome, { recursive: true, mode: 0o700 });
  mkdirSync(talkyHome, { recursive: true, mode: 0o700 });
  const tmpRoot = realpathSync(tmpdir());
  expect(teamHome.startsWith(`${tmpRoot}${sep}`)).toBe(true);
  expect(talkyHome.startsWith(`${tmpRoot}${sep}`)).toBe(true);
  expect(teamHome).not.toBe(talkyHome);
  cleanups.push(() => {
    rmSync(box.home, { recursive: true, force: true });
    rmSync(root, { recursive: true, force: true });
  });
  const env: Record<string, string> = { ...box.env, TEAM_HOME: teamHome, TALKYAI_HOME: talkyHome };
  Object.assign(process.env, env);

  // Seed synthetic owner CLI settings files in temp HOME to prove TeamCLI never modifies them.
  const ownerSettings: Array<[string, string]> = [
    [join(box.home, '.claude', 'settings.json'), '{"hooks":{"UserPromptSubmit":[{"hooks":[{"type":"command","command":"owner-claude"}]}]}}\n'],
    [join(box.home, '.codex', 'hooks.json'), '{"hooks":{"SessionStart":[{"hooks":[{"type":"command","command":"owner-codex"}]}]}}\n'],
    [join(box.home, '.gemini', 'config', 'hooks.json'), '{"SessionStart":[{"command":"owner-agy"}]}\n'],
    [join(box.home, '.vibe', 'hooks.toml'), '[[hooks]]\nevent = "session_start"\ncommand = "owner-vibe"\n'],
    [join(box.home, '.cursor', 'hooks.json'), '{"version":1,"hooks":{"sessionStart":[]}}\n'],
  ];
  for (const [file, content] of ownerSettings) {
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, content);
  }
  const verifyOwnerSettingsUntouched = () => {
    for (const [file, content] of ownerSettings) {
      expect(readFileSync(file, 'utf8')).toBe(content);
    }
  };

  return { box, root, teamHome, talkyHome, env, place: paths(env), verifyOwnerSettingsUntouched };
}

/** Writes a deterministic fake CLI executable emitting scripted JSONL lines with a pre-exit gate. */
function writeLifecycleFakeCli(
  binDir: string,
  command: SupportedCli,
  options: {
    version: string;
    initLine?: string;
    attentionLine?: string;
    activityLine?: string;
    resultLine: string;
    gateFile: string;
    whole?: boolean;
  },
): void {
  const scriptPath = join(binDir, `driver-${command}.ts`);
  const script = `
import { existsSync } from 'node:fs';
if (process.argv.includes('--version')) {
  console.log(${JSON.stringify(options.version)});
  process.exit(0);
}
if (${JSON.stringify(options.whole === true)}) {
  while (!existsSync(${JSON.stringify(options.gateFile)})) await Bun.sleep(15);
  process.stdout.write(${JSON.stringify(options.resultLine)} + '\\n');
  process.exit(0);
}
const write = (line: string | undefined) => { if (line) process.stdout.write(line + '\\n'); };
write(${JSON.stringify(options.initLine)});
await Bun.sleep(25);
write(${JSON.stringify(options.attentionLine)});
await Bun.sleep(45);
write(${JSON.stringify(options.activityLine)});
await Bun.sleep(25);
write(${JSON.stringify(options.resultLine)});
// Stay alive after emitting the JSONL result until test releases the gate (proves NO early idle before exit).
while (!existsSync(${JSON.stringify(options.gateFile)})) await Bun.sleep(15);
process.exit(0);
`;
  writeFileSync(scriptPath, script);
  writeFileSync(join(binDir, command), `#!/bin/sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
}

describe('per-CLI lifecycle authority and unsupported reporting', () => {
  test('declares exact turns signals, claude model-family aliases (Kimi/DeepSeek/GLM), and honest unsupported CLIs', () => {
    expect(Object.keys(CLI_STATE_AUTHORITY).sort()).toEqual(Object.keys(ADAPTERS).sort());
    expect(CLI_STATE_AUTHORITY.claude.modelFamilyAliases).toEqual(['anthropic', 'zhipu', 'moonshot', 'deepseek']);
    expect(CLI_STATE_AUTHORITY.claude.turnsSignals).toEqual({
      start: 'jsonl:system.init',
      activity: 'jsonl:stream-json',
      attention: 'jsonl:attention',
      finish: 'jsonl:result',
      exit: 'kernel-exit',
    });
    expect(CLI_STATE_AUTHORITY.codex.turnsSignals.start).toBe('jsonl:thread.started');
    expect(CLI_STATE_AUTHORITY.codex.turnsSignals.finish).toBe('jsonl:turn.completed');
    expect(CLI_STATE_AUTHORITY.agy.turnsSignals.start).toBe('jsonl:init');
    expect(CLI_STATE_AUTHORITY.grok.turnsSignals.start).toBe('jsonl:system.init');
    // Vibe prints one JSON document at exit only: mid-turn attention is honestly unsupported.
    expect(CLI_STATE_AUTHORITY.vibe.turnsSignals).toEqual({
      start: 'process-spawn',
      activity: 'whole-output-at-exit',
      attention: 'unsupported',
      finish: 'json-at-exit',
      exit: 'kernel-exit',
    });

    // Cursor has no TeamCLI 1.0 adapter; Kimi & DeepSeek standalone CLIs alias to `claude`.
    expect(describeCliStateAuthority('cursor')).toEqual(UNSUPPORTED_CLI_STATE_AUTHORITY.cursor);
    expect(describeCliStateAuthority('cursor-agent')).toEqual(UNSUPPORTED_CLI_STATE_AUTHORITY.cursor);
    expect(describeCliStateAuthority('cursor').supported).toBe(false);
    expect(describeCliStateAuthority('kimi')).toMatchObject({ supported: false, aliasCli: 'claude' });
    expect(describeCliStateAuthority('deepseek')).toMatchObject({ supported: false, aliasCli: 'claude' });
    expect(describeCliStateAuthority('unknown-cli')).toMatchObject({ supported: false, turnsAuthority: 'unsupported', terminalAuthority: 'unsupported' });
  });

  test('parses per-CLI attention events into allow-listed privacy-safe categories without copying prompt/tool text', () => {
    const secret = 'TOP_SECRET_PROMPT_AND_TOKEN_999';
    expect(claude.parse(JSON.stringify({ type: 'permission_request', tool_input: { command: secret } }))).toEqual([
      { type: 'attention', detail: 'permission prompt' },
    ]);
    expect(claude.parse(JSON.stringify({ type: 'notification', notification_type: 'elicitation_dialog', message: secret }))).toEqual([
      { type: 'attention', detail: 'elicitation dialog' },
    ]);
    expect(claude.parse(JSON.stringify({ type: 'notification', notification_type: 'auth_required', message: secret }))).toEqual([
      { type: 'attention', detail: 'auth required' },
    ]);
    // Ignore non-blocking notifications (`auth_success`, `idle_prompt`) so turns never flip idle early.
    expect(claude.parse(JSON.stringify({ type: 'notification', notification_type: 'auth_success' }))).toEqual([]);
    expect(claude.parse(JSON.stringify({ type: 'notification', notification_type: 'idle_prompt' }))).toEqual([]);

    expect(codex.parse(JSON.stringify({ type: 'event_msg', payload: { type: 'exec_approval_request', command: secret } }))).toEqual([
      { type: 'attention', detail: 'permission prompt' },
    ]);
    expect(codex.parse(JSON.stringify({ type: 'request_user_input', prompt: secret }))).toEqual([
      { type: 'attention', detail: 'elicitation dialog' },
    ]);

    expect(agy.parse(JSON.stringify({ event: 'step_update', step_update: { state: 'WAITING_FOR_APPROVAL', message: secret } }))).toEqual([
      { type: 'attention', detail: 'permission prompt' },
    ]);
    expect(agy.parse(JSON.stringify({ event: 'step_update', step_update: { state: 'WAITING_FOR_USER', message: secret } }))).toEqual([
      { type: 'attention', detail: 'elicitation dialog' },
    ]);

    expect(grok.parse(JSON.stringify({ type: 'permission_request', message: secret }))).toEqual([
      { type: 'attention', detail: 'permission prompt' },
    ]);
    expect(grok.parse(JSON.stringify({ type: 'notification', notification_type: 'auth_required', message: secret }))).toEqual([
      { type: 'attention', detail: 'auth required' },
    ]);
    expect(grok.parse(JSON.stringify({ type: 'notification', notification_type: 'idle_prompt' }))).toEqual([]);

    // Every emitted attention detail stays inside the closed allow-list.
    for (const d of ['permission prompt', 'elicitation dialog', 'auth required', 'dialog open'] as const) {
      expect(ALLOWED_HOOK_DETAILS.has(d)).toBe(true);
    }
  });
});

describe('event-driven runner lifecycle across every supported CLI adapter', () => {
  const streamingCases: Array<{
    label: string;
    cli: 'claude' | 'codex' | 'agy' | 'grok';
    recipeName: string;
    model: string;
    expectedModelLab: string;
    endpoint?: string;
    version: string;
    initLine: string;
    attentionLine: string;
    expectedDetail: HookDetail;
    activityLine: string;
    resultLine: string;
  }> = [
    {
      label: 'claude (anthropic)',
      cli: 'claude',
      recipeName: 'claude',
      model: 'claude-opus-5-5',
      expectedModelLab: 'anthropic',
      version: '2.1.352 (Claude Code)',
      initLine: JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-claude', model: 'claude-opus-5-5' }),
      attentionLine: JSON.stringify({ type: 'permission_request', tool_input: { command: 'SECRET_CLAUDE_CMD' } }),
      expectedDetail: 'permission prompt',
      activityLine: JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'working again' }] } }),
      resultLine: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'claude done', usage: { input_tokens: 10, output_tokens: 5 } }),
    },
    {
      label: 'kimi alias via claude adapter (moonshot)',
      cli: 'claude',
      recipeName: 'kimi',
      model: 'kimi-k2.5',
      expectedModelLab: 'moonshot',
      endpoint: 'https://api.example.test/moonshot/anthropic',
      version: '2.1.352 (Claude Code)',
      initLine: JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-kimi', model: 'kimi-k2.5' }),
      attentionLine: JSON.stringify({ type: 'notification', notification_type: 'elicitation_dialog', message: 'SECRET_KIMI_PROMPT' }),
      expectedDetail: 'elicitation dialog',
      activityLine: JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'kimi resumed' }] } }),
      resultLine: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'kimi done', usage: { input_tokens: 12, output_tokens: 6 } }),
    },
    {
      label: 'deepseek alias via claude adapter (deepseek)',
      cli: 'claude',
      recipeName: 'deepseek',
      model: 'deepseek-r1',
      expectedModelLab: 'deepseek',
      endpoint: 'https://api.example.test/deepseek/anthropic',
      version: '2.1.352 (Claude Code)',
      initLine: JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-deepseek', model: 'deepseek-r1' }),
      attentionLine: JSON.stringify({ type: 'notification', notification_type: 'auth_required', message: 'SECRET_DS_AUTH' }),
      expectedDetail: 'auth required',
      activityLine: JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'deepseek resumed' }] } }),
      resultLine: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'deepseek done', usage: { input_tokens: 14, output_tokens: 7 } }),
    },
    {
      label: 'codex (openai)',
      cli: 'codex',
      recipeName: 'codex',
      model: 'gpt-6.2-sol',
      expectedModelLab: 'openai',
      version: '0.177.3',
      initLine: JSON.stringify({ type: 'thread.started', thread_id: 't-codex' }),
      attentionLine: JSON.stringify({ type: 'event_msg', payload: { type: 'exec_approval_request', command: 'SECRET_CODEX_CMD' } }),
      expectedDetail: 'permission prompt',
      activityLine: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'codex done' } }),
      resultLine: JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 20, output_tokens: 8 } }),
    },
    {
      label: 'agy (google)',
      cli: 'agy',
      recipeName: 'gemini',
      model: 'gemini-4-neon',
      expectedModelLab: 'google',
      version: '1.6.0',
      initLine: JSON.stringify({ event: 'init', conversation_id: 'c-agy' }),
      attentionLine: JSON.stringify({ event: 'step_update', step_update: { state: 'WAITING_FOR_APPROVAL', detail: 'SECRET_AGY_DETAIL' } }),
      expectedDetail: 'permission prompt',
      activityLine: JSON.stringify({ event: 'step_update', step_update: { state: 'ACTIVE', step_type: 'agent_response', text_delta: 'working' } }),
      resultLine: JSON.stringify({ event: 'result', result: { status: 'SUCCESS', response: 'agy done', usage: { total_tokens: 18 } } }),
    },
    {
      label: 'grok (xai)',
      cli: 'grok',
      recipeName: 'grok',
      model: 'grok-4.7',
      expectedModelLab: 'xai',
      version: '2.0.21',
      initLine: JSON.stringify({ type: 'system', subtype: 'init', session_id: 's-grok', model: 'grok-4.7' }),
      attentionLine: JSON.stringify({ type: 'permission_request', input: 'SECRET_GROK_INPUT' }),
      expectedDetail: 'permission prompt',
      activityLine: JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'grok resumed' }] } }),
      resultLine: JSON.stringify({ type: 'result', is_error: false, result: 'grok done', usage: { inputTokens: 15, outputTokens: 5 } }),
    },
  ];

  test.each(streamingCases)('$label: working -> needs_attention -> working -> done (no early idle) -> kernel exit -> idle with zero duplicate bound renewals', async (tc) => {
    expect(modelLabOf(tc.model)).toBe(tc.expectedModelLab);
    const fx = createIsolatedEnv(`t1ae-${tc.recipeName}-`);
    const gateFile = join(fx.root, `release-${tc.recipeName}`);
    writeLifecycleFakeCli(join(fx.box.home, 'bin'), tc.cli, {
      version: tc.version,
      initLine: tc.initLine,
      attentionLine: tc.attentionLine,
      activityLine: tc.activityLine,
      resultLine: tc.resultLine,
      gateFile,
    });

    const fakeHub = new MiniBoundHub(fx.talkyHome);
    fakeHub.start();
    cleanups.push(() => fakeHub.stop());

    const clock = new FakeClock();
    const config = new Config(fx.place);
    config.createTeam({ team: 'demo', entity: 'acme', root: fx.box.root, lab: 'claude' });
    const recipeLine = tc.endpoint
      ? `${tc.recipeName}: { cli: ${tc.cli}, model: ${tc.model}, account: acct, endpoint: ${tc.endpoint}, key: { store: keychain, item: test-key } }`
      : `${tc.recipeName}: { cli: ${tc.cli}, model: ${tc.model}, account: acct }`;
    writeFileSync(join(fx.place.home, 'acme/recipes.yaml'), `${recipeLine}\n`);
    writeFileSync(join(fx.place.home, 'acme/teams/demo.yaml'), [
      'host: local',
      `root: ${fx.box.root}`,
      'lead: lead',
      'policies:',
      `  labs: [${tc.recipeName}]`,
      'seats:',
      `  lead: { role: lead, lab: ${tc.recipeName} }`,
    ].join('\n') + '\n');

    const store = new Store(fx.place.db, { clock });
    const turns = new Turns(fx.place.turns);
    const observedHooks: RunnerStateHook[] = [];
    const unsubHooks = turns.listenState((h) => observedHooks.push(h));
    const seats = new Seats({
      config, store, turns, paths: fx.place, clock,
      readKey: async () => ({ ok: true, value: 'fake-api-key' }),
    });
    const hub = new Hub(fx.talkyHome);
    const post = new Post({ config, store, seats, hub, clock });
    cleanups.push(() => { unsubHooks(); post.close(); seats.close(); turns.close(); store.close(); });
    releaseOnFailure(seats, gateFile);

    proveLabs(store, config, 'acme');
    await seats.open();
    await post.open();
    await until('bound supported', () => post.boundSupported);

    // Verify Kimi/DeepSeek aliases route through claude.env() with ANTHROPIC_BASE_URL + ANTHROPIC_MODEL.
    if (tc.endpoint) {
      const env = claude.env({
        recipe: config.recipe('acme', tc.recipeName),
        role: config.role('acme', 'lead'),
        bypass: false, cwd: fx.box.root, read: [], write: [], promptFile: '/tmp/p', socket: fx.place.socket,
        conversation: { id: 'c', resume: false }, key: 'fake-api-key',
      });
      expect(env.ANTHROPIC_BASE_URL).toBe(tc.endpoint);
      expect(env.ANTHROPIC_MODEL).toBe(tc.model);
    }

    seats.up(config.team('demo'));
    seats.send(config.team('demo'), 'lead', 'owner', 'run lifecycle');

    // Wait until JSONL result (`done`) is observed while process is STILL alive behind `gateFile`.
    await until('done lifecycle hook observed before exit', () => observedHooks.some((h) => h.state === 'done'), 10_000);
    // CRITICAL: NO early idle before kernel exit!
    expect(store.seat('demo', 'lead')?.state).toBe('working');
    expect(seats.running('demo', 'lead')).not.toBeNull();
    await until('bound stream held while winding down', () => post.boundSeats.includes('lead@demo') && fakeHub.seats.get('lead@demo')?.state === 'working', 5_000);
    expect(post.pendingDeadlines).toEqual([]);
    expect(post.timerCount).toBe(0);

    // Advance 5 minutes while bound and waiting for exit -> ZERO duplicate renewal writes!
    // A confirmed stream can still have transition writes queued behind its bind.
    // Reconcile on the same seat queue before measuring timer-driven renewals.
    await post.sync();
    expect(post.boundSeats).toContain('lead@demo');
    expect(post.pendingDeadlines).toEqual([]);
    const writesBeforeAdvance = fakeHub.presenceWrites.length;
    await clock.advance(5 * PRESENCE_LEASE_MS);
    expect(fakeHub.presenceWrites.length).toBe(writesBeforeAdvance);
    expect(store.seat('demo', 'lead')?.state).toBe('working');

    // Release process exit gate -> kernel exit emits `exited` and transitions seat cleanly to `idle`.
    writeFileSync(gateFile, 'go\n');
    await until('seat idle after kernel exit', () => store.seat('demo', 'lead')?.state === 'idle', 10_000);
    await until('hub idle and unbound', () => fakeHub.seats.get('lead@demo')?.state === 'idle' && post.boundSeats.length === 0, 5_000);

    // Verify exact monotonic lifecycle hook order: working -> needs_attention -> working -> done -> exited.
    expect(observedHooks.map((h) => h.state)).toEqual(['working', 'needs_attention', 'working', 'done', 'exited']);
    expect(observedHooks.map((h) => h.event)).toEqual(['jsonl.init', 'jsonl.attention', 'jsonl.activity', 'jsonl.result', 'process.exit']);
    expect(observedHooks[1]!.detail).toBe(tc.expectedDetail);
    for (let i = 1; i < observedHooks.length; i += 1) {
      expect(observedHooks[i]!.seq).toBeGreaterThan(observedHooks[i - 1]!.seq);
    }

    // Privacy check: zero secret payload strings in stored `turn.state` or `seat.state` events.
    const serializedEvents = JSON.stringify(store.events({ teams: ['demo'] }));
    expect(serializedEvents).not.toContain('SECRET_');
    expect(store.events({ type: 'turn.state', teams: ['demo'] }).map((e) => e.data.state)).toEqual([
      'working', 'needs_attention', 'working', 'done', 'exited',
    ]);

    // External `POST /hook` still refuses non-terminal (`turns`) seats and unsupported sources.
    const api = new Api({ config, store, seats, post, turns, paths: fx.place, stop: () => {} });
    await expect(api.hook({
      version: 1, source: tc.cli, mark: 'any', pid: process.pid, seq: 1, event: 'Stop', state: 'done',
    })).rejects.toThrow();

    // Owners' CLI settings remain byte-for-byte untouched.
    fx.verifyOwnerSettingsUntouched();
  }, 20_000);

  test('vibe (whole: true): process.start -> working while alive, done + exited -> idle on kernel exit with zero early idle', async () => {
    const fx = createIsolatedEnv('t1ae-vibe-');
    const gateFile = join(fx.root, 'release-vibe');
    writeLifecycleFakeCli(join(fx.box.home, 'bin'), 'vibe', {
      version: '3.1.4',
      resultLine: JSON.stringify([{ sessionId: 's-vibe', role: 'assistant', content: 'vibe done' }]),
      gateFile,
      whole: true,
    });

    const fakeHub = new MiniBoundHub(fx.talkyHome);
    fakeHub.start();
    cleanups.push(() => fakeHub.stop());

    const clock = new FakeClock();
    const config = new Config(fx.place);
    config.createTeam({ team: 'demo', entity: 'acme', root: fx.box.root, lab: 'claude' });
    writeFileSync(join(fx.place.home, 'acme/recipes.yaml'), 'vibe: { cli: vibe, model: devstral-3, account: mistral }\n');
    writeFileSync(join(fx.place.home, 'acme/teams/demo.yaml'), [
      'host: local', `root: ${fx.box.root}`, 'lead: lead', 'policies:', '  labs: [vibe]',
      'seats:', '  lead: { role: lead, lab: vibe }',
    ].join('\n') + '\n');

    const store = new Store(fx.place.db, { clock });
    const turns = new Turns(fx.place.turns);
    const observedHooks: RunnerStateHook[] = [];
    const unsubHooks = turns.listenState((h) => observedHooks.push(h));
    const seats = new Seats({ config, store, turns, paths: fx.place, clock });
    const hub = new Hub(fx.talkyHome);
    const post = new Post({ config, store, seats, hub, clock });
    cleanups.push(() => { unsubHooks(); post.close(); seats.close(); turns.close(); store.close(); });
    releaseOnFailure(seats, gateFile);

    proveLabs(store, config, 'acme');
    await seats.open();
    await post.open();
    await until('bound supported', () => post.boundSupported);

    seats.up(config.team('demo'));
    seats.send(config.team('demo'), 'lead', 'owner', 'run vibe');

    await until('vibe process.start working hook', () => observedHooks.some((h) => h.event === 'process.start' && h.state === 'working'), 10_000);
    await until('vibe bound on hub', () => post.boundSeats.includes('lead@demo') && fakeHub.seats.get('lead@demo')?.state === 'working', 5_000);
    expect(store.seat('demo', 'lead')?.state).toBe('working');
    expect(observedHooks.some((h) => h.state === 'done')).toBe(false);

    // Zero duplicate renewals while bound over 5 minutes.
    // A confirmed stream can still have transition writes queued behind its bind.
    // Reconcile on the same seat queue before measuring timer-driven renewals.
    await post.sync();
    expect(post.boundSeats).toContain('lead@demo');
    expect(post.pendingDeadlines).toEqual([]);
    const writesBefore = fakeHub.presenceWrites.length;
    await clock.advance(5 * PRESENCE_LEASE_MS);
    expect(fakeHub.presenceWrites.length).toBe(writesBefore);

    writeFileSync(gateFile, 'go\n');
    await until('vibe idle after exit', () => store.seat('demo', 'lead')?.state === 'idle', 10_000);
    await until('vibe hub idle and unbound', () => fakeHub.seats.get('lead@demo')?.state === 'idle' && post.boundSeats.length === 0, 5_000);
    expect(observedHooks.map((h) => [h.event, h.state])).toEqual([
      ['process.start', 'working'],
      ['jsonl.result', 'done'],
      ['process.exit', 'exited'],
    ]);
    expect(store.turns('demo', 'lead', 1)[0]?.text).toBe('vibe done');
    fx.verifyOwnerSettingsUntouched();
  }, 20_000);

  test('preserves lifecycle and no-early-idle semantics under degraded watcher fallback (fileOk=false, exitOk=false)', async () => {
    const fx = createIsolatedEnv('t1ae-fallback-');
    const gateFile = join(fx.root, 'release-fallback');
    writeLifecycleFakeCli(join(fx.box.home, 'bin'), 'codex', {
      version: '0.177.3',
      initLine: JSON.stringify({ type: 'thread.started', thread_id: 't-fb' }),
      activityLine: JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'fallback ok' } }),
      resultLine: JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 5, output_tokens: 3 } }),
      gateFile,
    });

    const degradedWatcher: TurnWatcher = {
      watch(req) {
        queueMicrotask(() => req.onReady?.({ fileOk: false, exitOk: false, exited: false }));
        return { close: () => {} };
      },
      close: () => {},
    };

    const config = new Config(fx.place);
    config.createTeam({ team: 'demo', entity: 'acme', root: fx.box.root, lab: 'claude' });
    writeFileSync(join(fx.place.home, 'acme/recipes.yaml'), 'codex: { cli: codex, model: gpt-6.2-sol, account: acct }\n');
    writeFileSync(join(fx.place.home, 'acme/teams/demo.yaml'), [
      'host: local', `root: ${fx.box.root}`, 'lead: lead', 'policies:', '  labs: [codex]',
      'seats:', '  lead: { role: lead, lab: codex }',
    ].join('\n') + '\n');

    const store = new Store(fx.place.db);
    const turns = new Turns(fx.place.turns, undefined, { watcher: degradedWatcher, degradedPollMs: 20 });
    const hooks: RunnerStateHook[] = [];
    const unsub = turns.listenState((h) => hooks.push(h));
    const seats = new Seats({ config, store, turns, paths: fx.place });
    cleanups.push(() => { unsub(); seats.close(); turns.close(); store.close(); });
    releaseOnFailure(seats, gateFile);

    proveLabs(store, config, 'acme');
    await seats.open();
    seats.up(config.team('demo'));
    seats.send(config.team('demo'), 'lead', 'owner', 'fallback test');

    await until('done observed via degraded fallback', () => hooks.some((h) => h.state === 'done'), 10_000);
    expect(store.seat('demo', 'lead')?.state).toBe('working');
    writeFileSync(gateFile, 'go\n');
    await until('idle after exit via degraded fallback', () => store.seat('demo', 'lead')?.state === 'idle', 10_000);
    expect(hooks.map((h) => [h.event, h.state])).toEqual([
      ['jsonl.init', 'working'],
      ['jsonl.result', 'done'],
      ['process.exit', 'exited'],
    ]);
    fx.verifyOwnerSettingsUntouched();
  }, 20_000);
});
