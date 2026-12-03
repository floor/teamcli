import { lstatSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import type { TeamFile } from '../file/types.ts';
import { launchContainment, launchScriptChecksum, type LaunchContainment } from '../launch/containment-preview.ts';
import { plainLine } from '../launch/plain.ts';
import { readStoreSessions, sessionsPath, type SessionRecord } from '../sessions/registry.ts';
import { recordedStartFolder, type SessionState } from '../state.ts';
import type { Live, Row } from '../status/compare.ts';

type ScriptComparison = {
  path: string;
  sha256: string | null;
  baseline_sha256: string | null;
  state: 'unchanged' | 'changed' | 'missing' | 'unreadable' | 'no_baseline';
};

const UNSEALED = 'recorded by the launch, not sealed';

export type ContainmentRow = Omit<LaunchContainment, 'script'> & {
  seat: string;
  start_cwd: string | null;
  basis: 'launch_record' | 'preview';
  host_wall: 'unverified';
  network: 'host';
  record_notice: typeof UNSEALED | null;
  launch_script: ScriptComparison | null;
};

function scriptState(path: string, digest: string | null, baseline: string | null): ScriptComparison['state'] {
  if (baseline === null) return 'no_baseline';
  if (digest !== null) return digest === baseline ? 'unchanged' : 'changed';
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 'missing';
  }
  return 'unreadable';
}

export function containmentRows(input: {
  team: TeamFile;
  root: string;
  home: string;
  session: string;
  live: Live;
  state: SessionState;
  rows: readonly Row[];
  paneCwd?: (session: string, pane: string) => string | null;
}): ContainmentRow[] {
  const { team, root, home, session, state, live } = input;
  const liveRows = input.rows.filter((row) => row.pane !== '-' && row.untrusted !== true
    && row.condition?.state !== 'exited' && row.condition?.state !== 'not_running');
  if (liveRows.length === 0) return [];
  const read = readStoreSessions(sessionsPath(team, root, home), home);
  const starts = new Map<string, SessionRecord>();
  if (read.ok) {
    for (const one of read.sessions) {
      if (one.team === team.project && one.herdr_session === session) starts.set(one.seat, one);
    }
  }
  return liveRows.flatMap((row): ContainmentRow[] => {
    const seat = team.seats.find((one) => one.name === row.name);
    if (seat === undefined) return [];
    const held = state.seats[row.name];
    const agent = live.agents.find((one) => one.pane === row.pane);
    const start = recordedStartFolder(held?.pane === row.pane ? held : undefined)
      ?? input.paneCwd?.(session, row.pane) ?? agent?.cwd;
    const cwd = start !== null && start !== undefined && isAbsolute(start) ? start : undefined;
    const latest = starts.get(row.name);
    const evidence = latest?.ended === undefined && latest?.pane === row.pane && latest.cli === seat.cli
      && (latest.cli_session === undefined || agent?.session === undefined || latest.cli_session === agent.session)
      ? latest.containment : undefined;
    const recipe = held?.pane === row.pane ? held.launch_line ?? seat.launch : seat.launch;
    const reading = evidence ?? launchContainment({
      cli: seat.human === true ? '' : seat.cli, recipe: seat.human === true ? '' : recipe, home,
      ...(cwd === undefined ? {} : { cwd }),
    });
    const script = reading.script;
    const sha256 = script === undefined ? null
      : evidence === undefined ? script.sha256 : launchScriptChecksum(script.path);
    const baseline = evidence?.script?.sha256 ?? null;
    return [{
      seat: row.name,
      start_cwd: cwd ?? null,
      basis: evidence === undefined ? 'preview' : 'launch_record',
      host_wall: 'unverified',
      network: 'host',
      record_notice: evidence === undefined ? null : UNSEALED,
      execution_mode: reading.execution_mode,
      mode_source: reading.mode_source,
      declared_folders: reading.declared_folders,
      launch_script: script === undefined ? null : {
        path: script.path,
        sha256,
        baseline_sha256: baseline,
        state: scriptState(script.path, sha256, baseline),
      },
    }];
  });
}

export function containmentLines(rows: readonly ContainmentRow[]): string[] {
  return rows.map((row) => {
    const quoted = (path: string) => JSON.stringify(plainLine(path));
    const mode = row.mode_source === 'unknown' ? row.execution_mode
      : `${row.execution_mode} from ${row.mode_source === 'line' ? 'launch line' : row.mode_source}`;
    const start = row.start_cwd === null ? 'unknown' : quoted(row.start_cwd);
    const folders = row.declared_folders.length === 0 ? 'none declared' : row.declared_folders.map(quoted).join(', ');
    const script = row.launch_script;
    const change = script?.state === 'no_baseline' ? 'no baseline' : script?.state;
    const scriptText = script === null ? '' : `, script ${quoted(script.path)} (SHA-256 ${script.sha256 ?? 'unreadable'}, ${change})`;
    const basis = row.record_notice ?? 'preview';
    return `${row.seat}: containment ${basis}, start ${start}, folders ${folders}, mode ${mode}, host wall unverified, network: ${row.network}, not contained${scriptText}`;
  });
}
