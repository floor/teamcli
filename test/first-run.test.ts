// A new user, from an empty home to a first answer: `team init`, `team up`, then `team send
// --wait`. With the fake claude; the real five minutes, with a real CLI and a person, is for the
// acceptance week.
import { afterAll, expect, test } from 'bun:test';
import { machine, teamRunner } from './sandbox.ts';

const box = machine();
const team = teamRunner(box);
afterAll(async () => { await team(['daemon', 'stop']); });

test('init, up, then one send that waits, gives the answer, with no other step', async () => {
  const start = Date.now();
  const made = await team(['init', 'demo']);
  expect({ code: made.code, err: made.err }).toEqual({ code: 0, err: '' });
  // Its entity is made the first time, named for the account.
  expect(made.out).toBe('demo is ready in tester, for ~/project\nnext: team up @demo');
  expect((await team(['up', '@demo'])).code).toBe(0);
  const asked = await team(['send', 'lead', 'hello', '--wait']);
  expect({ code: asked.code, out: asked.out }).toEqual({ code: 0, out: 'ok: hello' });
  expect(Date.now() - start).toBeLessThan(60_000);
}, 90_000);
