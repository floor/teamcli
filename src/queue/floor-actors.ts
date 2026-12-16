// The live actors of a root, read for the activation check (rfc-event-comms §3, steps E6 and E7b).
//
// E7b revision 3: a stamped record lives only where no level-2 code lists or opens it (the
// `send-stamped/` tree), so an older inbox server or watch still running can never read, expose
// or settle one. Activation therefore needs only the machine daemon at the floor: it hosts the
// delivery legs, the watches, the wake and retry workers and the send host, one build. The daemon
// is read from its state record; a record that cannot be read is no proof (null: fail closed).
import { pidAlive } from '../mcp/inbox.ts';
import { readDaemonCoreIdentity } from '../daemon/state.ts';
import type { FloorActor } from './floor.ts';

/** The live actors for `root` (the daemon only); null when core daemon identity cannot be read. */
export function liveFloorActors(root: string, home: string): FloorActor[] | null {
  void root;
  const daemon = readDaemonCoreIdentity(home);
  if (daemon.kind === 'unreadable') return null;
  if (daemon.kind !== 'ok' || !pidAlive(daemon.identity.pid)) return [];
  return [{ kind: 'daemon', name: 'daemon', pid: daemon.identity.pid, build: daemon.identity.version, level: daemon.identity.floorLevel }];
}
