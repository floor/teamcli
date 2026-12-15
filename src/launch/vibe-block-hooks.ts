// Observational project hooks: docs.mistral.ai/vibe/code/cli/hooks and installed
// vibe/core/hooks/models.py + app_server/_host_hooks.py, read 2026-12-15. No CLI is run.
import { lstatSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { mkdirSync } from '../host/guarded-fs.ts';
import { readStateFile, writeStateFile } from '../file-write.ts';
import { readState } from '../state.ts';
import { isPresenceBinding } from '../daemon/presence/contract.ts';
import { blockHookCommand, type BlockHookIdentity } from './block-hooks.ts';
import { parseToml } from './toml.ts';
import { shellQuote } from '../profiles/profile.ts';
import { seatRunner } from './seat-program.ts';
import { readShellWords } from './shell-words.ts';
import type { BlockHook } from '../daemon/presence/block-hook-payload.ts';
import { ignoreProblem } from './project-config.ts';

const START = '# TeamCLI observational seat hooks begin\n';
const END = '# TeamCLI observational seat hooks end\n';
export function vibeBlockHooks(identity: BlockHookIdentity, home: string): string {
  const runner = seatRunner(home);
  const command = `${shellQuote(runner.command)} ${shellQuote(runner.entry)}`;
  const entry = (name: string, type: string, hook: BlockHook, match?: string) =>
    `[[hooks]]\nname = ${JSON.stringify(`teamcli-seat-${name}`)}\ntype = ${JSON.stringify(type)}\ncommand = ${JSON.stringify(blockHookCommand(identity, command, hook))}\nstrict = false\n${match ? `match = ${JSON.stringify(match)}\n` : ''}\n`;
  return START
    + entry('block', 'notification', 'vibe-permission', 're:^(approval_requested|question_asked)$')
    + entry('end', 'notification', 'vibe-turn-end', 're:^(turn_completed|turn_failed)$')
    + entry('turn', 'pre_agent', 'vibe-turn-start', 'main')
    + entry('start', 'session_start', 'vibe-start') + END;
}

/** A lobby may contain only this complete generated file, never additional project hooks. */
export function ownVibeBlockHooks(text: string, home: string, root: string | undefined): boolean {
  if (root === undefined) return false;
  try {
    const hooks = parseToml(text).hooks;
    if (!Array.isArray(hooks) || hooks.length === 0) return false;
    const command = (hooks[0] as Record<string, unknown>).command;
    if (typeof command !== 'string') return false;
    const read = readShellWords(command);
    if ('unreadable' in read || read.words.some((word) => word.expands)) return false;
    const words = read.words.map((word) => word.text);
    const [dir, session, seat, binding] = [words[4], words[6], words[8], words[10]];
    if (!dir || !session || !seat || !isPresenceBinding(binding)
      || dir !== join(realpathSync(root), '.agents')) return false;
    if (readState(dir).sessions[session]?.seats[seat]?.presence_binding !== binding) return false;
    return text === vibeBlockHooks({ dir, session, seat, binding }, home);
  } catch { return false; }
}

export function installVibeBlockHooks(input: { cwd: string; settings: string; dir: string; session: string; seat: string; home: string }): string | null {
  try {
    const marker = JSON.parse(readStateFile(input.settings, undefined, dirname(input.settings)) ?? 'null');
    const binding = readState(input.dir).sessions[input.session]?.seats[input.seat]?.presence_binding;
    if (!isPresenceBinding(binding) || marker?.cli !== 'vibe' || marker.dir !== input.dir
      || marker.session !== input.session || marker.seat !== input.seat || marker.binding !== binding) return 'its block hook has no current launch binding';
    const ignored = ignoreProblem(input.cwd, '.vibe/hooks.toml');
    if (ignored !== null) return ignored;
    const folder = join(input.cwd, '.vibe');
    try { mkdirSync(folder, { mode: 0o700 }); } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error; }
    const stat = lstatSync(folder);
    if (!stat.isDirectory() || (process.getuid !== undefined && stat.uid !== process.getuid())) return 'its block-hook folder is unsafe';
    const path = join(folder, 'hooks.toml');
    try {
      const file = lstatSync(path);
      if (!file.isFile() || file.nlink !== 1 || (process.getuid !== undefined && file.uid !== process.getuid())) return 'its block-hook file is unsafe';
    } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    let before = readStateFile(path, undefined, input.cwd) ?? '';
    parseToml(before);
    const identity = { dir: input.dir, session: input.session, seat: input.seat, binding };
    const at = before.indexOf(START);
    if (at >= 0) {
      const end = before.indexOf(END, at);
      const old = before.slice(at, end + END.length);
      const prior = old.match(/--binding (prs_[a-f0-9]{12}) --event/)?.[1];
      if (end < 0 || !prior || old !== vibeBlockHooks({ ...identity, binding: prior }, input.home)) return 'its previous generated block hooks changed; they were left as they are';
      before = before.slice(0, at) + before.slice(end + END.length);
    }
    if (before.includes(START) || before.includes(END)) return 'its generated block hook markers are ambiguous';
    const user = parseToml(before);
    if (Array.isArray(user.hooks) && user.hooks.some((hook) => hook && typeof hook === 'object'
      && typeof (hook as Record<string, unknown>).name === 'string'
      && String((hook as Record<string, unknown>).name).startsWith('teamcli-seat-'))) return 'a project hook already uses a generated block-hook name';
    const next = `${before}${before.endsWith('\n') || before === '' ? '' : '\n'}${vibeBlockHooks(identity, input.home)}`;
    parseToml(next);
    writeStateFile(path, next, { root: input.cwd });
    return null;
  } catch { return 'its project block hooks could not be safely preserved; screen checks remain the backstop'; }
}
