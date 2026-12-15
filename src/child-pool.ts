// FIFO slots held until an awaited child has exited, shared by every route in one host.
import type { ChildOptions } from './child.ts';
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';

export type ChildPool = {
  run<T>(options: ChildOptions & { timeoutMs: number }, operation: (options: ChildOptions) => Promise<T>): Promise<T>;
};

const activePool = new AsyncLocalStorage<ChildPool>();
export const currentChildPool = (): ChildPool | undefined => activePool.getStore();
export function withChildPool<T>(pool: ChildPool, operation: () => T): T {
  return activePool.run(pool, operation);
}

export function childPool(limit: number): ChildPool {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('a child pool requires a positive whole limit');
  let running = 0;
  const queue: (() => void)[] = [];
  const pump = (): void => {
    while (running < limit && queue.length > 0) queue.shift()!();
  };
  return {
    run<T>(options: ChildOptions & { timeoutMs: number }, operation: (options: ChildOptions) => Promise<T>): Promise<T> {
      const deadline = performance.now() + options.timeoutMs;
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
          const at = queue.indexOf(dispatch);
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
          // A slot ends at the child runner's settled/reaped answer, never on a queue timer.
          void Promise.resolve().then(() => operation({ ...options, timeoutMs: left }))
            .then(resolve, reject).finally(() => { running--; pump(); });
        };
        // A release can be called by another route. Restore the waiting route's async context
        // before starting its child: root diagnostics and proof/read budgets are route-local.
        const dispatch = AsyncResource.bind(start);
        options.signal?.addEventListener('abort', abort, { once: true });
        if (options.signal?.aborted) { abort(); return; }
        timer = setTimeout(expired, Math.max(0, options.timeoutMs));
        queue.push(dispatch);
        pump();
      });
    },
  };
}
