// A dense store, synthetic signing keys, and an injected turn clock: no live data or pane.
import { afterEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { retireDropsSliced, type DropRetirementInput } from '../src/send/drop-retention.ts';
import { signRecord, signReceiptPayload } from '../src/send/record.ts';
import { messageKeyOf } from '../src/store/keys.ts';
const owned: string[] = [];
afterEach(() => { for (const dir of owned.splice(0)) rmSync(dir, {recursive:true,force:true}); });
const NOW = new Date('2026-12-16T04:12:00.000Z');
const OLD = '2026-10-01T00:00:00.000Z';
function fixture() {
  const base=mkdtempSync(join(tmpdir(),'drop-turn-')); owned.push(base);
  const root=join(base,'root'),home=join(base,'home'),folder=join(root,'.agents/send-drops/synthetic/worker');
  mkdirSync(folder,{recursive:true}); messageKeyOf(home);
  const retired: string[]=[],kept: string[]=[]; let bytes=0;
  for (let n=0;n<3000;n++) {
    const id=`fixture-${String(n).padStart(6,'0')}`, at=n<1000?OLD:NOW.toISOString();
    const record=signRecord({kind:'message',id,to:'worker',to_id:null,root,session:'synthetic',at,body:'x'.repeat(6200),from:'lead',from_id:null,rule:'synthetic',thread:id},home);
    const text=JSON.stringify(record)+'\n';writeFileSync(join(folder,id),text);bytes+=Buffer.byteLength(text);
    if(n<2500){const receipt=JSON.stringify(signReceiptPayload({kind:'receipt',status:'read',id,to:'worker',root,session:'synthetic',at},home))+'\n';writeFileSync(join(folder,`${id}.read.json`),receipt);bytes+=Buffer.byteLength(receipt);}
    (n<1000?retired:kept).push(id);
  }
  expect(readdirSync(folder)).toHaveLength(5500); expect(bytes).toBeGreaterThan(20_000_000);expect(bytes).toBeLessThan(23_000_000);
  for(const name of readdirSync(folder))expect(statSync(join(folder,name)).size).toBeLessThanOrEqual(8192);
  return {root,home,folder,retired,kept};
}
test('dense retirement resumes under turn budgets and preserves the complete retired and retained sets',async()=>{
  const w=fixture(), cursor={};let clock=0,turns=0;const actual=new Set<string>();
  const input={root:w.root,home:w.home,at:NOW,olderThanMs:30*86400000,archiveOlderThanMs:365*86400000,limit:10_000,
    cursor,turnBudgetMs:2000,entryBudget:1024,byteBudget:4*1024*1024,turnClock:()=>++clock,
    sliceClock:()=>++clock,slices:{sliceMs:20,stopping:()=>false,yield:async()=>true}};
  let pending=true;
  while(pending&&turns<1000){const start=clock;const result=await retireDropsSliced(input as DropRetirementInput & typeof input);
    expect(result.refused).toBeNull();
    // The injected clock catches the old whole-pass driver without relying on machine speed.
    expect(clock-start).toBeLessThanOrEqual(2050);
    for(const family of result.archived)expect(actual.has(family.id)).toBe(false),actual.add(family.id);
    pending=(result as typeof result & {pending?:boolean}).pending===true;turns++;
  }
  expect(turns).toBeGreaterThan(1);expect(turns).toBeLessThan(1000);
  expect([...actual].sort()).toEqual(w.retired);
  expect(readdirSync(w.folder).filter(n=>!n.includes('.')).sort()).toEqual(w.kept);
  for(const id of w.kept)expect(readFileSync(join(w.folder,id),'utf8')).toContain('"signature"');
},120_000);
