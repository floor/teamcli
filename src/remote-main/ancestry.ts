// Who may stand as the entity's main orchestrator on a machine it does not run on: a command that
// arrived over ssh, and nothing that runs here. The proof is the process's own parents, read by
// name only (never arguments or environment), nearest first, as `src/caller.ts` reads them: an
// sshd session must be among them, and no terminal host (herdr, tmux, screen, zellij) and no agent
// CLI may stand between the command and that session. A seat on this machine runs under herdr or
// under its CLI, so it is refused, whatever it writes on its command line.
//
// The limit, said plainly: a seat that can open an ssh session to this same account (its key in
// the account's authorized_keys) arrives through sshd too. The owner keeps that key out; `team
// remote-main show` says so.
import { basename } from 'node:path';
import type { Process } from '../caller.ts';
import { CLI_PROCESSES, processNameMatches } from '../clis.ts';

const SSHD = /^sshd(-session|-auth)?$/;
const TERMINAL_HOSTS = ['herdr', 'tmux', 'tmux: server', 'screen', 'SCREEN', 'zellij'];

export type AncestryVerdict = { ok: true; sshd: number } | { ok: false; why: string };

export function sshAncestry(ancestors: readonly Process[] | null): AncestryVerdict {
  if (ancestors === null || ancestors.length === 0) return { ok: false, why: "its parent processes can't be read, so no ssh session can be proved" };
  for (const process of ancestors) {
    const name = basename(process.name).replace(/^-/, '');
    if (TERMINAL_HOSTS.includes(name)) return { ok: false, why: `it runs under a terminal host on this machine (${name}), not in an ssh session` };
    if (processNameMatches(name, CLI_PROCESSES)) return { ok: false, why: `it is run by an agent on this machine (${name}), not by an ssh session` };
    if (SSHD.test(name)) return { ok: true, sshd: process.pid };
  }
  return { ok: false, why: 'no ssh session is among its parent processes: only a command that arrived over ssh stands as the main orchestrator of another machine' };
}
