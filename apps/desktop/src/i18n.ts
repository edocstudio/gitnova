import { useSyncExternalStore } from 'react';
// English messages are the source keys. Load the Thai catalog before switching
// the document, including at startup, without invalidating any in-progress UI.
let thai:Record<string,string>|undefined;
let loading:Promise<void>|undefined;
export function loadThai() {
  return loading??=import('./locales/th.json').then(module=>{thai=module.default;})
    .catch(error=>{loading=undefined;throw error;});
}
export type Locale = 'en' | 'th';
const STORAGE_KEY = 'gitnova.locale';
const listeners = new Set<() => void>();
export function initialLocale(storage: Pick<Storage, 'getItem'> | null): Locale {
  try { return storage?.getItem(STORAGE_KEY) === 'th' ? 'th' : 'en'; } catch { return 'en'; }
}
function storedLocale(): Locale {
  try { return initialLocale(typeof localStorage === 'undefined' ? null : localStorage); } catch { return 'en'; }
}
let locale: Locale = 'en';
let request=0;
export const getLocale = () => locale;
async function changeLocale(next:Locale, persist:boolean) {
  if (next!=='en' && next!=='th') return;
  const version=++request;
  if (next==='th' && !thai) await loadThai();
  if (version!==request) return;
  if(persist)try { localStorage.setItem(STORAGE_KEY, next); } catch { /* Session only. */ }
  locale=next;
  if (typeof document !== 'undefined') document.documentElement.lang = next;
  listeners.forEach(listener => listener());
}
export const initializeLocale=()=>changeLocale(storedLocale(),false);
export const setLocale=(next:Locale)=>changeLocale(next,true);
export function useLocale() {
  return useSyncExternalStore(listener => { listeners.add(listener); return () => listeners.delete(listener); }, getLocale, () => 'en' as Locale);
}
export function translate(language: Locale, message: string, values: readonly unknown[] = []): string {
  const text = language === 'th' ? thai?.[message] ?? message : message;
  if (!values.length || !text.includes('{')) return text;
  return text.replace(/\{(\d+)\}/g, (original, index: string) => Number(index) < values.length ? String(values[Number(index)]) : original);
}
export function t(message: string, values: readonly unknown[] = []) { return translate(locale, message, values); }
export const dateLocale = () => locale === 'th' ? 'th-TH' : 'en-US';
if (typeof window !== 'undefined') window.addEventListener('storage', event => {
  if (event.key !== STORAGE_KEY) return;
  void changeLocale(event.newValue === 'th' ? 'th' : 'en',false).catch(()=>{/* Keep the active language. */});
});
