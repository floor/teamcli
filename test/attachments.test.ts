import { describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
  chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync,
  rmSync, statSync, symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parse, stringify } from 'yaml';
import { Api, type Request } from '../src/api.ts';
import {
  MAX_ATTACH_REQUEST_BYTES, MAX_ATTACHMENT_BYTES, MAX_ATTACHMENTS, MAX_RPC_BODY_BYTES,
  readBoundedJson, sanitizeAttachmentName, seatAttachmentsDir,
  uniqueAttachmentName, validateAttachmentManifest, type AttachLimits, type StoredAttachment,
} from '../src/attachments.ts';
import { agy } from '../src/cli/agy.ts';
import { claude } from '../src/cli/claude.ts';
import { codex } from '../src/cli/codex.ts';
import { grok } from '../src/cli/grok.ts';
import { vibe } from '../src/cli/vibe.ts';
import { Config } from '../src/config.ts';
import { UserError } from '../src/errors.ts';
import { paths, type Paths } from '../src/paths.ts';
import { Post } from '../src/post.ts';
import type { ProcessFacts } from '../src/process.ts';
import { Turns } from '../src/runner.ts';
import { Seats } from '../src/seats.ts';
import { hash, Store } from '../src/store.ts';
import type { StreamRequest } from '../src/stream.ts';
import type { Hub } from '../src/talky.ts';
import { machine, until, type Machine } from './sandbox.ts';

const MAIN = join(import.meta.dir, '../src/main.ts');
const PERSON_CHAIN = (): ProcessFacts[] => [{ pid: 10, ppid: 1, start: '1', names: ['zsh'], terminal: true }];
const SSHD_CHAIN = (): ProcessFacts[] => [
  { pid: 10, ppid: 2, start: '1', names: ['team'], terminal: false },
  { pid: 2, ppid: 1, start: '1', names: ['sshd: user@notty'], terminal: false },
];

interface FakeHubRecord {
  from: string;
  messageId: string;
  to: string;
  text: string;
  kind: string;
  replyTo?: string | null;
}

interface DaemonFixture {
  box: Machine;
  env: Record<string, string>;
  place: Paths;
  config: Config;
  store: Store;
  turns: Turns;
  seats: Seats;
  post: Post;
  api: Api;
  server: ReturnType<typeof Bun.serve>;
  hubSent: FakeHubRecord[];
  cleanup(): void;
}

function makeDaemon(options: {
  machineName: string;
  teams: string[];
  securityCallers?: 'off' | 'on';
  parents?: (pid: number) => ProcessFacts[] | null;
  remoteMachines?: Record<string, { ssh?: string; team?: string }>;
  remoteTeams?: Record<string, string>;
  extraEntity?: { name: string; team: string };
  attachLimits?: AttachLimits;
  withFakeHub?: boolean;
  hubFailSend?: boolean;
}): DaemonFixture {
  const box = machine();
  const teamHome = join(box.home, 't');
  const talkyHome = join(box.home, 'h');
  const env: Record<string, string> = {
    ...box.env,
    TEAM_HOME: teamHome,
    TALKYAI_HOME: talkyHome,
    TEAM_MACHINE: options.machineName,
  };
  const place = paths(env);
  mkdirSync(place.home, { recursive: true, mode: 0o700 });
  const config = new Config(place);

  for (const team of options.teams) {
    const root = join(box.home, `repo-${team}`);
    mkdirSync(root, { recursive: true });
    config.createTeam({ team, entity: 'cedar', root, lab: 'claude', host: options.machineName });
  }
  if (options.extraEntity !== undefined) {
    const root = join(box.home, `repo-${options.extraEntity.team}`);
    mkdirSync(root, { recursive: true });
    config.createTeam({
      team: options.extraEntity.team,
      entity: options.extraEntity.name,
      root,
      lab: 'claude',
      host: options.machineName,
    });
  }

  const entityFile = join(place.home, 'cedar', 'entity.yaml');
  const parsed = parse(readFileSync(entityFile, 'utf8')) as Record<string, unknown>;
  const machinesMap = (parsed.machines ?? {}) as Record<string, unknown>;
  const teamsMap = (parsed.teams ?? {}) as Record<string, unknown>;
  for (const [name, cfg] of Object.entries(options.remoteMachines ?? {})) machinesMap[name] = cfg;
  for (const [name, host] of Object.entries(options.remoteTeams ?? {})) teamsMap[name] = host;
  parsed.machines = machinesMap;
  parsed.teams = teamsMap;
  if (options.securityCallers !== undefined) {
    parsed.policies = { ...((parsed.policies as Record<string, unknown>) ?? {}), 'security.callers': options.securityCallers };
  }
  writeFileSync(entityFile, stringify(parsed));

  const store = new Store(place.db);
  const turns = new Turns(place.turns);
  const seats = new Seats({
    config, store, turns, paths: place,
    readKey: async () => { throw new Error('tests must not read credentials'); },
  });

  const hubSent: FakeHubRecord[] = [];
  const fakeHub = options.withFakeHub ? {
    seats: () => ['team@alpha', 'lead@alpha', 'team@away', 'lead@away'],
    borrow: async () => true,
    send: async (from: string, msg: { messageId: string; to: string; text: string; kind: string; replyTo?: string | null }) => {
      if (options.hubFailSend) throw new UserError('simulated hub failure');
      hubSent.push({ from, ...msg });
      return { recipients: [{ seat: msg.to, state: 'idle', push: 'notified' }] };
    },
    unread: async () => [],
    read: async () => {},
    presence: async () => {},
    away: async () => {},
    join: async () => {},
    leave: async () => {},
  } as unknown as Hub : null;

  const post = new Post({ config, store, seats, hub: fakeHub });
  const api = new Api({
    config, store, seats, turns, post, paths: place, stop: () => {},
    ...(options.parents ? { parents: options.parents } : {}),
    ...(options.attachLimits ? { attachLimits: options.attachLimits } : {}),
  });

  const server = Bun.serve({
    unix: place.socket,
    maxRequestBodySize: MAX_ATTACH_REQUEST_BYTES,
    fetch: async (request, srv) => {
      srv.timeout(request, 0);
      const pathname = new URL(request.url).pathname;
      if (pathname === '/stream') {
        try {
          const body = await readBoundedJson<StreamRequest>(request, MAX_RPC_BODY_BYTES);
          const bodyStream = await api.stream(body, request.signal);
          return new Response(bodyStream, {
            status: 200,
            headers: {
              'content-type': 'application/x-ndjson; charset=utf-8',
              'cache-control': 'no-store',
              'x-content-type-options': 'nosniff',
            },
          });
        } catch (error) {
          const hint = error instanceof UserError ? error.hint : undefined;
          const status = (error as Error).message.includes('request body exceeds') ? 413 : 400;
          return Response.json(
            { ok: false, error: (error as Error).message, ...(hint ? { hint } : {}) },
            { status },
          );
        }
      }
      if (pathname === '/attach') {
        try {
          if (request.body === null) throw new UserError('attachment upload requires a request body');
          const result = await api.attach(request.body, request.signal);
          return Response.json({ ok: true, result });
        } catch (error) {
          const hint = error instanceof UserError ? error.hint : undefined;
          return Response.json(
            { ok: false, error: (error as Error).message, ...(hint ? { hint } : {}) },
            { status: 400 },
          );
        }
      }
      try {
        return Response.json(await api.answer(await readBoundedJson<Request>(request, MAX_RPC_BODY_BYTES)));
      } catch (error) {
        const hint = error instanceof UserError ? error.hint : undefined;
        const status = (error as Error).message.includes('request body exceeds') ? 413 : 400;
        return Response.json(
          { ok: false, error: (error as Error).message, ...(hint ? { hint } : {}) },
          { status },
        );
      }
    },
  });

  const cleanup = (): void => {
    server.stop(true);
    post.close();
    seats.close();
    store.close();
    rmSync(box.home, { recursive: true, force: true });
  };

  return { box, env, place, config, store, turns, seats, post, api, server, hubSent, cleanup };
}

async function runCli(args: string[], cwd: string, env: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, MAIN, ...args], { cwd, env, stdout: 'pipe', stderr: 'pipe' });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout: stdout.trim(), stderr: stderr.trim() };
}

function framedStream(header: object, chunks: Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(`${JSON.stringify(header)}\n`));
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

describe('send --help, filename sanitization, deduplication, and size/count bounds', () => {
  test('team send --help states attachment syntax, limits, and shared-account sandbox boundary plainly', async () => {
    const res = await runCli(['send', '--help'], process.cwd(), { ...process.env } as Record<string, string>);
    expect(res.code).toBe(0);
    expect(res.stdout).toContain('--attach <file>');
    expect(res.stdout).toContain('10 regular files');
    expect(res.stdout).toContain('20 MiB');
    expect(res.stdout).toContain("Seat-only access uses each seat's sandbox and read grants, and on a shared account is a convention, not an OS boundary.");
  });

  test('sanitizes filenames against traversal/control chars/dotfiles, deduplicates collisions, and enforces 10-file / 20-MiB boundaries', () => {
    expect(sanitizeAttachmentName('../../etc/passwd')).toBe('passwd');
    expect(sanitizeAttachmentName('/tmp/private/dir/report (final)!.pdf')).toBe('report_final_.pdf');
    expect(sanitizeAttachmentName('C:\\Users\\me\\sub\\screen.png')).toBe('screen.png');
    expect(sanitizeAttachmentName('.env')).toBe('env');
    expect(sanitizeAttachmentName('...')).toBe('attachment');
    expect(sanitizeAttachmentName('bad\x00name\n.txt')).toBe('badname.txt');
    const longName = `${'a'.repeat(180)}.tar.gz`;
    const shortened = sanitizeAttachmentName(longName);
    expect(shortened.length).toBeLessThanOrEqual(120);
    expect(shortened.endsWith('.gz')).toBe(true);

    const used = new Set<string>();
    expect(uniqueAttachmentName('report.txt', used)).toBe('report.txt');
    expect(uniqueAttachmentName('report.txt', used)).toBe('report-2.txt');
    expect(uniqueAttachmentName('REPORT.TXT', used)).toBe('REPORT-3.TXT');

    // Exact 10 files and exact 20 MiB pass; 11 files and 20 MiB + 1 fail.
    const tenFiles = Array.from({ length: MAX_ATTACHMENTS }, (_, i) => ({ name: `f${i}.bin`, size: MAX_ATTACHMENT_BYTES }));
    expect(validateAttachmentManifest(tenFiles)).toHaveLength(10);
    expect(() => validateAttachmentManifest([...tenFiles, { name: 'f10.bin', size: 1 }])).toThrow('maximum is 10');
    expect(() => validateAttachmentManifest([{ name: 'huge.bin', size: MAX_ATTACHMENT_BYTES + 1 }])).toThrow('20 MiB limit');
    expect(() => validateAttachmentManifest([])).toThrow('at least one attachment');
  });
});

describe('local isolated send --attach, byte integrity, duplicates, owner-inbox, 0.5 sender, and plain send preservation', () => {
  test('stores binary attachments in 0700/0600 private recipient dirs outside worktree, deduplicates names, preserves plain send, owner-inbox, and 0.5 identity', async () => {
    const fx = makeDaemon({ machineName: 'local', teams: ['alpha'], parents: PERSON_CHAIN });
    try {
      // 1. Plain send (no --attach) stays byte-for-byte unchanged.
      const plain = await runCli(['send', 'lead@alpha', 'plain hello', '--json'], fx.box.root, fx.env);
      expect(plain.code).toBe(0);
      const plainJson = JSON.parse(plain.stdout) as Record<string, unknown>;
      expect(Object.keys(plainJson).sort()).toEqual(['id', 'to', 'word']);
      expect(plainJson.to).toBe('lead@alpha');

      // 2. Prepare binary payload (with NULs & high bytes) + duplicate filename from two dirs + executable source file.
      const senderDir1 = join(fx.box.home, 'sender-1');
      const senderDir2 = join(fx.box.home, 'sender-2');
      mkdirSync(senderDir1, { recursive: true });
      mkdirSync(senderDir2, { recursive: true });

      const binaryData = Buffer.from([0x00, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0xff, 0xfe, 0x00, 0x42]);
      const binFile = join(senderDir1, 'image.png');
      writeFileSync(binFile, binaryData);

      const scriptData = Buffer.from('#!/bin/sh\necho SECRET_MARKER_NEVER_IN_LOGS\n');
      const dupFile1 = join(senderDir1, 'notes.sh');
      const dupFile2 = join(senderDir2, 'notes.sh');
      writeFileSync(dupFile1, scriptData);
      chmodSync(dupFile1, 0o755); // executable on sender; must be stored 0600 non-executable!
      writeFileSync(dupFile2, 'second notes copy\n');

      const res = await runCli([
        'send', 'lead@alpha', 'Please review these attachments',
        '--attach', binFile,
        '--attach', dupFile1,
        '--attach', dupFile2,
        '--owner-inbox',
        '--json',
      ], fx.box.root, fx.env);
      expect(res.code).toBe(0);
      const sent = JSON.parse(res.stdout) as { id: string; to: string; word: string; attachments: StoredAttachment[] };
      expect(sent.to).toBe('lead@alpha');
      expect(sent.attachments).toHaveLength(3);

      const seatRoot = seatAttachmentsDir(fx.place, 'alpha', 'lead');
      expect(sent.attachments.map((a) => a.name)).toEqual(['image.png', 'notes.sh', 'notes-2.sh']);

      // Verify paths live under recipient's private attachments dir (outside worktrees & repo root) with 0700 dirs & 0600 files.
      expect(statSync(fx.place.attachments).mode & 0o777).toBe(0o700);
      expect(statSync(join(fx.place.attachments, 'alpha')).mode & 0o777).toBe(0o700);
      expect(statSync(seatRoot).mode & 0o777).toBe(0o700);

      for (const att of sent.attachments) {
        expect(att.path.startsWith(`${seatRoot}/`)).toBe(true);
        expect(att.path.includes('/worktrees/')).toBe(false);
        expect(att.path.startsWith(join(fx.box.home, 'repo-alpha'))).toBe(false);
        expect(lstatSync(att.path).isFile()).toBe(true);
        expect(statSync(att.path).mode & 0o777).toBe(0o600); // non-executable, owner-only
        expect(statSync(join(att.path, '..')).mode & 0o777).toBe(0o700);
      }

      // Byte-for-byte integrity and SHA-256 verification.
      expect(readFileSync(sent.attachments[0]!.path)).toEqual(binaryData);
      expect(sent.attachments[0]!.sha256).toBe(createHash('sha256').update(binaryData).digest('hex'));
      expect(readFileSync(sent.attachments[1]!.path)).toEqual(scriptData);
      expect(readFileSync(sent.attachments[2]!.path, 'utf8')).toBe('second notes copy\n');

      // Delivered Post message carries absolute paths, owner-inbox kind/task, and NO file contents or sender dirs.
      const msg = fx.store.message(sent.id)!;
      expect(msg.kind).toBe('owner');
      expect(msg.task).toBe(1);
      expect(msg.text).toContain('Please review these attachments');
      for (const att of sent.attachments) expect(msg.text).toContain(att.path);
      expect(msg.text).not.toContain('SECRET_MARKER_NEVER_IN_LOGS');
      expect(msg.text).not.toContain('sender-1');

      // Events store contains ZERO file contents.
      const allEvents = JSON.stringify(fx.store.events({ after: 0 }));
      expect(allEvents).not.toContain('SECRET_MARKER_NEVER_IN_LOGS');

      // 3. Plain-text output prints word + Attachments list.
      const plainOut = await runCli(['send', 'lead@alpha', 'Text output check', '--attach', dupFile2], fx.box.root, fx.env);
      expect(plainOut.code).toBe(0);
      expect(plainOut.stdout).toContain('Attachments:');
      expect(plainOut.stdout).toContain('notes.sh (18 bytes): ');

      // 4. 0.5 legacy sender identity preserved on send --attach.
      const legacySent = await fx.api.attach(framedStream({
        version: 1,
        mode: 'send',
        seat: 'lead@alpha',
        text: 'from 0.5 sender',
        legacy: 'worker@legacy-team',
        cwd: fx.box.root,
        pid: 10,
        files: [{ name: 'patch.diff', size: 4 }],
      }, [Buffer.from('diff')]), new AbortController().signal) as { id: string; attachments: StoredAttachment[] };
      const legacyMsg = fx.store.message(legacySent.id)!;
      expect(legacyMsg.sender).toBe('worker@legacy-team (0.5)');
      expect(legacyMsg.text).toContain(legacySent.attachments[0]!.path);
    } finally {
      fx.cleanup();
    }
  }, 30_000);

  test('grants read-only sandbox access ONLY to the destination seat attachments folder', async () => {
    const fx = makeDaemon({ machineName: 'local', teams: ['alpha'], parents: PERSON_CHAIN });
    try {
      fx.config.addSeat(fx.config.team('alpha'), { name: 'builder', role: 'builder', lab: 'claude' });
      const team = fx.config.team('alpha');
      const leadRole = fx.config.role('cedar', 'lead');
      const builderRole = fx.config.role('cedar', 'builder');
      const leadAttachDir = seatAttachmentsDir(fx.place, 'alpha', 'lead');
      const builderAttachDir = seatAttachmentsDir(fx.place, 'alpha', 'builder');

      // Send attachment to lead@alpha only.
      const src = join(fx.box.home, 'spec.txt');
      writeFileSync(src, 'spec content\n');
      const res = await runCli(['send', 'lead@alpha', 'Read this spec', '--attach', src, '--json'], fx.box.root, fx.env);
      expect(res.code).toBe(0);
      expect(existsSync(leadAttachDir)).toBe(true);
      expect(existsSync(builderAttachDir)).toBe(false);

      // Verify adapter sandboxes receive leadAttachDir in read-only grants for lead, and NEVER for builder or in write.
      const makeLaunch = (role: typeof leadRole, read: string[], write: string[]) => ({
        recipe: { lab: 'claude', cli: 'claude', model: 'claude-opus-5-5', account: 'a' },
        role, bypass: false, cwd: team.root, read, write, promptFile: '/in', socket: fx.place.socket,
        conversation: { id: 'c1', resume: false },
      });

      const leadLaunch = makeLaunch(leadRole, [team.root, leadAttachDir], []);
      const builderLaunch = makeLaunch(builderRole, [team.root], [team.root]);

      const claudeLead = claude.argv(leadLaunch);
      expect(claudeLead.join(' ')).toContain(`Read(/${leadAttachDir}/**)`);
      expect(claudeLead.join(' ')).not.toContain(`Edit(/${leadAttachDir}/**)`);
      const claudeSettings = JSON.parse(claudeLead[claudeLead.indexOf('--settings') + 1]!) as { sandbox: { filesystem: { allowWrite: string[] } } };
      expect(claudeSettings.sandbox.filesystem.allowWrite).not.toContain(leadAttachDir);
      expect(claude.argv(builderLaunch).join(' ')).not.toContain(leadAttachDir);

      expect(grok.argv(leadLaunch).join(' ')).toContain(`Read(/${leadAttachDir}/**)`);
      expect(grok.argv(leadLaunch).join(' ')).not.toContain(`Edit(/${leadAttachDir}/**)`);
      expect(grok.argv(builderLaunch).join(' ')).not.toContain(leadAttachDir);

      expect(agy.argv(leadLaunch)).toContain(leadAttachDir);
      expect(agy.argv(builderLaunch)).not.toContain(leadAttachDir);

      expect(vibe.argv(leadLaunch)).toContain(leadAttachDir);
      expect(vibe.argv(builderLaunch)).not.toContain(leadAttachDir);

      const codexLead = codex.argv(leadLaunch).find((a) => a.startsWith('permissions.team.filesystem='))!;
      expect(codexLead).not.toContain(`${JSON.stringify(leadAttachDir)}="write"`);
    } finally {
      fx.cleanup();
    }
  }, 20_000);

  test('send --attach --wait combines attachment upload with replayable local send-wait subscription', async () => {
    const fx = makeDaemon({ machineName: 'local', teams: ['alpha'], parents: PERSON_CHAIN });
    try {
      const payloadFile = join(fx.box.home, 'wait-note.txt');
      writeFileSync(payloadFile, 'attached for wait test\n');

      // Start CLI `send --attach --wait --json` concurrently while completing the recipient turn.
      const pendingCli = runCli(
        ['send', 'lead@alpha', 'Please answer with attachment', '--attach', payloadFile, '--wait', '--json'],
        fx.box.root,
        fx.env,
      );

      const queued = await until('queued attachment message', () => {
        const list = fx.store.waiting('alpha', 'lead');
        return list.length > 0 ? list[0]! : null;
      });
      expect(queued.text).toContain('Please answer with attachment');
      expect(queued.text).toContain('wait-note.txt');

      const turn = fx.store.beginTurn({
        team: 'alpha', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a',
        brief: 'b', mark: 'wait-turn-mark', messages: [queued.id],
      });
      fx.store.endTurn(turn.id, { outcome: 'done', text: 'Reviewed attachment ok', tokens: 12, answered: true });

      const res = await pendingCli;
      expect(res.code).toBe(0);
      const result = JSON.parse(res.stdout) as { id: string; to: string; word: string; answer: string; attachments: StoredAttachment[] };
      expect(result.id).toBe(queued.id);
      expect(result.to).toBe('lead@alpha');
      expect(result.answer).toBe('Reviewed attachment ok');
      expect(result.attachments).toHaveLength(1);
      expect(readFileSync(result.attachments[0]!.path, 'utf8')).toBe('attached for wait test\n');
    } finally {
      fx.cleanup();
    }
  }, 20_000);
});

describe('remote send --attach over configured fake SSH, denials, boundaries, and partial-failure cleanup', () => {
  test('uploads attachments over configured fake SSH with asymmetric host config (no self-SSH on destination) without leaking local paths, then delivers via Post', async () => {
    // Asymmetric real-host config: destination `far` has NO self `ssh:` entry (only the sending host configures `machines.far.ssh`).
    const far = makeDaemon({
      machineName: 'far',
      teams: ['away'],
      securityCallers: 'on',
      parents: SSHD_CHAIN,
    });
    const local = makeDaemon({
      machineName: 'local',
      teams: ['alpha'],
      parents: PERSON_CHAIN,
      remoteMachines: {
        far: { ssh: 'me@far', team: '~/bin/far-team.sh' },
        down: { ssh: 'nobody@unreachable', team: 'team1' },
      },
      remoteTeams: { away: 'far', dead: 'down' },
      withFakeHub: true,
    });

    const prevPath = process.env.PATH;
    const prevHome = process.env.HOME;
    try {
      process.env.PATH = local.env.PATH;
      process.env.HOME = local.box.home;

      // Wire the far machine's configured `~/bin/far-team.sh` to invoke real `src/main.ts` against the far daemon.
      const farBin = join(local.box.home, 'far', 'me@far', 'bin');
      mkdirSync(farBin, { recursive: true });
      writeFileSync(
        join(farBin, 'far-team.sh'),
        `#!/bin/sh\nTEAM_HOME='${far.env.TEAM_HOME}' TALKYAI_HOME='${far.env.TALKYAI_HOME}' TEAM_MACHINE='far' exec '${process.execPath}' '${MAIN}' "$@"\n`,
        { mode: 0o755 },
      );

      const localSecretDir = join(local.box.home, 'local-private-folder');
      mkdirSync(localSecretDir, { recursive: true });
      const payload = Buffer.from([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02, 0x03, 0x41, 0x42]);
      const file1 = join(localSecretDir, 'dump.bin');
      writeFileSync(file1, payload);

      const res = await runCli([
        'send', 'lead@away', 'Remote inspect please',
        '--attach', file1,
        '--json',
      ], local.box.root, local.env);
      expect(res.code).toBe(0);
      const sent = JSON.parse(res.stdout) as { id: string; to: string; word: string; attachments: StoredAttachment[] };
      expect(sent.to).toBe('lead@away');
      expect(sent.word).toBe('on the way to far');
      expect(sent.attachments).toHaveLength(1);

      const farAttach = sent.attachments[0]!;
      const farSeatRoot = seatAttachmentsDir(far.place, 'away', 'lead');
      expect(farAttach.path.startsWith(`${farSeatRoot}/`)).toBe(true);
      expect(farAttach.path).not.toContain('local-private-folder');
      expect(readFileSync(farAttach.path)).toEqual(payload);
      expect(farAttach.sha256).toBe(createHash('sha256').update(payload).digest('hex'));
      expect(statSync(farAttach.path).mode & 0o777).toBe(0o600);
      expect(statSync(join(farAttach.path, '..')).mode & 0o777).toBe(0o700);

      // SSH call used ONLY fixed `attach-receive lead@away` (no file bytes, no local host paths in argv).
      const sshLog = readFileSync(join(local.box.home, 'ssh-calls.log'), 'utf8');
      expect(sshLog).toContain("'--from' 'person' 'attach-receive' 'lead@away'");
      expect(sshLog).not.toContain('local-private-folder');
      expect(sshLog).not.toContain('dump.bin');

      // Post carried the far destination absolute path, zero local paths, zero file contents.
      expect(local.hubSent).toHaveLength(1);
      expect(local.hubSent[0]!.to).toBe('lead@away');
      expect(local.hubSent[0]!.text).toContain(farAttach.path);
      expect(local.hubSent[0]!.text).not.toContain('local-private-folder');

      // Unreachable SSH host fails cleanly and does NOT send a Post message.
      const down = await runCli(['send', 'lead@dead', 'Unreachable test', '--attach', file1], local.box.root, local.env);
      expect(down.code).toBe(1);
      expect(down.stderr).toContain('Connection refused');
      expect(local.hubSent).toHaveLength(1);

      // Without TalkyAI hub (`Post.carried === false`), remote attach refuses BEFORE running SSH (zero orphaned uploads).
      const noHub = makeDaemon({
        machineName: 'local',
        teams: ['alpha'],
        parents: PERSON_CHAIN,
        remoteMachines: { far: { ssh: 'me@far', team: '~/bin/far-team.sh' } },
        remoteTeams: { away: 'far' },
        withFakeHub: false,
      });
      try {
        const beforeCount = readdirSync(farSeatRoot).length;
        const blocked = await runCli(['send', 'lead@away', 'No hub test', '--attach', file1], noHub.box.root, noHub.env);
        expect(blocked.code).toBe(1);
        expect(blocked.stderr).toContain('only TalkyAI carries messages between machines');
        expect(readdirSync(farSeatRoot).length).toBe(beforeCount);
      } finally {
        noHub.cleanup();
      }
    } finally {
      if (prevPath === undefined) delete process.env.PATH;
      else process.env.PATH = prevPath;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      local.cleanup();
      far.cleanup();
    }
  }, 30_000);

  test('enforces symlinks, non-regular files, size/count limits, caller/client/second-hop/recipient denials, and cleans up partial failures', async () => {
    const fx = makeDaemon({
      machineName: 'local',
      teams: ['alpha', 'beta'],
      securityCallers: 'on',
      parents: PERSON_CHAIN,
      remoteMachines: { far: { ssh: 'me@far', team: 'team1' } },
      remoteTeams: { away: 'far' },
      extraEntity: { name: 'outsider', team: 'ext' },
      withFakeHub: true,
    });
    try {
      const workDir = join(fx.box.home, 'inputs');
      mkdirSync(workDir, { recursive: true });
      const okFile = join(workDir, 'ok.txt');
      writeFileSync(okFile, 'ok\n');

      // 1. Symlink, directory, missing file, >10 files, and >20 MiB file are all refused on CLI as sender.
      const linkFile = join(workDir, 'link.txt');
      symlinkSync(okFile, linkFile);
      const subDir = join(workDir, 'subdir');
      mkdirSync(subDir);

      expect((await runCli(['send', 'lead@alpha', 'hi', '--attach', linkFile], fx.box.root, fx.env)).stderr)
        .toContain('symbolic link');
      expect((await runCli(['send', 'lead@alpha', 'hi', '--attach', subDir], fx.box.root, fx.env)).stderr)
        .toContain('not a regular file');
      expect((await runCli(['send', 'lead@alpha', 'hi', '--attach', join(workDir, 'missing.txt')], fx.box.root, fx.env)).stderr)
        .toContain('attachment not found');

      // 11 files refused.
      const elevenArgs = Array.from({ length: 11 }, () => ['--attach', okFile]).flat();
      expect((await runCli(['send', 'lead@alpha', 'hi', ...elevenArgs], fx.box.root, fx.env)).stderr)
        .toContain('maximum is 10');

      // Exact full 10 * 20 MiB (200 MiB) boundary through the real Unix socket succeeds without HTTP 413!
      const exact20m = join(workDir, 'exact20m.bin');
      writeFileSync(exact20m, '');
      truncateSync(exact20m, MAX_ATTACHMENT_BYTES);
      const tenMaxArgs = Array.from({ length: MAX_ATTACHMENTS }, () => ['--attach', exact20m]).flat();
      const fullBoundaryRes = await runCli(
        ['send', 'lead@alpha', 'full 10x20MiB boundary', ...tenMaxArgs, '--json'],
        fx.box.root,
        fx.env,
      );
      expect(fullBoundaryRes.code).toBe(0);
      const fullBoundaryJson = JSON.parse(fullBoundaryRes.stdout) as { attachments: StoredAttachment[] };
      expect(fullBoundaryJson.attachments).toHaveLength(MAX_ATTACHMENTS);
      for (const att of fullBoundaryJson.attachments) {
        expect(att.size).toBe(MAX_ATTACHMENT_BYTES);
        expect(statSync(att.path).size).toBe(MAX_ATTACHMENT_BYTES);
      }
      rmSync(join(fullBoundaryJson.attachments[0]!.path, '..'), { recursive: true, force: true });

      // Unrelated RPC endpoint (`POST /`) preserves the previous 128 MiB capacity while still rejecting >128 MiB (HTTP 413).
      expect(MAX_RPC_BODY_BYTES).toBe(128 * 1024 * 1024);
      const fakeOversizedReq = new globalThis.Request('http://team/', {
        method: 'POST',
        headers: { 'content-length': String(MAX_RPC_BODY_BYTES + 1) },
        body: '{}',
      });
      await expect(readBoundedJson(fakeOversizedReq, MAX_RPC_BODY_BYTES)).rejects.toThrow('request body exceeds');
      const smallRpc = await fetch('http://team/', {
        unix: fx.place.socket,
        method: 'POST',
        body: JSON.stringify({ command: 'daemon status', args: {}, cwd: fx.box.root, pid: 10 }),
      });
      expect(smallRpc.status).toBe(200);

      const overLimit = join(workDir, 'over20m.bin');
      writeFileSync(overLimit, '');
      truncateSync(overLimit, MAX_ATTACHMENT_BYTES + 1);
      expect((await runCli(['send', 'lead@alpha', 'hi', '--attach', overLimit], fx.box.root, fx.env)).stderr)
        .toContain('20 MiB limit');
      // Remove attachments dir before checking daemon denials create no directory.
      rmSync(fx.place.attachments, { recursive: true, force: true });

      // 2. Daemon-side denials happen BEFORE creating any attachment directory!
      fx.store.addClient({
        name: 'alpha-sender',
        entity: 'cedar',
        token: hash('alpha-token'),
        secret: 's',
        url: null,
        allow: ['send'],
        teams: ['alpha'],
      });
      fx.store.beginTurn({ team: 'ext', seat: 'lead', lab: 'claude', cli: 'claude', account: 'a', brief: 'b', mark: 'ext-mark', messages: [] });

      // Unknown recipient seat, reserved team@alpha, wrong-team client, client on remote, cross-entity seat without send.entities.
      for (const badHeader of [
        { version: 1, mode: 'send', seat: 'ghost@alpha', text: 'hi', cwd: fx.box.root, pid: 10, files: [{ name: 'a.txt', size: 2 }] },
        { version: 1, mode: 'send', seat: 'team@alpha', text: 'hi', cwd: fx.box.root, pid: 10, files: [{ name: 'a.txt', size: 2 }] },
        { version: 1, mode: 'send', seat: 'lead@beta', text: 'hi', cwd: fx.box.root, pid: 10, client: 'alpha-token', files: [{ name: 'a.txt', size: 2 }] },
        { version: 1, mode: 'send', seat: 'lead@away', text: 'hi', cwd: fx.box.root, pid: 10, client: 'alpha-token', files: [{ name: 'a.txt', size: 2 }] },
        { version: 1, mode: 'send', seat: 'lead@alpha', text: 'hi', cwd: fx.box.root, pid: 10, mark: 'ext-mark', files: [{ name: 'a.txt', size: 2 }] },
      ]) {
        await expect(fx.api.attach(framedStream(badHeader, [Buffer.from('hi')]), new AbortController().signal)).rejects.toThrow();
      }
      expect(existsSync(fx.place.attachments)).toBe(false);

      // Second hop refused (remote caller targeting remote away, and receive mode targeting non-local away).
      const sshdFx = makeDaemon({
        machineName: 'local',
        teams: ['alpha'],
        securityCallers: 'on',
        parents: SSHD_CHAIN,
        remoteMachines: { far: { ssh: 'me@far', team: 'team1' } },
        remoteTeams: { away: 'far' },
        withFakeHub: true,
      });
      try {
        await expect(sshdFx.api.attach(framedStream({
          version: 1, mode: 'send', seat: 'lead@away', text: 'hop', cwd: sshdFx.box.root, pid: 10, from: 'person',
          files: [{ name: 'a.txt', size: 2 }],
        }, [Buffer.from('hi')]), new AbortController().signal)).rejects.toThrow('not sent on to another machine');
        await expect(sshdFx.api.attach(framedStream({
          version: 1, mode: 'receive', seat: 'lead@away', cwd: sshdFx.box.root, pid: 10, from: 'person',
          files: [{ name: 'a.txt', size: 2 }],
        }, [Buffer.from('hi')]), new AbortController().signal)).rejects.toThrow('not sent on to another machine');
      } finally {
        sshdFx.cleanup();
      }

      // Receive mode bypass checks (even with security.callers: 'off'!):
      // raw local person, raw client, raw seat, and forged --from without sshd are ALL refused!
      const openHost = makeDaemon({
        machineName: 'local',
        teams: ['alpha'],
        securityCallers: 'off',
        parents: PERSON_CHAIN,
      });
      try {
        for (const bypassHeader of [
          { version: 1, mode: 'receive', seat: 'lead@alpha', cwd: openHost.box.root, pid: 10, files: [{ name: 'a.txt', size: 2 }] },
          { version: 1, mode: 'receive', seat: 'lead@alpha', cwd: openHost.box.root, pid: 10, from: 'person', files: [{ name: 'a.txt', size: 2 }] },
          { version: 1, mode: 'receive', seat: 'lead@alpha', cwd: openHost.box.root, pid: 10, from: 'person', client: 'any-token', files: [{ name: 'a.txt', size: 2 }] },
          { version: 1, mode: 'receive', seat: 'lead@alpha', cwd: openHost.box.root, pid: 10, from: 'person', mark: 'any-mark', files: [{ name: 'a.txt', size: 2 }] },
        ]) {
          await expect(openHost.api.attach(framedStream(bypassHeader, [Buffer.from('hi')]), new AbortController().signal)).rejects.toThrow('refused:');
        }
        expect(existsSync(openHost.place.attachments)).toBe(false);
      } finally {
        openHost.cleanup();
      }

      // Asymmetric destination host (no self-SSH) accepts verified sshd caller for exact local seat, refuses unknown seat.
      const asymFar = makeDaemon({
        machineName: 'far',
        teams: ['away'],
        securityCallers: 'off',
        parents: SSHD_CHAIN,
      });
      try {
        const okRecv = await asymFar.api.attach(framedStream({
          version: 1, mode: 'receive', seat: 'lead@away', cwd: asymFar.box.root, pid: 10, from: 'person',
          files: [{ name: 'asym.txt', size: 4 }],
        }, [Buffer.from('asym')]), new AbortController().signal) as { attachments: StoredAttachment[] };
        expect(okRecv.attachments).toHaveLength(1);
        expect(readFileSync(okRecv.attachments[0]!.path, 'utf8')).toBe('asym');

        await expect(asymFar.api.attach(framedStream({
          version: 1, mode: 'receive', seat: 'missing@away', cwd: asymFar.box.root, pid: 10, from: 'person',
          files: [{ name: 'a.txt', size: 2 }],
        }, [Buffer.from('hi')]), new AbortController().signal)).rejects.toThrow('away has no seat "missing"');
      } finally {
        asymFar.cleanup();
      }

      // Forged --from directly against strict far receiver (without sshd) is refused before persisting.
      const strictNoSshd = makeDaemon({
        machineName: 'far',
        teams: ['away'],
        securityCallers: 'on',
        parents: () => [{ pid: 9, ppid: 1, start: '1', names: ['cron'], terminal: false }],
      });
      try {
        await expect(strictNoSshd.api.attach(framedStream({
          version: 1, mode: 'receive', seat: 'lead@away', cwd: strictNoSshd.box.root, pid: 9, from: 'person',
          files: [{ name: 'a.txt', size: 2 }],
        }, [Buffer.from('hi')]), new AbortController().signal)).rejects.toThrow('--from is only for a command that came in by ssh');
        expect(existsSync(strictNoSshd.place.attachments)).toBe(false);
      } finally {
        strictNoSshd.cleanup();
      }

      // 3. Partial failure cleanup: truncated second file leaves ZERO leftover batch directories!
      await expect(fx.api.attach(framedStream({
        version: 1, mode: 'send', seat: 'lead@alpha', text: 'truncated', cwd: fx.box.root, pid: 10,
        files: [{ name: 'first.txt', size: 5 }, { name: 'second.txt', size: 10 }],
      }, [Buffer.from('12345'), Buffer.from('short')]), new AbortController().signal)).rejects.toThrow('truncated');
      const leadDir = seatAttachmentsDir(fx.place, 'alpha', 'lead');
      expect(readdirSync(leadDir)).toEqual([]);

      // Trailing extra bytes beyond declared size -> rejected AND batch directory cleaned up!
      await expect(fx.api.attach(framedStream({
        version: 1, mode: 'send', seat: 'lead@alpha', text: 'trailing', cwd: fx.box.root, pid: 10,
        files: [{ name: 'exact.txt', size: 3 }],
      }, [Buffer.from('123EXTRA')]), new AbortController().signal)).rejects.toThrow('unexpected trailing bytes');
      expect(readdirSync(leadDir)).toEqual([]);

      // Post.send failure after local persist -> cleans up persisted batch directory cleanly!
      const failingPost = makeDaemon({
        machineName: 'local',
        teams: ['alpha'],
        parents: PERSON_CHAIN,
        withFakeHub: true,
        hubFailSend: true,
      });
      try {
        await expect(failingPost.api.attach(framedStream({
          version: 1, mode: 'send', seat: 'lead@alpha', text: 'post fails', cwd: failingPost.box.root, pid: 10,
          files: [{ name: 'a.txt', size: 3 }],
        }, [Buffer.from('abc')]), new AbortController().signal)).rejects.toThrow('simulated hub failure');
        expect(readdirSync(seatAttachmentsDir(failingPost.place, 'alpha', 'lead'))).toEqual([]);
      } finally {
        failingPost.cleanup();
      }

      // Symlinked recipient attachments dir is refused!
      const symTarget = join(fx.box.home, 'outside-target');
      mkdirSync(symTarget);
      mkdirSync(join(fx.place.attachments, 'beta'), { recursive: true, mode: 0o700 });
      symlinkSync(symTarget, join(fx.place.attachments, 'beta', 'lead'));
      await expect(fx.api.attach(framedStream({
        version: 1, mode: 'send', seat: 'lead@beta', text: 'symlink dir', cwd: fx.box.root, pid: 10,
        files: [{ name: 'a.txt', size: 2 }],
      }, [Buffer.from('hi')]), new AbortController().signal)).rejects.toThrow('not a real directory');
      expect(readdirSync(symTarget)).toEqual([]);
    } finally {
      fx.cleanup();
    }
  }, 30_000);
});
