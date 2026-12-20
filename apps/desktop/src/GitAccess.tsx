import {alternateRemote,gitAccess} from './git-access';
import {t} from './i18n';

export function GitAccess({url,disabled,onChange}:{url:string;disabled?:boolean;onChange?:(next:string)=>void}){
 const method=gitAccess(url);
 if(method==='other')return null;
 const alternative=onChange&&alternateRemote(url);
 const text={
  empty:'Paste an HTTPS or SSH URL without a password or token.',
  unsafe:'Remove credentials, query strings and fragments from the URL. Add tokens in Settings → Connections.',
  http:'Use HTTPS to authenticate with a personal access token.',
  https:'HTTPS · Personal access token in Connections or your Git credential helper.',
  ssh:'SSH · Uses your system agent or ~/.ssh/config.',
 }[method];
 return <div className="git-access">
  <small className={method==='unsafe'?'inline-error':'hint'} role="status">{t(text)}</small>
  {alternative&&<button type="button" disabled={disabled} onClick={()=>onChange?.(alternative)}>{t(method==='https'?'Use SSH':'Use HTTPS')}</button>}
 </div>;
}
