import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { advanceOwnedEventAppend, EventOffset, eventOffsetsSteps, type SealedOffsetSource } from '../src/bus/offsets.ts';
import type { SignedEventRecord } from '../src/bus/log.ts';

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive:true, force:true }); });
const record = (seq:number, signature='verified'):SignedEventRecord => ({ signature,
  payload:{v:1,seq,ts:'2026-12-16T00:00:00Z',kind:'seat.working',record_id:`record-${seq}`,session:'synthetic'} });
const line = (seq:number, signature='verified') => `${JSON.stringify(record(seq, signature))}\n`;
function world(sealed=true) {
  const dir=realpathSync(mkdtempSync(join(tmpdir(),'signed-prefix-'))); dirs.push(dir);
  const closed=join(dir,'events.jsonl.1'), live=join(dir,'events.jsonl');
  writeFileSync(closed,line(1),{mode:0o600}); writeFileSync(live,line(2),{mode:0o600});
  let sidecars=0, parsed=0;
  const source:SealedOffsetSource={digest:'synthetic-verified-seal',*entries(slot) {
    sidecars++; const p=record(1).payload;
    yield new EventOffset({seq:p.seq,kind:p.kind,record_id:p.record_id,session:p.session},slot,0,Buffer.byteLength(line(1))-1);
  }};
  // This layer receives a verifier from log.ts. The stand-in accepts exactly
  // its synthetic verified marker; integration seal/signature scenes exercise
  // the real cryptography separately. Count sidecar iterations explicitly.
  const parse=(text:string) => { parsed++; const r=JSON.parse(text) as SignedEventRecord; return r.signature==='verified'?r:null; };
  const read=() => {
    const steps=eventOffsetsSteps([closed,live],parse,{scope:'synthetic-signed',verifyPrefix:true,
      ...(sealed?{sealed:new Map([[closed,source]])}:{})});
    let next=steps.next(); while(!next.done) next=steps.next(); return next.value;
  };
  const foreign=(text:string,replace=false) => execFileSync(process.execPath,['--eval',
    `import {${replace?'writeFileSync':'appendFileSync'}} from 'node:fs'; ${replace?'writeFileSync':'appendFileSync'}(process.argv[1],process.argv[2]);`,live,text],
    {env:{PATH:process.env.PATH}});
  return {read,foreign,live,counts:()=>({sidecars,parsed}),reset:()=>{sidecars=0;parsed=0;}};
}

test('a foreign signed active append replays zero unchanged sealed sidecars', () => {
  const w=world(); expect(w.read().entries.length).toBe(2); expect(w.counts().sidecars).toBe(1);
  w.reset(); w.foreign(line(3)); const next=w.read();
  expect([...next.entries].map(row=>row.seq)).toEqual([1,2,3]);
  expect(w.counts()).toEqual({sidecars:0,parsed:2});
});

test('an unknown signed active change rechecks the entire active prefix', () => {
  const w=world(); w.read(); w.reset();
  w.foreign(line(2,'rejected')+line(3),true); const next=w.read();
  expect([...next.entries].map(row=>row.seq)).toEqual([1,3]); expect(next.unverified).toBe(1);
  expect(w.counts()).toEqual({sidecars:0,parsed:2});
});

test('an owned append still advances the verified active hash after a foreign append', () => {
  const w=world(); w.read(); w.foreign(line(3)); const beforeIndex=w.read();
  const before=statSync(w.live), bytes=Buffer.from(line(4)); appendFileSync(w.live,bytes); const after=statSync(w.live);
  expect(advanceOwnedEventAppend(beforeIndex,record(4),bytes,before,after,true)).toBe(true);
  w.reset(); expect([...w.read().entries].map(row=>row.seq)).toEqual([1,2,3,4]);
  expect(w.counts()).toEqual({sidecars:0,parsed:0});
});

test('unsealed signed closed history still gets verified after a foreign append', () => {
  const w=world(false); w.read(); w.reset(); w.foreign(line(3));
  expect(w.read().entries.length).toBe(3); expect(w.counts()).toEqual({sidecars:0,parsed:3});
});
