import { once } from 'node:events';
import type { Readable, Writable } from 'node:stream';

/** Push-hop design: strict 64 KiB NDJSON frames, including a partial unterminated line. */
export const ALARM_LINE_BYTES = 64 * 1024;
/** Same filename alphabet as both existing signed outboxes and their ack commands. */
export const ALARM_ACK_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;
/** Decision: a batch of 256 maximum-length ids fits within the 64 KiB frame allowance. */
export const ALARM_ACK_BATCH = 256;

export async function readAlarmFrames(input: Readable, consume: (frame: unknown) => Promise<void>): Promise<void> {
  let pending = Buffer.alloc(0);
  for await (const chunk of input) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let start = 0;
    for (let at = 0; at < bytes.length; at += 1) {
      if (bytes[at] !== 10) continue;
      if (pending.length + at - start > ALARM_LINE_BYTES) throw new Error('an alarm stream line exceeds 64 KiB');
      const line = Buffer.concat([pending, bytes.subarray(start, at)]);
      pending = Buffer.alloc(0);
      start = at + 1;
      if (line.length === 0) throw new Error('an alarm stream line is empty');
      await consume(JSON.parse(line.toString('utf8')));
    }
    if (pending.length + bytes.length - start > ALARM_LINE_BYTES) throw new Error('an alarm stream line exceeds 64 KiB');
    pending = Buffer.concat([pending, bytes.subarray(start)]);
  }
  if (pending.length !== 0) throw new Error('the alarm stream ended inside a line');
}

export async function writeAlarmFrame(output: Writable, value: unknown): Promise<boolean> {
  const text = JSON.stringify(value);
  if (Buffer.byteLength(text) > ALARM_LINE_BYTES) return false;
  // Await each drain: neither side accumulates an unbounded queue of acknowledgements.
  if (!output.write(`${text}\n`)) await once(output, 'drain');
  return true;
}

export function alarmAckIds(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.length <= ALARM_ACK_BATCH
    // `$` alone also matches before a final newline; acknowledgements require the whole id.
    && value.every(id => typeof id === 'string' && ALARM_ACK_ID.exec(id)?.[0] === id);
}
