import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import {
    Clock, ChevronDown, XCircle, Loader2, Pause, Play, Zap, Info,
    CheckCircle2, AlertCircle, History, ChevronRight, Terminal,
    Send, AlertTriangle, Trash2
} from 'lucide-react';
import { ScheduledCampaign } from './types';
import { Socket } from 'socket.io-client';
import CampaignDetailsModal from './CampaignDetailsModal';
import ConfirmationModal from '../common/ConfirmationModal';
import { apiFetch } from '../../services/apiClient';

interface ScheduledQueueProps {
    showScheduleQueue: boolean;
    setShowScheduleQueue: (show: boolean) => void;
    /** Inside the Campaign page tabs: no own collapsible header (the page shows the section title). */
    embedded?: boolean;
    socket: Socket | null;
    scheduledCampaigns: ScheduledCampaign[];
    onPause: (id: number) => Promise<void>;
    onResume: (id: number) => Promise<void>;
    onCancel: (id: number) => Promise<void>;
    campaignExecution?: any; // live execution state from parent
}

interface HistoryCampaign {
    id: number;
    name: string;
    status: string;
    sent_count: number;
    fail_count: number;
    total_recipients: number;
    scheduled_at: string;
    target_name?: string;
    message?: string;
    target_type?: string;
}

const formatCountdown = (targetDate: string) => {
    const total = Date.parse(targetDate) - Date.now();
    if (total <= 0) return 'Starting...';
    const seconds = Math.floor((total / 1000) % 60);
    const minutes = Math.floor((total / 1000 / 60) % 60);
    const hours = Math.floor((total / (1000 * 60 * 60)) % 24);
    const parts: string[] = [];
    if (hours > 0) parts.push(`${hours}h`);
    if (minutes > 0 || hours > 0) parts.push(`${minutes}m`);
    parts.push(`${seconds}s`);
    return parts.join(' ');
};

type TabType = 'queue' | 'history';

const ScheduledQueue: React.FC<ScheduledQueueProps> = ({
    showScheduleQueue, setShowScheduleQueue, socket, scheduledCampaigns,
    onPause, onResume, onCancel, campaignExecution, embedded = false
}) => {
    const [isActioning, setIsActioning] = useState<number | null>(null);
    const [now, setNow] = useState(Date.now());
    const [activeTab, setActiveTab] = useState<TabType>('queue');
    const [historyData, setHistoryData] = useState<HistoryCampaign[]>([]);
    const [historyLoading, setHistoryLoading] = useState(false);
    const [deleteLoading, setDeleteLoading] = useState<number | null>(null);
    const [historyError, setHistoryError] = useState<string | null>(null);
    // F4 (2026-12-09): a history delete is permanent (the campaign and its message records), so it asks first
    const [deleteConfirm, setDeleteConfirm] = useState<{ id: number; name: string } | null>(null);
    const [selectedCampaign, setSelectedCampaign] = useState<HistoryCampaign | null>(null);
    const [isDetailsModalOpen, setIsDetailsModalOpen] = useState(false);
    const [confirmModal, setConfirmModal] = useState<{
        isOpen: boolean;
        campaignId: number | null;
        title: string;
        message: string;
    }>({
        isOpen: false,
        campaignId: null,
        title: '',
        message: ''
    });

    useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
    }, []);

    // Fetch history whenever tab switches to history
    const fetchHistory = async () => {
        setHistoryLoading(true);
        try {
            const res = await apiFetch('/api/campaigns/scheduled?all=true');
            const data = await res.json();
            if (data.campaigns) {
                const done = data.campaigns.filter((c: any) =>
                    c.status === 'completed' || c.status === 'failed' || c.status === 'cancelled'
                );
                setHistoryData(done.reverse());
            }
        } catch (err) {
            console.error('Failed to load campaign history', err);
        } finally {
            setHistoryLoading(false);
        }
    };

    useEffect(() => {
        if (showScheduleQueue && activeTab === 'history') {
            fetchHistory();
        }
    }, [showScheduleQueue, activeTab]);

    // Refresh history when a new execution completes
    useEffect(() => {
        if (
            campaignExecution?.status === 'completed' ||
            campaignExecution?.status === 'failed'
        ) {
            fetchHistory();
        }
    }, [campaignExecution?.status]);

    const handlePauseScheduled = async (id: number) => {
        setIsActioning(id);
        try { await onPause(id); } catch (err) { console.error(err); }
        finally { setIsActioning(null); }
    };

    const handleResumeScheduled = async (id: number) => {
        setIsActioning(id);
        try { await onResume(id); } catch (err) { console.error(err); }
        finally { setIsActioning(null); }
    };

    const handleCancelScheduled = async (id: number) => {
        const campaign = scheduledCampaigns.find(c => c.id === id);
        if (!campaign) return;

        // If running, we MUST ask for confirmation for "Force Cancel"
        if (campaign.status === 'running') {
            setConfirmModal({
                isOpen: true,
                campaignId: id,
                title: 'Force Cancel Campaign?',
                message: `The campaign "${campaign.name}" is currently running. Forcing it to stop will prevent any remaining messages from being sent. Proceed?`
            });
            return;
        }

        // Otherwise (pending/paused), proceed normally
        setIsActioning(id);
        try {
            await onCancel(id);
        } catch (err) {
            console.error(err);
        } finally {
            setIsActioning(null);
        }
    };

    const confirmForceCancel = async () => {
        const id = confirmModal.campaignId;
        if (!id) return;

        setConfirmModal(prev => ({ ...prev, isOpen: false }));
        setIsActioning(id);
        try {
            // Force Cancel: Use the unified process cancel endpoint
            const res = await apiFetch(`/api/processes/${id}/cancel`, { method: 'PATCH' });
            const data = await res.json();
            if (data.success) {
                // Success: HUD and Queue will sync via Socket.io automatically
            }
        } catch (err) {
            console.error('Force cancel failed:', err);
        } finally {
            setIsActioning(null);
        }
    };

    // F5 (2026-12-09): the row used to leave the list even when the server refused (apiFetch does not throw on
    // 4xx/5xx). Now it only leaves on success; otherwise the server's reason is shown and the list reloaded.
    const handleDeleteHistory = async (id: number) => {
        setDeleteLoading(id);
        setHistoryError(null);
        try {
            const res = await apiFetch(`/api/campaigns/scheduled/${id}`, { method: 'DELETE' });
            const body = await res.json().catch(() => ({}));
            if (!res.ok || body.success === false) {
                setHistoryError(body.error || `Could not delete (HTTP ${res.status})`);
                fetchHistory();
                return;
            }
            setHistoryData(prev => prev.filter(c => c.id !== id));
        } catch (err: any) {
            setHistoryError(err?.message || 'Could not delete: the server did not answer');
        } finally { setDeleteLoading(null); }
    };

    const pendingCount = scheduledCampaigns.filter(c => c.status === 'pending').length;
    const runningCount = scheduledCampaigns.filter(c => c.status === 'running').length;

    return (
        <>
            <motion.div
                className="glass-card bg-surface-2/80 backdrop-blur-xl rounded-[2.5rem] shadow-2xl border border-white overflow-hidden"
                initial={{ opacity: 0, y: 10 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ delay: 0.2 }}
            >
                {/* Header */}
                {!embedded && (
                <button
                    onClick={() => setShowScheduleQueue(!showScheduleQueue)}
                    className="w-full flex items-center justify-between p-8 hover:bg-indigo-500/30 transition-colors group"
                >
                    <div className="flex items-center gap-5">
                        <div className="p-4 bg-indigo-100 rounded-2xl text-indigo-500 group-hover:bg-indigo-200 transition-colors relative">
                            <Clock size={26} />
                            {runningCount > 0 && (
                                <span className="absolute -top-1 -right-1 w-3.5 h-3.5 bg-green-500 rounded-full border-2 border-white">
                                    <motion.span
                                        animate={{ scale: [1, 1.5, 1] }}
                                        transition={{ repeat: Infinity, duration: 1 }}
                                        className="absolute inset-0 rounded-full bg-green-400 opacity-60"
                                    />
                                </span>
                            )}
                        </div>
                        <div className="text-left">
                            <h2 className="text-2xl font-black text-ink">Scheduled Queue</h2>
                            <div className="flex items-center gap-3 mt-0.5">
                                {pendingCount > 0 && (
                                    <span className="text-[10px] font-bold text-indigo-500 uppercase tracking-widest">
                                        {pendingCount} pending
                                    </span>
                                )}
                                {runningCount > 0 && (
                                    <span className="flex items-center gap-1 text-[10px] font-bold text-green-600 uppercase tracking-widest">
                                        <span className="w-1.5 h-1.5 bg-green-500 rounded-full animate-pulse" />
                                        {runningCount} live
                                    </span>
                                )}
                                {pendingCount === 0 && runningCount === 0 && (
                                    <span className="text-[10px] font-bold text-mut uppercase tracking-widest">
                                        No campaigns running
                                    </span>
                                )}
                            </div>
                        </div>
                    </div>
                    <motion.div animate={{ rotate: showScheduleQueue ? 180 : 0 }} transition={{ duration: 0.2 }}>
                        <ChevronDown size={22} className="text-mut" />
                    </motion.div>
                </button>
                )}

                <AnimatePresence>
                    {showScheduleQueue && (
                        <motion.div
                            initial={{ height: 0, opacity: 0 }}
                            animate={{ height: 'auto', opacity: 1 }}
                            exit={{ height: 0, opacity: 0 }}
                            className="overflow-hidden"
                        >
                            {/* Tab Switcher */}
                            <div className={embedded ? "px-8 pt-6 pb-4" : "px-8 pt-2 pb-4 border-t border-indigo-50"}>
                                <div className="flex bg-surface-3/60/70 rounded-2xl p-1 gap-1">
                                    <button
                                        onClick={() => setActiveTab('queue')}
                                        className={`flex-1 flex items-center justify-center gap-2 py-2.5 rounded-xl text-xs font-black uppercase tracking-wider transition-all ${activeTab === 'queue'
                                            ? 'bg-surface-2 text-indigo-600 shadow-md'
                                            : 'text-mut hover:text-ink/80'
                                            }`}
                                    >
                                        <Clock size={12} />
                                        Queue
                                        {scheduledCampaigns.length > 0 && (
                                            <span className="w-4 h-4 text-[9px] rounded-full bg-indigo-500 text-white flex items-center justify-center font-black">
                                                {scheduledCampaigns.length}
                                            </span>
                                        )}
                                    </button>
                                    <button
                                        onClick={() => setActiveTab('history')}
                                        className={`flex-1 flex items-center justify-center gap-2 py-2.5 rounded-xl text-xs font-black uppercase tracking-wider transition-all ${activeTab === 'history'
                                            ? 'bg-surface-2 text-indigo-600 shadow-md'
                                            : 'text-mut hover:text-ink/80'
                                            }`}
                                    >
                                        <History size={12} />
                                        History
                                        {historyData.length > 0 && (
                                            <span className="w-4 h-4 text-[9px] rounded-full bg-gray-400 text-white flex items-center justify-center font-black">
                                                {historyData.length}
                                            </span>
                                        )}
                                    </button>
                                </div>
                            </div>

                            {/* ── Queue Tab ─────────────────────────────────────── */}
                            {activeTab === 'queue' && (
                                <div className="px-8 pb-8 space-y-3">
                                    {scheduledCampaigns.length === 0 ? (
                                        <div className="text-center py-10">
                                            <div className="w-14 h-14 bg-indigo-500/10 rounded-3xl flex items-center justify-center mx-auto mb-3">
                                                <Clock size={24} className="text-indigo-300" />
                                            </div>
                                            <p className="text-mut font-bold">Queue is empty</p>
                                            <p className="text-mut/70 text-xs mt-1">Schedule a campaign to see it here</p>
                                        </div>
                                    ) : (
                                        scheduledCampaigns.map(sc => {
                                            const isRunning = sc.status === 'running';
                                            const isPaused = sc.status === 'paused';

                                            // Live counts from the real-time execution state
                                            const isLive = campaignExecution?.isActive && campaignExecution?.campaignId === sc.id;
                                            const liveSent = isLive ? campaignExecution.sentCount : sc.sent_count;
                                            const liveFail = isLive ? campaignExecution.failCount : (sc.fail_count || 0);
                                            const progress = sc.total_recipients > 0 ? (liveSent / sc.total_recipients) * 100 : 0;
                                            // Live state, or the saved row (F6: a paused running campaign keeps 'running' + paused_at)
                                            const isExecPaused = (isLive && campaignExecution?.executionState === 'paused') || (isRunning && !!sc.paused_at);

                                            let adjustmentText = '';
                                            if (sc.is_adjusted && sc.original_scheduled_at) {
                                                const original = Date.parse(sc.original_scheduled_at);
                                                const current = Date.parse(sc.scheduled_at);
                                                const diffMin = Math.round((current - original) / 60000);
                                                if (diffMin !== 0) adjustmentText = `${diffMin > 0 ? '+' : ''}${diffMin}m`;
                                            }

                                            return (
                                                <div key={sc.id}
                                                    className={`p-5 rounded-3xl border transition-all group/item
                                                    ${isRunning && !isExecPaused ? 'bg-green-500/50 border-green-100 shadow-green-50 shadow-xl' :
                                                            isExecPaused ? 'bg-amber-500/50 border-amber-100' :
                                                                isPaused ? 'bg-orange-500/50 border-orange-100' :
                                                                    'bg-surface-3/50 border-line/50 hover:bg-surface-2 hover:shadow-xl hover:shadow-indigo-50 hover:border-indigo-100'
                                                        }`}
                                                >
                                                    <div className="flex items-center justify-between gap-4">
                                                        <div className="flex items-center gap-4 flex-1 min-w-0">
                                                            {/* Status Indicator */}
                                                            <div className="relative flex-shrink-0">
                                                                <div className={`w-1.5 h-12 rounded-full ${isRunning && !isExecPaused ? 'bg-green-400 animate-pulse' :
                                                                    isExecPaused ? 'bg-amber-400' :
                                                                        isPaused ? 'bg-orange-400' : 'bg-indigo-400'
                                                                    }`} />
                                                                {isRunning && !isExecPaused && (
                                                                    <div className="absolute inset-0 bg-green-400 rounded-full animate-ping opacity-20" />
                                                                )}
                                                            </div>

                                                            <div className="flex-1 min-w-0">
                                                                <div className="flex items-center gap-2 mb-1 flex-wrap">
                                                                    <p className="font-black text-ink truncate">{sc.name}</p>
                                                                    {isPaused && !isExecPaused && (
                                                                        <span className="px-2 py-0.5 bg-orange-100 text-orange-600 text-[8px] font-black uppercase rounded-full shrink-0">Paused</span>
                                                                    )}
                                                                    {isRunning && !isExecPaused && (
                                                                        <span className="px-2 py-0.5 bg-green-100 text-green-600 text-[8px] font-black uppercase rounded-full shrink-0 flex items-center gap-1">
                                                                            <Zap size={8} fill="currentColor" /> Live
                                                                        </span>
                                                                    )}
                                                                    {isExecPaused && (
                                                                        <span className="px-2 py-0.5 bg-amber-100 text-amber-700 text-[8px] font-black uppercase rounded-full shrink-0">⏸ Exec Paused</span>
                                                                    )}
                                                                    {adjustmentText && (
                                                                        <span className="px-2 py-0.5 bg-indigo-100 text-indigo-600 text-[8px] font-black uppercase rounded-full shrink-0 flex items-center gap-1"
                                                                            title={`Original: ${new Date(sc.original_scheduled_at!).toLocaleTimeString()}`}>
                                                                            <Info size={8} /> {adjustmentText}
                                                                        </span>
                                                                    )}
                                                                </div>

                                                                <div className="flex items-center gap-3 text-[10px] font-bold text-mut uppercase tracking-wider flex-wrap">
                                                                    <span className="flex items-center gap-1 text-indigo-500">
                                                                        <Clock size={9} />
                                                                        {new Date(sc.scheduled_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                                                    </span>
                                                                    {!isRunning && !isPaused && (
                                                                        <span>In <span className="text-ink/80">{formatCountdown(sc.scheduled_at)}</span></span>
                                                                    )}
                                                                    {(isRunning || isPaused) && (
                                                                        <>
                                                                            <span className="text-emerald-600 flex items-center gap-1">
                                                                                <Send size={9} /> {liveSent} sent
                                                                            </span>
                                                                            {liveFail > 0 && (
                                                                                <span className="text-rose-500 flex items-center gap-1">
                                                                                    <AlertTriangle size={9} /> {liveFail} fail
                                                                                </span>
                                                                            )}
                                                                            <span className="text-mut">/ {sc.total_recipients}</span>
                                                                        </>
                                                                    )}
                                                                </div>
                                                            </div>
                                                        </div>

                                                        {/* Action Buttons */}
                                                        <div className="flex items-center gap-1.5 flex-shrink-0">
                                                            {isPaused && !isExecPaused ? (
                                                                <button onClick={() => handleResumeScheduled(sc.id)} disabled={isActioning === sc.id}
                                                                    className="p-3 text-indigo-600 hover:bg-indigo-500/10 rounded-2xl transition-all disabled:opacity-50 active:scale-90" title="Resume">
                                                                    {isActioning === sc.id ? <Loader2 size={18} className="animate-spin" /> : <Play size={18} fill="currentColor" />}
                                                                </button>
                                                            ) : !isRunning && (
                                                                <button onClick={() => handlePauseScheduled(sc.id)} disabled={isActioning === sc.id}
                                                                    className="p-3 text-orange-500 hover:bg-orange-500/10 rounded-2xl transition-all disabled:opacity-50 active:scale-90" title="Pause">
                                                                    {isActioning === sc.id ? <Loader2 size={18} className="animate-spin" /> : <Pause size={18} fill="currentColor" />}
                                                                </button>
                                                            )}
                                                            <button onClick={() => handleCancelScheduled(sc.id)} disabled={isActioning === sc.id}
                                                                className="p-3 text-mut/70 hover:bg-red-500/10 hover:text-red-500 rounded-2xl transition-all disabled:opacity-50 active:scale-90" title="Cancel">
                                                                <XCircle size={18} />
                                                            </button>
                                                        </div>
                                                    </div>

                                                    {/* Live Progress Bar */}
                                                    {isRunning && (
                                                        <div className="mt-4 space-y-1.5">
                                                            <div className="h-1.5 w-full bg-surface-3/60 rounded-full overflow-hidden">
                                                                <motion.div
                                                                    className={`h-full rounded-full ${isExecPaused ? 'bg-amber-400' : 'bg-green-500 shadow-[0_0_10px_rgba(34,197,94,0.3)]'}`}
                                                                    initial={{ width: 0 }}
                                                                    animate={{ width: `${progress}%` }}
                                                                    transition={{ duration: 0.5 }}
                                                                />
                                                            </div>
                                                            <div className="flex justify-between text-[9px] font-mono text-mut">
                                                                <span>{Math.round(progress)}% complete</span>
                                                                <span>{sc.total_recipients - liveSent - liveFail} remaining</span>
                                                            </div>
                                                        </div>
                                                    )}
                                                </div>
                                            );
                                        })
                                    )}
                                </div>
                            )}

                            {/* ── History Tab ───────────────────────────────────── */}
                            {activeTab === 'history' && (
                                <div className="px-8 pb-8 space-y-3">
                                    {historyError && (
                                        <div role="alert" className="px-3 py-2 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-600 text-[11px] font-bold flex justify-between gap-2">
                                            <span>{historyError}</span>
                                            <button onClick={() => setHistoryError(null)} aria-label="Dismiss"><XCircle size={12} /></button>
                                        </div>
                                    )}
                                    {historyLoading ? (
                                        <div className="flex items-center justify-center py-10">
                                            <Loader2 size={22} className="animate-spin text-indigo-400" />
                                        </div>
                                    ) : historyData.length === 0 ? (
                                        <div className="text-center py-10">
                                            <div className="w-14 h-14 bg-surface-3 rounded-3xl flex items-center justify-center mx-auto mb-3">
                                                <History size={24} className="text-mut/70" />
                                            </div>
                                            <p className="text-mut font-bold">No history yet</p>
                                            <p className="text-mut/70 text-xs mt-1">Completed campaigns will appear here</p>
                                        </div>
                                    ) : (
                                        historyData.map(c => {
                                            const isCompleted = c.status === 'completed';
                                            const isFailed = c.status === 'failed';
                                            const isCancelled = c.status === 'cancelled';
                                            // Execution Progress: total attempted vs total requested
                                            const tried = (c.sent_count || 0) + (c.fail_count || 0);
                                            const execProgress = c.total_recipients > 0
                                                ? Math.min(100, Math.round((tried / c.total_recipients) * 100))
                                                : (isCompleted || isFailed) ? 100 : 0;

                                            // Success Rate: sent vs. total requested (the original goal)
                                            const successRate = c.total_recipients > 0
                                                ? Math.round(((c.sent_count || 0) / c.total_recipients) * 100)
                                                : tried > 0 ? Math.round(((c.sent_count || 0) / tried) * 100) : 0;

                                            return (
                                                <div key={c.id}
                                                    onClick={() => {
                                                        setSelectedCampaign(c);
                                                        setIsDetailsModalOpen(true);
                                                    }}
                                                    className={`p-5 rounded-3xl border transition-all group/hist cursor-pointer active:scale-[0.98]
                                                    ${isCompleted ? 'bg-emerald-500/40 border-emerald-100 hover:bg-emerald-500/10' :
                                                            isFailed ? 'bg-rose-500/40 border-rose-100 hover:bg-rose-500/10' :
                                                                'bg-surface-3 border-line hover:bg-surface-2 hover:shadow-xl hover:shadow-gray-200/50'
                                                        }`}
                                                >
                                                    <div className="flex items-start justify-between gap-3">
                                                        <div className="flex items-center gap-3 flex-1 min-w-0">
                                                            <div className={`w-9 h-9 rounded-2xl flex items-center justify-center flex-shrink-0
                                                            ${isCompleted ? 'bg-emerald-100' : isFailed ? 'bg-rose-100' : 'bg-surface-3/60'}`}>
                                                                {isCompleted ? <CheckCircle2 size={16} className="text-emerald-600" /> :
                                                                    isFailed ? <AlertCircle size={16} className="text-rose-500" /> :
                                                                        <XCircle size={16} className="text-mut" />}
                                                            </div>
                                                            <div className="flex-1 min-w-0">
                                                                <p className="font-black text-ink truncate text-sm">{c.name}</p>
                                                                <p className="text-[10px] text-mut font-medium mt-0.5">
                                                                    {new Date(c.scheduled_at).toLocaleDateString([], { month: 'short', day: 'numeric' })}
                                                                    {' · '}
                                                                    {new Date(c.scheduled_at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}
                                                                </p>
                                                            </div>
                                                        </div>

                                                        <button
                                                            onClick={(e) => {
                                                                e.stopPropagation();
                                                                setDeleteConfirm({ id: c.id, name: c.name });
                                                            }}
                                                            disabled={deleteLoading === c.id}
                                                            aria-label={`Delete "${c.name}" from history`}
                                                            title="Delete from history"
                                                            className="p-2 text-mut/70 hover:text-rose-400 hover:bg-rose-500/10 focus-visible:text-rose-400 rounded-xl transition-all"
                                                        >
                                                            {deleteLoading === c.id ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
                                                        </button>
                                                    </div>

                                                    {/* Stats row */}
                                                    <div className="mt-3 flex items-center gap-3 flex-wrap">
                                                        <div className="flex items-center gap-1.5 px-2.5 py-1 bg-emerald-100/60 rounded-xl">
                                                            <Send size={9} className="text-emerald-600" />
                                                            <span className="text-[10px] font-black text-emerald-700">{c.sent_count} sent</span>
                                                        </div>
                                                        {(c.fail_count || 0) > 0 && (
                                                            <div className="flex items-center gap-1.5 px-2.5 py-1 bg-rose-100/60 rounded-xl">
                                                                <AlertTriangle size={9} className="text-rose-500" />
                                                                <span className="text-[10px] font-black text-rose-600">{c.fail_count} failed</span>
                                                            </div>
                                                        )}
                                                        <div className="flex items-center gap-1 px-2.5 py-1 bg-surface-3/60 rounded-xl">
                                                            <span className="text-[10px] font-black text-mut">{successRate}% success rate</span>
                                                        </div>
                                                        {isCancelled && (
                                                            <div className="px-2.5 py-1 bg-surface-3/60 rounded-xl">
                                                                <span className="text-[10px] font-black text-mut uppercase">Cancelled</span>
                                                            </div>
                                                        )}
                                                    </div>

                                                    {/* Progress fill bar */}
                                                    <div className="mt-3 h-1.5 bg-surface-3/60 rounded-full overflow-hidden">
                                                        <div
                                                            className={`h-full rounded-full ${isCompleted ? 'bg-emerald-400' : isFailed ? 'bg-rose-400' : 'bg-gray-400'}`}
                                                            style={{ width: `${execProgress}%`, transition: 'width 0.6s ease' }}
                                                        />
                                                    </div>
                                                </div>
                                            );
                                        })
                                    )}
                                </div>
                            )}
                        </motion.div>
                    )}
                </AnimatePresence>
            </motion.div>

            <CampaignDetailsModal
                isOpen={isDetailsModalOpen}
                onClose={() => setIsDetailsModalOpen(false)}
                campaign={selectedCampaign}
                executionData={campaignExecution}
                onPause={onPause}
                onResume={onResume}
                onCancel={onCancel}
            />

            <ConfirmationModal
                isOpen={confirmModal.isOpen}
                onClose={() => setConfirmModal(prev => ({ ...prev, isOpen: false }))}
                onConfirm={confirmForceCancel}
                title={confirmModal.title}
                message={confirmModal.message}
                confirmText="Stop Campaign"
                type="danger"
                isLoading={isActioning === confirmModal.campaignId}
            />

            <ConfirmationModal
                isOpen={!!deleteConfirm}
                onClose={() => setDeleteConfirm(null)}
                onConfirm={async () => {
                    if (!deleteConfirm) return;
                    await handleDeleteHistory(deleteConfirm.id);
                    setDeleteConfirm(null);
                }}
                title="Delete from history?"
                message={`"${deleteConfirm?.name ?? ''}" and its message records will be deleted for good. This cannot be undone.`}
                confirmText="Delete"
                type="danger"
                isLoading={!!deleteConfirm && deleteLoading === deleteConfirm.id}
            />
        </>
    );
};

export default ScheduledQueue;
