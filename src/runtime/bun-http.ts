// The HTTP subset used by the daemon, declared independently of Bun's global types.
// Like bun-socket.ts, this builds against the release's node-only type environment.
export type BunHttpServer = {
  readonly port: number | undefined;
  requestIP(request: Request): { address: string } | null;
  stop(closeActiveConnections?: boolean): void | Promise<void>;
};

export type BunHttpOptions = {
  hostname: string;
  port: number;
  maxRequestBodySize: number;
  idleTimeout: number;
  fetch(request: Request, server: BunHttpServer): Response | Promise<Response>;
  error(error: Error): Response;
};

export type BunHttpRuntime = { serve(options: BunHttpOptions): BunHttpServer };

/** Resolve the runtime at use, with a refusal off Bun rather than an ambient global. */
export function httpRuntime(): BunHttpRuntime {
  const runtime = (globalThis as { Bun?: { serve?: unknown } }).Bun;
  if (runtime !== undefined && typeof runtime.serve === 'function') return runtime as BunHttpRuntime;
  return { serve: () => { throw new Error('this runtime has no HTTP listener'); } };
}
