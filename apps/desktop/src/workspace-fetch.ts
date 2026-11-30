import {api,errorMessage} from './api';
import type {Membership,RemoteBranches,Workspace} from './contracts';
import {effectiveMapping} from './kustomize-images';

import {fetchRepository} from './repository-fetch';

export interface FetchActivity {repositoryId:string;name:string;started:number}
export interface FetchReport {
  running:FetchActivity[]; total:number; done:number; skipped:number;
  failures:{member:Membership;reason:string}[];
}

export async function fetchWorkspace(
  workspace:Workspace, requested:Membership[], active:()=>boolean,
  progress:(report:FetchReport)=>void,
  updated:(repo:string,reference:string,oid:string|null)=>Promise<void>,
){
  const repositories=new Map(workspace.memberships.map(m=>[m.repositoryId,m]));
  const listings=new Map<string,Promise<RemoteBranches>>();
  const fetches=new Map<string,Promise<RemoteBranches|null>>();
  const report:FetchReport={running:[],total:requested.length,done:0,skipped:0,failures:[]};
  const running=new Map<string,FetchActivity>();
  const publish=()=>{if(active())progress({...report,running:[...running.values()],failures:[...report.failures]});};
  const groups=new Map<string,Membership[]>();
  for(const member of requested){
    const target=effectiveMapping(workspace,member.repositoryId)?.deployId??member.repositoryId;
    const group=groups.get(target);
    if(group)group.push(member);else groups.set(target,[member]);
  }
  async function processMember(member:Membership){
    try{
      const mapping=effectiveMapping(workspace,member.repositoryId);
      const target=mapping?repositories.get(mapping.deployId):member;
      if(!target)throw new Error('Add the configured deploy repository to this workspace.');
      let listing=listings.get(target.id);
      if(!listing){listing=api.remoteBranches(target.id);listings.set(target.id,listing);}
      const {remotes}=await listing;
      if(!active())return;
      const reference=mapping?.reference??'';
      const tracked=reference.startsWith('refs/remotes/');
      const remote=tracked?remotes.filter(r=>reference.startsWith('refs/remotes/'+r+'/')).sort((a,b)=>b.length-a.length)[0]:
        remotes.includes('origin')?'origin':remotes.length===1?remotes[0]:undefined;
      if(!remote){
        if(tracked||remotes.length)throw new Error('No matching fetch remote.');
        report.skipped++;
      }else{
        const key=JSON.stringify([target.repositoryId,remote]);
        let fetched=fetches.get(key);
        if(!fetched){
          fetched=fetchRepository(target.repositoryId,target.id,remote,active).then(name=>name?api.remoteBranches(target.id):null);
          fetches.set(key,fetched);
        }
        const after=await fetched;
        if(!active())return;
        if(!after)throw new Error('Repository could not be fetched now.');
        if(mapping){
          const oid=after.branches.find(b=>b.remote===remote&&'refs/remotes/'+remote+'/'+b.name===reference)?.oid??null;
          await updated(member.repositoryId,reference,oid);
        }
      }
    }catch(e){report.failures.push({member,reason:errorMessage(e)});}
    report.done++;
    publish();
  }

  const queue=groups.entries();
  async function worker(){
    for(const [id,members] of queue){
      if(!active())return;
      running.set(id,{repositoryId:id,name:repositories.get(id)?.name??members[0].name,started:Date.now()});
      publish();
      try {
        for(const member of members){
          if(!active())return;
          await processMember(member);
        }
      } finally {running.delete(id);publish();}
    }
  }
  publish();
  await Promise.all(Array.from({length:Math.min(3,groups.size)},worker));
}
