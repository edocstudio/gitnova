import {useMemo,useState} from 'react';
import {faqEntries} from './faq-content';
import {t,useLocale} from './i18n';
export function Faq(){
 const locale=useLocale();
 const [query,setQuery]=useState('');
 const needle=query.trim().toLocaleLowerCase();
 const entries=useMemo(()=>faqEntries.map(item=>({
   ...item,search:[item.group,item.question,item.answer,t(item.group),t(item.question),t(item.answer)].join('\n').toLocaleLowerCase()
 })),[locale]);
 const matches=needle?entries.filter(item=>item.search.includes(needle)):entries;
 const shortcuts=[
   ['⌘ / Ctrl O', t('Workspaces and repositories')],['⌘ / Ctrl K', t('Search commits…')],
   ['⌘ / Ctrl 1', t('History')],['⌘ / Ctrl 2', t('Releases')],
   ['⌘ / Ctrl Shift G', t('Working changes')],['⌘ / Ctrl ,', t('Settings')],
   ['Page ↑ ↓', t('Commit history')],['F1', t('FAQ & guide')],
 ];
 return <section className="settings-faq"><h3>{t('FAQ & guide')}</h3>
  <p className="hint">{t('Learn the Git concepts behind the actions you use.')}</p>
  <input type="search" aria-label={t('Search the guide…')} placeholder={t('Search the guide…')} value={query} onChange={e=>setQuery(e.target.value)} maxLength={200}
    onKeyDown={event=>{if(event.key==='Escape'&&query&&!event.nativeEvent.isComposing){event.preventDefault();event.stopPropagation();setQuery('');}}}/>
  {!needle&&<div className="guide-keys"><h4>{t('Keyboard shortcuts')}</h4>
    <dl>{shortcuts.map(([key,action])=><div key={key}><dt>{action}</dt><dd><kbd>{key}</kbd></dd></div>)}</dl>
  </div>}
  {!matches.length&&<p role="status" className="hint">{t('No matching guide entries.')}</p>}
  {[...new Set(matches.map(v=>v.group))].map(group=><div key={group}><h4>{t(group)}</h4>{matches.filter(v=>v.group===group).map(v=><details key={v.question}><summary>{t(v.question)}</summary><p>{t(v.answer)}</p></details>)}</div>)}
 </section>;
}
