/**
 * Campaign calendar: a month of campaigns (scheduled, running, done) and the coming runs of recurring ones
 * (dashed). Pick a day to see its campaigns; a repeating series can be stopped from here.
 * GET /api/campaigns/calendar, PATCH /api/campaigns/scheduled/:id/recurrence.
 */
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Socket } from 'socket.io-client';
import { ChevronLeft, ChevronRight, Repeat, Loader2, CalendarDays, Users, StopCircle } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';

interface Item {
    id: number; name: string; type: string; status: string; target_name: string | null; total_recipients: number;
    sent_count: number; at: string; recurrence: any; series_id: number | null; series_index: number | null; repeat: string | null;
}
interface Projected { seriesId: number; name: string; at: string; targetName: string | null; total: number; rule: string }

const STATUS_TONE: Record<string, string> = {
    pending: 'bg-sky-500', running: 'bg-emerald-500', paused: 'bg-amber-500', completed: 'bg-gray-400', failed: 'bg-rose-500', cancelled: 'bg-gray-300',
};
const STATUS_TEXT: Record<string, string> = { pending: 'Scheduled', running: 'Sending', paused: 'Paused', completed: 'Done', failed: 'Failed', cancelled: 'Cancelled' };
const WEEK = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const dayKey = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;

const CampaignCalendar: React.FC<{ socket: Socket | null }> = ({ socket }) => {
    const [month, setMonth] = useState(() => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1); });
    const [items, setItems] = useState<Item[]>([]);
    const [projected, setProjected] = useState<Projected[]>([]);
    const [loading, setLoading] = useState(true);
    const [selected, setSelected] = useState<string>(() => dayKey(new Date()));
    const [busy, setBusy] = useState<number | null>(null);

    const gridStart = useMemo(() => { const d = new Date(month); d.setDate(1 - d.getDay()); return d; }, [month]);
    const cells = useMemo(() => Array.from({ length: 42 }, (_, i) => { const d = new Date(gridStart); d.setDate(gridStart.getDate() + i); return d; }), [gridStart]);

    const load = useCallback(async () => {
        const from = new Date(gridStart); const to = new Date(gridStart); to.setDate(to.getDate() + 42);
        try {
            const r = await apiFetch(`/api/campaigns/calendar?from=${encodeURIComponent(from.toISOString())}&to=${encodeURIComponent(to.toISOString())}`);
            const d = await r.json();
            if (d.success) { setItems(d.items || []); setProjected(d.projected || []); }
        } finally { setLoading(false); }
    }, [gridStart]);

    useEffect(() => { setLoading(true); load(); }, [load]);
    useEffect(() => {
        if (!socket) return;
        socket.on('scheduled_campaigns_changed', load);
        return () => { socket.off('scheduled_campaigns_changed', load); };
    }, [socket, load]);

    const byDay = useMemo(() => {
        const m = new Map<string, { items: Item[]; projected: Projected[] }>();
        const get = (k: string) => { if (!m.has(k)) m.set(k, { items: [], projected: [] }); return m.get(k)!; };
        items.forEach((i) => get(dayKey(new Date(i.at))).items.push(i));
        projected.forEach((p) => get(dayKey(new Date(p.at))).projected.push(p));
        return m;
    }, [items, projected]);

    const stopSeries = async (id: number) => {
        if (!window.confirm('Stop repeating this campaign? Runs that have not started yet are cancelled; finished runs and their reports stay.')) return;
        setBusy(id);
        try {
            const r = await apiFetch(`/api/campaigns/scheduled/${id}/recurrence`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ recurrence: null }) });
            const d = await r.json();
            if (!d.success) alert(d.error || 'Could not stop the series');
            await load();
        } finally { setBusy(null); }
    };

    const today = dayKey(new Date());
    const sel = byDay.get(selected) || { items: [], projected: [] };
    const shift = (n: number) => setMonth((m) => new Date(m.getFullYear(), m.getMonth() + n, 1));

    return (
        <div className="grid grid-cols-1 xl:grid-cols-12 gap-6">
            <section className="xl:col-span-8 rounded-3xl bg-white border border-gray-100 shadow-sm p-5 space-y-4">
                <div className="flex items-center justify-between">
                    <h3 className="text-lg font-black text-gray-900">{month.toLocaleDateString([], { month: 'long', year: 'numeric' })}</h3>
                    <div className="flex items-center gap-1">
                        {loading && <Loader2 size={15} className="animate-spin text-gray-400 mr-2" />}
                        <button onClick={() => shift(-1)} aria-label="Previous month" className="p-2 rounded-xl hover:bg-gray-100"><ChevronLeft size={18} /></button>
                        <button onClick={() => { const d = new Date(); setMonth(new Date(d.getFullYear(), d.getMonth(), 1)); setSelected(today); }} className="px-3 py-1.5 rounded-xl text-xs font-bold hover:bg-gray-100">Today</button>
                        <button onClick={() => shift(1)} aria-label="Next month" className="p-2 rounded-xl hover:bg-gray-100"><ChevronRight size={18} /></button>
                    </div>
                </div>
                <div className="grid grid-cols-7 gap-1 text-center text-[10px] font-black uppercase tracking-wider text-gray-400">
                    {WEEK.map((w) => <div key={w}>{w}</div>)}
                </div>
                <div className="grid grid-cols-7 gap-1" role="grid">
                    {cells.map((d) => {
                        const k = dayKey(d);
                        const day = byDay.get(k);
                        const inMonth = d.getMonth() === month.getMonth();
                        const isSel = k === selected;
                        const n = (day?.items.length || 0) + (day?.projected.length || 0);
                        return (
                            <button key={k} role="gridcell" aria-selected={isSel} onClick={() => setSelected(k)}
                                className={`min-h-[78px] rounded-2xl p-1.5 text-left flex flex-col gap-1 border transition-all ${isSel ? 'border-wa-teal ring-2 ring-wa-teal/20 bg-wa-teal/5' : 'border-transparent hover:bg-gray-50'} ${inMonth ? '' : 'opacity-40'}`}>
                                <span className={`text-xs font-bold w-6 h-6 rounded-full flex items-center justify-center ${k === today ? 'bg-gray-900 text-white' : 'text-gray-700'}`}>{d.getDate()}</span>
                                <div className="space-y-0.5 w-full">
                                    {day?.items.slice(0, 2).map((i) => (
                                        <div key={i.id} className="flex items-center gap-1 text-[10px] font-semibold text-gray-700 truncate">
                                            <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${STATUS_TONE[i.status] || 'bg-gray-300'}`} />
                                            <span className="truncate">{i.name}</span>
                                        </div>
                                    ))}
                                    {day && day.items.length < 2 && day.projected.slice(0, 2 - day.items.length).map((p, idx) => (
                                        <div key={`p${idx}`} className="flex items-center gap-1 text-[10px] font-semibold text-violet-600 truncate border border-dashed border-violet-200 rounded px-1">
                                            <Repeat size={8} className="shrink-0" /><span className="truncate">{p.name}</span>
                                        </div>
                                    ))}
                                    {n > 2 && <div className="text-[10px] font-bold text-gray-400">+{n - 2} more</div>}
                                </div>
                            </button>
                        );
                    })}
                </div>
                <div className="flex flex-wrap gap-3 text-[10px] font-bold text-gray-500">
                    {['pending', 'running', 'paused', 'completed', 'failed'].map((s) => (
                        <span key={s} className="flex items-center gap-1"><span className={`w-2 h-2 rounded-full ${STATUS_TONE[s]}`} />{STATUS_TEXT[s]}</span>
                    ))}
                    <span className="flex items-center gap-1 text-violet-600"><Repeat size={10} /> Coming repeat</span>
                </div>
            </section>

            <aside className="xl:col-span-4 rounded-3xl bg-white border border-gray-100 shadow-sm p-5 space-y-3 xl:sticky xl:top-24 self-start">
                <p className="text-[11px] font-black uppercase tracking-wider text-gray-500 flex items-center gap-1.5"><CalendarDays size={13} />
                    {new Date(`${selected}T00:00:00`).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })}</p>
                {sel.items.length === 0 && sel.projected.length === 0 && <p className="text-sm text-gray-400 py-6 text-center">Nothing planned on this day.</p>}
                {sel.items.map((i) => (
                    <div key={i.id} className="rounded-2xl border border-gray-100 p-3 space-y-1.5">
                        <div className="flex items-start justify-between gap-2">
                            <p className="text-sm font-bold text-gray-800">{i.name}</p>
                            <span className="text-[10px] font-black uppercase px-2 py-0.5 rounded-full bg-gray-100 text-gray-600 shrink-0">{STATUS_TEXT[i.status] || i.status}</span>
                        </div>
                        <p className="text-xs text-gray-500 flex items-center gap-1.5">
                            {new Date(i.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · <Users size={11} /> {i.target_name || (i.type === 'instant' ? 'Direct list' : '—')} · {(i.total_recipients || 0).toLocaleString()}
                        </p>
                        {i.repeat && (
                            <div className="flex items-center justify-between gap-2 pt-1">
                                <span className="text-[11px] font-bold text-violet-600 flex items-center gap-1"><Repeat size={11} /> {i.repeat}{i.series_index ? ` · run ${i.series_index + 1}` : ''}</span>
                                <button onClick={() => stopSeries(i.id)} disabled={busy === i.id} className="inline-flex items-center gap-1 text-[11px] font-bold text-rose-600 hover:underline disabled:opacity-50">
                                    {busy === i.id ? <Loader2 size={11} className="animate-spin" /> : <StopCircle size={11} />} Stop repeating
                                </button>
                            </div>
                        )}
                    </div>
                ))}
                {sel.projected.map((p, idx) => (
                    <div key={`p${idx}`} className="rounded-2xl border border-dashed border-violet-200 bg-violet-50/40 p-3 space-y-1">
                        <p className="text-sm font-bold text-violet-800">{p.name}</p>
                        <p className="text-xs text-violet-600">{new Date(p.at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })} · {p.rule}</p>
                        <p className="text-[10px] text-violet-500">Created automatically when the run before it starts.</p>
                    </div>
                ))}
            </aside>
        </div>
    );
};

export default CampaignCalendar;
