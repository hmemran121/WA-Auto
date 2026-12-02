import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Loader2, Timer, AlertTriangle } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';

/** Response-time report for managers (message-section Phase 4): how fast customers get an answer. */

const fmt = (sec: number | null | undefined) => {
    if (sec === null || sec === undefined) return '—';
    if (sec < 60) return `${sec} সে.`;
    if (sec < 3600) return `${Math.round(sec / 60)} মি.`;
    const h = Math.floor(sec / 3600);
    const m = Math.round((sec % 3600) / 60);
    return h >= 24 ? `${Math.round(h / 24)} দিন` : `${h} ঘ. ${m ? `${m} মি.` : ''}`;
};
const responderLabel = (r: any) => r.kind === 'staff' ? (r.name || 'স্টাফ') : r.kind === 'ai' ? '🤖 AI অটো-রিপ্লাই'
    : r.kind === 'phone' ? '📱 ফোন থেকে' : r.kind === 'system' ? '⚙️ সিস্টেম' : 'অজানা';

export const SlaReport: React.FC<{ open: boolean; onClose: () => void }> = ({ open, onClose }) => {
    const [days, setDays] = useState(7);
    const [data, setData] = useState<any>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        if (!open) return;
        let gone = false;
        setLoading(true); setError(null);
        apiFetch(`/api/reports/chat-sla?days=${days}&tz=${new Date().getTimezoneOffset()}`)
            .then(r => r.json())
            .then(d => { if (!gone) { if (d.success) setData(d); else setError(d.error || 'রিপোর্ট আনা যায়নি'); } })
            .catch(e => { if (!gone) setError(e?.message || 'রিপোর্ট আনা যায়নি'); })
            .finally(() => { if (!gone) setLoading(false); });
        return () => { gone = true; };
    }, [open, days]);

    if (!open) return null;
    const o = data?.overall;
    const maxDayMedian = Math.max(1, ...(data?.byDay || []).map((d: any) => d.medianSec || 0));

    return createPortal(
        <div className="fixed inset-0 z-[900] bg-black/50 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4" onClick={onClose}>
            <div className="w-full sm:max-w-3xl max-h-[92vh] overflow-y-auto bg-white rounded-t-3xl sm:rounded-3xl shadow-2xl" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true">
                <div className="sticky top-0 bg-white/95 backdrop-blur px-5 py-4 border-b border-gray-100 flex items-center gap-3 z-10">
                    <div className="w-9 h-9 rounded-xl bg-emerald-50 text-emerald-600 flex items-center justify-center"><Timer size={18} /></div>
                    <div className="flex-1">
                        <h3 className="text-base font-black text-gray-900">উত্তরের গতি (SLA)</h3>
                        <p className="text-[11px] text-gray-500">কাস্টমার লেখার পর প্রথম উত্তর কত সময়ে গেছে · রাত/ছুটিসহ ঘড়ির সময়</p>
                    </div>
                    <select value={days} onChange={e => setDays(Number(e.target.value))} className="px-3 py-2 rounded-xl border border-gray-200 text-xs font-bold bg-white">
                        <option value={1}>আজ ও গতকাল</option>
                        <option value={7}>৭ দিন</option>
                        <option value={30}>৩০ দিন</option>
                        <option value={90}>৯০ দিন</option>
                    </select>
                    <button onClick={onClose} className="w-9 h-9 rounded-full hover:bg-gray-100 flex items-center justify-center text-gray-500"><X size={18} /></button>
                </div>

                <div className="p-5 space-y-5">
                    {loading && !data && <div className="py-16 flex justify-center"><Loader2 className="animate-spin text-emerald-600" /></div>}
                    {error && <div className="p-3 rounded-xl bg-rose-50 text-rose-700 text-xs font-bold">{error}</div>}
                    {data && (
                        <>
                            {data.waitingNow?.count > 0 && (
                                <div className="p-3 rounded-2xl bg-amber-50 border border-amber-200 text-amber-800 text-xs font-bold flex items-center gap-2">
                                    <AlertTriangle size={15} /> এখন {data.waitingNow.count}টা চ্যাট {data.waitingNow.olderThanMin} মিনিটের বেশি উত্তরের অপেক্ষায় (গত ৭ দিনের)।
                                </div>
                            )}
                            <div className="grid grid-cols-2 sm:grid-cols-4 gap-3">
                                {[
                                    { label: 'মাঝামাঝি সময় (median)', value: fmt(o.medianSec), accent: 'text-emerald-600' },
                                    { label: 'গড়', value: fmt(o.avgSec), accent: 'text-gray-800' },
                                    { label: '৫ মিনিটের মধ্যে', value: o.within5m === null ? '—' : `${o.within5m}%`, accent: 'text-sky-600' },
                                    { label: 'উত্তর হয়নি', value: String(o.unanswered), accent: o.unanswered ? 'text-rose-600' : 'text-gray-800' },
                                ].map(t => (
                                    <div key={t.label} className="p-4 rounded-2xl border border-gray-100 bg-gray-50/60">
                                        <div className="text-[10px] font-black uppercase tracking-widest text-gray-400">{t.label}</div>
                                        <div className={`text-xl font-black mt-1 ${t.accent}`}>{t.value}</div>
                                    </div>
                                ))}
                            </div>
                            <div className="text-[11px] text-gray-500">
                                মোট {o.turns}টা কাস্টমার-প্রশ্ন · {o.answered}টার উত্তর · ১৫ মিনিটে {o.within15m ?? '—'}% · ১ ঘণ্টায় {o.within60m ?? '—'}% · ৯০% উত্তর {fmt(o.p90Sec)}-এর মধ্যে
                            </div>

                            <section>
                                <h4 className="text-[11px] font-black uppercase tracking-widest text-gray-400 mb-2">কে উত্তর দিয়েছে</h4>
                                {!data.attribution && <p className="text-xs text-amber-700 mb-2">স্টাফ-ভিত্তিক হিসাব migration চালানোর পর থেকে শুরু হবে।</p>}
                                <div className="overflow-x-auto rounded-2xl border border-gray-100">
                                    <table className="w-full text-xs">
                                        <thead className="bg-gray-50 text-[10px] uppercase tracking-widest text-gray-400">
                                            <tr><th className="text-left p-3">কে</th><th className="text-right p-3">উত্তর</th><th className="text-right p-3">মাঝামাঝি</th><th className="text-right p-3">গড়</th><th className="text-right p-3">৫ মি.-এ</th></tr>
                                        </thead>
                                        <tbody>
                                            {data.byResponder.length === 0 && <tr><td colSpan={5} className="p-4 text-center text-gray-400">এই সময়ে কোনো উত্তর নেই</td></tr>}
                                            {data.byResponder.map((r: any) => (
                                                <tr key={r.key} className="border-t border-gray-100">
                                                    <td className="p-3 font-bold text-gray-800">{responderLabel(r)}</td>
                                                    <td className="p-3 text-right">{r.answered}</td>
                                                    <td className="p-3 text-right font-black">{fmt(r.medianSec)}</td>
                                                    <td className="p-3 text-right">{fmt(r.avgSec)}</td>
                                                    <td className="p-3 text-right">{r.within5m === null ? '—' : `${r.within5m}%`}</td>
                                                </tr>
                                            ))}
                                        </tbody>
                                    </table>
                                </div>
                            </section>

                            {data.byDay.length > 0 && (
                                <section>
                                    <h4 className="text-[11px] font-black uppercase tracking-widest text-gray-400 mb-2">দিন অনুযায়ী (মাঝামাঝি উত্তর-সময়)</h4>
                                    <div className="space-y-1.5">
                                        {data.byDay.map((d: any) => (
                                            <div key={d.day} className="flex items-center gap-3 text-[11px]">
                                                <span className="w-20 shrink-0 text-gray-500">{new Date(`${d.day}T00:00:00`).toLocaleDateString([], { day: '2-digit', month: 'short' })}</span>
                                                <div className="flex-1 h-4 rounded-full bg-gray-100 overflow-hidden">
                                                    <div className="h-full rounded-full bg-gradient-to-r from-emerald-400 to-emerald-600" style={{ width: `${d.medianSec ? Math.max(4, (d.medianSec / maxDayMedian) * 100) : 0}%` }} />
                                                </div>
                                                <span className="w-16 shrink-0 text-right font-bold text-gray-700">{fmt(d.medianSec)}</span>
                                                <span className="w-20 shrink-0 text-right text-gray-400">{d.answered}/{d.turns}</span>
                                            </div>
                                        ))}
                                    </div>
                                </section>
                            )}
                        </>
                    )}
                </div>
            </div>
        </div>,
        document.body
    );
};
