import { describe, expect, test } from 'bun:test';
import { previewWall } from '../src/containment/linux-wall.ts';
import { ContainmentSupervisor } from '../src/containment/supervisor.ts';

const workspace = '/home/pilot/workspace';
const packageRoot = '/home/pilot/runtime';
const good = {
  folders: { read: [workspace], write: [workspace] },
  detachedRoot: '/home/pilot',
  cwd: workspace,
  runtime: [{ source: packageRoot, target: '/runtime' }],
  command: ['/runtime/example', 'literal $()'],
};

const empty = (_path: string) => null;
// The host's credential helpers are injected, so the plan does not depend on which helpers the
// machine running the suite has installed.
const helper = '/usr/lib/git-core/git-credential-store';
const oneHelper = () => [helper];

describe('Linux wall preview', () => {
  test('plans a private outer wall from explicit roots without touching the seat', () => {
    const plan = previewWall(good, empty, oneHelper) as { kind: string; args: string[] };
    expect(plan.kind).toBe('planned');
    const mask = plan.args.indexOf(helper);
    expect(plan.args.slice(mask - 2, mask + 1)).toEqual(['--ro-bind', '/dev/null', helper]);
    for (const word of ['--unshare-all', '--disable-userns', '--clearenv', '--proc', '--info-fd']) {
      expect(plan.args).toContain(word);
    }
    expect(plan.args.indexOf('--share-net')).toBeGreaterThan(plan.args.indexOf('--unshare-all'));
    const resolver = plan.args.indexOf('/etc/resolv.conf');
    expect(plan.args.slice(resolver - 1, resolver + 2)).toEqual(['--ro-bind-try', '/etc/resolv.conf', '/etc/resolv.conf']);
    expect(plan.args.slice(-3)).toEqual(['--', '/runtime/example', 'literal $()']);
    expect(plan.args.join(' ')).not.toContain('SSH_AUTH_SOCK');
  });

  test('missing folders, out-of-scope writes, host temp and planted controls are reported', () => {
    for (const input of [
      { ...good, folders: undefined },
      { ...good, folders: { read: [workspace], write: ['/home/pilot/peer'] } },
      { ...good, folders: { read: ['/tmp'], write: ['/tmp'] }, cwd: '/tmp' },
    ]) {
      expect(previewWall(input, empty)).toMatchObject({ kind: 'unavailable' });
    }
    expect(previewWall(good, () => 'a checkout control is visible')).toMatchObject({
      kind: 'unavailable', reason: 'a checkout control is visible',
    });
    const unmaskable = () => { throw new Error('an installed host credential helper cannot be masked'); };
    expect(previewWall(good, empty, unmaskable)).toMatchObject({
      kind: 'unavailable', reason: 'an installed host credential helper could not be masked',
    });
  });
});

describe('host containment fleet', () => {
  const seat = { team: 'example', seat: 'worker' };
  const sibling = { team: 'example', seat: 'sibling' };
  const launch = { pid: 40, birth: 300, pidNamespace: 'pid:[41]', mountNamespace: 'mnt:[42]' };
  const outside = { pidNamespace: 'pid:[1]', mountNamespace: 'mnt:[2]' };

  test('binds a private generation to independent host process evidence, and invalidates stale peers', () => {
    const fence = new ContainmentSupervisor(outside);
    const token = fence.reserve(seat, 'walled');
    expect(fence.holdsWalledReservation(token)).toBe(true);
    const info = '{"child-pid":40,"pid-namespace":41,"mnt-namespace":42}';
    expect(fence.publish(token, info, 20, () => ({ ...launch, ancestors: [20] }))).toBe(true);
    const census = { authoritative: true, live: [seat] };
    expect(fence.snapshot(census, (pid) => pid === 40 ? launch : null)).toMatchObject({
      complete: true, readyForBroker: false, seats: [{ state: 'walled', generation: token.generation }],
    });
    expect(fence.snapshot(census, () => ({ ...launch, birth: 301 }))).toMatchObject({
      complete: false, readyForBroker: false, seats: [{ state: 'unknown' }],
    });
    expect(fence.retire(token)).toBe(true);
    expect(fence.holdsWalledReservation(token)).toBe(false);
    expect(fence.publish(token, info, 20, () => ({ ...launch, ancestors: [20] }))).toBe(false);
  });

  test('a tampered pipe, sibling, or census gap leaves the broker gate closed', () => {
    const fence = new ContainmentSupervisor(outside);
    const token = fence.reserve(seat, 'walled');
    expect(fence.publish(token, '{"child-pid":40,"pid-namespace":41,"mnt-namespace":43}', 20,
      () => ({ ...launch, ancestors: [20] }))).toBe(false);
    expect(fence.publish(token, '{"child-pid":40,"pid-namespace":41,"mnt-namespace":42}', 20,
      () => ({ ...launch, ancestors: [99] }))).toBe(false);
    expect(fence.snapshot({ authoritative: true, live: [seat, sibling] }, () => launch)).toMatchObject({
      complete: false, readyForBroker: false,
      seats: [{ state: 'starting' }, { state: 'unknown' }],
    });
  });

  test('broker admission stays open until the host proves the census and reserves all starts', () => {
    let owned = true;
    const census = { authoritative: true, live: [seat] };
    const seen = (pid: number) => pid === launch.pid ? { ...launch, ancestors: [20] } : null;
    const fence = new ContainmentSupervisor(outside, {
      census: () => census,
      controlsAdmission: () => owned,
      read: seen,
    });
    expect(fence.requireWalls()).toBe(false);
    const token = fence.reserve(seat, 'walled');
    expect(fence.publish(token, '{"child-pid":40,"pid-namespace":41,"mnt-namespace":42}', 20, seen)).toBe(true);
    expect(fence.linearFleet().plan).toBe('open');
    expect(fence.requireWalls()).toBe(true);
    expect(fence.linearFleet()).toMatchObject({
      plan: 'closed', running: [{ generation: token.generation, contained: true }], starting: [],
    });
    expect(() => fence.reserve(sibling, 'unwalled')).toThrow('wall is required');
    owned = false;
    expect(fence.linearFleet().plan).toBe('open');
    expect(() => fence.reserve(sibling, 'unwalled')).toThrow('wall is required');
  });

  test('a peer needs both namespaces and live ancestry in this generation', () => {
    const fence = new ContainmentSupervisor(outside);
    const token = fence.reserve(seat, 'walled');
    const seen = (pid: number) => {
      if (pid === launch.pid) return { ...launch, ancestors: [20] };
      if (pid === 50) return { ...launch, pid, ancestors: [launch.pid] };
      if (pid === 51) return { ...launch, pid, mountNamespace: outside.mountNamespace, ancestors: [launch.pid] };
      return { ...launch, pid, ancestors: [20] };
    };
    expect(fence.publish(token, '{"child-pid":40,"pid-namespace":41,"mnt-namespace":42}', 20, seen)).toBe(true);
    expect(fence.matchesPeer(token, 50, seen)).toBe(true);
    expect(fence.matchesPeer(token, 51, seen)).toBe(false);
    expect(fence.matchesPeer(token, 52, seen)).toBe(false);
    fence.retire(token);
    expect(fence.matchesPeer(token, 50, seen)).toBe(false);
  });

});
