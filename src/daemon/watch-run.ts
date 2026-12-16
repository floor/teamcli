// The production binding of a hosted watch: the shared watch loop, run inside the daemon
// process over the real read sources, with every mutating source closed. It is not a second
// loop and it re-implements none of the loop's checks.

import type { Io } from '../io.ts';
import type { BrokerWorkSource } from '../idle_work.ts';
import { activateDeadPaneWatchAsync, realWatchSources, runWatch, type WatchSources } from '../commands/watch.ts';
import type { WorkPush } from '../watch/dispatch.ts';
import type { HostedLoop } from '../watch/hosted.ts';
import type { HostedRoute } from './routes.ts';
import { startArrivalWake } from '../watch/arrival-wake.ts';
import { startSeatNoticeWake } from '../watch/seat-notice-wake.ts';
import { join } from 'node:path';
import { agentListAsync } from '../herdr.ts';
import { withChildRoot } from '../diagnostics/child-steps.ts';

export type HostedWatchRunInput = {
  route: HostedRoute;
  /** The daemon's log: the loop's own lines go here, never to a terminal or a pane. */
  log(text: string): void;
  /** The verified admitted sender, when one has been injected. Absent, no outbound effect. */
  pushWork?: WorkPush;
  /** Test seam: the read sources that stand in for the real ones. */
  base?: WatchSources;
  /** Test seam: the process id the loop's reads record. */
  pid?: number;
  /** The owning daemon's fresh per-seat answer for this route's presence channels, when it
   *  hosts them: the argument is a declared seat name. */
  presenceChannelHealthy?: (seat: string) => boolean;
  /** The owning daemon's measured reason for a seat channel it answered unhealthy, when it hosts
   *  presence: display detail for the stuck report's notice. */
  presenceChannelReason?: (seat: string) => string | null;
  /** The owning daemon's broker reader, when it hosts the broker: the watch counts a tracker
   *  team's takeable work from the snapshot it returns and never opens the socket itself. */
  brokerWork?: BrokerWorkSource;
};

/**
 * The sources a hosted loop runs with: every read stays the production read, and every write
 * that could reach a person — typing, a key, a notice, a workspace, a sidebar line, a bus
 * event, a queued swap — is closed. `home` stays as the base has it: readings, the approval
 * store and the mailbox are read, and the gates in `runWatch` decide what hosted may write.
 */
export function hostedWatchSources(
  route: HostedRoute,
  loop: HostedLoop,
  base: WatchSources,
  pushWork?: WorkPush,
  pid?: number,
  presenceChannelHealthy?: (seat: string) => boolean,
  presenceChannelReason?: (seat: string) => string | null,
  brokerWork?: BrokerWorkSource,
): WatchSources {
  return {
    ...base,
    pid: pid ?? base.pid,
    hosted: loop,
    startedBy: 'daemon',
    ownPane: undefined,
    typeText: () => false,
    pressEnter: () => false,
    sendKey: () => false,
    // The one write kept: the profile-gated typed wake, which the shared module bounds with two
    // idle reads, a guarded Enter and its own working-screen acknowledgement. The raw writers
    // above stay closed; a seat whose profile declares no wake never reaches this seam.
    typedWake: base.typedWake,
    // The one key besides it: one clear of a box holding exactly the seat's own wake line.
    clearWakeLine: base.clearWakeLine,
    notify: () => {},
    notifyRouteLoss: base.notify,
    createWorkspace: undefined,
    paneRun: undefined,
    closeWorkspace: undefined,
    renameWorkspace: () => true,
    reportDisplayAgent: () => true,
    stopSeat: undefined,
    removeWorktree: undefined,
    swapSources: undefined,
    restartSeat: undefined,
    busSubscribe: undefined,
    busPublish: undefined,
    onBusEvent: undefined,
    onBusGap: undefined,
    // The loop's waits are the host's own: a sleep ends at the next tick at or after its due
    // instant, and a stop ends both at once.
    sleep: (ms) => loop.wait(ms).then(() => undefined),
    // The loop's wait between passes is the one a nudge may end (`HostedLoop.nudge`); every
    // sleep inside a pass, the typing path's included, runs its full time.
    wait: (seconds, _onTick, reason) => loop.wait(seconds * 1000, { between: true, ...(reason === undefined ? {} : { reason }) }),
    pushWork,
    ...(presenceChannelHealthy === undefined ? {} : { presenceChannelHealthy }),
    ...(presenceChannelReason === undefined ? {} : { presenceChannelReason }),
    // A base source never brings a broker reader into a hosted loop: the daemon's own reader is
    // the only one, and it is absent unless this daemon hosts the broker.
    ...(brokerWork === undefined ? {} : { brokerWork }),
  };
}

export function hostedWatchRun(input: HostedWatchRunInput): (loop: HostedLoop) => Promise<number> {
  const base = input.base ?? realWatchSources;
  const io: Io = {
    stdout: (text) => void input.log(text),
    stderr: (text) => void input.log(text),
    // The route's checkout is the pass's working directory; no other checkout is ever read.
    cwd: input.route.root,
    // A hosted watch is its own identity: it inherits no TEAM_* placement from the daemon's
    // launcher, and the front refusals that read placement are bypassed by the hosted source.
    env: {},
    stdinIsTTY: false,
    stdoutIsTTY: false,
    stderrIsTTY: false,
  };
  return (loop) => withChildRoot(input.route.root, async () => {
    const sources = hostedWatchSources(
      input.route,
      loop,
      base,
      input.pushWork,
      input.pid,
      input.presenceChannelHealthy,
      input.presenceChannelReason,
      input.brokerWork,
    );
    // A dead pane watch is released before the loop, so the hosted watch runs as the active
    // one. A live pane watch is left recorded and the loop stands by for it. No pane is started.
    await activateDeadPaneWatchAsync(input.route.root, input.route.session, sources);
    // A stamped message for a Claude seat no proven channel reaches starts the next pass now
    // (src/watch/arrival-wake.ts); the pass keeps every typed-key check it always runs.
    const nudge = loop.nudge;
    const closeWake = nudge === undefined || base.home === undefined
      ? null
      : startArrivalWake({ root: input.route.root, session: input.route.session, home: base.home, nudge: () => nudge.call(loop) });
    // A seat that stops working starts the next pass now, for its lead's notice.
    const closeNoticeWake = nudge === undefined
      ? null
      : startSeatNoticeWake({
          stateDir: join(input.route.root, '.agents'),
          session: input.route.session,
          nudge: () => nudge.call(loop),
          // A hosted scene with its own sources reads no real terminal host.
          ...(input.base === undefined ? {
            probe: async () => (await agentListAsync(input.route.session, { timeoutMs: 2_000 }))
              ?.flatMap((agent) => (typeof agent.name === 'string' && agent.name !== '' ? [{ name: agent.name, status: agent.status ?? 'unknown' }] : [])) ?? null,
          } : {}),
        });
    try {
      return await runWatch([], io, sources);
    } finally {
      closeWake?.();
      closeNoticeWake?.();
    }
  });
}
