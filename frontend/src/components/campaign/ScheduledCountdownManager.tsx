import React, { useEffect, useMemo, useRef, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Clock, Play, Pause, X, Target, AlertTriangle, Minimize2, Edit3, Check, Wifi, WifiOff, RefreshCw } from 'lucide-react';
import { ScheduledCampaign } from './types';
import ConfirmationModal from '../common/ConfirmationModal';
import { apiFetch } from '../../services/apiClient';

/**
 * Countdown for the next waiting campaign (bottom-right). It opens by itself only in the last 30 minutes
 * before launch (or when the campaign is paused); otherwise it stays a small pill. The progress dialog's
 * pill sits bottom-left, so the two never cover each other.
 */

interface Props {
    campaigns: ScheduledCampaign[];
    onPause: (id: number) => void;
    onResume: (id: number, additionalMinutes?: number) => void;
    onCancel: (id: number) => void;
}

const OPEN_BEFORE_MS = 30 * 60 * 1000;
const URGENT_MS = 2 * 60 * 1000;

/** 2d 3h 04m · 1h 05m 09s · 4m 09s · Starting… */
export function formatCountdown(ms: number): string {
    if (!Number.isFinite(ms) || ms <= 0) return 'Starting…';
    const total = Math.floor(ms / 1000);
    const d = Math.floor(total / 86400);
    const h = Math.floor((total % 86400) / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    const pad = (n: number) => String(n).padStart(2, '0');
    if (d > 0) return `${d}d ${h}h ${pad(m)}m`;
    if (h > 0) return `${h}h ${pad(m)}m ${pad(s)}s`;
    return `${m}m ${pad(s)}s`;
}

const updateCampaign = async (id: number, data: { message?: string; scheduled_at?: string }) => {
    const res = await apiFetch(`/api/campaigns/scheduled/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(data),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.success === false) throw new Error(body.error || 'Update failed');
};

/** Overlap button (F3): the server moves the campaign to the first time ≥ 5 min from every other waiting one. */
const clearOverlap = async (id: number) => {
    const res = await apiFetch(`/api/campaigns/scheduled/${id}/clear-overlap`, { method: 'PATCH' });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || body.success === false) throw new Error(body.error || 'Update failed');
};

const readCollapsed = (): Record<string, boolean> => {
    try { return JSON.parse(localStorage.getItem('countdown.collapsed') || '{}') || {}; } catch { return {}; }
};
const writeCollapsed = (v: Record<string, boolean>) => {
    try { localStorage.setItem('countdown.collapsed', JSON.stringify(v)); } catch { /* private mode */ }
};

const ScheduledCountdownManager: React.FC<Props> = ({ campaigns, onPause, onResume, onCancel }) => {
    const [now, setNow] = useState(Date.now());
    const [collapsed, setCollapsed] = useState<Record<string, boolean>>(readCollapsed);
    const [isEditing, setIsEditing] = useState(false);
    const [editMessage, setEditMessage] = useState('');
    const [isUpdating, setIsUpdating] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [showConfirmCancel, setShowConfirmCancel] = useState(false);
    const [preFlightStatus, setPreFlightStatus] = useState<'idle' | 'checking' | 'warning' | 'error' | 'ok'>('idle');
    const [preFlightError, setPreFlightError] = useState<string | null>(null);
    const preFlightChecked = useRef(false);

    // The soonest waiting (or paused) campaign
    const activeCampaign = useMemo(() => campaigns
        .filter((c) => c.status === 'pending' || c.status === 'paused')
        .sort((a, b) => Date.parse(a.scheduled_at) - Date.parse(b.scheduled_at))[0], [campaigns]);

    const msUntil = activeCampaign ? Date.parse(activeCampaign.scheduled_at) - now : Infinity;
    const isPaused = activeCampaign?.status === 'paused';
    const isUrgent = !isPaused && msUntil > 0 && msUntil <= URGENT_MS;
    const key = activeCampaign ? String(activeCampaign.id) : '';
    // Opens itself in the last 30 minutes or when paused, unless the user minimised this campaign
    const autoOpen = isPaused || msUntil <= OPEN_BEFORE_MS;
    const expanded = !!activeCampaign && (collapsed[key] === undefined ? autoOpen : !collapsed[key]);

    // 1 s clock while the countdown is visible in seconds, 30 s otherwise
    const fast = expanded || msUntil <= 60 * 60 * 1000;
    useEffect(() => {
        if (!activeCampaign) return;
        setNow(Date.now());
        const t = setInterval(() => setNow(Date.now()), fast ? 1000 : 30000);
        return () => clearInterval(t);
    }, [fast, activeCampaign?.id]);

    useEffect(() => {
        setEditMessage(activeCampaign?.message || '');
        setIsEditing(false);
        setError(null);
        preFlightChecked.current = false;
    }, [activeCampaign?.id]);

    const runPreFlight = async () => {
        setPreFlightStatus('checking');
        setPreFlightError(null);
        try {
            const res = await apiFetch('/api/system/status');
            const data = await res.json();
            if (data.whatsapp === 'ready') setPreFlightStatus('ok');
            else if (data.whatsapp === 'qr' || data.whatsapp === 'initial') {
                setPreFlightStatus('error');
                setPreFlightError('WhatsApp is not connected. Launch may fail.');
            } else {
                setPreFlightStatus('warning');
                setPreFlightError(`WhatsApp is in state: ${data.whatsapp}`);
            }
        } catch {
            setPreFlightStatus('error');
            setPreFlightError('Could not reach the server for a system check.');
        }
        setTimeout(() => setPreFlightStatus((prev) => (prev === 'ok' ? 'idle' : prev)), 5000);
    };

    // System check 10 s before launch
    useEffect(() => {
        if (!activeCampaign || isPaused) return;
        if (msUntil > 0 && msUntil <= 10000 && !preFlightChecked.current) {
            preFlightChecked.current = true;
            runPreFlight();
        }
        if (msUntil > 15000) preFlightChecked.current = false;
    }, [msUntil, activeCampaign, isPaused]);

    if (!activeCampaign) return null;

    const setCollapsedFor = (value: boolean) => {
        const next = { ...collapsed, [key]: value };
        // keep only campaigns that are still waiting
        const waiting = new Set(campaigns.map((c) => String(c.id)));
        Object.keys(next).forEach((k) => { if (!waiting.has(k)) delete next[k]; });
        setCollapsed(next);
        writeCollapsed(next);
    };

    const overlapCampaign = campaigns.find((c) => c.id !== activeCampaign.id && c.status === 'pending'
        && Math.abs(Date.parse(c.scheduled_at) - Date.parse(activeCampaign.scheduled_at)) < 5 * 60 * 1000);

    const save = async (data: { message?: string; scheduled_at?: string } | 'clear-overlap', done?: () => void) => {
        setIsUpdating(true);
        setError(null);
        try {
            await (data === 'clear-overlap' ? clearOverlap(activeCampaign.id) : updateCampaign(activeCampaign.id, data));
            done?.();
        } catch (e: any) {
            setError(e?.message || 'Update failed');
        } finally {
            setIsUpdating(false);
        }
    };

    const countdown = isPaused ? 'Paused' : formatCountdown(msUntil);

    if (!expanded) {
        return (
            <div className="fixed bottom-4 right-4 sm:bottom-6 sm:right-6 z-[90]">
                <motion.button
                    initial={{ y: 30, opacity: 0 }}
                    animate={{ y: 0, opacity: 1 }}
                    onClick={() => setCollapsedFor(false)}
                    aria-label={`Next campaign ${activeCampaign.name}, ${countdown}`}
                    className="flex items-center gap-2.5 pl-2 pr-4 py-2 bg-surface-2/95 backdrop-blur-xl border border-line rounded-full shadow-xl text-ink"
                >
                    <span className={`p-2 rounded-full text-white ${isUrgent ? 'bg-rose-500' : isPaused ? 'bg-amber-500' : 'bg-indigo-500'}`}><Clock size={14} /></span>
                    <span className="text-left">
                        <span className="block text-[10px] font-black uppercase tracking-widest text-mut truncate max-w-[150px]">{activeCampaign.name}</span>
                        <span className="block text-xs font-black tabular-nums">{countdown}</span>
                    </span>
                </motion.button>
            </div>
        );
    }

    // Ring: share of the waiting time that is left
    const createdAt = activeCampaign.created_at ? Date.parse(activeCampaign.created_at) : Date.parse(activeCampaign.scheduled_at) - 10 * 60 * 1000;
    const totalDuration = Math.max(1, Date.parse(activeCampaign.scheduled_at) - createdAt);
    const ringShare = Math.min(1, Math.max(0, msUntil) / totalDuration);
    const radius = 60;
    const circumference = 2 * Math.PI * radius;
    const ringColor = isPaused ? '#f59e0b' : msUntil < 10000 ? '#f43f5e' : msUntil < 60000 ? '#fbbf24' : '#34d399';

    return (
        <div className="fixed bottom-4 right-4 left-4 sm:left-auto sm:bottom-6 sm:right-6 z-[90]">
            <motion.div
                role="region"
                aria-label="Next scheduled campaign"
                initial={{ opacity: 0, y: 20, scale: 0.97 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={{ type: 'spring', stiffness: 300, damping: 28 }}
                className={`relative w-full sm:w-[360px] bg-surface-2/95 backdrop-blur-2xl rounded-[2rem] shadow-2xl border overflow-hidden text-ink ${isUrgent ? 'border-rose-400/60' : 'border-line'}`}
            >
                <AnimatePresence>
                    {preFlightStatus !== 'idle' && (
                        <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }}
                            className={`px-5 py-2 flex items-center justify-between gap-3 border-b text-[10px] font-bold uppercase tracking-widest
                                ${preFlightStatus === 'checking' ? 'bg-indigo-500/10 border-indigo-500/20 text-indigo-500' : ''}
                                ${preFlightStatus === 'ok' ? 'bg-emerald-500/10 border-emerald-500/20 text-emerald-600' : ''}
                                ${preFlightStatus === 'warning' ? 'bg-amber-500/10 border-amber-500/20 text-amber-600' : ''}
                                ${preFlightStatus === 'error' ? 'bg-rose-500/10 border-rose-500/20 text-rose-600' : ''}`}>
                            <span className="flex items-center gap-2">
                                {preFlightStatus === 'checking' && <RefreshCw size={12} className="animate-spin" />}
                                {preFlightStatus === 'ok' && <Wifi size={12} />}
                                {(preFlightStatus === 'warning' || preFlightStatus === 'error') && <WifiOff size={12} />}
                                {preFlightStatus === 'checking' ? 'System check…' : (preFlightError || 'System ready')}
                            </span>
                            {preFlightStatus === 'error' && <button onClick={runPreFlight} className="hover:underline">Retry</button>}
                        </motion.div>
                    )}
                </AnimatePresence>

                <div className={`h-1 ${isUrgent ? 'bg-rose-500 animate-pulse' : isPaused ? 'bg-amber-500' : 'bg-indigo-500'}`} />
                <div className="p-5 sm:p-6">
                    <div className="flex items-center justify-between gap-3 mb-3">
                        <div className="flex items-center gap-3 min-w-0">
                            <div className={`p-2.5 rounded-2xl text-white shrink-0 ${isUrgent ? 'bg-rose-500' : isPaused ? 'bg-amber-500' : 'bg-indigo-500'}`}><Clock size={18} /></div>
                            <div className="min-w-0">
                                <p className="text-[9px] font-black text-mut uppercase tracking-widest">{isPaused ? 'Paused' : 'Next campaign'}</p>
                                <h3 className="text-sm font-black leading-tight truncate">{activeCampaign.name}</h3>
                            </div>
                        </div>
                        <div className="flex items-center gap-1 shrink-0">
                            <button onClick={() => setIsEditing((v) => !v)} className="p-2 hover:bg-surface-3 rounded-full text-mut" title="Edit message" aria-label="Edit message"><Edit3 size={15} /></button>
                            <button onClick={() => setCollapsedFor(true)} className="p-2 hover:bg-surface-3 rounded-full text-mut" title="Minimise" aria-label="Minimise"><Minimize2 size={15} /></button>
                        </div>
                    </div>

                    {error && (
                        <div role="alert" className="mb-3 px-3 py-2 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-600 text-[11px] font-bold flex justify-between gap-2">
                            <span>{error}</span><button onClick={() => setError(null)} aria-label="Dismiss"><X size={12} /></button>
                        </div>
                    )}

                    {overlapCampaign && !isEditing && (
                        <div className="mb-3 p-2.5 bg-amber-500/10 border border-amber-500/30 rounded-xl flex items-center justify-between gap-2">
                            <span className="flex items-center gap-2 min-w-0 text-[10px] font-bold text-amber-700 dark:text-amber-300">
                                <AlertTriangle size={14} className="shrink-0" />
                                <span className="truncate">Starts within 5 min of "{overlapCampaign.name}"</span>
                            </span>
                            <button
                                onClick={() => save('clear-overlap')}
                                disabled={isUpdating}
                                title={`Start this campaign 5 min after "${overlapCampaign.name}" (and clear of any other)`}
                                className="px-2.5 py-1 bg-amber-500 text-white rounded-lg text-[10px] font-black uppercase shrink-0 disabled:opacity-60">
                                {isUpdating ? '…' : 'Move after'}
                            </button>
                        </div>
                    )}

                    <div className="relative flex justify-center items-center mb-4">
                        <svg className="w-40 h-40 -rotate-90" viewBox="0 0 192 192">
                            <circle cx="96" cy="96" r={radius} fill="none" strokeWidth="8" style={{ stroke: 'var(--color-line)' }} />
                            <circle cx="96" cy="96" r={radius} fill="none" strokeWidth="8" strokeLinecap="round" stroke={ringColor}
                                strokeDasharray={circumference} strokeDashoffset={circumference * (1 - ringShare)}
                                style={{ transition: 'stroke-dashoffset 1s linear, stroke 0.5s' }} />
                        </svg>
                        <div className="absolute inset-0 flex flex-col items-center justify-center text-center px-6" aria-live="polite">
                            {isUrgent && <span className="text-rose-500 text-[9px] font-black uppercase tracking-widest mb-1">Launching</span>}
                            <p className={`${countdown.length > 9 ? 'text-xl' : 'text-3xl'} font-black tracking-tight tabular-nums ${isUrgent ? 'text-rose-600' : isPaused ? 'text-amber-600' : 'text-indigo-600'}`}>
                                {countdown}
                            </p>
                            <p className="text-[10px] text-mut font-bold uppercase tracking-widest">
                                {new Date(activeCampaign.scheduled_at).toLocaleString([], { weekday: 'short', hour: '2-digit', minute: '2-digit' })}
                            </p>
                        </div>
                    </div>

                    <AnimatePresence>
                        {isEditing && (
                            <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="mb-4 overflow-hidden">
                                <textarea value={editMessage} onChange={(e) => setEditMessage(e.target.value)} aria-label="Campaign message"
                                    className="w-full h-24 p-3 bg-surface-3 border border-line rounded-2xl text-xs focus:outline-none focus:border-indigo-500 resize-none" />
                                <div className="flex justify-end gap-2 mt-2">
                                    <button onClick={() => { setEditMessage(activeCampaign.message || ''); setIsEditing(false); }} className="px-3 py-1.5 bg-surface-3 border border-line rounded-xl text-[10px] font-black uppercase">Cancel</button>
                                    <button onClick={() => save({ message: editMessage }, () => setIsEditing(false))} disabled={isUpdating || !editMessage.trim()}
                                        className="px-3 py-1.5 bg-indigo-600 text-white rounded-xl text-[10px] font-black uppercase flex items-center gap-1 disabled:opacity-60">
                                        {isUpdating ? '…' : <><Check size={12} /> Save</>}
                                    </button>
                                </div>
                            </motion.div>
                        )}
                    </AnimatePresence>

                    <p className="mb-4 text-xs text-mut font-medium flex items-center gap-2">
                        <Target size={12} className="text-indigo-400" />
                        <span className="truncate">{activeCampaign.target_name || 'Recipients'}</span>
                        <span className="w-1 h-1 rounded-full bg-mut/40" />
                        <span className="tabular-nums shrink-0">{activeCampaign.total_recipients} contacts</span>
                    </p>

                    <div className="flex gap-2">
                        {isPaused ? (
                            <button onClick={() => onResume(activeCampaign.id)} className="flex-1 flex items-center justify-center gap-2 py-3 bg-emerald-500/10 hover:bg-emerald-500/20 text-emerald-600 rounded-2xl font-black text-xs uppercase tracking-wider border border-emerald-500/30">
                                <Play size={14} /> Resume
                            </button>
                        ) : (
                            <button onClick={() => onPause(activeCampaign.id)} className="flex-1 flex items-center justify-center gap-2 py-3 bg-amber-500/10 hover:bg-amber-500/20 text-amber-600 rounded-2xl font-black text-xs uppercase tracking-wider border border-amber-500/30">
                                <Pause size={14} /> Pause
                            </button>
                        )}
                        <button onClick={() => setShowConfirmCancel(true)} className="flex-1 flex items-center justify-center gap-2 py-3 bg-rose-500/10 hover:bg-rose-500/20 text-rose-600 rounded-2xl font-black text-xs uppercase tracking-wider border border-rose-500/30">
                            <X size={14} /> Cancel
                        </button>
                    </div>
                </div>
            </motion.div>

            <ConfirmationModal
                isOpen={showConfirmCancel}
                onClose={() => setShowConfirmCancel(false)}
                onConfirm={() => { setShowConfirmCancel(false); onCancel(activeCampaign.id); }}
                title="Cancel this campaign?"
                message="It will not start, and nothing will be sent. This cannot be undone."
                confirmText="Cancel campaign"
                type="danger"
            />
        </div>
    );
};

export default ScheduledCountdownManager;
