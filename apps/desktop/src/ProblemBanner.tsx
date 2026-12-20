import {useId,useState} from 'react';
import {Icon} from './Icons';
import {t} from './i18n';

// Git often prints an entire fetch report before the actual failure.
export function summarizeProblem(message:string){
  const lines=message.split(/\r?\n/).map(line=>line.trim()).filter(Boolean);
  const cause=lines.find(line=>/^(?:fatal|error|remote:\s*error):/i.test(line))??lines[0]??message;
  const compact=cause.length>180?cause.slice(0,177)+'…':cause;
  return {compact,hasDetails:compact!==message.trim()};
}

export function ProblemBanner({message,dismiss}:{message:string;dismiss:()=>void}){
  const [open,setOpen]=useState(false);
  const id=useId();
  const {compact,hasDetails}=summarizeProblem(message);
  return <div className="error-banner">
    <div className="problem-summary">
      <span className="problem-symbol" aria-hidden="true">!</span>
      <span role="alert">{compact}</span>
      {hasDetails&&<button type="button" aria-expanded={open} aria-controls={id} onClick={()=>setOpen(!open)}>
        {t(open?'Hide details':'Show details')}
      </button>}
      <button type="button" className="icon-button" aria-label={t('Dismiss error')} onClick={dismiss}><Icon name="close"/></button>
    </div>
    {hasDetails&&<pre id={id} hidden={!open} tabIndex={0}>{message}</pre>}
  </div>;
}
