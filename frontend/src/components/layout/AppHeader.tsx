import React, { useEffect, useId, useRef, useState } from 'react';
import { AnimatePresence, motion, useReducedMotion } from 'framer-motion';
import { Check, ChevronDown, Keyboard, Languages, LogOut, Maximize2, Menu, Minimize2, Search, Settings, Wifi, WifiOff } from 'lucide-react';
import { AppTab, AuthUser } from '../../types';
import { TAB_META } from './tabMeta';
import NotificationBell from './NotificationBell';
import { CampaignRing, NextCampaignChip, type LiveRun, type NextRun } from './LiveCampaignStatus';
import type { AppNotification } from '../../services/notifications';
import TopLoadingBar from './TopLoadingBar';
import { LANGS, useT } from '../../i18n';

interface AppHeaderProps {
  activeTab: AppTab;
  user: AuthUser | null;
  isConnected: boolean;
  /** True once the page below has scrolled: the header then shows a shadow. */
  scrolled: boolean;
  isSidebarOpen: boolean;
  onToggleSidebar: () => void;
  /** Undefined when the user may not open these pages. */
  onOpenSettings?: () => void;
  onOpenConnect?: () => void;
  onLogout: () => void;
  /** Opens the command palette (Ctrl/Cmd + K). */
  onOpenSearch: () => void;
  /** A campaign that is sending now (progress ring), and what opens its progress dialog. */
  liveRun?: LiveRun | null;
  onOpenRun?: () => void;
  /** The next scheduled campaign (chip shows when it starts within the hour). */
  nextRun?: NextRun | null;
  onOpenCampaigns?: () => void;
  onOpenNotification: (n: AppNotification) => void;
  /** Opens the keyboard shortcuts sheet ("?"). */
  onOpenShortcuts: () => void;
}

const initialsOf = (name?: string, email?: string) => {
  const src = (name || email || '?').trim();
  const parts = src.split(/\s+/).filter(Boolean);
  return ((parts[0]?.[0] || '?') + (parts.length > 1 ? parts[parts.length - 1][0] : '')).toUpperCase();
};

const ROLE_TONE: Record<string, string> = {
  superadmin: 'bg-purple-500/10 text-purple-600 border-purple-500/20',
  admin: 'bg-sky-500/10 text-sky-600 border-sky-500/20',
  manager: 'bg-emerald-500/10 text-emerald-600 border-emerald-500/20',
};

/** Local time, refreshed each minute (shown on wide screens). */
const useClock = () => {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => {
    let interval: ReturnType<typeof setInterval> | undefined;
    // Align to the next minute, then tick each minute
    const first = setTimeout(() => {
      setNow(new Date());
      interval = setInterval(() => setNow(new Date()), 60000);
    }, 60000 - (Date.now() % 60000));
    return () => { clearTimeout(first); if (interval) clearInterval(interval); };
  }, []);
  return now;
};

const AppHeader: React.FC<AppHeaderProps> = ({
  activeTab, user, isConnected, scrolled, isSidebarOpen, onToggleSidebar, onOpenSettings, onOpenConnect, onLogout, onOpenSearch,
  liveRun, onOpenRun, nextRun, onOpenCampaigns, onOpenNotification, onOpenShortcuts,
}) => {
  const { t, tab, lang, setLang } = useT();
  const isMac = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);
  const reduceMotion = useReducedMotion();
  const pageTab = TAB_META[activeTab] ? activeTab : AppTab.DASHBOARD;
  const PageIcon = TAB_META[pageTab].icon;
  const page = tab(pageTab);
  const now = useClock();

  // Profile menu
  const [menuOpen, setMenuOpen] = useState(false);
  const [confirmLogout, setConfirmLogout] = useState(false);
  const menuId = useId();
  const menuRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!menuOpen) { setConfirmLogout(false); return; }
    const onDown = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node) && !triggerRef.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') { setMenuOpen(false); triggerRef.current?.focus(); }
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        const items = Array.from(menuRef.current?.querySelectorAll<HTMLElement>('[role="menuitem"], [role="menuitemradio"]') ?? []);
        if (!items.length) return;
        e.preventDefault();
        const i = items.indexOf(document.activeElement as HTMLElement);
        const next = e.key === 'ArrowDown' ? (i + 1) % items.length : (i - 1 + items.length) % items.length;
        items[next].focus();
      }
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    // Focus the first item for keyboard users
    requestAnimationFrame(() => menuRef.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus());
    return () => { document.removeEventListener('mousedown', onDown); document.removeEventListener('keydown', onKey); };
  }, [menuOpen]);

  // Full screen (kiosk / big-screen use)
  const [isFullscreen, setIsFullscreen] = useState(() => typeof document !== 'undefined' && !!document.fullscreenElement);
  useEffect(() => {
    const onChange = () => setIsFullscreen(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  const canFullscreen = typeof document !== 'undefined' && !!document.documentElement.requestFullscreen;
  const toggleFullscreen = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    else void document.documentElement.requestFullscreen().catch(() => { /* blocked by the browser */ });
  };

  const fade = reduceMotion
    ? { initial: false, animate: { opacity: 1 }, exit: { opacity: 0 } }
    : { initial: { opacity: 0, y: 6 }, animate: { opacity: 1, y: 0 }, exit: { opacity: 0, y: -6 } };

  const role = user?.role || 'staff';
  const locale = lang === 'bn' ? 'bn-BD' : undefined;
  const iconBtn = 'w-10 h-10 rounded-xl flex items-center justify-center text-mut hover:text-wa-teal hover:bg-wa-teal/10 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-wa-teal/50';

  return (
    <header
      className={`relative z-20 h-14 sm:h-16 shrink-0 flex items-center justify-between gap-3 px-3 sm:px-5 bg-surface-2/75 backdrop-blur-xl border-b border-line transition-shadow duration-300 ${scrolled ? 'shadow-[0_6px_24px_-12px_rgba(17,27,33,0.25)]' : ''}`}
    >
      <TopLoadingBar label={t('header.loading')} />

      {/* Brand accent line */}
      <div aria-hidden className="pointer-events-none absolute inset-x-0 top-0 h-[2px] bg-gradient-to-r from-wa-teal via-emerald-400 to-sky-400 opacity-80" />

      {/* Left: menu + page title */}
      <div className="flex items-center gap-2 sm:gap-3 min-w-0">
        <button
          onClick={onToggleSidebar}
          aria-label={isSidebarOpen ? t('header.menu.collapse') : t('header.menu.expand')}
          aria-expanded={isSidebarOpen}
          className={iconBtn}
        >
          <Menu size={20} />
        </button>

        <AnimatePresence mode="wait" initial={false}>
          <motion.div key={`${activeTab}:${lang}`} {...fade} transition={{ duration: 0.18 }} className="flex items-center gap-3 min-w-0">
            <span className="hidden sm:flex w-9 h-9 shrink-0 rounded-xl bg-gradient-to-br from-wa-teal to-emerald-500 text-white items-center justify-center shadow-md shadow-wa-teal/25">
              <PageIcon size={18} />
            </span>
            <div className="min-w-0">
              <nav aria-label={t('header.breadcrumb')} className={`hidden sm:flex items-center gap-1.5 text-[10px] font-bold text-mut leading-none min-w-0 ${lang === 'bn' ? '' : 'uppercase tracking-widest'}`}>
                <span className="shrink-0 whitespace-nowrap">{user?.businessName || 'WA-Auto'}</span>
                <span aria-hidden className="text-mut/50">/</span>
                <span className="truncate text-wa-teal">{page.hint}</span>
              </nav>
              <h1 className="text-base sm:text-lg font-black text-ink truncate leading-tight sm:mt-1">{page.label}</h1>
            </div>
          </motion.div>
        </AnimatePresence>
      </div>

      {/* Centre: search / jump (command palette) */}
      <button
        onClick={onOpenSearch}
        aria-label={t('header.search')}
        aria-keyshortcuts={isMac ? 'Meta+K' : 'Control+K'}
        className="hidden md:flex flex-1 max-w-md mx-auto items-center gap-3 h-10 px-3.5 rounded-xl bg-surface-3/70 border border-line text-mut hover:border-wa-teal/40 hover:text-ink/80 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-wa-teal/50"
      >
        <Search size={16} className="shrink-0" />
        <span className="flex-1 text-left text-sm font-bold truncate">{t('header.searchPlaceholder')}</span>
        <kbd className="shrink-0 px-1.5 py-0.5 rounded-md border border-line bg-surface-2 text-[10px] font-black">{isMac ? '⌘' : 'Ctrl'} K</kbd>
      </button>

      {/* Right: status, tools, profile */}
      <div className="flex items-center gap-1.5 sm:gap-2 shrink-0">
        <button onClick={onOpenSearch} aria-label={t('header.search')} className={`${iconBtn} md:hidden`}>
          <Search size={18} />
        </button>
        {liveRun && onOpenRun && <CampaignRing run={liveRun} onOpen={onOpenRun} />}
        {!liveRun && onOpenCampaigns && <NextCampaignChip next={nextRun ?? null} onOpen={onOpenCampaigns} />}

        <button
          onClick={onOpenConnect}
          disabled={!onOpenConnect}
          title={isConnected ? t('header.wa.connectedTitle') : t('header.wa.offlineTitle')}
          aria-label={isConnected ? t('header.wa.connectedLabel') : t('header.wa.offlineLabel')}
          className={`flex items-center gap-2 h-9 px-2.5 sm:px-3 rounded-full border text-[11px] font-black transition-colors disabled:cursor-default ${isConnected
            ? 'bg-emerald-500/10 border-emerald-500/25 text-emerald-600 hover:bg-emerald-500/15'
            : 'bg-rose-500/10 border-rose-500/25 text-rose-600 hover:bg-rose-500/15'}`}
        >
          <span className="relative flex w-2.5 h-2.5">
            {!reduceMotion && (
              <span className={`absolute inline-flex h-full w-full rounded-full opacity-60 animate-ping ${isConnected ? 'bg-emerald-400' : 'bg-rose-400'}`} />
            )}
            <span className={`relative inline-flex w-2.5 h-2.5 rounded-full ${isConnected ? 'bg-emerald-500' : 'bg-rose-500'}`} />
          </span>
          <span className="hidden md:inline">{isConnected ? t('header.wa.connected') : t('header.wa.offline')}</span>
          {isConnected ? <Wifi size={14} className="md:hidden" /> : <WifiOff size={14} className="md:hidden" />}
        </button>

        <div className="hidden xl:flex flex-col items-end px-2 leading-tight" aria-label={t('header.time')}>
          <span className="text-sm font-black text-ink tabular-nums">
            {now.toLocaleTimeString(locale, { hour: '2-digit', minute: '2-digit' })}
          </span>
          <span className="text-[10px] font-bold text-mut">
            {now.toLocaleDateString(locale, { weekday: 'short', day: 'numeric', month: 'short' })}
          </span>
        </div>

        {canFullscreen && (
          <button onClick={toggleFullscreen} aria-label={isFullscreen ? t('header.exitFullscreen') : t('header.fullscreen')} title={isFullscreen ? t('header.exitFullscreen') : t('header.fullscreen')} className={`${iconBtn} hidden lg:flex`}>
            {isFullscreen ? <Minimize2 size={18} /> : <Maximize2 size={18} />}
          </button>
        )}

        <NotificationBell onOpen={onOpenNotification} />

        {/* Profile menu */}
        <div className="relative">
          <button
            ref={triggerRef}
            onClick={() => setMenuOpen((v) => !v)}
            aria-haspopup="menu"
            aria-expanded={menuOpen}
            aria-controls={menuOpen ? menuId : undefined}
            className="flex items-center gap-2 h-10 pl-1 pr-1 sm:pr-2 rounded-xl hover:bg-surface-3 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-wa-teal/50"
          >
            {user?.avatarUrl ? (
              <img src={user.avatarUrl} alt="" className="w-8 h-8 rounded-lg object-cover" />
            ) : (
              <span className="w-8 h-8 rounded-lg bg-gradient-to-br from-indigo-500 to-wa-teal text-white text-xs font-black flex items-center justify-center">
                {initialsOf(user?.name, user?.email)}
              </span>
            )}
            <span className="hidden md:flex flex-col items-start leading-tight max-w-[160px]">
              <span className="text-sm font-black text-ink truncate max-w-full">{user?.name || t('header.user')}</span>
              <span className="text-[10px] font-bold text-mut uppercase tracking-widest">{role}</span>
            </span>
            <ChevronDown size={14} className={`hidden sm:block text-mut transition-transform ${menuOpen ? 'rotate-180' : ''}`} />
          </button>

          <AnimatePresence>
            {menuOpen && (
              <motion.div
                ref={menuRef}
                id={menuId}
                role="menu"
                aria-label={t('header.account')}
                initial={reduceMotion ? false : { opacity: 0, scale: 0.96, y: -4 }}
                animate={{ opacity: 1, scale: 1, y: 0 }}
                exit={{ opacity: 0, scale: 0.96, y: -4 }}
                transition={{ duration: 0.14 }}
                className="absolute right-0 top-full mt-2 w-64 origin-top-right bg-surface-2 rounded-2xl border border-line shadow-2xl p-2"
              >
                <div className="px-3 py-2.5 mb-1 border-b border-line">
                  <p className="text-sm font-black text-ink truncate">{user?.name || t('header.user')}</p>
                  <p className="text-xs text-mut truncate">{user?.email}</p>
                  <span className={`inline-block mt-2 px-2 py-0.5 rounded-md border text-[10px] font-black uppercase tracking-widest ${ROLE_TONE[role] || 'bg-surface-3 text-mut border-line'}`}>{role}</span>
                </div>

                {onOpenSettings && (
                  <button
                    role="menuitem"
                    onClick={() => { setMenuOpen(false); onOpenSettings(); }}
                    className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-bold text-ink/80 hover:bg-surface-3 focus:bg-surface-3 outline-none"
                  >
                    <Settings size={16} className="text-mut" /> {t('header.settings')}
                  </button>
                )}

                <button
                  role="menuitem"
                  onClick={() => { setMenuOpen(false); onOpenShortcuts(); }}
                  className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-bold text-ink/80 hover:bg-surface-3 focus:bg-surface-3 outline-none"
                >
                  <Keyboard size={16} className="text-mut" />
                  <span className="flex-1 text-left">{t('header.shortcuts')}</span>
                  <kbd className="px-1.5 py-0.5 rounded-md border border-line bg-surface-3 text-[10px] font-black text-mut">?</kbd>
                </button>

                <div className="px-3 pt-2 pb-1 mt-1 border-t border-line" role="group" aria-label={t('header.language')}>
                  <p className="flex items-center gap-2 text-[10px] font-black text-mut uppercase tracking-widest mb-1.5">
                    <Languages size={12} /> {t('header.language')}
                  </p>
                  <div className="grid grid-cols-2 gap-1.5">
                    {LANGS.map((l) => (
                      <button
                        key={l.id}
                        role="menuitemradio"
                        aria-checked={lang === l.id}
                        lang={l.id}
                        onClick={() => setLang(l.id)}
                        className={`flex items-center justify-center gap-1.5 py-1.5 rounded-lg border text-xs font-black outline-none focus-visible:ring-2 focus-visible:ring-wa-teal/40 ${lang === l.id
                          ? 'bg-wa-teal/10 border-wa-teal/30 text-wa-teal'
                          : 'border-line text-mut hover:bg-surface-3'}`}
                      >
                        {lang === l.id && <Check size={12} />} {l.label}
                      </button>
                    ))}
                  </div>
                </div>

                {!confirmLogout ? (
                  <button
                    role="menuitem"
                    onClick={() => setConfirmLogout(true)}
                    className="w-full flex items-center gap-3 px-3 py-2.5 rounded-xl text-sm font-bold text-rose-600 hover:bg-rose-500/10 focus:bg-rose-500/10 outline-none"
                  >
                    <LogOut size={16} /> {t('header.logout')}
                  </button>
                ) : (
                  <div className="px-3 py-2.5 rounded-xl bg-rose-500/5 border border-rose-500/20">
                    <p className="text-xs font-bold text-ink/80 mb-2">{t('header.logoutConfirm')}</p>
                    <div className="flex gap-2">
                      <button
                        role="menuitem"
                        autoFocus
                        onClick={() => setConfirmLogout(false)}
                        className="flex-1 py-1.5 rounded-lg text-xs font-black text-mut hover:bg-surface-3 outline-none focus-visible:ring-2 focus-visible:ring-wa-teal/40"
                      >
                        {t('common.cancel')}
                      </button>
                      <button
                        role="menuitem"
                        onClick={() => { setMenuOpen(false); onLogout(); }}
                        className="flex-1 py-1.5 rounded-lg text-xs font-black text-white bg-rose-500 hover:bg-rose-600 outline-none focus-visible:ring-2 focus-visible:ring-rose-400"
                      >
                        {t('header.logout')}
                      </button>
                    </div>
                  </div>
                )}
              </motion.div>
            )}
          </AnimatePresence>
        </div>
      </div>
    </header>
  );
};

export default React.memo(AppHeader);
