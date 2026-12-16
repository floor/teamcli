// A long-lived read-only consumer still re-resolves expiry every tick. Only
// verified source declarations are cached; policy resolution and admission are not.
import {lstatSync} from 'node:fs';
import {homedir} from 'node:os';
import {dirname,join} from 'node:path';
import {entitiesPath} from '../entities.ts';
import {agentsDir} from '../registry/agents.ts';
import {projectsFile} from '../registry/projects.ts';
import {teamConfigRecordPath} from '../registry/team-config-store.ts';
import {teamIdOf} from '../registry/teams.ts';
import {machineSettingsPath} from '../settings/declared.ts';
import {keyFolder} from '../store/keys.ts';
import {readEntityPolicySource,readProjectPolicySource,readSeatPolicySource,readTeamPolicySource,type PolicyChainInput} from './sources.ts';
import type {PolicyChainSources,PolicySourceRead} from './resolve.ts';

// Match the state's coarse-clock guard (state.ts RACY_NS). A very recent write
// is read normally rather than claiming that a same-tick edit is unchanged.
const RACY_NS=100_000_000n;
function stamp(paths: readonly string[]): string | null {
 try {
  const parents=new Map<string,string>();
  const files=paths.map(path=>{
   // A cached result must not hide a changed directory ownership/mode or
   // link from the original reader's path guards. Links use that reader.
   for(let dir=dirname(path);!parents.has(dir);dir=dirname(dir)){
    try{const p=lstatSync(dir,{bigint:true});if(!p.isDirectory()||p.isSymbolicLink())throw new Error('not a plain directory');parents.set(dir,`${dir}:${p.dev}:${p.ino}:${p.mode}:${p.uid}:${p.gid}`);}
    catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;parents.set(dir,`${dir}:absent`);}
    if(dirname(dir)===dir)break;
   }
   try {
    const s=lstatSync(path,{bigint:true});
    if(!s.isFile()||BigInt(Date.now())*1_000_000n-s.ctimeNs<RACY_NS||BigInt(Date.now())*1_000_000n-s.mtimeNs<RACY_NS)throw new Error('not stable');
    return `${path}:${s.dev}:${s.ino}:${s.size}:${s.mode}:${s.uid}:${s.gid}:${s.nlink}:${s.mtimeNs}:${s.ctimeNs}`;
   }catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return `${path}:absent`;throw error;}
  });
  return [...files,...parents.values()].join('\0');
 }catch{return null;}
}

/** One health consumer owns a bounded cache of verified source/target pairs.
 * File, key, machine-source setting or supplied declaration changes invalidate
 * it. Read errors and racing changes never become empty successful sources.
 * Team registry/file selection and signature verification stay in the original
 * readers; no new authority is inferred from this derived cache. */
export function createPolicyChainReader(): (input: PolicyChainInput) => PolicyChainSources {
 const cache=new Map<string,{stamp:string;value:PolicySourceRead}>();
 // Bound retained successful source/target pairs. Eviction only costs a
 // fresh read/verification, never changes a decision.
 const MAX_SOURCES=128;
 const source=(id:string,paths:string[],read:()=>PolicySourceRead):PolicySourceRead=>{
  const before=stamp(paths),held=cache.get(id);
  if(before!==null&&held?.stamp===before)return structuredClone(held.value);
  cache.delete(id);
  const value=read(),after=stamp(paths);
  if(before!==null&&after!==null&&before!==after)return {ok:false,level:value.level,target:value.target,source:paths[0],why:'the policy source changed during its read'};
  if(value.ok&&before!==null&&before===after){
   cache.set(id,{stamp:before,value:structuredClone(value)});
   while(cache.size>MAX_SOURCES)cache.delete(cache.keys().next().value!);
  }
  return value;
 };
 return(input)=>{
  const home=input.home??homedir(),key=join(keyFolder(home),'key.json');
  const entity=input.entity??input.team?.entity??null,project=input.projectId??null;
  const root=input.teamRoot??null,team=input.team??null,seat=input.seat??null,agent=input.agentId??null;
  // Supplied policies are an existing source, independent of the disk team's
  // copy. Include their exact context so an in-place token edit cannot hit.
  const context=JSON.stringify([team?.project,team?.policies,team?.deliveryOrder]);
  const teamPaths=[key,machineSettingsPath(home)];
  if(root!==null)teamPaths.push(join(root,'.agents','team.yaml'),teamConfigRecordPath(home,teamIdOf(root)));
  const seatPaths=agent===null?[key]:[join(agentsDir(home),`${agent}.yaml`),key];
  return {
   entity:source(JSON.stringify(['entity',home,entity]),[entitiesPath(home),key],()=>readEntityPolicySource(home,entity)),
   project:source(JSON.stringify(['project',home,project]),[projectsFile(home),key],()=>readProjectPolicySource(home,project)),
   team:source(JSON.stringify(['team',home,root,context,process.env.TEAM_CONFIG_SOURCE]),teamPaths,()=>readTeamPolicySource(home,root,team)),
   seat:source(JSON.stringify(['seat',home,agent,seat]),seatPaths,()=>readSeatPolicySource(home,agent,seat)),
  };
 };
}
