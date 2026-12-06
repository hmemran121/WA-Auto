import { useCallback, useSyncExternalStore } from 'react';
import type { AppTab } from '../types';
import { STRINGS, TAB_TEXT, type StringKey } from './strings';

/**
 * Interface language (English / Bangla) for the app chrome. Remembered in this browser; sets <html lang>
 * so screen readers and fonts follow. Components read it with useT().
 */
export type Lang = 'en' | 'bn';
export const LANGS: { id: Lang; label: string }[] = [
  { id: 'en', label: 'English' },
  { id: 'bn', label: 'বাংলা' },
];

const STORAGE_KEY = 'ui.lang';
const listeners = new Set<() => void>();

const readStored = (): Lang => {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === 'bn' || v === 'en' ? v : 'en';
  } catch {
    return 'en';
  }
};

let current: Lang = readStored();
const applyToDocument = () => { if (typeof document !== 'undefined') document.documentElement.lang = current; };
applyToDocument();

export const getLang = () => current;

export const setLang = (lang: Lang) => {
  if (lang === current) return;
  current = lang;
  try { localStorage.setItem(STORAGE_KEY, lang); } catch { /* private mode: this visit only */ }
  applyToDocument();
  listeners.forEach((l) => l());
};

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };

/** Fills {name} placeholders. */
const fill = (text: string, vars?: Record<string, string | number>) =>
  (vars ? text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? String(vars[k]) : m)) : text);

/** Text for a key in a language (falls back to English, then to the key itself). */
export const translate = (lang: Lang, key: StringKey, vars?: Record<string, string | number>) => {
  const entry = STRINGS[key] as { en: string; bn: string } | undefined;
  return fill(entry ? (entry[lang] || entry.en) : key, vars);
};

/** A page's name and one-line purpose in a language. */
export const tabText = (lang: Lang, tab: AppTab) => {
  const t = TAB_TEXT[tab];
  const [label, hint] = t ? t[lang] : ['', ''];
  return { label, hint };
};

/** The current language, its setter and t(key, vars). Re-renders when the language changes. */
export const useT = () => {
  const lang = useSyncExternalStore(subscribe, getLang, getLang);
  const t = useCallback((key: StringKey, vars?: Record<string, string | number>) => translate(lang, key, vars), [lang]);
  return { lang, setLang, t, tab: useCallback((tab: AppTab) => tabText(lang, tab), [lang]) };
};

export type { StringKey };
