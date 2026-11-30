import {expect,it,vi} from 'vitest';
import {api} from './api';
import type {Membership,Workspace} from './contracts';
import {fetchWorkspace,type FetchReport} from './workspace-fetch';
import {fetchRepository} from './repository-fetch';

vi.mock('./kustomize-images',()=>({effectiveMapping:()=>null}));
it('runs three repositories at once and queues a linked-worktree fetch behind the same repository',async()=>{
  const members:Membership[]=Array.from({length:5},(_,i)=>({
    id:'m'+i,repositoryId:'r'+i,name:'repo'+i,pinned:false,worktreeId:null,
  }));
  const workspace={memberships:members} as Workspace;
  const release=new Map<string,()=>void>();
  const calls:string[]=[];
  const reports:FetchReport[]=[];
  vi.spyOn(api,'remoteBranches').mockResolvedValue({remotes:['origin'],branches:[]});
  vi.spyOn(api,'autoFetch').mockImplementation(async id=>{
    calls.push(id);
    await new Promise<void>(resolve=>release.set(id,resolve));
    return 'origin';
  });
  try {
    const task=fetchWorkspace(workspace,members,()=>true,r=>reports.push(r),async()=>{});
    await vi.waitFor(()=>expect(calls).toEqual(['m0','m1','m2']));
    expect(reports.at(-1)?.running.map(item=>item.name)).toEqual(['repo0','repo1','repo2']);
    const linked=fetchRepository('r0','linked');
    release.get('m1')!();
    await vi.waitFor(()=>expect(calls).toContain('m3'));
    expect(calls).not.toContain('linked');
    release.get('m0')!();release.get('m2')!();release.get('m3')!();
    await vi.waitFor(()=>expect(calls).toEqual(expect.arrayContaining(['m4','linked'])));
    release.get('m4')!();release.get('linked')!();
    await Promise.all([task,linked]);
    expect(Math.max(...reports.map(r=>r.running.length))).toBe(3);
    expect(reports.at(-1)).toMatchObject({done:5,total:5,running:[],failures:[]});
  } finally {vi.restoreAllMocks();}
});
