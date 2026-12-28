// `team console` (with `team1 console` alias): starts the prebuilt local web console
// strictly on localhost (127.0.0.1, default port 4401) using this exact invoking CLI binary,
// supporting both installed layouts (`separate` teamcli-console dependency and `bundled`
// package-local console/) with zero cwd assumptions and no top-level dependency on built assets.
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { UserError } from '../errors.ts';
import type { Command } from './command.ts';

export const CONSOLE_DEFAULT_HOST = '127.0.0.1';
export const CONSOLE_DEFAULT_PORT = 4401;
const TEAM_NAME_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

export type ConsoleInstallLayout = 'bundled' | 'separate';

interface ConsoleServerOptions {
  hostname?: string;
  port?: number;
  cliArgv?: readonly string[];
  cliName?: string;
  assetsDir?: string;
  remoteTeams?: readonly string[];
  vaultsRoot?: string | null;
}

interface ConsoleServerHandle {
  url: string;
  hostname: string;
  port: number;
  stop(): void | Promise<void>;
  closed?: Promise<void>;
}

interface ConsoleManifest {
  name: string;
  version: string;
  server: string;
  bin: string;
  clientDir: string;
  assets: string[];
}

interface PackageMeta {
  name?: string;
  version?: string;
  bin?: Record<string, string>;
}

const ROOT_PKG_PATH = fileURLToPath(new URL('../../package.json', import.meta.url));
const MAIN_ENTRY_PATH = fileURLToPath(new URL('../main.ts', import.meta.url));

function readJson<T>(file: string): T {
  return JSON.parse(readFileSync(file, 'utf8')) as T;
}

/** Active CLI name (`team` primary, `team1` compatibility alias). */
export function activeConsoleCliName(
  pkgBin?: Record<string, string>,
  argv1: string | undefined = process.argv[1],
): string {
  const invoked = argv1 ? basename(argv1) : '';
  if (invoked === 'team' || invoked === 'team1') return invoked;
  const bin = pkgBin ?? readJson<PackageMeta>(ROOT_PKG_PATH).bin;
  if (bin && typeof bin === 'object') {
    if ('team' in bin) return 'team';
    if ('team1' in bin) return 'team1';
  }
  return 'team';
}

export function parseConsolePort(raw: string | undefined, fallback = CONSOLE_DEFAULT_PORT): number {
  if (raw === undefined || raw === '') return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new UserError(`invalid port "${raw}": expected an integer from 1 to 65535`);
  }
  const port = Number(trimmed);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new UserError(`invalid port "${raw}": expected an integer from 1 to 65535`);
  }
  return port;
}

function parseRemoteTeams(raw: string | undefined): string[] {
  if (raw === undefined || raw.trim() === '') return [];
  const seen = new Set<string>();
  const teams: string[] = [];
  for (const part of raw.split(',')) {
    const cleaned = part.trim().replace(/^@/, '');
    if (cleaned === '') continue;
    if (!TEAM_NAME_RE.test(cleaned)) {
      throw new UserError(`invalid CONSOLE_REMOTE_TEAMS entry "${cleaned}": use lowercase letters, digits, and dashes`);
    }
    if (!seen.has(cleaned)) {
      seen.add(cleaned);
      teams.push(cleaned);
    }
  }
  return teams;
}

function parseVaultsRoot(raw: string | undefined): string | null {
  if (raw === undefined || raw.trim() === '') return null;
  const trimmed = raw.trim();
  if (!isAbsolute(trimmed)) {
    throw new UserError(`CONSOLE_VAULTS_ROOT must be an absolute path, got "${trimmed}"`);
  }
  return resolve(trimmed);
}

/**
 * Resolves the installed console package across both release layouts:
 * - `bundled`: package-local `<pkgRoot>/console/` embedded inside the `team` tarball
 * - `separate`: `teamcli-console` installed as an exact-version dependency
 * Verifies version alignment, built server/client assets, and (for bundled installs) notices.
 */
export function resolveConsolePackage(options: {
  rootPkgPath?: string;
  consolePkgPath?: string;
} = {}): {
  packageDir: string;
  version: string;
  serverPath: string;
  assetsDir: string;
  manifest: ConsoleManifest;
  layout: ConsoleInstallLayout;
} {
  const rootPkgPath = options.rootPkgPath ?? ROOT_PKG_PATH;
  const rootDir = dirname(rootPkgPath);
  const rootPkg = readJson<PackageMeta>(rootPkgPath);
  const expectedVersion = rootPkg.version ?? '';

  let consolePkgPath = options.consolePkgPath;
  let layout: ConsoleInstallLayout = 'separate';

  if (consolePkgPath === undefined) {
    const bundledPkgPath = join(rootDir, 'console', 'package.json');
    if (existsSync(bundledPkgPath)) {
      consolePkgPath = bundledPkgPath;
      layout = 'bundled';
    } else {
      try {
        const req = createRequire(rootPkgPath);
        consolePkgPath = req.resolve('teamcli-console/package.json');
        layout = 'separate';
      } catch {
        throw new UserError(
          'the teamcli-console package is not installed',
          'run `bun install` (or reinstall `team` with its matching `teamcli-console` package)',
        );
      }
    }
  } else if (resolve(consolePkgPath) === resolve(join(rootDir, 'console', 'package.json'))) {
    layout = 'bundled';
  }

  if (!existsSync(consolePkgPath)) {
    throw new UserError(
      `teamcli-console manifest not found at ${consolePkgPath}`,
      'reinstall `team` with its matching `teamcli-console` package',
    );
  }

  const consolePkg = readJson<PackageMeta>(consolePkgPath);
  const packageDir = dirname(consolePkgPath);
  if (expectedVersion !== '' && consolePkg.version !== expectedVersion) {
    throw new UserError(
      `teamcli-console version mismatch: CLI is ${expectedVersion}, console package is ${consolePkg.version ?? 'unknown'}`,
      `install teamcli-console@${expectedVersion} to match the CLI version`,
    );
  }

  const distDir = join(packageDir, 'dist');
  const serverPath = join(distDir, 'server.js');
  const manifestPath = join(distDir, 'manifest.json');
  const assetsDir = join(distDir, 'client');

  const missing: string[] = [];
  if (!existsSync(serverPath)) missing.push('dist/server.js');
  if (!existsSync(manifestPath)) missing.push('dist/manifest.json');
  if (!existsSync(join(assetsDir, 'index.html'))) missing.push('dist/client/index.html');
  if (!existsSync(join(assetsDir, 'app.js'))) missing.push('dist/client/app.js');
  if (
    layout === 'bundled'
    && !existsSync(join(rootDir, 'THIRD_PARTY_NOTICES.md'))
    && !existsSync(join(packageDir, 'THIRD_PARTY_NOTICES.md'))
  ) {
    missing.push('THIRD_PARTY_NOTICES.md');
  }
  if (missing.length > 0) {
    throw new UserError(
      `console assets are not built (missing ${missing.join(', ')})`,
      'build them with `bun run build:console` or reinstall a prebuilt `team` / `teamcli-console` package',
    );
  }

  let manifest: ConsoleManifest;
  try {
    manifest = readJson<ConsoleManifest>(manifestPath);
  } catch (error) {
    throw new UserError(
      `console build manifest is unreadable: ${(error as Error).message}`,
      'rebuild with `bun run build:console` or reinstall `teamcli-console`',
    );
  }
  if (!Array.isArray(manifest.assets)) {
    throw new UserError('console build manifest is invalid', 'rebuild with `bun run build:console`');
  }
  if (expectedVersion !== '' && manifest.version !== expectedVersion) {
    throw new UserError(
      `console build manifest version mismatch: CLI is ${expectedVersion}, built manifest is ${String(manifest.version)}`,
      'rebuild with `bun run build:console` or reinstall a matching `team` / `teamcli-console` package',
    );
  }
  const missingAssets = manifest.assets.filter((asset) => typeof asset !== 'string' || !existsSync(join(assetsDir, asset)));
  if (missingAssets.length > 0) {
    throw new UserError(
      `console build is incomplete (missing ${missingAssets.map((a) => `dist/client/${a}`).join(', ')})`,
      'rebuild with `bun run build:console` or reinstall `teamcli-console`',
    );
  }

  return {
    packageDir,
    version: consolePkg.version ?? expectedVersion,
    serverPath,
    assetsDir,
    manifest,
    layout,
  };
}

/** Returns the exact argv prefix for the invoking CLI process (never guesses from PATH). */
export function invokingCliArgv(mainEntry = MAIN_ENTRY_PATH, execPath = process.execPath): string[] {
  return [execPath, mainEntry];
}

const activeCli = activeConsoleCliName();

export const consoleCommand: Command = {
  usage: 'console [--port <port>]',
  summary: 'Starts the local web console on localhost (default port 4401)',
  details: [
    `Local-only command (run as \`${activeCli} console\`; \`team\` is primary and \`team1\` is an alias).`,
    'Binds exclusively to 127.0.0.1 and refuses forwarded `--from` invocations.',
    'Always invokes this exact CLI executable rather than searching PATH.',
    '',
    'Options:',
    '  -p, --port <port>   Loopback port to listen on (overrides PORT, default 4401)',
    '',
    'Environment:',
    '  PORT                  Loopback port (default 4401)',
    '  CONSOLE_REMOTE_TEAMS  Optional comma-separated remote team names (default empty)',
    '  CONSOLE_VAULTS_ROOT   Optional absolute directory for read-only vaults (disabled by default)',
  ].join('\n'),
  options: {
    port: { type: 'string', short: 'p' },
  },
  words: [0, 0],
  async run({ options, print }) {
    const port = parseConsolePort(
      typeof options.port === 'string' ? options.port : process.env.PORT,
      CONSOLE_DEFAULT_PORT,
    );
    const remoteTeams = parseRemoteTeams(process.env.CONSOLE_REMOTE_TEAMS);
    const vaultsRoot = parseVaultsRoot(process.env.CONSOLE_VAULTS_ROOT);
    const resolved = resolveConsolePackage();
    const cliArgv = invokingCliArgv();
    const cliName = activeConsoleCliName();

    const mod = await import(pathToFileURL(resolved.serverPath).href) as {
      startConsole?: (opts?: ConsoleServerOptions) => Promise<ConsoleServerHandle> | ConsoleServerHandle;
    };
    if (typeof mod.startConsole !== 'function') {
      throw new UserError(
        `console server entry ${resolved.serverPath} does not export startConsole()`,
        'rebuild with `bun run build:console` or reinstall `teamcli-console`',
      );
    }

    const handle = await mod.startConsole({
      hostname: CONSOLE_DEFAULT_HOST,
      port,
      cliArgv,
      cliName,
      assetsDir: resolved.assetsDir,
      remoteTeams,
      vaultsRoot,
    });

    print(
      {
        ok: true,
        url: handle.url,
        hostname: handle.hostname,
        port: handle.port,
        version: resolved.version,
        layout: resolved.layout,
        cli: cliArgv,
        cliName,
      },
      `TeamCLI console listening on ${handle.url}`,
    );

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
  },
};
