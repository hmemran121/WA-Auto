import React, { useEffect, useRef } from 'react';
import { motion, useReducedMotion } from 'framer-motion';
import { Keyboard, X } from 'lucide-react';
import { useT, type StringKey } from '../../i18n';

/** Every shortcut the app actually handles (keep in step with App.tsx, AppHeader and CommandPalette). */
const GROUPS: { title: StringKey; rows: { keys: string[]; text: StringKey }[] }[] = [
  {
    title: 'keys.group.global',
    rows: [
      { keys: ['Mod', 'K'], text: 'keys.palette' },
      { keys: ['?'], text: 'keys.help' },
    ],
  },
  {
    title: 'keys.group.palette',
    rows: [
      { keys: ['↑', '↓'], text: 'keys.move' },
      { keys: ['Home', 'End'], text: 'keys.firstLast' },
      { keys: ['Enter'], text: 'keys.open' },
    ],
  },
  {
    title: 'keys.group.menus',
    rows: [
      { keys: ['↑', '↓'], text: 'keys.menuMove' },
      { keys: ['Esc'], text: 'keys.esc' },
    ],
  },
];

/** The keyboard shortcuts sheet (opened with "?" or from the profile menu / command palette). */
const ShortcutsSheet: React.FC<{ onClose: () => void }> = ({ onClose }) => {
  const { t } = useT();
  const reduceMotion = useReducedMotion();
  const closeRef = useRef<HTMLButtonElement>(null);
  const dialogRef = useRef<HTMLDivElement>(null);
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

  useEffect(() => {
    const before = document.activeElement as HTMLElement | null;
    closeRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { e.preventDefault(); onClose(); }
      // Focus stays inside the sheet (its only control is the close button)
      if (e.key === 'Tab') { e.preventDefault(); closeRef.current?.focus(); }
    };
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('keydown', onKey); before?.focus?.(); };
  }, [onClose]);

  const keyLabel = (k: string) => (k === 'Mod' ? (isMac ? '⌘' : 'Ctrl') : k);

  return (
    <div className="fixed inset-0 z-[300] flex items-center justify-center p-4">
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
        aria-labelledby="shortcuts-title"
        initial={reduceMotion ? false : { opacity: 0, y: 8, scale: 0.98 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ duration: 0.16 }}
        className="relative w-full max-w-lg max-h-[85vh] bg-surface-2 rounded-2xl border border-line shadow-2xl flex flex-col overflow-hidden"
      >
        <div className="flex items-center gap-3 px-5 h-14 border-b border-line shrink-0">
          <span className="w-8 h-8 rounded-lg bg-wa-teal/10 text-wa-teal flex items-center justify-center"><Keyboard size={16} /></span>
          <h2 id="shortcuts-title" className="flex-1 text-base font-black text-ink">{t('keys.title')}</h2>
          <button
            ref={closeRef}
            onClick={onClose}
            aria-label={t('common.close')}
            className="w-9 h-9 rounded-lg flex items-center justify-center text-mut hover:text-ink hover:bg-surface-3 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-wa-teal/50"
          >
            <X size={18} />
          </button>
        </div>
        <div className="overflow-y-auto custom-scrollbar px-5 py-4 space-y-5">
          {GROUPS.map((g) => (
            <section key={g.title}>
              <h3 className="text-[10px] font-black text-mut uppercase tracking-widest mb-2">{t(g.title)}</h3>
              <dl className="divide-y divide-line rounded-xl border border-line">
                {g.rows.map((r) => (
                  <div key={r.text + r.keys.join()} className="flex items-center justify-between gap-4 px-3 py-2.5">
                    <dt className="text-sm font-bold text-ink/80">{t(r.text)}</dt>
                    <dd className="flex items-center gap-1 shrink-0">
                      {r.keys.map((k) => (
                        <kbd key={k} className="min-w-[28px] text-center px-1.5 py-0.5 rounded-md border border-line bg-surface-3 text-[11px] font-black text-ink">{keyLabel(k)}</kbd>
                      ))}
                    </dd>
                  </div>
                ))}
              </dl>
            </section>
          ))}
          <p className="text-xs text-mut">{t('keys.hint')}</p>
        </div>
      </motion.div>
    </div>
  );
};

export default ShortcutsSheet;
