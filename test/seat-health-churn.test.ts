// A real health reader, with only terminal-host IO stubbed. All files/keys are synthetic.
import {afterEach,expect,spyOn,test} from 'bun:test';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {serveChoresChild} from '../src/daemon/chores/child.ts';
import * as host from '../src/herdr.ts';
import * as screens from '../src/watch/screen.ts';
import * as keys from '../src/store/keys.ts';
import {registerAgent,readAgents,updateAgent} from '../src/registry/agents.ts';
import {teamIdOf} from '../src/registry/teams.ts';
import {emptySession,updateState} from '../src/state.ts';
import {validateTeamFile} from '../src/file/validate.ts';
import {liveSeatHealth} from '../src/seat-health/live.ts';
import {writePolicySet,writePolicyUnset,readPolicyChain} from '../src/policy/sources.ts';
import {resolvePolicyChain} from '../src/policy/resolve.ts';
import {createPolicyChainReader} from '../src/policy/chain-cache.ts';
import {entitiesPath} from '../src/entities.ts';
import {keyFolder} from '../src/store/keys.ts';
import {POLICY_DOMAIN} from '../src/policy/types.ts';
import type {ChoresChildConfig} from '../src/daemon/chores/protocol.ts';
const dirs:string[]=[];
afterEach(()=>{for(const path of dirs.splice(0))rmSync(path,{recursive:true,force:true});});
async function world(){
 const base=realpathSync(mkdtempSync(join(tmpdir(),'health-churn-')));dirs.push(base);
 const home=join(base,'home');mkdirSync(home);
 const routes=[];
 for(let r=0;r<3;r++){
  const root=join(base,`root-${r}`),session=`synthetic-${r}`;mkdirSync(join(root,'.agents'),{recursive:true});
  const text=`format: 1\nproject: synthetic\nentity: synthetic\nsession: ${session}\noperator: lead\nworkspace:\n  mode: shared\nseats:\n`+['lead','member-a','member-b'].map((name,i)=>`  - name: ${name}\n    role: ${i===0?'coordinator':'implementer'}\n    cli: antigravity\n    vendor: google\n    model: Gemini 4 Neon\n    version: "4"\n    launch: agy\n${i===0?'    leads: true\n':''}`).join('');
  writeFileSync(join(root,'.agents','team.yaml'),text);const team=validateTeamFile(text);if(!team.ok)throw new Error(JSON.stringify(team.errors));
  for(const seat of team.team.seats)registerAgent(home,{name:seat.name,signing:{model:'Gemini 4 Neon',version:'4',role:seat.role},lab:'google',cli:'antigravity',launcher:null,launch:'agy',reach:{team:teamIdOf(root),seat:seat.name,session,agent_session:'conversation',pane:`fixture-${seat.name}`,address:null},mcp:[],skills:[],lifecycle:'running',by:'synthetic'});
  updateState(root,state=>{const s=state.sessions[session]=emptySession();for(const seat of team.team.seats)s.seats[seat.name]={stage:'ready',agent_session:'conversation'};});
  routes.push({root,session,team:'synthetic',teamFile:team.team});
 }
 const policy=writePolicySet(home,{level:'entity',target:'synthetic',name:'seat-health.watchdog.after',value:900});if(!policy.ok)throw new Error(policy.why);
 // The production stat cache deliberately avoids coarse-clock/racing writes.
 await new Promise(resolve=>setTimeout(resolve,150));readAgents(home);
 return{home,routes,config:{version:1,home,beatMs:5000,sliceMs:2000,since:'2026-12-16T00:00:00Z',routes} as ChoresChildConfig};
}
function syntheticHost(){
 const agents=spyOn(host,'agentListAsync').mockResolvedValue(['lead','member-a','member-b'].map(name=>({name,pane:`fixture-${name}`,agent:'agy',workspace:'fixture-workspace',status:'idle',cwd:null})));
 const text=readFileSync(new URL('./fixtures/antigravity/1.5.30/idle-high.txt',import.meta.url),'utf8');
 const read=spyOn(host,'paneReadAsync').mockResolvedValue(text);
 const processes=spyOn(host,'paneProcessInfoAsync').mockResolvedValue({process_info:{shell_pid:1,foreground_processes:[{pid:1,argv0:'zsh'},{pid:2,argv0:'agy'}]}});
 return()=>{agents.mockRestore();read.mockRestore();processes.mockRestore();};
}

test('one multi-root health tick clones one registry, verifies each unchanged policy once and classifies each screen once',async()=>{
 const w=await world(),restoreHost=syntheticHost(),ports=liveSeatHealth(w.config);
 const counts={clones:0,policyChecks:0,screens:0};
 const map=Array.prototype.map;
 const clone=spyOn(Array.prototype,'map').mockImplementation(function<U>(this:any[],fn:(value:any,index:number,array:any[])=>U,that?:any):U[]{if(fn.name==='cloneAgent')counts.clones++;return map.call(this,fn,that) as U[];});
 const verify=keys.verifyDomain;
 const verified=spyOn(keys,'verifyDomain').mockImplementation((domain,...args)=>{if(domain===POLICY_DOMAIN)counts.policyChecks++;return verify(domain,...args);});
 const classify=screens.readScreen;
 const screen=spyOn(screens,'readScreen').mockImplementation((...args)=>{counts.screens++;return classify(...args);});
 try{
  (ports as typeof ports & {beginTick?():void}).beginTick?.();
  const seats=[];for(const route of w.routes){seats.push(...await ports.seats(route));expect(ports.limits?.(route)).toEqual({afterMs:900000,autoRestart:1});}
  console.log('HEALTH_TICK_COUNTS',JSON.stringify(counts));
  expect(seats.every(seat=>seat.reconciled==='idle'&&seat.screenKind==='idle'&&seat.session.kind==='bound')).toBe(true);
  expect(counts.clones).toBe(1);expect(counts.policyChecks).toBe(1);expect(counts.screens).toBe(9);
  counts.clones=0;counts.policyChecks=0;counts.screens=0;
  (ports as typeof ports & {beginTick?():void}).beginTick?.();
  for(const route of w.routes){expect(await ports.seats(route)).toEqual(seats.slice(0,3));expect(ports.limits?.(route)).toEqual({afterMs:900000,autoRestart:1});}
  console.log('HEALTH_WARM_TICK_COUNTS',JSON.stringify(counts));
  expect(counts).toEqual({clones:1,policyChecks:0,screens:9});
 }finally{clone.mockRestore();verified.mockRestore();screen.mockRestore();restoreHost();}
});


test('changed or tampered policy and signing-key files invalidate verified health sources',async()=>{
 const w=await world(),route=w.routes[0]!,read=createPolicyChainReader();
 const input={home:w.home,teamRoot:route.root,team:route.teamFile};
 const value=()=>{const result=read(input);expect(result).toEqual(readPolicyChain(input));const entity=result.entity;return entity?.ok?entity.policies.find(policy=>policy.name==='seat-health.watchdog.after')?.value:null;};
 expect(value()).toBe(900);
 const write=()=>{const r=writePolicySet(w.home,{level:'entity',target:'synthetic',name:'seat-health.watchdog.after',value:600});if(!r.ok)throw new Error(r.why);};
 write();await new Promise(resolve=>setTimeout(resolve,150));
 expect(value()).toBe(600);
 const file=entitiesPath(w.home),original=readFileSync(file,'utf8');
 writeFileSync(file,original.replace('value: 600','value: 601'));
 await new Promise(resolve=>setTimeout(resolve,150));
 // The cache returns the original reader's refusal, never stale declarations.
 expect(value()).toBeNull();
 writeFileSync(file,original);await new Promise(resolve=>setTimeout(resolve,150));
 expect(value()).toBe(600);
 const key=join(keyFolder(w.home),'key.json'),saved=readFileSync(key,'utf8');
 writeFileSync(key,'{"torn":');await new Promise(resolve=>setTimeout(resolve,150));
 expect(value()).toBeNull();
 writeFileSync(key,saved);await new Promise(resolve=>setTimeout(resolve,150));
 expect(value()).toBe(600);
});


test('the next tick sees changed registry bindings and still refuses a disagreement with seat state',async()=>{
 const w=await world(),restore=syntheticHost(),ports=liveSeatHealth(w.config),route=w.routes[0]!;
 try{
  ports.beginTick?.();expect((await ports.seats(route))[0]?.session.kind).toBe('bound');
  const agent=readAgents(w.home).find(agent=>agent.reach.team===teamIdOf(route.root)&&agent.reach.seat==='lead')!;
  updateAgent(w.home,agent.id,{reach:{agent_session:'new-conversation'}});
  ports.beginTick?.();expect((await ports.seats(route))[0]?.session).toEqual({kind:'refused',why:'the seat state and the agent record name different sessions'});
  updateState(route.root,state=>{state.sessions[route.session]!.seats.lead!.agent_session='new-conversation';});
  ports.beginTick?.();expect((await ports.seats(route))[0]?.session.kind).toBe('bound');
 }finally{restore();}
});

test('the actual chores tick creates one snapshot before scheduling all roots',async()=>{
 const w=await world(),stdin=new PassThrough(),stdout=new PassThrough();let ticks=0,reads=0,ready=false;
 stdout.on('data',()=>{ready=true;});
 const done=serveChoresChild({config:w.config,stdin,stdout,pass:async()=>[],watchdog:{
  beginTick(){ticks++;},seats:async()=>{expect(ticks).toBeGreaterThan(0);reads++;return[];},restart:async()=>({kind:'failed'}),lead(){},
 }});
 const wait=async(check:()=>boolean)=>{const end=Date.now()+2000;while(!check()){if(Date.now()>end)throw new Error('synthetic tick timed out');await new Promise(resolve=>setTimeout(resolve,5));}};
 try{
  await wait(()=>ready);stdin.write(JSON.stringify({type:'tick',id:'tick-one',at:new Date().toISOString()})+'\n');
  await wait(()=>reads===3);expect(ticks).toBe(1);
  await new Promise(resolve=>setTimeout(resolve,5));
  stdin.write(JSON.stringify({type:'tick',id:'tick-two',at:new Date().toISOString()})+'\n');
  await wait(()=>reads===6);expect(ticks).toBe(2);
 }finally{stdin.write(JSON.stringify({type:'stop',why:'synthetic scene complete'})+'\n');await done;}
});


test('health limits match the normal chain resolver for an after-only declaration',async()=>{
 const w=await world(),route=w.routes[0]!;
 const changed=writePolicySet(w.home,{level:'entity',target:'synthetic',name:'seat-health.watchdog.after',value:1800});
 if(!changed.ok)throw new Error(changed.why);
 const chain=resolvePolicyChain(readPolicyChain({home:w.home,teamRoot:route.root,team:route.teamFile}));
 expect(chain.ok).toBe(true);if(!chain.ok)throw new Error(JSON.stringify(chain.refusals));
 expect(chain.policies['seat-health.watchdog.after']?.value).toBe(1800);
 expect(chain.policies['seat-health.watchdog.auto-restart']?.value).toBe(1);
 expect(liveSeatHealth(w.config).limits?.(route)).toEqual({afterMs:1800000,autoRestart:1});
});


test('health resolves auto-restart-only and combined declarations through the same chain path',async()=>{
 const w=await world(),route=w.routes[0]!;
 const unset=writePolicyUnset(w.home,{level:'entity',target:'synthetic',name:'seat-health.watchdog.after'});if(!unset.ok)throw new Error(unset.why);
 const write=(name:string,value:number)=>{const r=writePolicySet(w.home,{level:'entity',target:'synthetic',name,value});if(!r.ok)throw new Error(r.why);};
 write('seat-health.watchdog.auto-restart',0);
 const ports=liveSeatHealth(w.config);
 const expected=()=>{const r=resolvePolicyChain(readPolicyChain({home:w.home,teamRoot:route.root,team:route.teamFile}));expect(r.ok).toBe(true);if(!r.ok)throw new Error(JSON.stringify(r.refusals));return{afterMs:Number(r.policies['seat-health.watchdog.after']?.value)*1000,autoRestart:Number(r.policies['seat-health.watchdog.auto-restart']?.value)};};
 expect(ports.limits?.(route)).toEqual(expected());expect(ports.limits?.(route)).toEqual({afterMs:900000,autoRestart:0});
 write('seat-health.watchdog.after',1800);
 expect(ports.limits?.(route)).toEqual(expected());expect(ports.limits?.(route)).toEqual({afterMs:1800000,autoRestart:0});
 // A third declaration is resolved under its own name, not either watchdog setting.
 write('seat-notice',12);
 expect(ports.limits?.(route)).toEqual(expected());expect(ports.limits?.(route)).toEqual({afterMs:1800000,autoRestart:0});
});

test('an unreadable source keeps the existing health default fallback',async()=>{
 const w=await world(),route=w.routes[0]!,ports=liveSeatHealth(w.config);
 writeFileSync(entitiesPath(w.home),'synthetic: [broken');
 const r=resolvePolicyChain(readPolicyChain({home:w.home,teamRoot:route.root,team:route.teamFile}));expect(r.ok).toBe(false);
 expect(ports.limits?.(route)).toEqual({afterMs:900000,autoRestart:1});
});
