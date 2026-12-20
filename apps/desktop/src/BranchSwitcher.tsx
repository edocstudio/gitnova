import { pickerKey } from './picker-keys';
import { VirtualFileRows } from './VirtualFileRows';
import { BranchDeletion } from './BranchDeletion';
import {WorkPreparation, needsWorkPreparation} from './WorkPreparation';
import { t } from './i18n';
import { useEffect, useMemo, useRef, useState } from 'react';
import { api, errorMessage } from './api';
import type { BranchTracking, BranchSwitchPreview, LocalBranch, RemoteBranch, OperationReceipt, RemoteBranches, RemoteSwitchPreview, RepoStatus } from './contracts';
import { Icon } from './Icons';
import { BranchTrackingBadge } from './BranchTrackingBadge';
export function BranchSwitcher({ repository, tracking = [], membershipId, status, blocked = false, contextActive = false, onBusyChange, onSwitched }: { repository: string; tracking?: BranchTracking[]; membershipId: string; blocked?: boolean; contextActive?: boolean; status: RepoStatus | undefined; onBusyChange: (busy: boolean) => void; onSwitched: (receipt: OperationReceipt) => Promise<void> }) {
  const [deleting, setDeleting] = useState(false);
  const [open, setOpen] = useState(false); const [query, setQuery] = useState(''); const [scope, setScope] = useState<'local' | 'remote'>('local');
  const [branches, setBranches] = useState<LocalBranch[]>([]); const [remotes, setRemotes] = useState<RemoteBranches>({ remotes: [], branches: [] });
  const [preview, setPreview] = useState<BranchSwitchPreview | null>(null); const [remotePreview, setRemotePreview] = useState<RemoteSwitchPreview | null>(null);
  const [loading, setLoading] = useState(false); const [writing, setWriting] = useState(false); const [phase, setPhase] = useState('');
  const [error, setError] = useState(''); const [receipt, setReceipt] = useState<OperationReceipt | null>(null);
  const root = useRef<HTMLDivElement>(null); const input = useRef<HTMLInputElement>(null); const request = useRef(0); const inFlight = useRef(false);
  useEffect(() => { if ((contextActive || blocked) && !inFlight.current) setOpen(false); }, [contextActive, blocked]);
  useEffect(() => {
    if (!open) return; const version = ++request.current; setLoading(true); setError(''); setReceipt(null); setPreview(null); setRemotePreview(null); setQuery('');
    Promise.all([api.branches(membershipId), api.remoteBranches(membershipId)]).then(([local, remote]) => { if (version === request.current) { setBranches(local); setRemotes(remote); } }).catch(e => { if (version === request.current) setError(errorMessage(e)); }).finally(() => { if (version === request.current) { setLoading(false); } });
    return () => { request.current++; };
  }, [membershipId, open]);
  useEffect(() => {
    if (!open) return;
    const pointer = (event: PointerEvent) => { if ((event.target as Element)?.closest?.('dialog[open]')) return; if (!inFlight.current && !root.current?.contains(event.target as Node)) setOpen(false); };
    const key = (event: KeyboardEvent) => { if ((event.target as Element)?.closest?.('dialog[open]')) return; if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing && !inFlight.current) { event.preventDefault(); event.stopImmediatePropagation(); setOpen(false); root.current?.querySelector<HTMLButtonElement>('.branch-current')?.focus(); } };
    document.addEventListener('pointerdown', pointer); document.addEventListener('keydown', key);
    return () => { document.removeEventListener('pointerdown', pointer); document.removeEventListener('keydown', key); };
  }, [open]);
  const choose = async (branch: string) => {
    if (blocked || inFlight.current) return;
    const version = ++request.current; setLoading(true); setPreview(null); setRemotePreview(null); setError(''); setReceipt(null);
    try { const value = await api.previewBranchSwitch(membershipId, branch); if (version === request.current) setPreview(value); }
    catch (e) { if (version === request.current) setError(errorMessage(e)); }
    finally { if (version === request.current) setLoading(false); }
  };
  const fetchLatest = async (remote: string, branch: string | null) => {
    if (inFlight.current || blocked) return;
    inFlight.current = true; setWriting(true); onBusyChange(true); setPhase(t("Fetching {0}{1}…", [remote,branch ? `/${branch}` : ''])); setPreview(null); setRemotePreview(null); setReceipt(null); setError('');
    try {
      const value = await api.fetchRemote(membershipId, remote, branch); setReceipt(value); await onSwitched(value);
      const [local, remoteBranches] = await Promise.all([api.branches(membershipId), api.remoteBranches(membershipId)]); setBranches(local); setRemotes(remoteBranches);
      if (value.status === 'succeeded' && branch) {
        setPhase(t("Preparing local branch…")); const review = await api.previewRemoteSwitch(membershipId, remote, branch); setRemotePreview(review); setPreview(review.switch);
      }
    } catch (e) { setError(errorMessage(e)); }
    finally { inFlight.current = false; setWriting(false); setPhase(''); onBusyChange(false); }
  };
  const apply = async () => {
    if (!preview || preview.blockedReason || inFlight.current || blocked) return;
    inFlight.current = true; setWriting(true); onBusyChange(true); setPhase(remotePreview ? t("Opening local branch and pulling…") : t("Switching branch…")); setError('');
    try {
      const value = remotePreview ? await api.switchRemoteBranch(membershipId, remotePreview.remote, remotePreview.remoteBranch, preview.token) : await api.switchBranch(membershipId, preview.branch, preview.token);
      setReceipt(value); setPreview(null); setRemotePreview(null); await onSwitched(value); if (value.status === 'succeeded') setOpen(false);
    } catch (e) { setError(errorMessage(e)); setPreview(null); setRemotePreview(null); }
    finally { inFlight.current = false; setWriting(false); setPhase(''); onBusyChange(false); }
  };
  const changeScope = (next: 'local' | 'remote') => { request.current++; setScope(next); setPreview(null); setRemotePreview(null); setReceipt(null); setError(''); setLoading(false); input.current?.focus(); };
  const byBranch = useMemo(() => new Map(tracking.map(item => [item.branch, item])), [tracking]);
  const search = query.trim().toLowerCase();
  const localNames = useMemo(() => branches.map(branch => branch.name.toLowerCase()), [branches]);
  const remoteNames = useMemo(() => remotes.branches.map(branch => (branch.remote + '/' + branch.name).toLowerCase()), [remotes]);
  const localMatches = useMemo(() => search && scope === 'local'
    ? branches.filter((_, index) => localNames[index].includes(search)) : branches, [branches, localNames, search, scope]);
  const remoteMatches = useMemo(() => {
    const groups = new Map<string, RemoteBranch[]>();
    if (scope !== 'remote') return groups;
    for (const [index, branch] of remotes.branches.entries()) {
      if (search && !remoteNames[index].includes(search)) continue;
      const group = groups.get(branch.remote);
      if (group) group.push(branch);
      else groups.set(branch.remote, [branch]);
    }
    return groups;
  }, [remotes, remoteNames, search, scope]);
  const matchCount = scope === 'local' ? localMatches.length
    : [...remoteMatches.values()].reduce((sum, group) => sum + group.length, 0);
  const clearSearch = () => { setQuery(''); input.current?.focus(); };
  const action = t(remotePreview ? remotePreview.create ? 'Create & open {0}' : 'Open & pull {0}' : 'Switch to {0}', [preview?.branch]);
  return <div className="branch-switcher" ref={root}>
    <button className="branch-current" aria-label={t("Switch branch")} aria-expanded={open} aria-controls="branch-picker" disabled={!status || status.bare || writing || blocked} title={receipt?.summary ? t(receipt.summary) : t("Open a local or remote branch")} onClick={() => { if (!open) setLoading(true); setOpen(!open); }}><Icon name="branch" size={15} /><span>{status?.branch ?? (status?.head ? t('Detached {0}', [status.head.slice(0, 8)]) : t('Reading…'))}</span>{status?.branch && <BranchTrackingBadge value={byBranch.get(status.branch)} oid={status.head}/>}<Icon name="chevron" size={13} /></button>
    <span className="visually-hidden" role="status">{receipt?.summary ? t(receipt.summary) : ''}</span>
    {deleting && <BranchDeletion initialQuery={query} repository={repository} membershipId={membershipId} remote={scope === 'remote'}
      branches={scope === 'remote' ? remotes.branches : branches} blocked={blocked} onBusyChange={onBusyChange}
      onDone={onSwitched} onClose={() => { setDeleting(false); root.current?.querySelector<HTMLButtonElement>('.branch-current')?.focus(); }} />}
    {open && <div id="branch-picker" className="branch-menu"
      onKeyDown={event => pickerKey(event, input.current, '.branch-window button:enabled', clearSearch)}
      role="region" aria-label={t("Open branch")}><div className="branch-menu-heading"><Icon name="branch" /><strong>{t("Open branch")}</strong>
        <button className="danger-action" disabled={loading || writing || blocked || !!error} onClick={() => { setOpen(false); setDeleting(true); }}>
          <Icon name="trash" size={13} />{t('Delete branches…')}
        </button></div>
      <div className="branch-scopes" role="group" aria-label={t("Branch scope")}><button aria-pressed={scope === 'local'} disabled={loading || writing || blocked} onClick={() => changeScope('local')}>{t("Local")} <span>{branches.length}</span></button><button aria-pressed={scope === 'remote'} disabled={loading || writing || blocked} onClick={() => changeScope('remote')}>{t("Remotes")} <span>{remotes.branches.length}</span></button></div>
      <div className="repo-filter branch-filter">
        <Icon name="search" size={14}/>
        <input autoFocus ref={input} aria-keyshortcuts="ArrowDown ArrowUp Escape" aria-label={t("Find branch")} placeholder={scope === 'local' ? t("Find a local branch…") : t("Find a remote branch…")} value={query} onChange={event => setQuery(event.target.value)} disabled={writing || blocked} />
        {!loading && (search ? <small role="status">{t('Matches · {0}', [matchCount])}</small> : <kbd aria-hidden="true">↑ ↓</kbd>)}
        {query && <button className="icon-button" aria-label={t('Clear branch search')} disabled={writing || blocked} onClick={clearSearch}><Icon name="close" size={13}/></button>}
      </div>
      <div className="branch-options">
        {scope === 'local' ? <VirtualFileRows items={localMatches} itemKey={branch => branch.name} skip={branch=>branch.current}
          className="branch-window" rowHeight={54} selection={search ? localMatches[0]?.name ?? null : preview?.branch ?? null}
          empty={!loading && <p className="hint">{branches.length ? t("No matching local branches.") : t("No committed local branches yet.")}</p>}>
          {branch => <button key={branch.name} aria-label={t("Select branch {0}", [branch.name])} title={branch.name}
            aria-pressed={!remotePreview && preview?.branch === branch.name} disabled={branch.current || loading || writing || blocked}
            onClick={() => void choose(branch.name)}>
            <Icon name="branch" size={15} />
            <span><strong>{branch.name}</strong><small>{branch.current ? t("Current branch") : branch.checkedOutAt ? t("In use: {0}", [branch.checkedOutAt.display]) : branch.oid.slice(0, 8)}</small></span>
            <BranchTrackingBadge value={byBranch.get(branch.name)} oid={branch.oid}/>
            {branch.current && <Icon name="check" size={15} />}
          </button>}
        </VirtualFileRows> : <>
          {remotes.remotes.map(remote => <div className="remote-group" key={remote}>
            <div className="remote-group-heading"><span><Icon name="remote" size={13} />{remote}</span>
              <button aria-label={t("Fetch branches from {0}", [remote])} disabled={loading || writing || blocked} onClick={() => void fetchLatest(remote, null)}>
                <Icon name="refresh" size={12} />{t("Fetch")}
              </button>
            </div>
            <VirtualFileRows items={remoteMatches.get(remote) ?? []} itemKey={branch => branch.name}
              className="branch-window" rowHeight={54} selection={search ? remoteMatches.get(remote)?.[0]?.name ?? null : remotePreview?.remote === remote ? remotePreview.remoteBranch : null}
              empty={<p className="hint">{query ? t("No matching remote branches.") : t("Fetch to discover branches.")}</p>}>
              {branch => <button key={branch.name} aria-label={t("Open remote {0}/{1}", [remote, branch.name])}
                title={branch.name + ' · ' + t("Fetch the latest revision, then review its local branch")}
                disabled={loading || writing || blocked} aria-pressed={remotePreview?.remote === remote && remotePreview.remoteBranch === branch.name}
                onClick={() => void fetchLatest(remote, branch.name)}>
                <Icon name="branch" size={15} /><span><strong>{branch.name}</strong><small>{branch.oid.slice(0, 8)} {t("· fetch & open locally")}</small></span><Icon name="arrow" size={13} />
              </button>}
            </VirtualFileRows>
          </div>)}
          {!remotes.remotes.length && <p className="hint">{t("No remotes configured. Add a remote with Git to connect this repository.")}</p>}
        </>}
      </div>
      {scope === 'remote' && !preview && !writing && <p className="hint">{t("Choose a branch to fetch its latest revision and open it locally. Git uses your configured credentials or SSH agent.")}</p>}
      {(loading || writing) && <p className="loading-status hint" role="status">{phase || t("Reading branches and switch preview…")}</p>}
      {error && <div className="inline-error" role="alert">{t(error)}</div>}
      {receipt && receipt.status !== 'succeeded' && <div className="inline-error" role="alert">{t(receipt.summary)}<p>{receipt.recovery}</p></div>}
      {receipt?.kind === 'fetch_remote' && receipt.status === 'succeeded' && !preview && !writing && <p className="hint" role="status">{t("Remote branches refreshed. Choose a branch to open locally.")}</p>}
      {preview && <div className="branch-preview"><div className="branch-preview-title"><span>{preview.sourceBranch ?? t("Detached {0}", [preview.sourceOid?.slice(0, 8) ?? ''])}</span><Icon name="arrow" size={14} /><strong>{preview.branch}</strong></div>
        {remotePreview && <p className="remote-integration-summary">{t("Fetched")} {remotePreview.remote}/{remotePreview.remoteBranch}<br />{remotePreview.create ? t("Create a local tracking branch at the fetched revision.") : t("{0} local {1} ahead · {2} {3} to pull. Fast-forward only; local commits stay intact.", [remotePreview.ahead, remotePreview.ahead === 1 ? t("commit") : t("commits"), remotePreview.behind, remotePreview.behind === 1 ? t("commit") : t("commits")])}</p>}
        {!preview.blockedReason && <><p>{preview.files.length} {preview.files.length === 1 ? t("path changes") : t("paths change")} {t("· target")} <code>{preview.targetOid.slice(0, 8)}</code></p><div className="branch-preview-files">{preview.files.map(file => <div key={file.path.hex}><span className={`file-status status-${file.status}`}>{file.status}</span><code>{file.path.display}</code></div>)}</div></>}
        {preview.submodules.length > 0 && <div className="branch-submodules"><strong>{t("Submodule checkouts stay in place")}</strong>{preview.submodules.map(sub => <div key={sub.path.hex}><code>{sub.path.display}</code><span>{t("Recorded")} {(/^0+$/.test(sub.sourceOid) ? t('New submodule') : sub.sourceOid.slice(0, 8))} → {sub.targetOid.slice(0, 8)}</span><span>{sub.checkedOutOid ? t("Checkout {0}{1}", [sub.checkedOutOid.slice(0, 8), sub.dirty ? t(" · uncommitted work") : t(" · preserved")]) : t("Not initialized · stays uninitialized")}</span></div>)}<p>{t("The parent may show a submodule pointer difference afterward. Restore its recorded version separately when needed.")}</p></div>}
        {!preview.blockedReason && status?.dirty && <p className="notice">{t('Your uncommitted files and staging will move with you to this branch. Nothing is stashed or discarded.')}</p>}
        {needsWorkPreparation(preview.blockedReason) && <WorkPreparation key={preview.branch} membershipId={membershipId} disabled={blocked || writing} onBusyChange={value => { inFlight.current = value; setWriting(value); onBusyChange(value); }} onDone={onSwitched} onFailure={(_id, message) => setError(message)} onReady={() => { if (remotePreview) void fetchLatest(remotePreview.remote, remotePreview.remoteBranch); else void choose(preview.branch); }}/>}
        {preview.blockedReason ? <div className="notice" role="status">{t(preview.blockedReason)}</div> : <p className="hint">{t("Configured Git hooks and filters can run. Submodules are not initialized or updated.")}</p>}
        <button className="primary" disabled={Boolean(preview.blockedReason) || writing || blocked} onClick={() => void apply()}>{writing ? phase : action}<Icon name="arrow" size={14} /></button>
      </div>}
    </div>}
  </div>;
}
