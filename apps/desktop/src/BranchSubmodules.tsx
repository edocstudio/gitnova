import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from './api';
import type { NativePath, OperationReceipt, RepoStatus, Submodule, SubmoduleDeclaration, WorkingChanges } from './contracts';
import { Icon } from './Icons';
import { SubmoduleDeclarationRow, SubmoduleLifecycle } from './SubmoduleLifecycle';
import { SubmoduleEntry } from './SubmoduleEntry';
import { t } from './i18n';

export function BranchSubmodules({ membershipId, workspaceRepositories, changes, status, revision, disabled, onOpen, onBusyChange, onDone, onFailure }: {
  membershipId: string; workspaceRepositories?: {id:string;name:string}[]; changes?: WorkingChanges; status: RepoStatus; revision?: string; disabled: boolean;
  onOpen: (path: NativePath) => void; onBusyChange: (value: boolean) => void;
  onDone: (receipt: OperationReceipt) => Promise<void>; onFailure: (id: string, message: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const [modules, setModules] = useState<Submodule[] | null>(null);
  const [declarations, setDeclarations] = useState<SubmoduleDeclaration[]>([]);
  const manifestRevision = changes?.files.some(file => file.path.display === '.gitmodules') ? changes.token : undefined;
  const [selected, setSelected] = useState<string | null>(null);
  const deletedRegistrations=changes?.status.head===status.head&&changes?.status.branch===status.branch
    ? changes.files.filter(file=>file.staged&&file.indexStatus==='D'&&file.blockedReason==='Submodule pointer writes need a separate reviewed workflow')
    : [];
  const [intent, setIntent] = useState<import('./SubmoduleEntry').SubmoduleIntent|null>(null);
  const [bulk, setBulk] = useState<'initialize'|'sync'|null>(null);
  const [bulkRows, setBulkRows] = useState<{sub:Submodule;status:string;review?:import('./contracts').SubmoduleUpdatePreview|import('./contracts').SubmoduleSyncPreview}[]>([]);
  const [bulkBusy, setBulkBusy] = useState(false);
  const bulkFlight=useRef(false);
  async function reviewBulk(mode:'initialize'|'sync'){
    if(bulkFlight.current||disabled)return;
    bulkFlight.current=true;setBulk(mode);setBulkBusy(true);
    const targets=(modules??[]).filter(sub=>!sub.inspectionError&&(mode==='initialize'?!sub.initialized&&sub.depth===0:sub.initialized));
    setBulkRows(targets.map(sub=>({sub,status:'Checking…'})));
    try{for(const sub of targets){try{
      const review=mode==='initialize'?await api.previewSubmoduleUpdate(membershipId,sub.path,'initialize'):await api.previewSubmoduleSync(membershipId,sub.path);
      setBulkRows(old=>old.map(row=>row.sub.relationId===sub.relationId?{sub,review,status:review.blockedReason??'Ready'}:row));
    }catch(e){setBulkRows(old=>old.map(row=>row.sub.relationId===sub.relationId?{sub,status:errorMessage(e)}:row));}}}
    finally{bulkFlight.current=false;setBulkBusy(false);}
  }
  async function applyBulk(){
    if(!bulk||bulkFlight.current||disabled)return;
    bulkFlight.current=true;setBulkBusy(true);onBusyChange(true);
    try{
      for(const row of bulkRows){
        if(!row.review||row.review.blockedReason||row.status!=='Ready')continue;
        let message:string;
        try{
          const fresh=bulk==='initialize'?await api.previewSubmoduleUpdate(membershipId,row.sub.path,'initialize'):await api.previewSubmoduleSync(membershipId,row.sub.path);
          const original=row.review;
          if(fresh.blockedReason)throw new Error(fresh.blockedReason);
          if('targetOid' in fresh&&'targetOid' in original){
            if(fresh.parentStatus.head!==original.parentStatus.head||fresh.parentStatus.branch!==original.parentStatus.branch||fresh.recoverCached!==original.recoverCached||fresh.targetOid!==original.targetOid||fresh.url!==original.url||fresh.sourceBase!==original.sourceBase)throw new Error('Registration changed. Review again.');
          }else if('previousUrl' in fresh&&'previousUrl' in original){
            if(fresh.submodule.relationId!==original.submodule.relationId||fresh.submodule.repositoryId!==original.submodule.repositoryId||fresh.submodule.indexOid!==original.submodule.indexOid||fresh.url!==original.url||fresh.previousUrl!==original.previousUrl||fresh.childPreviousUrl!==original.childPreviousUrl||fresh.childRemote!==original.childRemote)throw new Error('Registration changed. Review again.');
          }else throw new Error('Registration changed. Review again.');
          const receipt=bulk==='initialize'?await api.updateSubmodule(membershipId,row.sub.path,'initialize',fresh.token):await api.syncSubmodule(membershipId,row.sub.path,fresh.token);
          message=receipt.status==='succeeded'?'Completed':receipt.summary;
          await onDone(receipt);
        }catch(e){message=errorMessage(e);}
        setBulkRows(old=>old.map(item=>item.sub.relationId===row.sub.relationId?{...item,status:message}:item));
      }
    }finally{bulkFlight.current=false;setBulkBusy(false);onBusyChange(false);setRefresh(value=>value+1);}
  }
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');
  const [refresh, setRefresh] = useState(0);
  const inFlight = useRef(false);
  const rowsRef = useRef<Submodule[] | null>(null);
  const lastReadAt = useRef(0);
  const manualRevision = useRef(0);
  useEffect(() => {
    if (disabled || !expanded || selected || bulk) { setLoading(false); return; }
    let cancelled = false;
    const manual = refresh !== manualRevision.current;
    manualRevision.current = refresh;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const read = async (foreground = false, force = false) => {
      if (cancelled || disabled || !expanded || selected || document.visibilityState === 'hidden') return;
      if (!force && Date.now() - lastReadAt.current < 30000) return;
      if (inFlight.current) { if (!retry) retry = setTimeout(() => { retry = undefined; void read(foreground, force); }, 250); return; }
      inFlight.current = true; lastReadAt.current = Date.now();
      if (foreground || rowsRef.current === null) setLoading(true);
      try {
        const {status: after, submodules: rows, declarations: declared} = await api.submoduleSnapshot(membershipId);
        if (cancelled) return;
        if (after.branch !== status.branch || after.head !== status.head) {
          rowsRef.current = null; setModules(null); setDeclarations([]); setError('Branch context changed. Refresh the graph to inspect its submodules.'); return;
        }
        setDeclarations(declared ?? []);
        rowsRef.current = rows; setModules(previous => JSON.stringify(previous) === JSON.stringify(rows) ? previous : rows); setError('');
      } catch (e) { if (!cancelled) setError(errorMessage(e)); }
      finally { inFlight.current = false; if (!cancelled) setLoading(false); }
    };
    // StrictMode cleanup occurs before this read starts.
    queueMicrotask(() => void read(manual, true));
    const backgroundRead = () => { void read(); };
    const timer = setInterval(backgroundRead, 60000);
    window.addEventListener('focus', backgroundRead);
    document.addEventListener('visibilitychange', backgroundRead);
    return () => { cancelled = true; clearInterval(timer); clearTimeout(retry); window.removeEventListener('focus', backgroundRead); document.removeEventListener('visibilitychange', backgroundRead); };
  }, [membershipId, status.branch, status.head, revision, manifestRevision, disabled, expanded, selected, refresh, bulk]);

  const done = async (receipt: OperationReceipt) => {
    setSelected(null);setIntent(null);
    await onDone(receipt); setRefresh(value => value + 1);
  };
  const empty=modules?.length===0&&deletedRegistrations.length===0&&declarations.length===0;
  return <section data-empty={empty&&!selected&&!bulk&&!error} className="graph-submodules" aria-label={t('Branch submodules')}>
    <div className="graph-submodules-heading"><button aria-expanded={expanded} onClick={() => setExpanded(value => !value)}><Icon name="layers" size={14}/><strong>{t('Submodules')}</strong><span>{modules ? modules.length + deletedRegistrations.length + declarations.length : '…'}</span><span className="graph-submodules-context">{status.branch ?? t('Detached HEAD')}</span><Icon name="chevron" size={12}/></button>{modules!==null&&!empty&&expanded&&<><button disabled={disabled||loading||!expanded||Boolean(selected)||Boolean(bulk)||!modules?.some(sub=>!sub.initialized&&!sub.inspectionError&&sub.depth===0)} onClick={()=>void reviewBulk('initialize')}>{t('Initialize all…')}</button><button disabled={disabled||loading||!expanded||Boolean(selected)||Boolean(bulk)||!modules?.some(sub=>sub.initialized&&!sub.inspectionError)} onClick={()=>void reviewBulk('sync')}>{t('Sync all…')}</button></>}<button disabled={disabled||loading||!expanded||Boolean(selected)||Boolean(bulk)} onClick={()=>setSelected('add-registration')}>{t('Add submodule…')}</button><button disabled={disabled || loading || !expanded || Boolean(selected)||Boolean(bulk)} aria-label={t('Refresh submodules')} onClick={() => setRefresh(value => value + 1)}><Icon name="refresh" size={13} className={loading && modules !== null ? 'loading-spin' : undefined}/></button></div>
    {expanded && <div className={`graph-submodules-list ${selected ? 'managing' : ''}`}>
      {loading && modules === null && <p className="hint operation-wait" role="status"><span className="loading-spin"><Icon name="refresh" size={12}/></span>{t('Reading branch submodules…')}</p>}
      {error && <p className="inline-error" role="alert">{modules !== null && <>{t('Could not refresh submodules. Showing the last known state.')} </>}{t(error)}</p>}
      {bulk&&<div className="submodule-preview"><strong>{t(bulk==='initialize'?'Initialize all…':'Sync all…')}</strong>{bulkRows.map(row=><p key={row.sub.relationId}><code>{row.sub.path.display}</code> · {t(row.status)}{row.review&&<small> · {row.review.url}{'targetOid' in row.review&&` · ${row.review.targetOid.slice(0,12)}`}{'recoverCached' in row.review&&row.review.recoverCached&&` · ${t('Recover submodule')}`}</small>}</p>)}<div className="submodule-confirm"><button disabled={bulkBusy} onClick={()=>{setBulk(null);setBulkRows([]);}}>{t('Close')}</button><button className="primary" disabled={disabled||bulkBusy||!bulkRows.some(row=>row.status==='Ready')} onClick={()=>void applyBulk()}>{t('Apply reviewed submodules')}</button></div></div>}
      {selected==='add-registration'&&<SubmoduleLifecycle membershipId={membershipId} workspaceRepositories={workspaceRepositories} disabled={disabled} onBusyChange={onBusyChange} onDone={done} onClose={()=>setSelected(null)}/>}
      {empty && !selected && <p className="hint">{t('No submodules recorded in this checkout.')}</p>}
      {declarations.map(item => {
        const id = `declaration:${item.path.hex}`;
        return <div key={id} className="branch-submodule">
          {selected === id
            ? <SubmoduleLifecycle membershipId={membershipId} selectedPath={item.path.display}
                action={item.checkoutPresent ? 'stage' : 'download'} reviewOnOpen
                disabled={disabled} onBusyChange={onBusyChange} onDone={done} onClose={() => setSelected(null)}/>
            : <SubmoduleDeclarationRow declaration={item} disabled={disabled || loading || !!bulk || !!selected}
                onReview={() => setSelected(id)}/>}
        </div>;
      })}
      {deletedRegistrations.map(file=><div className="branch-submodule" key={file.path.hex}>
        {selected===`recover:${file.path.hex}`?<SubmoduleLifecycle membershipId={membershipId} selectedPath={file.path.display} action="unstage" disabled={disabled} onBusyChange={onBusyChange} onDone={done} onClose={()=>setSelected(null)}/>:<div className="branch-submodule-row"><strong>{file.path.display}</strong><span className="branch-submodule-state">{t('Registration removal staged')}</span><button disabled={disabled||!!bulk||!!selected} onClick={()=>setSelected(`recover:${file.path.hex}`)}>{t('Restore registration…')}</button></div>}
      </div>)}
      {modules?.map(sub => <div key={sub.relationId} className="branch-submodule" onContextMenu={event => { event.preventDefault(); if (!disabled&&!bulk){setIntent(null);setSelected(sub.relationId);} }}>
        {selected === sub.relationId ? <><div className="branch-submodule-toolbar"><strong>{sub.path.display}</strong><button disabled={disabled} onClick={() => {setSelected(null);setIntent(null);}}>{t('Back')}</button></div><SubmoduleEntry detailed pointerIntent={intent} membershipId={membershipId} submodule={sub} disabled={disabled} onOpen={onOpen} onBusyChange={onBusyChange} onDone={done} onFailure={onFailure}/></> : <div className="branch-submodule-row"><button className="branch-submodule-open" disabled={disabled || !sub.initialized || Boolean(sub.inspectionError)} title={sub.path.display} onClick={() => onOpen(sub.path)}><Icon name="layers" size={14}/><strong>{sub.path.display}</strong></button><span className="branch-submodule-state">{sub.inspectionError ? t('Status unavailable') : !sub.initialized ? t('Not initialized') : sub.dirty === null ? t('Status unavailable') : sub.dirty ? t('Uncommitted changes inside') : t('Files inside are clean')}{sub.initialized && sub.checkedOutOid !== sub.indexOid && <span>{t('Commit changed')}</span>}{sub.headOid !== sub.indexOid && <span>{t('Pointer staged')}</span>}{sub.detached && <span>{t('Detached HEAD')}</span>}</span>{!sub.inspectionError&&(!sub.initialized||sub.indexOid!==sub.checkedOutOid)&&<button disabled={disabled||Boolean(bulk)} onClick={()=>{setSelected(sub.relationId);setIntent({action:'restore',nonce:Date.now()});}}>{t(sub.initialized?'Restore recorded…':'Initialize…')}</button>}<button disabled={disabled||Boolean(bulk)} onClick={() => {setIntent(null);setSelected(sub.relationId);}} aria-label={t('Manage submodule {0}', [sub.path.display])}>{t('Manage…')}</button></div>}
      </div>)}
    </div>}
  </section>;
}
