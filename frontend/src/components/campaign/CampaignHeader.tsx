import React, { useMemo } from 'react';
import { motion } from 'framer-motion';
import { Megaphone, Plus, Wifi, WifiOff, Gauge, Radio, Send, MessageCircle, Repeat, ShieldCheck, TrendingUp, ChevronRight } from 'lucide-react';
import type { CampaignRow } from './UnifiedCampaignTracker';

export interface Overview {
    policy: any | null;
    quota: { reached?: boolean; sent?: number; limit?: number; warmup?: { day: number; limit: number } | null } | null;
    warmupToday: { day: number; limit: number } | null;
}

interface Props {
    isConnected: boolean;
    campaigns: CampaignRow[];
    overview: Overview;
    onNewCampaign: () => void;
    onOpenSettings?: () => void;
}

const num = (v: any) => Number(v) || 0;
const pct = (a: number, b: number) => (b > 0 ? Math.round((a / b) * 100) : 0);

const Tile: React.FC<{ icon: React.ReactNode; label: string; value: React.ReactNode; sub: React.ReactNode; children?: React.ReactNode; delay: number }> = ({ icon, label, value, sub, children, delay }) => (
    <motion.div initial={{ opacity: 0, y: 12 }} animate={{ opacity: 1, y: 0 }} transition={{ delay, duration: 0.4 }}
        className="relative rounded-2xl bg-surface-2/[0.06] border border-white/10 p-4 backdrop-blur-md hover:bg-surface-2/[0.09] transition-colors">
        <div className="flex items-center gap-2 text-[10px] font-black uppercase tracking-[0.18em] text-white/50">{icon}{label}</div>
        <div className="mt-2 text-3xl font-black text-white tabular-nums tracking-tight">{value}</div>
        <div className="mt-0.5 text-xs text-white/50">{sub}</div>
        {children}
    </motion.div>
);

/**
 * Campaign page header: connection, today's sending quota (daily limit / warm-up), what is live, the last
 * 30 days' reach and engagement, and the active campaign rules (click → Settings › Campaign Rules).
 */
const CampaignHeader: React.FC<Props> = ({ isConnected, campaigns, overview, onNewCampaign, onOpenSettings }) => {
    const stats = useMemo(() => {
        const since = Date.now() - 30 * 86400000;
        const recent = campaigns.filter((c) => new Date(c.created_at).getTime() >= since);
        const sent = recent.reduce((s, c) => s + num(c.sent_count), 0);
        return {
            live: campaigns.filter((c) => c.status === 'running' || c.status === 'paused').length,
            paused: campaigns.filter((c) => c.status === 'paused').length,
            scheduled: campaigns.filter((c) => c.status === 'pending').length,
            recentCount: recent.length,
            sent,
            seen: recent.reduce((s, c) => s + num(c.read_count), 0),
            replied: recent.reduce((s, c) => s + num(c.replied_count), 0),
        };
    }, [campaigns]);

    const q = overview.quota;
    const limit = q && typeof q.limit === 'number' ? q.limit : null;
    const sentToday = q && typeof q.sent === 'number' ? q.sent : null;
    const p = overview.policy;
    const freq = p?.frequency;
    const rules = p ? [
        {
            icon: <Repeat size={12} />, on: !!freq?.enabled,
            text: freq?.enabled ? `Max ${freq.rules.map((r: any) => `${r.max}/${r.days}d`).join(', ')}` : 'Frequency cap off',
        },
        {
            icon: <Gauge size={12} />, on: !!p.warmup?.enabled,
            text: p.warmup?.enabled && overview.warmupToday ? `Warm-up day ${overview.warmupToday.day} · ${overview.warmupToday.limit}/day` : 'Warm-up off',
        },
        { icon: <ShieldCheck size={12} />, on: !!p.safety?.enabled, text: p.safety?.enabled ? `Safety pause at ${p.safety.max_fail_rate}% fails` : 'Safety pause off' },
    ] : [];

    return (
        <section className="relative overflow-hidden rounded-[2rem] bg-gradient-to-br from-wa-dark via-wa-sidebar to-wa-sent text-white shadow-2xl">
            {/* ambient light */}
            <div className="pointer-events-none absolute -top-32 -right-24 w-96 h-96 rounded-full bg-wa-teal/30 blur-[120px]" />
            <div className="pointer-events-none absolute -bottom-40 -left-20 w-96 h-96 rounded-full bg-emerald-400/10 blur-[120px]" />
            <div className="pointer-events-none absolute inset-0 opacity-[0.04]" style={{ backgroundImage: 'radial-gradient(circle at 1px 1px, white 1px, transparent 0)', backgroundSize: '22px 22px' }} />

            <div className="relative p-6 md:p-8 space-y-7">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-5">
                    <div className="flex items-center gap-4">
                        <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-wa-teal to-emerald-400 flex items-center justify-center shadow-lg shadow-wa-teal/30">
                            <Megaphone size={26} />
                        </div>
                        <div>
                            <div className="flex items-center gap-3 flex-wrap">
                                <h1 className="text-3xl md:text-4xl font-black tracking-tight">Campaigns</h1>
                                <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-[10px] font-black uppercase tracking-widest border ${isConnected ? 'bg-emerald-400/10 text-emerald-300 border-emerald-400/30' : 'bg-amber-400/10 text-amber-300 border-amber-400/30'}`}>
                                    {isConnected ? <Wifi size={11} /> : <WifiOff size={11} />}
                                    {isConnected ? 'WhatsApp connected' : 'WhatsApp offline'}
                                </span>
                            </div>
                            <p className="text-sm text-white/60 mt-1">Reach customers in bulk, follow up automatically, and see who reads and replies.</p>
                        </div>
                    </div>
                    <button onClick={onNewCampaign}
                        className="group inline-flex items-center justify-center gap-2 px-6 py-3.5 rounded-2xl bg-wa-teal text-white font-black text-sm shadow-xl shadow-wa-teal/30 hover:bg-emerald-500 hover:-translate-y-0.5 transition-all">
                        <Plus size={18} className="group-hover:rotate-90 transition-transform" /> New campaign
                    </button>
                </div>

                <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
                    <Tile delay={0.05} icon={<Send size={12} />} label="Sent today"
                        value={sentToday ?? '—'}
                        sub={limit ? `of ${limit.toLocaleString()} daily limit${q?.warmup ? ' (warm-up)' : ''}` : 'No daily limit'}>
                        {limit ? (
                            <div className="mt-3 h-1.5 rounded-full bg-surface-2/10 overflow-hidden">
                                <motion.div initial={{ width: 0 }} animate={{ width: `${Math.min(100, pct(sentToday || 0, limit))}%` }} transition={{ duration: 0.8 }}
                                    className={`h-full rounded-full ${q?.reached ? 'bg-amber-400' : 'bg-gradient-to-r from-wa-teal to-emerald-300'}`} />
                            </div>
                        ) : null}
                    </Tile>
                    <Tile delay={0.1} icon={<Radio size={12} />} label="Live now"
                        value={<span className="flex items-center gap-2">{stats.live}{stats.live > 0 && <span className="relative flex w-2.5 h-2.5"><span className="absolute inset-0 rounded-full bg-emerald-400 animate-ping opacity-60" /><span className="relative w-2.5 h-2.5 rounded-full bg-emerald-400" /></span>}</span>}
                        sub={`${stats.paused ? `${stats.paused} paused · ` : ''}${stats.scheduled} scheduled`} />
                    <Tile delay={0.15} icon={<TrendingUp size={12} />} label="Reached · 30 days"
                        value={stats.sent.toLocaleString()} sub={`${stats.recentCount} campaign${stats.recentCount === 1 ? '' : 's'}`} />
                    <Tile delay={0.2} icon={<MessageCircle size={12} />} label="Engagement · 30 days"
                        value={<span>{pct(stats.replied, stats.sent)}<span className="text-lg text-white/50">% replied</span></span>}
                        sub={`${pct(stats.seen, stats.sent)}% seen · ${stats.replied.toLocaleString()} replies`}>
                        <div className="mt-3 flex gap-1 h-1.5">
                            <div className="rounded-full bg-indigo-400" style={{ width: `${Math.max(2, pct(stats.seen, stats.sent))}%` }} />
                            <div className="rounded-full bg-emerald-300" style={{ width: `${Math.max(2, pct(stats.replied, stats.sent))}%` }} />
                        </div>
                    </Tile>
                </div>

                {rules.length > 0 && (
                    <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[10px] font-black uppercase tracking-[0.2em] text-white/40 mr-1">Rules</span>
                        {rules.map((r) => (
                            <span key={r.text} className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-semibold border ${r.on ? 'bg-surface-2/10 border-white/15 text-white/90' : 'bg-transparent border-white/10 text-white/40'}`}>
                                {r.icon}{r.text}
                            </span>
                        ))}
                        {onOpenSettings && (
                            <button onClick={onOpenSettings} className="inline-flex items-center gap-1 px-3 py-1.5 rounded-full text-xs font-bold text-wa-teal hover:text-emerald-300">
                                Edit rules <ChevronRight size={13} />
                            </button>
                        )}
                    </div>
                )}
            </div>
        </section>
    );
};

export default CampaignHeader;
