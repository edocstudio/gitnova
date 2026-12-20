import {ConnectionIdentity} from './CommitIdentity';
import {useEffect,useRef,useState} from 'react';
import {api,errorMessage} from './api';
import {connections,normalizeHost,saveConnections} from './connection-store';
import type {Connection} from './connection-store';
import {t} from './i18n';
import {Icon} from './Icons';
import type {SshAgentStatus} from './contracts';

function SshAgentCheck(){
 const [result,setResult]=useState<SshAgentStatus|null>(null);
 const [busy,setBusy]=useState(false);
 async function check(){
  if(busy)return;
  setBusy(true);
  try{setResult(await api.sshAgentStatus());}
  catch{setResult({status:'unavailable',count:0});}
  finally{setBusy(false);}
 }
 return <div className="auth-method">
  <strong><Icon name="terminal" size={16}/>SSH</strong>
  <p className="hint">{t('Paste the SSH URL in Clone or Edit remote endpoint. Git uses your SSH agent or ~/.ssh/config.')}</p>
  <button type="button" disabled={busy} onClick={()=>void check()}>{busy?t('Checking SSH agent…'):t('Check SSH agent')}</button>
  <div role="status" className="hint">{!busy&&result&&(
   result.status==='ready'?t('Keys in agent: {0}. Server access has not been tested.',[result.count]):
   result.status==='empty'?t('The agent has no keys. Load a key or use an IdentityFile in ~/.ssh/config.'):
   result.status==='unsupported'?t('Check your system SSH agent with ssh-add -l.'):
   t('Cannot reach the SSH agent. Check SSH_AUTH_SOCK or use ~/.ssh/config.')
  )}</div>
 </div>;
}

export function Connections({onAdding}:{onAdding:(busy:boolean)=>void}){
 const [items,setItems]=useState(connections),[adding,setAdding]=useState(false),[label,setLabel]=useState('');
 const [provider,setProvider]=useState<'gitlab'|'github'>('gitlab'),[origin,setOrigin]=useState('https://gitlab.com');
 const itemsRef=useRef(items);
 const [added,setAdded]=useState<{id:string;account:string|null}>();
 const [busy,setBusy]=useState(false),[error,setError]=useState('');
 const active=useRef(true),flight=useRef(false);
 useEffect(()=>{active.current=true;return()=>{active.current=false;};},[]);
 function save(next:Connection[]){saveConnections(next);itemsRef.current=next;setItems(next);}
 async function add(withToken:boolean){
  if(flight.current)return;
  flight.current=true;setBusy(true);onAdding(true);setError('');
  try{
   const profile={provider,origin:normalizeHost(origin.trim())};
   const hostname=new URL(profile.origin).hostname;
   if((hostname==='github.com'&&provider!=='github')||(hostname==='gitlab.com'&&provider!=='gitlab')){
    throw new Error('Choose the provider that matches this host.');
   }
   if(itemsRef.current.some(p=>p.provider===provider&&p.origin===profile.origin))throw new Error('This host connection already exists.');
   if(itemsRef.current.length>=20)throw new Error('At most 20 host connections are supported.');
   const context=withToken?await api.connectHost(profile):await api.hostAccount(profile);
   if(!active.current)return;
   const id=crypto.randomUUID();
   save([...itemsRef.current,{id,label:label.trim()||new URL(context.origin).host.slice(0,80),provider,origin:context.origin,enabled:!!context.account}]);
   setAdded({id,account:context.account});
   setAdding(false);setLabel('');setOrigin('https://'+provider+'.com');
  }catch(e){if(active.current)setError(errorMessage(e));}
  finally{flight.current=false;if(active.current){setBusy(false);onAdding(false);}}
 }
 return <section className="global-connections" aria-labelledby="connections-title">
  <h3 id="connections-title">{t('Connections')}</h3>
  <p className="hint">{t('Connect once per company or Git host. Matching repositories share these accounts across all workspaces.')}</p>
  <div className="auth-methods">
   <div className="auth-method">
    <strong><Icon name="lock" size={15}/>{t('HTTPS · Personal access token')}</strong>
    <p className="hint">{t('Use a GitHub or GitLab token for HTTPS Git, repository browsing, PR/MR and CI.')}</p>
    {!adding&&<button className="connection-add-button primary" disabled={items.length>=20} onClick={()=>setAdding(true)}><Icon name="plus" size={14}/>{t('Add connection')}</button>}
   </div>
   <SshAgentCheck/>
  </div>
  {adding&&<form className="connection-add" aria-busy={busy} onSubmit={e=>{e.preventDefault();void add(true);}}>
   <label htmlFor="connection-provider">{t('Git provider')}</label>
   <select autoFocus id="connection-provider" disabled={busy} value={provider} onChange={e=>{
    const next=e.target.value as 'gitlab'|'github';
    if(!origin.trim()||origin==='https://'+provider+'.com')setOrigin('https://'+next+'.com');
    setProvider(next);setError('');
   }}><option value="gitlab">GitLab</option><option value="github">GitHub</option></select>
   <label htmlFor="connection-origin">{t('Git host HTTPS address')}</label>
   <input id="connection-origin" value={origin} type="url" required autoComplete="off" spellCheck={false} maxLength={4096} disabled={busy} placeholder="https://git.company.example" onChange={e=>{setOrigin(e.target.value);setError('');}}/>
   <p className="hint">{t('For a company server, enter the HTTPS base URL without a project or token.')}</p>
   <label htmlFor="connection-label">{t('Company or connection name')}</label>
   <input id="connection-label" value={label} maxLength={80} disabled={busy} placeholder={t('Optional')} onChange={e=>setLabel(e.target.value)}/>
   <p className="hint">{t('Enter your token in the system prompt. GitNova saves it after verification and reuses it for this host.')}</p>
   {error&&<p role="alert" className="notice">{t(error)}</p>}
   <div className="connection-actions">
    <button type="button" disabled={busy} onClick={()=>{setAdding(false);setError('');}}>{t('Cancel')}</button>
    <button type="button" disabled={busy||!origin.trim()} onClick={()=>void add(false)}>{t('Add host only')}</button>
    <button className="primary" disabled={busy||!origin.trim()}>{busy?t('Checking connection…'):t('Connect with token…')}</button>
   </div>
  </form>}
  {items.map(item=><ConnectionCard key={item.id} item={item} initialAccount={added?.id===item.id?added.account:undefined}
   onSave={value=>save(itemsRef.current.map(v=>v.id===item.id?value:v))}
   onRemove={()=>save(itemsRef.current.filter(v=>v.id!==item.id))}/>)}
  <p className="hint connection-scope">{t('The graph displays CI statuses and checks reported to this Git host, including Jenkins when it reports there. Connecting Jenkins alone does not discover jobs or publish statuses.')}</p>
 </section>;
}

function ConnectionCard({item,initialAccount,onSave,onRemove}:{item:Connection;initialAccount?:string|null;onSave:(v:Connection)=>void;onRemove:()=>void}){
 const card=useRef<HTMLElement>(null);
 const [account,setAccount]=useState<string|null|undefined>(initialAccount),[jenkinsAccount,setJenkinsAccount]=useState<string|null>(null);
 const [busy,setBusy]=useState(false),[checking,setChecking]=useState(true),[error,setError]=useState('');
 const [showIdentity,setShowIdentity]=useState(false);
 const [identityBusy,setIdentityBusy]=useState(false);const locked=busy||identityBusy||checking;
 const [editing,setEditing]=useState(false),[controller,setController]=useState(item.jenkins?.controller??''),[username,setUsername]=useState(item.jenkins?.username??'');
 const [confirm,setConfirm]=useState<'host'|'jenkins'|'remove'|null>(null);const live=useRef(true),flight=useRef(false);
 useEffect(()=>{live.current=true;return()=>{live.current=false;};},[]);
 // A newly added host has just been checked. Reuse that result for this mount.
 useEffect(()=>{
  let valid=true;
  if(initialAccount!==undefined){setChecking(false);card.current?.focus();return;}
  void api.hostAccount(item).then(context=>{
   if(!valid)return;
   setAccount(context.account);
   if(Boolean(context.account)!==item.enabled)onSave({...item,enabled:!!context.account});
  }).catch(e=>{if(valid)setError(errorMessage(e));}).finally(()=>{if(valid)setChecking(false);});
  return()=>{valid=false;};
 },[item.provider,item.origin]);
 useEffect(()=>{
  let valid=true;
  if(item.jenkins)void api.jenkinsAccount(item.jenkins.controller,item.jenkins.username)
    .then(value=>{if(valid)setJenkinsAccount(value);}).catch(e=>{if(valid)setError(errorMessage(e));});
  return()=>{valid=false;};
 },[item.jenkins?.controller,item.jenkins?.username]);
 async function run(task:()=>Promise<void>){if(flight.current||identityBusy)return;flight.current=true;setBusy(true);setError('');try{await task();}catch(e){if(live.current)setError(errorMessage(e));}finally{flight.current=false;if(live.current)setBusy(false);}}
 return <article ref={card} tabIndex={-1} className="connection-card" aria-label={item.label}>
  <div className="connection-title"><div><strong>{item.label}</strong><span>{item.provider==='gitlab'?'GitLab':'GitHub'} · {item.origin}</span></div><button className="icon-button" aria-label={t('Remove connection {0}',[item.label])} disabled={locked} onClick={()=>setConfirm('remove')}><Icon name="trash" size={15}/></button></div>
  <div className="connection-service"><div><strong>{t('HTTPS · Personal access token')}</strong><p className="hint">{checking?t('Checking saved accounts…'):account===undefined?t('Unknown'):account?t('Account saved: {0}',[account]):t('Not connected')}</p></div>
   <div className="connection-actions"><button disabled={locked} onClick={()=>void run(async()=>{const value=await api.connectHost(item);if(live.current){onSave({...item,origin:value.origin,enabled:true});setAccount(value.account);}})}>{busy?t('Connecting…'):account?t('Replace token…'):t('Connect with token…')}</button>{account&&<button disabled={locked} onClick={()=>setConfirm('host')}>{t('Disconnect')}</button>}</div>
  </div>
  <details className="identity-disclosure" onToggle={e=>{if(e.currentTarget.open)setShowIdentity(true);}}>
   <summary>{t('Commit identity')}</summary>
   {showIdentity&&<ConnectionIdentity profile={item} blocked={busy} onBusyChange={setIdentityBusy}/>}
  </details>
  <div className="connection-service jenkins-global"><div><strong>Jenkins</strong><p className="hint">{item.jenkins?.controller??t('Optional Jenkins controller for this company')}{jenkinsAccount&&<><br/>{t('Account saved: {0}',[jenkinsAccount])}</>}</p></div><button disabled={locked} onClick={()=>setEditing(!editing)}>{jenkinsAccount?t('Manage connection'):t('Connect Jenkins…')}</button></div>
  {editing&&<form className="jenkins-account-form" onSubmit={e=>{e.preventDefault();void run(async()=>{const url=normalizeHost(controller.trim());const login=await api.connectJenkinsAccount(url,username.trim());if(live.current){onSave({...item,jenkins:{controller:url,username:username.trim()}});setJenkinsAccount(login);setEditing(false);}});}}>
   <label htmlFor={`controller-${item.id}`}>{t('Jenkins controller URL')}</label><input id={`controller-${item.id}`} value={controller} maxLength={4096} disabled={locked} onChange={e=>setController(e.target.value)} placeholder="https://jenkins.company.example"/>
   <label htmlFor={`username-${item.id}`}>{t('Jenkins username')}</label><input id={`username-${item.id}`} value={username} maxLength={256} disabled={locked} autoComplete="off" onChange={e=>setUsername(e.target.value)}/>
   <p className="hint">{t('This Jenkins account is shared by repositories on this Git host. No repository, branch or job is required to connect.')}</p>
   <div className="connection-actions"><button type="button" disabled={locked} onClick={()=>setEditing(false)}>{t('Cancel')}</button><button disabled={locked||!controller.trim()||!username.trim()}>{busy?t('Connecting…'):t('Connect Jenkins account…')}</button>{jenkinsAccount&&<button type="button" disabled={locked} onClick={()=>setConfirm('jenkins')}>{t('Disconnect Jenkins')}</button>}</div>
  </form>}
  {confirm&&<div className="connection-confirm">{confirm==='remove'&&<p>{t('Removing this connection also removes its commit identity. Future commits fall back to Git configuration.')}</p>}<p>{confirm==='remove'?t('Remove this automatic host mapping? Saved accounts remain in Keychain and can still authenticate HTTPS Git.'):t('Disconnect this saved account for all repositories? It is shared by HTTPS Git, PR/MR and CI. Existing Git helpers and SSH agents remain independent.')}</p><div className="connection-actions"><button disabled={locked} onClick={()=>setConfirm(null)}>{t('Cancel')}</button><button className="danger" disabled={locked} onClick={()=>void run(async()=>{if(confirm==='remove'){await api.setConnectionCommitIdentity(item,null);window.dispatchEvent(new Event('gitnova-commit-identity'));onRemove();return;}if(confirm==='host'){await api.disconnectHost(item);if(live.current){setAccount(null);onSave({...item,enabled:false});}}else if(item.jenkins){await api.disconnectJenkinsAccount(item.jenkins.controller,item.jenkins.username);if(live.current){setJenkinsAccount(null);onSave({...item,jenkins:undefined});}}if(live.current)setConfirm(null);})}>{confirm==='remove'?t('Remove connection'):t('Disconnect')}</button></div></div>}
  {busy&&<p className="operation-wait" role="status"><span className="loading-spin" aria-hidden="true">↻</span>{t('Connecting…')}</p>}{error&&<p role="alert" className="notice">{t(error)}</p>}
 </article>;
}
