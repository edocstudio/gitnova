import {api} from './api';

// Memberships and linked worktrees of one repository share its Git operation lock.
const pending=new Map<string,Promise<string|null>>();
export async function fetchRepository(repositoryId:string,id:string,remote?:string,active=()=>true) {
  const previous=pending.get(repositoryId);
  const task=(previous??Promise.resolve()).catch(()=>null).then(()=>active()?api.autoFetch(id,remote):null);
  pending.set(repositoryId,task);
  try { return await task; }
  finally { if(pending.get(repositoryId)===task)pending.delete(repositoryId); }
}
