// Synthetic wake child only. No terminal host, CLI, credentials or live session is read.
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { serveWakeChild } from '../../src/daemon/wake/child.ts';
import { readWakeInherit } from '../../src/daemon/wake/token.ts';
import { deliverTypedWake, type TypedWakeHost } from '../../src/send/typed-wake.ts';

const inherited = readWakeInherit(process.env.HOME ?? '', process.argv[3] ?? '');
if (inherited.kind !== 'ok') throw new Error(inherited.why);
const request = inherited.request;
const frames = join(import.meta.dir, 'antigravity', '1.4.12');
const idle = readFileSync(join(frames, 'idle.txt'), 'utf8');
const working = readFileSync(join(frames, 'working-synthetic.txt'), 'utf8');
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
// Builder-1's reproduction: both 3 s idle reads and the 9.2 s prompt are legal under the
// existing 10 s host deadline, but their sum exceeds the former 15 s child deadline.
const IDLE_READ_MS = 3_000;
const PROMPT_MS = 9_200;
// The peer takes no synthetic host delay: its delivery must finish while receiver is busy.
const delayed = request.seat === 'receiver';
let submitted = false;
const host: TypedWakeHost = {
  read: async () => {
    // Both initial reads finish well inside the real host's 10 s per-call deadline.
    if (delayed && !submitted) await wait(IDLE_READ_MS);
    return submitted ? working : idle;
  },
  type: () => { throw new Error('an agent-prompt wake must not paste'); },
  enter: () => { throw new Error('an agent-prompt wake must not press Enter'); },
  prompt: async (_pane, text) => {
    writeFileSync(`${request.dropPath}.synthetic-stage`, 'prompt-started', { mode: 0o600 });
    // Still within that same host deadline; together the legal calls exceed the kill budget.
    if (delayed) await wait(PROMPT_MS);
    writeFileSync(`${request.dropPath}.synthetic-received`, text, { mode: 0o600 });
    submitted = true;
    return true;
  },
  wait,
};
const outcome = await serveWakeChild(request, {
  agents: () => [{ name: request.seat, pane: `fixture-${request.seat}` }],
  processes: () => ({ shell: 111, foreground: [222] }),
  walk: deliverTypedWake,
  wakeHost: () => host,
  now: () => new Date(),
});
writeFileSync(`${request.dropPath}.synthetic-outcome`, JSON.stringify(outcome), { mode: 0o600 });
