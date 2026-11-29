// One frame through the live stop (`endSeatCli`): what a seat whose pane shows exactly this frame
// gets. The CLI is scripted (stop-io.ts): nothing here touches a real process or pane.
import { endSeatCli } from '../../src/commands/down.ts';
import type { StopOutcome } from '../../src/launch/stop-signal.ts';
import { stopIoFor } from './stop-io.ts';

export async function stopFrame(
  cli: string,
  frame: string | (() => string),
  options: { status?: string | null; cwd?: string | null; home?: string; process?: string } = {},
): Promise<{ outcome: StopOutcome; signals: string[] }> {
  const signals: string[] = [];
  let running = true;
  const stop = stopIoFor('/nonexistent', {
    running: () => running, end: () => { running = false; }, signals,
    ...(options.process === undefined ? {} : { name: options.process }),
  }, cli)('session', 'pane', 'seat');
  const outcome = await endSeatCli({
    stop,
    screen: typeof frame === 'string' ? () => frame : frame,
    status: () => (options.status === undefined ? 'idle' : options.status),
    foregroundCwd: () => options.cwd ?? null,
    ...(options.home === undefined ? {} : { home: options.home }),
  }, undefined, cli, 1);
  return { outcome, signals };
}
