/**
 * Launch plan: when the campaign really starts and finishes, how many go out each day, the pace, and what
 * holds it back (sending hours, daily limit, another campaign in the queue, repeats vs the frequency cap).
 * Worked out on the server with the same rules the sending engines use: POST /api/campaigns/plan.
 */
import React, { useEffect, useRef, useState } from 'react';
import { CalendarRange, Clock, Flag, Gauge, Loader2, AlertTriangle, Info, OctagonAlert, Repeat, RotateCcw, Activity } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';
import type { RecurrenceRule } from './types';

export interface PlanInput {
    count: number;
    groupId?: string | number;
    sendMode: 'now' | 'later';
    scheduledAt?: string; // ISO or local date-time
    delayMin?: number; // ms
    delayMax?: number; // ms
    executionWindows?: { start: string; end: string }[];
    respectExecutionWindows: boolean;
    recurrence?: RecurrenceRule | null;
    policy?: any;
}

interface Warning { level: 'info' | 'warning' | 'danger'; code: string; text: string }
interface Plan {
    count: number;
    estimate: {
        startsAt: number | null; finishAt: number | null; startsAtLabel: string; finishAtLabel: string; durationMs: number | null;
        perHour: number; perDay: { date: string; count: number }[]; days: number; complete: boolean; remaining: number;
        limitedBy: 'daily_limit' | 'sending_hours' | 'speed' | null;
    };
    applied: { delayMinMs: number; delayMaxMs: number; dailyLimit: number | null; adaptiveSpeed: boolean; retryFailed: boolean; retryAfterMinutes: number; maxParallel: number };
    repeats: { text: string; next: { at: string; label: string }[] } | null;
    warnings: Warning[];
}

const duration = (ms: number | null) => {
    if (!ms || ms < 0) return '—';
    const m = Math.round(ms / 60000);
    if (m < 60) return `${m} min`;
    const h = Math.floor(m / 60); const rest = m % 60;
    if (h < 24) return `${h} h${rest ? ` ${rest} min` : ''}`;
    const d = Math.floor(h / 24);
    return `${d} day${d === 1 ? '' : 's'}${h % 24 ? ` ${h % 24} h` : ''}`;
};
const TONE = {
    danger: { box: 'bg-rose-50 border-rose-200 text-rose-800', icon: <OctagonAlert size={14} className="text-rose-600 shrink-0 mt-px" /> },
    warning: { box: 'bg-amber-50 border-amber-200 text-amber-900', icon: <AlertTriangle size={14} className="text-amber-600 shrink-0 mt-px" /> },
    info: { box: 'bg-sky-50/70 border-sky-100 text-sky-900', icon: <Info size={14} className="text-sky-600 shrink-0 mt-px" /> },
};
/** Times shown in the browser's own clock, like the date picker above them. */
const when = (ms: number | string | null) => (ms ? new Date(ms).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—');
const LIMIT_TEXT = { daily_limit: 'Set by the daily limit', sending_hours: 'Set by the sending hours', speed: 'Set by the speed' } as const;

const CampaignPlanPanel: React.FC<{ input: PlanInput; compact?: boolean }> = ({ input }) => {
    const [plan, setPlan] = useState<Plan | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState('');
    const seq = useRef(0);
    const key = JSON.stringify(input);

    useEffect(() => {
        if (!input.count && !input.groupId) { setPlan(null); return; }
        const id = ++seq.current;
        setLoading(true);
        const t = setTimeout(async () => {
            try {
                const scheduledAt = input.scheduledAt && !Number.isNaN(Date.parse(input.scheduledAt)) ? new Date(input.scheduledAt).toISOString() : undefined;
                const r = await apiFetch('/api/campaigns/plan', {
                    method: 'POST', headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({ ...input, scheduledAt }),
                });
                const d = await r.json();
                if (id !== seq.current) return;
                if (d.success) { setPlan(d); setError(''); } else setError(d.error || 'Could not work out the plan');
            } catch (e) {
                if (id === seq.current) setError('Could not work out the plan');
            } finally {
                if (id === seq.current) setLoading(false);
            }
        }, 450);
        return () => clearTimeout(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key]);

    if (!input.count && !input.groupId) {
        return (
            <div className="rounded-2xl border border-dashed border-gray-200 p-4 text-xs text-gray-400 flex items-center gap-2">
                <CalendarRange size={14} /> Choose the audience to see when the campaign starts and finishes.
            </div>
        );
    }

    const e = plan?.estimate;
    const maxDay = Math.max(1, ...(e?.perDay || []).map((d) => d.count));
    const days = (e?.perDay || []).slice(0, 14);

    return (
        <div className="rounded-2xl bg-gradient-to-br from-gray-50 to-white border border-gray-100 p-4 space-y-4" aria-live="polite">
            <div className="flex items-center justify-between">
                <p className="text-[11px] font-black uppercase tracking-wider text-gray-500 flex items-center gap-1.5"><CalendarRange size={13} /> Launch plan</p>
                {loading ? <Loader2 size={13} className="animate-spin text-gray-400" /> : e && e.limitedBy && <span className="text-[10px] font-bold text-gray-400">{LIMIT_TEXT[e.limitedBy]}</span>}
            </div>

            {error && <p className="text-xs text-rose-600">{error}</p>}

            {e && (
                <>
                    <div className="grid grid-cols-3 gap-2">
                        {[
                            { icon: <Clock size={12} />, k: 'Starts', v: when(e.startsAt) },
                            { icon: <Flag size={12} />, k: e.complete ? 'Finishes' : 'Not done in', v: e.complete ? when(e.finishAt) : '60 days' },
                            { icon: <Gauge size={12} />, k: 'Takes', v: duration(e.durationMs) },
                        ].map((x) => (
                            <div key={x.k} className="rounded-xl bg-white border border-gray-100 px-3 py-2">
                                <p className="flex items-center gap-1 text-[10px] font-bold uppercase tracking-wider text-gray-400">{x.icon}{x.k}</p>
                                <p className="text-xs font-black text-gray-800 mt-0.5 leading-snug">{x.v}</p>
                            </div>
                        ))}
                    </div>

                    {days.length > 1 && (
                        <div className="space-y-1.5">
                            <div className="flex items-end gap-1 h-14">
                                {days.map((d) => (
                                    <div key={d.date} className="flex-1 flex flex-col items-center justify-end gap-1 h-full" title={`${new Date(`${d.date}T00:00:00`).toLocaleDateString([], { weekday: 'short', day: 'numeric', month: 'short' })}: ${d.count.toLocaleString()}`}>
                                        <div className="w-full rounded-t-md bg-gradient-to-t from-wa-teal to-emerald-300" style={{ height: `${Math.max(6, (d.count / maxDay) * 100)}%` }} />
                                    </div>
                                ))}
                            </div>
                            <div className="flex justify-between text-[10px] text-gray-400">
                                <span>{e.days} day{e.days === 1 ? '' : 's'} · up to {Math.max(...e.perDay.map((d) => d.count)).toLocaleString()}/day</span>
                                {e.perDay.length > days.length && <span>+{e.perDay.length - days.length} more days</span>}
                            </div>
                        </div>
                    )}

                    <div className="flex flex-wrap gap-1.5 text-[10px] font-bold">
                        <span className="px-2 py-1 rounded-full bg-gray-100 text-gray-600">~{e.perHour}/hour</span>
                        <span className="px-2 py-1 rounded-full bg-gray-100 text-gray-600">{Math.round(plan!.applied.delayMinMs / 1000)}–{Math.round(plan!.applied.delayMaxMs / 1000)}s gaps</span>
                        {plan!.applied.adaptiveSpeed && <span className="px-2 py-1 rounded-full bg-emerald-50 text-emerald-700 flex items-center gap-1"><Activity size={10} /> slows down on failures</span>}
                        {plan!.applied.retryFailed && <span className="px-2 py-1 rounded-full bg-emerald-50 text-emerald-700 flex items-center gap-1"><RotateCcw size={10} /> retries failed after {plan!.applied.retryAfterMinutes} min</span>}
                    </div>

                    {plan!.repeats && (
                        <div className="rounded-xl bg-violet-50 border border-violet-100 px-3 py-2 space-y-1">
                            <p className="text-xs font-black text-violet-700 flex items-center gap-1.5"><Repeat size={12} /> {plan!.repeats.text}</p>
                            <p className="text-[11px] text-violet-600/90">Next: {plan!.repeats.next.slice(0, 3).map((n) => when(n.at)).join(' · ') || 'none'}</p>
                        </div>
                    )}

                    {plan!.warnings.length > 0 && (
                        <ul className="space-y-1.5">
                            {plan!.warnings.map((w) => (
                                <li key={w.code} className={`flex items-start gap-2 rounded-xl border px-3 py-2 text-[11px] leading-relaxed ${TONE[w.level].box}`}>
                                    {TONE[w.level].icon}<span>{w.text}</span>
                                </li>
                            ))}
                        </ul>
                    )}
                </>
            )}
        </div>
    );
};

export default CampaignPlanPanel;
