
import React, { useState, useEffect, useRef, useCallback, Suspense } from 'react';
import {
  LayoutDashboard,
  QrCode,
  Users,
  Send,
  History,
  Settings,
  MessageSquare,
  FileText,
  BarChart3,
  BrainCircuit,
  Zap,
  PackageCheck,
  ShoppingCart
} from 'lucide-react';

import { AppTab, Contact, MessageLog, Group } from './types';
import DashboardView from './components/DashboardView';
const ConnectView = React.lazy(() => import('./components/ConnectView'));
const ContactsView = React.lazy(() => import('./components/ContactsView'));
const CampaignView = React.lazy(() => import('./components/CampaignView'));
const HistoryView = React.lazy(() => import('./components/HistoryView'));
const ChatBox = React.lazy(() => import('./components/ChatBox'));
const TemplatesView = React.lazy(() => import('./components/TemplatesView'));
const AnalyticsView = React.lazy(() => import('./components/AnalyticsView'));
import ProcessModal from './components/ProcessModal';
import { ModalProvider } from './components/ModalProvider';
const SettingsView = React.lazy(() => import('./components/SettingsView'));
const AIBrainView = React.lazy(() => import('./components/AIBrainView'));
const PurchaseView = React.lazy(() => import('./components/PurchaseView'));
const IntelligenceHubView = React.lazy(() => import('./components/IntelligenceHubView'));
const AIFailoverView = React.lazy(() => import('./components/AIFailoverView'));
const OMSView = React.lazy(() => import('./components/OMSView'));
const SuppliersView = React.lazy(() => import('./components/SuppliersView'));
const FinanceView = React.lazy(() => import('./components/FinanceView'));
import { ShieldCheck, Truck, Wallet, Crown, Fish, Store } from 'lucide-react';

import { useAuth } from './context/AuthContext';
import { canSeeTab } from './navPermissions';
import LoginView from './components/LoginView';
const SuperAdminView = React.lazy(() => import('./components/SuperAdminView'));
const FishBusinessView = React.lazy(() => import('./components/FishBusinessView'));
const PluginsMarketplaceView = React.lazy(() => import('./components/PluginsMarketplaceView'));
import AppHeader from './components/layout/AppHeader';
import { pushNotification, setNotificationOwner, type AppNotification } from './services/notifications';
const CommandPalette = React.lazy(() => import('./components/layout/CommandPalette'));
const ShortcutsSheet = React.lazy(() => import('./components/layout/ShortcutsSheet'));

/** Pages laid out to fill the window, with one scroll area of their own (no page scroll on large screens). */
const FULL_HEIGHT_TABS: AppTab[] = [AppTab.CONTACTS, AppTab.MESSAGES, AppTab.AIBRAIN];
import { usePlugins } from './context/PluginContext';

import { io, Socket } from 'socket.io-client';
import { motion, AnimatePresence } from 'framer-motion';

import { useAppData } from './hooks/useAppData';
import { useSocketHandlers } from './hooks/useSocketHandlers';
import ScheduledCountdownManager from './components/campaign/ScheduledCountdownManager';
import { ScheduledCampaign } from './components/campaign/types';
import ResumeConfirmModal from './components/campaign/ResumeConfirmModal';
import { apiFetch } from './services/apiClient';

interface ProcessState {
  id?: string;
  isOpen: boolean;
  title: string;
  current: number;
  total: number;
  sentCount: number;
  failCount: number;
  messagePreview?: string;
  status: 'processing' | 'completed' | 'failed';
  logs: { id: string; message: string; type: 'info' | 'success' | 'warning' | 'error'; timestamp: string }[];
  recipients?: { name: string; phone: string; status: string; timestamp: string }[];
  antiBan?: {
    quota?: { sent: number; limit: number; enabled: boolean };
    batch?: { enabled: boolean; batchSize: number; current?: number };
    jitter?: { enabled: boolean; min: number; max: number };
    windows?: { enabled: boolean };
    batchProgress?: { current: number; total: number };
  };
  statusDetail?: string;
  breakEndsAt?: number;
  resumeAt?: number;
  etaAt?: number | null;
  speed?: number;
  queuePosition?: number;
  recipientCount?: number;
  executionState?: 'paused' | 'running' | 'cancelled';
  /** Why the server paused it by itself (F7), e.g. WhatsApp not connected; null when paused by the user. */
  pauseReason?: string | null;
  campaignId?: number;
  source?: string;
}

/**
 * Everything that loads data lives here and is mounted only for a signed-in user (keyed by user id),
 * so nothing is fetched before login and a different user always starts with fresh data.
 */
const AuthenticatedApp: React.FC = () => {
  const { isAuthenticated, isLoading, user, logout, can } = useAuth();
  const { isPluginActive } = usePlugins();
  const [activeTab, setActiveTab] = useState<AppTab>(AppTab.DASHBOARD);
  // Header shadow once the page has scrolled (reset on page change)
  const [contentScrolled, setContentScrolled] = useState(false);
  useEffect(() => { setContentScrolled(false); }, [activeTab]);
  const canSee = useCallback((tab: AppTab) => canSeeTab(tab, can, user?.role), [can, user?.role]);

  // Command palette (Ctrl/Cmd + K, or the search button in the header) and the shortcuts sheet ("?")
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [shortcutsOpen, setShortcutsOpen] = useState(false);
  useEffect(() => {
    const isTyping = (el: EventTarget | null) => {
      const node = el as HTMLElement | null;
      return !!node && (node.isContentEditable || ['INPUT', 'TEXTAREA', 'SELECT'].includes(node.tagName));
    };
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setShortcutsOpen(false);
        setPaletteOpen((v) => !v);
      } else if (e.key === '?' && !e.ctrlKey && !e.metaKey && !e.altKey && !isTyping(e.target)) {
        e.preventDefault();
        setPaletteOpen(false);
        setShortcutsOpen((v) => !v);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const closePalette = useCallback(() => setPaletteOpen(false), []);
  const openShortcuts = useCallback(() => { setPaletteOpen(false); setShortcutsOpen(true); }, []);
  const closeShortcuts = useCallback(() => setShortcutsOpen(false), []);
  const goToTab = useCallback((tab: AppTab) => setActiveTab(tab), []);

  // Never stay on a section this user may not use (e.g. navigated there from another screen)
  useEffect(() => {
    if (!canSeeTab(activeTab, can, user?.role)) setActiveTab(AppTab.DASHBOARD);
  }, [activeTab, can, user?.role]);

  useEffect(() => {
    if (activeTab === AppTab.FISH_BUSINESS && !isPluginActive('fish-business')) {
      setActiveTab(AppTab.PLUGINS);
    }
  }, [activeTab, isPluginActive]);
  // Phones: the navigation is a drawer over the page (closed by default) instead of a column
  const mobileQuery = '(max-width: 767px)';
  const [isMobile, setIsMobile] = useState(() => typeof window !== 'undefined' && window.matchMedia(mobileQuery).matches);
  const [isSidebarOpen, setIsSidebarOpen] = useState(() => !(typeof window !== 'undefined' && window.matchMedia(mobileQuery).matches));
  useEffect(() => {
    const mq = window.matchMedia(mobileQuery);
    const onChange = () => { setIsMobile(mq.matches); setIsSidebarOpen(!mq.matches); };
    mq.addEventListener('change', onChange);
    return () => mq.removeEventListener('change', onChange);
  }, []);
  const [backOrderCount, setBackOrderCount] = useState(0);
  const [preSelectedProcurement, setPreSelectedProcurement] = useState<any>(null);

  const checkBackOrders = useRef(async () => {
    try {
      const res = await apiFetch('/api/ai-brain/products?limit=1000');
      const data = await res.json();
      if (data.success) {
        const count = data.products.filter((p: any) => p.stock_quantity < 0).length;
        setBackOrderCount(count);
      }
    } catch (e) { }
  }).current;

  useEffect(() => {
    checkBackOrders();
    const timer = setInterval(checkBackOrders, 30000); // Check every 30s
    return () => clearInterval(timer);
  }, [checkBackOrders]);

  const {
    contacts, setContacts,
    groups, setGroups,
    messageLogs, setMessageLogs,
    scheduledCampaigns, setScheduledCampaigns,
    fetchScheduled,
    isConnected, setIsConnected,
    socket,
    selectedChat, setSelectedChat
  } = useAppData();

  const [processState, setProcessState] = useState<ProcessState>({
    isOpen: false,
    title: '',
    current: 0,
    total: 0,
    sentCount: 0,
    failCount: 0,
    status: 'processing',
    logs: [],
    recipients: []
  });

  const [campaignExecution, setCampaignExecution] = useState<any>(null);

  const [resumeModal, setResumeModal] = useState<{ isOpen: boolean; campaignId: number | null; campaignName: string }>({
    isOpen: false,
    campaignId: null,
    campaignName: ''
  });

  // Global procurement logging listener
  useEffect(() => {
    if (!socket) return;
    socket.on('procurement_log', (msg: string) => {
      console.log('%c' + msg, 'color: #8b5cf6; font-weight: bold; background: #f5f3ff; padding: 2px 5px; border-radius: 4px;');
    });
    return () => { socket.off('procurement_log'); };
  }, [socket]);

  const lastIncomingRef = useRef<{ sig: string; at: number } | null>(null);
  const [incomingToast, setIncomingToast] = useState<{ name: string; number: string; text: string; time: string } | null>(null);

  useEffect(() => {
    if (incomingToast) {
      const timer = setTimeout(() => setIncomingToast(null), 4000);
      return () => clearTimeout(timer);
    }
  }, [incomingToast]);

  // Hook for socket event handlers
  useSocketHandlers({
    socket,
    contacts,
    setMessageLogs,
    setContacts,
    setScheduledCampaigns,
    fetchScheduled,
    setProcessState,
    setIsConnected,
    onNewIncomingMessage: (msg) => {
      setIncomingToast({ ...msg, time: new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) });
      // The socket handler calls this from inside a state updater, which React may run twice: ignore an
      // identical message seen in the last 1.5 s
      const sig = `${msg.number}|${msg.text}`;
      const nowMs = Date.now();
      if (lastIncomingRef.current && lastIncomingRef.current.sig === sig && nowMs - lastIncomingRef.current.at < 1500) return;
      lastIncomingRef.current = { sig, at: nowMs };
      // No bell entry for the chat that is open on screen
      const view = viewRef.current;
      if (view.tab === AppTab.MESSAGES && view.chat && String(view.chat).replace(/\D/g, '') === String(msg.number).replace(/\D/g, '')) return;
      pushNotification({ kind: 'message', tone: 'info', key: `chat:${msg.number}`, title: msg.name || msg.number, body: msg.text, target: { chat: String(msg.number) } });
    }
  });

  const handlePauseCampaign = async (id: any) => {
    try {
      // Use unified process pause for all types
      const endpoint = `/api/processes/${id}/pause`;

      const res = await apiFetch(endpoint, { method: 'PATCH' });
      const data = await res.json();
      if (data.success) fetchScheduled();
      else console.error('Pause failed', data.error);
    } catch (err) { console.error('Pause error', err); }
  };

  const handleResumeCampaign = async (id: any, additionalMinutes: number = 0) => {
    const isScheduled = !isNaN(Number(id));
    const campaign = isScheduled ? scheduledCampaigns.find(c => String(c.id) === String(id)) : undefined;
    const isWaitingPaused = campaign?.status === 'paused';

    // If we're calling this from the initial "Resume" button click without confirming minutes,
    // and the campaign is currently paused, we should show the modal first (only for scheduled).
    if (isWaitingPaused && resumeModal.campaignId !== id && additionalMinutes === 0) {
      setResumeModal({ isOpen: true, campaignId: id, campaignName: campaign!.name });
      return;
    }

    try {
      // F1 (2026-12-09): a paused waiting campaign always goes to the scheduled route, which moves its start by
      // the pause length (+ extra minutes), as the dialog says. "None" used to go to the general route and the
      // start did not move. Running and instant campaigns use the general route.
      const endpoint = isWaitingPaused
        ? `/api/campaigns/scheduled/${id}/resume`
        : `/api/processes/${id}/resume`;

      const res = await apiFetch(endpoint, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ additional_minutes: additionalMinutes })
      });
      const data = await res.json();
      if (data.success) {
        fetchScheduled();
        setResumeModal({ isOpen: false, campaignId: null, campaignName: '' });
      } else {
        console.error('Resume failed', data.error);
      }
    } catch (err) { console.error('Resume error', err); }
  };

  const handleCancelCampaign = async (id: any) => {
    try {
      // Use unified process cancel
      const endpoint = `/api/processes/${id}/cancel`;
      const res = await apiFetch(endpoint, { method: 'PATCH' });
      const data = await res.json();
      if (data.success) fetchScheduled();
      else console.error('Cancel failed', data.error);
    } catch (err) { console.error('Cancel error', err); }
  };

  // Progress dialog actions: they throw on failure so the dialog can show what went wrong.
  const processAction = async (action: 'cancel' | 'pause' | 'resume') => {
    // scheduled campaigns have a numeric campaignId, instant runs a string id
    const id = processState.campaignId ?? processState.id;
    if (id === undefined || id === null || id === '') throw new Error('No running job');
    const res = await apiFetch(`/api/processes/${id}/${action}`, { method: 'PATCH' });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.success === false) throw new Error(data.error || `Could not ${action}`);
    if (processState.source === 'scheduled_campaign') fetchScheduled();
  };
  const handleStopProcess = () => processAction('cancel');
  const handlePauseProcess = () => processAction('pause');
  // A running campaign resumes at once (the "add minutes" dialog is only for campaigns that have not started)
  const handleResumeProcess = () => processAction('resume');

  const toggleSidebar = () => setIsSidebarOpen(!isSidebarOpen);
  const openChatFromPalette = useCallback((number: string) => {
    setActiveTab(AppTab.MESSAGES);
    setSelectedChat(number);
  }, [setSelectedChat]);

  // ---- Header live status + notifications (docs/plan/HEADER.md phase 3) ----
  useEffect(() => { setNotificationOwner(user?.id ?? null); }, [user?.id]);
  // Socket handlers keep their first callback, so they read the current page/chat from refs
  const viewRef = useRef({ tab: activeTab, chat: selectedChat as string | null });
  viewRef.current = { tab: activeTab, chat: selectedChat };

  const openNotification = useCallback((n: AppNotification) => {
    if (n.target?.chat) openChatFromPalette(n.target.chat);
    else if (n.target?.tab && canSee(n.target.tab)) setActiveTab(n.target.tab);
  }, [openChatFromPalette, canSee]);

  // WhatsApp dropped (only after it had been connected in this visit)
  const wasConnectedRef = useRef(false);
  useEffect(() => {
    if (isConnected) { wasConnectedRef.current = true; return; }
    if (!wasConnectedRef.current) return;
    wasConnectedRef.current = false;
    pushNotification({ kind: 'connection', tone: 'error', key: 'connection', title: 'WhatsApp disconnected', body: 'Messages and campaigns are paused until it reconnects.', target: { tab: AppTab.CONNECT } });
  }, [isConnected]);

  // Back-orders went up
  const backOrdersRef = useRef<number | null>(null);
  useEffect(() => {
    const prev = backOrdersRef.current;
    backOrdersRef.current = backOrderCount;
    if (prev !== null && backOrderCount > prev) {
      pushNotification({ kind: 'stock', tone: 'warning', key: 'backorders', title: `${backOrderCount} product${backOrderCount === 1 ? '' : 's'} on back-order`, body: 'Stock went below zero. Check orders and purchases.', target: { tab: AppTab.OMS } });
    }
  }, [backOrderCount]);

  // A run finished or stopped (once per run)
  const runStatusRef = useRef<{ key: string; status: string } | null>(null);
  useEffect(() => {
    const key = String(processState.campaignId ?? processState.id ?? '');
    const prev = runStatusRef.current;
    runStatusRef.current = { key, status: processState.status };
    if (!key || !prev || prev.key !== key || prev.status !== 'processing') return;
    if (processState.status !== 'completed' && processState.status !== 'failed') return;
    const ok = processState.status === 'completed';
    pushNotification({
      kind: 'campaign', tone: ok ? 'success' : 'error',
      title: `${processState.title || 'Campaign'} ${ok ? 'finished' : 'stopped'}`,
      body: `${processState.sentCount || 0} sent${processState.failCount ? ` · ${processState.failCount} failed` : ''}`,
      target: { tab: AppTab.CAMPAIGN },
    });
  }, [processState.status, processState.id, processState.campaignId, processState.title, processState.sentCount, processState.failCount]);

  // Header: the run sending now, and the next scheduled one
  const [processExpand, setProcessExpand] = useState(0);
  const liveRun = processState.isOpen && processState.status === 'processing'
    ? { title: processState.title || 'Campaign', current: processState.current || 0, total: processState.total || 0, paused: processState.executionState === 'paused' }
    : null;
  const nextRun = React.useMemo(() => {
    const now = Date.now();
    let best: { name: string; at: string } | null = null;
    for (const c of scheduledCampaigns) {
      if (c.status !== 'pending' || !c.scheduled_at) continue;
      const t = new Date(c.scheduled_at).getTime();
      if (!(t > now)) continue;
      if (!best || t < new Date(best.at).getTime()) best = { name: c.name, at: c.scheduled_at };
    }
    return best;
  }, [scheduledCampaigns]);
  // on a phone, picking a page closes the drawer
  useEffect(() => { if (isMobile) setIsSidebarOpen(false); }, [activeTab, isMobile]);

  // Push notification click (service worker message) or a ?chat=<number> link opens that chat
  useEffect(() => {
    const openChat = (key?: string | null) => {
      if (!key) return;
      setActiveTab(AppTab.MESSAGES);
      setSelectedChat(String(key));
    };
    try {
      const params = new URLSearchParams(window.location.search);
      if (params.get('chat')) {
        openChat(params.get('chat'));
        params.delete('chat');
        const rest = params.toString();
        window.history.replaceState(null, '', `${window.location.pathname}${rest ? `?${rest}` : ''}${window.location.hash}`);
      }
    } catch { /* ignore malformed URLs */ }
    if (!('serviceWorker' in navigator)) return;
    const onMessage = (e: MessageEvent) => { if (e.data && e.data.type === 'open-chat') openChat(e.data.chatKey); };
    navigator.serviceWorker.addEventListener('message', onMessage);
    return () => navigator.serviceWorker.removeEventListener('message', onMessage);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const handleSendMessage = (phone: string, text: string, mediaUrl?: string, mediaType?: string, quotedMessageId?: string, quotedText?: string, attachments?: any[], templateId?: string | number, retryOfId?: string) => {
    if (socket) {
      if (!phone || phone.length < 5 || phone === '@c.us') {
        console.warn('[App] Blocked send attempt to invalid phone number:', phone);
        return;
      }
      // Shown at once as "pending" (⏱); the hub's answers carry this id back
      const correlationId = (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function')
        ? crypto.randomUUID()
        : `c_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`;
      const firstMedia = mediaUrl || (attachments && attachments[0] && attachments[0].url) || undefined;
      const firstType = mediaType || (attachments && attachments[0] && attachments[0].type) || undefined;
      setMessageLogs(prev => [{
        id: `tmp_${correlationId}`,
        contactId: '0',
        contactName: contacts.find(c => c.phone === phone)?.name || phone,
        phone,
        content: text,
        timestamp: new Date().toISOString(),
        status: 'pending',
        type: 'sent',
        ack: 0,
        mediaPath: firstMedia,
        mediaType: firstType,
        quotedMsg: quotedText,
        correlationId,
      } as MessageLog, ...(retryOfId ? prev.filter(l => String(l.id) !== String(retryOfId)) : prev)]);
      socket.emit('send-message', {
        correlationId,
        retryOf: retryOfId && /^\d+$/.test(String(retryOfId)) ? retryOfId : undefined,
        to: phone,
        text: text,
        contactName: contacts.find(c => c.phone === phone)?.name || phone,
        mediaUrl,
        mediaType,
        quotedMessageId,
        quotedText,
        attachments,
        templateId
      });
    }
  };

  const handleSendReaction = (whatsappId: string, reaction: string) => {
    if (socket) {
      socket.emit('send-reaction', { whatsappId, reaction });
    }
  };

  const renderContent = () => {
    return (
      <>
        <AnimatePresence mode="wait">
          <motion.div
            key={activeTab}
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -10 }}
            transition={{ duration: 0.2 }}
            className="h-full"
          >
            {/* Pages load on demand (code-splitting, Phase B-6): only the open page is downloaded */}
            <Suspense fallback={<div className="h-full flex items-center justify-center"><div className="w-9 h-9 border-4 border-wa-teal/20 border-t-wa-teal rounded-full animate-spin" /></div>}>
            {(() => {
              switch (activeTab) {
                case AppTab.DASHBOARD:
                  return <DashboardView contacts={contacts} logs={messageLogs} isConnected={isConnected} />;
                case AppTab.CONNECT:
                  return (
                    <ConnectView
                      isConnected={isConnected}
                      setIsConnected={setIsConnected}
                      socket={socket}
                      groups={groups}
                    />
                  );
                case AppTab.CONTACTS:
                  return <ContactsView
                    contacts={contacts}
                    setContacts={setContacts}
                    groups={groups}
                    setGroups={setGroups}
                    setActiveTab={setActiveTab}
                    setSelectedChat={setSelectedChat}
                  />;
                case AppTab.CAMPAIGN:
                  return (
                    <CampaignView
                      contacts={contacts}
                      groups={groups}
                      isConnected={isConnected}
                      socket={socket}
                      scheduledCampaigns={scheduledCampaigns}
                      onPause={handlePauseCampaign}
                      onResume={handleResumeCampaign}
                      onCancel={handleCancelCampaign}
                      campaignExecution={campaignExecution}
                      onOpenSettings={canSeeTab(AppTab.SETTINGS, can, user?.role) ? () => setActiveTab(AppTab.SETTINGS) : undefined}
                    />
                  );
                case AppTab.HISTORY:
                  return <HistoryView logs={messageLogs} />;
                case AppTab.MESSAGES:
                  return (
                    <ChatBox
                      logs={messageLogs}
                      contacts={contacts}
                      isConnected={isConnected}
                      onSendMessage={handleSendMessage}
                      onSendReaction={handleSendReaction}
                      socket={socket}
                      selectedChat={selectedChat}
                      setSelectedChat={setSelectedChat}
                    />
                  );
                case AppTab.TEMPLATES:
                  return <TemplatesView />;
                case AppTab.ANALYTICS:
                  return <AnalyticsView />;
                case AppTab.SETTINGS:
                  return <SettingsView />;
                case AppTab.AIBRAIN:
                  return <AIBrainView onProcurementRequest={(p) => {
                    setPreSelectedProcurement(p);
                    setActiveTab(AppTab.PURCHASES);
                  }} />;
                case AppTab.PURCHASES:
                  return <PurchaseView 
                    preSelected={preSelectedProcurement} 
                    clearPreSelected={() => setPreSelectedProcurement(null)} 
                  />;
                case AppTab.INTELLIGENCE:
                  return <IntelligenceHubView />;
                case AppTab.AI_FAILOVER:
                  return <AIFailoverView />;
                case AppTab.OMS:
                  return <OMSView />;
                case AppTab.SUPPLIERS:
                  return <SuppliersView />;
                case AppTab.FINANCE:
                  return <FinanceView />;
                case AppTab.SUPERADMIN:
                  return <SuperAdminView />;
                case AppTab.PLUGINS:
                  return <PluginsMarketplaceView onNavigateTab={(tab) => setActiveTab(tab)} />;
                case AppTab.FISH_BUSINESS:
                  return <FishBusinessView />;
                default:
                  return <DashboardView contacts={contacts} logs={messageLogs} isConnected={isConnected} />;
              }
            })()}
            </Suspense>
          </motion.div>
        </AnimatePresence>

        {/* Global Process Modal */}
        <ProcessModal
          isOpen={processState.isOpen}
          id={processState.id}
          title={processState.title || ''}
          current={processState.current || 0}
          total={processState.total || 0}
          logs={processState.logs || []}
          status={processState.status || 'pending'}
          antiBan={processState.antiBan}
          statusDetail={processState.statusDetail}
          breakEndsAt={processState.breakEndsAt}
          sentCount={processState.sentCount || 0}
          failCount={processState.failCount || 0}
          messagePreview={processState.messagePreview || ''}
          recipients={processState.recipients || []}
          campaignId={processState.campaignId}
          source={processState.source}
          executionState={processState.executionState}
          pauseReason={processState.pauseReason}
          resumeAt={processState.resumeAt}
          etaAt={processState.etaAt}
          speed={processState.speed}
          queuePosition={processState.queuePosition}
          recipientCount={processState.recipientCount}
          expandSignal={processExpand}
          onClose={() => setProcessState(prev => prev ? { ...prev, isOpen: false } : null)}
          onStop={handleStopProcess}
          onPause={handlePauseProcess}
          onResume={handleResumeProcess}
        />
      </>
    );
  };

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center gap-4 font-sans">
        <div className="w-12 h-12 rounded-full border-4 border-emerald-500/20 border-t-emerald-500 animate-spin" />
        <p className="text-slate-400 text-sm font-medium">Loading WA-Auto Enterprise Platform...</p>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <LoginView />;
  }

  return (
    <ModalProvider>
      <div className="flex h-screen bg-wa-light overflow-hidden">
        {/* Sidebar (phones: a drawer over the page) */}
        {isMobile && isSidebarOpen && (
          <div className="fixed inset-0 z-40 bg-black/40 backdrop-blur-[1px]" onClick={() => setIsSidebarOpen(false)} aria-hidden="true" />
        )}
        <aside
          className={`${isMobile
            ? `fixed inset-y-0 left-0 w-64 z-50 shadow-2xl transform ${isSidebarOpen ? 'translate-x-0' : '-translate-x-full'}`
            : `${isSidebarOpen ? 'w-64' : 'w-20'} z-20`
            } bg-wa-sidebar text-white transition-all duration-300 flex flex-col`}
        >
          <div className="p-6 flex items-center gap-3">
            <div className="bg-wa-teal p-2 rounded-lg">
              <MessageSquare size={24} className="text-white" />
            </div>
            {(isSidebarOpen || isMobile) && <span className="font-bold text-xl tracking-tight">WA-Auto</span>}
          </div>

          <nav className="flex-1 mt-4 overflow-y-auto custom-scrollbar">
            {canSee(AppTab.DASHBOARD) && (
              <SidebarItem
                icon={<LayoutDashboard size={20} />}
                label="Dashboard"
                active={activeTab === AppTab.DASHBOARD}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.DASHBOARD)}
              />
            )}
            {/* Extensions & Marketplace */}
            {canSee(AppTab.PLUGINS) && (
              <SidebarItem
                icon={<Store size={20} className="text-teal-400" />}
                label="Extensions & Store"
                active={activeTab === AppTab.PLUGINS}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.PLUGINS)}
              />
            )}
            {/* Dynamic Industry Vertical: Fish Market Pro */}
            {isPluginActive('fish-business') && canSee(AppTab.FISH_BUSINESS) && (
              <SidebarItem
                icon={<Fish size={20} className="text-emerald-400" />}
                label="Fish Market"
                active={activeTab === AppTab.FISH_BUSINESS}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.FISH_BUSINESS)}
              />
            )}
            {canSee(AppTab.OMS) && (
              <SidebarItem
                icon={<PackageCheck size={20} />}
                label="OMS (Orders)"
                active={activeTab === AppTab.OMS}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.OMS)}
                alert={backOrderCount > 0 ? backOrderCount : undefined}
              />
            )}
            {canSee(AppTab.CONNECT) && (
              <SidebarItem
                icon={<QrCode size={20} />}
                label="Connect"
                active={activeTab === AppTab.CONNECT}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.CONNECT)}
              />
            )}
            {canSee(AppTab.CONTACTS) && (
              <SidebarItem
                icon={<Users size={20} />}
                label="Contacts"
                active={activeTab === AppTab.CONTACTS}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.CONTACTS)}
              />
            )}
            {canSee(AppTab.CAMPAIGN) && (
              <SidebarItem
                icon={<Send size={20} />}
                label="Campaigns"
                active={activeTab === AppTab.CAMPAIGN}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.CAMPAIGN)}
              />
            )}
            {canSee(AppTab.TEMPLATES) && (
              <SidebarItem
                icon={<FileText size={20} />}
                label="Templates"
                active={activeTab === AppTab.TEMPLATES}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.TEMPLATES)}
              />
            )}
            {canSee(AppTab.HISTORY) && (
              <SidebarItem
                icon={<History size={20} />}
                label="History"
                active={activeTab === AppTab.HISTORY}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.HISTORY)}
              />
            )}
            {canSee(AppTab.MESSAGES) && (
              <SidebarItem
                icon={<MessageSquare size={20} />}
                label="Messages"
                active={activeTab === AppTab.MESSAGES}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.MESSAGES)}
              />
            )}
            {canSee(AppTab.ANALYTICS) && (
              <SidebarItem
                icon={<BarChart3 size={20} />}
                label="Analytics"
                active={activeTab === AppTab.ANALYTICS}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.ANALYTICS)}
              />
            )}
            {canSee(AppTab.AIBRAIN) && (
              <SidebarItem
                icon={<BrainCircuit size={20} />}
                label="AI Brain"
                active={activeTab === AppTab.AIBRAIN}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.AIBRAIN)}
              />
            )}
            {canSee(AppTab.INTELLIGENCE) && (
              <SidebarItem
                icon={<Zap size={20} />}
                label="Intelligence"
                active={activeTab === AppTab.INTELLIGENCE}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.INTELLIGENCE)}
              />
            )}
            {canSee(AppTab.AI_FAILOVER) && (
              <SidebarItem
                icon={<ShieldCheck size={20} />}
                label="AI Failover"
                active={activeTab === AppTab.AI_FAILOVER}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.AI_FAILOVER)}
              />
            )}
            {canSee(AppTab.PURCHASES) && (
              <SidebarItem
                icon={<ShoppingCart size={20} />}
                label="Purchases"
                active={activeTab === AppTab.PURCHASES}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.PURCHASES)}
              />
            )}
            {canSee(AppTab.SUPPLIERS) && (
              <SidebarItem
                icon={<Truck size={20} />}
                label="Suppliers"
                active={activeTab === AppTab.SUPPLIERS}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.SUPPLIERS)}
              />
            )}
            {canSee(AppTab.FINANCE) && (
              <SidebarItem
                icon={<Wallet size={20} />}
                label="Finance"
                active={activeTab === AppTab.FINANCE}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.FINANCE)}
              />
            )}
            {/* Platform SuperAdmin Control Plane (Restricted to SuperAdmin role) */}
            {user?.role === 'superadmin' && (
              <SidebarItem
                icon={<Crown size={20} className="text-purple-400" />}
                label="Platform Admin"
                active={activeTab === AppTab.SUPERADMIN}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.SUPERADMIN)}
              />
            )}
            {canSee(AppTab.SETTINGS) && (
              <SidebarItem
                icon={<Settings size={20} />}
                label="Settings"
                active={activeTab === AppTab.SETTINGS}
                isOpen={isSidebarOpen}
                onClick={() => setActiveTab(AppTab.SETTINGS)}
              />
            )}
          </nav>


          <div className="p-4 border-t border-gray-700">
            <div className={`flex items-center gap-2 ${isSidebarOpen ? '' : 'justify-center'}`}>
              <div className={`w-3 h-3 rounded-full ${isConnected ? 'bg-green-500' : 'bg-red-500'}`}></div>
              {isSidebarOpen && <span className="text-sm text-gray-400">{isConnected ? 'Connected' : 'Disconnected'}</span>}
            </div>
          </div>
        </aside>

        {/* Main Content */}
        <main className="flex-1 flex flex-col overflow-hidden relative">
          <AppHeader
            activeTab={activeTab}
            user={user}
            isConnected={isConnected}
            scrolled={contentScrolled}
            isSidebarOpen={isSidebarOpen}
            onToggleSidebar={toggleSidebar}
            onOpenSettings={canSee(AppTab.SETTINGS) ? () => setActiveTab(AppTab.SETTINGS) : undefined}
            onOpenConnect={canSee(AppTab.CONNECT) ? () => setActiveTab(AppTab.CONNECT) : undefined}
            onLogout={logout}
            onOpenSearch={() => setPaletteOpen(true)}
            liveRun={liveRun}
            onOpenRun={() => setProcessExpand((n) => n + 1)}
            nextRun={nextRun}
            onOpenCampaigns={canSee(AppTab.CAMPAIGN) ? () => setActiveTab(AppTab.CAMPAIGN) : undefined}
            onOpenNotification={openNotification}
            onOpenShortcuts={openShortcuts}
          />

          {/* Full-height pages (Contacts, Messages, AI Brain) fill the window and scroll inside their own table; other pages scroll here */}
          <div
            onScroll={(e) => {
              const scrolled = e.currentTarget.scrollTop > 4;
              if (scrolled !== contentScrolled) setContentScrolled(scrolled);
            }}
            className={FULL_HEIGHT_TABS.includes(activeTab)
              ? 'flex-1 min-h-0 overflow-y-auto lg:overflow-hidden p-3 sm:p-4 lg:p-5'
              : 'flex-1 overflow-y-auto p-6 pb-24'}>
            {renderContent()}
          </div>
        </main>
      </div>
      {paletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            onClose={closePalette}
            canSee={canSee}
            goTo={goToTab}
            openChat={openChatFromPalette}
            contacts={contacts}
            campaigns={scheduledCampaigns}
            onOpenShortcuts={openShortcuts}
          />
        </Suspense>
      )}
      {shortcutsOpen && (
        <Suspense fallback={null}>
          <ShortcutsSheet onClose={closeShortcuts} />
        </Suspense>
      )}
      <ScheduledCountdownManager
        campaigns={scheduledCampaigns}
        onPause={handlePauseCampaign}
        onResume={handleResumeCampaign}
        onCancel={handleCancelCampaign}
      />
      <ResumeConfirmModal
        isOpen={resumeModal.isOpen}
        campaignName={resumeModal.campaignName}
        onClose={() => setResumeModal({ ...resumeModal, isOpen: false })}
        onConfirm={(mins) => handleResumeCampaign(resumeModal.campaignId!, mins)}
      />
      <AnimatePresence>
        {incomingToast && (
          <motion.div
            initial={{ opacity: 0, y: -20, scale: 0.9 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -20, scale: 0.9 }}
            className="fixed top-6 right-6 z-50 bg-gray-900/90 text-white backdrop-blur-xl border border-emerald-500/30 p-4 rounded-2xl shadow-2xl flex items-center gap-4 max-w-sm"
          >
            <div className="w-10 h-10 bg-emerald-500/20 text-emerald-400 rounded-xl flex items-center justify-center font-bold text-lg">
              💬
            </div>
            <div className="flex-1 overflow-hidden">
              <div className="flex items-center justify-between">
                <p className="text-xs font-black text-emerald-400 truncate">{incomingToast.name}</p>
                <span className="text-[10px] text-gray-400 ml-2">{incomingToast.time}</span>
              </div>
              <p className="text-xs text-gray-200 truncate mt-0.5">{incomingToast.text}</p>
            </div>
            <button onClick={() => setIncomingToast(null)} className="text-gray-400 hover:text-white font-bold text-xs p-1 cursor-pointer">✕</button>
          </motion.div>
        )}
      </AnimatePresence>
    </ModalProvider>
  );
};

interface SidebarItemProps {
  icon: React.ReactNode;
  label: string;
  active: boolean;
  isOpen: boolean;
  onClick: () => void;
  alert?: number | string;
}

const SidebarItem: React.FC<SidebarItemProps> = ({ icon, label, active, isOpen, onClick, alert }) => (
  <button
    onClick={onClick}
    className={`w-full flex items-center gap-4 px-6 py-4 transition-all relative ${active ? 'bg-wa-hover text-wa-teal border-r-4 border-wa-teal' : 'text-gray-400 hover:bg-wa-card hover:text-white'
      }`}
  >
    <div className="flex-shrink-0">{icon}</div>
    {isOpen && <span className="font-medium">{label}</span>}
    {alert && (
      <div className={`absolute ${isOpen ? 'right-4' : 'right-4 top-2'} flex items-center justify-center min-w-[20px] h-[20px] bg-rose-500 text-white text-[10px] font-black rounded-full px-1 shadow-sm border-2 border-wa-sidebar animate-pulse z-10`}>
        {alert}
      </div>
    )}
  </button>
);

const App: React.FC = () => {
  const { isAuthenticated, isLoading, user } = useAuth();

  if (isLoading) {
    return (
      <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center gap-4 font-sans">
        <div className="w-12 h-12 rounded-full border-4 border-emerald-500/20 border-t-emerald-500 animate-spin" />
        <p className="text-slate-400 text-sm font-medium">Loading WA-Auto Enterprise Platform...</p>
      </div>
    );
  }

  if (!isAuthenticated) {
    return <LoginView />;
  }

  return <AuthenticatedApp key={user?.id} />;
};

export default App;
