// Generated seat settings only. No CLI process, real home, pane or credential store.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cliHookSettingsPath, installCliHooks } from '../src/launch/cli-hook.ts';
import { seatTempOf } from '../src/launch/seat-temp.ts';
import { parseToml } from '../src/launch/toml.ts';
import { writeCursorCommandDeny } from '../src/launch/grok-command-deny.ts';
let base:string,home:string,root:string,dir:string;
let prior:string|undefined;
beforeEach(()=>{
  base=mkdtempSync(join(tmpdir(),'seat-own-allow-'));home=join(base,'home');root=join(base,'root');dir=join(root,'.agents');
  mkdirSync(dir,{recursive:true});mkdirSync(home,{recursive:true});
  prior=process.env.TEAM_HOOKS_HOME;process.env.TEAM_HOOKS_HOME='project';
});
afterEach(()=>{if(prior===undefined)delete process.env.TEAM_HOOKS_HOME;else process.env.TEAM_HOOKS_HOME=prior;rmSync(base,{recursive:true,force:true});});
const TOOLS=['ack','inbox_ack','inbox_check','inbox_read'].map(name=>`mcp__team-inbox__${name}`);
function setup(seat='worker',session='synthetic'){
  return installCliHooks(dir,session,[{name:seat,cli:'claude-code',launch:'claude',launcher:'claude-code',role:'builder',permissionMode:'default'}],
    {project:'synthetic',root,home,entity:'synthetic'},root,null);
}
function path(seat='worker',session='synthetic'){return cliHookSettingsPath(dir,session,seat)!;}
function read(seat='worker',session='synthetic'){return JSON.parse(readFileSync(path(seat,session),'utf8'));}

test('Claude setup pre-allows only the four owned inbox operations and the exact recursive seat scratch',()=>{
  expect(setup().worker).toBe(path());const settings=read();const own=seatTempOf(home,root,'synthetic','worker').path;
  expect(settings.permissions.allow.filter((rule:string)=>rule.startsWith('mcp__team-inbox__')).sort()).toEqual([...TOOLS].sort());
  const scratch=settings.permissions.allow.filter((rule:string)=>rule.includes('seat-tmp'));
  expect(scratch.sort()).toEqual([`Read(/${own}/**)`,`Edit(/${own}/**)`].sort());
  expect(settings.permissions.additionalDirectories).toContain(own);
  expect(settings.permissions.additionalDirectories).not.toContain(dirname(own));
  expect(settings.permissions.allow).not.toContain('mcp__team-inbox__*');
  expect(settings.permissions.allow).not.toContain('mcp__team-inbox__inbox_send');
  expect(settings.permissions.allow).not.toContain('mcp__team-inbox__inbox_reply');
});

test('setup preserves existing permission lists and unrelated settings, and adds no duplicates on a second setup',()=>{
  const file=path();mkdirSync(dirname(file),{recursive:true,mode:0o700});
  const before={theme:'synthetic',env:{SYNTHETIC_KEEP:'yes'},permissions:{allow:['Read(//preserved/**)'],ask:['Bash(synthetic *)'],deny:['Read(//private/**)']}};
  writeFileSync(file,JSON.stringify(before),{mode:0o600});
  expect(setup().worker).toBe(file);const once=read();expect(setup().worker).toBe(file);const twice=read();
  expect(twice.theme).toBe('synthetic');expect(twice.env.SYNTHETIC_KEEP).toBe('yes');
  expect(twice.permissions.allow).toContain('Read(//preserved/**)');expect(twice.permissions.ask).toEqual(before.permissions.ask);expect(twice.permissions.deny).toContain('Read(//private/**)');
  expect(twice.permissions).toEqual(once.permissions);
  expect(new Set(twice.permissions.allow).size).toBe(twice.permissions.allow.length);
});

test('different seats and sessions never acquire each other’s scratch or the scratch parent',()=>{
  setup('worker','synthetic');setup('peer','synthetic');setup('worker','another');
  const own=seatTempOf(home,root,'synthetic','worker').path;
  for(const [seat,session]of [['peer','synthetic'],['worker','another']]){
    const settings=read(seat,session),other=seatTempOf(home,root,session!,seat!).path;
    expect(settings.permissions.allow).toContain(`Edit(/${other}/**)`);
    expect(JSON.stringify(settings.permissions)).not.toContain(own);
    expect(settings.permissions.additionalDirectories).not.toContain(dirname(own));
  }
});

test('malformed existing permission lists are refused rather than replaced',()=>{
  const file=path();mkdirSync(dirname(file),{recursive:true,mode:0o700});const text='{"permissions":{"allow":"not a list"}}\n';writeFileSync(file,text,{mode:0o600});
  expect(setup().worker).toBeUndefined();expect(readFileSync(file,'utf8')).toBe(text);
});

test('Gemini receives a four-tool policy outside its writable scratch, with no server trust or path write bypass',()=>{
  const landed=installCliHooks(dir,'synthetic',[{name:'worker',cli:'gemini',launch:'gemini',role:'builder'}],
    {project:'synthetic',root,home,entity:'synthetic'},root,null);
  expect(landed.worker).toBe(path());
  const policyPath=`${landed.worker}.inbox-policy.toml`;
  const text=readFileSync(policyPath,'utf8');const parsed=parseToml(text);
  expect(parsed.rule).toEqual([{mcpName:'team-inbox',toolName:['ack','inbox_ack','inbox_check','inbox_read'],decision:'allow',priority:200}]);
  expect(policyPath.startsWith(seatTempOf(home,root,'synthetic','worker').path)).toBe(false);
  expect(text).not.toContain('write_file');expect(text).not.toContain('trust');
});

test('permission refresh preserves unrelated provider-named environment entries but clears managed routes',()=>{
  const file=path();mkdirSync(dirname(file),{recursive:true,mode:0o700});
  writeFileSync(file,JSON.stringify({env:{ANTHROPIC_SYNTHETIC_KEEP:'yes',ANTHROPIC_BASE_URL:'https://synthetic.invalid',ANTHROPIC_MODEL:'old'}}),{mode:0o600});
  expect(setup().worker).toBe(file);
  expect(read().env).toEqual({ANTHROPIC_SYNTHETIC_KEEP:'yes'});
});

test('Cursor setup merges the four exact tool rules into only the guarded own project file',()=>{
  const cwd=join(root,'worker');mkdirSync(join(cwd,'.cursor'),{recursive:true});
  const config=join(cwd,'.cursor/cli.json');
  const before={theme:'synthetic',permissions:{allow:['Shell(synthetic)'],deny:['Read(.env*)']}};
  writeFileSync(config,JSON.stringify(before));
  const place={cli:'cursor',seat:'worker',cwd,root,home,lobby:join(base,'lobby'),peers:[]};
  const scratch=seatTempOf(home,root,'synthetic','worker').path;
  expect(writeCursorCommandDeny('off',place,undefined,{scratch})).toEqual({ok:true});
  const once=JSON.parse(readFileSync(config,'utf8'));
  expect(writeCursorCommandDeny('off',place,undefined,{scratch})).toEqual({ok:true});
  expect(JSON.parse(readFileSync(config,'utf8'))).toEqual(once);
  expect(once.theme).toBe(before.theme);expect(once.permissions.deny).toEqual(before.permissions.deny);
  expect(once.permissions.allow).toEqual(['Shell(synthetic)',...['ack','inbox_ack','inbox_check','inbox_read'].map(tool=>`Mcp(team-inbox:${tool})`),`Read(${scratch}/**)`,`Write(${scratch}/**)`]);
});
