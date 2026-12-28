// Standalone runtime contract, CLI resolution, asset verification, and bin runner for
// `teamcli-console`. Contains packaging and launch plumbing only; no private defaults.
import { spawnSync } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

export const DEFAULT_CONSOLE_HOST = '127.0.0.1';
export const DEFAULT_CONSOLE_PORT = 4401;
const TEAM_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export interface ConsoleServerOptions {
  /** Loopback hostname to bind (defaults to '127.0.0.1'). */
  hostname?: string;
  /** Port to bind (defaults to PORT env or 4401). */
  port?: number;
  /** Exact argv prefix for invoking the compatible TeamCLI 1.0 CLI (no PATH guessing). */
  cliArgv?: readonly string[];
  /** Display name of the CLI ('team' primary, 'team1' alias). */
  cliName?: string;
  /** Absolute directory holding prebuilt browser assets (defaults to ./client next to server.js). */
  assetsDir?: string;
  /** Optional remote team names from CONSOLE_REMOTE_TEAMS (defaults to empty []). */
  remoteTeams?: readonly string[];
  /** Optional absolute vaults root from CONSOLE_VAULTS_ROOT (defaults to null / disabled). */
  vaultsRoot?: string | null;
}

export interface ConsoleServerHandle {
  url: string;
  hostname: string;
  port: number;
  stop(): void | Promise<void>;
  closed?: Promise<void>;
}

export type StartConsole = (options?: ConsoleServerOptions) => Promise<ConsoleServerHandle> | ConsoleServerHandle;

export interface ConsoleBuildManifest {
  name: string;
  version: string;
  server: string;
  bin: string;
  clientDir: string;
  assets: string[];
}

export interface ResolvedCli {
  cliArgv: string[];
  cliName: string;
  source: 'flag' | 'env' | 'path';
}

export function parsePort(raw: string | number | undefined, fallback = DEFAULT_CONSOLE_PORT): number {
  if (raw === undefined || raw === '') return fallback;
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < 1 || raw > 65535) {
      throw new Error(`invalid port "${raw}": expected an integer from 1 to 65535`);
    }
    return raw;
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`invalid port "${raw}": expected an integer from 1 to 65535`);
  }
  const parsed = Number(trimmed);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
    throw new Error(`invalid port "${raw}": expected an integer from 1 to 65535`);
  }
  return parsed;
}

/** Parses CONSOLE_REMOTE_TEAMS with strictly empty default (no hardcoded remote teams). */
export function parseRemoteTeamsEnv(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const seen = new Set<string>();
  const teams: string[] = [];
  for (const part of raw.split(',')) {
    const cleaned = part.trim().replace(/^@/, '');
    if (cleaned === '') continue;
    if (!TEAM_NAME_RE.test(cleaned)) {
      throw new Error(`invalid CONSOLE_REMOTE_TEAMS entry "${cleaned}": use lowercase letters, digits, and dashes`);
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      teams.push(cleaned);
    }
  }
  return teams;
}

/** Parses CONSOLE_VAULTS_ROOT with strictly disabled null default (no hardcoded internal paths). */
export function resolveVaultsRootEnv(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') return null;
  const trimmed = raw.trim();
  if (!isAbsolute(trimmed)) {
    throw new Error(`CONSOLE_VAULTS_ROOT must be an absolute path, got "${trimmed}"`);
  }
  return resolve(trimmed);
}

/** Verifies that a console package directory contains its prebuilt server, manifest, and browser assets. */
export function verifyBuiltConsole(packageDir: string): {
  serverPath: string;
  binPath: string;
  assetsDir: string;
  manifest: ConsoleBuildManifest;
} {
  const distDir = join(packageDir, 'dist');
  const serverPath = join(distDir, 'server.js');
  const binPath = join(distDir, 'bin.js');
  const manifestPath = join(distDir, 'manifest.json');
  const assetsDir = join(distDir, 'client');

  const missing: string[] = [];
  if (!existsSync(serverPath)) missing.push('dist/server.js');
  if (!existsSync(manifestPath)) missing.push('dist/manifest.json');
  if (!existsSync(join(assetsDir, 'index.html'))) missing.push('dist/client/index.html');
  if (!existsSync(join(assetsDir, 'app.js'))) missing.push('dist/client/app.js');

  if (missing.length > 0) {
    throw new Error(
      `console build is missing (${missing.join(', ')}) in ${packageDir}. `
      + 'Build it with `bun run build:console` or reinstall a prebuilt teamcli-console package.',
    );
  }

  let manifest: ConsoleBuildManifest;
  try {
    manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as ConsoleBuildManifest;
  } catch (error) {
    throw new Error(`console build manifest ${manifestPath} is unreadable: ${(error as Error).message}`);
  }
  if (
    typeof manifest !== 'object' || manifest === null
    || typeof manifest.version !== 'string'
    || !Array.isArray(manifest.assets)
  ) {
    throw new Error(`console build manifest ${manifestPath} is invalid`);
  }
  const missingAssets = manifest.assets.filter((asset) => typeof asset !== 'string' || !existsSync(join(assetsDir, asset)));
  if (missingAssets.length > 0) {
    throw new Error(
      `console build assets are incomplete (missing ${missingAssets.map((a) => `dist/client/${a}`).join(', ')}) in ${packageDir}. `
      + 'Rebuild with `bun run build:console` or reinstall teamcli-console.',
    );
  }
  return { serverPath, binPath, assetsDir, manifest };
}

/** Probes whether a CLI invocation is a compatible TeamCLI 1.0 binary (not legacy 0.5 or unrelated). */
export function isCompatibleTeamCli(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): boolean {
  if (argv.length === 0) return false;
  const result = spawnSync(argv[0]!, [...argv.slice(1), 'help'], {
    encoding: 'utf8',
    timeout: 5_000,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  if (result.status !== 0) return false;
  const out = `${result.stdout ?? ''}`;
  return out.includes('team <command>') && /\bdaemon\b/.test(out) && /\bevents\b/.test(out) && /\bstatus\b/.test(out);
}

function buildExplicitCliArgv(raw: string, env: Record<string, string | undefined>): string[] {
  const trimmed = raw.trim();
  if (trimmed === '') throw new Error('CLI path override must not be empty');
  const resolved = trimmed.includes('/') || trimmed.startsWith('.')
    ? resolve(trimmed)
    : Bun.which(trimmed, { PATH: env.PATH ?? '' }) ?? resolve(trimmed);
  if (!existsSync(resolved)) {
    throw new Error(`configured TeamCLI binary does not exist: ${resolved}`);
  }
  if (statSync(resolved).isDirectory()) {
    throw new Error(`configured TeamCLI path is a directory, not an executable: ${resolved}`);
  }
  if (/\.(?:ts|mts|js|mjs)$/i.test(resolved)) {
    return [process.execPath, resolved];
  }
  try {
    accessSync(resolved, constants.X_OK);
  } catch {
    throw new Error(`configured TeamCLI binary is not executable: ${resolved}`);
  }
  return [resolved];
}

/**
 * Resolves a compatible TeamCLI 1.0 executable for standalone `teamcli-console`:
 * 1. Explicit `--cli <path>` flag
 * 2. Explicit `TEAMCLI_BIN` environment variable
 * 3. Separately installed compatible TeamCLI 1.0 on PATH (`team`, then `team1`)
 */
export function resolveStandaloneCli(options: {
  cli?: string;
  env?: Record<string, string | undefined>;
  checkCompatible?: (argv: readonly string[]) => boolean;
} = {}): ResolvedCli {
  const env = options.env ?? process.env;
  const check = options.checkCompatible ?? ((argv) => isCompatibleTeamCli(argv, env));

  const explicit = options.cli !== undefined
    ? { raw: options.cli, source: 'flag' as const }
    : env.TEAMCLI_BIN !== undefined && env.TEAMCLI_BIN !== ''
      ? { raw: env.TEAMCLI_BIN, source: 'env' as const }
      : null;

  if (explicit !== null) {
    const cliArgv = buildExplicitCliArgv(explicit.raw, env);
    if (!check(cliArgv)) {
      throw new Error(
        `configured TeamCLI binary (${explicit.raw}) is not a compatible TeamCLI 1.0 CLI. `
        + 'Point --cli / TEAMCLI_BIN at a working TeamCLI 1.0 executable.',
      );
    }
    const base = basename(cliArgv.at(-1)!);
    const cliName = base === 'team1' ? 'team1' : 'team';
    return { cliArgv, cliName, source: explicit.source };
  }

  const incompatible: string[] = [];
  for (const name of ['team', 'team1'] as const) {
    const found = Bun.which(name, { PATH: env.PATH ?? '' });
    if (found === null) continue;
    const cliArgv = [found];
    if (check(cliArgv)) {
      return { cliArgv, cliName: name, source: 'path' };
    }
    incompatible.push(`${name} (${found})`);
  }

  const detail = incompatible.length > 0
    ? ` Found incompatible executable(s): ${incompatible.join(', ')}.`
    : '';
  throw new Error(
    `no compatible TeamCLI 1.0 binary found on PATH (checked: team, team1).${detail} `
    + 'Install `team` 1.0 or specify an explicit path with --cli <path> or TEAMCLI_BIN.',
  );
}

export interface StandaloneParsedArgs {
  help: boolean;
  version: boolean;
  json: boolean;
  port: number;
  cli?: string;
}

export function parseStandaloneArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
): StandaloneParsedArgs {
  for (const token of argv) {
    if (token === '--from' || token.startsWith('--from=')) {
      throw new Error('console is local-only and cannot be started with --from');
    }
  }
  let parsed;
  try {
    parsed = parseArgs({
      args: [...argv],
      allowPositionals: false,
      options: {
        port: { type: 'string', short: 'p' },
        cli: { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (error) {
    throw new Error(`${(error as Error).message}. Run \`teamcli-console --help\` for options.`);
  }
  const values = parsed.values;
  const port = parsePort(values.port ?? env.PORT, DEFAULT_CONSOLE_PORT);
  return {
    help: values.help === true,
    version: values.version === true,
    json: values.json === true,
    port,
    ...(values.cli === undefined ? {} : { cli: values.cli }),
  };
}

function readPackageVersion(packageDir: string): string {
  const pkg = JSON.parse(readFileSync(join(packageDir, 'package.json'), 'utf8')) as { version?: string };
  return typeof pkg.version === 'string' ? pkg.version : 'unknown';
}

export function standaloneHelpText(): string {
  return [
    'teamcli-console [--port <port>] [--cli <path>] [--json]',
    '',
    'Starts the TeamCLI local web console on 127.0.0.1 (default port 4401).',
    '',
    'Options:',
    '  -p, --port <port>   Loopback port to listen on (overrides PORT, default 4401)',
    '  --cli <path>        Explicit path to a compatible TeamCLI 1.0 CLI (overrides TEAMCLI_BIN)',
    '  --json              Emit startup metadata as JSON',
    '  -v, --version       Print the teamcli-console version',
    '  -h, --help          Show this help',
    '',
    'Environment:',
    '  PORT                  Loopback port (default 4401)',
    '  TEAMCLI_BIN           Explicit path to a compatible TeamCLI 1.0 CLI',
    '  CONSOLE_REMOTE_TEAMS  Optional comma-separated remote team names (default empty)',
    '  CONSOLE_VAULTS_ROOT   Optional absolute directory for read-only vaults (disabled by default)',
  ].join('\n');
}

export async function runStandaloneBin(
  argv: readonly string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
  packageDir = resolve(fileURLToPath(new URL('..', import.meta.url))),
): Promise<void> {
  const parsed = parseStandaloneArgs(argv, env);
  if (parsed.help) {
    console.log(standaloneHelpText());
    return;
  }
  const version = readPackageVersion(packageDir);
  if (parsed.version) {
    console.log(version);
    return;
  }
  const remoteTeams = parseRemoteTeamsEnv(env.CONSOLE_REMOTE_TEAMS);
  const vaultsRoot = resolveVaultsRootEnv(env.CONSOLE_VAULTS_ROOT);
  const built = verifyBuiltConsole(packageDir);
  const cli = resolveStandaloneCli({ ...(parsed.cli === undefined ? {} : { cli: parsed.cli }), env });

  const mod = await import(pathToFileURL(built.serverPath).href) as { startConsole?: StartConsole };
  if (typeof mod.startConsole !== 'function') {
    throw new Error(`console server entry ${built.serverPath} does not export startConsole()`);
  }

  const handle = await mod.startConsole({
    hostname: DEFAULT_CONSOLE_HOST,
    port: parsed.port,
    cliArgv: cli.cliArgv,
    cliName: cli.cliName,
    assetsDir: built.assetsDir,
    remoteTeams,
    vaultsRoot,
  });

  if (parsed.json) {
    console.log(JSON.stringify({
      ok: true,
      url: handle.url,
      hostname: handle.hostname,
      port: handle.port,
      version,
      cli: cli.cliArgv,
      cliSource: cli.source,
    }));
  } else {
    console.log(`TeamCLI console listening on ${handle.url}`);
  }

  await new Promise<void>((resolveClosed) => {
    let stopping = false;
    const shutdown = (): void => {
      if (stopping) return;
      stopping = true;
      for (const sig of ['SIGINT', 'SIGTERM'] as const) process.off(sig, shutdown);
      void Promise.resolve(handle.stop()).finally(resolveClosed);
    };
    for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, shutdown);
    if (handle.closed !== undefined) {
      void handle.closed.finally(() => {
        for (const sig of ['SIGINT', 'SIGTERM'] as const) process.off(sig, shutdown);
        resolveClosed();
      });
    }
  });
}
