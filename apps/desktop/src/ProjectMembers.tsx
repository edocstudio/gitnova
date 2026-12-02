import {useEffect, useRef, useState} from 'react';
import {api, errorMessage} from './api';
import {connections} from './connection-store';
import type {ProjectMembersPage} from './contracts';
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
  useEffect(()=>{
    const element=dialog.current;
    element?.showModal();
    return ()=>element?.close();
  },[]);
  function close(){dialog.current?.close();onClose();}
  useEffect(()=>{
    let active = true;
    setResult(null);
    setError('');
    async function read() {
      try {
        const profiles = connections().filter(profile=>profile.enabled && profile.provider==='gitlab');
        const selection = profiles.length ? await api.ciConnection(id,oid,profiles.map(({provider,origin})=>({provider,origin}))) : null;
        if (!active) return;
        if (!selection) {
          setError('Connect the GitLab host for this repository in Settings → Connections.');
          return;
        }
        const data = await api.projectMembers(id,selection,direct,query,page);
        if (active) setResult(data);
      } catch (cause) { if (active) setError(errorMessage(cause)); }
    }
    const timer = window.setTimeout(()=>void read(),query ? 250 : 0);
    return ()=>{active=false;window.clearTimeout(timer);};
  },[id,oid,direct,query,page,revision]);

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
      <div className="members-controls"><select aria-label={t('Membership type')} value={direct?'direct':'all'} onChange={event=>{setDirect(event.target.value==='direct');setPage(1);}}>
        <option value="all">{t('All members')}</option><option value="direct">{t('Direct members')}</option></select>
        <input type="search" aria-label={t('Search members')} placeholder={t('Search members')} value={query} maxLength={128} onChange={event=>{setQuery(event.target.value);setPage(1);}}/></div>
      <p>{direct?t('Roles assigned directly in this project.'):t('Effective project roles, including access granted through groups.')}</p>
      {error ? <p role="alert">{t(error)} <button onClick={()=>retry(value=>value+1)}>{t('Retry')}</button></p>
        : !result ? <p role="status">{t('Loading members…')}</p>
        : result.members.length===0 ? <p role="status">{t('No members found.')}</p>
        : <table><thead><tr><th>{t('Account')}</th><th>{t('Role')}</th><th>{t('Access expiry')}</th></tr></thead>
          <tbody>{result.members.map(member=><tr key={member.id}><td><strong>{member.name}</strong><small>@{member.username}</small></td>
            <td>{roles[member.access_level]?t(roles[member.access_level]):t('Access level {0}',[member.access_level])}</td><td>{member.expires_at ?? '—'}</td></tr>)}</tbody></table>}
      <nav className="members-controls" aria-label={t('Member pages')}><button disabled={page===1} onClick={()=>setPage(page-1)}>{t('Previous')}</button>
        <span>{t('Page {0}',[page])}</span><button disabled={!result?.hasNext} onClick={()=>setPage(page+1)}>{t('Next')}</button></nav>
    </section></dialog>;
}
