// The single "lite" switch for TeamCLI 0.6 Lite (OD-20261212-01).
//
// When lite is ON, every security-layer enforcement point (grants, delegation, owner cards /
// owner page, owner-approval gates, trust levels, first-run admission, policy engine refusals,
// and signature verify refusals) returns "allowed" with reason "lite", and logs one line per
// process. Credential-store rules and root/cleanup guards are never touched. Vendor CLI launch
// flags are adjusted only for Grok non-bypass dontAsk + allow list under lite and when the
// confinement switch is also enabled (worktree confinement flags).
//
// Precedence (highest wins):
//   1. Environment `TEAMCLI_LITE`: `1` / `true` => ON; `0` / `false` => OFF (explicit override).
//   2. Team config: `team.lite === true` (or `<root>/.agents/team.yaml` top-level `lite: true`).
//   3. Entity config: `<home>/.config/team/entities/<entity>.yaml` or `.json` (`lite: true`).
//   4. Machine config: `<home>/.config/team/config.yaml` or `config.json` (`lite: true`).
//   5. Default: OFF (`false`).
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

export type LiteContext = {
  home?: string;
  team?: { lite?: boolean; entity?: string | null } | null;
  root?: string | null;
  entity?: string | null;
  env?: Record<string, string | undefined>;
};

export type LiteSource = 'env' | 'team' | 'entity' | 'machine';

export type LiteReading =
  | { on: true; source: LiteSource; reason: 'lite' }
  | { on: false; source: 'env' | 'default'; reason: null };

let loggedProcess = false;

/** Resets the once-per-process log flag (for unit tests only). */
export function resetLiteLogForTests(): void {
  loggedProcess = false;
}

function readLiteFlagFromYamlText(raw: string): boolean | null {
  const m = raw.match(/^lite\s*:\s*(true|false)\s*(?:#.*)?$/m);
  if (m?.[1] === 'true') return true;
  if (m?.[1] === 'false') return false;
  return null;
}

/** Parses `lite: true` / `"lite": true` from a YAML or JSON config file without throwing. */
function readLiteFlagFromFile(path: string): boolean | null {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, 'utf8');
    if (path.endsWith('.json')) {
      const parsed = JSON.parse(raw) as { lite?: unknown };
      return typeof parsed?.lite === 'boolean' ? parsed.lite : null;
    }
    return readLiteFlagFromYamlText(raw);
  } catch {
    return null;
  }
}

/** Reads top-level `lite:` from the team's registry config record
 *  (`<home>/.config/team/team-config/<teamId>.json` -> `.text`) without circular imports.
 *  Verifies record shape, `id`, and `text_sha256` (matching `readStoredTeamConfig`); any
 *  mismatched or malformed record reads as unset (`null`), never as lite. */
function readLiteFlagFromRegistryRecord(home: string, root: string): boolean | null {
  try {
    let realRoot: string;
    try {
      realRoot = realpathSync(root);
    } catch {
      realRoot = resolve(root);
    }
    const id = createHash('sha256').update(realRoot).digest('hex').slice(0, 12);
    const recordPath = join(home, '.config', 'team', 'team-config', `${id}.json`);
    if (!existsSync(recordPath) || lstatSync(recordPath).isSymbolicLink()) return null;
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as {
      format?: unknown;
      id?: unknown;
      root?: unknown;
      text?: unknown;
      text_sha256?: unknown;
      record_sha256?: unknown;
    } | null;
    if (
      record === null || typeof record !== 'object'
      || record.format !== 1
      || record.id !== id
      || typeof record.root !== 'string'
      || typeof record.text !== 'string'
      || typeof record.text_sha256 !== 'string'
    ) {
      return null;
    }
    if (record.record_sha256 !== undefined && (typeof record.record_sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(record.record_sha256))) {
      return null;
    }
    const actualDigest = createHash('sha256').update(record.text, 'utf8').digest('hex');
    if (actualDigest !== record.text_sha256) return null;
    return readLiteFlagFromYamlText(record.text);
  } catch {
    return null;
  }
}

/** Reads the lite switch across env -> team -> entity -> machine levels. */
export function readLite(ctx: LiteContext = {}): LiteReading {
  const env = ctx.env ?? process.env;
  const rawEnv = env.TEAMCLI_LITE?.trim().toLowerCase();
  if (rawEnv === '1' || rawEnv === 'true') return { on: true, source: 'env', reason: 'lite' };
  if (rawEnv === '0' || rawEnv === 'false') return { on: false, source: 'env', reason: null };

  const home = ctx.home ?? homedir();
  const teamDir = join(home, '.config', 'team');

  // Level 2: team config (in-memory team, then registry record unless TEAM_CONFIG_SOURCE=file, then team.yaml)
  if (ctx.team?.lite === true) return { on: true, source: 'team', reason: 'lite' };
  if (ctx.team?.lite === false) return { on: false, source: 'default', reason: null };
  if (ctx.root) {
    if (env.TEAM_CONFIG_SOURCE !== 'file') {
      const regFlag = readLiteFlagFromRegistryRecord(home, ctx.root);
      if (regFlag === true) return { on: true, source: 'team', reason: 'lite' };
      if (regFlag === false) return { on: false, source: 'default', reason: null };
    }
    const teamFlag = readLiteFlagFromFile(join(ctx.root, '.agents', 'team.yaml'));
    if (teamFlag === true) return { on: true, source: 'team', reason: 'lite' };
    if (teamFlag === false) return { on: false, source: 'default', reason: null };
  }

  // Level 3: entity config
  const entity = ctx.entity ?? ctx.team?.entity ?? null;
  if (entity !== null && entity !== '' && !entity.includes('/') && !entity.includes('..')) {
    for (const candidate of [
      join(teamDir, 'entities', `${entity}.yaml`),
      join(teamDir, 'entities', `${entity}.json`),
    ]) {
      const flag = readLiteFlagFromFile(candidate);
      if (flag === true) return { on: true, source: 'entity', reason: 'lite' };
    }
  }

  // Level 4: machine config
  for (const candidate of [
    join(teamDir, 'config.yaml'),
    join(teamDir, 'config.json'),
    join(teamDir, 'lite.json'),
  ]) {
    const flag = readLiteFlagFromFile(candidate);
    if (flag === true) return { on: true, source: 'machine', reason: 'lite' };
  }

  return { on: false, source: 'default', reason: null };
}

/** Single boolean reader for whether lite mode is active. */
export function isLite(ctx: LiteContext = {}): boolean {
  return readLite(ctx).on;
}

/** Logs one line per process (never per call) when lite mode bypasses a security gate. */
export function noteLiteOnce(
  ctx: LiteContext = {},
  sink?: { stderr?: (text: string) => void },
): void {
  if (loggedProcess) return;
  const reading = readLite(ctx);
  if (!reading.on) return;
  loggedProcess = true;
  const line = `[lite] security layer off (source: ${reading.source}, reason: lite)\n`;
  if (sink?.stderr) sink.stderr(line);
  else process.stderr.write(line);
}
