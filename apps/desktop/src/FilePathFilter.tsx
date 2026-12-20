import { t } from './i18n';

export const pathText = (value: string) => value.normalize('NFC').toLowerCase();
export const FILTER_THRESHOLD = 8;

export function FilePathFilter({ working = false, query, onChange, onOpen, count, total }: {
  working?: boolean; query: string; onChange: (query: string) => void;
  onOpen: () => void; count: number; total: number;
}) {
  // Keep the field reachable if a refresh shrinks the manifest mid-search.
  if (total < FILTER_THRESHOLD && !query) return null;
  const label = t(working ? 'Filter working files' : 'Filter commit files');
  return <div className="file-path-filter">
    <input type="search" aria-label={label} placeholder={label} value={query} autoComplete="off"
      maxLength={512} spellCheck={false} onChange={event => onChange(event.target.value)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape' && query) {
          event.preventDefault(); event.stopPropagation(); onChange('');
        } else if (event.key === 'Enter') {
          event.preventDefault(); event.stopPropagation();
          if (count && !event.repeat) onOpen();
        }
      }}/>
    <span role="status">{count} / {total}</span>
    {working && count < total && <small>{t('Only the list is filtered. Bulk reviews include hidden files.')}</small>}
  </div>;
}
