import {GitAccess} from './GitAccess';
import {gitAccess} from './git-access';
import {useEffect,useId,useRef,useState} from 'react';
import {api,errorMessage} from './api';
import type {OperationReceipt,SubmoduleDeclaration,SubmoduleLifecyclePreview,SubmoduleLifecycleRequest} from './contracts';
import {t} from './i18n';
export function SubmoduleDeclarationRow({declaration, disabled, onReview}: {
  declaration: SubmoduleDeclaration;
  disabled: boolean;
  onReview: () => void;
}) {
  const {name, path, checkoutPresent, blockedReason} = declaration;
  return <div className="branch-submodule-row submodule-declaration">
    <strong>{path.display}</strong>
    <span className="branch-submodule-state">
      <span>.gitmodules{name !== path.display && <> · {name}</>}</span>
      {blockedReason ? t(blockedReason) : checkoutPresent ? t('Checkout found. Review its commit.') : t('No commit recorded yet.')}
    </span>
    {!blockedReason && <button disabled={disabled} onClick={onReview}>
      {checkoutPresent ? t('Stage registration…') : t('Review download…')}
    </button>}
  </div>;
}

export function SubmoduleLifecycle({
  membershipId, workspaceRepositories, selectedPath, action = 'add', reviewOnOpen = false,
  disabled, onBusyChange, onDone, onClose,
}: {
  membershipId: string;
  workspaceRepositories?: {id:string;name:string}[];
  selectedPath?: string;
  action?: SubmoduleLifecycleRequest['kind'];
  reviewOnOpen?: boolean;
  disabled: boolean;
  onBusyChange: (value: boolean) => void;
  onDone: (receipt: OperationReceipt) => Promise<void>;
  onClose: () => void;
}) {
 const indexAction = action === 'stage' || action === 'unstage';
 const download = action === 'download';
 const sourceId=useId(),pathId=useId();
 const [path,setPath]=useState(selectedPath??''),[source,setSource]=useState(''),[preview,setPreview]=useState<SubmoduleLifecyclePreview|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');const flight=useRef(false);
 const [sourceRepo,setSourceRepo]=useState(''),[sourceLoading,setSourceLoading]=useState(false);
 const sourceSequence=useRef(0);
 function suggest(value:string){const tail=value.replace(/[/\\]+$/,'').split(/[/\\]/).pop()?.replace(/\.git$/i,'');if(!selectedPath&&tail&&!path)setPath(tail);}
 async function selectSource(id:string){
   const serial=++sourceSequence.current;setSourceRepo(id);setSourceLoading(!!id);setError('');
   if(!id){setSource('');return;}
   try{
     const remotes=await api.remoteBranches(id);
     if(serial!==sourceSequence.current)return;
     const name=remotes.remotes.includes('origin')?'origin':remotes.remotes.length===1?remotes.remotes[0]:null;
     const urls=name?remotes.urls?.[name]:undefined;
     if(!urls||urls.length!==1)throw new Error('Choose the repository URL manually.');
     setSource(urls[0]);suggest(workspaceRepositories?.find(repo=>repo.id===id)?.name??urls[0]);
   }catch(e){if(serial===sourceSequence.current){setSource('');setError(errorMessage(e));}}
   finally{if(serial===sourceSequence.current)setSourceLoading(false);}
 }
 const unsafeSource=!indexAction&&!selectedPath&&gitAccess(source)==='unsafe';
 async function review() {
   if (flight.current || disabled || unsafeSource) return;
   flight.current = true;
   setBusy(true);
   setError('');
   try {
     setPreview(await api.previewSubmoduleLifecycle(membershipId, {kind:action, path, source, id:''}));
   } catch (e) {
     setError(errorMessage(e));
   } finally {
     flight.current = false;
     setBusy(false);
   }
 }
 // A row click already selects a known path and action. Skip the manual form.
 useEffect(() => {
   if (!reviewOnOpen) return;
   let cancelled = false;
   queueMicrotask(() => { if (!cancelled) void review(); });
   return () => { cancelled = true; };
 }, [membershipId, selectedPath, action, reviewOnOpen]);
 async function apply(){if(!preview||preview.blockedReason||flight.current||disabled)return;flight.current=true;setBusy(true);onBusyChange(true);setError('');try{const receipt=await api.changeSubmoduleLifecycle(membershipId,preview.request,preview.token);setPreview(null);await onDone(receipt);if(receipt.status==='succeeded')onClose();else setError(`${t(receipt.summary)} ${receipt.recovery??''}`);}catch(e){setError(errorMessage(e));setPreview(null);}finally{flight.current=false;setBusy(false);onBusyChange(false);}}
 const title = download ? t('Download submodule') : indexAction ? t(action === 'stage' ? 'Stage registration' : 'Unstage registration') : action === 'remove' ? t('Remove submodule registration') : t('Add submodule');
 const pointerOnly = indexAction && preview && preview.manifestBefore === preview.manifestAfter;
 return <div className="submodule-preview" role="region" aria-label={t('Review submodule registration')}>
   <strong>{title}{(preview?.request.path || selectedPath) && <> · <code>{preview?.request.path ?? selectedPath}</code></>}</strong>
   {busy && <p role="status" className="operation-wait"><span className="loading-spin" aria-hidden="true">↻</span>{download && preview ? t('Downloading submodule…') : t('Checking submodule registration…')}</p>}
   {preview ? <>
     <p>{t('Parent branch')}: {preview.branch ?? t('Detached HEAD')}</p>
     {preview.childHead && <p>{t('Submodule checkout')}: <code>{preview.childHead.slice(0,12)}</code></p>}
     {download ? <>
       <p>.gitmodules · <code>{preview.registrationName}</code></p>
       <p>{t('Source')} · <code>{preview.request.source}</code></p>
       <p>{t('Checks out the default branch without changing parent staging. Review the downloaded commit before staging the registration. Configured Git filters may run.')}</p>
     </> : indexAction ? pointerOnly
       ? <p>{t('Only the commit pointer changes in the parent index. The .gitmodules file and child checkout stay unchanged.')}</p>
       : <>
         <p>{t('Changes the parent index for the entire .gitmodules file and this gitlink together. Working files, child commits and branches are kept.')}</p>
         <details><summary>{t('Manifest staging change')}</summary><strong>{t('Before')}</strong><pre>{preview.manifestBefore}</pre><strong>{t('After')}</strong><pre>{preview.manifestAfter}</pre></details>
       </>
     : action === 'remove' ? <p>{t('Stages removal of this gitlink and its .gitmodules entry. Child files, local commits and retained Git metadata stay on disk. This does not delete the child repository.')}</p>
     : <>
       <p>{preview.request.source}</p>
       <p>{preview.download ? t('Downloads the source default branch into this new folder, then stages .gitmodules and its commit pointer. The downloaded commit is known after completion. Nested modules are not initialized.') : t('Registers this existing child commit without switching its branch or changing its files. Stages .gitmodules and its pointer.')}</p>
     </>}
     {action === 'stage' && preview.registrationName && <p>{t('Also initializes this submodule in the parent’s local Git configuration.')}</p>}
     {action === 'add' && preview.registrationName && <p className="notice">{t('A previous submodule object store will be retained. This registration uses a new Git metadata name.')} <code>{preview.registrationName}</code></p>}
     {!download && !pointerOnly && <p className="hint">{t('Review both staged entries in Working changes before committing. Unrelated staged files remain unchanged. Configured Git filters may run after confirmation.')}</p>}
     {!download && <details><summary>{t('Recovery details')}</summary><code>{preview.recoveryDir.display}</code></details>}
     {preview.blockedReason && <p className="notice" role="status">{t(preview.blockedReason)}</p>}
     <div className="submodule-confirm">
       <button disabled={busy} onClick={() => reviewOnOpen ? onClose() : setPreview(null)}>{t('Back')}</button>
       <button className={action === 'remove' ? 'danger-action' : 'primary'} disabled={busy || disabled || !!preview.blockedReason} onClick={() => void apply()}>
         {indexAction || download ? title : action === 'remove' ? t('Remove registration and keep files') : t('Add reviewed submodule')}
       </button>
     </div>
   </> : reviewOnOpen ? <div className="submodule-confirm">
     <button disabled={busy} onClick={onClose}>{t('Back')}</button>
     {!busy && <button disabled={disabled} onClick={() => void review()}>{t('Retry')}</button>}
   </div> : <form onSubmit={e=>{e.preventDefault();void review();}}>
 {!selectedPath&&<div className="submodule-add-fields">{!indexAction&&<>{Boolean(workspaceRepositories?.length)&&<><label>{t('Workspace repository')}<select value={sourceRepo} disabled={busy||disabled} onChange={e=>void selectSource(e.target.value)}><option value="">{t('Enter URL or local source')}</option>{workspaceRepositories?.map(repo=><option key={repo.id} value={repo.id}>{repo.name}</option>)}</select></label></>}<label htmlFor={sourceId}>{t('Repository URL or local source')}</label><input id={sourceId} aria-describedby={`${sourceId}-help`} value={source} disabled={busy||disabled} maxLength={8192} placeholder="https://git.example.com/team/library.git" onChange={e=>{sourceSequence.current++;setSourceLoading(false);setSourceRepo('');setSource(e.target.value);}} onBlur={()=>suggest(source)}/><small id={`${sourceId}-help`}>{t('The repository to download, or an existing local Git repository to register.')}</small>{source&&<GitAccess url={source}/>}</>}<label htmlFor={pathId}>{t('Submodule folder')}</label><input id={pathId} aria-describedby={`${pathId}-help`} value={path} disabled={busy||disabled} maxLength={512} placeholder="packages/library" onChange={e=>setPath(e.target.value)}/><small id={`${pathId}-help`}>{t('Where it belongs inside the current repository. Example: packages/library. This is a relative folder, not a second repository URL.')}</small>{!indexAction&&<p className="hint">{t('Source repository → folder in this repository')}: <code>{unsafeSource?'…':source||'…'} → {path||'…'}</code></p>}</div>}{selectedPath&&<p><code>{selectedPath}</code></p>}
 <div className="submodule-confirm"><button type="button" disabled={busy} onClick={onClose}>{t('Cancel')}</button><button disabled={busy||disabled||unsafeSource||sourceLoading||!path||!indexAction&&!selectedPath&&!source}>{t('Review registration change')}</button></div></form>}
   {error && <p className="inline-error" role="alert">{t(error)}</p>}
 </div>;
}
