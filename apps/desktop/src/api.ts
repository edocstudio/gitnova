import {SelectionReads} from './selection-reads';
import {recordPerformance} from './performance-trace';
import type {CommitHistoryPreview} from './contracts';
import type {StaleLockPreview} from './contracts';
import type {RepositoryCreateRequest,RepositoryCreateOptions,RepositoryCreatePreview,RepositoryCreateOutcome} from './contracts';
import type {StageAllPreview,RemoteAddRequest,RemoteAddPreview} from './contracts';
import type { JenkinsSelection, JenkinsSnapshot } from './contracts';
import type { HostProfile, PipelineSnapshot } from './contracts';
import type { AmendRequest, AmendPreview, AmendOriginal } from './contracts';
import type { RemoteDeleteRequest, RemoteDeletePreview } from './contracts';
import { t } from './i18n';
import { Channel, invoke, isTauri } from '@tauri-apps/api/core';
import type { HostingSelection, HostingContext, HostingRequest, HostingPreview, HostingOutcome, TagRequest, TagPreview, SubmoduleSnapshot, SubmodulePointerPreview, CloneRequest, ClonePreview, CloneOutcome, BranchTracking, WorkProgress, RecordedActivity, DiscardRequest, DiscardPreview, WorktreeRemoveRequest, WorktreeRemovePreview, WorktreeCreateRequest, WorktreeCreatePreview, StashList, StashPreview, StashRequest, CommitSearchRequest, CommitSearchPage, GraphFocus, MergeRequest, MergeStartPreview, MergeState, MergeAction, MergeActionPreview, MergeFile, RefOperation, RefOperationPreview, PushRequest, PushPreview, GraphAction, GraphActionPreview, SubmoduleUpdatePreview, RemoteBranches, RemoteSwitchPreview, LocalBranch, BranchSwitchPreview, WorkingChanges, FilePreview, CommitPreview, OperationReceipt, RepositorySnapshot, Catalog, CommitDetail, GraphCursor, GraphPage, LinkedWorktree, NativePath, RepoStatus, Submodule } from './contracts';
const selectionReads=new SelectionReads(sample=>recordPerformance({kind:'selection',name:sample.lane,milliseconds:sample.executionMs,queueMs:sample.queueMs,started:sample.started,superseded:sample.superseded}));
export const desktop = isTauri();
function call<T>(command: string, args?: Record<string, unknown>): Promise<T> {
  if (!desktop) return Promise.reject({ code: 'desktop_required', message: 'Open GitNova with npm run tauri dev to read local repositories. The browser preview has no filesystem access.' });
  const started=performance.now();
  return invoke<T>(command, args).finally(()=>recordPerformance({kind:'ipc',name:command,milliseconds:performance.now()-started})).catch((error: unknown) => {
    // Route the owning membership, never a path parsed from an error message.
    if (command !== 'auto_fetch' && args && typeof args.membershipId === 'string'
      && error && typeof error === 'object' && 'code' in error && error.code === 'locked'
      && errorMessage(error).includes('gitnova-operation.lock already exists')) {
      window.dispatchEvent(new CustomEvent('gitnova-lock-blocked', {detail: args.membershipId}));
    }
    throw error;
  });
}
function callProgress<T>(command:string,args:Record<string,unknown>,onProgress?: (event:WorkProgress)=>void):Promise<T>{
  if(!desktop || !onProgress)return call<T>(command,args);
  const channel=new Channel<WorkProgress>(onProgress);
  return call<T>(command,{...args,onProgress:channel}).finally(()=>{channel.onmessage=()=>{};});
}
// Serialize setup and teardown so an old checkout cannot replace the active watch.
let watchQueue = Promise.resolve();
function watchRepository(membershipId: string | null, changed: (healthy: boolean) => void) {
  const request = watchQueue.then(() => call<void>('watch_repository', {
    membershipId, events: new Channel<boolean>(changed),
  }));
  watchQueue = request.catch(() => {});
  return request;
}
export const api = {
  watchRepository,
  hotfixCandidate: (membershipId: string, request: import('./HotfixReview').HotfixRequest) => call<string>('hotfix_candidate', {membershipId, request}),
  previewHotfix: (membershipId: string, request: import('./HotfixReview').HotfixRequest) => call<import('./HotfixReview').HotfixPlan>('preview_hotfix', {membershipId, request}),
  prepareHotfix: (membershipId: string, request: import('./HotfixReview').HotfixRequest, expected: import('./HotfixReview').HotfixPlan) => call<OperationReceipt>('prepare_hotfix', {membershipId, request, expected}),
  previewPromotion: (membershipId: string, options: import('./contracts').PromotionOptions) =>
    call<import('./contracts').PromotionReview>('promote_selected_files', {membershipId, action: {kind: 'preview', options}}),
  publishPromotion: (membershipId: string, options: import('./contracts').PromotionOptions, token: string) =>
    call<import('./contracts').PublishedPromotion>('promote_selected_files', {membershipId, action: {kind: 'publish', options, token}}),
  reviewPromotionRequest: (membershipId: string, published: import('./contracts').PublishedPromotion) =>
    call<HostingPreview>('promote_selected_files', {membershipId, action: {kind: 'reviewRequest', published}}),
  createPromotionRequest: (membershipId: string, published: import('./contracts').PublishedPromotion, token: string) =>
    call<import('./contracts').HostedRequest>('promote_selected_files', {membershipId, action: {kind: 'createRequest', published, token}}),
  remoteEndpoint:(membershipId:string,name:string)=>call<import('./contracts').RemoteEndpointSettings>('remote_endpoint',{membershipId,name}),
  previewRemoteEndpoint:(membershipId:string,request:import('./contracts').RemoteEndpointRequest,settingsToken:string)=>call<import('./contracts').RemoteEndpointPreview>('preview_remote_endpoint',{membershipId,request,settingsToken}),
  changeRemoteEndpoint:(membershipId:string,request:import('./contracts').RemoteEndpointRequest,settingsToken:string,token:string)=>call<OperationReceipt>('change_remote_endpoint',{membershipId,request,settingsToken,token}),
  inviteMember:(membershipId:string,selection:HostingSelection,project:string,recipient:string,role:string)=>call<string>('invite_member',{membershipId,selection,project,recipient,role}),
  projectMembers:(membershipId:string,selection:HostingSelection,direct:boolean,query:string,page:number)=>call<import('./contracts').ProjectMembersPage>('project_members',{membershipId,selection,direct,query,page}),
  branchRequests:(membershipId:string,selection:HostingSelection)=>call<import('./contracts').BranchRequests>('branch_requests',{membershipId,selection}),
  workingFileText:(membershipId:string,path:NativePath)=>call<import('./contracts').WorkingFileText>('working_file_text',{membershipId,path}),
  saveWorkingFileText:(membershipId:string,path:NativePath,text:string,token:string)=>call<void>('save_working_file_text',{membershipId,path,text,token}),
  previewSubmoduleLifecycle:(membershipId:string,request:import('./contracts').SubmoduleLifecycleRequest)=>call<import('./contracts').SubmoduleLifecyclePreview>('preview_submodule_lifecycle',{membershipId,request}),
  changeSubmoduleLifecycle:(membershipId:string,request:import('./contracts').SubmoduleLifecycleRequest,token:string)=>call<OperationReceipt>('change_submodule_lifecycle',{membershipId,request,token}),
  terminalExpireIdle:(membershipId:string,id:string,minutes:number)=>call<boolean>('terminal_expire_idle',{membershipId,id,minutes}),
  terminalOpen:(membershipId:string,cols:number,rows:number)=>call<{id:string;path:string;shell:string}>('terminal_open',{membershipId,cols,rows}),
  terminalRead:(membershipId:string,id:string)=>call<{data:number[];dropped:boolean;exited:boolean}>('terminal_read',{membershipId,id}),
  terminalWrite:(membershipId:string,id:string,data:string)=>call<void>('terminal_write',{membershipId,id,data}),
  terminalResize:(membershipId:string,id:string,cols:number,rows:number)=>call<void>('terminal_resize',{membershipId,id,cols,rows}),
  terminalClose:(membershipId:string,id:string)=>call<void>('terminal_close',{membershipId,id}),
  connectionCommitIdentity:(profile:HostProfile)=>call<import('./contracts').GitCommitIdentity|null>('connection_commit_identity',{profile}),
  setConnectionCommitIdentity:(profile:HostProfile,identity:import('./contracts').GitCommitIdentity|null)=>call<void>('set_connection_commit_identity',{profile,identity}),
  repositoryIdentitySettings:(membershipId:string)=>call<import('./contracts').RepositoryIdentitySettings>('repository_identity_settings',{membershipId}),
  setRepositoryCommitIdentity:(membershipId:string,identity:import('./contracts').GitCommitIdentity,token:string)=>call<void>('set_repository_commit_identity',{membershipId,identity,token}),
  commitIdentity:(membershipId:string)=>call<import('./contracts').CommitIdentityContext>('commit_identity',{membershipId}),
  diffLineAuthors: (requests: import('./contracts').InvestigationRequest[], signal: AbortSignal) => selectionReads.run('diff-line-authors', async()=>{
    const pages:import('./contracts').InvestigationPage[]=[];
    for(const request of requests){if(signal.aborted)throw new DOMException('Diff changed','AbortError');pages.push(await call<import('./contracts').InvestigationPage>('investigate_history',{request}));}
    return pages;
  },signal),
  investigateHistory: (request: import('./contracts').InvestigationRequest) => call<import('./contracts').InvestigationPage>('investigate_history', {request}),
  previewInit: (request: import('./contracts').InitRequest) => call<import('./contracts').InitPreview>('preview_init', {request}),
  initRepository: (request: import('./contracts').InitRequest, token: string) => call<Catalog>('init_repository', {request, token}),
  previewWorktreeMaintenance:(membershipId:string,request:import('./contracts').WorktreeMaintenanceRequest)=>call<import('./contracts').WorktreeMaintenancePreview>('preview_worktree_maintenance',{membershipId,request}),
  maintainWorktree:(membershipId:string,request:import('./contracts').WorktreeMaintenanceRequest,token:string)=>call<OperationReceipt>('maintain_worktree',{membershipId,request,token}),
  previewSubmoduleSync:(membershipId:string,path:NativePath)=>call<import('./contracts').SubmoduleSyncPreview>('preview_submodule_sync',{membershipId,path}),
  syncSubmodule:(membershipId:string,path:NativePath,token:string)=>call<OperationReceipt>('sync_submodule',{membershipId,path,token}),
  previewHunks:(membershipId:string,path:NativePath,staged:boolean,signal?:AbortSignal)=>signal ? selectionReads.run('working-preview',()=>call<import('./contracts').HunkPreview>('preview_hunks',{membershipId,path,staged}),signal) : call<import('./contracts').HunkPreview>('preview_hunks',{membershipId,path,staged}),
  changeHunk:(membershipId:string,path:NativePath,staged:boolean,hunk:number,token:string)=>call<OperationReceipt>('change_hunk',{membershipId,path,staged,hunk,token}),
  previewStageAll:(membershipId:string)=>call<StageAllPreview>('preview_stage_all',{membershipId}),
  stageAll:(membershipId:string,token:string)=>call<OperationReceipt>('stage_all',{membershipId,token}),
  commitFilePreview:(membershipId:string,path:NativePath,token:string)=>call<FilePreview>('preview_commit_file',{membershipId,path,token}),
  previewRemoteAdd:(membershipId:string,request:RemoteAddRequest)=>call<RemoteAddPreview>('preview_remote_add',{membershipId,request}),
  addRemote:(membershipId:string,request:RemoteAddRequest,token:string)=>call<OperationReceipt>('add_remote',{membershipId,request,token}),
  amendOriginal: (membershipId:string,oid:string)=>call<AmendOriginal>('amend_original',{membershipId,oid}),
  previewCommitHistory: (membershipId:string,redo:boolean)=>call<CommitHistoryPreview>('preview_commit_history',{membershipId,redo}),
  applyCommitHistory: (membershipId:string,redo:boolean,token:string)=>call<OperationReceipt>('apply_commit_history',{membershipId,redo,token}),
  previewAmend: (membershipId:string,request:AmendRequest)=>call<AmendPreview>('preview_amend',{membershipId,request}),
  amendCommit: (membershipId:string,request:AmendRequest,token:string,acknowledgeRewrite:boolean)=>call<OperationReceipt>('amend_commit',{membershipId,request,token,acknowledgeRewrite}),
  previewRemoteDelete: (membershipId: string, request: RemoteDeleteRequest) => call<RemoteDeletePreview>('preview_remote_delete', { membershipId, request }),
  refreshRemoteDeleteTracking: (membershipId: string, request: RemoteDeleteRequest) => call<OperationReceipt>('refresh_remote_delete_tracking', { membershipId, request }),
  deleteRemoteBranch: (membershipId: string, request: RemoteDeleteRequest, token: string) => call<OperationReceipt>('delete_remote_branch', { membershipId, request, token }),
  previewClone: (request: CloneRequest) => call<ClonePreview>('preview_clone', { request }),
  cloneRepository: (request: CloneRequest, token: string, onProgress?: (event: WorkProgress) => void) => callProgress<CloneOutcome>('clone_repository', { request, token }, onProgress),
  recentClones: (workspaceId: string) => call<CloneOutcome[]>('recent_clones', { workspaceId }),
  previewStaleLock: (membershipId:string) => call<StaleLockPreview>('preview_stale_lock',{membershipId}),
  recoverStaleLock: (membershipId:string,token:string) => call<NativePath>('recover_stale_lock',{membershipId,token}),
  recordedActivity: (membershipId: string) => call<RecordedActivity>('recorded_activity', { membershipId }),
  previewDiscard: (membershipId: string, request: DiscardRequest, operationToken?: string, onProgress?: (event:WorkProgress)=>void) => callProgress<DiscardPreview>(operationToken ? 'preview_operation_discard' : 'preview_discard', { membershipId, request, ...(operationToken ? {operationToken} : {}) },onProgress).then(preview => { if (preview.version !== 1) throw new Error('Restart GitNova to load discard support. Nothing has been applied.'); return preview; }),
  discardChanges: (membershipId: string, request: DiscardRequest, token: string, operationToken?: string, onProgress?: (event:WorkProgress)=>void) => callProgress<OperationReceipt>(operationToken ? 'discard_operation_changes' : 'discard_changes', { membershipId, request, token, ...(operationToken ? {operationToken} : {}) },onProgress),
  previewRemoveWorktree: (membershipId: string, request: WorktreeRemoveRequest) => call<WorktreeRemovePreview>('preview_remove_worktree', { membershipId, request }).then(preview => { if (preview.version !== 1) throw new Error('Restart GitNova to load the native backend for worktree removal. Nothing has been applied.'); return preview; }),
  removeWorktree: (membershipId: string, request: WorktreeRemoveRequest, token: string) => call<OperationReceipt>('remove_worktree', { membershipId, request, token }),
  previewCreateWorktree: (membershipId: string, request: WorktreeCreateRequest) => call<WorktreeCreatePreview>('preview_create_worktree', { membershipId, request }).then(preview => { if (preview.version !== 1) throw new Error('Restart GitNova to load the native backend for worktree creation. Nothing has been applied.'); return preview; }),
  createWorktree: (membershipId: string, request: WorktreeCreateRequest, token: string) => call<OperationReceipt>('create_worktree', { membershipId, request, token }),
  stashes: (membershipId: string) => call<StashList>('stashes', { membershipId }),
  previewStash: (membershipId: string, request: StashRequest) => call<StashPreview>('preview_stash', { membershipId, request }).then(preview => { if (preview.version !== 2) throw new Error('Restart GitNova to load the native backend for this stash workflow. Nothing has been applied.'); return preview; }),
  applyStash: (membershipId: string, request: StashRequest, token: string) => call<OperationReceipt>('apply_stash', { membershipId, request, token }),
  stashPatch: (membershipId: string, request: StashRequest, token: string, path: NativePath, index: boolean) => call<{diff:string;truncated:boolean}>('stash_patch',{membershipId,request,token,path,index}),
  historicalPatch: (membershipId: string, oid: string, path: NativePath, signal?:AbortSignal) => signal ? selectionReads.run('historical-patch',()=>call<{diff:string;truncated:boolean}>('historical_patch',{membershipId,oid,path}),signal) : call<{diff:string;truncated:boolean}>('historical_patch',{membershipId,oid,path}),
  searchCommits: (request: CommitSearchRequest) => call<CommitSearchPage>('search_commits', { request }),
  focusCommit: (workspaceId: string, membershipId: string, oid: string) => call<GraphFocus>('focus_commit', { workspaceId, membershipId, oid }),
  mergeState: (membershipId: string) => call<MergeState>('merge_state', { membershipId }),
  previewMerge: (membershipId: string, request: MergeRequest) => call<MergeStartPreview>('preview_merge', { membershipId, request }),
  beginMerge: (membershipId: string, request: MergeRequest, token: string) => call<OperationReceipt>('begin_merge', { membershipId, request, token }),
  mergeFile: (membershipId: string, path: NativePath, staged = true) => call<MergeFile>('merge_file', { membershipId, path, staged }),
  previewMergeAction: (membershipId: string, action: MergeAction) => call<MergeActionPreview>('preview_merge_action', { membershipId, action }),
  applyMergeAction: (membershipId: string, action: MergeAction, token: string) => call<OperationReceipt>('apply_merge_action', { membershipId, action, token }),
  previewRefOperation: (membershipId: string, action: RefOperation) => call<RefOperationPreview>('preview_ref_operation', { membershipId, action }),
  applyRefOperation: (membershipId: string, action: RefOperation, token: string) => call<OperationReceipt>('apply_ref_operation', { membershipId, action, token }),
  repositoryLink: (membershipId:string, profiles:HostProfile[])=>call<string>('repository_link',{membershipId,profiles}),
  commitLink: (membershipId:string,selection:HostingSelection)=>call<string>('commit_link',{membershipId,selection}),
  openCiUrl: (url:string)=>call<void>('open_ci_url',{url}),
  connectJenkins: (membershipId:string,selection:JenkinsSelection)=>call<string>('connect_jenkins',{membershipId,selection,prompt:{message:t('Enter a Jenkins API token. It stays in macOS Keychain, separate from GitLab.'),confirm:t('Connect'),cancel:t('Cancel')}}),
  jenkinsBuilds: (membershipId:string,selection:JenkinsSelection,refresh=false)=>call<JenkinsSnapshot>('jenkins_builds',{membershipId,selection,refresh}),
  hostedRepositories:(profile:HostProfile,page:number)=>call<import('./contracts').HostedRepositories>('hosted_repositories',{profile,page}),
  repositoryCreateOptions:(profile:HostProfile)=>call<RepositoryCreateOptions>('repository_create_options',{profile}),
  previewRepositoryCreate:(membershipId:string,request:RepositoryCreateRequest)=>call<RepositoryCreatePreview>('preview_repository_create',{membershipId,request}),
  createRepository:(membershipId:string,request:RepositoryCreateRequest,token:string)=>call<RepositoryCreateOutcome>('create_repository',{membershipId,request,token}),
  sshAgentStatus: ()=>call<import('./contracts').SshAgentStatus>('ssh_agent_status'),
  hostAccount: (profile:HostProfile)=>call<HostingContext>('host_account',{profile}),
  connectHost: (profile:HostProfile)=>call<HostingContext>('connect_host',{profile:{provider:profile.provider,origin:profile.origin},prompt:{message:t('Enter your personal access token. GitNova verifies it before saving it in the system credential store.'),confirm:t('Connect'),cancel:t('Cancel')}}),
  disconnectHost: (profile:HostProfile)=>call<void>('disconnect_host',{profile}),
  ciConnection: (membershipId:string,oid:string,profiles:HostProfile[])=>call<HostingSelection|null>('ci_connection',{membershipId,oid,profiles}),
  jenkinsAccount: (controller:string,username:string)=>call<string|null>('jenkins_account',{controller,username}),
  connectJenkinsAccount: (controller:string,username:string)=>call<string>('connect_jenkins_account',{controller,username,prompt:{message:t('Enter a Jenkins API token. It stays in macOS Keychain.'),confirm:t('Connect'),cancel:t('Cancel')}}),
  disconnectJenkinsAccount: (controller:string,username:string)=>call<void>('disconnect_jenkins_account',{controller,username}),
  pipelineContext: (membershipId:string,selection:HostingSelection)=>call<HostingContext>('pipeline_context',{membershipId,selection}),
  connectPipeline: (membershipId:string,selection:HostingSelection)=>call<HostingContext>('connect_pipeline',{membershipId,selection,prompt:{message:t('Enter a provider access token. The verified token will be stored in macOS Keychain.'),confirm:t('Connect'),cancel:t('Cancel')}}),
  ciSummary: (membershipId:string,selection:HostingSelection)=>call<PipelineSnapshot>('ci_summary',{membershipId,selection}),
  kustomizeHistory: (membershipId:string, mapping:import('./kustomize-images').Mapping,start:number,end:number) =>
    call<{partial:boolean;records:{environment:string;image:string;at:string;commit:string}[]}>('kustomize_history',{membershipId,mapping,start,end}),
  kustomizeImages: (membershipId:string, mapping:import('./kustomize-images').Mapping) => call<import('./kustomize-images').Images>('kustomize_images',{membershipId,mapping}),
  productionDeployment: (membershipId: string, selection: HostingSelection) => call<import('./release-evidence').Deployment | null>('release_evidence',{membershipId,selection,production:true}),
  releasePipeline: (membershipId: string, selection: HostingSelection) => call<import('./contracts').PipelineRun | null>('release_evidence',{membershipId,selection,production:false}),
  pipelines: (membershipId:string,selection:HostingSelection,refresh=false)=>call<PipelineSnapshot>('pipelines',{membershipId,selection,refresh}),
  hostingContext: (membershipId:string,selection:HostingSelection)=>call<HostingContext>('hosting_context',{membershipId,selection}),
  disconnectHosting: (membershipId:string,selection:HostingSelection)=>call<HostingContext>('disconnect_hosting',{membershipId,selection}),
  connectHosting: (membershipId:string,selection:HostingSelection)=>call<HostingContext>('connect_hosting',{membershipId,selection,prompt:{message:t('Enter a provider access token. The verified token will be stored in macOS Keychain.'),confirm:t('Connect'),cancel:t('Cancel')}}),
  previewHosting: (membershipId:string,request:HostingRequest)=>call<HostingPreview>('preview_hosting',{membershipId,request}),
  createHosting: (membershipId:string,request:HostingRequest,token:string)=>call<HostingOutcome>('create_hosting',{membershipId,request,token}),
  remoteGraphTags: (membershipId:string)=>call<import("./contracts").RemoteGraphTags>("remote_graph_tags",{membershipId}),
  tagRefs: (membershipId:string,remote:string|null)=>call<import("./contracts").GitRef[]>("tag_refs",{membershipId,remote}),
  previewTag: (membershipId:string,request:TagRequest)=>call<TagPreview>('preview_tag',{membershipId,request}),
  changeTag: (membershipId:string,request:TagRequest,token:string)=>call<OperationReceipt>('change_tag',{membershipId,request,token}),
  previewPush: (membershipId: string, request: PushRequest) => call<PushPreview>('preview_push', { membershipId, request }),
  pushBranch: (membershipId: string, request: PushRequest, token: string) => call<OperationReceipt>('push_branch', { membershipId, request, token }),
  previewGraphAction: (membershipId: string, action: GraphAction) => call<GraphActionPreview>('preview_graph_action', { membershipId, action }),
  applyGraphAction: (membershipId: string, action: GraphAction, token: string) => call<OperationReceipt>('apply_graph_action', { membershipId, action, token }),
  previewSubmodulePointer: (membershipId: string, path: NativePath, stage: boolean) => call<SubmodulePointerPreview>('preview_submodule_pointer', {membershipId, path, stage}),
  changeSubmodulePointer: (membershipId: string, path: NativePath, stage: boolean, token: string) => call<OperationReceipt>('change_submodule_pointer', {membershipId, path, stage, token}),
  previewSubmoduleUpdate: (membershipId: string, path: NativePath, mode: 'initialize' | 'restore' | 'remote') => call<SubmoduleUpdatePreview>('preview_submodule_update', { membershipId, path, mode }),
  updateSubmodule: (membershipId: string, path: NativePath, mode: 'initialize' | 'restore' | 'remote', token: string) => call<OperationReceipt>('update_submodule', { membershipId, path, mode, token }),
  remoteBranches: (membershipId: string) => call<RemoteBranches>('remote_branches', { membershipId }),
  autoFetch: (membershipId:string,remote?:string)=>call<string|null>('auto_fetch',{membershipId,remote}),
  fetchRemote: (membershipId: string, remote: string, branch: string | null = null) => call<OperationReceipt>('fetch_remote', { membershipId, remote, branch }),
  pullUpstream: (membershipId: string) => call<BranchTracking>('pull_upstream', { membershipId }),
  previewPullCurrent: (membershipId: string) => call<RemoteSwitchPreview>('preview_pull_current', { membershipId }),
  pullCurrent: (membershipId: string, token: string) => call<OperationReceipt>('pull_current', { membershipId, token }),
  previewRemoteSwitch: (membershipId: string, remote: string, branch: string) => call<RemoteSwitchPreview>('preview_remote_switch', { membershipId, remote, branch }),
  switchRemoteBranch: (membershipId: string, remote: string, branch: string, token: string) => call<OperationReceipt>('switch_remote_branch', { membershipId, remote, branch, token }),
  branches: (membershipId: string) => call<LocalBranch[]>('local_branches', { membershipId }),
  previewBranchSwitch: (membershipId: string, branch: string) => call<BranchSwitchPreview>('preview_branch_switch', { membershipId, branch }),
  switchBranch: (membershipId: string, branch: string, token: string) => call<OperationReceipt>('switch_branch', { membershipId, branch, token }),
  snapshot: (membershipId: string) => call<RepositorySnapshot>('repository_snapshot', { membershipId }),
  changes: (membershipId: string) => call<WorkingChanges>('working_changes', { membershipId }),
  filePreview: (membershipId: string, path: NativePath, staged: boolean, signal?:AbortSignal) => signal ? selectionReads.run('working-preview',()=>call<FilePreview>('file_preview',{membershipId,path,staged}),signal) : call<FilePreview>('file_preview',{membershipId,path,staged}),
  commitPreview: (membershipId: string) => call<CommitPreview>('preview_commit', { membershipId }),
  changeIndex: (membershipId: string, path: NativePath, stage: boolean, token: string) => call<OperationReceipt>('change_index', { membershipId, path, stage, token }),
  commit: (membershipId: string, message: string, token: string) => call<OperationReceipt>('create_commit', { membershipId, message, token }),
  catalog: () => call<Catalog>('catalog'),
  add: (path: string) => call<Catalog>('add_repository', { path }),
  createWorkspace: (name: string) => call<Catalog>('create_workspace', { name }),
  renameWorkspace: (workspaceId: string, name: string) => call<Catalog>('rename_workspace', { workspaceId, name }),
  switchWorkspace: (workspaceId: string) => call<Catalog>('switch_workspace', { workspaceId }),
  select: (membershipId: string) => call<Catalog>('select_repository', { membershipId }),
  pin: (membershipId: string) => call<Catalog>('pin_repository', { membershipId }),
  updateMembership: (membershipId:string,name:string,path:string) => call<Catalog>('update_membership',{membershipId,name,path}),
  removeMembership: (membershipId:string) => call<Catalog>('remove_membership',{membershipId}),
  status: (membershipId: string) => call<RepoStatus>('repository_status', { membershipId }),
  graph: (membershipId: string, cursor: GraphCursor | null = null) => call<GraphPage>('graph_page', { membershipId, cursor }),
  detail: (membershipId: string, oid: string, signal?:AbortSignal) => signal ? selectionReads.run('commit-detail',()=>call<CommitDetail>('commit_detail',{membershipId,oid}),signal) : call<CommitDetail>('commit_detail',{membershipId,oid}),
  submoduleSnapshot: (membershipId: string) => call<SubmoduleSnapshot>('submodule_snapshot', { membershipId }),
  submodules: (membershipId: string) => call<Submodule[]>('submodules', { membershipId }),
  worktrees: (membershipId: string) => call<LinkedWorktree[]>('worktrees', { membershipId }),
  openRelated: (membershipId: string, path: NativePath) => call<Catalog>('open_related', { membershipId, path }),
};
export function errorMessage(error: unknown): string {
  if (error && typeof error === 'object' && 'message' in error) return String(error.message);
  return String(error);
}
