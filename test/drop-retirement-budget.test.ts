// A dense store, synthetic signing keys, and an injected turn clock: no live data or pane.
import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { retireDropsSliced, verifyDropArchive, type DropRetirementInput } from '../src/send/drop-retention.ts';
import { signRecord, signReceiptPayload } from '../src/send/record.ts';
import { createFallbackStats } from '../src/diagnostics/fallback-stats.ts';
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
  return {root,home,folder,retired,kept,bytes};
}
test('dense retirement resumes under turn budgets and preserves the complete retired and retained sets',async()=>{
  // This flag is only for running these same set assertions against the exact old source.
  const reference=process.env.TEAM_DROP_REFERENCE==='1';
  const w=fixture(), cursor=reference?undefined:{};let clock=0,turns=0;const actual=new Set<string>();
  let maxClock=0,maxEntries=0,maxBytes=0,totalBytes=0,maxWallMs=0;
  const verifiedNames=new Set<string>(),manifested=new Set<string>();
  const input={root:w.root,home:w.home,at:NOW,olderThanMs:30*86400000,archiveOlderThanMs:365*86400000,limit:10_000,
    cursor,turnBudgetMs:2000,entryBudget:1024,byteBudget:4*1024*1024,turnClock:()=>++clock,
    sliceClock:()=>++clock,slices:{sliceMs:20,stopping:()=>false,yield:async()=>true}};
  let pending=true;
  while(pending&&turns<1000){const start=clock,wall=performance.now();
    const stats=createFallbackStats(NOW.toISOString(),2000);
    const result=await stats.run(()=>retireDropsSliced(input as DropRetirementInput & typeof input));
    maxWallMs=Math.max(maxWallMs,performance.now()-wall);
    const rows=stats.reading().phases;
    const entries=rows.reduce((n,row)=>n+row.entriesVisited,0),bytes=rows.reduce((n,row)=>n+row.bytesRead,0);
    maxEntries=Math.max(maxEntries,entries);maxBytes=Math.max(maxBytes,bytes);totalBytes+=bytes;maxClock=Math.max(maxClock,clock-start);
    expect(result.refused).toBeNull();
    // The injected clock catches the old whole-pass driver without relying on machine speed.
    if(!reference){expect(clock-start).toBeLessThanOrEqual(2050);expect(entries).toBeLessThanOrEqual(1024);expect(bytes).toBeLessThanOrEqual(4*1024*1024);}
    const archive=join(w.root,'.agents/send-drops/.archive',NOW.toISOString().slice(0,10));
    if(existsSync(archive))for(const name of readdirSync(archive))if(name.startsWith('manifest-')&&!verifiedNames.has(name)){
      const verified=verifyDropArchive(JSON.parse(readFileSync(join(archive,name),'utf8')),messageKeyOf(w.home));
      expect(verified).not.toBeNull();for(const family of verified!.families)manifested.add(family.id);verifiedNames.add(name);
    }
    for(const family of result.archived){expect(actual.has(family.id)).toBe(false);expect(manifested.has(family.id)).toBe(true);actual.add(family.id);}
    pending=(result as typeof result & {pending?:boolean}).pending===true;turns++;
  }
  if(!reference)expect(turns).toBeGreaterThan(1);expect(turns).toBeLessThan(1000);
  expect(totalBytes).toBeLessThan(w.bytes*2);
  expect([...actual].sort()).toEqual(w.retired);
  expect(readdirSync(w.folder).filter(n=>!n.includes('.')).sort()).toEqual(w.kept);
  for(const id of w.kept)expect(readFileSync(join(w.folder,id),'utf8')).toContain('"signature"');
  const digest=(ids:string[])=>createHash('sha256').update(ids.sort().join('\n')).digest('hex');
  console.log(JSON.stringify({reference,fixtureFiles:5500,fixtureBytes:w.bytes,turns,maxClock,maxEntries,maxBytes,totalBytes,maxWallMs,
    retired:actual.size,kept:w.kept.length,retiredDigest:digest([...actual]),keptDigest:digest(w.kept)}));
},120_000);

test('a companion introduced while a decided candidate waits prevents its retirement', async () => {
  const base=mkdtempSync(join(tmpdir(),'drop-turn-race-'));owned.push(base);
  const root=join(base,'root'),home=join(base,'home'),folder=join(root,'.agents/send-drops/synthetic/worker');
  mkdirSync(folder,{recursive:true});messageKeyOf(home);
  let firstBytes=0;
  for(const id of ['first','second']) {
    const record=JSON.stringify(signRecord({kind:'message',id,to:'worker',to_id:null,root,session:'synthetic',at:OLD,body:'synthetic',from:'lead',from_id:null,rule:'synthetic',thread:id},home))+'\n';
    const receipt=JSON.stringify(signReceiptPayload({kind:'receipt',status:'read',id,to:'worker',root,session:'synthetic',at:OLD},home))+'\n';
    writeFileSync(join(folder,id),record);writeFileSync(join(folder,`${id}.read.json`),receipt);
    if(id==='first')firstBytes=Buffer.byteLength(record)+Buffer.byteLength(receipt);
  }
  const cursor={},input={root,home,at:NOW,olderThanMs:30*86400000,archiveOlderThanMs:365*86400000,cursor,
    byteBudget:firstBytes+32,slices:{sliceMs:20,stopping:()=>false,yield:async()=>true}};
  const first=await retireDropsSliced(input);
  expect(first.pending).toBe(true);expect(first.archived).toHaveLength(0);
  writeFileSync(join(folder,'first.pending'),'{}\n');
  const moved:string[]=[];let pending=true,turns=0;
  while(pending&&turns++<100){const report=await retireDropsSliced({...input,byteBudget:4*1024*1024});expect(report.refused).toBeNull();moved.push(...report.archived.map(f=>f.id));pending=report.pending===true;}
  expect(pending).toBe(false);expect(moved).toEqual(['second']);expect(existsSync(join(folder,'first'))).toBe(true);
  expect(existsSync(join(folder,'first.pending'))).toBe(true);
});

test('incremental discovery fills the existing backlog allowance after crossing its threshold', async () => {
  const base=mkdtempSync(join(tmpdir(),'drop-turn-backlog-'));owned.push(base);
  const root=join(base,'root'),home=join(base,'home'),folder=join(root,'.agents/send-drops/synthetic/worker');
  mkdirSync(folder,{recursive:true});messageKeyOf(home);
  for(let n=0;n<10;n++) {
    const id=`fixture-${n}`;
    writeFileSync(join(folder,id),JSON.stringify(signRecord({kind:'message',id,to:'worker',to_id:null,root,session:'synthetic',at:OLD,
      body:'synthetic',from:'lead',from_id:null,rule:'synthetic',thread:id},home))+'\n');
    writeFileSync(join(folder,`${id}.read.json`),JSON.stringify(signReceiptPayload({kind:'receipt',status:'read',id,to:'worker',root,session:'synthetic',at:OLD},home))+'\n');
  }
  const cursor={},moved:string[]=[];let pending=true,turns=0;
  while(pending && turns++<100) {
    const report=await retireDropsSliced({root,home,at:NOW,olderThanMs:30*86400000,archiveOlderThanMs:365*86400000,
      cursor,limit:2,backlogAbove:6,backlogLimit:8,slices:{sliceMs:20,stopping:()=>false,yield:async()=>true}});
    expect(report.refused).toBeNull();moved.push(...report.archived.map(family=>family.id));pending=report.pending===true;
  }
  expect(pending).toBe(false);expect(moved.sort()).toEqual(Array.from({length:8},(_,n)=>`fixture-${n}`));
});
