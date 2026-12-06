import React, { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { Bell, CheckCheck, MessageSquare, PackageX, Send, Trash2, WifiOff, type LucideIcon } from 'lucide-react';
import {
  AppNotification, NotificationKind, clearNotifications, markAllNotificationsRead, markNotificationRead, useNotifications,
} from '../../services/notifications';
import { useT, type StringKey } from '../../i18n';

const KIND_ICON: Record<NotificationKind, LucideIcon> = {
  message: MessageSquare,
  campaign: Send,
  stock: PackageX,
  connection: WifiOff,
};
const TONE: Record<string, string> = {
  success: 'bg-emerald-500/10 text-emerald-600',
  error: 'bg-rose-500/10 text-rose-600',
  warning: 'bg-amber-500/10 text-amber-600',
  info: 'bg-sky-500/10 text-sky-600',
};

/** "just now", "5 min", "3 h", "2 d" (in the interface language). */
const ago = (at: number, now: number, t: (k: StringKey, v?: Record<string, number>) => string) => {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 45) return t('ago.now');
  const m = Math.round(s / 60);
  if (m < 60) return t('ago.min', { n: m });
  const h = Math.round(m / 60);
  if (h < 24) return t('ago.h', { n: h });
  return t('ago.d', { n: Math.round(h / 24) });
};

interface Props {
  onOpen: (n: AppNotification) => void;
}

const NotificationBell: React.FC<Props> = ({ onOpen }) => {
  const items = useNotifications();
  const unread = items.filter((n) => !n.read).length;
  const reduceMotion = useReducedMotion();
  const { t } = useT();
  const [open, setOpen] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const panelId = useId();
  const panelRef = useRef<HTMLDivElement>(null);
  const buttonRef = useRef<HTMLButtonElement>(null);
  // The panel is drawn on <body> (above overlays such as the minimised campaign pill), placed under the bell
  const [anchor, setAnchor] = useState<React.CSSProperties | null>(null);
  useLayoutEffect(() => {
    if (!open) return;
    const place = () => {
      const r = buttonRef.current?.getBoundingClientRect();
      if (!r) return;
      // Phones: full width with 8 px margins; larger screens: right-aligned under the bell
      setAnchor(window.innerWidth < 640
        ? { top: r.bottom + 8, left: 8, right: 8 }
        : { top: r.bottom + 8, right: Math.max(8, window.innerWidth - r.right) });
    };
    place();
    window.addEventListener('resize', place);
    return () => window.removeEventListener('resize', place);
  }, [open]);

  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    const tick = setInterval(() => setNow(Date.now()), 30000);
    const onDown = (e: MouseEvent) => {
      if (!panelRef.current?.contains(e.target as Node) && !buttonRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') { setOpen(false); buttonRef.current?.focus(); } };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => { clearInterval(tick); document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [open]);

  return (
    <div className="relative">
      <button
        ref={buttonRef}
        onClick={() => setOpen((v) => !v)}
        aria-label={unread ? t('notif.unreadLabel', { n: unread }) : t('notif.title')}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        className="relative w-10 h-10 rounded-xl flex items-center justify-center text-mut hover:text-wa-teal hover:bg-wa-teal/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-wa-teal/50"
      >
        <Bell size={19} />
        <AnimatePresence>
          {unread > 0 && (
            <motion.span
              key={unread}
              initial={reduceMotion ? false : { scale: 0.4 }}
              animate={{ scale: 1 }}
              exit={{ scale: 0 }}
              className="absolute top-1 right-1 min-w-[18px] h-[18px] px-1 rounded-full bg-rose-500 text-white text-[10px] font-black flex items-center justify-center ring-2 ring-surface-2"
            >
              {unread > 99 ? '99+' : unread}
            </motion.span>
          )}
        </AnimatePresence>
      </button>

      {createPortal(
      <AnimatePresence>
        {open && (
          <motion.div
            ref={panelRef}
            style={anchor ?? undefined}
            id={panelId}
            role="dialog"
            aria-label={t('notif.title')}
            initial={reduceMotion ? false : { opacity: 0, scale: 0.97, y: -4 }}
            animate={{ opacity: 1, scale: 1, y: 0 }}
            exit={{ opacity: 0, scale: 0.97, y: -4 }}
            transition={{ duration: 0.14 }}
            className="fixed z-[400] sm:w-96 origin-top-right bg-surface-2 rounded-2xl border border-line shadow-2xl flex flex-col max-h-[70vh] overflow-hidden"
          >
            <div className="flex items-center justify-between gap-2 px-4 py-3 border-b border-line shrink-0">
              <p className="text-sm font-black text-ink">{t('notif.title')} {unread > 0 && <span className="text-wa-teal">· {t('notif.new', { n: unread })}</span>}</p>
              <div className="flex items-center gap-1">
                <button
                  onClick={markAllNotificationsRead}
                  disabled={!unread}
                  title={t('notif.markAll')}
                  aria-label={t('notif.markAll')}
                  className="p-2 rounded-lg text-mut hover:text-wa-teal hover:bg-surface-3 disabled:opacity-30 disabled:pointer-events-none"
                >
                  <CheckCheck size={16} />
                </button>
                <button
                  onClick={clearNotifications}
                  disabled={!items.length}
                  title={t('notif.clear')}
                  aria-label={t('notif.clear')}
                  className="p-2 rounded-lg text-mut hover:text-rose-600 hover:bg-surface-3 disabled:opacity-30 disabled:pointer-events-none"
                >
                  <Trash2 size={16} />
                </button>
              </div>
            </div>

            <div className="overflow-y-auto custom-scrollbar p-1.5">
              {items.length === 0 ? (
                <div className="px-6 py-12 text-center">
                  <div className="w-12 h-12 mx-auto mb-3 rounded-2xl bg-surface-3 text-mut flex items-center justify-center"><Bell size={20} /></div>
                  <p className="text-sm font-bold text-ink/80">{t('notif.emptyTitle')}</p>
                  <p className="text-xs text-mut mt-1">{t('notif.emptyBody')}</p>
                </div>
              ) : items.map((n) => {
                const Icon = KIND_ICON[n.kind] || Bell;
                return (
                  <button
                    key={n.id}
                    onClick={() => { markNotificationRead(n.id); setOpen(false); onOpen(n); }}
                    className={`w-full flex items-start gap-3 px-3 py-2.5 rounded-xl text-left hover:bg-surface-3 focus:bg-surface-3 outline-none ${n.read ? '' : 'bg-wa-teal/5'}`}
                  >
                    <span className={`w-9 h-9 shrink-0 rounded-xl flex items-center justify-center ${TONE[n.tone || 'info']}`}><Icon size={16} /></span>
                    <span className="flex-1 min-w-0">
                      <span className="flex items-center gap-2">
                        <span className={`text-sm truncate ${n.read ? 'font-bold text-ink/80' : 'font-black text-ink'}`}>{n.title}</span>
                        {(n.count || 0) > 1 && <span className="shrink-0 px-1.5 rounded-md bg-wa-teal/10 text-wa-teal text-[10px] font-black">{n.count}</span>}
                      </span>
                      {n.body && <span className="block text-xs text-mut truncate">{n.body}</span>}
                      <span className="block text-[10px] font-bold text-mut/80 mt-0.5">{ago(n.at, now, t)}</span>
                    </span>
                    {!n.read && <span aria-label={t('notif.unread')} className="mt-1.5 w-2 h-2 shrink-0 rounded-full bg-wa-teal" />}
                  </button>
                );
              })}
            </div>
          </motion.div>
        )}
      </AnimatePresence>,
      document.body,
      )}
    </div>
  );
};

export default NotificationBell;
