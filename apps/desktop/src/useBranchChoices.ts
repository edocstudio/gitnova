import {useEffect,useState} from 'react';
import {api} from './api';

export function useBranchChoices(members:string[],qualified=false) {
  const key=JSON.stringify(members);
  const [result,setResult]=useState({key:'',qualified,choices:[] as string[]});
  useEffect(()=>{
    let active=true;
    async function load() {
      const choices=new Set<string>();
      for(const id of JSON.parse(key) as string[]) {
        if(!active)return;
        try {
          const local=await api.branches(id);
          for(const branch of local) choices.add(qualified?'refs/heads/'+branch.name:branch.name);
          const remote=await api.remoteBranches(id);
          for(const branch of remote.branches) choices.add((qualified?'refs/remotes/':'')+branch.remote+'/'+branch.name);
        } catch { /* An unavailable repository can still use an explicitly entered branch. */ }
      }
      if(active)setResult({key,qualified,choices:[...choices]});
    }
    void load();
    return ()=>{active=false;};
  },[key,qualified]);
  return result.key===key && result.qualified===qualified ? result.choices : [];
}
