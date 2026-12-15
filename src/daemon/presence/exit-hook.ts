// A launch-return observation, bound to the exact launch episode and pane. No stdin,
// credentials, vendor logs, permission answers or cross-seat effects.
import { isAbsolute } from 'node:path';
import { readStateShared, pidAlive } from '../../state.ts';
import { recordSeatExit } from '../../launch/exit-record.ts';
import { processStartOf } from '../../launch/codex-endpoint.ts';
import { paneRead } from '../../herdr.ts';
import { stagePresenceRecord } from './spool.ts';
import { isPresenceBinding } from './contract.ts';

export function runExitHook(argv: readonly string[]): number {
  const allowed = new Set(['--dir','--session','--seat','--binding','--event','--exit-episode','--exit-pane','--exit-code']);
  const values = new Map<string, string>();
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i], value = argv[i + 1];
    if (!key || value === undefined || !allowed.has(key) || values.has(key)) return 1;
    values.set(key, value);
  }
  const dir = values.get('--dir') ?? '', session = values.get('--session') ?? '', seat = values.get('--seat') ?? '';
  const binding = values.get('--binding'), pane = values.get('--exit-pane') ?? '', episode = values.get('--exit-episode') ?? '';
  const codeText = values.get('--exit-code') ?? '', code = Number(codeText);
  if (!isAbsolute(dir) || !session || !seat || !pane || binding !== undefined && !isPresenceBinding(binding) || !/^exit_[a-f0-9]{24}$/.test(episode)
    || values.get('--event') !== 'session-end' || !/^\d{1,3}$/.test(codeText) || code > 255) return 1;
  try {
    const record = readStateShared(dir).sessions[session]?.seats[seat];
    if (!record || record.pane !== pane || binding !== undefined && record.presence_binding !== binding || record.exit_watch?.episode !== episode) return 1;
    // A forged early return must not override a still-live recorded CLI. PID births fence reuse.
    if (record.launched?.cli.some((pid, index) => pidAlive(pid)
      && (record.launched!.cli_start?.[index] === undefined || processStartOf(pid) === record.launched!.cli_start[index]))) return 1;
    const at = new Date().toISOString();
    const exit = recordSeatExit({ dir, session, seat, record, source: 'launch', at, code, screen: paneRead(pane, 20, session) });
    if (!exit) return 1;
    // Startup can publish its presence successor after submitting the line. The unique exit
    // episode and pane fence this return; its current binding is read, never supplied anew.
    if (record.presence_binding === undefined) return 0;
    const staged = stagePresenceRecord(dir, { session, seat, binding: record.presence_binding, source: 'daemon-launch', event: 'session-end', ts: at, raw: `exit-code:${code}` });
    return staged.kind === 'staged' ? 0 : 1;
  } catch { return 1; }
}
