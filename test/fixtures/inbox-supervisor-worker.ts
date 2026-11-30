import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { inboxWorkerStreams, INBOX_RELOAD_EXIT, isInboxWorker, SERVE_REPLACEMENT_ENV, superviseInbox } from '../../src/mcp/supervisor.ts';

const args = process.argv.slice(2);
const mode = args[0];
const epoch = 'run_0123456789ab';

async function run(): Promise<number> {
  if (!isInboxWorker()) return superviseInbox(process.execPath, fileURLToPath(import.meta.url), args);
  const worker = inboxWorkerStreams();
  const replacement = process.env[SERVE_REPLACEMENT_ENV] === '1';
  const runningEpoch = args[args.indexOf('--epoch') + 1];
  const info = { pid: process.pid, parent: process.ppid, epoch: runningEpoch, replacement };
  try {
    if (mode === 'unaccepted' && !replacement) {
      const message = once(process, 'message');
      process.send?.({ kind: 'read' });
      const [input] = await message;
      if (input.kind !== 'line') throw new Error('test expected an unaccepted line');
      await worker.reload(epoch);
      return INBOX_RELOAD_EXIT;
    }
    if (mode === 'signal') {
      const signal = once(process, 'SIGTERM');
      worker.streams.write(JSON.stringify({ ...info, line: 'ready' }));
      await signal;
      worker.streams.write(JSON.stringify({ ...info, line: 'stopping' }));
      await worker.reload(epoch);
      return INBOX_RELOAD_EXIT;
    }
    if (mode === 'unannounced') return INBOX_RELOAD_EXIT;
    for await (const line of worker.streams.lines) {
      worker.streams.write(JSON.stringify({ ...info, line }));
      if (line === 'crash') return 17;
      if (line.startsWith('install-')) {
        await worker.reload(epoch);
        return INBOX_RELOAD_EXIT;
      }
    }
    return 0;
  } finally {
    worker.disconnect();
  }
}

process.exitCode = await run();
