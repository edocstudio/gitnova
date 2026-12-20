import { FilePathFilter, pathText } from './FilePathFilter';
import {useDiffAuthors} from './useDiffAuthors';
import {relativeAuthorTime} from './diff-authors';
import type {AuthorScope,AuthorSide} from './diff-authors';
import {LineAuthorDetails} from './LineAuthorDetails';
import type {SelectedLineAuthor} from './LineAuthorDetails';
import type {FileDrafts} from './WorkingFileEditor';
import {diffEditAnchor} from './edit-location';
import type {EditAnchor} from './edit-location';
import {VirtualFileRows} from './VirtualFileRows';
import { t } from './i18n';
import { lazy, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { CSSProperties, RefObject } from 'react';
import type { CommitDetail, CommitFile, NativePath } from './contracts';
import { findPatch, parseDiff, splitDiffLines } from './diff';
import type { DiffLine, PatchFile } from './diff';
import { Icon } from './Icons';
import { api, errorMessage } from './api';
import {patchTextWidth} from './patch-text-width';
const PromotionDialog = lazy(() => import('./PromotionDialog').then(module => ({default: module.PromotionDialog})));

function portablePromotionPath(path: NativePath) {
  const raw = path.hex.match(/.{2}/g);
  if (!raw || !['unix', 'windows'].includes(path.encoding)) return '';
  try {
    const windows = path.encoding === 'windows';
    const bytes = Uint8Array.from(raw, pair => Number.parseInt(pair, 16));
    const name = new TextDecoder(windows ? 'utf-16le' : 'utf-8', {fatal: true, ignoreBOM: true}).decode(bytes);
    if (!name || name === '.gitmodules' || /[\x00-\x1f\x7f]/.test(name)) return '';
    return windows ? name.replaceAll('\\', '/') : name.includes('\\') ? '' : name;
  } catch { return ''; }
}
const WorkingFileEditor = lazy(() => import('./WorkingFileEditor').then(module => ({default: module.WorkingFileEditor})));
const ConflictResolver = lazy(() => import('./ConflictResolver').then(module => ({default: module.ConflictResolver})));

type HunkControls={headers:string[];staged:boolean;disabled:boolean;onApply:(index:number)=>void};
export type DockPatch = { truncationMessage?: string; hunks?:HunkControls; diff: string; truncated: boolean; label: string; title: string; comparison: string; before: string; after: string; selectedPath: NativePath | null; emptyMessage?: string; editor?: { before: string; incoming?: string | null; beforeUnavailable?: boolean; currentDeleted?: boolean; incomingDeleted?: boolean; currentLabel?: string; incomingLabel?: string; readOnly?: boolean; value: string; onChange: (value: string) => void; onEdit?: () => void; onReview?: () => void; disabled: boolean } };

function MergeEditor({ editor }: { editor: NonNullable<DockPatch['editor']> }) {
  const left = useRef<HTMLPreElement>(null); const right = useRef<HTMLTextAreaElement>(null);
  return <div className="merge-editor" role="region" aria-label={t("Merge editor columns")}><div className="merge-editor-label">{t("Current branch (read only)")}</div><div className="merge-editor-label">{t("Editable result · review before saving")}</div><pre ref={left} tabIndex={0} onScroll={e => { if (right.current && Math.abs(e.currentTarget.scrollTop - Math.min(right.current.scrollTop, Math.max(0, e.currentTarget.scrollHeight - e.currentTarget.clientHeight))) > 1) right.current.scrollTop = e.currentTarget.scrollTop; }}>{editor.before}</pre><textarea ref={right} aria-label={t("Edit merge result")} value={editor.value} disabled={editor.disabled} maxLength={524288} spellCheck={false} wrap="off" onChange={e => editor.onChange(e.target.value)} onScroll={e => { if (left.current && Math.abs(e.currentTarget.scrollTop - Math.min(left.current.scrollTop, Math.max(0, e.currentTarget.scrollHeight - e.currentTarget.clientHeight))) > 1) left.current.scrollTop = e.currentTarget.scrollTop; }} /></div>;
}
type Mode = 'split' | 'unified';
const LINE_HEIGHT = 24;
function DiffCell({ line, side, action, author }: { author?:React.ReactNode; action?:React.ReactNode; line: DiffLine | null; side: 'left' | 'right' }) {
  return <div className={`split-cell ${line?.kind ?? 'empty'}`}>
    <span className="dock-line-number">{line ? side === 'left' ? line.old : line.next : ''}</span>
    <span className="dock-line-sign">{line?.kind === 'add' ? '+' : line?.kind === 'remove' ? '−' : ''}</span>
    <code>{line?.text || ' '}{author}</code>{action}
  </div>;
}
function PatchCode({ file, mode, before, after, hunks, editAnchor, authorScope }: { authorScope:AuthorScope|null; editAnchor:RefObject<{file:PatchFile;anchor:EditAnchor|null}|null>; hunks?:HunkControls; file: PatchFile; mode: Mode; before: string; after: string }) {
  const [selectedAuthor,setSelectedAuthor]=useState<SelectedLineAuthor|null>(null);
  const dismissedAuthor=useRef<HTMLButtonElement|null>(null);
  const region = useRef<HTMLDivElement>(null);
  const left = useRef<HTMLDivElement>(null); const right = useRef<HTMLDivElement>(null); const unified = useRef<HTMLDivElement>(null);
  const [scroll, setScroll] = useState(0); const [height, setHeight] = useState(300);
  const hunkIndices=useMemo(()=>{const indices=new Map<DiffLine,number>();for(const line of file.lines)if(line.kind==='hunk')indices.set(line,indices.size);return indices;},[file.lines]);
  const action=(line:DiffLine|null)=>{const index=line?(hunkIndices.get(line)??-1):-1;return index>=0&&hunks&&hunks.headers[index]===line?.text?<button className="hunk-action" disabled={hunks.disabled} aria-label={t(hunks.staged?'Unstage hunk {0}':'Stage hunk {0}',[index+1])} onClick={()=>hunks.onApply(index)}>{t(hunks.staged?'Unstage hunk':'Stage hunk')}</button>:null;};
  const pairs = useMemo(() => mode === 'split' ? splitDiffLines(file.lines) : [], [file.lines, mode]);
  // Keep full-file widths stable when the longest line leaves the virtual window.
  const widths = useMemo(() => {
    const width = (line: DiffLine | null) => patchTextWidth(line?.text??'');
    const result = { left: 82, right: 82 };
    for (const pair of pairs) { result.left = Math.max(result.left, Math.ceil(width(pair.left) + 82 + (authorScope?284:0))); result.right = Math.max(result.right, Math.ceil(width(pair.right) + 82 + (authorScope?284:0))); }
    return result;
  }, [pairs,Boolean(authorScope)]);
  const count = mode === 'split' ? pairs.length : file.lines.length;
  const start = Math.max(0, Math.min(count, Math.floor(scroll / LINE_HEIGHT) - 8));
  const end = Math.min(count, Math.ceil((scroll + height) / LINE_HEIGHT) + 8);
  const visibleAuthors=useMemo(()=>mode==='split'?pairs.slice(start,end).flatMap(pair=>[...(pair.left?[{side:'before' as const,line:pair.left}]:[]),...(pair.right?[{side:'after' as const,line:pair.right}]:[])]):file.lines.slice(start,end).map(line=>({side:line.kind==='remove'?'before' as const:'after' as const,line})),[file.lines,pairs,mode,start,end]);
  const authors=useDiffAuthors(authorScope,visibleAuthors);
  useEffect(()=>{setSelectedAuthor(null);dismissedAuthor.current=null;},[file,mode,scroll,Boolean(authorScope)]);
  const author=(line:DiffLine|null,side:AuthorSide)=>{
    if(!authorScope||!line||line.kind==='hunk'||line.kind==='meta')return null;
    const value=authors.lookup(line,side);
    if(!value)return <span className="line-author-missing" title={t(authors.reading?'Reading line authors…':'Line author unavailable for this range.')}> ···</span>;
    const open=(anchor:HTMLButtonElement)=>setSelectedAuthor({value,anchor});
    return <button type="button" className="line-author" aria-label={t('Line {0}: {1}, {2}',[side==='before'?line.old!:line.next!,value.commit.author,relativeAuthorTime(value.commit.timestamp)])} onPointerEnter={event=>{if(dismissedAuthor.current!==event.currentTarget)open(event.currentTarget);}} onPointerLeave={event=>{if(dismissedAuthor.current===event.currentTarget)dismissedAuthor.current=null;}} onClick={event=>{event.stopPropagation();dismissedAuthor.current=null;open(event.currentTarget);}}>
      <span className="line-author-name">{value.commit.author}</span>
      <span aria-hidden="true"> · </span>
      <span>{relativeAuthorTime(value.commit.timestamp)}</span>
    </button>;
  };
  useLayoutEffect(()=>{
    const first=Math.floor(scroll/LINE_HEIGHT),last=Math.ceil((scroll+height)/LINE_HEIGHT);
    const visible=mode==='split'?pairs.slice(first,last).flatMap(pair=>[pair.right,pair.left].filter((line):line is DiffLine=>line!==null)):file.lines.slice(first,last);
    editAnchor.current={file,anchor:diffEditAnchor(file,visible)};
  },[file,mode,pairs,scroll,height,editAnchor]);
  useLayoutEffect(() => {
    setScroll(0); for (const reference of [left, right, unified]) if (reference.current) { reference.current.scrollTop = 0; reference.current.scrollLeft = 0; }
  }, [file, mode]);
  useEffect(() => {
    const node = region.current; if (!node) return;
    const measure = () => setHeight(mode === 'split' ? Math.max(left.current?.clientHeight ?? 0, right.current?.clientHeight ?? 0) : unified.current?.clientHeight ?? 0);
    const observer = new ResizeObserver(measure); observer.observe(node); measure(); return () => observer.disconnect();
  }, [mode,Boolean(authorScope)]);
  const synchronize = (node: HTMLDivElement, side: 'left' | 'right') => {
    const other = side === 'left' ? right.current : left.current;
    if (other && Math.abs(other.scrollTop - node.scrollTop) > .5) other.scrollTop = node.scrollTop;
    setScroll(node.scrollTop);
  };
  return <div ref={region} className={`patch-viewport ${mode}`} role="region" aria-label={mode === 'split' ? t("Side-by-side patch") : t("Unified patch")}>
    {authorScope&&<div className="line-authors-status" role="status"><span>{t(authors.reading?'Reading line authors…':'Line authors refer to committed snapshots. Hover or activate an author for commit details.')}</span>{authors.unsupported&&<span>{t('Line authors are unavailable for this filename encoding.')}</span>}{authors.partial&&<span>{t('Some line history is incomplete or outside the visible range budget.')}</span>}{authors.issues.map(issue=><span className="notice" key={issue}>{t(issue)}</span>)}{authors.issues.length>0&&<button onClick={authors.retry}>{t('Retry line authors')}</button>}</div>}
    {selectedAuthor&&authorScope&&<LineAuthorDetails selected={selectedAuthor} onClose={keyboard=>{if(keyboard)dismissedAuthor.current=selectedAuthor?.anchor??null;setSelectedAuthor(null);}}/>}
    {mode === 'split' ? <>
      <div className="split-labels"><span>{t("Before")}<code>{before}</code></span><span>{t("After")}<code>{after}</code></span></div>
      <div className="split-panes">{(['left', 'right'] as const).map(side => <div key={side} ref={side === 'left' ? left : right} className={`split-pane-scroll ${side}`} role="region" aria-label={side === 'left' ? t("Before code") : t("After code")} tabIndex={0} onScroll={event => synchronize(event.currentTarget, side)}>
        <div className="split-pane-content" style={{ minWidth: `max(100%, ${widths[side]}px)` }}><div style={{ height: start * LINE_HEIGHT }} />{pairs.slice(start, end).map((pair, i) => <div className="split-code-row" key={start + i} style={{ height: LINE_HEIGHT }}><DiffCell line={side === 'left' ? pair.left : pair.right} side={side} author={author(side==='left'?pair.left:pair.right,side==='left'?'before':'after')} action={side==='right'?action(pair.right):undefined} /></div>)}<div style={{ height: (count - end) * LINE_HEIGHT }} /></div>
      </div>)}</div>
    </> : <div ref={unified} className="dock-code-scroll unified" tabIndex={0} onScroll={event => setScroll(event.currentTarget.scrollTop)}><div className="dock-code-content"><div style={{ height: start * LINE_HEIGHT }} />{file.lines.slice(start, end).map((line, i) => <div key={start + i} className={`dock-unified-row ${line.kind}`} style={{ height: LINE_HEIGHT }}><span className="dock-line-number">{line.old}</span><span className="dock-line-number">{line.next}</span><span className="dock-line-sign">{line.kind === 'add' ? '+' : line.kind === 'remove' ? '−' : ''}</span><code>{line.text || ' '}{author(line,line.kind==='remove'?'before':'after')}</code>{action(line)}</div>)}<div style={{ height: (count - end) * LINE_HEIGHT }} /></div></div>}
    {!count && <div className="quiet-state">{t("No text lines in this patch.")}</div>}
  </div>;
}

// Keep filtering local to the list. Searching must not fetch a different
// patch, re-render its code, or change the source of Edit / Promote.
function CommitFileList({files, selected, onSelect}: {
  files: CommitFile[]; selected: string | null; onSelect: (index: number) => void;
}) {
  const [query, setQuery] = useState('');
  const needle = pathText(query.trim());
  const rows = useMemo(() => files.map((file, index) => ({
    file, index, text: pathText(file.path.display),
  })), [files]);
  const visible = useMemo(() => needle ? rows.filter(row => row.text.includes(needle)) : rows, [rows, needle]);
  return <nav className="dock-files virtual-dock-nav" aria-label={t("Changed files")}>
    <FilePathFilter query={query} onChange={setQuery} count={visible.length} total={rows.length}
      onOpen={() => { if (visible[0]) onSelect(visible[0].index); }}/>
    <VirtualFileRows items={visible} itemKey={row=>row.file.path.hex} selection={selected}
      rowHeight={44} className="dock-file-scroll" empty={<div className="quiet-state">
        {rows.length ? t("No matching paths.") : t("No changed files in this comparison.")}
      </div>}>
      {({file, index}) => <button key={file.path.hex} aria-pressed={file.path.hex === selected}
        className={file.path.hex === selected ? 'active' : ''} onClick={() => onSelect(index)} title={file.path.display}>
        <Icon name="file" size={15}/><span className="dock-file-path">{file.path.display}</span>
        <span className="patch-stats">
          <span className="added">{file.additions === null ? t("Binary") : `+${file.additions}`}</span>
          <span className="removed">{file.deletions === null ? '' : `−${file.deletions}`}</span>
        </span>
      </button>}
    </VirtualFileRows>
  </nav>;
}

export function CommitDiffDock({ fileDrafts, editBlocked=false, onEditBusy, onFileSaved, membershipId, workspaceId, promotionSource, preferredPath, detail = null, source = null, busy, collapsed, onToggle, size, onResize }: { fileDrafts?:FileDrafts; editBlocked?:boolean; onEditBusy?:(busy:boolean)=>void; onFileSaved?:()=>Promise<void>; membershipId?: string; workspaceId?:string; promotionSource?: string; preferredPath?: string; detail?: CommitDetail | null; source?: DockPatch | null; busy: boolean; collapsed: boolean; onToggle: () => void; size: number | null; onResize: (height: number) => void }) {
  const [promotion, setPromotion] = useState<{files: string[]; initial: string} | null>(null);
  const [showAuthors,setShowAuthors]=useState(()=>{try{return localStorage.getItem('gitnova.diffLineAuthors')==='true';}catch{return false;}});
  const [historical, setHistorical] = useState<{key: string; diff: string; truncated: boolean} | null>(null);
  const [patchError, setPatchError] = useState('');
  const [editing,setEditing]=useState<{path:NativePath;anchor:EditAnchor|null}|null>(null);
  const editAnchor=useRef<{file:PatchFile;anchor:EditAnchor|null}|null>(null);
  const [fileIndex, setFileIndex] = useState(0);
  const [mode, setMode] = useState<Mode>(() => { try { return localStorage.getItem('gitnova.diffMode') === 'unified' ? 'unified' : 'split'; } catch { return 'split'; } });
  const [measuredHeight, setMeasuredHeight] = useState(300);
  const dock = useRef<HTMLElement>(null); const drag = useRef<{ y: number; height: number } | null>(null);
  const manifest = !source ? detail?.files ?? [] : [];
  useEffect(()=>{
    if(!preferredPath || !detail)return;
    const index=detail.files.findIndex(file=>file.path.display===preferredPath || file.path.display.startsWith(`${preferredPath}/`));
    if(index>=0)setFileIndex(index);
  },[preferredPath,detail?.commit.oid]);
  const historicalFile = manifest[Math.min(fileIndex, Math.max(0, manifest.length - 1))];
  const openPromotion = () => {
    if (!historicalFile) return;
    const initial = portablePromotionPath(historicalFile.path);
    const files = [...new Set([initial, ...manifest.slice(0, 200).map(file => portablePromotionPath(file.path))].filter(Boolean))];
    setPromotion({files, initial});
  };
  const patchKey = JSON.stringify([membershipId, detail?.commit.oid, historicalFile?.path.hex]);
  // Large commits use the complete manifest and an exact selected-file patch.
  // Never parse the discarded aggregate preview, a stale file response, or a
  // collapsed historical dock. Mutable working/operation previews remain caller-owned.
  const historicalDiff = historical?.key === patchKey ? historical.diff : '';
  const diff = source?.diff ?? (collapsed ? '' : detail?.truncated ? historicalDiff : detail?.diff ?? '');
  const files = useMemo(() => parseDiff(diff), [diff]);
  const controlledIndex = source?.selectedPath ? findPatch(files, source.selectedPath) : -1;
  const needsLoad = Boolean(!collapsed && !source && detail?.truncated && historicalFile && membershipId);
  const patchLoading = needsLoad && historical?.key !== patchKey && !patchError;
  useEffect(() => {
    const controller=new AbortController(); let cancelled = false; setHistorical(null); setPatchError('');
    if (!needsLoad || !historicalFile || !detail || !membershipId) return;
    api.historicalPatch(membershipId, detail.commit.oid, historicalFile.path,controller.signal).then(value => { if (!cancelled) setHistorical({key: patchKey, ...value}); }).catch(e => { if (!cancelled) setPatchError(errorMessage(e)); });
    return () => { cancelled = true; controller.abort(); };
  }, [patchKey, needsLoad, membershipId]);
  const activeIndex = controlledIndex >= 0 ? controlledIndex : Math.min(fileIndex, Math.max(0, files.length - 1));
  const unmatched = Boolean(source?.selectedPath && controlledIndex < 0 && !busy);
  const manifestIndex = historicalFile ? findPatch(files, historicalFile.path) : -1;
  const file = unmatched || patchError || patchLoading ? undefined : !source ? files[manifestIndex] : files[activeIndex];
  useEffect(() => {
    const node = dock.current; if (!node) return;
    const observer = new ResizeObserver(() => setMeasuredHeight(Math.round(node.getBoundingClientRect().height)));
    observer.observe(node); return () => observer.disconnect();
  }, []);
  const changeMode = (next: Mode) => { setMode(next); try { localStorage.setItem('gitnova.diffMode', next); } catch { /* Layout preferences are optional. */ } };
  const resize = (height: number) => {
    const available = dock.current?.parentElement?.clientHeight ?? window.innerHeight - 150;
    onResize(Math.round(Math.max(140, Math.min(Math.max(140, available - 190), height))));
  };
  useEffect(() => {
    const onResize = () => { if (size !== null) resize(size); };
    window.addEventListener('resize', onResize); return () => window.removeEventListener('resize', onResize);
  }, [size, onResize]);
  return <section ref={dock} className={`commit-diff-dock ${collapsed ? 'collapsed' : ''} ${source?.editor?.incoming!==undefined?'conflict-dock':''}`} aria-label={source?.label ?? t("Commit diff")} style={size !== null && !collapsed ? { '--dock-height': `${size}px` } as CSSProperties : undefined}>
    {!collapsed && <div className="dock-resize" role="separator" aria-label={t("Resize diff area")} aria-orientation="horizontal" aria-valuemin={140} aria-valuemax={Math.max(140, (dock.current?.parentElement?.clientHeight ?? 700) - 190)} aria-valuenow={measuredHeight} tabIndex={0} title={t("Drag to resize; double-click to enlarge the diff.")} onDoubleClick={()=>resize((dock.current?.parentElement?.clientHeight??700)-190)}
      onKeyDown={event => { if(event.key==='End'||event.key==='Home'){event.preventDefault();resize(event.key==='Home'?140:(dock.current?.parentElement?.clientHeight??700)-190);return;} if (event.key === 'ArrowUp' || event.key === 'ArrowDown') { event.preventDefault(); resize((dock.current?.clientHeight ?? 300) + (event.key === 'ArrowUp' ? 30 : -30)); } }}
      onPointerDown={event => { drag.current = { y: event.clientY, height: dock.current?.clientHeight ?? 300 }; event.currentTarget.setPointerCapture(event.pointerId); }}
      onPointerMove={event => { if (drag.current) resize(drag.current.height + drag.current.y - event.clientY); }}
      onPointerUp={event => { drag.current = null; event.currentTarget.releasePointerCapture(event.pointerId); }} onLostPointerCapture={() => { drag.current = null; }} />}
    <div className="dock-toolbar"><div className="dock-title"><Icon name="file" size={15} /><strong>{editing?t("Edit file"):source?.title ?? t("Changes")}</strong>{!busy && <span className="count-badge">{editing?1:source ? files.length : manifest.length}</span>}<span className="dock-comparison">{t(editing?'Current working file':source?.comparison ?? detail?.comparison ?? '')}</span></div>
      <div className="dock-actions">{promotionSource !== undefined && !editing && !collapsed && !source && historicalFile && membershipId && <button disabled={busy || editBlocked} onClick={openPromotion}>{t('Promote selected files…')}</button>}{!editing&&!collapsed&&!source&&membershipId&&workspaceId&&<button aria-pressed={showAuthors} onClick={()=>{const value=!showAuthors;setShowAuthors(value);try{localStorage.setItem('gitnova.diffLineAuthors',String(value));}catch{/* Optional view preference. */}}}>{t('Line authors')}</button>}{!editing&&!collapsed&&!source&&historicalFile&&membershipId&&fileDrafts&&<button disabled={busy||editBlocked||Boolean(editing)} onClick={()=>setEditing({path:historicalFile.path,anchor:file?(editAnchor.current?.file===file?editAnchor.current.anchor:diffEditAnchor(file,[])):null})}>{t(fileDrafts.has(JSON.stringify([membershipId,historicalFile.path.encoding,historicalFile.path.hex]))?'Resume file edit':'Edit file')}</button>}{!editing && !collapsed && !source?.editor && <div className="view-switch" role="group" aria-label={t("Diff layout")}><button aria-pressed={mode === 'split'} onClick={() => changeMode('split')}>{t("Side by side")}</button><button aria-pressed={mode === 'unified'} onClick={() => changeMode('unified')}>{t("Unified")}</button></div>}<button className="icon-button dock-collapse" aria-label={collapsed ? t("Expand diff") : t("Collapse diff")} aria-expanded={!collapsed} onClick={onToggle}><Icon name="chevron" size={17} /></button></div>
    </div>
    <div className="dock-content" hidden={collapsed}>{source?.truncated && <div className="notice">{source.truncationMessage??t("This patch exceeds the preview budget and is incomplete. Open the full diff in Git before approving a commit.")}</div>}{!source && historical?.truncated && <div className="notice">{t("This file’s patch exceeds the preview budget. Some code is not shown.")}</div>}{patchError && <div className="inline-error" role="alert">{patchError}</div>}
      {busy ? <div className="loading-status quiet-state" role="status">{t("Reading changes…")}</div> : <div className={`dock-body ${source ? 'single-file' : ''}`}>{!source && <CommitFileList files={manifest} selected={historicalFile?.path.hex ?? null}
        onSelect={index => { setEditing(null); setFileIndex(index); }}/>}
        <div className="dock-patch"><Suspense fallback={<div className="quiet-state" role="status">{t("Loading…")}</div>}>{editing&&membershipId&&fileDrafts&&onEditBusy&&onFileSaved?<WorkingFileEditor key={`${membershipId}:${editing.path.hex}`} membershipId={membershipId} path={editing.path} anchor={editing.anchor} drafts={fileDrafts} blocked={editBlocked} onBusyChange={onEditBusy} onSaved={onFileSaved} onClose={()=>setEditing(null)}/>:patchLoading ? <div className="quiet-state" role="status">{t("Reading file patch…")}</div> : source?.editor ? source.editor.incoming!==undefined?<ConflictResolver key={source.selectedPath?.hex} editor={source.editor}/>:<MergeEditor editor={source.editor} /> : file ? <><div className="dock-file-heading"><Icon name="file" size={15} /><code title={file.name}>{file.name}</code><span className="patch-stats"><span className="added">{!source && historicalFile?.additions === null ? t("Binary") : `+${!source ? historicalFile?.additions ?? file.additions : file.additions}`}</span><span className="removed">{!source && historicalFile?.deletions === null ? '' : `−${!source ? historicalFile?.deletions ?? file.deletions : file.deletions}`}</span></span></div>{file.metadata.length > 0 && <div className="patch-meta">{file.metadata.join(' · ')}</div>}<PatchCode key={file.name} authorScope={showAuthors&&!source&&membershipId&&workspaceId&&detail&&historicalFile?{workspaceId,membershipId,beforeOid:detail.commit.parents[0]??null,afterOid:detail.commit.oid,path:historicalFile.path}:null} editAnchor={editAnchor} hunks={source?.hunks} file={file} mode={mode} before={source?.before ?? detail?.commit.parents[0]?.slice(0, 8) ?? t("Empty tree")} after={source?.after ?? detail?.commit.oid.slice(0, 8) ?? ''} /></> : <div className="quiet-state"><Icon name="commit" size={24} /><p>{source ? source.emptyMessage ?? (unmatched ? t('The selected path could not be matched to this patch. No other file is shown. Refresh and review again.') : t('Select a file from Working changes to inspect its diff.')) : t("This commit has no text patch against the selected comparison.")}</p></div>}</Suspense></div>
      </div>}
    </div>
    {promotion && promotionSource !== undefined && membershipId && onEditBusy && <Suspense fallback={<p role="status">{t('Loading…')}</p>}>
      <PromotionDialog membershipId={membershipId} currentBranch={promotionSource} candidates={promotion.files} initialFile={promotion.initial}
        onClose={()=>setPromotion(null)} onBusyChange={onEditBusy} />
    </Suspense>}
  </section>;
}
