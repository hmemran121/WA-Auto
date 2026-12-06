import React, { useDeferredValue, useEffect, useId, useMemo, useRef, useState } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import {
  ArrowRight, CornerDownLeft, History, Keyboard, Languages, MessageSquare, Plus, QrCode, Search, Send, Settings, Upload, UserPlus,
  type LucideIcon,
} from 'lucide-react';
import { AppTab } from '../../types';

/** The few contact fields the palette searches. */
type PaletteContact = { id: string | number; name?: string; phone?: string };
import type { ScheduledCampaign } from '../campaign/types';
import { TAB_META } from './tabMeta';
import { requestIntent } from '../../services/intents';
import { usePersistentState } from '../../hooks/usePersistentState';
import { useT } from '../../i18n';

export interface CommandPaletteProps {
  onClose: () => void;
  canSee: (tab: AppTab) => boolean;
  goTo: (tab: AppTab) => void;
  openChat: (number: string) => void;
  contacts: PaletteContact[];
  campaigns: ScheduledCampaign[];
  /** Opens the keyboard shortcuts sheet. */
  onOpenShortcuts: () => void;
}

type Section = 'Recent' | 'Actions' | 'Pages' | 'Contacts' | 'Campaigns';
interface Item {
  id: string;
  section: Section;
  title: string;
  subtitle?: string;
  icon: LucideIcon;
  keywords?: string;
  run: () => void;
}

const MAX_CONTACTS = 8;
const MAX_CAMPAIGNS = 5;
const MAX_RECENT = 5;

/** Match score: 3 = starts with, 2 = a word starts with, 1 = contains, 0.5 = letters in order, 0 = no match. */
const score = (text: string, q: string) => {
  const t = text.toLowerCase();
  if (!q) return 1;
  if (t.startsWith(q)) return 3;
  if (t.includes(' ' + q)) return 2;
  if (t.includes(q)) return 1;
  let i = 0;
  for (const ch of t) if (ch === q[i]) i++;
  return i === q.length ? 0.5 : 0;
};

const CommandPalette: React.FC<CommandPaletteProps> = ({ onClose, canSee, goTo, openChat, contacts, campaigns, onOpenShortcuts }) => {
  const reduceMotion = useReducedMotion();
  const { t, tab, lang, setLang } = useT();
  const [query, setQuery] = useState('');
  const deferredQuery = useDeferredValue(query);
  const [active, setActive] = useState(0);
  const [recent, setRecent] = usePersistentState<string[]>('palette.recent', [], (raw) => {
    const v = JSON.parse(raw);
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string').slice(0, MAX_RECENT) : undefined;
  });
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const listId = useId();

  // Everything that does not depend on the query
  const staticItems = useMemo<Item[]>(() => {
    const actions: Item[] = [];
    if (canSee(AppTab.CAMPAIGN)) actions.push({ id: 'act:campaign', section: 'Actions', title: t('act.campaign'), subtitle: t('act.campaign.sub'), icon: Send, keywords: 'new campaign bulk send broadcast schedule', run: () => goTo(AppTab.CAMPAIGN) });
    if (canSee(AppTab.CONTACTS)) {
      actions.push({ id: 'act:add-contact', section: 'Actions', title: t('act.addContact'), subtitle: t('act.addContact.sub'), icon: UserPlus, keywords: 'add contact new customer person', run: () => { requestIntent('contacts:add'); goTo(AppTab.CONTACTS); } });
      actions.push({ id: 'act:import', section: 'Actions', title: t('act.import'), subtitle: t('act.import.sub'), icon: Upload, keywords: 'import contacts upload csv excel bulk', run: () => { requestIntent('contacts:import'); goTo(AppTab.CONTACTS); } });
    }
    if (canSee(AppTab.TEMPLATES)) actions.push({ id: 'act:template', section: 'Actions', title: t('act.template'), subtitle: t('act.template.sub'), icon: Plus, keywords: 'new template message reuse', run: () => goTo(AppTab.TEMPLATES) });
    if (canSee(AppTab.CONNECT)) actions.push({ id: 'act:connect', section: 'Actions', title: t('act.connect'), subtitle: t('act.connect.sub'), icon: QrCode, keywords: 'connect whatsapp qr link status', run: () => goTo(AppTab.CONNECT) });
    if (canSee(AppTab.SETTINGS)) actions.push({ id: 'act:settings', section: 'Actions', title: t('act.settings'), icon: Settings, keywords: 'open settings preferences config', run: () => goTo(AppTab.SETTINGS) });

    actions.push({ id: 'act:shortcuts', section: 'Actions', title: t('act.shortcuts'), subtitle: t('act.shortcuts.sub'), icon: Keyboard, keywords: 'keyboard shortcuts keys help', run: onOpenShortcuts });
    actions.push({ id: 'act:language', section: 'Actions', title: t('act.language'), subtitle: t('act.language.sub'), icon: Languages, keywords: 'language bangla bengali english bn en', run: () => setLang(lang === 'bn' ? 'en' : 'bn') });

    const pages: Item[] = (Object.keys(TAB_META) as AppTab[])
      .filter((p) => canSee(p))
      .map((p) => ({
        // English names stay searchable in Bangla mode (and the other way round)
        id: `page:${p}`, section: 'Pages' as const, title: tab(p).label, subtitle: tab(p).hint,
        keywords: `${TAB_META[p].label} ${TAB_META[p].hint}`,
        icon: TAB_META[p].icon, run: () => goTo(p),
      }));
    return [...actions, ...pages];
  }, [canSee, goTo, t, tab, lang, setLang, onOpenShortcuts]);

  const items = useMemo<Item[]>(() => {
    const q = deferredQuery.trim().toLowerCase();
    if (!q) {
      // Empty box: recent picks first, then actions and pages
      const byId = new Map(staticItems.map((i) => [i.id, i]));
      const recents = recent.map((id) => byId.get(id)).filter(Boolean).map((i) => ({ ...i!, section: 'Recent' as const }));
      const recentIds = new Set(recents.map((r) => r.id));
      return [...recents, ...staticItems.filter((i) => !recentIds.has(i.id))];
    }
    const ranked = staticItems
      .map((i) => ({ i, s: Math.max(score(i.title, q), score(`${i.subtitle || ''} ${i.keywords || ''}`, q) * 0.5) }))
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.i);

    const digits = q.replace(/\D/g, '');
    const people: Item[] = [];
    if (canSee(AppTab.MESSAGES) || canSee(AppTab.CONTACTS)) {
      for (const c of contacts) {
        const hit = score(c.name || '', q) > 0.5 || (digits.length >= 3 && String(c.phone || '').includes(digits));
        if (!hit) continue;
        people.push({
          id: `contact:${c.id}`, section: 'Contacts', title: c.name || String(c.phone || ''), subtitle: c.phone, icon: MessageSquare,
          run: () => (canSee(AppTab.MESSAGES) ? openChat(String(c.phone)) : goTo(AppTab.CONTACTS)),
        });
        if (people.length >= MAX_CONTACTS) break;
      }
    }

    const camps: Item[] = [];
    if (canSee(AppTab.CAMPAIGN)) {
      for (const c of campaigns) {
        if (score(c.name || '', q) <= 0.5) continue;
        camps.push({
          id: `campaign:${c.id}`, section: 'Campaigns', title: c.name, icon: Send,
          subtitle: `${c.status} · ${new Date(c.scheduled_at).toLocaleString(lang === 'bn' ? 'bn-BD' : [], { dateStyle: 'medium', timeStyle: 'short' })}`,
          run: () => goTo(AppTab.CAMPAIGN),
        });
        if (camps.length >= MAX_CAMPAIGNS) break;
      }
    }
    return [...ranked, ...people, ...camps];
  }, [deferredQuery, staticItems, recent, contacts, campaigns, canSee, goTo, openChat, lang]);

  useEffect(() => { setActive(0); }, [deferredQuery]);
  useEffect(() => { inputRef.current?.focus(); }, []);

  // Keep the highlighted row in view
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: 'nearest' });
  }, [active]);

  // Return focus to whatever had it before the palette opened
  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    return () => before?.focus?.();
  }, []);

  const choose = (item: Item | undefined) => {
    if (!item) return;
    if (!item.id.startsWith('contact:') && !item.id.startsWith('campaign:')) {
      setRecent((prev) => [item.id, ...prev.filter((x) => x !== item.id)].slice(0, MAX_RECENT));
    }
    onClose();
    item.run();
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive((i) => Math.min(items.length - 1, i + 1)); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive((i) => Math.max(0, i - 1)); }
    else if (e.key === 'Home') { e.preventDefault(); setActive(0); }
    else if (e.key === 'End') { e.preventDefault(); setActive(items.length - 1); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(items[active]); }
    else if (e.key === 'Escape') { e.preventDefault(); onClose(); }
    else if (e.key === 'Tab') e.preventDefault(); // focus stays in the search box (the list is driven by arrows)
  };

  let lastSection: Section | null = null;

  return (
    <div className="fixed inset-0 z-[300] flex items-start justify-center p-0 sm:p-4 sm:pt-[12vh]" onKeyDown={onKeyDown}>
      <motion.div
        className="absolute inset-0 bg-gray-900/40 backdrop-blur-sm"
        initial={reduceMotion ? false : { opacity: 0 }}
        animate={{ opacity: 1 }}
        onClick={onClose}
        aria-hidden
      />
      <motion.div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        aria-label={t('header.search')}
        initial={reduceMotion ? false : { opacity: 0, y: -8, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.16 }}
        className="relative w-full h-full sm:h-auto sm:max-w-xl bg-surface-2 sm:rounded-2xl border border-line shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="flex items-center gap-3 px-4 h-14 border-b border-line shrink-0">
          <Search size={18} className="text-mut shrink-0" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('palette.placeholder')}
            role="combobox"
            aria-expanded="true"
            aria-controls={listId}
            aria-activedescendant={items[active] ? `${listId}-${active}` : undefined}
            aria-autocomplete="list"
            className="flex-1 bg-transparent outline-none text-sm font-bold text-ink placeholder:text-mut/70"
          />
          <button onClick={onClose} className="text-[10px] font-black text-mut px-2 py-1 rounded-md border border-line hover:bg-surface-3">
            Esc
          </button>
        </div>

        <div ref={listRef} id={listId} role="listbox" aria-label={t('palette.results')} className="flex-1 sm:flex-none sm:max-h-[min(60vh,440px)] overflow-y-auto custom-scrollbar p-2">
          {items.length === 0 && (
            <div className="px-4 py-10 text-center">
              <p className="text-sm font-bold text-ink/80">{t('palette.noResults', { q: deferredQuery })}</p>
              <p className="text-xs text-mut mt-1">{t('palette.noResultsHint')}</p>
            </div>
          )}
          {items.map((item, index) => {
            const header = item.section !== lastSection ? item.section : null;
            lastSection = item.section;
            const Icon = item.section === 'Recent' ? History : item.icon;
            const isActive = index === active;
            return (
              <React.Fragment key={`${item.section}:${item.id}`}>
                {header && (
                  <p role="presentation" className="px-3 pt-3 pb-1 text-[10px] font-black text-mut uppercase tracking-widest">{t(`palette.section.${header}`)}</p>
                )}
                <div
                  id={`${listId}-${index}`}
                  data-index={index}
                  role="option"
                  aria-selected={isActive}
                  onMouseMove={() => { if (!isActive) setActive(index); }}
                  onClick={() => choose(item)}
                  className={`flex items-center gap-3 px-3 py-2.5 rounded-xl cursor-pointer ${isActive ? 'bg-wa-teal/10' : ''}`}
                >
                  <span className={`w-8 h-8 shrink-0 rounded-lg flex items-center justify-center ${isActive ? 'bg-wa-teal text-white' : 'bg-surface-3 text-mut'}`}>
                    <Icon size={16} />
                  </span>
                  <span className="flex-1 min-w-0">
                    <span className="block text-sm font-bold text-ink truncate">{item.title}</span>
                    {item.subtitle && <span className="block text-xs text-mut truncate">{item.subtitle}</span>}
                  </span>
                  {isActive && <ArrowRight size={16} className="text-wa-teal shrink-0" />}
                </div>
              </React.Fragment>
            );
          })}
        </div>

        <div className="hidden sm:flex items-center gap-4 px-4 py-2 border-t border-line text-[10px] font-bold text-mut shrink-0">
          <span className="flex items-center gap-1"><kbd className="px-1.5 py-0.5 rounded border border-line">↑</kbd><kbd className="px-1.5 py-0.5 rounded border border-line">↓</kbd> {t('palette.move')}</span>
          <span className="flex items-center gap-1"><kbd className="px-1.5 py-0.5 rounded border border-line"><CornerDownLeft size={10} /></kbd> {t('palette.open')}</span>
          <span className="flex items-center gap-1"><kbd className="px-1.5 py-0.5 rounded border border-line">Esc</kbd> {t('palette.close')}</span>
        </div>
      </motion.div>
    </div>
  );
};

export default CommandPalette;
