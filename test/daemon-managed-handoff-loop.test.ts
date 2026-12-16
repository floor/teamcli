import { afterEach, expect, test } from 'bun:test';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startMachineDaemon } from '../src/daemon/host.ts';
import { restorePhrases } from '../src/daemon/health_display.ts';
import { recordManagedRestoreReach } from '../src/launch/restore-relaunch.ts';
import { restoreSummaryOf } from '../src/launch/execute.ts';
import { teamIdOf, upsertTeam } from '../src/registry/teams.ts';
import { emptySession, updateState } from '../src/state.ts';
const made: string[] = [];
afterEach(() => { for (const dir of made.splice(0)) rmSync(dir, {recursive:true,force:true}); });
const pause = () => new Promise(resolve => setTimeout(resolve, 100));
test('an unchanged managed handoff backs off, records its seat and cause, then completes when proof becomes possible', async () => {
  const base=mkdtempSync(join(tmpdir(),'managed-handoff-'));made.push(base);
  const root=join(base,'root'),home=join(base,'home'),dir=join(root,'.agents');mkdirSync(dir,{recursive:true});mkdirSync(home);
  execFileSync('git',['init','-q'],{cwd:root});
  writeFileSync(join(dir,'team.yaml'),`format: 1
project: synthetic
session: synthetic
coordinator: lead
operator: lead
workspace:
  mode: shared
seats:
  - name: lead
    role: coordinator
    leads: true
    cli: codex
    vendor: openai
    model: GPT Sol
    version: "6.1"
    launch: codex
  - name: channel
    role: worker
    cli: claude-code
    vendor: anthropic
    model: Claude Opus
    version: "5.5"
    launch: claude
`);
  upsertTeam(home,teamIdOf(root),{root,project:'synthetic',session:'synthetic',lifecycle:'running'});
  updateState(dir,state=>{const s=state.sessions.synthetic=emptySession();
    s.seats.lead={stage:'launched',pane:'fixture-lead',workspace:'fixture-space',launched:{shell:100,cli:[101]}};
    s.seats.channel={stage:'ready',pane:'fixture-channel',channel_launch:true,launched:{shell:200,cli:[201]}};
  });
  let time=Date.parse('2026-12-16T04:53:00Z'),calls=0,possible=false;
  recordManagedRestoreReach(dir,'synthetic','channel',new Date(time));
  const started=await startMachineDaemon({home,roots:[root],version:'fixture',heartbeatMs:5,now:()=>new Date(time),
    bootSessions:false,choresHosting:false,presenceHosting:false,selfRestart:false,
    sendStart:async()=>({kind:'bind-failed',reason:'synthetic'}),initialBusStart:async()=>({kind:'bind-failed'}),
    restoreSessions:async()=>new Map([['synthetic',true]]),
    restoreSweep:async()=>{calls++;
      if(possible){updateState(dir,state=>{state.sessions.synthetic!.seats.channel!.channel_launch=false;state.sessions.synthetic!.seats.lead!.stage='ready';});
        return {kind:'ran',failed:false,summary:restoreSummaryOf([{seat:'lead',outcome:'repaired'}])};}
      return {kind:'ran',failed:true,summary:restoreSummaryOf([{seat:'lead',outcome:'refused',reason:'its recorded ready prompt is unverified'}]),handoffHold:'lead: its recorded ready prompt is unverified'};
    }});
  expect(started.kind).toBe('serving');if(started.kind!=='serving')return;
  try {
    for(let n=0;n<100&&calls===0;n++)await pause();
    expect(calls).toBe(1);
    // The retry clock starts on completion, not when the child accepts its work.
    for(let n=0;n<100&&started.daemon.roots[0]?.restore===undefined;n++)await pause();
    for(let n=0;n<3;n++){time+=15001;await pause();}
    expect(calls).toBe(1);
    const text=restorePhrases(started.daemon.roots).join(' ');
    expect(text).toContain('lead: its recorded ready prompt is unverified');expect(text).toContain('retry');
    time+=15001;await pause();expect(calls, JSON.stringify(started.daemon.roots[0]?.restore)).toBe(2);
    time+=60001;await pause();expect(calls, JSON.stringify(started.daemon.roots[0]?.restore)).toBe(2);
    time+=60001;await pause();expect(calls).toBe(3);
    // Incident scheduling choice: delays 60,120,240,480,960,1800 s, then
    // repeat 1800 s (the existing restore wait budget), never the 15 s beat.
    for (const delay of [240000,480000,960000,1800000,1800000]) {
      const before=calls;time+=delay-15001;await pause();expect(calls).toBe(before);
      time+=15001;await pause();expect(calls).toBe(before+1);
    }
    possible=true;time+=1800001;await pause();expect(calls).toBe(9);
    expect(started.daemon.roots[0]?.restore).toBeUndefined();
    time+=1800001;await pause();expect(calls).toBe(9);
  } finally {await started.daemon.close();}
});
