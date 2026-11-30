import {useState} from 'react';
import {t} from './i18n';

type Props = {
  label: string;
  value: string;
  choices: string[];
  onChange: (branch: string) => void;
  disabled?: boolean;
  emptyLabel?: string;
  customLabel?: string;
};

export function BranchField({label,value,choices,onChange,disabled,emptyLabel,customLabel}:Props) {
  const [custom,setCustom]=useState(false);
  const options=Array.from(new Set(value ? [value,...choices] : choices)).sort();
  return <div className="branch-field">
    <label><span>{label}</span><select aria-label={label} disabled={disabled} value={custom ? ':' : value}
      onChange={event=>{
        const next=event.target.value;
        setCustom(next===':');
        onChange(next===':' ? '' : next);
      }}>
      <option value="">{emptyLabel??t('Select a branch')}</option>
      {options.map(name=><option key={name} value={name}>{name}</option>)}
      <option value=":">{t('Enter branch name…')}</option>
    </select></label>
    {custom&&<label>{customLabel??label+' · '+t('Branch name')}<input value={value} disabled={disabled} required
      maxLength={256} onChange={event=>onChange(event.target.value)}/></label>}
  </div>;
}
