// The shell return adapter does not add a subprocess around the CLI, preserving its
// foreground process identity. An exec-style line or a killed shell has no return status;
// the process backstop records that exit with its code/signal explicitly unknown.
import { dropReadRunner } from './cli-hook.ts';
import { shellQuote } from '../profiles/profile.ts';

export function withExitReturn(command: string, scope: { dir: string; session: string; seat: string; pane: string; episode: string; binding?: string }): string {
  const runner = dropReadRunner();
  if (runner === null) throw new Error('the exit recorder is unavailable');
  const args = ['presence-hook', '--dir', scope.dir, '--session', scope.session, '--seat', scope.seat,
    ...(scope.binding === undefined ? [] : ['--binding', scope.binding]), '--event', 'session-end', '--exit-episode', scope.episode, '--exit-pane', scope.pane].map(shellQuote).join(' ');
  return `if ${command}; then teamcli_exit_status=0; else teamcli_exit_status=$?; fi; ${runner} ${args} --exit-code "$teamcli_exit_status" >/dev/null 2>&1 || true; unset teamcli_exit_status`;
}
