import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_CONSOLE_HOST,
  DEFAULT_CONSOLE_PORT,
  parsePort,
  resolveStandaloneCli,
  resolveVaultsRootEnv,
  type ConsoleServerHandle,
  type ConsoleServerOptions,
} from "../runtime.ts";
import { ATTACH_MAX_BYTES, ATTACH_MAX_FILES, stageAttachments } from "./attachments.ts";
import {
  applyAlarmStateEvent,
  buildAttentionSnapshot,
  createAlarmState,
  type AlarmState,
} from "./attention.ts";
import { InboxRefresher, MAX_INBOX_CONCURRENCY, OWNER_INBOX_MAX_AGE_MS } from "./inbox.ts";
import { LiveHub, type FeedSpec } from "./live.ts";
import { LogSnapshotStore, sendSeatMessage, StatusRefresher } from "./status.ts";
import {
  alarmEventsArgv,
  eventsArgv,
  liveEventsArgv,
  liveLogArgv,
  logArgv,
  logSnapshotArgv,
  modelListArgv,
  modelSetArgv,
  parseEventLine,
  parseModelList,
  parseRemoteTeams,
  usageArgv,
  type StatusWarning,
} from "./team1.ts";
import { parseUsageAccounts } from "./usage.ts";
import { listVaults, readVaultNote, readVaultTree, searchVault, watchVault } from "./vault.ts";
import { EMPTY_FILES, EMPTY_WORKTREE, readTrackedFiles, readWorktree } from "./worktree.ts";

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "::1"]);
const SAFE_ASSET_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const REMOTE_MANUAL = "No live stream for remote teams yet · use Refresh";

class UpstreamError extends Error {
  code?: number;
  stderr?: string;
  constructor(message: string, details?: { code?: number; stderr?: string }) {
    super(message);
    if (details?.code !== undefined) this.code = details.code;
    if (details?.stderr !== undefined) this.stderr = details.stderr;
  }
}

const upstreamError = (error: unknown) =>
  error instanceof UpstreamError ? error : new UpstreamError(error instanceof Error ? error.message : String(error));

function defaultAssetsDir(): string {
  const bundled = fileURLToPath(new URL("./client", import.meta.url));
  if (existsSync(join(bundled, "index.html"))) return bundled;
  return fileURLToPath(new URL("../../dist/client", import.meta.url));
}

function isAllowedHostHeader(host: string, boundPort: number): boolean {
  return host === `127.0.0.1:${boundPort}` || host === `localhost:${boundPort}` || host === `[::1]:${boundPort}`;
}

function isAllowedOriginHeader(origin: string, boundPort: number): boolean {
  return (
    origin === `http://127.0.0.1:${boundPort}` ||
    origin === `http://localhost:${boundPort}` ||
    origin === `http://[::1]:${boundPort}`
  );
}

class LocalAlarmReader {
  private state: AlarmState = createAlarmState();
  private proc: ReturnType<typeof Bun.spawn> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private connected = false;
  private lastError: string | null = null;

  constructor(
    private readonly cliArgv: readonly string[],
    private readonly cliName: string,
    private readonly getLocalMachine: () => string,
  ) {}

  start() {
    if (this.stopped || this.proc) return;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn([...this.cliArgv, ...alarmEventsArgv(this.state.lastId)], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
    } catch (error) {
      this.connected = false;
      this.lastError = error instanceof Error ? error.message : String(error);
      this.scheduleRetry();
      return;
    }
    this.proc = proc;
    this.connected = true;
    this.lastError = null;
    let stderr = "";

    void (async () => {
      const decoder = new TextDecoder();
      for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
        stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-4096);
      }
    })().catch(() => {});

    void (async () => {
      let pending = "";
      const decoder = new TextDecoder();
      const handleLine = (text: string) => {
        const value = parseEventLine(text);
        if (!value) return;
        this.state = applyAlarmStateEvent(this.state, value, this.getLocalMachine());
      };
      try {
        for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
          pending += decoder.decode(chunk, { stream: true });
          let index: number;
          while ((index = pending.indexOf("\n")) !== -1) {
            handleLine(pending.slice(0, index).replace(/\r$/, ""));
            pending = pending.slice(index + 1);
          }
          if (pending.length > 262144) throw new Error(`${this.cliName} alarm events line is too large`);
        }
        pending += decoder.decode();
        if (pending) handleLine(pending);
        const code = await proc.exited;
        if (!this.stopped) {
          this.lastError = stderr.trim() || `${this.cliName} alarm stream ended (code ${code})`;
        }
      } catch (error) {
        if (!this.stopped) {
          this.lastError = error instanceof Error ? error.message : String(error);
        }
      } finally {
        if (this.proc === proc) this.proc = null;
        this.connected = false;
        try { proc.kill(); } catch {}
        if (!this.stopped) this.scheduleRetry();
      }
    })();
  }

  private scheduleRetry() {
    if (this.stopped || this.retryTimer) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.start();
    }, 5_000);
  }

  getOpenAlarms() {
    return this.state.openAlarms;
  }

  getState() {
    return { connected: this.connected, error: this.lastError };
  }

  stop() {
    this.stopped = true;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (this.proc) {
      try { this.proc.kill(); } catch {}
      this.proc = null;
    }
    this.connected = false;
  }
}

export function startConsole(options: ConsoleServerOptions = {}): ConsoleServerHandle {
  const hostname = options.hostname ?? DEFAULT_CONSOLE_HOST;
  if (!LOOPBACK_HOSTS.has(hostname)) {
    throw new Error(`console binds strictly to loopback, refusing hostname "${hostname}"`);
  }
  const port = options.port !== undefined
    ? parsePort(options.port, DEFAULT_CONSOLE_PORT)
    : parsePort(process.env.PORT, DEFAULT_CONSOLE_PORT);

  const cliArgv = options.cliArgv && options.cliArgv.length > 0
    ? [...options.cliArgv]
    : resolveStandaloneCli().cliArgv;
  const cliName = options.cliName ?? "team";
  const assetsDir = resolve(options.assetsDir ?? defaultAssetsDir());
  const remoteTeams = options.remoteTeams !== undefined
    ? [...options.remoteTeams]
    : parseRemoteTeams(process.env.CONSOLE_REMOTE_TEAMS);
  const vaultsRoot = options.vaultsRoot !== undefined
    ? (options.vaultsRoot ? resolve(options.vaultsRoot) : null)
    : resolveVaultsRootEnv(process.env.CONSOLE_VAULTS_ROOT);
  const remoteStreams = process.env.CONSOLE_REMOTE_STREAMS === "1";

  const activeStreams = new Set<() => void>();

  async function command(argv: string[], stdin?: string, timeoutMs = 15_000): Promise<string> {
    try {
      const proc = Bun.spawn([...cliArgv, ...argv], { stdin: "pipe", stdout: "pipe", stderr: "pipe" });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        proc.kill();
      }, timeoutMs);
      try {
        const output = Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        if (stdin !== undefined) await proc.stdin.write(stdin);
        await proc.stdin.end();
        const [stdout, stderr, code] = await output;
        if (timedOut) throw new Error(`${cliName} timed out after ${Math.round(timeoutMs / 1000)}s`);
        if (code !== 0) {
          const errText = stderr.trim();
          throw new UpstreamError(
            errText ? `exit ${code}: ${errText}` : `${cliName} exited with code ${code}`,
            { code, stderr: errText || undefined },
          );
        }
        return stdout;
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      throw upstreamError(error);
    }
  }

  async function readCommand<T>(argv: string[], parse: (stdout: string) => T): Promise<T> {
    try {
      return parse(await command(argv));
    } catch (error) {
      throw upstreamError(error);
    }
  }

  const statusRefresher = new StatusRefresher(argv => command(argv), remoteTeams);
  const inboxRefresher = new InboxRefresher(argv => command(argv), MAX_INBOX_CONCURRENCY);
  const logSnapshots = new LogSnapshotStore(argv => command(argv));
  const localMachine = () => statusRefresher.getLatest()?.localMachine ?? "local";
  const alarmReader = new LocalAlarmReader(cliArgv, cliName, localMachine);
  alarmReader.start();

  const liveHub = new LiveHub(argv => {
    const proc = Bun.spawn([...cliArgv, ...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
    return {
      stdout: proc.stdout as ReadableStream<Uint8Array>,
      stderr: proc.stderr as ReadableStream<Uint8Array>,
      exited: proc.exited,
      kill: () => proc.kill(),
    };
  });

  function liveFeedSpecs(chat: { team: string; seat: string } | null): FeedSpec[] {
    const specs: FeedSpec[] = [
      { key: "events:local", kind: "events", machine: "local", argv: after => liveEventsArgv(after) },
      ...remoteTeams.map((team): FeedSpec => ({
        key: "events:@" + team,
        kind: "events",
        machine: "remote",
        argv: after => liveEventsArgv(after, team),
        ...(remoteStreams ? {} : { disabledReason: REMOTE_MANUAL }),
      })),
    ];
    if (chat) {
      const remote = remoteTeams.includes(chat.team);
      specs.push({
        key: "log:" + chat.seat + "@" + chat.team,
        kind: "log",
        machine: remote ? "remote" : "local",
        argv: () => liveLogArgv(chat.team, chat.seat),
        ...(remote && !remoteStreams ? { disabledReason: REMOTE_MANUAL } : {}),
      });
    }
    return specs;
  }

  function vaultWatchResponse(vault: string, signal: AbortSignal): Response {
    const encoder = new TextEncoder();
    let closed = false;
    let unwatch: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const stop = () => {
      if (closed) return;
      closed = true;
      activeStreams.delete(stop);
      clearInterval(heartbeat);
      unwatch?.();
      signal.removeEventListener("abort", stop);
      try { controller.close(); } catch {}
    };
    const stream = new ReadableStream<Uint8Array>({
      start(target) {
        controller = target;
        activeStreams.add(stop);
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) { stop(); return; }
        controller.enqueue(encoder.encode(": connected\n\n"));
        heartbeat = setInterval(() => {
          if (!closed) controller.enqueue(encoder.encode(": keepalive\n\n"));
        }, 15_000);
        watchVault(vault, paths => {
          if (!closed) controller.enqueue(encoder.encode("event: change\ndata: " + JSON.stringify({ vault, paths }) + "\n\n"));
        }, vaultsRoot).then(cancel => {
          if (closed) cancel();
          else unwatch = cancel;
        }, error => {
          if (!closed) controller.enqueue(encoder.encode("event: failed\ndata: " + JSON.stringify({ message: String(error) }) + "\n\n"));
          stop();
        });
      },
      cancel: stop,
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
      },
    });
  }

  function follow(argv: string[], signal: AbortSignal, events: boolean): Response {
    const encoder = new TextEncoder();
    const proc = (() => {
      try {
        return Bun.spawn([...cliArgv, ...argv], { stdin: "ignore", stdout: "pipe", stderr: "pipe" });
      } catch (error) {
        throw upstreamError(error);
      }
    })();
    let closed = false;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let stderr = "";
    const stop = () => {
      if (closed) return;
      closed = true;
      activeStreams.delete(stop);
      clearInterval(heartbeat);
      signal.removeEventListener("abort", stop);
      proc.kill();
      try { controller.close(); } catch {}
    };
    const emit = (event: string, value: unknown) => {
      if (!closed) controller.enqueue(encoder.encode("event: " + event + "\ndata: " + JSON.stringify(value) + "\n\n"));
    };
    const stream = new ReadableStream<Uint8Array>({
      start(target) {
        controller = target;
        activeStreams.add(stop);
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) { stop(); return; }
        controller.enqueue(encoder.encode(": connected\n\n"));
        heartbeat = setInterval(() => {
          if (!closed) controller.enqueue(encoder.encode(": keepalive\n\n"));
        }, 15_000);
        void (async () => {
          const decoder = new TextDecoder();
          for await (const chunk of proc.stderr as ReadableStream<Uint8Array>) {
            stderr = (stderr + decoder.decode(chunk, { stream: true })).slice(-4096);
          }
        })().catch(() => {});
        void (async () => {
          let pending = "";
          const decoder = new TextDecoder();
          const line = (text: string) => {
            if (events) {
              const value = parseEventLine(text);
              if (value) emit("entry", value);
            } else {
              emit("line", text);
            }
          };
          try {
            for await (const chunk of proc.stdout as ReadableStream<Uint8Array>) {
              pending += decoder.decode(chunk, { stream: true });
              let index: number;
              while ((index = pending.indexOf("\n")) !== -1) {
                line(pending.slice(0, index).replace(/\r$/, ""));
                pending = pending.slice(index + 1);
              }
              if (pending.length > 262144) throw new Error(`${cliName} output line is too large`);
              if ((controller.desiredSize ?? 0) < -1024) throw new Error("Stream client is too slow");
            }
            pending += decoder.decode();
            if (pending) line(pending);
            const code = await proc.exited;
            if (!closed) emit("ended", { code, message: stderr.trim() || `${cliName} stream ended` });
          } catch (error) {
            if (!closed) emit("failed", { message: String(error) });
          } finally {
            stop();
          }
        })();
      },
      cancel: stop,
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
      },
    });
  }

  function liveResponse(signal: AbortSignal, chat: { team: string; seat: string } | null): Response {
    const encoder = new TextEncoder();
    let closed = false;
    let unsubscribe: (() => void) | null = null;
    let heartbeat: ReturnType<typeof setInterval> | undefined;
    let controller: ReadableStreamDefaultController<Uint8Array>;
    const stop = () => {
      if (closed) return;
      closed = true;
      activeStreams.delete(stop);
      clearInterval(heartbeat);
      signal.removeEventListener("abort", stop);
      unsubscribe?.();
      try { controller.close(); } catch {}
    };
    const send = (event: string, data: unknown) => {
      if (closed) return;
      if ((controller.desiredSize ?? 0) < -1024) { stop(); return; }
      controller.enqueue(encoder.encode("event: " + event + "\ndata: " + JSON.stringify(data) + "\n\n"));
    };
    let specs: FeedSpec[];
    try {
      specs = liveFeedSpecs(chat);
    } catch (error) {
      throw upstreamError(error);
    }
    const stream = new ReadableStream<Uint8Array>({
      start(target) {
        controller = target;
        activeStreams.add(stop);
        signal.addEventListener("abort", stop, { once: true });
        if (signal.aborted) { stop(); return; }
        controller.enqueue(encoder.encode(": connected\n\n"));
        // Keepalive ping lets the client detect a stalled connection without polling.
        heartbeat = setInterval(() => send("ping", { at: new Date().toISOString() }), 15_000);
        unsubscribe = liveHub.subscribe({ send }, specs);
      },
      cancel: stop,
    });
    return new Response(stream, {
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        "X-Accel-Buffering": "no",
      },
    });
  }

  let resolveClosed!: () => void;
  const closed = new Promise<void>(r => { resolveClosed = r; });

  const server = Bun.serve({
    hostname,
    port,
    idleTimeout: 0,
    // Up to 10 attachments of 20 MiB in a single multipart send.
    maxRequestBodySize: ATTACH_MAX_FILES * ATTACH_MAX_BYTES + 1024 * 1024,
    async fetch(request) {
      const url = new URL(request.url);
      const boundPort = server.port ?? port;
      if (!isAllowedHostHeader(url.host, boundPort)) {
        return new Response("Invalid host", { status: 403 });
      }
      if (request.headers.has("origin") && !isAllowedOriginHeader(request.headers.get("origin")!, boundPort)) {
        return new Response("Invalid origin", { status: 403 });
      }
      try {
        if (request.method === "GET") {
          if (url.pathname === "/api/attention") {
            const status = await statusRefresher.getStatus();
            const { ownerInbox, warnings: inboxWarnings } = await inboxRefresher.getOwnerInbox(
              status.seats,
              OWNER_INBOX_MAX_AGE_MS,
            );
            const ownerWarnings: StatusWarning[] = inboxWarnings
              .filter(w => w.address.startsWith("team@"))
              .map(w => ({
                source: w.address,
                machine: w.machine,
                team: w.team,
                message: "inbox " + w.address + ": " + w.message,
              }));
            const combinedStatus = ownerWarnings.length
              ? { ...status, warnings: [...status.warnings, ...ownerWarnings] }
              : status;
            return Response.json(
              buildAttentionSnapshot(
                combinedStatus,
                alarmReader.getOpenAlarms(),
                alarmReader.getState(),
                new Date(),
                { ownerInbox, localMachine: status.localMachine ?? "local" },
              ),
            );
          }
          if (url.pathname === "/api/inbox") {
            const status = await statusRefresher.getStatus();
            const inbox = await inboxRefresher.getInbox(status.seats);
            const missing = status.warnings.map(w => ({
              machine: w.machine,
              team: w.team ?? "Local teams",
              address: "status",
              message: w.message,
              code: null,
              stderr: null,
            }));
            return Response.json(
              { ...inbox, warnings: [...missing, ...inbox.warnings] },
              { headers: { "Cache-Control": "no-store" } },
            );
          }
          if (url.pathname === "/api/status") {
            return Response.json(await statusRefresher.getStatus());
          }
          if (url.pathname === "/api/worktree") {
            const team = url.searchParams.get("team") ?? "";
            const seat = url.searchParams.get("seat") ?? "";
            const status = await statusRefresher.getStatus();
            const row = status.seats.find(
              s => s.team === team && s.seat === seat && (s.local !== undefined ? s.local : !remoteTeams.includes(s.team)),
            );
            return Response.json(
              row?.folder ? await readWorktree(row.folder) : EMPTY_WORKTREE,
              { headers: { "Cache-Control": "no-store" } },
            );
          }
          if (url.pathname === "/api/files") {
            const team = url.searchParams.get("team") ?? "";
            const seat = url.searchParams.get("seat") ?? "";
            const status = await statusRefresher.getStatus();
            const row = status.seats.find(
              s => s.team === team && s.seat === seat && (s.local !== undefined ? s.local : !remoteTeams.includes(s.team)),
            );
            return Response.json(
              row?.folder ? await readTrackedFiles(row.folder) : EMPTY_FILES,
              { headers: { "Cache-Control": "no-store" } },
            );
          }
          if (url.pathname.startsWith("/api/vault")) {
            const vault = url.searchParams.get("vault") ?? "";
            const noStore = { headers: { "Cache-Control": "no-store" } };
            if (url.pathname === "/api/vaults") {
              return Response.json({ vaults: await listVaults(vaultsRoot) }, noStore);
            }
            if (url.pathname === "/api/vault/tree") {
              return Response.json(await readVaultTree(vault, vaultsRoot), noStore);
            }
            if (url.pathname === "/api/vault/note") {
              return Response.json(await readVaultNote(vault, url.searchParams.get("path") ?? "", vaultsRoot), noStore);
            }
            if (url.pathname === "/api/vault/search") {
              return Response.json({ hits: await searchVault(vault, url.searchParams.get("q") ?? "", 100, vaultsRoot) }, noStore);
            }
            if (url.pathname === "/api/vault/watch") {
              return vaultWatchResponse(vault, request.signal);
            }
          }
          if (url.pathname === "/api/usage") {
            return Response.json(await readCommand(usageArgv(), parseUsageAccounts));
          }
          if (url.pathname === "/api/events") {
            return follow(eventsArgv(), request.signal, true);
          }
          if (url.pathname === "/api/live") {
            const team = url.searchParams.get("team");
            const seat = url.searchParams.get("seat");
            return liveResponse(request.signal, team && seat ? { team, seat } : null);
          }
          if (url.pathname === "/api/log") {
            return follow(logArgv(url.searchParams.get("team") ?? "", url.searchParams.get("seat") ?? ""), request.signal, false);
          }
          if (url.pathname === "/api/log/snapshot") {
            const team = url.searchParams.get("team") ?? "";
            const seat = url.searchParams.get("seat") ?? "";
            logSnapshotArgv(team, seat);
            try {
              const fresh = url.searchParams.get("fresh") === "1";
              return Response.json(await logSnapshots.getSnapshot(team, seat, { fresh }));
            } catch (error) {
              throw upstreamError(error);
            }
          }
          if (url.pathname === "/api/model") {
            const team = url.searchParams.get("team") ?? "";
            const seat = url.searchParams.get("seat") ?? "";
            return Response.json(
              await readCommand(modelListArgv(team, seat), parseModelList),
              { headers: { "Cache-Control": "no-store" } },
            );
          }
          const assetName = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
          if (SAFE_ASSET_RE.test(assetName)) {
            const assetPath = join(assetsDir, assetName);
            const file = Bun.file(assetPath);
            if (await file.exists()) return new Response(file);
            if (assetName === "index.html" || assetName === "app.js" || assetName === "app.css") {
              return new Response("Build the console assets with `bun run build:console` first.", { status: 503 });
            }
          }
        }

        if (request.method === "POST" && url.pathname === "/api/model") {
          if (!request.headers.get("content-type")?.startsWith("application/json")) {
            return new Response("Expected JSON", { status: 415 });
          }
          const body = await request.text();
          if (body.length > 4096) return new Response("Request too large", { status: 413 });
          const { team, seat, model, effort } = JSON.parse(body);
          const stdout = await command(modelSetArgv(team, seat, model, effort ?? null));
          return Response.json({ message: stdout.trim() || "From the next turn: " + model + (effort ? " " + effort : "") });
        }

        if (
          request.method === "POST" &&
          url.pathname === "/api/send" &&
          request.headers.get("content-type")?.startsWith("multipart/form-data")
        ) {
          const length = Number(request.headers.get("content-length") ?? 0);
          if (length > ATTACH_MAX_FILES * ATTACH_MAX_BYTES + 1_048_576) {
            return new Response("Files too large", { status: 413 });
          }
          const form = await request.formData();
          const team = String(form.get("team") ?? "");
          const seat = String(form.get("seat") ?? "");
          const text = String(form.get("text") ?? "");
          if (text.length > 32768) return new Response("Message too large", { status: 413 });
          const files = form.getAll("files").filter((f): f is File => typeof f !== "string");
          const staged = await stageAttachments(
            files.map(file => ({ name: file.name, size: file.size, bytes: () => file.arrayBuffer() })),
          );
          try {
            return Response.json(
              await sendSeatMessage(
                (argv, stdin) => command(argv, stdin, 120_000),
                team,
                seat,
                text,
                { task: form.get("kind") === "task", attach: staged.paths },
              ),
            );
          } finally {
            await staged.cleanup();
          }
        }

        if (request.method === "POST" && url.pathname === "/api/send") {
          if (!request.headers.get("content-type")?.startsWith("application/json")) {
            return new Response("Expected JSON", { status: 415 });
          }
          const body = await request.text();
          if (body.length > 32768) return new Response("Message too large", { status: 413 });
          const { team, seat, text, kind } = JSON.parse(body);
          return Response.json(
            await sendSeatMessage((argv, stdin) => command(argv, stdin), team, seat, text, { task: kind === "task" }),
          );
        }

        return new Response("Not found", { status: 404 });
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: error instanceof UpstreamError ? 502 : 400 },
        );
      }
    },
  });

  const boundPort = server.port ?? port;
  let stopped = false;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    alarmReader.stop();
    liveHub.closeAll();
    for (const closeStream of [...activeStreams]) closeStream();
    activeStreams.clear();
    server.stop(true);
    resolveClosed();
  };

  return {
    url: `http://${hostname}:${boundPort}`,
    hostname,
    port: boundPort,
    closed,
    stop,
  };
}

if (import.meta.main) {
  const handle = startConsole();
  console.log(`TeamCLI console listening on ${handle.url}`);
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.on(sig, () => {
      handle.stop();
      process.exit(0);
    });
  }
}
