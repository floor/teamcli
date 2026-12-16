// A real health reader, with only terminal-host IO stubbed. All files/keys are synthetic.
import {afterEach,expect,spyOn,test} from 'bun:test';
import {mkdirSync,mkdtempSync,readFileSync,realpathSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import * as host from '../src/herdr.ts';
import * as screens from '../src/watch/screen.ts';
import * as keys from '../src/store/keys.ts';
import {registerAgent,readAgents} from '../src/registry/agents.ts';
import {teamIdOf} from '../src/registry/teams.ts';
import {emptySession,updateState} from '../src/state.ts';
import {validateTeamFile} from '../src/file/validate.ts';
import {liveSeatHealth} from '../src/seat-health/live.ts';
import {writePolicySet} from '../src/policy/sources.ts';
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
 const clone=spyOn(Array.prototype,'map').mockImplementation(function(this:unknown[],fn:(...args:any[])=>unknown,that?:unknown){if(fn.name==='cloneAgent')counts.clones++;return map.call(this,fn,that);});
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
 }finally{clone.mockRestore();verified.mockRestore();screen.mockRestore();restoreHost();}
});
