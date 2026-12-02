import { useState } from 'react';
import { api, errorMessage } from './api';
import { connections } from './connection-store';
import { Icon } from './Icons';
import { t } from './i18n';

export function RepositoryLink({id,name,disabled,compact=false}:{id:string;name:string;disabled:boolean;compact?:boolean}) {
  const [busy,setBusy]=useState(false);
  const [copied,setCopied]=useState(false);
  const [message,setMessage]=useState('');
  const [manual,setManual]=useState('');
  async function copy() {
    setBusy(true); setCopied(false); setManual(''); setMessage('');
    const link=api.repositoryLink(id,connections().map(({provider,origin})=>({provider,origin})));
    try {
      if(typeof ClipboardItem!=='undefined' && navigator.clipboard?.write) {
        const item=new ClipboardItem({'text/plain':link.then(url=>new Blob([url],{type:'text/plain'}))});
        await navigator.clipboard.write([item]);
      } else {
        const url=await link;
        await navigator.clipboard.writeText(url);
      }
      setCopied(true);
    } catch {
      try { setManual(await link); setMessage('Copy this repository link manually.'); }
      catch(error) { setMessage(errorMessage(error)); }
    } finally { setBusy(false); }
  }
  const label=t('Copy repository link for {0}',[name]);
  return <span className="repository-link"><button type="button" className={compact?'icon-button':undefined} title={label} aria-label={label} disabled={disabled||busy} onClick={()=>void copy()}>
    <Icon name={copied?'check':'copy'} size={15}/>{!compact && t(copied?'Link copied':'Copy repository link')}
  </button><span role="status">{message && <small>{t(message)}</small>}{copied && compact && <small>{t('Link copied')}</small>}</span>
    {manual && <input readOnly aria-label={label} value={manual} onFocus={e=>e.target.select()}/>}
  </span>;
}
