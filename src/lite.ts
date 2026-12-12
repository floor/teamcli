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
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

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

/** Parses `lite: true` / `"lite": true` from a YAML or JSON config file without throwing. */
function readLiteFlagFromFile(path: string): boolean | null {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, 'utf8');
    if (path.endsWith('.json')) {
      const parsed = JSON.parse(raw) as { lite?: unknown };
      return typeof parsed?.lite === 'boolean' ? parsed.lite : null;
    }
    const m = raw.match(/^lite\s*:\s*(true|false)\s*(?:#.*)?$/m);
    if (m?.[1] === 'true') return true;
    if (m?.[1] === 'false') return false;
    return null;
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

  // Level 2: team config
  if (ctx.team?.lite === true) return { on: true, source: 'team', reason: 'lite' };
  if (ctx.team?.lite === false) return { on: false, source: 'default', reason: null };
  if (ctx.root) {
    const teamFlag = readLiteFlagFromFile(join(ctx.root, '.agents', 'team.yaml'));
    if (teamFlag === true) return { on: true, source: 'team', reason: 'lite' };
    if (teamFlag === false) return { on: false, source: 'default', reason: null };
  }

  const home = ctx.home ?? homedir();
  const teamDir = join(home, '.config', 'team');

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
