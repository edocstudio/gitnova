import {useEffect, useRef, useState} from 'react';
import {api, errorMessage} from './api';
import {connections} from './connection-store';
import type {HostingSelection, ProjectMembersPage} from './contracts';
import {t} from './i18n';

const roles: Record<number,string> = {0:'No access',5:'Minimal access',10:'Guest',15:'Planner',20:'Reporter',25:'Security Manager',30:'Developer',40:'Maintainer',50:'Owner'};

export function ProjectMembers({id,name,oid,onClose}:{id:string;name:string;oid:string;onClose:()=>void}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [direct,setDirect] = useState(false);
  const [query,setQuery] = useState('');
  const [page,setPage] = useState(1);
  const [revision,retry] = useState(0);
  const [result,setResult] = useState<ProjectMembersPage|null>(null);
  const [error,setError] = useState('');
  const [selection,setSelection] = useState<HostingSelection|null>(null);
  const [inviting,setInviting] = useState(false);
  const [review,setReview] = useState(false);
  const [recipient,setRecipient] = useState('');
  const [role,setRole] = useState('');
  const [notice,setNotice] = useState('');
  const [sending,setSending] = useState(false);
  const sendingRef = useRef(false);
  const github = selection?.provider === 'github';
  const serverQuery = github ? '' : query;
  const inviteRoles = github ? [['pull','Read'],['triage','Triage'],['push','Write'],['maintain','Maintain'],['admin','Admin']] : [['10','Guest'],['20','Reporter'],['30','Developer'],['40','Maintainer']];
  async function send() {
    if (!review || !result || !selection || sendingRef.current) return;
    sendingRef.current=true;
    setSending(true);
    try {
      setNotice(await api.inviteMember(id,selection,result.project,recipient.trim(),role));
      setInviting(false);
      setRecipient('');
      retry(value=>value+1);
    } catch(cause) { setNotice(errorMessage(cause)); }
    finally {setReview(false);setSending(false);sendingRef.current=false;}
  }

  useEffect(()=>{
    const element=dialog.current;
    element?.showModal();
    return ()=>element?.close();
  },[]);
  function close(){if(sendingRef.current)return;dialog.current?.close();onClose();}
  useEffect(()=>{
    let active = true;
    setResult(null);
    setError('');
    async function read() {
      try {
        const profiles = connections().filter(profile=>profile.enabled);
        const selection = profiles.length ? await api.ciConnection(id,oid,profiles.map(({provider,origin})=>({provider,origin}))) : null;
        if (!active) return;
        if (!selection) {
          setError('Connect the GitHub or GitLab host for this repository in Settings → Connections.');
          return;
        }
        setSelection(selection);
        const data = await api.projectMembers(id,selection,direct,serverQuery,page);
        if (active) setResult(data);
      } catch (cause) { if (active) setError(errorMessage(cause)); }
    }
    const timer = window.setTimeout(()=>void read(),serverQuery ? 250 : 0);
    return ()=>{active=false;window.clearTimeout(timer);};
  },[id,oid,direct,serverQuery,page,revision]);

  return <dialog className="settings-dialog project-members-dialog" ref={dialog} aria-labelledby="members-heading" onCancel={event=>{event.preventDefault();close();}}
    onKeyDownCapture={event=>{
      if(event.key==='Escape'){
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    }}>
    <header><div><h2 id="members-heading">{t('Project members')}</h2><small>{result?.project ?? name}</small></div>
      <button onClick={close}>{t('Close')}</button></header>
    <section>
      {notice && <p role="status">{t(notice)}</p>}
      {result && selection && !inviting && <button onClick={()=>{setRole(inviteRoles[0][0]);setNotice('');setInviting(true);}}>{t('Invite member')}</button>}
      {inviting && result && selection ? <form onSubmit={event=>{event.preventDefault();if(review)void send();else setReview(true);}}>
        <p>{selection.origin} · {result.project}</p>
        <label>{t(github?'GitHub username':'GitLab email')}<input required maxLength={254} type={github?'text':'email'} value={recipient} readOnly={review} onChange={event=>setRecipient(event.target.value)}/></label>
        <label>{t('Role')}<select aria-label={t('Role')} disabled={review} value={role} onChange={event=>setRole(event.target.value)}>{inviteRoles.map(([value,label])=><option key={value} value={value}>{t(label)}</option>)}</select></label>
        {review && <p>{t('Confirm access for {0} as {1}.',[recipient,t(inviteRoles.find(([value])=>value===role)?.[1] ?? role)])}</p>}
        <button type="button" disabled={sending} onClick={()=>{if(review)setReview(false);else setInviting(false);setNotice('');}}>{t(review?'Back':'Cancel')}</button>
        <button type="submit" disabled={sending || !recipient.trim()}>{t(review?'Send invitation':'Review invitation')}</button>
      </form> : <>

      <div className="members-controls"><select aria-label={t('Membership type')} value={direct?'direct':'all'} onChange={event=>{setDirect(event.target.value==='direct');setPage(1);}}>
        <option value="all">{t('All members')}</option><option value="direct">{t('Direct members')}</option></select>
        <input type="search" aria-label={t('Search members')} placeholder={t(github?'Search this page':'Search members')} value={query} maxLength={128} onChange={event=>{setQuery(event.target.value);if(!github)setPage(1);}}/></div>
      <p>{direct?t('Roles assigned directly in this project.'):t('Effective project roles, including access granted through groups.')}</p>
      {error ? <p role="alert">{t(error)} <button onClick={()=>retry(value=>value+1)}>{t('Retry')}</button></p>
        : !result ? <p role="status">{t('Loading members…')}</p>
        : (!result.members.length || (github && !result.members.some(member=>member.username.toLowerCase().includes(query.toLowerCase())))) ? <p role="status">{t('No members found.')}</p>
        : <table><thead><tr><th>{t('Account')}</th><th>{t('Role')}</th><th>{t('Access expiry')}</th></tr></thead>
          <tbody>{result.members.filter(member=>!github || member.username.toLowerCase().includes(query.toLowerCase())).map(member=><tr key={member.id}><td><strong>{member.name}</strong><small>@{member.username}</small></td>
            <td>{member.role ?? (roles[member.access_level]?t(roles[member.access_level]):t('Access level {0}',[member.access_level]))}</td><td>{member.expires_at ?? '—'}</td></tr>)}</tbody></table>}
      <nav className="members-controls" aria-label={t('Member pages')}><button disabled={page===1} onClick={()=>setPage(page-1)}>{t('Previous')}</button>
        <span>{t('Page {0}',[page])}</span><button disabled={!result?.hasNext} onClick={()=>setPage(page+1)}>{t('Next')}</button></nav>
    </>}</section></dialog>;
}
