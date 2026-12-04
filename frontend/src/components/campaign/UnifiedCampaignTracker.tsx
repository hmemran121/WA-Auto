import React, { useMemo, useState } from 'react';
import { Pause, Play, XCircle, RefreshCw, History, AlertTriangle, Send, ChevronLeft, ChevronRight, Search, BarChart3, CalendarClock, Zap, Clock, CornerDownRight } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { apiFetch } from '../../services/apiClient';
import CampaignReport from './CampaignReport';
import { flowBadge } from './SendingQueue';
import type { QueueSnapshot } from './types';

export interface CampaignRow {
    id: number;
    name: string;
    type: string;
    status: string;
    created_at: string;
    scheduled_at?: string | null;
    total_recipients: number;
    sent_count: number;
    fail_count: number;
    read_count?: number | string;
    replied_count?: number | string;
    skipped_count?: number | string;
    parent_campaign_id?: number | null;
    followup_step?: number | null;
    template_title?: string | null;
}

const STATUS: Record<string, { label: string; chip: string; bar: string }> = {
    running: { label: 'Sending', chip: 'bg-sky-50 text-sky-700 border-sky-200', bar: 'bg-sky-500' },
    pending: { label: 'Scheduled', chip: 'bg-violet-50 text-violet-700 border-violet-200', bar: 'bg-violet-400' },
    paused: { label: 'Paused', chip: 'bg-amber-50 text-amber-700 border-amber-200', bar: 'bg-amber-400' },
    completed: { label: 'Completed', chip: 'bg-emerald-50 text-emerald-700 border-emerald-200', bar: 'bg-emerald-500' },
    cancelled: { label: 'Cancelled', chip: 'bg-gray-100 text-gray-600 border-gray-200', bar: 'bg-gray-300' },
    failed: { label: 'Failed', chip: 'bg-rose-50 text-rose-700 border-rose-200', bar: 'bg-rose-500' },
};
const statusOf = (s: string) => STATUS[s] || { label: s, chip: 'bg-gray-100 text-gray-600 border-gray-200', bar: 'bg-gray-300' };

type FilterId = 'all' | 'active' | 'pending' | 'completed' | 'stopped';
const FILTERS: { id: FilterId; label: string; match: (c: CampaignRow) => boolean }[] = [
    { id: 'all', label: 'All', match: () => true },
    { id: 'active', label: 'Sending / paused', match: (c) => c.status === 'running' || c.status === 'paused' },
    { id: 'pending', label: 'Scheduled', match: (c) => c.status === 'pending' },
    { id: 'completed', label: 'Completed', match: (c) => c.status === 'completed' },
    { id: 'stopped', label: 'Cancelled / failed', match: (c) => c.status === 'cancelled' || c.status === 'failed' },
];

const n = (v: any) => Number(v) || 0;
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);
const when = (s?: string | null) => {
    if (!s) return '';
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

interface Props {
    /** Live sending state per campaign (sending queue): shown on running / paused cards. */
    queue?: QueueSnapshot;
    socket: any;
    campaigns: CampaignRow[];
    loading: boolean;
    onRefresh: () => void;
    onPause: (id: number) => Promise<void>;
    onResume: (id: number) => Promise<void>;
    onCancel?: (id: number) => Promise<void>;
}

/**
 * Campaign page › Campaigns: every campaign (instant, scheduled, follow-up runs) as a card with its funnel —
 * sent, seen, replied, failed — search and status filters, and the full report with Smart Resend.
 */
const UnifiedCampaignTracker: React.FC<Props> = ({ socket, campaigns, loading, onRefresh, onPause, onResume, queue }) => {
    const liveOf = (id: number) => queue?.flows.find((f) => Number(f.campaignId) === Number(id));
    const [selected, setSelected] = useState<CampaignRow | null>(null);
    const [details, setDetails] = useState<any>(null);
    const [resending, setResending] = useState(false);
    const [filter, setFilter] = useState<FilterId>('all');
    const [search, setSearch] = useState('');
    const [page, setPage] = useState(1);
    const perPage = 8;

    const counts = useMemo(() => Object.fromEntries(FILTERS.map((f) => [f.id, campaigns.filter(f.match).length])) as Record<FilterId, number>, [campaigns]);
    const shown = useMemo(() => {
        const q = search.trim().toLowerCase();
        const f = FILTERS.find((x) => x.id === filter)!;
        return campaigns.filter((c) => f.match(c) && (!q || String(c.name || '').toLowerCase().includes(q) || String(c.id) === q.replace('#', '')));
    }, [campaigns, filter, search]);
    const pages = Math.max(1, Math.ceil(shown.length / perPage));
    const current = shown.slice((Math.min(page, pages) - 1) * perPage, Math.min(page, pages) * perPage);
    const nameOf = (id?: number | null) => campaigns.find((c) => c.id === id)?.name || `#${id}`;

    const open = async (c: CampaignRow) => {
        setSelected(c); setDetails(null);
        try {
            const res = await apiFetch(`/api/campaigns/${c.id}/details`);
            const data = await res.json();
            if (data.success) setDetails(data);
        } catch (err) { console.error(err); }
    };

    const smartResend = async () => {
        if (!selected || resending) return;
        setResending(true);
        try {
            const res = await apiFetch(`/api/campaigns/${selected.id}/resend`, { method: 'POST' });
            const data = await res.json();
            if (data.success) { alert(`Smart Resend started for ${data.resentCount} failed numbers.`); setSelected(null); onRefresh(); }
            else alert(`Failed to resend: ${data.error || data.message}`);
        } catch (err) { console.error(err); alert('Error starting resend.'); }
        finally { setResending(false); }
    };

    return (
        <>
            <div className="space-y-5">
                {/* Toolbar */}
                <div className="flex flex-col lg:flex-row lg:items-center gap-3">
                    <div className="flex flex-wrap gap-2" role="tablist" aria-label="Campaign status">
                        {FILTERS.map((f) => (
                            <button key={f.id} role="tab" aria-selected={filter === f.id} onClick={() => { setFilter(f.id); setPage(1); }}
                                className={`px-3.5 py-2 rounded-xl text-xs font-bold border transition-all ${filter === f.id ? 'bg-gray-900 text-white border-gray-900 shadow-md' : 'bg-white text-gray-600 border-gray-200 hover:border-gray-300'}`}>
                                {f.label} <span className={`ml-1 tabular-nums ${filter === f.id ? 'text-white/60' : 'text-gray-400'}`}>{counts[f.id]}</span>
                            </button>
                        ))}
                    </div>
                    <div className="flex gap-2 lg:ml-auto">
                        <label className="relative flex-1 lg:w-64">
                            <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                            <input value={search} onChange={(e) => { setSearch(e.target.value); setPage(1); }} placeholder="Search campaign or #id" aria-label="Search campaigns"
                                className="w-full pl-9 pr-3 py-2 rounded-xl border border-gray-200 bg-white text-sm focus:outline-none focus:border-wa-teal" />
                        </label>
                        <button onClick={onRefresh} aria-label="Refresh" className="p-2.5 rounded-xl border border-gray-200 bg-white text-gray-500 hover:text-wa-teal hover:border-wa-teal/40">
                            <RefreshCw size={15} className={loading ? 'animate-spin' : ''} />
                        </button>
                    </div>
                </div>

                {/* List */}
                {loading && campaigns.length === 0 ? (
                    <div className="space-y-3">{[0, 1, 2].map((i) => <div key={i} className="h-28 rounded-2xl bg-white/70 border border-gray-100 animate-pulse" />)}</div>
                ) : current.length === 0 ? (
                    <div className="text-center py-16 rounded-3xl border border-dashed border-gray-200 bg-white/60">
                        <BarChart3 size={32} className="mx-auto text-gray-300" />
                        <p className="mt-3 font-bold text-gray-600">{search || filter !== 'all' ? 'No campaign matches' : 'No campaigns yet'}</p>
                        <p className="text-sm text-gray-400">{search || filter !== 'all' ? 'Try another filter or search.' : 'Launch your first campaign from the “New campaign” tab.'}</p>
                    </div>
                ) : (
                    <div className="space-y-3">
                        {current.map((c, idx) => {
                            const st = statusOf(c.status);
                            const total = n(c.total_recipients);
                            const sent = n(c.sent_count); const failed = n(c.fail_count);
                            const seen = n(c.read_count); const replied = n(c.replied_count); const skipped = n(c.skipped_count);
                            const done = Math.min(100, pct(sent + failed + skipped, total));
                            const metrics = [
                                { label: 'Recipients', value: total, sub: '' },
                                { label: 'Sent', value: sent, sub: total ? `${pct(sent, total)}%` : '' },
                                { label: 'Seen', value: seen, sub: sent ? `${pct(seen, sent)}%` : '' },
                                { label: 'Replied', value: replied, sub: sent ? `${pct(replied, sent)}%` : '' },
                                { label: 'Failed', value: failed, sub: '' },
                            ];
                            return (
                                <motion.div key={c.id} initial={{ opacity: 0, y: 8 }} animate={{ opacity: 1, y: 0 }} transition={{ delay: idx * 0.03 }}
                                    className="group relative overflow-hidden rounded-2xl bg-white border border-gray-100 shadow-sm hover:shadow-lg hover:border-gray-200 transition-all">
                                    <span className={`absolute left-0 top-0 bottom-0 w-1 ${st.bar}`} aria-hidden />
                                    <div className="p-5 pl-6 flex flex-col xl:flex-row xl:items-center gap-5">
                                        {/* Identity */}
                                        <div className="xl:w-80 min-w-0 space-y-1.5">
                                            <div className="flex items-center gap-2 flex-wrap">
                                                <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[10px] font-black uppercase tracking-wider ${st.chip}`}>
                                                    {c.status === 'running' && <span className="w-1.5 h-1.5 rounded-full bg-sky-500 animate-pulse" />}
                                                    {st.label}
                                                </span>
                                                <span className="inline-flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-gray-400">
                                                    {c.type === 'scheduled' ? <CalendarClock size={11} /> : <Zap size={11} />} {c.type}
                                                </span>
                                                <span className="text-[10px] text-gray-300 tabular-nums">#{c.id}</span>
                                            </div>
                                            {(() => {
                                                const f = (c.status === 'running' || c.status === 'paused') ? liveOf(c.id) : undefined;
                                                if (!f) return null;
                                                const b = flowBadge(f);
                                                return <span className={`inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full border text-[10px] font-bold ${b.tone}`}>{b.icon}{b.text}</span>;
                                            })()}
                                            <h3 className="font-black text-gray-900 truncate" title={c.name}>{c.name}</h3>
                                            {c.parent_campaign_id && (
                                                <p className="flex items-center gap-1 text-[11px] text-indigo-600 font-semibold truncate"><CornerDownRight size={12} /> Follow-up {c.followup_step || ''} of “{nameOf(c.parent_campaign_id)}”</p>
                                            )}
                                            <p className="flex items-center gap-1 text-[11px] text-gray-400">
                                                <Clock size={11} /> {c.status === 'pending' && c.scheduled_at ? `Starts ${when(c.scheduled_at)}` : when(c.created_at)}
                                            </p>
                                        </div>

                                        {/* Funnel */}
                                        <div className="flex-1 space-y-3">
                                            <div className="grid grid-cols-5 gap-2">
                                                {metrics.map((m) => (
                                                    <div key={m.label} className="min-w-0">
                                                        <div className="text-[10px] font-bold uppercase tracking-wider text-gray-400">{m.label}</div>
                                                        <div className={`text-lg font-black tabular-nums ${m.label === 'Failed' && m.value > 0 ? 'text-rose-600' : m.label === 'Replied' && m.value > 0 ? 'text-wa-teal' : 'text-gray-800'}`}>{m.value.toLocaleString()}</div>
                                                        <div className="text-[10px] text-gray-400 tabular-nums h-3">{m.sub}</div>
                                                    </div>
                                                ))}
                                            </div>
                                            <div className="h-2 rounded-full bg-gray-100 overflow-hidden flex" role="img" aria-label={`${done}% processed`}>
                                                <div className="bg-wa-teal" style={{ width: `${pct(sent - seen, total)}%` }} />
                                                <div className="bg-indigo-500" style={{ width: `${pct(Math.max(0, seen - replied), total)}%` }} />
                                                <div className="bg-emerald-400" style={{ width: `${pct(replied, total)}%` }} />
                                                <div className="bg-rose-400" style={{ width: `${pct(failed, total)}%` }} />
                                                <div className="bg-gray-300" style={{ width: `${pct(skipped, total)}%` }} />
                                            </div>
                                        </div>

                                        {/* Actions */}
                                        <div className="flex xl:flex-col gap-2 xl:w-36">
                                            <button onClick={() => open(c)} className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl bg-gray-900 text-white text-xs font-bold hover:bg-black">
                                                <BarChart3 size={14} /> Report
                                            </button>
                                            {c.type === 'scheduled' && c.status === 'running' && (
                                                <button onClick={() => onPause(c.id)} className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border border-amber-200 text-amber-700 text-xs font-bold hover:bg-amber-50">
                                                    <Pause size={14} /> Pause
                                                </button>
                                            )}
                                            {c.type === 'scheduled' && c.status === 'paused' && (
                                                <button onClick={() => onResume(c.id)} className="flex-1 flex items-center justify-center gap-1.5 px-3 py-2 rounded-xl border border-emerald-200 text-emerald-700 text-xs font-bold hover:bg-emerald-50">
                                                    <Play size={14} /> Resume
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                </motion.div>
                            );
                        })}
                    </div>
                )}

                {/* Legend + pagination */}
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="flex flex-wrap gap-3 text-[11px] text-gray-500">
                        {[['bg-wa-teal', 'Sent'], ['bg-indigo-500', 'Seen'], ['bg-emerald-400', 'Replied'], ['bg-rose-400', 'Failed'], ['bg-gray-300', 'Skipped']].map(([c, l]) => (
                            <span key={l} className="flex items-center gap-1.5"><span className={`w-2.5 h-2.5 rounded-full ${c}`} />{l}</span>
                        ))}
                    </div>
                    {pages > 1 && (
                        <div className="flex items-center gap-2">
                            <button onClick={() => setPage((p) => Math.max(1, p - 1))} disabled={page <= 1} aria-label="Previous page"
                                className="p-2 rounded-xl border border-gray-200 bg-white text-gray-500 disabled:opacity-40"><ChevronLeft size={16} /></button>
                            <span className="text-xs font-bold text-gray-600 tabular-nums">{Math.min(page, pages)} / {pages}</span>
                            <button onClick={() => setPage((p) => Math.min(pages, p + 1))} disabled={page >= pages} aria-label="Next page"
                                className="p-2 rounded-xl border border-gray-200 bg-white text-gray-500 disabled:opacity-40"><ChevronRight size={16} /></button>
                        </div>
                    )}
                </div>
            </div>

            {/* Report modal with Smart Resend */}
            <AnimatePresence>
                {selected && (
                    <div className="fixed inset-0 bg-black/40 backdrop-blur-sm z-50 flex items-center justify-center p-4 min-h-screen" onClick={() => setSelected(null)}>
                        <motion.div
                            initial={{ opacity: 0, scale: 0.96, y: 16 }} animate={{ opacity: 1, scale: 1, y: 0 }} exit={{ opacity: 0, scale: 0.96, y: 16 }}
                            className="bg-white rounded-3xl shadow-2xl overflow-hidden max-w-5xl w-full max-h-[90vh] flex flex-col"
                            onClick={(e) => e.stopPropagation()} role="dialog" aria-modal="true" aria-label={`Report: ${selected.name}`}
                        >
                            <div className="bg-gradient-to-r from-wa-dark to-wa-card px-6 py-5 flex items-center justify-between gap-4">
                                <div className="min-w-0">
                                    <p className="text-[10px] font-black uppercase tracking-[0.2em] text-wa-teal">Campaign report · #{selected.id}</p>
                                    <h3 className="text-xl font-black text-white truncate flex items-center gap-2"><History size={18} className="text-white/50" /> {selected.name}</h3>
                                </div>
                                <button onClick={() => setSelected(null)} aria-label="Close" className="text-white/50 hover:text-white"><XCircle size={28} /></button>
                            </div>
                            <div className="p-6 flex-1 overflow-y-auto custom-scrollbar bg-gray-50/70">
                                <CampaignReport campaignId={selected.id} socket={socket} />
                            </div>
                            <div className="px-6 py-4 bg-white border-t border-gray-100 flex items-center justify-between gap-3">
                                {details && details.summary.failed > 0 && selected.status !== 'running' ? (
                                    <p className="text-sm text-gray-500 flex items-center gap-2"><AlertTriangle size={16} className="text-amber-500" /> {details.summary.failed} numbers were missed.</p>
                                ) : <div />}
                                <div className="flex gap-3">
                                    <button onClick={() => setSelected(null)} className="px-5 py-2.5 rounded-xl font-bold text-gray-600 bg-gray-100 hover:bg-gray-200">Close</button>
                                    {details && details.summary.failed > 0 && selected.status !== 'running' && (
                                        <button onClick={smartResend} disabled={resending}
                                            className="px-5 py-2.5 rounded-xl font-bold text-white bg-wa-teal hover:bg-wa-teal/90 disabled:opacity-50 flex items-center gap-2 shadow-lg shadow-wa-teal/30">
                                            {resending ? <RefreshCw className="animate-spin" size={18} /> : <Send size={18} />} Smart Resend to failed
                                        </button>
                                    )}
                                </div>
                            </div>
                        </motion.div>
                    </div>
                )}
            </AnimatePresence>
        </>
    );
};

export default UnifiedCampaignTracker;
