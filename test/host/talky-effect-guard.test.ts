// The carrier boundary uses only a synthetic socket marker and a fetch stub; no network or keys.
import { afterEach, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createTalkyCarrier } from '../../src/send/talky-carrier.ts';
import { armHostedGuard, disarmHostedGuard, hostedFallbackPoint, HostedFallback, HostedStoppedAfterEffect, runAsHostedRequest } from '../../src/host/request-scope.ts';

const originalFetch=globalThis.fetch, owned:string[]=[];
afterEach(()=>{globalThis.fetch=originalFetch;disarmHostedGuard();for(const dir of owned.splice(0))rmSync(dir,{recursive:true,force:true});});
function carrierScene() {
  const dir=mkdtempSync(join(tmpdir(),'carrier-effect-'));owned.push(dir);
  const sock=join(dir,'synthetic-socket-marker');writeFileSync(sock,'synthetic');let posts=0;
  globalThis.fetch=(async (_url,init)=>{
    if(init?.method==='POST')posts++;
    return new Response(JSON.stringify({messageId:'synthetic-message',proven:'seat',receipts:[]}),{status:200});
  }) as typeof fetch;
  return {posts:()=>posts, send:()=>createTalkyCarrier(sock,{lite:false}).send({from:'sender@synthetic',to:'recipient@synthetic',
    epoch:1,messageId:'synthetic-message',text:'synthetic plain message'})};
}
const peer={peerPid:42,startPid:41,currentParent:()=>41};

test('a changed hosted peer refuses the carrier before any POST',async()=>{
  const one=carrierScene();let checks=0;
  await runAsHostedRequest(peer,async()=>{
    armHostedGuard(()=>{checks++;return 'synthetic peer changed';});
    await expect(one.send()).rejects.toBeInstanceOf(HostedFallback);
    expect(one.posts()).toBe(0);expect(checks).toBe(1);
    const state=disarmHostedGuard();expect(state.first).toBeNull();expect(state.fellBack).toContain('synthetic peer changed');
  });
});

test('a completed carrier POST is latched so a later fallback cannot replay it',async()=>{
  const one=carrierScene();let checks=0;
  await runAsHostedRequest(peer,async()=>{
    armHostedGuard(()=>{checks++;return null;});
    expect((await one.send()).ok).toBe(true);expect(one.posts()).toBe(1);expect(checks).toBe(1);
    expect(()=>hostedFallbackPoint('synthetic later fallback')).toThrow(HostedStoppedAfterEffect);
    const state=disarmHostedGuard();expect(state.first).toBe('fetch');expect(state.fellBack).toBeNull();
    expect(state.stopped).toBeInstanceOf(HostedStoppedAfterEffect);
  });
});

test('an ordinary carrier send keeps its existing result outside a hosted request',async()=>{
  const one=carrierScene();expect((await one.send()).ok).toBe(true);expect(one.posts()).toBe(1);
});
