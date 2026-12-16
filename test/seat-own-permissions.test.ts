// Generated seat settings only. No CLI process, real home, pane or credential store.
import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdtempSync, mkdirSync, readFileSync, lstatSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { cliHookSettingsPath, grantCliHookDirectories, holdSeatSettings, installCliHooks } from '../src/launch/cli-hook.ts';
import { seatTempOf } from '../src/launch/seat-temp.ts';
import { parseToml } from '../src/launch/toml.ts';
import { leadBriefsHookFields, resolveBriefsDir } from '../src/file/briefs.ts';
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

function briefsScene() {
  const entityRoot = join(base, 'entity');
  root = join(entityRoot, 'repo'); dir = join(root, '.agents');
  const briefs = join(entityRoot, 'briefs'), outside = join(base, 'outside');
  for (const folder of [dir, briefs, outside, join(home, '.config/team')]) mkdirSync(folder, { recursive: true });
  const entityFile = join(home, '.config/team/entities.yaml');
  const boundary = (folder: string) => writeFileSync(entityFile, `synthetic:\n  root: ${folder}\n`);
  boundary(entityRoot);
  const resolution = () => resolveBriefsDir({ raw: briefs, home, entity: 'synthetic', root,
    project: 'synthetic', workspaceMode: 'shared', seats: [{ name: 'worker', cli: 'claude-code', cwd: '.' }], mode: 'launch' });
  const refresh = () => {
    const result = resolution();
    const landed = installCliHooks(dir, 'synthetic', [{ name: 'worker', cli: 'claude-code', launcher: 'claude-code',
      launch: 'claude', role: 'orchestrator', permissionMode: 'default', ...(result.kind === 'ok' ? { briefsDir: result.path } : result.kind === 'refused' ? { refusedBriefsDir: briefs } : {}) }],
      { project: 'synthetic', root, home, entity: 'synthetic' }, root, null);
    expect(landed.worker).toBe(path());
    return result;
  };
  const revoked = () => {
    const settings = read();
    expect(settings.permissions.additionalDirectories).not.toContain(briefs);
    for (const tool of ['Read', 'Edit', 'Write']) expect(settings.permissions.allow).not.toContain(`${tool}(${briefs}/**)`);
    expect(settings.permissions.allow).toContain(`Edit(/${seatTempOf(home, root, 'synthetic', 'worker').path}/**)`);
  };
  return { briefs, outside, boundary, resolution, refresh, revoked };
}

test('refresh revokes its previous briefs grants when the folder becomes an outside symlink', () => {
  const scene = briefsScene();
  expect(scene.refresh().kind).toBe('ok');
  expect(read().permissions.additionalDirectories).toContain(scene.briefs);
  renameSync(scene.briefs, `${scene.briefs}.before`);
  symlinkSync(scene.outside, scene.briefs);
  expect(scene.refresh().kind).toBe('refused');
  scene.revoked();
});

test('refresh revokes its previous briefs grants when the entity boundary excludes them', () => {
  const scene = briefsScene();
  expect(scene.refresh().kind).toBe('ok');
  scene.boundary(root);
  expect(scene.refresh().kind).toBe('refused');
  scene.revoked();
});

test('revoking managed briefs grants preserves a user-added directory, rules, asks and denies', () => {
  const scene = briefsScene();
  expect(scene.refresh().kind).toBe('ok');
  const user = join(base, 'user-granted'); mkdirSync(user);
  const settings = read();
  settings.permissions.additionalDirectories.push(user);
  const userRules = ['Read', 'Edit', 'Write'].map(tool => `${tool}(/${user}/**)`);
  settings.permissions.allow.push(...userRules);
  settings.permissions.ask = ['Bash(synthetic *)']; settings.permissions.deny = ['Read(//private/**)'];
  writeFileSync(path(), JSON.stringify(settings));
  scene.boundary(root);
  expect(scene.refresh().kind).toBe('refused');
  const after = read();
  expect(after.permissions.additionalDirectories).toContain(user);
  for (const rule of userRules) expect(after.permissions.allow).toContain(rule);
  expect(after.permissions.ask).toEqual(settings.permissions.ask);
  expect(after.permissions.deny).toEqual(settings.permissions.deny);
  scene.revoked();
});

test('legacy settings remove only the exact refused managed location and retain user entries', () => {
  const scene = briefsScene();
  const user = join(base, 'legacy-user'); mkdirSync(user);
  mkdirSync(dirname(path()), { recursive: true, mode: 0o700 });
  writeFileSync(path(), JSON.stringify({ permissions: {
    additionalDirectories: [scene.briefs, user],
    allow: [`Read(${scene.briefs}/**)`, `Edit(${scene.briefs}/**)`, `Write(${scene.briefs}/**)`, `Read(/${user}/**)`],
    ask: ['Bash(synthetic *)'], deny: ['Read(//private/**)'],
  } }), { mode: 0o600 });
  scene.boundary(root);
  expect(scene.refresh().kind).toBe('refused');
  scene.revoked();
  expect(read().permissions.additionalDirectories).toContain(user);
  expect(read().permissions.allow).toContain(`Read(/${user}/**)`);
  expect(read().permissions.ask).toEqual(['Bash(synthetic *)']);
  expect(read().permissions.deny).toContain('Read(//private/**)');
});

test('legacy settings keep an allowed declared managed location and unrelated user grants', () => {
  const scene = briefsScene();
  mkdirSync(dirname(path()), { recursive: true, mode: 0o700 });
  writeFileSync(path(), JSON.stringify({ permissions: { additionalDirectories: [scene.briefs],
    allow: [`Read(${scene.briefs}/**)`, 'Read(//user-preserved/**)'] } }), { mode: 0o600 });
  expect(scene.refresh().kind).toBe('ok');
  expect(read().permissions.additionalDirectories).toContain(scene.briefs);
  expect(read().permissions.allow).toContain(`Read(${scene.briefs}/**)`);
  expect(read().permissions.allow).toContain('Read(//user-preserved/**)');
});

test('the ownership record is private and a different seat binding refuses without changing settings', () => {
  expect(setup().worker).toBe(path());
  const recordPath = `${path()}.managed-permissions.json`;
  expect(lstatSync(recordPath).mode & 0o777).toBe(0o600);
  const record = JSON.parse(readFileSync(recordPath, 'utf8'));
  expect(record.binding).toEqual({ settings: path(), root, session: 'synthetic', seat: 'worker' });
  const before = readFileSync(path(), 'utf8');
  record.binding.seat = 'other'; writeFileSync(recordPath, JSON.stringify(record));
  expect(setup().worker).toBeUndefined();
  expect(readFileSync(path(), 'utf8')).toBe(before);
});

test('a settings rollback restores the ownership needed by the next revocation', () => {
  const scene = briefsScene(); expect(scene.refresh().kind).toBe('ok');
  const restore = holdSeatSettings(dir, 'synthetic', 'worker');
  scene.boundary(root); expect(scene.refresh().kind).toBe('refused'); scene.revoked();
  expect(restore()).toBe(true);
  expect(read().permissions.additionalDirectories).toContain(scene.briefs);
  expect(scene.refresh().kind).toBe('refused'); scene.revoked();
});

test('the post-launch writer revokes its operator folder after the resolver refuses a symlink, preserving user grants', () => {
  const scene = briefsScene(); expect(scene.resolution().kind).toBe('ok');
  expect(setup().worker).toBe(path());
  const user = join(base, 'post-user'); mkdirSync(user);
  const settings = read();
  settings.permissions.additionalDirectories.push(user);
  settings.permissions.allow.push(`Edit(/${user}/**)`);
  settings.sandbox = { filesystem: { allowWrite: [user] } };
  writeFileSync(path(), JSON.stringify(settings));
  const binding = { root, session: 'synthetic', seat: 'worker' };
  expect(grantCliHookDirectories(path(), { readOnly: [], readWrite: [scene.briefs] }, binding)).toBe(true);
  expect(read().permissions.allow).toContain(`Edit(/${scene.briefs}/**)`);
  renameSync(scene.briefs, `${scene.briefs}.before`); symlinkSync(scene.outside, scene.briefs);
  expect(scene.resolution().kind).toBe('refused');
  expect(grantCliHookDirectories(path(), { readOnly: [], readWrite: [] }, binding)).toBe(true);
  const after = read();
  expect(after.permissions.additionalDirectories).not.toContain(scene.briefs);
  expect(after.permissions.allow).not.toContain(`Read(/${scene.briefs}/**)`);
  expect(after.permissions.allow).not.toContain(`Edit(/${scene.briefs}/**)`);
  expect(after.sandbox.filesystem.allowWrite).not.toContain(scene.briefs);
  expect(after.permissions.additionalDirectories).toContain(user);
  expect(after.permissions.allow).toContain(`Edit(/${user}/**)`);
  expect(after.sandbox.filesystem.allowWrite).toContain(user);
  expect(after.permissions.allow).toContain(`Edit(/${seatTempOf(home, root, 'synthetic', 'worker').path}/**)`);
});

test('a hook-only refresh preserves another writer’s current vault and operator permissions', () => {
  const scene = briefsScene(); expect(setup().worker).toBe(path());
  const binding = { root, session: 'synthetic', seat: 'worker' };
  expect(grantCliHookDirectories(path(), { readOnly: [scene.outside], readWrite: [scene.briefs] }, binding)).toBe(true);
  expect(setup().worker).toBe(path());
  const after = read();
  expect(after.permissions.allow).toContain(`Read(/${scene.outside}/**)`);
  expect(after.permissions.allow).toContain(`Edit(/${scene.briefs}/**)`);
  expect(after.permissions.additionalDirectories).toContain(scene.briefs);
  expect(after.sandbox.filesystem.allowWrite).toContain(scene.briefs);
  expect(after.permissions.deny).toContain(`Edit(/${scene.outside}/**)`);
});

test('legacy operator refusal metadata never grants an operator folder on the hook path', () => {
  const scene = briefsScene();
  const team = { project: 'synthetic', entity: 'synthetic', orchestrator: 'lead', briefs: scene.briefs,
    seats: [{ name: 'worker', cli: 'claude-code', role: 'operator', cwd: '.' }] } as unknown as Parameters<typeof leadBriefsHookFields>[0];
  expect(leadBriefsHookFields(team, home, root, 'worker')).toEqual({});
  scene.boundary(root);
  expect(leadBriefsHookFields(team, home, root, 'worker')).toEqual({ refusedBriefsDir: scene.briefs });
});

test('the post-launch writer retires an exact refused legacy directory without removing other legacy entries', () => {
  const scene = briefsScene(); expect(setup().worker).toBe(path());
  const settings = read(), user = join(base, 'legacy-post-user'); mkdirSync(user);
  settings.permissions.additionalDirectories.push(scene.briefs, user);
  settings.permissions.allow.push(`Edit(/${scene.briefs}/**)`, `Edit(/${user}/**)`);
  settings.sandbox = { filesystem: { allowWrite: [scene.briefs, user] } };
  writeFileSync(path(), JSON.stringify(settings));
  scene.boundary(root); expect(scene.resolution().kind).toBe('refused');
  expect(grantCliHookDirectories(path(), { readOnly: [], readWrite: [] },
    { root, session: 'synthetic', seat: 'worker', refusedLocations: [scene.briefs] })).toBe(true);
  expect(read().permissions.additionalDirectories).not.toContain(scene.briefs);
  expect(read().permissions.allow).not.toContain(`Edit(/${scene.briefs}/**)`);
  expect(read().sandbox.filesystem.allowWrite).not.toContain(scene.briefs);
  expect(read().permissions.additionalDirectories).toContain(user);
  expect(read().permissions.allow).toContain(`Edit(/${user}/**)`);
  expect(read().sandbox.filesystem.allowWrite).toContain(user);
});
