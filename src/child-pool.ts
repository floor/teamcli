// FIFO slots held until an awaited child has exited, shared by every route in one host.
import type { ChildOptions } from './child.ts';
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';

export type ChildPool = {
  run<T>(options: ChildOptions & { timeoutMs: number }, operation: (options: ChildOptions) => Promise<T>): Promise<T>;
  /** Legacy synchronous readers cannot wait on this event loop. They take a free slot or
   *  defer without starting a child; the awaited conversion can queue them normally. */
  runSync<T>(operation: () => T): T;
};

const activePool = new AsyncLocalStorage<ChildPool>();
export const currentChildPool = (): ChildPool | undefined => activePool.getStore();
export function withChildPool<T>(pool: ChildPool, operation: () => T): T {
  return activePool.run(pool, operation);
}

export function childPool(limit: number, options: { longPollLimit?: number } = {}): ChildPool {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('a child pool requires a positive whole limit');
  const longPollLimit = options.longPollLimit ?? limit;
  if (!Number.isSafeInteger(longPollLimit) || longPollLimit < 1 || longPollLimit > limit) throw new Error('a long-poll limit must fit the child pool');
  let running = 0;
  let longPolls = 0;
  const queue: { longPoll: boolean; dispatch: () => void }[] = [];
  const pump = (): void => {
    while (running < limit && queue.length > 0) {
      const at = queue.findIndex(entry => !entry.longPoll || longPolls < longPollLimit);
      if (at < 0) break;
      queue.splice(at, 1)[0]!.dispatch();
    }
  };
  return {
    runSync<T>(operation: () => T): T {
      if (running >= limit) throw Object.assign(new Error('all read child slots are occupied; the synchronous read is deferred'), { code: 'ETIMEDOUT' });
      running++;
      try { return operation(); } finally { running--; pump(); }
    },
    run<T>(options: ChildOptions & { timeoutMs: number }, operation: (options: ChildOptions) => Promise<T>): Promise<T> {
      const deadline = performance.now() + options.timeoutMs;
      const longPoll = options.longPoll === true;
      return new Promise<T>((resolve, reject) => {
        let waiting = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const cleanup = (): void => {
          if (timer !== undefined) clearTimeout(timer);
          options.signal?.removeEventListener('abort', abort);
        };
        const leave = (error: Error): void => {
          if (!waiting) return;
          waiting = false;
          const at = queue.findIndex(entry => entry.dispatch === dispatch);
          if (at >= 0) queue.splice(at, 1);
          cleanup();
          reject(error);
        };
        const abort = (): void => leave(Object.assign(new Error('the queued child read was aborted'), { code: 'ABORT_ERR' }));
        const expired = (): void => leave(Object.assign(new Error('the child read deadline expired while waiting for a slot'), { code: 'ETIMEDOUT', killed: true }));
        const start = (): void => {
          if (!waiting) return;
          if (options.signal?.aborted) { abort(); return; }
          const left = Math.floor(deadline - performance.now());
          if (left < 1) { expired(); return; }
          waiting = false;
          cleanup();
          running++;
          if (longPoll) longPolls++;
          // A slot ends at the child runner's settled/reaped answer, never on a queue timer.
          void Promise.resolve().then(() => operation({ ...options, timeoutMs: left }))
            .then(resolve, reject).finally(() => { running--; if (longPoll) longPolls--; pump(); });
        };
        // A release can be called by another route. Restore the waiting route's async context
        // before starting its child: root diagnostics and proof/read budgets are route-local.
        const dispatch = AsyncResource.bind(start);
        options.signal?.addEventListener('abort', abort, { once: true });
        if (options.signal?.aborted) { abort(); return; }
        timer = setTimeout(expired, Math.max(0, options.timeoutMs));
        queue.push({ dispatch, longPoll });
        pump();
      });
    },
  };
}
