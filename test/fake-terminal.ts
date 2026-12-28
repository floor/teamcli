// An interactive Claude Code, as far as TeamCLI can tell from outside: it runs in tmux, joins
// TalkyAI under TALKY_SEAT, as Claude's TalkyAI hooks would, and says its presence. It writes what
// it was started with to `.terminal.json` in its folder. Orders come as files in that folder:
// `dialog` (a dialog opens), `answer` (it closes), `quit` (the CLI ends).
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import { Hub } from '../src/talky.ts';

const cwd = process.cwd();
const seat = process.env.TALKY_SEAT ?? '';
writeFileSync(`${cwd}/.terminal.json`, JSON.stringify({
  author: process.env.GIT_AUTHOR_NAME, ghDir: process.env.GH_CONFIG_DIR, global: process.env.GIT_CONFIG_GLOBAL,
  argv: process.argv.slice(2), seat, mark: process.env.TEAM_TURN ?? null, talkyHome: process.env.TALKYAI_HOME ?? null,
}));
const hub = new Hub(process.env.TALKYAI_HOME!);
if (!existsSync(`${cwd}/no-join`)) {
  await hub.join(seat, { pid: process.pid, cwd, machine: 'test' });
  await hub.presence(seat, 'idle');
}
let blocked = false;
for (;;) {
  await Bun.sleep(50);
  if (existsSync(`${cwd}/quit`)) {
    unlinkSync(`${cwd}/quit`);
    process.exit(0);
  }
  if (!blocked && existsSync(`${cwd}/dialog`)) {
    blocked = true;
    await hub.presence(seat, 'blocked');
    await hub.away(seat, 'permission prompt');
  }
  if (blocked && existsSync(`${cwd}/answer`)) {
    blocked = false;
    unlinkSync(`${cwd}/dialog`);
    unlinkSync(`${cwd}/answer`);
    await hub.away(seat, null);
    await hub.presence(seat, 'idle');
  }
}
