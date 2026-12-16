// Dense, signed mail across the same eight-seat root shape as the memory gate. No live data.
import { afterEach, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { retireDropsSliced } from '../src/send/drop-retention.ts';
import { signRecord, signReceiptPayload } from '../src/send/record.ts';
import { messageKeyOf } from '../src/store/keys.ts';

const owned: string[] = [];
afterEach(() => { for (const dir of owned.splice(0)) rmSync(dir, {recursive:true,force:true}); });
const NOW = new Date('2026-12-16T05:23:00Z'), OLD = '2026-10-01T00:00:00Z';
const gc = () => (globalThis as {Bun?: {gc(sync: boolean): void}}).Bun?.gc(true);
const digest = (ids: Iterable<string>) => createHash('sha256').update([...ids].sort().join('\n')).digest('hex');

test('a 17000-drop root starts moving within two turns and retains only bounded cursor state', async () => {
  // Run the same final-set assertions against the exact base without the new progress bounds.
  const reference = process.env.TEAM_DROP_REFERENCE === '1';
  const base = mkdtempSync(join(tmpdir(), 'drop-incremental-'));owned.push(base);
  const home = join(base,'home'), root = join(base,'root');messageKeyOf(home);
  const folders = Array.from({length:8},(_,n)=>join(root,'.agents/send-drops/synthetic',`worker-${n}`));
  for(const folder of folders)mkdirSync(folder,{recursive:true});
  const expectedRetired: string[]=[], expectedKept: string[]=[];
  for(let n=0;n<17000;n++) {
    const id=`fixture-${String(n).padStart(6,'0')}`,seat=`worker-${n%8}`;
    const old=n%10<7,at=old?OLD:NOW.toISOString();
    writeFileSync(join(folders[n%8]!,id),JSON.stringify(signRecord({kind:'message',id,to:seat,to_id:null,root,session:'synthetic',at,
      body:'x'.repeat(2048),from:'lead',from_id:null,rule:'synthetic',thread:id},home))+'\n');
    if(old)writeFileSync(join(folders[n%8]!,`${id}.read.json`),JSON.stringify(signReceiptPayload({kind:'receipt',status:'read',id,to:seat,root,session:'synthetic',at},home))+'\n');
    (old?expectedRetired:expectedKept).push(id);
  }
  gc();const before=process.memoryUsage().heapUsed;let maxRetained=0,turns=0,pending=true,firstMove=0;
  const actual=new Set<string>(),cursor={};
  while(pending && turns<500) {
    const result=await retireDropsSliced({root,home,at:NOW,olderThanMs:30*86400000,archiveOlderThanMs:365*86400000,
      limit:100000,cursor,slices:{sliceMs:20,stopping:()=>false,yield:async()=>true}});
    turns++;expect(result.refused).toBeNull();
    for(const family of result.archived) {expect(actual.has(family.id)).toBe(false);actual.add(family.id);}
    if(actual.size && !firstMove)firstMove=turns;
    if(!reference && turns===2)expect(firstMove).toBeGreaterThan(0);
    if(!reference && firstMove)expect(firstMove).toBeLessThanOrEqual(2);
    pending=result.pending===true;
    gc();maxRetained=Math.max(maxRetained,process.memoryUsage().heapUsed-before);
    if(!reference)expect(maxRetained).toBeLessThan(8*1024*1024);
  }
  expect(pending).toBe(false);if(!reference)expect(firstMove).toBeLessThanOrEqual(2);
  const kept=folders.flatMap(folder=>readdirSync(folder).filter(name=>!name.includes('.')));
  expect([...actual].sort()).toEqual(expectedRetired.sort());expect(kept.sort()).toEqual(expectedKept.sort());
  console.log(JSON.stringify({reference,drops:17000,seats:8,firstMove,turns,maxRetainedHeapBytes:maxRetained,
    retired:actual.size,kept:kept.length,retiredDigest:digest(actual),keptDigest:digest(kept)}));
},240000);

// These exercise the bounded adapter and archive reclamation introduced by this lane, not the
// old-source parity run above.
test.skipIf(process.env.TEAM_DROP_REFERENCE === '1')('paged retirement metadata preserves complete names, family ranges and manifest values', async () => {
  const {RetirementIndex} = await import('../src/send/drop-retirement-index.ts');
  const index = new RetirementIndex();
  try {
    const names=index.names(), other=index.names(), expected:string[]=[];
    for(let n=399;n>=0;n--) {const name=`family.${String(n).padStart(4,'0')}`;names.add(name);expected.push(name);}
    names.add('family');names.add('family-extra');other.add('separate');
    expect([...names.family('family')]).toEqual(['family',...expected.sort()]);
    expect([...names]).toHaveLength(402);expect(names.has('separate')).toBe(false);
    expect([...other]).toEqual(['separate']);names.delete('family.0000');expect(names.has('family.0000')).toBe(false);
    const values=index.values<{id:number}>();for(let n=0;n<300;n++)values.push({id:n});
    expect([...values].map(value=>value.id)).toEqual(Array.from({length:300},(_,n)=>n));
  } finally {index.close();}
});

test.skipIf(process.env.TEAM_DROP_REFERENCE === '1')('a cursor reclaims verified archives through paged manifest metadata', async () => {
  const base=mkdtempSync(join(tmpdir(),'drop-incremental-reclaim-'));owned.push(base);
  const home=join(base,'home'),root=join(base,'root'),folder=join(root,'.agents/send-drops/synthetic/worker');
  mkdirSync(folder,{recursive:true});messageKeyOf(home);
  for(const id of ['first','second']) {
    writeFileSync(join(folder,id),JSON.stringify(signRecord({kind:'message',id,to:'worker',to_id:null,root,session:'synthetic',at:OLD,
      body:'synthetic',from:'lead',from_id:null,rule:'synthetic',thread:id},home))+'\n');
    writeFileSync(join(folder,`${id}.read.json`),JSON.stringify(signReceiptPayload({kind:'receipt',status:'read',id,to:'worker',root,session:'synthetic',at:OLD},home))+'\n');
  }
  async function drain(at:Date) {
    const cursor={},archived:string[]=[],reclaimed:string[]=[];let pending=true,turns=0;
    while(pending && turns++<100) {
      const report=await retireDropsSliced({root,home,at,olderThanMs:30*86400000,archiveOlderThanMs:365*86400000,cursor,entryBudget:64,
        slices:{sliceMs:20,stopping:()=>false,yield:async()=>true}});
      expect(report.refused).toBeNull();archived.push(...report.archived.map(family=>family.id));reclaimed.push(...report.reclaimed.map(family=>family.id));
      pending=report.pending===true;
    }
    expect(pending).toBe(false);return {archived,reclaimed};
  }
  expect((await drain(NOW)).archived.sort()).toEqual(['first','second']);
  expect((await drain(new Date(NOW.getTime()+400*86400000))).reclaimed.sort()).toEqual(['first','second']);
});


test('temporary retirement metadata checks hosted peers before creation and later writes', async () => {
  const {RetirementIndex}=await import('../src/send/drop-retirement-index.ts');
  const {runAsHostedRequest,armHostedGuard,disarmHostedGuard,HostedFallback}=await import('../src/host/request-scope.ts');
  const scope={peerPid:42,startPid:41,currentParent:()=>41};
  await runAsHostedRequest(scope,async()=>{
    armHostedGuard(()=>'synthetic peer changed');
    try {expect(()=>new RetirementIndex()).toThrow(HostedFallback);expect(disarmHostedGuard().first).toBeNull();}
    finally {disarmHostedGuard();}
  });
  const index=new RetirementIndex(),names=index.names();
  try {
    await runAsHostedRequest(scope,async()=>{
      armHostedGuard(()=>'synthetic peer changed');
      try {expect(()=>names.add('synthetic')).toThrow(HostedFallback);expect(disarmHostedGuard().first).toBeNull();}
      finally {disarmHostedGuard();}
    });
    expect(names.has('synthetic')).toBe(false);
  } finally {index.close();}
});
