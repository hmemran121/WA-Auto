import React, { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { motion } from 'framer-motion';
import { X, Loader2, CheckCircle2, AlertCircle, ChevronDown, Minimize2, Maximize2, Shield, Activity, Cpu, Zap, Layers, MessageSquare, Gauge } from 'lucide-react';
import { apiFetch } from '../services/apiClient';
import ConfirmationModal from './common/ConfirmationModal';

/**
 * Progress dialog for long jobs (campaigns, AI brain sync, scrapers). One 1 s clock drives every countdown;
 * the finish time comes from the server (`etaAt`, planner-based) when it sends one. Live speed and live
 * text edits go through socket acks, so the dialog only shows what the server really applied.
 */

interface ProcessLog {
    id: string;
    message: string;
    type: 'info' | 'success' | 'warning' | 'error';
    timestamp: string;
}

export type ProcessStatusDetail =
    'active' | 'batch_break' | 'window_wait' | 'jitter_wait' | 'quota_reached' | 'paused' | 'queued' | 'retry' | string;

interface ProcessModalProps {
    isOpen: boolean;
    title: string;
    current: number;
    total: number;
    logs: ProcessLog[];
    status: 'processing' | 'completed' | 'failed' | string;
    id?: string; // Instant process ID
    campaignId?: number; // Scheduled campaign ID
    source?: string;
    antiBan?: {
        quota?: { sent: number; limit: number; enabled?: boolean };
        batch?: { enabled: boolean; batchSize: number; current?: number };
        jitter?: { enabled?: boolean; min?: number; max?: number; current?: string; expiresAt?: number };
        windows?: { enabled: boolean };
        batchProgress?: { current: number; total: number };
    };
    statusDetail?: ProcessStatusDetail;
    breakEndsAt?: number;
    resumeAt?: number;
    /** Server finish-time estimate (ms timestamp). */
    etaAt?: number | null;
    /** Live speed factor the server applied (1 = campaign's own delays). */
    speed?: number;
    queuePosition?: number;
    sentCount?: number;
    failCount?: number;
    /** All recipients handled so far (the list below keeps only the latest ones). */
    recipientCount?: number;
    messagePreview?: string;
    recipients?: { name: string; phone: string; status: string; timestamp: string }[];
    onClose: () => void;
    onStop?: () => void | Promise<void>;
    onPause?: () => void | Promise<void>;
    onResume?: () => void | Promise<void>;
    executionState?: 'paused' | 'running' | 'cancelled';
    /** Why the server paused it by itself (F7); shown instead of the generic paused line. */
    pauseReason?: string | null;
    /** Bumping this number restores the dialog from its minimised pill (header progress ring). */
    expandSignal?: number;
}

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

/** 3d 4h 05m · 12m 08s · 0:42 */
export const formatDuration = (ms: number): string => {
    if (!Number.isFinite(ms) || ms <= 0) return '0:00';
    const total = Math.ceil(ms / 1000);
    const d = Math.floor(total / 86400);
    const h = Math.floor((total % 86400) / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (d > 0) return `${d}d ${h}h ${String(m).padStart(2, '0')}m`;
    if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
    if (m >= 10) return `${m}m ${String(s).padStart(2, '0')}s`;
    return `${m}:${String(s).padStart(2, '0')}`;
};

/** One shared clock: re-renders once a second only while `active`. */
const useNow = (active: boolean) => {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (!active) return;
        setNow(Date.now());
        const t = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(t);
    }, [active]);
    return now;
};

const getSocket = () => (window as any).socket as { emit: (...a: any[]) => void; on: (e: string, f: any) => void; off: (e: string, f: any) => void; connected?: boolean } | undefined;

/** Emits with an ack; resolves with the server's answer or a timeout error. */
const emitWithAck = (event: string, payload: object, ms = 6000): Promise<{ ok: boolean; error?: string;[k: string]: any }> =>
    new Promise((resolve) => {
        const socket = getSocket();
        if (!socket) return resolve({ ok: false, error: 'Not connected to the server' });
        let done = false;
        const timer = setTimeout(() => { if (!done) { done = true; resolve({ ok: false, error: 'The server did not answer' }); } }, ms);
        socket.emit(event, payload, (res: any) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            resolve(res && typeof res === 'object' ? res : { ok: false, error: 'Unexpected answer' });
        });
    });

const LOG_TONE: Record<string, string> = {
    error: 'bg-rose-500/15 text-rose-300',
    success: 'bg-emerald-500/15 text-emerald-300',
    warning: 'bg-amber-500/15 text-amber-300',
    info: 'bg-sky-500/15 text-sky-300',
};

const LogRow = memo(({ log, n }: { log: ProcessLog; n: number }) => (
    <div className="mb-2 flex gap-3">
        <span className="text-zinc-600 select-none tabular-nums">{String(n).padStart(3, '0')}</span>
        <div className="flex flex-col min-w-0">
            <div className="flex items-center gap-2">
                <span className="text-zinc-500 text-[9px]">[{log.timestamp}]</span>
                <span className={`font-black text-[9px] uppercase px-1.5 py-0.5 rounded ${LOG_TONE[log.type] || LOG_TONE.info}`}>{log.type}</span>
            </div>
            <p className="text-zinc-300 mt-1 leading-relaxed break-words">{log.message}</p>
        </div>
    </div>
));

const Stat: React.FC<{ label: string; value: React.ReactNode; tone?: string }> = ({ label, value, tone = 'text-ink' }) => (
    <div className="bg-surface-3 p-3 sm:p-4 rounded-2xl border border-line flex flex-col items-center justify-center gap-1 min-w-0">
        <span className="text-[9px] font-black text-mut uppercase tracking-widest">{label}</span>
        <span className={`text-xl sm:text-2xl font-black tracking-tight leading-none tabular-nums truncate max-w-full ${tone}`}>{value}</span>
    </div>
);

const ProcessModal: React.FC<ProcessModalProps> = ({
    isOpen, title, current, total, logs, status, id, campaignId, source, antiBan,
    statusDetail = 'active', breakEndsAt, resumeAt, etaAt, speed: serverSpeed, queuePosition,
    sentCount = 0, failCount = 0, recipientCount, messagePreview, recipients, onClose, onStop, onPause, onResume, executionState, pauseReason, expandSignal,
}) => {
    const dialogRef = useRef<HTMLDivElement>(null);
    const logContainerRef = useRef<HTMLDivElement>(null);
    const isPinnedRef = useRef(true);
    const firstSeenRef = useRef<{ at: number; current: number } | null>(null);
    const [isMinimized, setIsMinimized] = useState(false);
    useEffect(() => { if (expandSignal) setIsMinimized(false); }, [expandSignal]);
    const [hasNewLogs, setHasNewLogs] = useState(false);
    const [activeTab, setActiveTab] = useState<'logs' | 'contacts'>('logs');
    const [speed, setSpeed] = useState(serverSpeed || 1);
    const [speedNote, setSpeedNote] = useState<string | null>(null);
    const [editing, setEditing] = useState(false);
    const [draft, setDraft] = useState(messagePreview || '');
    const [liveText, setLiveText] = useState(messagePreview || '');
    const [saving, setSaving] = useState(false);
    const [busy, setBusy] = useState<null | 'pause' | 'resume' | 'stop'>(null);
    const [error, setError] = useState<string | null>(null);
    const [confirmStop, setConfirmStop] = useState(false);

    const processing = status === 'processing';
    const isScheduled = source === 'scheduled_campaign';
    const isPaused = statusDetail === 'paused' || executionState === 'paused';
    const now = useNow(isOpen && processing);
    const progress = total > 0 ? Math.min(100, Math.round((current / total) * 100)) : 0;

    // keep local copies in step with the server
    useEffect(() => { if (serverSpeed) setSpeed(serverSpeed); }, [serverSpeed]);
    useEffect(() => { if (!editing) { setLiveText(messagePreview || ''); setDraft(messagePreview || ''); } }, [messagePreview, editing]);
    useEffect(() => { firstSeenRef.current = null; setError(null); setEditing(false); }, [id, campaignId]);

    // Text edited in another dashboard
    useEffect(() => {
        const socket = getSocket();
        if (!socket) return;
        const onUpdate = (data: any) => {
            const mine = (data.id && String(data.id) === String(id)) || (data.campaignId && String(data.campaignId) === String(campaignId));
            if (mine) { setLiveText(data.text); if (!editing) setDraft(data.text); }
        };
        socket.on('campaign_content_updated', onUpdate);
        return () => socket.off('campaign_content_updated', onUpdate);
    }, [id, campaignId, editing]);

    // ETA: the server's estimate when it sends one; otherwise the rate seen since this dialog opened
    if (processing && current > 0 && (!firstSeenRef.current || current < firstSeenRef.current.current)) {
        firstSeenRef.current = { at: Date.now(), current };
    }
    const etaMs = useMemo(() => {
        if (!processing || total <= 0 || current >= total) return 0;
        if (etaAt) return Math.max(0, etaAt - now);
        const seen = firstSeenRef.current;
        if (!seen || current - seen.current < 2 || isPaused) return 0;
        const perItem = (now - seen.at) / (current - seen.current);
        return Math.round((total - current) * perItem);
    }, [processing, total, current, etaAt, now, isPaused]);

    const left = (at?: number) => (at ? Math.max(0, at - now) : 0);
    const waitLine = isPaused ? (pauseReason ? `Paused: ${pauseReason}` : 'Paused — nothing is sent until you resume')
        : statusDetail === 'batch_break' ? `Anti-ban rest: ${formatDuration(left(breakEndsAt))}`
            : statusDetail === 'window_wait' ? `Outside sending hours — resumes in ${formatDuration(left(resumeAt))}`
                : statusDetail === 'jitter_wait' ? `Human-like pause: ${formatDuration(left(antiBan?.jitter?.expiresAt))}`
                    : statusDetail === 'queued' ? `Waiting in the sending queue${queuePosition ? ` (#${queuePosition})` : ''}`
                        : statusDetail === 'quota_reached' ? 'Daily limit reached — continues tomorrow'
                            : statusDetail === 'retry' ? 'Retrying failed messages'
                                : null;

    // --- log auto-scroll (pinned to the bottom unless the user scrolled up)
    useLayoutEffect(() => {
        const el = logContainerRef.current;
        if (isMinimized || !el) return;
        if (isPinnedRef.current) el.scrollTop = el.scrollHeight;
        else if (logs.length) setHasNewLogs(true);
    }, [logs, isMinimized, activeTab]);

    const onLogScroll = () => {
        const el = logContainerRef.current;
        if (!el) return;
        const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight <= 60;
        isPinnedRef.current = atBottom;
        if (atBottom) setHasNewLogs(false);
    };
    const scrollToBottom = () => {
        const el = logContainerRef.current;
        if (el) el.scrollTop = el.scrollHeight;
        isPinnedRef.current = true;
        setHasNewLogs(false);
    };

    // --- keyboard: Esc minimises (or closes when finished); Tab stays inside the dialog
    useEffect(() => {
        if (!isOpen || isMinimized || confirmStop) return;
        const first = dialogRef.current?.querySelector<HTMLElement>('button');
        first?.focus();
        const onKey = (e: KeyboardEvent) => {
            if (e.key === 'Escape') { e.preventDefault(); processing ? setIsMinimized(true) : onClose(); return; }
            if (e.key !== 'Tab' || !dialogRef.current) return;
            const items = Array.from(dialogRef.current.querySelectorAll<HTMLElement>('button, textarea, input, select, [tabindex]:not([tabindex="-1"])'))
                .filter((el) => !el.hasAttribute('disabled'));
            if (!items.length) return;
            const [a, z] = [items[0], items[items.length - 1]];
            if (e.shiftKey && document.activeElement === a) { e.preventDefault(); z.focus(); }
            else if (!e.shiftKey && document.activeElement === z) { e.preventDefault(); a.focus(); }
        };
        document.addEventListener('keydown', onKey);
        return () => document.removeEventListener('keydown', onKey);
    }, [isOpen, isMinimized, confirmStop, processing, onClose]);

    // --- actions
    const processId = id || (campaignId !== undefined ? String(campaignId) : '');
    const run = useCallback(async (kind: 'pause' | 'resume' | 'stop', own?: () => void | Promise<void>) => {
        setBusy(kind);
        setError(null);
        try {
            if (own) await own();
            else {
                const res = await apiFetch(`/api/processes/${processId}/${kind === 'stop' ? 'cancel' : kind}`, { method: 'PATCH' });
                const data = await res.json().catch(() => ({}));
                if (!res.ok || data.success === false) throw new Error(data.error || `Could not ${kind}`);
            }
        } catch (e: any) {
            setError(e?.message || `Could not ${kind}`);
        } finally {
            setBusy(null);
        }
    }, [processId]);

    const changeSpeed = async (value: number) => {
        const previous = speed;
        setSpeed(value);
        setSpeedNote(null);
        const res = await emitWithAck('update_execution_delays', { campaignId, speed: value });
        if (!res.ok) { setSpeed(previous); setError(res.error || 'Speed not changed'); return; }
        setSpeed(res.speed);
        setSpeedNote(`${(res.delayMinMs / 1000).toFixed(1)}–${(res.delayMaxMs / 1000).toFixed(1)} s between messages`);
    };

    const saveText = async () => {
        if (!draft.trim()) { setError('Message cannot be empty'); return; }
        setSaving(true);
        setError(null);
        const res = await emitWithAck('update_campaign_content', { id, campaignId, source, text: draft });
        setSaving(false);
        if (!res.ok) { setError(res.error || 'Message not saved'); return; }
        setLiveText(draft);
        setEditing(false);
    };

    if (!isOpen) return null;

    if (isMinimized) {
        const r = 14;
        const c = 2 * Math.PI * r;
        return (
            // phone: under the top bar (the countdown popup uses the bottom); desktop: bottom centre
            <div className="fixed top-16 sm:top-auto sm:bottom-6 left-1/2 -translate-x-1/2 z-[100]">
                <motion.button
                    initial={{ y: 40, opacity: 0 }}
                    animate={{ y: 0, opacity: 1 }}
                    onClick={() => setIsMinimized(false)}
                    aria-label={`Open progress: ${title}, ${progress}%`}
                    className="flex items-center gap-3 pl-2 pr-4 py-2 bg-zinc-900/95 backdrop-blur-xl border border-wa-teal/30 rounded-full shadow-2xl group"
                >
                    <span className="relative w-10 h-10 flex-shrink-0">
                        <svg className="w-full h-full -rotate-90" viewBox="0 0 40 40">
                            <circle cx="20" cy="20" r={r} className="stroke-white/10 fill-transparent" strokeWidth="3" />
                            <circle cx="20" cy="20" r={r} className="stroke-wa-teal fill-transparent transition-[stroke-dashoffset] duration-500" strokeWidth="3"
                                strokeDasharray={c} strokeDashoffset={c * (1 - progress / 100)} strokeLinecap="round" />
                        </svg>
                        <span className="absolute inset-0 flex items-center justify-center">
                            {processing ? <Activity size={12} className={`text-wa-teal ${isPaused ? '' : 'animate-pulse'}`} />
                                : status === 'completed' ? <CheckCircle2 size={12} className="text-emerald-400" /> : <AlertCircle size={12} className="text-rose-400" />}
                        </span>
                    </span>
                    <span className="text-left">
                        <span className="block text-[10px] font-black text-white uppercase tracking-widest truncate max-w-[140px]">{title}</span>
                        <span className="block text-[10px] font-bold text-wa-teal/90 tabular-nums">
                            {progress}% · {current}/{total}{isPaused ? ' · paused' : etaMs > 0 ? ` · ${formatDuration(etaMs)}` : ''}
                        </span>
                    </span>
                    <Maximize2 size={14} className="text-white/40 group-hover:text-white" />
                </motion.button>
            </div>
        );
    }

    const shownRecipients = recipientCount ?? recipients?.length ?? 0;

    return (
        <>
            <div className="fixed inset-0 z-[100] flex items-center justify-center p-2 sm:p-4">
                <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="absolute inset-0 bg-black/50 backdrop-blur-md"
                    onClick={processing ? () => setIsMinimized(true) : onClose} />

                <motion.div
                    ref={dialogRef}
                    role="dialog"
                    aria-modal="true"
                    aria-labelledby="process-modal-title"
                    initial={{ opacity: 0, scale: 0.96, y: 20 }}
                    animate={{ opacity: 1, scale: 1, y: 0 }}
                    className="relative w-full max-w-2xl max-h-[94vh] bg-surface-2 text-ink rounded-3xl sm:rounded-[2.5rem] shadow-2xl overflow-hidden flex flex-col border border-line"
                >
                    <div className="absolute top-0 left-0 w-full h-1 bg-surface-3">
                        <div className={`h-full transition-[width] duration-500 ${status === 'failed' ? 'bg-rose-500' : 'bg-wa-teal'}`} style={{ width: `${progress}%` }} />
                    </div>

                    {/* Header */}
                    <div className="px-4 sm:px-8 py-4 flex justify-between items-center gap-3 border-b border-line">
                        <div className="flex items-center gap-3 min-w-0">
                            <div className={`p-2.5 rounded-2xl text-white shrink-0 ${status === 'completed' ? 'bg-emerald-500' : status === 'failed' ? 'bg-rose-500' : isPaused ? 'bg-amber-500' : 'bg-wa-teal'}`}>
                                {processing ? <Activity className={isPaused ? '' : 'animate-pulse'} size={18} /> : status === 'completed' ? <CheckCircle2 size={18} /> : <AlertCircle size={18} />}
                            </div>
                            <div className="min-w-0">
                                <h3 id="process-modal-title" className="text-base sm:text-lg font-black leading-tight truncate">{title}</h3>
                                <p className="text-[11px] font-bold text-mut tabular-nums">
                                    {current} / {total}{processing && isPaused ? ' · Paused' : ''}{!processing ? ` · ${status === 'completed' ? 'Finished' : 'Stopped'}` : ''}
                                </p>
                            </div>
                        </div>
                        <div className="flex items-center gap-2 shrink-0">
                            <button onClick={() => setIsMinimized(true)} aria-label="Minimise" title="Minimise (Esc)" className="p-2 border border-line rounded-xl text-mut hover:text-ink"><Minimize2 size={16} /></button>
                            {!processing && <button onClick={onClose} aria-label="Close" className="p-2 border border-line rounded-xl text-mut hover:text-rose-600"><X size={18} /></button>}
                        </div>
                    </div>

                    <div className="px-4 sm:px-8 py-5 flex-1 overflow-y-auto custom-scrollbar flex flex-col gap-5 min-h-0">
                        {/* Numbers */}
                        <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 sm:gap-3">
                            <Stat label="Progress" value={`${progress}%`} />
                            <Stat label="Sent" value={sentCount} tone="text-emerald-600" />
                            <Stat label="Failed" value={failCount} tone={failCount ? 'text-rose-600' : 'text-mut'} />
                            <Stat label={etaAt ? 'Finishes in' : 'Time left'} value={processing ? (isPaused ? '—' : etaMs > 0 ? formatDuration(etaMs) : '…') : '—'} />
                        </div>

                        {error && (
                            <div role="alert" className="flex items-start justify-between gap-3 px-4 py-3 rounded-2xl bg-rose-500/10 border border-rose-500/30 text-rose-600 text-xs font-bold">
                                <span>{error}</span>
                                <button onClick={() => setError(null)} aria-label="Dismiss" className="shrink-0"><X size={14} /></button>
                            </div>
                        )}

                        {processing && waitLine && (
                            <div className="px-4 py-3 rounded-2xl bg-amber-500/10 border border-amber-500/30 text-amber-700 dark:text-amber-300 text-xs font-bold tabular-nums">{waitLine}</div>
                        )}

                        {/* Safety + speed (campaigns only) */}
                        {processing && (antiBan || isScheduled) && (
                            <div className="space-y-3">
                                <div className="flex items-center gap-2 px-1">
                                    <Shield size={14} className="text-amber-500" />
                                    <span className="text-[10px] font-black text-mut uppercase tracking-[0.2em]">Safety</span>
                                </div>
                                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 sm:gap-3">
                                    <div className="p-4 rounded-2xl bg-surface-3 border border-line flex items-center justify-between sm:block">
                                        <span className="flex items-center gap-1.5 text-[9px] font-black uppercase text-emerald-600"><Zap size={12} /> Daily limit</span>
                                        <span className="text-lg font-black tabular-nums">{antiBan?.quota?.sent ?? 0}<span className="text-[11px] text-mut"> / {antiBan?.quota?.limit || '∞'}</span></span>
                                    </div>
                                    <div className="p-4 rounded-2xl bg-surface-3 border border-line flex items-center justify-between sm:block">
                                        <span className="flex items-center gap-1.5 text-[9px] font-black uppercase text-indigo-600"><Layers size={12} /> Batch</span>
                                        <span className="text-lg font-black tabular-nums">
                                            {statusDetail === 'batch_break' ? formatDuration(left(breakEndsAt)) : antiBan?.batchProgress ? `${antiBan.batchProgress.current}/${antiBan.batchProgress.total}` : 'On'}
                                        </span>
                                    </div>
                                    <div className="p-4 rounded-2xl bg-surface-3 border border-line flex items-center justify-between sm:block">
                                        <span className="flex items-center gap-1.5 text-[9px] font-black uppercase text-amber-600"><Cpu size={12} /> Next message</span>
                                        <span className="text-lg font-black tabular-nums">{statusDetail === 'jitter_wait' ? formatDuration(left(antiBan?.jitter?.expiresAt)) : 'Now'}</span>
                                    </div>
                                </div>

                                {isScheduled && campaignId !== undefined && (
                                    <div className="p-4 rounded-2xl bg-surface-3 border border-line">
                                        <div className="flex items-center justify-between gap-3 mb-2">
                                            <span className="flex items-center gap-1.5 text-[9px] font-black uppercase text-indigo-600"><Gauge size={12} /> Speed</span>
                                            <span className="text-[11px] font-bold text-mut">{speedNote || 'Never faster than 5 s between messages'}</span>
                                        </div>
                                        <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Sending speed">
                                            {SPEEDS.map((s) => (
                                                <button key={s} role="radio" aria-checked={speed === s} onClick={() => changeSpeed(s)}
                                                    className={`px-3 py-1.5 rounded-xl text-[11px] font-black border transition-colors ${speed === s ? 'bg-indigo-600 text-white border-indigo-600' : 'bg-surface-2 text-mut border-line hover:text-ink'}`}>
                                                    {s}×
                                                </button>
                                            ))}
                                        </div>
                                    </div>
                                )}

                                {(isScheduled || (!!id && !!antiBan)) && (
                                    <div className="p-4 rounded-2xl bg-surface-3 border border-line">
                                        <div className="flex items-center justify-between mb-2 gap-2">
                                            <span className="flex items-center gap-1.5 text-[9px] font-black uppercase text-wa-teal"><MessageSquare size={12} /> Message (live)</span>
                                            {!editing ? (
                                                <button onClick={() => { setDraft(liveText); setEditing(true); }} className="text-[10px] font-black uppercase text-mut hover:text-wa-teal px-2 py-1 rounded-lg border border-line">Edit</button>
                                            ) : (
                                                <div className="flex items-center gap-2">
                                                    <button onClick={() => { setDraft(liveText); setEditing(false); }} disabled={saving} className="text-[10px] font-black uppercase text-mut px-2 py-1 rounded-lg border border-line">Cancel</button>
                                                    <button onClick={saveText} disabled={saving || !draft.trim() || draft === liveText}
                                                        className="text-[10px] font-black uppercase text-white bg-wa-teal disabled:opacity-50 px-2 py-1 rounded-lg flex items-center gap-1">
                                                        {saving && <Loader2 size={10} className="animate-spin" />} Save
                                                    </button>
                                                </div>
                                            )}
                                        </div>
                                        {editing ? (
                                            <>
                                                <textarea value={draft} onChange={(e) => setDraft(e.target.value)} aria-label="Campaign message"
                                                    className="w-full bg-surface-2 border border-line rounded-xl p-3 text-xs leading-relaxed resize-y h-24 focus:border-wa-teal outline-none" />
                                                <div className="flex justify-between text-[10px] font-bold text-mut mt-1">
                                                    <span>Applies from the next message. Variables like {'{{name}}'} still work.</span>
                                                    <span className="tabular-nums">{draft.length}</span>
                                                </div>
                                            </>
                                        ) : (
                                            <p className="text-xs text-mut leading-relaxed line-clamp-3 whitespace-pre-wrap">{liveText || 'No message text'}</p>
                                        )}
                                    </div>
                                )}
                            </div>
                        )}

                        {/* Terminal / recipients */}
                        <div className="flex flex-col flex-1 min-h-[280px]">
                            <div className="flex bg-surface-3 p-1 rounded-2xl gap-1 mb-3 border border-line" role="tablist">
                                <button role="tab" aria-selected={activeTab === 'logs'} onClick={() => setActiveTab('logs')} className={`flex-1 py-2.5 rounded-xl text-[10px] font-black uppercase tracking-widest ${activeTab === 'logs' ? 'bg-surface-2 text-wa-teal shadow' : 'text-mut'}`}>Log</button>
                                <button role="tab" aria-selected={activeTab === 'contacts'} onClick={() => setActiveTab('contacts')} className={`flex-1 py-2.5 rounded-xl text-[10px] font-black uppercase tracking-widest ${activeTab === 'contacts' ? 'bg-surface-2 text-wa-teal shadow' : 'text-mut'}`}>
                                    Recipients{shownRecipients ? ` (${shownRecipients})` : ''}
                                </button>
                            </div>
                            <div className="flex-1 min-h-0 relative">
                                {activeTab === 'logs' ? (
                                    <div ref={logContainerRef} onScroll={onLogScroll} aria-live="polite"
                                        className="h-full max-h-[40vh] overflow-y-auto custom-scrollbar p-4 sm:p-5 bg-zinc-950 rounded-2xl border border-zinc-800 font-mono text-[11px]">
                                        {logs.map((log, i) => <LogRow key={log.id} log={log} n={i + 1} />)}
                                        {processing && <span className="text-emerald-500 ml-10 animate-pulse">█</span>}
                                    </div>
                                ) : (
                                    <div className="h-full max-h-[40vh] overflow-y-auto custom-scrollbar p-3 bg-surface-3 rounded-2xl border border-line space-y-2">
                                        {!recipients || recipients.length === 0 ? (
                                            <p className="py-10 text-center text-sm text-mut">No recipients yet</p>
                                        ) : (
                                            <>
                                                {shownRecipients > recipients.length && (
                                                    <p className="text-[10px] font-bold text-mut text-center">Showing the latest {recipients.length} of {shownRecipients}</p>
                                                )}
                                                {recipients.map((r, i) => {
                                                    const ok = r.status === 'success';
                                                    const tone = ok ? 'text-emerald-600 bg-emerald-500/10' : r.status === 'warning' ? 'text-amber-600 bg-amber-500/10' : 'text-rose-600 bg-rose-500/10';
                                                    return (
                                                        <div key={`${r.phone}-${r.timestamp}-${i}`} className="bg-surface-2 p-3 rounded-2xl border border-line flex items-center justify-between gap-3">
                                                            <div className="flex items-center gap-3 min-w-0">
                                                                <span className={`w-8 h-8 rounded-xl flex items-center justify-center shrink-0 ${tone}`}>{ok ? <CheckCircle2 size={14} /> : <AlertCircle size={14} />}</span>
                                                                <div className="min-w-0">
                                                                    <p className="font-black text-sm truncate">{r.name}</p>
                                                                    <p className="text-[10px] font-bold text-mut">{r.phone}</p>
                                                                </div>
                                                            </div>
                                                            <div className="text-right shrink-0">
                                                                <span className={`text-[9px] font-black uppercase px-2 py-0.5 rounded-lg ${tone}`}>{ok ? 'sent' : r.status === 'warning' ? 'skipped' : 'failed'}</span>
                                                                <p className="text-[9px] text-mut mt-1 font-bold">{new Date(r.timestamp).toLocaleTimeString()}</p>
                                                            </div>
                                                        </div>
                                                    );
                                                })}
                                            </>
                                        )}
                                    </div>
                                )}
                                {activeTab === 'logs' && hasNewLogs && (
                                    <button onClick={scrollToBottom} className="absolute bottom-4 right-4 z-10 bg-wa-teal text-white px-3 py-1.5 rounded-full shadow-xl flex items-center gap-1.5 text-[10px] font-black uppercase">
                                        <ChevronDown size={14} /> New lines
                                    </button>
                                )}
                            </div>
                        </div>
                    </div>

                    {/* Actions */}
                    <div className="px-4 sm:px-8 py-4 bg-surface-3 border-t border-line flex items-center justify-center gap-3">
                        {processing ? (
                            <div className="flex gap-3 w-full max-w-sm">
                                {isPaused ? (
                                    <button onClick={() => run('resume', onResume)} disabled={!!busy} className="flex-[2] py-3 bg-indigo-600 disabled:opacity-60 text-white rounded-2xl font-black text-xs uppercase tracking-widest flex items-center justify-center gap-2">
                                        {busy === 'resume' && <Loader2 size={14} className="animate-spin" />} Resume
                                    </button>
                                ) : (
                                    <button onClick={() => run('pause', onPause)} disabled={!!busy} className="flex-[2] py-3 bg-amber-500 disabled:opacity-60 text-white rounded-2xl font-black text-xs uppercase tracking-widest flex items-center justify-center gap-2">
                                        {busy === 'pause' && <Loader2 size={14} className="animate-spin" />} Pause
                                    </button>
                                )}
                                <button onClick={() => setConfirmStop(true)} disabled={!!busy} className="flex-1 py-3 bg-surface-2 border border-rose-300 text-rose-600 rounded-2xl font-black text-xs uppercase tracking-widest hover:bg-rose-500 hover:text-white transition-colors flex items-center justify-center gap-2">
                                    {busy === 'stop' && <Loader2 size={14} className="animate-spin" />} Stop
                                </button>
                            </div>
                        ) : (
                            <button onClick={onClose} className="w-full max-w-sm py-3.5 bg-ink text-surface-2 rounded-2xl font-black text-xs uppercase tracking-widest">Close</button>
                        )}
                    </div>
                </motion.div>
            </div>

            <ConfirmationModal
                isOpen={confirmStop}
                onClose={() => setConfirmStop(false)}
                onConfirm={() => { setConfirmStop(false); run('stop', onStop); }}
                title="Stop this run?"
                message="No more messages will be sent. Messages already sent stay sent."
                confirmText="Stop"
                type="danger"
            />
        </>
    );
};

export default ProcessModal;
