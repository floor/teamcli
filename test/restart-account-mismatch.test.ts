// Resume compatibility uses TeamCLI launch records only. No CLI home or credential reads.
import {afterEach,expect,test} from 'bun:test';
import {mkdirSync,mkdtempSync,realpathSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {registerAgent,getAgent,recordConversationLaunch,type AgentInit} from '../src/registry/agents.ts';
import {recordedSeatSession,recordedSeatContinuity} from '../src/registry/resume.ts';
import {validateTeamFile} from '../src/file/validate.ts';
import {beginSession,readStoreSessions,sessionsPath} from '../src/sessions/registry.ts';
import {launchAuthKind} from '../src/sessions/launch-context.ts';
import {teamIdOf} from '../src/registry/teams.ts';
const made:string[]=[];
afterEach(()=>{for(const path of made.splice(0))rmSync(path,{recursive:true,force:true});});
function world(context=true){
 const base=realpathSync(mkdtempSync(join(tmpdir(),'resume-account-')));made.push(base);
 const home=join(base,'home'),root=join(base,'root');mkdirSync(home);mkdirSync(root);
 const init={name:'worker',signing:{model:'Claude Opus',version:'5.5',role:'implementer'},lab:'anthropic',cli:'claude-code',launcher:null,launch:'claude',reach:{team:teamIdOf(root),seat:'worker',session:'synthetic',agent_session:'conversation',pane:'fixture-pane',address:null},mcp:[],skills:[],lifecycle:'running',by:'synthetic',...(context?{conversation_launch:{id:'conversation',provider:'anthropic',auth_kind:'subscription'}}:{})} as AgentInit;
 const registered=registerAgent(home,init);
 return{home,root,agentId:registered.id,herdrSession:'synthetic',state:{stage:'ready' as const,agent_session:'conversation'}};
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
test('a compatible provider with unknown old auth keeps the existing resume behaviour',()=>{
 const w=world(false),seat={name:'worker',cli:'claude-code',vendor:'anthropic',launch:'ANTHROPIC_API_KEY={secret:synthetic-key} claude'};
 expect(recordedSeatSession({...w,seat}).kind).toBe('bound');
});


test('the actual session-start seam records conversation-bound provider and auth metadata',()=>{
 const w=world(false);
 const parsed=validateTeamFile('format: 1\nproject: synthetic\nsession: synthetic\noperator: worker\nworkspace:\n  mode: shared\nseats:\n  - name: worker\n    role: coordinator\n    leads: true\n    cli: claude-code\n    vendor: anthropic\n    model: Claude Opus\n    version: "5.5"\n    launch: claude\n');
 if(!parsed.ok)throw new Error(JSON.stringify(parsed.errors));
 const result=beginSession({home:w.home,root:w.root,team:parsed.team,session:'synthetic',seat:parsed.team.seats[0]!,pane:'fixture-pane',cli_session:'conversation',auth_kind:'subscription'});
 expect('id' in result).toBe(true);
 expect(getAgent(w.home,w.agentId)?.conversation_launch).toEqual({id:'conversation',provider:'anthropic',auth_kind:'subscription'});
 const history=readStoreSessions(sessionsPath(parsed.team,w.root,w.home),w.home);expect(history.ok).toBe(true);
 if(history.ok)expect(history.sessions[0]?.auth_kind).toBe('subscription');
 // A racing/unrelated pane or conversation cannot write an ownership record.
 expect(recordConversationLaunch(w.home,w.agentId,'another-fixture-pane',{id:'conversation',provider:'zai',auth_kind:'api-key'})).toBe(false);
 expect(recordConversationLaunch(w.home,w.agentId,'fixture-pane',{id:'another-conversation',provider:'zai',auth_kind:'api-key'})).toBe(false);
 expect(getAgent(w.home,w.agentId)?.conversation_launch?.provider).toBe('anthropic');
});
test('opaque or ambiguous auth stays unknown and a compatible known launch still resumes',()=>{
 expect(launchAuthKind('claude-code','claude')).toBe('unknown');
 expect(launchAuthKind('claude-code','zsh synthetic-wrapper')).toBe('unknown');
 expect(launchAuthKind('claude-code','ANTHROPIC_API_KEY=$TOKEN claude')).toBe('unknown');
 const w=world(),seat={name:'worker',cli:'claude-code',vendor:'anthropic',model:'Claude Sonnet',launch:'CLAUDE_CODE_OAUTH_TOKEN={secret:synthetic-token} claude'};
 expect(recordedSeatSession({...w,seat}).kind).toBe('bound');
});


test('provider mismatch alone refuses resume when the recorded auth kind is unknown',()=>{
 const w=world();
 const agent=getAgent(w.home,w.agentId)!;
 expect(recordConversationLaunch(w.home,agent.id,'fixture-pane',{id:'conversation',provider:'anthropic',auth_kind:'unknown'})).toBe(true);
 expect(recordedSeatSession({...w,seat:{name:'worker',cli:'claude-code',vendor:'zai',launch:'claude'}}).kind).toBe('refused');
});


test('an old record still proves its recorded provider even without an auth-kind field',()=>{
 const w=world(false),seat={name:'worker',cli:'claude-code',vendor:'zai',launch:'claude'};
 const result=recordedSeatSession({...w,seat});expect(result.kind).toBe('refused');
 if(result.kind==='refused')expect(result.why).toContain('provider');
});


test('an unused launch line does not override the launcher auth decision', () => {
  const w = world();
  expect(recordedSeatSession({ ...w, seat: { name: 'worker', cli: 'claude-code', vendor: 'anthropic',
    launcher: 'claude-code', launch: 'ANTHROPIC_API_KEY={secret:synthetic-key} claude' } }).kind).toBe('bound');
});
