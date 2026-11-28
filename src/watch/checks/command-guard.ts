// A running Claude Code seat whose settings file does not run the current command guard: its hook
// names a retained daemon runtime copy, a script that is gone, or no guard at all
// (src/launch/guard-check.ts). Claude Code reads the file when the CLI starts, so only a relaunch
// gives the seat the installed guard. Told once to the team's lead while it stands; nothing is
// typed and nothing is relaunched here.
import { reported, type SeatCheck } from '../check.ts';

export const commandGuard: SeatCheck = {
  name: 'command-guard',
  run(seat, ctx) {
    if (!seat.running || seat.guardProblem === undefined) return [];
    return reported(ctx.once(`command-guard:${seat.name}`, seat.guardProblem, 'orchestrator'));
  },
};
