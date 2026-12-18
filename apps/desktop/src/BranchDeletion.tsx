import { useEffect, useRef, useState } from 'react';
import { api, errorMessage } from './api';
import type { LocalBranch, RemoteBranch, RefOperationPreview, RemoteDeletePreview, OperationReceipt } from './contracts';
import { t, useLocale } from './i18n';

type Branch = LocalBranch | RemoteBranch;
type Review = RefOperationPreview | RemoteDeletePreview;
type Row = { branch: Branch; review?: Review; error?: string; uncertain?: boolean; receipt?: OperationReceipt };
type Phase = 'select' | 'checking' | 'review' | 'deleting' | 'done';

function label(branch: Branch) {
  return 'remote' in branch ? branch.remote + '/' + branch.name : branch.name;
}

function unavailable(branch: Branch) {
  if ('remote' in branch) return '';
  if (branch.current) return t('Current branch');
  return branch.checkedOutAt ? t('In use: {0}', [branch.checkedOutAt.display]) : '';
}

async function inspect(id: string, branch: Branch): Promise<Row> {
  try {
    const review = 'remote' in branch
      ? await api.previewRemoteDelete(id, { remote: branch.remote, branch: branch.name, oid: branch.oid })
      : await api.previewRefOperation(id, { kind: 'deleteBranch', name: branch.name, oid: branch.oid, newName: '', remote: '', remoteBranch: '' });
    return { branch, review, error: review.blockedReason ?? undefined };
  } catch (error) {
    return { branch, error: errorMessage(error) };
  }
}

async function remove(id: string, review: Review, afterLocalDelete: boolean) {
  if ('request' in review) return api.deleteRemoteBranch(id, review.request, review.token);
  // The local token includes the entire branch list and config. Each earlier
  // deletion changes it. Recheck the original pinned action and reviewed effects.
  const fresh = afterLocalDelete ? await api.previewRefOperation(id, review.action) : review;
  if (fresh.blockedReason) throw new Error(fresh.blockedReason);
  if (fresh.objectOid !== review.objectOid || fresh.recoveryRef !== review.recoveryRef ||
      fresh.upstreamBefore !== review.upstreamBefore) {
    throw new Error('Branch changed. Review deletion again.');
  }
  return api.applyRefOperation(id, review.action, fresh.token);
}

export function BranchDeletion({ membershipId, repository, remote, branches, blocked, onBusyChange, onDone, onClose }: {
  membershipId: string; repository: string; remote: boolean; branches: Branch[]; blocked: boolean;
  onBusyChange: (busy: boolean) => void; onDone: (receipt: OperationReceipt) => Promise<void>; onClose: () => void;
}) {
  useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  const running = useRef(false);
  const [phase, setPhase] = useState<Phase>('select');
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState(new Set<Branch>());
  const [rows, setRows] = useState<Row[]>([]);
  const [active, setActive] = useState('');
  const [completed, setCompleted] = useState(0);
  const [refreshError, setRefreshError] = useState('');
  const visible = branches.filter(branch => label(branch).toLowerCase().includes(query.trim().toLowerCase()));
  const eligible = visible.filter(branch => !unavailable(branch));
  const ready = rows.filter(row => row.review && !row.error);
  const busy = phase === 'checking' || phase === 'deleting';
  const total = phase === 'checking' ? selected.size : rows.filter(row => row.review && !row.review.blockedReason).length;
  const title = remote ? t('Delete remote branches') : t('Delete local branches');

  useEffect(() => {
    const element = dialog.current!;
    element.showModal();
    return () => element.close();
  }, []);

  function toggle(items: Branch[], checked: boolean) {
    const next = new Set(selected);
    for (const item of items) {
      if (checked) next.add(item);
      else next.delete(item);
    }
    setSelected(next);
  }

  async function run() {
    if (running.current || blocked || (phase !== 'select' && phase !== 'review')) return;
    running.current = true;
    onBusyChange(true);
    setCompleted(0);
    try {
      if (phase === 'select') {
        setPhase('checking');
        const results: Row[] = [];
        for (const branch of selected) {
          setActive(label(branch));
          results.push(await inspect(membershipId, branch));
          setCompleted(results.length);
        }
        setRows(results);
        setPhase('review');
        return;
      }
      setPhase('deleting');
      let last: OperationReceipt | undefined;
      let deleted = false;
      let count = 0;
      for (const row of ready) {
        setActive(label(row.branch));
        let result: Row;
        try {
          last = await remove(membershipId, row.review!, deleted);
          deleted ||= last.status === 'succeeded';
          result = { ...row, receipt: last };
        } catch (error) {
          result = { ...row, uncertain: true, error: errorMessage(error) };
        }
        setRows(previous => previous.map(item => item === row ? result : item));
        setCompleted(++count);
      }
      setActive(t('Refreshing branches…'));
      if (last) {
        try { await onDone(last); }
        catch (error) { setRefreshError(errorMessage(error)); }
      }
      setPhase('done');
    } finally {
      running.current = false;
      onBusyChange(false);
    }
  }

  return <dialog className="settings-dialog branch-deletion" ref={dialog} aria-label={title}
    onCancel={event => { event.preventDefault(); if (!running.current) onClose(); }}>
    <header><h2>{title}</h2><small>{repository}</small></header>
    {phase === 'select' ? <>
      <input type="search" aria-label={t('Find branch')} placeholder={t('Find branch')} value={query} onChange={e => setQuery(e.target.value)} />
      <label><input type="checkbox" disabled={!eligible.length} checked={eligible.length > 0 && eligible.every(item => selected.has(item))}
        onChange={event => toggle(eligible, event.target.checked)} />{t('Select all matching branches')} ({eligible.length})</label>
      <div className="delete-list">
        {visible.map(branch => <label key={label(branch)}>
          <input type="checkbox" aria-label={label(branch)} checked={selected.has(branch)} disabled={!!unavailable(branch)}
            onChange={event => toggle([branch], event.target.checked)} />
          <span>{label(branch)}</span><small>{unavailable(branch) || branch.oid.slice(0, 10)}</small>
        </label>)}
        {!visible.length && <p>{t('No matching branches.')}</p>}
      </div>
    </> : busy ? <div role="status">
      <strong>{phase === 'checking' ? t('Checking branches…') : t('Deleting branches…')} {completed} / {total}</strong>
      <progress value={completed} max={total} aria-label={title} />
      <code>{active}</code>
    </div> : <>
      {phase === 'review' ? <p>{remote ? t('Deletes ready branches on the servers shown. Local branches stay in place.') : t('Deletes ready branches and their local settings. Remote branches stay in place.')} {t('GitNova saves a recovery ref for each tip.')}</p>
        : <strong role="status">{t('Deleted {0} of {1} selected', [rows.filter(row => row.receipt?.status === 'succeeded').length, rows.length])}</strong>}
      <div className="delete-list">{rows.map(({branch, review, error, uncertain, receipt}) => <section key={label(branch)}>
        <strong>{label(branch)}</strong> <code>{branch.oid.slice(0, 12)}</code>
        {review && 'destination' in review && <small>{review.destination}</small>}
        {review && 'action' in review && review.upstreamBefore && <small>{t('Upstream:')} {review.upstreamBefore}</small>}
        {error ? <p className="notice">{uncertain ? t('Check branch status') : t('Skipped')} · {t(error)}</p>
          : receipt && receipt.status !== 'succeeded' ? <p className="notice">{t(receipt.summary)} {receipt.recovery && t(receipt.recovery)}</p>
          : <small>{receipt ? t('Deleted') : t('Ready')}</small>}
        {!error && review?.recoveryRef && <code className="recovery-ref">{review.recoveryRef}</code>}
      </section>)}</div>
      {refreshError && <p role="alert">{refreshError}</p>}
    </>}
    {!busy && <footer>
      <button onClick={onClose}>{phase === 'done' ? t('Close') : t('Cancel')}</button>
      {phase === 'review' && <button onClick={() => setPhase('select')}>{t('Back')}</button>}
      {phase !== 'done' && <button className={phase === 'select' ? 'primary' : 'danger-action'}
        disabled={blocked || !(phase === 'select' ? selected.size : ready.length)} onClick={() => void run()}>
        {phase === 'select' ? t('Review selected ({0})', [selected.size]) : ready.length === 1 ? t('Delete 1 branch') : t('Delete {0} branches', [ready.length])}
      </button>}
    </footer>}
  </dialog>;
}
