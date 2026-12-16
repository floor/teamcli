// Resume compatibility uses TeamCLI launch records only. No CLI home or credential reads.
import {afterEach,expect,test} from 'bun:test';
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerAgent,type AgentInit} from '../src/registry/agents.ts';
import {recordedSeatSession,recordedSeatContinuity} from '../src/registry/resume.ts';
import {teamIdOf} from '../src/registry/teams.ts';
const made:string[]=[];
afterEach(()=>{for(const path of made.splice(0))rmSync(path,{recursive:true,force:true});});
function world(context=true){
 const base=realpathSync(mkdtempSync(join(tmpdir(),'resume-account-')));made.push(base);
 const home=join(base,'home'),root=join(base,'root');mkdirSync(home);mkdirSync(root);
 const init={name:'worker',signing:{model:'Claude Opus',version:'5.5',role:'implementer'},lab:'anthropic',cli:'claude-code',launcher:null,launch:'claude',reach:{team:teamIdOf(root),seat:'worker',session:'synthetic',agent_session:'conversation',pane:'fixture-pane',address:null},mcp:[],skills:[],lifecycle:'running',by:'synthetic',...(context?{conversation_launch:{id:'conversation',provider:'anthropic',auth_kind:'subscription'}}:{})} as AgentInit;
 registerAgent(home,init);
 return{home,root,herdrSession:'synthetic',state:{stage:'ready' as const,agent_session:'conversation'}};
}
test('a conversation recorded under another provider is not offered for resume',()=>{
 const w=world(),seat={name:'worker',cli:'claude-code',vendor:'zai',launch:'ANTHROPIC_AUTH_TOKEN={secret:synthetic-key} claude'};
 const result=recordedSeatSession({...w,seat});
 expect(result.kind).toBe('refused');if(result.kind==='refused')expect(result.why).toContain('provider');
 // The old pane still needs its original continuity proof before it can be stopped.
 expect(recordedSeatContinuity({...w,seat}).kind).toBe('bound');
});
test('a known auth-kind change on the same provider is not offered for resume',()=>{
 const w=world(),seat={name:'worker',cli:'claude-code',vendor:'anthropic',launch:'ANTHROPIC_API_KEY={secret:synthetic-key} claude'};
 const result=recordedSeatSession({...w,seat});expect(result.kind).toBe('refused');
 if(result.kind==='refused')expect(result.why).toContain('auth');
});
test('a compatible or unknown old launch keeps the existing resume behaviour',()=>{
 const w=world(false),seat={name:'worker',cli:'claude-code',vendor:'zai',launch:'claude'};
 expect(recordedSeatSession({...w,seat}).kind).toBe('bound');
});
