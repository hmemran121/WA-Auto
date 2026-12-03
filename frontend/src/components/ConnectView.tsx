import React, { useState, useEffect, useCallback } from 'react';
import {
  RefreshCw, CheckCircle2, Database, AlertCircle, Settings2,
  Globe, Server, Link2, Smartphone, Users,
  ShieldCheck, Zap, Wifi, WifiOff, ScanLine, LogOut, Loader2,
  Timer, AlertTriangle, RotateCcw, Trash2
} from 'lucide-react';
import { Socket } from 'socket.io-client';
import { Group } from '../types';
import { motion, AnimatePresence } from 'framer-motion';
import PremiumSelect from './common/PremiumSelect';
import ConfirmModal from './ConfirmModal';

type WaState =
  | 'disconnected' | 'initial' | 'loading' | 'qr' | 'authenticated'
  | 'ready' | 'error' | 'auth_failure' | 'unknown';

interface AccountInfo { name?: string; number?: string; platform?: string }

interface ConnectViewProps {
  isConnected: boolean;
  setIsConnected: (val: boolean) => void;
  socket: Socket | null;
  groups: Group[];
}

/** WhatsApp Web re-generates the QR on a fixed cycle; this is how long one is valid for. */
const QR_LIFETIME_MS = 60_000;

/** Human label for every worker state (the hub mirrors these in `status_update`). */
const STATE_LABEL: Record<WaState, string> = {
  disconnected: 'Worker offline',
  initial: 'Preparing…',
  loading: 'Starting up…',
  qr: 'Scan the QR',
  authenticated: 'Syncing account…',
  ready: 'Operational',
  error: 'Error',
  auth_failure: 'Session expired',
  unknown: 'Checking…',
};

const ConnectView: React.FC<ConnectViewProps> = ({ isConnected, setIsConnected, socket, groups }) => {
  const [waState, setWaState] = useState<WaState>('unknown');
  const [waDetail, setWaDetail] = useState<string | null>(null); // worker's note for the state ('error' text, 'initial' note…)
  const [qrCode, setQrCode] = useState<string | null>(null);
  const [qrAt, setQrAt] = useState(0);
  const [accountInfo, setAccountInfo] = useState<AccountInfo | null>(null);

  const [socketStatus, setSocketStatus] = useState<'disconnected' | 'connected'>('disconnected');
  const [latencyMs, setLatencyMs] = useState<number | null>(null);

  const [syncMode, setSyncMode] = useState<'all' | 'chats'>('all');
  const [selectedGroupId, setSelectedGroupId] = useState<string>('');
  const [syncing, setSyncing] = useState(false);
  const [lastSyncAt, setLastSyncAt] = useState<number | null>(null);

  const [showAdvanced, setShowAdvanced] = useState(false);
  /** Which ConfirmModal is open: device disconnect, force reset, or restart. */
  const [confirming, setConfirming] = useState<'logout' | 'reset' | 'restart' | null>(null);

  // ── Live wall clock (1 s tick) for the QR countdown ─────────────────────────
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!qrCode) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [qrCode]);

  const restartBridge = useCallback((clearSession: boolean) => {
    socket?.emit('restart-service', { clearSession });
  }, [socket]);

  // Unlink the device: the hub forgets the account, the worker logs WhatsApp out and
  // the QR shows up again. `isConnected` flips by itself on the next status_update.
  const requestLogout = useCallback(() => {
    setConfirming(null);
    socket?.emit('wa-logout');
  }, [socket]);

  const requestSync = useCallback(() => {
    setSyncing(true);
    socket?.emit('sync-contacts', { mode: syncMode, groupId: selectedGroupId });
  }, [socket, syncMode, selectedGroupId]);

  // ── All socket wiring ─────────────────────────────────────────────────────────
  useEffect(() => {
    if (!socket) return;

    const onStatus = (status: any) => {
      setWaState((status?.state as WaState) || 'unknown');
      setWaDetail(status?.data ?? null);
      if (status?.accountInfo) setAccountInfo(status.accountInfo);
      if (status?.state === 'ready') {
        setIsConnected(true);
        setQrCode(null);
      } else if (status?.state === 'qr' && status?.data) {
        setQrCode(status.data);
        setQrAt(Date.now());
      } else if (status?.state === 'error' || status?.state === 'auth_failure' || status?.state === 'disconnected' || status?.state === 'initial' || status?.state === 'loading') {
        setQrCode(null);
      }
      // 'authenticated' / 'initial' / 'loading' keep the disconnected panel open: it shows a live
      // progress line, and `isConnected` only flips to true on 'ready'.
    };

    const onQr = (data: string) => { setQrCode(data); setQrAt(Date.now()); };

    // The app's global process modal renders the progress bars; this just flips the button.
    const onProcessStart = (data: any) => {
      if (data?.title === 'Contact Synchronization') setSyncing(true);
    };
    const onProcessEnd = () => setSyncing(false);
    const onSyncStatus = (data: any) => {
      if (data?.type === 'contacts') {
        setLastSyncAt(Date.now());
        setSyncing(false);
      }
    };

    // Real round-trip latency: the hub answers get_status with a status_update right away.
    const measureLatency = () => {
      const t0 = Date.now();
      socket.once('status_update', () => {
        const ms = Date.now() - t0;
        if (ms < 30_000) setLatencyMs(Math.min(10_000, ms)); // clamp: the answer may piggyback a queue flush
      });
      socket.emit('get_status');
    };
    const onConnect = () => {
      setSocketStatus('connected');
      measureLatency();
    };
    const onDisconnect = () => setSocketStatus('disconnected');

    socket.on('status_update', onStatus);
    socket.on('qr', onQr);
    socket.on('process_start', onProcessStart);
    socket.on('process_end', onProcessEnd);
    socket.on('sync_status', onSyncStatus);
    socket.on('connect', onConnect);
    socket.on('disconnect', onDisconnect);
    if (socket.connected) { setSocketStatus('connected'); measureLatency(); }

    return () => {
      socket.off('status_update', onStatus);
      socket.off('qr', onQr);
      socket.off('process_start', onProcessStart);
      socket.off('process_end', onProcessEnd);
      socket.off('sync_status', onSyncStatus);
      socket.off('connect', onConnect);
      socket.off('disconnect', onDisconnect);
    };
  }, [socket, setIsConnected]);

  const qrRemaining = qrCode ? Math.max(0, Math.ceil((QR_LIFETIME_MS - (now - qrAt)) / 1000)) : 0;

  // ── Shared little pieces ──────────────────────────────────────────────────────
  const StatusTile: React.FC<{ label: string; accent?: string; children: React.ReactNode }> = ({ label, accent, children }) => (
    <div className="bg-surface-2/40 p-4 sm:p-5 rounded-2xl border border-white shadow-sm">
      <p className="text-[9px] sm:text-[10px] font-black text-mut uppercase tracking-widest mb-1.5">{label}</p>
      <div className={`flex items-center gap-1.5 sm:gap-2 ${accent || 'text-ink'}`}>
        {children}
      </div>
    </div>
  );

  // ─────────────────────────────────────────────────────────────────────────────
  return (
    <div className="max-w-7xl mx-auto px-4 py-6 sm:py-8 relative">
      <AnimatePresence mode="wait">
        {isConnected ? (
          /* ════════════════════ CONNECTED STATE ════════════════════ */
          <motion.div
            key="connected-state"
            initial={{ opacity: 0, scale: 0.95, filter: 'blur(10px)' }}
            animate={{ opacity: 1, scale: 1, filter: 'blur(0px)' }}
            exit={{ opacity: 0, scale: 1.05, filter: 'blur(10px)' }}
            className="max-w-4xl mx-auto"
          >
            <div className="bg-surface-2/70 backdrop-blur-3xl rounded-3xl sm:rounded-[2.5rem] shadow-[0_32px_64px_-16px_rgba(0,0,0,0.1)] border border-emerald-100/50 p-5 sm:p-10 md:p-12 relative">
              <div className="absolute inset-0 rounded-3xl sm:rounded-[2.5rem] overflow-hidden pointer-events-none">
                <div className="absolute top-0 right-0 w-48 h-48 sm:w-64 sm:h-64 bg-emerald-400/10 blur-[100px] rounded-full -mr-32 -mt-32"></div>
                <div className="absolute bottom-0 left-0 w-40 h-40 sm:w-48 sm:h-48 bg-teal-400/10 blur-[80px] rounded-full -ml-24 -mb-24"></div>
              </div>

              <div className="flex flex-col lg:flex-row items-center lg:items-start gap-8 sm:gap-12 relative z-10">
                {/* Identity */}
                <div className="flex-shrink-0 text-center w-full lg:w-auto">
                  <div className="relative inline-block mb-4 sm:mb-6">
                    <motion.div
                      animate={{ scale: [1, 1.15, 1], opacity: [0.3, 0.1, 0.3] }}
                      transition={{ repeat: Infinity, duration: 3 }}
                      className="absolute inset-0 bg-emerald-400 blur-3xl rounded-full"
                    ></motion.div>
                    <div className="relative w-24 h-24 sm:w-32 sm:h-32 bg-gradient-to-br from-emerald-500 to-teal-600 rounded-full flex items-center justify-center border-4 border-white shadow-2xl">
                      <ShieldCheck size={44} className="text-white" />
                    </div>
                    <motion.div
                      initial={{ scale: 0 }}
                      animate={{ scale: 1 }}
                      className="absolute -bottom-1 -right-1 w-8 h-8 sm:w-10 sm:h-10 bg-surface-2 rounded-full flex items-center justify-center shadow-lg border-2 border-emerald-50"
                    >
                      <div className="w-4 h-4 bg-emerald-500 rounded-full animate-pulse"></div>
                    </motion.div>
                  </div>
                  <h2 className="text-xl sm:text-3xl font-black text-ink tracking-tight">
                    {accountInfo?.name || 'System Secured'}
                  </h2>
                  <p className="text-emerald-600 font-bold uppercase tracking-widest text-[9px] sm:text-[10px] mt-1.5 sm:mt-2">
                    {accountInfo?.number ? `+${accountInfo.number}` : 'Active Session'}
                  </p>
                  {accountInfo?.platform && (
                    <div className="mt-2 flex items-center justify-center gap-1 text-mut text-[9px] font-bold">
                      <Smartphone size={10} />
                      <span className="uppercase tracking-widest">{accountInfo.platform} Device</span>
                    </div>
                  )}
                </div>

                {/* Management */}
                <div className="flex-grow w-full space-y-4 sm:space-y-8">
                  {/* Real diagnostics, not marketing */}
                  <div className="grid grid-cols-2 gap-2.5 sm:gap-4">
                    <StatusTile label="Status" accent="text-emerald-600">
                      <Zap size={15} /> <span className="font-bold text-xs sm:text-sm">{STATE_LABEL[waState]}</span>
                    </StatusTile>
                    <StatusTile label="Bridge" accent={socketStatus === 'connected' ? 'text-emerald-600' : 'text-rose-500'}>
                      {socketStatus === 'connected' ? <Wifi size={15} /> : <WifiOff size={15} />}
                      <span className="font-bold text-xs sm:text-sm">{socketStatus === 'connected' ? 'Online' : 'Offline'}</span>
                    </StatusTile>
                    <StatusTile label="Latency" accent="text-ink">
                      <Timer size={15} className="text-emerald-500" />
                      <span className="font-bold text-xs sm:text-sm">{latencyMs != null ? `${latencyMs} ms` : '—'}</span>
                    </StatusTile>
                    <StatusTile label="Last contact sync" accent="text-ink">
                      <Database size={15} className="text-emerald-500" />
                      <span className="font-bold text-xs sm:text-sm">
                        {lastSyncAt ? new Date(lastSyncAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—'}
                      </span>
                    </StatusTile>
                  </div>

                  {/* Group & sync */}
                  <div className="p-4 sm:p-8 bg-black/[0.02] rounded-2xl sm:rounded-[2rem] border border-black/[0.03] space-y-4 sm:space-y-6">
                    <div>
                      <h4 className="text-[11px] sm:text-xs font-black text-mut uppercase tracking-widest mb-3 sm:mb-4 flex items-center gap-2">
                        <Users size={13} /> Group & Sync Management
                      </h4>
                      <PremiumSelect
                        label="Primary Target Group"
                        icon={Users}
                        options={[
                          { value: '', label: 'Individual Sync', description: 'No group persistence' },
                          ...groups.map(g => ({
                            value: g.id,
                            label: g.name,
                            description: `${g.contactCount || 0} members recorded`
                          }))
                        ]}
                        value={selectedGroupId}
                        onChange={setSelectedGroupId}
                        variant="emerald"
                      />
                    </div>

                    <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-2">
                      <button
                        onClick={() => setSyncMode('all')}
                        className={`py-3 px-4 rounded-2xl text-[11px] font-black transition-all uppercase tracking-widest ${syncMode === 'all'
                          ? 'bg-emerald-500 text-white shadow-lg shadow-emerald-500/20'
                          : 'bg-surface-2/60 text-mut hover:text-ink/80 border border-white'
                          }`}
                      >
                        Complete Cloud Sync
                      </button>
                      <button
                        onClick={() => setSyncMode('chats')}
                        className={`py-3 px-4 rounded-2xl text-[11px] font-black transition-all uppercase tracking-widest ${syncMode === 'chats'
                          ? 'bg-emerald-500 text-white shadow-lg shadow-emerald-500/20'
                          : 'bg-surface-2/60 text-mut hover:text-ink/80 border border-white'
                          }`}
                      >
                        Recent Chats Only
                      </button>
                    </div>
                  </div>

                  {/* Actions */}
                  <div className="grid grid-cols-1 min-[420px]:grid-cols-2 gap-2.5 sm:gap-4">
                    <motion.button
                      whileHover={{ scale: 1.02, y: -2 }}
                      whileTap={{ scale: 0.98 }}
                      disabled={syncing}
                      onClick={requestSync}
                      className="py-3.5 sm:py-4 bg-emerald-600 text-white font-black rounded-2xl shadow-xl shadow-emerald-600/20 hover:bg-emerald-700 transition-all flex items-center justify-center gap-2 text-[11px] uppercase tracking-widest disabled:opacity-60 disabled:cursor-not-allowed"
                    >
                      {syncing ? <Loader2 size={16} className="animate-spin" /> : <Database size={16} />}
                      {syncing ? 'Syncing…' : 'Execute Synchronization'}
                    </motion.button>
                    <button
                      onClick={() => setConfirming('restart')}
                      className="py-3.5 sm:py-4 bg-surface-2/70 text-ink font-black rounded-2xl hover:bg-surface-2 transition-all border border-line flex items-center justify-center gap-2 text-[11px] uppercase tracking-widest"
                    >
                      <RotateCcw size={16} /> Restart Bridge
                    </button>
                    <button
                      onClick={() => setConfirming('logout')}
                      className="py-3.5 sm:py-4 bg-rose-500/10 text-rose-600 font-black rounded-2xl hover:bg-rose-100 transition-all border border-rose-100 flex items-center justify-center gap-2 text-[11px] uppercase tracking-widest"
                    >
                      <LogOut size={16} /> Disconnect Device
                    </button>
                    <button
                      onClick={() => setConfirming('reset')}
                      className="py-3.5 sm:py-4 bg-amber-500/10 text-amber-600 font-black rounded-2xl hover:bg-amber-100 transition-all border border-amber-100 flex items-center justify-center gap-2 text-[11px] uppercase tracking-widest"
                    >
                      <Trash2 size={16} /> Force Global Reset
                    </button>
                  </div>
                </div>
              </div>
            </div>
          </motion.div>
        ) : (
          /* ════════════════════ DISCONNECTED STATE ════════════════════ */
          <motion.div
            key="disconnected-state"
            initial={{ opacity: 0, y: 30 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: -30 }}
            className="max-w-5xl mx-auto"
          >
            <div className="grid grid-cols-1 lg:grid-cols-5 gap-4 sm:gap-6">
              {/* Instructions — second on phones (the QR/CTA panel is what matters first) */}
              <div className="lg:col-span-3 order-2 lg:order-1 bg-surface-2/70 backdrop-blur-3xl rounded-3xl sm:rounded-[2.5rem] p-6 sm:p-10 md:p-12 border border-white shadow-2xl flex flex-col justify-center">
                <div className="mb-6 sm:mb-10">
                  <span className="inline-block px-3.5 py-1.5 bg-emerald-500/10 text-emerald-600 rounded-full text-[9px] sm:text-[10px] font-black uppercase tracking-widest mb-3 sm:mb-4">
                    Enterprise Bridge v2.0
                  </span>
                  <h1 className="text-3xl sm:text-4xl md:text-5xl font-black text-ink tracking-tighter leading-none mb-3 sm:mb-4">
                    Connect Your <br /><span className="text-emerald-500">Business</span> Assets
                  </h1>
                  <p className="text-mut font-medium leading-relaxed max-w-md text-sm sm:text-base">
                    Link your WhatsApp instance to the AI automation engine for real-time engagement.
                  </p>
                </div>

                <div className="space-y-5 sm:space-y-8 relative">
                  <div className="absolute left-5 top-3 bottom-3 w-0.5 bg-gradient-to-b from-emerald-500/50 to-transparent"></div>

                  {[
                    { icon: Smartphone, title: 'Open WhatsApp', desc: 'Settings → Linked Devices → Link a Device.' },
                    { icon: ScanLine, title: 'Scan the QR', desc: 'The QR below links this machine as a companion device.' },
                    { icon: CheckCircle2, title: 'Keep this app open', desc: 'The session lives here; closing the browser unlinks it after a while.' },
                  ].map((step, idx) => (
                    <motion.div
                      key={idx}
                      initial={{ x: -20, opacity: 0 }}
                      animate={{ x: 0, opacity: 1 }}
                      transition={{ delay: 0.1 * (idx + 1) }}
                      className="flex gap-4 sm:gap-6 relative z-10 group"
                    >
                      <div className="w-10 h-10 shrink-0 bg-surface-2 border border-line rounded-2xl flex items-center justify-center shadow-lg group-hover:bg-emerald-500 group-hover:text-white transition-all duration-500">
                        <step.icon size={18} />
                      </div>
                      <div>
                        <h3 className="font-black text-ink text-base sm:text-lg tracking-tight">{step.title}</h3>
                        <p className="text-xs sm:text-sm text-mut font-medium">{step.desc}</p>
                      </div>
                    </motion.div>
                  ))}
                </div>

                <div className="mt-8 sm:mt-12 flex flex-wrap items-center gap-3 sm:gap-4">
                  <button
                    onClick={() => setShowAdvanced(!showAdvanced)}
                    className={`flex items-center gap-2 px-5 sm:px-6 py-3 rounded-2xl text-xs font-black transition-all ${showAdvanced ? 'bg-indigo-600 text-white' : 'bg-surface-3/60 text-mut hover:bg-surface-3/40'}`}
                  >
                    <Settings2 size={15} /> Advanced Diagnostics
                  </button>

                  <div className="flex items-center gap-2">
                    <div className={`w-2 h-2 rounded-full ${socketStatus === 'connected' ? 'bg-emerald-500 animate-ping' : 'bg-rose-500'}`}></div>
                    <span className={`text-[9px] sm:text-[10px] font-black uppercase tracking-widest ${socketStatus === 'connected' ? 'text-emerald-600' : 'text-rose-500'}`}>
                      Bridge {socketStatus === 'connected' ? 'Online' : 'Offline'}
                    </span>
                  </div>
                </div>
              </div>

              {/* Interactive connector — first on phones */}
              <div className="lg:col-span-2 order-1 lg:order-2 bg-gray-900 rounded-3xl sm:rounded-[2.5rem] p-3.5 sm:p-4 shadow-2xl relative overflow-hidden">
                <div className="absolute top-0 right-0 w-32 h-32 bg-emerald-500/20 blur-[60px] rounded-full"></div>
                <div className="absolute bottom-0 left-0 w-40 h-40 sm:w-48 sm:h-48 bg-blue-500/10 blur-[80px] rounded-full"></div>

                <div className="border border-white/5 rounded-[1.75rem] sm:rounded-[2.2rem] flex flex-col items-center justify-center p-5 sm:p-8 relative z-10">
                  <AnimatePresence mode="wait">
                    {waState === 'qr' && qrCode ? (
                      /* QR CODE */
                      <motion.div
                        key="qr-active"
                        initial={{ opacity: 0, scale: 0.9 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0, scale: 1.1 }}
                        className="w-full text-center space-y-5 sm:space-y-8"
                      >
                        <div className="relative group">
                          <div className="absolute -inset-3 bg-emerald-500/20 blur-2xl rounded-[2.5rem] opacity-0 group-hover:opacity-100 transition-opacity duration-700"></div>
                          <div className="relative bg-surface-2 p-4 sm:p-6 rounded-3xl sm:rounded-[2.5rem] shadow-2xl border-8 border-white/10 mx-auto w-fit">
                            <img
                              src={qrCode}
                              alt="WhatsApp device-linking QR code"
                              className="w-44 h-44 sm:w-56 sm:h-56 rounded-xl sm:rounded-2xl"
                            />
                          </div>
                        </div>

                        {/* Live countdown to the next QR refresh */}
                        <div className="flex items-center justify-center gap-2 text-[10px] font-black uppercase tracking-widest">
                          <Timer size={12} className={qrRemaining > 0 && qrRemaining <= 10 ? 'text-amber-400' : 'text-emerald-400'} />
                          <span className={qrRemaining > 0 ? 'text-white/60' : 'text-amber-400'}>
                            {qrRemaining > 0 ? `Refreshes in ${qrRemaining}s` : 'QR expired — request a new one'}
                          </span>
                        </div>

                        <div className="flex flex-col gap-3">
                          <button
                            onClick={() => restartBridge(false)}
                            className="flex items-center justify-center gap-2 py-2.5 rounded-xl bg-white/5 border border-white/10 text-emerald-400 text-[10px] font-black uppercase tracking-widest hover:bg-white/10 transition-all"
                          >
                            <RefreshCw size={13} /> Request a New QR
                          </button>
                          <button
                            onClick={() => setConfirming('reset')}
                            className="text-[9px] font-black text-rose-400 hover:text-rose-300 uppercase tracking-widest opacity-60 hover:opacity-100 transition-all"
                          >
                            Clear Session & Re-link
                          </button>
                        </div>
                      </motion.div>
                    ) : waState === 'authenticated' ? (
                      /* LINKED, WAITING FOR READY */
                      <motion.div key="syncing" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="text-center space-y-5">
                        <div className="relative w-24 h-24 mx-auto">
                          <motion.div
                            animate={{ rotate: 360 }}
                            transition={{ repeat: Infinity, duration: 2, ease: 'linear' }}
                            className="absolute inset-0 border-4 border-emerald-500/20 rounded-full"
                          ></motion.div>
                          <motion.div
                            animate={{ rotate: -360 }}
                            transition={{ repeat: Infinity, duration: 3, ease: 'linear' }}
                            className="absolute inset-2 border-4 border-t-emerald-500 border-transparent rounded-full"
                          ></motion.div>
                          <div className="absolute inset-0 flex items-center justify-center">
                            <Loader2 size={26} className="text-emerald-500 animate-spin" />
                          </div>
                        </div>
                        <p className="text-emerald-500 text-[10px] font-black uppercase tracking-[0.3em]">Synchronizing</p>
                        <p className="text-white/70 text-sm font-medium">{waDetail || 'Account linked — syncing with WhatsApp…'}</p>
                      </motion.div>
                    ) : waState === 'loading' || waState === 'initial' ? (
                      /* WORKER STARTING UP */
                      <motion.div key="booting" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="text-center space-y-5 w-full">
                        <div className="relative w-24 h-24 mx-auto">
                          <motion.div
                            animate={{ rotate: 360 }}
                            transition={{ repeat: Infinity, duration: 2, ease: 'linear' }}
                            className="absolute inset-0 border-4 border-emerald-500/20 rounded-full"
                          ></motion.div>
                          <div className="absolute inset-0 flex items-center justify-center">
                            <Loader2 size={26} className="text-emerald-500 animate-spin" />
                          </div>
                        </div>
                        <p className="text-emerald-500 text-[10px] font-black uppercase tracking-[0.3em]">Preparing</p>
                        <p className="text-white/70 text-sm font-medium px-4">{waDetail || 'Starting the WhatsApp bridge…'}</p>
                        {waDetail?.includes('No active session') && (
                          <button
                            onClick={() => restartBridge(false)}
                            className="text-[10px] font-black text-white/40 hover:text-white/80 uppercase tracking-widest transition-all"
                          >
                            Skip & Generate QR now
                          </button>
                        )}
                      </motion.div>
                    ) : waState === 'auth_failure' ? (
                      /* SAVED SESSION EXPIRED / REJECTED */
                      <motion.div
                        key="auth-failure"
                        initial={{ opacity: 0, scale: 0.95 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0 }}
                        className="w-full text-center space-y-4"
                      >
                        <div className="bg-amber-500/10 border border-amber-500/20 p-4 sm:p-5 rounded-2xl flex items-start gap-3 text-left">
                          <AlertTriangle className="text-amber-400 shrink-0 mt-0.5" size={18} />
                          <div>
                            <p className="text-amber-400 text-[10px] font-black uppercase tracking-widest">Session Expired</p>
                            <p className="text-white/70 text-xs sm:text-sm mt-1 font-medium">
                              {waDetail || 'The saved WhatsApp session is no longer valid. Re-link to continue.'}
                            </p>
                          </div>
                        </div>
                        <button
                          onClick={() => restartBridge(false)}
                          className="w-full bg-emerald-500 text-white py-3 rounded-xl font-black shadow-lg shadow-emerald-500/20 hover:bg-emerald-400 transition-all text-xs uppercase tracking-widest"
                        >
                          Re-link Device
                        </button>
                        <button
                          onClick={() => setConfirming('reset')}
                          className="text-[10px] font-black text-rose-400 hover:text-rose-300 uppercase tracking-widest opacity-70 hover:opacity-100 transition-all"
                        >
                          Clear Corrupted Session & Start Fresh
                        </button>
                      </motion.div>
                    ) : waState === 'error' ? (
                      /* GENERIC WORKER ERROR */
                      <motion.div
                        key="error"
                        initial={{ opacity: 0, scale: 0.95 }}
                        animate={{ opacity: 1, scale: 1 }}
                        exit={{ opacity: 0 }}
                        className="w-full text-center space-y-4"
                      >
                        <div className="bg-rose-500/10 border border-rose-500/20 p-4 sm:p-5 rounded-2xl flex items-start gap-3 text-left">
                          <AlertCircle className="text-rose-400 shrink-0 mt-0.5" size={18} />
                          <div>
                            <p className="text-rose-400 text-[10px] font-black uppercase tracking-widest">Bridge Error</p>
                            <p className="text-white/70 text-xs sm:text-sm mt-1 font-medium break-words">{waDetail || 'The WhatsApp worker hit an error.'}</p>
                          </div>
                        </div>
                        <button
                          onClick={() => restartBridge(false)}
                          className="w-full bg-emerald-500 text-white py-3 rounded-xl font-black shadow-lg shadow-emerald-500/20 hover:bg-emerald-400 transition-all text-xs uppercase tracking-widest"
                        >
                          Try Again
                        </button>
                        <button
                          onClick={() => setConfirming('reset')}
                          className="text-[10px] font-black text-rose-400 hover:text-rose-300 uppercase tracking-widest opacity-70 hover:opacity-100 transition-all"
                        >
                          Clear Session & Re-link
                        </button>
                      </motion.div>
                    ) : (
                      /* IDLE — READY TO INITIALIZE */
                      <motion.div key="connector-idle" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} className="text-center space-y-6 w-full">
                        <div className="relative inline-block">
                          <motion.div
                            animate={{ scale: [1, 1.2, 1], rotate: [0, 5, -5, 0] }}
                            transition={{ repeat: Infinity, duration: 5 }}
                            className="w-28 h-28 sm:w-40 sm:h-40 bg-surface-2/5 rounded-3xl sm:rounded-[3rem] border border-white/10 flex items-center justify-center shadow-inner"
                          >
                            <Smartphone size={52} className="text-emerald-500/40" />
                          </motion.div>
                          <div className="absolute -bottom-3 -right-3 sm:-bottom-4 sm:-right-4 w-9 h-9 sm:w-12 sm:h-12 bg-emerald-500 rounded-xl sm:rounded-2xl flex items-center justify-center shadow-xl">
                            <Link2 size={16} className="text-white" />
                          </div>
                        </div>

                        <div className="text-center">
                          <h4 className="text-white font-black text-lg sm:text-xl tracking-tight">Ready to Link</h4>
                          <p className="text-white/40 text-xs font-medium mt-1">Initialize your secure connection</p>
                        </div>

                        <button
                          onClick={() => restartBridge(false)}
                          className="w-full bg-emerald-500 text-white py-3.5 sm:py-4 rounded-xl sm:rounded-2xl font-black shadow-2xl shadow-emerald-500/20 hover:bg-emerald-400 transition-all text-xs uppercase tracking-widest"
                        >
                          Initialize Bridge
                        </button>
                        <button
                          onClick={() => setConfirming('reset')}
                          className="text-[9px] font-black text-rose-400 hover:text-rose-300 uppercase tracking-widest opacity-40 hover:opacity-100 transition-all"
                        >
                          Force Global Reset
                        </button>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>
              </div>
            </div>

            {/* Advanced Diagnostics — real values only */}
            <AnimatePresence>
              {showAdvanced && (
                <motion.div
                  initial={{ opacity: 0, y: 50, filter: 'blur(20px)' }}
                  animate={{ opacity: 1, y: 0, filter: 'blur(0px)' }}
                  exit={{ opacity: 0, y: 50, filter: 'blur(20px)' }}
                  className="mt-4 sm:mt-8 bg-surface-2/70 backdrop-blur-3xl rounded-3xl sm:rounded-[2.5rem] p-6 sm:p-10 border border-white shadow-2xl"
                >
                  <div className="flex items-center gap-4 mb-6 sm:mb-8">
                    <div className="p-2.5 sm:p-3 bg-indigo-500/10 text-indigo-600 rounded-xl sm:rounded-2xl">
                      <Server size={20} />
                    </div>
                    <h3 className="text-lg sm:text-2xl font-black text-ink tracking-tight">Bridge Diagnostics</h3>
                  </div>

                  <div className="grid grid-cols-1 md:grid-cols-2 gap-4 sm:gap-8">
                    <div className="space-y-4 sm:space-y-6">
                      <div className="p-4 sm:p-6 bg-surface-3/50 rounded-2xl sm:rounded-3xl border border-line flex items-center justify-between gap-3">
                        <div>
                          <p className="font-bold text-ink text-sm sm:text-base">Worker State</p>
                          <p className="text-[9px] sm:text-[10px] text-mut font-black uppercase tracking-widest mt-0.5">{STATE_LABEL[waState]}</p>
                        </div>
                        <ShieldCheck size={18} className="text-indigo-500 shrink-0" />
                      </div>

                      <div className="space-y-1.5 sm:space-y-2">
                        <label className="text-[9px] sm:text-[10px] font-black text-mut uppercase tracking-[0.2em] ml-2">Gateway Endpoint</label>
                        <div className="relative">
                          <Globe className="absolute left-4 top-1/2 -translate-y-1/2 text-mut" size={15} />
                          <input
                            type="text"
                            value={typeof window !== 'undefined' ? window.location.origin : ''}
                            disabled={true}
                            className="w-full bg-surface-2 border-2 border-line pl-11 pr-5 py-3 sm:py-4 rounded-xl sm:rounded-2xl outline-none transition-all font-bold text-ink/90 text-xs sm:text-sm disabled:bg-surface-3/50"
                          />
                        </div>
                      </div>
                    </div>

                    <div className="bg-gradient-to-br from-indigo-600 to-indigo-800 rounded-2xl sm:rounded-3xl p-5 sm:p-8 text-white relative overflow-hidden">
                      <div className="absolute top-0 right-0 w-32 h-32 bg-surface-2/10 blur-3xl rounded-full -mr-16 -mt-16"></div>
                      <h4 className="font-black text-white/50 text-[9px] sm:text-[10px] uppercase tracking-[0.3em] mb-4">Live Signal</h4>
                      <div className="space-y-3 sm:space-y-4 text-[11px] sm:text-xs">
                        <div className="flex items-center gap-2.5">
                          <div className={`w-2.5 h-2.5 rounded-full ${socketStatus === 'connected' ? 'bg-emerald-400 shadow-[0_0_12px_rgba(52,211,153,0.6)]' : 'bg-rose-400 shadow-[0_0_12px_rgba(251,113,133,0.6)]'}`}></div>
                          <span className="opacity-70 font-medium flex-1">Socket bridge</span>
                          <span className="font-black">{socketStatus === 'connected' ? 'Established' : 'Intercepted'}</span>
                        </div>
                        <div className="flex items-center gap-2.5">
                          <div className="w-2.5 h-2.5 rounded-full bg-white/25"></div>
                          <span className="opacity-70 font-medium flex-1">Round-trip</span>
                          <span className="font-black">{latencyMs != null ? `${latencyMs} ms` : '—'}</span>
                        </div>
                        <div className="flex items-center gap-2.5">
                          <div className="w-2.5 h-2.5 rounded-full bg-white/25"></div>
                          <span className="opacity-70 font-medium flex-1">Worker</span>
                          <span className="font-black">{STATE_LABEL[waState]}</span>
                        </div>
                      </div>
                    </div>
                  </div>
                </motion.div>
              )}
            </AnimatePresence>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Confirmation dialogs (replaces the raw window.confirm) */}
      <ConfirmModal
        visible={confirming === 'logout'}
        type="danger"
        title="Disconnect this device?"
        message="WhatsApp on your phone will be unlinked from this system and the local session is cleared. Automation stops until you scan the QR again."
        confirmLabel="Disconnect"
        onConfirm={requestLogout}
        onCancel={() => setConfirming(null)}
      />
      <ConfirmModal
        visible={confirming === 'reset'}
        type="danger"
        title="Force global reset?"
        message="Wipes this machine's WhatsApp session data and restarts the bridge. You must scan the QR again afterwards. Messages in flight are lost."
        confirmLabel="Wipe & Restart"
        onConfirm={() => { setConfirming(null); restartBridge(true); }}
        onCancel={() => setConfirming(null)}
      />
      <ConfirmModal
        visible={confirming === 'restart'}
        type="warning"
        title="Restart the bridge?"
        message="Restarts the WhatsApp worker without clearing the session. Pending messages are queued; takes a few seconds."
        confirmLabel="Restart"
        onConfirm={() => { setConfirming(null); restartBridge(false); }}
        onCancel={() => setConfirming(null)}
      />
    </div>
  );
};

export default ConnectView;
