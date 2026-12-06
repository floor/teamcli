import { expect, test } from 'bun:test';
import { seatMailRequest, sameWallPeer } from '../src/containment/seat-mail.ts';

test('a wall sends literal text and reads only its own inbox', () => {
  expect(seatMailRequest(['send', 'lead', '$(touch example)\nsecond line'])).toEqual({
    op: 'send', to: 'lead', text: '$(touch example)\nsecond line',
  });
  expect(seatMailRequest(['drops', '--read'])).toEqual({ op: 'inbox' });
  for (const argv of [
    ['send', 'lead', '--file', '/etc/passwd'], ['send', 'lead', '-'],
    ['send', 'lead', 'hello', '--general', '/tmp/grant'], ['drops', '--read', '--seat', 'peer'],
  ]) expect(seatMailRequest(argv)).toBeNull();
});

test('same UID alone, a reused PID and a retired generation cannot prove placement', () => {
  const birth = { ppid: 100, uid: 500, startSec: 200n, startUsec: 2n };
  const peer = { pid: 101, uid: 500 };
  expect(sameWallPeer(500, peer, birth, birth, true)).toBe(true);
  expect(sameWallPeer(500, peer, birth, birth, false)).toBe(false);
  expect(sameWallPeer(500, peer, birth, { ...birth, startUsec: 3n }, true)).toBe(false);
  expect(sameWallPeer(500, peer, birth, { ...birth, ppid: 1 }, true)).toBe(false);
  expect(sameWallPeer(500, { ...peer, uid: 501 }, birth, birth, true)).toBe(false);
});
