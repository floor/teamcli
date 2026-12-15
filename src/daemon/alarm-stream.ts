import type { AlarmStreamsStatus, AlarmStreamSourceStatus } from './alarm-stream-status.ts';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { watch, type FSWatcher } from 'node:fs';
import { basename } from 'node:path';
import { fileURLToPath } from 'node:url';
import { configuredMachines } from '../commands/alarms.ts';
import { deliverAlarm, pinAlarmSource } from '../alarms/deliver.ts';
import { readAlarmPin } from '../alarms/pin.ts';
import { isSignedAlarm } from '../alarms/outbox.ts';
import { isSignedMainMessage } from '../remote-main/outbox.ts';
import { mainPullIdentity, receiveMainExport, type MainExportDocument } from '../remote-main/pull.ts';
import type { MainFollowSelector } from '../remote-main/follow.ts';
import { readRemoteTeamStatuses } from '../remote-main/route.ts';
import { readAlarmFrames, writeAlarmFrame } from '../alarms/protocol.ts';
import { entitiesPath } from '../entities.ts';
import { teamsFile } from '../registry/teams.ts';
import { shellWord } from '../remote-main/route.ts';
import { machineConfigDir } from './paths.ts';
import { hostedCommit } from '../host/request-scope.ts';
import { ALARM_PULL_EVERY_MS } from './alarm-pull.ts';

/** Push-hop design: reconnect from 1 s to 60 s; up to 25% positive jitter prevents a
 * synchronized reconnect burst. Reset only after the source's caught-up boundary. */
const FIRST_WAIT_MS = 1_000;
const LAST_WAIT_MS = 60_000;
const JITTER = 0.25; // Decision: preserve the design's ceiling while staggering reconnects.
const HELLO_MS = 30_000; // Existing alarm export's 30 s allowance: hello, then progress until caught-up.
const LEGACY_CALL_MS = 120_000; // Existing realAlarmPull child deadline.
const LEGACY_LAST_WAIT_MS = 5 * 60_000; // Existing pull retry ceiling.

export function alarmFollowArgv(target: string, args: readonly string[] = []): string[] {
  // Source: local ssh_config(5): BatchMode disables prompts; StrictHostKeyChecking refuses
  // unknown/changed keys. The design selects encrypted-channel keepalive 15 s, count 2.
  return ['-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=10',
    '-o', 'ServerAliveInterval=15', '-o', 'ServerAliveCountMax=2', '--', target,
    `PATH="$HOME/.local/node/bin:$HOME/.bun/bin:$HOME/.local/bin:$PATH" team alarms follow${args.map(word => ` ${shellWord(word)}`).join('')}`];
}

type Source = ReturnType<typeof configuredMachines>[number] & { main: MainFollowSelector[] };
type Slot = { source: Source; stopped: boolean; legacy: boolean; delay: number;
  status: AlarmStreamSourceStatus; lastDrop: string | null; child: ChildProcessWithoutNullStreams | null; timer: ReturnType<typeof setTimeout> | null; closed: Promise<void> };

export function startAlarmStreams(input: { home: string; now?: () => Date; log: (line: string) => void }): { stop(): Promise<void>; status(): AlarmStreamsStatus } {
  const { home, log } = input;
  const now = input.now ?? (() => new Date());
  const slots = new Map<string, Slot>();
  const refused = new Set<string>();
  let configurationError: string | null = null;
  const history = new Map<string, AlarmStreamSourceStatus>();
  let watcher: FSWatcher | null = null;
  let stopped = false;
  let refreshRun: Promise<void> | null = null;
  let configRetry: ReturnType<typeof setTimeout> | null = null;
  let configWait = FIRST_WAIT_MS;
  let dirty = false;
  const configured = (problem?: (why: string) => void): Source[] => configuredMachines(home, now(), problem).map(source => ({ ...source,
    main: source.entities.flatMap(entity => { const identity = mainPullIdentity(home, entity); return identity === null ? [] : [identity]; }),
  }));
  const sayOnce = (key: string, line: string) => { if (!refused.has(key)) { refused.add(key); log(line); } };
  const schedule = (slot: Slot, ms: number) => {
    if (stopped || slot.stopped) return;
    slot.timer = setTimeout(() => launch(slot), ms);
    slot.timer.unref();
  };
  const retire = async (slot: Slot) => {
    slot.stopped = true;
    if (slot.timer !== null) clearTimeout(slot.timer);
    // Only this supervisor's own child. Join close before any replacement is started, as
    // the shared asynchronous child runner does: a retired source never overlaps its successor.
    slot.child?.kill('SIGKILL');
    await slot.closed;
  };
  const launch = (slot: Slot): void => {
    if (stopped || slot.stopped || slot.child !== null) return;
    slot.status.state = slot.legacy ? 'fallback-pull' : 'connecting';
    let child: ChildProcessWithoutNullStreams;
    hostedCommit('node:child_process.spawn');
    try {
      const cli = fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? '../cli.ts' : '../cli.js', import.meta.url));
      child = slot.legacy
        ? spawn(process.execPath, [cli, 'alarms', 'pull', '--node', slot.source.node, '--from', slot.source.target], { env: { ...process.env, HOME: home }, stdio: 'pipe' })
        : spawn('ssh', alarmFollowArgv(slot.source.target, slot.source.main.length === 0 ? []
          : ['--main', Buffer.from(JSON.stringify(slot.source.main)).toString('base64url')]), { stdio: 'pipe' });
    } catch (error) {
      slot.status.state = slot.legacy ? 'fallback-pull' : 'backoff';
      slot.status.lastError = String(error);
      if (slot.lastDrop !== slot.status.lastError) log(`alarm source ${slot.source.node}: connection failed: ${slot.status.lastError}`);
      slot.lastDrop = slot.status.lastError;
      const delay = slot.delay;
      slot.delay = Math.min(LAST_WAIT_MS, slot.delay * 2);
      schedule(slot, delay); return;
    }
    slot.child = child;
    let hello: Extract<ReturnType<typeof pinAlarmSource>, { ok: true }> | null = null;
    let pem: string | null = null;
    let caughtUp = false;
    let stderr = '';
    let release!: () => void;
    slot.closed = new Promise(resolve => { release = resolve; });
    let failure: string | null = null;
    let deliveryError: string | null = null;
    let refusedStream = false;
    let deadline: ReturnType<typeof setTimeout>;
    const armDeadline = () => {
      clearTimeout(deadline);
      deadline = setTimeout(() => {
        failure = slot.legacy ? 'the pull backstop timed out' : 'the stream did not reach caught-up before its frame deadline';
        child.kill('SIGKILL');
      }, slot.legacy ? LEGACY_CALL_MS : HELLO_MS);
      deadline.unref();
    };
    armDeadline();
    child.stdin.on('error', error => { failure = error.message; child.kill('SIGKILL'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr = (stderr + chunk.toString('utf8')).slice(-400); });
    child.once('error', error => { failure = error.message; }); // Close still joins the receiver before retrying.
    const receiving = slot.legacy ? (async () => { for await (const _chunk of child.stdout) { /* bounded: no captured pull output */ } })()
      : readAlarmFrames(child.stdout, async raw => {
        if (stopped || slot.stopped) return;
        slot.status.lastFrameAt = now().toISOString();
        // Catch-up may contain many records: require progress, not completion in one export allowance.
        if (!caughtUp) armDeadline();
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('invalid stream frame');
        const frame = raw as Record<string, unknown>;
        const current = configured().find(source => source.node === slot.source.node);
        if (current === undefined || JSON.stringify(current) !== JSON.stringify(slot.source)) {
          refresh(); throw new Error('the alarm source configuration changed');
        }
        if (frame.v !== 1) throw new Error('unsupported stream version');
        if (hello === null) {
          if (frame.type !== 'hello' || typeof frame.machine !== 'string' || typeof frame.public_key !== 'string') throw new Error('missing stream hello');
          const pinned = pinAlarmSource(home, slot.source.node, frame.public_key, now());
          if (!pinned.ok) throw new Error(pinned.error);
          hello = pinned; pem = frame.public_key;
          return;
        }
        if (readAlarmPin(home, slot.source.node)?.public_key.trim() !== pem?.trim()) throw new Error('the source pin changed');
        if (frame.type === 'caught-up') {
          if (!caughtUp) {
            caughtUp = true; clearTimeout(deadline); slot.delay = FIRST_WAIT_MS;
            slot.status.state = 'connected'; slot.status.connectedSince = now().toISOString();
            slot.status.lastError = deliveryError; slot.lastDrop = null;
            log(`alarm source ${slot.source.node}: connected (hello verified, caught-up)`);
          }
          return;
        }
        if (frame.type === 'acked') {
          if (!Number.isInteger(frame.count) || Number(frame.count) < 0) throw new Error('invalid ack result');
          return;
        }
        if (frame.type === 'main-state' || frame.type === 'main-message') {
          if (typeof frame.entity !== 'string' || !slot.source.main.some(selector => selector.entity === frame.entity)) throw new Error('unrequested main-outbox entity');
          let doc: MainExportDocument;
          if (frame.type === 'main-state') {
            if (frame.document === null || typeof frame.document !== 'object' || Array.isArray(frame.document)) throw new Error('invalid main-outbox metadata');
            doc = frame.document as MainExportDocument;
            if (!Array.isArray(doc.messages) || doc.messages.length !== 0
              || (doc.allowed === true && doc.public_key !== pem)) throw new Error('invalid main-outbox metadata');
            // Routing snapshots do not pretend to be fresh status measurements. Retain the
            // old per-team reading timestamps until the read-only status path refreshes them.
            if (doc.team_statuses === undefined) doc = { ...doc, team_statuses: readRemoteTeamStatuses(home, slot.source.node, frame.entity) ?? undefined };
          } else doc = { allowed: true, public_key: pem, messages: [frame.message] };
          const accepted = receiveMainExport({ home, node: slot.source.node, entity: frame.entity, doc, via: 'stream',
            pin: { read: () => readAlarmPin(home, slot.source.node)?.public_key ?? null, make: () => false } });
          slot.status.mainMessagesDelivered += accepted.result.imported;
          const importErrors = [...accepted.result.refused, ...(accepted.result.error ? [accepted.result.error] : []),
            ...(accepted.result.allowed === false ? [`main-outbox export for entity ${frame.entity} was not admitted by the source`] : [])];
          if (importErrors.length > 0) slot.status.lastError = deliveryError = importErrors.join('; ');
          for (const reason of importErrors) {
            const id = isSignedMainMessage(frame.message) ? frame.message.payload.id : `${frame.entity}:${reason}`;
            sayOnce(`${slot.source.node}:main:${id}`, `main outbox source ${slot.source.node}: ${reason}`);
          }
          if (accepted.taken.length > 0) await writeAlarmFrame(child.stdin, { type: 'ack', stream: 'main', entity: frame.entity, ids: accepted.taken });
          return;
        }
        if (frame.type !== 'alarm') throw new Error('unknown alarm stream frame');
        const delivered = deliverAlarm({ home, node: slot.source.node, key: hello.key, raw: frame.alarm, via: 'stream' });
        if (!delivered.ok) {
          slot.status.lastError = deliveryError = delivered.reason;
          const id = isSignedAlarm(frame.alarm) ? frame.alarm.payload.id : createHash('sha256').update(JSON.stringify(frame.alarm) ?? '').digest('hex');
          sayOnce(`${slot.source.node}:${id}`, `alarm source ${slot.source.node}: ${delivered.reason}`); return;
        }
        if (!delivered.existing) slot.status.alarmsDelivered += 1;
        await writeAlarmFrame(child.stdin, { type: 'ack', ids: [delivered.id] });
      });
    void receiving.catch(error => { failure = String(error); refusedStream = true; child.kill('SIGKILL'); });
    child.once('close', (code) => {
      clearTimeout(deadline);
      // Reap AND finish the last delivery before replacing this source's receiver.
      void receiving.catch(() => {}).then(() => {
        slot.child = null; release();
        if (stopped || slot.stopped) return;
        // ssh(1): returns the remote command's status, or 255 on transport failure. Only an
        // exit 2 before hello means an older command; a malformed live stream is not fallback.
        if (!slot.legacy && code === 2 && hello === null) {
          slot.legacy = true; slot.delay = ALARM_PULL_EVERY_MS;
          slot.status.state = 'fallback-pull'; slot.status.connectedSince = null;
          slot.status.lastError = 'follow is unavailable (source exited 2 before hello)';
          log(`alarm source ${slot.source.node}: follow is unavailable; using the existing pull backstop`);
          schedule(slot, 0); return;
        }
        if (slot.legacy) {
          slot.delay = code === 0 ? ALARM_PULL_EVERY_MS : Math.min(LEGACY_LAST_WAIT_MS, slot.delay * 2);
          slot.status.state = 'fallback-pull';
          slot.status.lastError = code === 0 ? null : failure ?? `the pull backstop exited ${String(code)}${stderr.trim() ? `: ${stderr.trim()}` : ''}`;
          if (code !== 0 && slot.lastDrop !== slot.status.lastError) log(`alarm source ${slot.source.node}: ${slot.status.lastError}`);
          slot.lastDrop = slot.status.lastError;
          schedule(slot, slot.delay); return;
        }
        const why = failure ?? `the stream exited ${String(code)}${stderr.trim() ? `: ${stderr.trim()}` : ''}`;
        slot.status.state = refusedStream ? 'refused' : 'backoff';
        slot.status.connectedSince = null; slot.status.lastError = why;
        // Log a drop once, and suppress identical failed reconnects until a connection succeeds.
        if (caughtUp || slot.lastDrop !== why) log(`alarm source ${slot.source.node}: ${refusedStream ? 'stream refused' : 'disconnected'}: ${why}`);
        slot.lastDrop = why;
        const delay = slot.delay;
        slot.delay = caughtUp ? FIRST_WAIT_MS : Math.min(LAST_WAIT_MS, slot.delay * 2);
        schedule(slot, Math.min(LAST_WAIT_MS, delay * (1 + Math.random() * JITTER)));
      });
    });
  };
  const refresh = (): void => {
    if (stopped) return;
    if (refreshRun !== null) { dirty = true; return; }
    refreshRun = (async () => {
      const problems: string[] = [];
      if (watcher === null) {
        // A missing change feed must not prevent readable source policies from starting slots.
        try {
          const current = watch(machineConfigDir(home), (_event, file) => {
            if (file === null || String(file) === basename(entitiesPath(home)) || String(file) === basename(teamsFile(home))) refresh();
          });
          watcher = current;
          current.on('error', error => {
            if (watcher !== current) return;
            current.close(); watcher = null;
            configurationError = `the configuration change feed stopped: ${String(error)}`;
            sayOnce('configuration-feed', 'the alarm-source configuration change feed stopped; reconnecting');
            refresh();
          });
          current.unref();
        } catch (error) { problems.push(`the configuration change feed could not start: ${String(error)}`); }
      }
      do {
        dirty = false;
        const sources = configured(why => problems.push(why));
        for (const [node, slot] of slots) {
          const next = sources.find(source => source.node === node);
          if (next !== undefined && JSON.stringify(next) === JSON.stringify(slot.source)) continue;
          await retire(slot); slots.delete(node);
        }
        if (stopped) return;
        for (const source of sources) if (!slots.has(source.node)) {
          const status: AlarmStreamSourceStatus = { node: source.node, state: 'connecting', connectedSince: null,
            lastFrameAt: history.get(source.node)?.lastFrameAt ?? null,
            alarmsDelivered: history.get(source.node)?.alarmsDelivered ?? 0,
            mainMessagesDelivered: history.get(source.node)?.mainMessagesDelivered ?? 0, lastError: null };
          history.set(source.node, status);
          const slot: Slot = { source, status, lastDrop: null, stopped: false, legacy: false, delay: FIRST_WAIT_MS, child: null, timer: null, closed: Promise.resolve() };
          slots.set(source.node, slot); launch(slot);
        }
      } while (dirty && !stopped);
      configurationError = problems.length === 0 ? null : [...new Set(problems)].join('; ');
      if (configurationError !== null) sayOnce(configurationError, `alarm sources: ${configurationError}`);
      if (watcher === null) retryConfig();
      else configWait = FIRST_WAIT_MS;
    })().catch(error => {
      configurationError = `alarm sources could not be refreshed: ${String(error)}`;
      sayOnce(configurationError, configurationError);
      retryConfig();
    })
      .finally(() => { refreshRun = null; if (dirty) refresh(); });
  };
  const retryConfig = (): void => {
    if (stopped) return;
    if (configRetry !== null) clearTimeout(configRetry);
    configRetry = setTimeout(refresh, configWait); configRetry.unref();
    configWait = Math.min(LAST_WAIT_MS, configWait * 2);
  };
  refresh(); // Watch first, but a failed watcher does not disable current readable policies.
  return { status: () => ({ configurationError, sources: [...slots.values()].map(slot => ({ ...slot.status })) }), async stop() { stopped = true; watcher?.close(); if (configRetry !== null) clearTimeout(configRetry); await refreshRun; await Promise.all([...slots.values()].map(retire)); } };
}
