import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { RefreshCw, X } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';

/**
 * AI usage (2026-12-03): every AI call with its task, key, model and the provider's real token counts;
 * failed calls (quota, auth, ...) are counted too. Costs are estimates at paid-tier prices (0 on a free tier).
 * Backend: GET /api/ai-brain/usage, /api/ai-brain/usage/calls (core/repositories/ai-usage.js).
 */

interface Row {
    calls: number; ok: number; failed: number; quota_errors: number;
    input_tokens: number; output_tokens: number; avg_latency_ms: number; est_cost: number | null;
}
interface PurposeRow extends Row { purpose: string }
interface KeyRow extends Row { key_label: string; provider: string | null; model: string | null; last_at: string | null }
interface DayRow extends Row { day: string }
interface ModelRow extends Row { model: string }
interface Summary {
    days: number; totals: Row; byPurpose: PurposeRow[]; byKey: KeyRow[]; byDay: DayRow[]; todayByModel: ModelRow[];
    errors: { error_kind: string; count: number; last_at: string }[];
}
interface Call {
    id: number; timestamp: string; purpose: string; status: 'ok' | 'error'; error_kind: string | null; error_message: string | null;
    key_label: string | null; model: string | null; input_tokens: number; output_tokens: number; est_cost: number | null;
    latency: number | null; customer_number: string | null; user_query: string | null; ai_response: string | null;
}

/** What each AI task is, for people (unknown names are shown as they are). */
const TASK_LABEL: Record<string, string> = {
    auto_reply: 'গ্রাহককে AI উত্তর',
    image_describe: 'ছবি বোঝা',
    voice_transcribe: 'voice note লেখায়',
    chat_summary: 'চ্যাট সারাংশ (স্টাফ)',
    chat_summary_auto: 'চ্যাট সারাংশ (স্বয়ংক্রিয়)',
    summarization: 'দীর্ঘ মেমোরি সারাংশ',
    chat_suggest: 'উত্তরের পরামর্শ (স্টাফ)',
    chat_order_extract: 'চ্যাট থেকে অর্ডার',
    intel_brief: 'Intelligence brief',
    template_generation: 'টেমপ্লেট লেখা',
    profile_tuning: 'প্রোফাইল টিউনিং',
    knowledge_tuning: 'নলেজ টিউনিং',
};
const ERROR_LABEL: Record<string, string> = { quota: 'কোটা শেষ', auth: 'key বাতিল', model: 'model পাওয়া যায় না', transient: 'সাময়িক সমস্যা', other: 'অন্যান্য' };

const fmt = (n: number | null | undefined): string => (n === null || n === undefined ? '—' : Math.round(n).toLocaleString('en-US'));
const tokensShort = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
const money = (n: number | null | undefined): string => (n === null || n === undefined ? '—' : n === 0 ? '$0' : n < 0.01 ? `$${n.toFixed(4)}` : `$${n.toFixed(2)}`);
const taskName = (p: string): string => TASK_LABEL[p] || p;
const when = (iso: string): string => new Date(iso).toLocaleString('bn-BD', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });

interface Props { keyFilter?: string | null; onClearKey?: () => void; refreshSignal?: number }

const AIUsagePanel: React.FC<Props> = ({ keyFilter = null, onClearKey, refreshSignal = 0 }) => {
    const [days, setDays] = useState<number>(7);
    const [summary, setSummary] = useState<Summary | null>(null);
    const [calls, setCalls] = useState<Call[]>([]);
    const [total, setTotal] = useState(0);
    const [purpose, setPurpose] = useState<string>('');
    const [status, setStatus] = useState<'' | 'ok' | 'error'>('');
    const [page, setPage] = useState(0);
    const [open, setOpen] = useState<number | null>(null);
    const [error, setError] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const PAGE = 25;

    const loadSummary = useCallback(async () => {
        try {
            const res = await apiFetch(`/api/ai-brain/usage?days=${days}`);
            const data = await res.json();
            if (!data.success) throw new Error(data.error || 'Could not load AI usage');
            setSummary(data);
            setError(null);
        } catch (e) { setError(e instanceof Error ? e.message : String(e)); }
    }, [days]);

    const loadCalls = useCallback(async () => {
        setLoading(true);
        try {
            const qs = new URLSearchParams({ days: String(Math.max(days, 1)), limit: String(PAGE), offset: String(page * PAGE) });
            if (purpose) qs.set('purpose', purpose);
            if (status) qs.set('status', status);
            if (keyFilter) qs.set('key', keyFilter);
            const res = await apiFetch(`/api/ai-brain/usage/calls?${qs.toString()}`);
            const data = await res.json();
            if (!data.success) throw new Error(data.error || 'Could not load AI calls');
            setCalls(data.calls || []);
            setTotal(data.total || 0);
        } catch (e) { setError(e instanceof Error ? e.message : String(e)); } finally { setLoading(false); }
    }, [days, page, purpose, status, keyFilter]);

    useEffect(() => { loadSummary(); }, [loadSummary, refreshSignal]);
    useEffect(() => { loadCalls(); }, [loadCalls, refreshSignal]);
    useEffect(() => { setPage(0); }, [days, purpose, status, keyFilter]);
    useEffect(() => {
        const t = window.setInterval(() => { loadSummary(); loadCalls(); }, 60000);
        return () => window.clearInterval(t);
    }, [loadSummary, loadCalls]);

    const maxDay = useMemo(() => Math.max(1, ...(summary ? summary.byDay.map((d) => d.calls) : [1])), [summary]);
    const t = summary ? summary.totals : null;
    const successPct = t && t.calls ? Math.round((t.ok / t.calls) * 100) : null;

    return (
        <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2 className="text-xl font-black text-gray-900">AI ব্যবহার</h2>
                    <p className="text-xs text-gray-500 max-w-2xl">
                        প্রতিটা AI কাজ কোন key আর model দিয়ে হয়েছে, কত token লেগেছে, কোনগুলো ব্যর্থ হয়েছে। token সংখ্যা provider-এর উত্তর থেকে নেওয়া;
                        খরচ paid plan-এর দামে আনুমানিক (ফ্রি tier-এ আসল খরচ ০)। "আজ" মানে Pacific দিন, কারণ Google-এর ফ্রি সীমা তখনই নতুন হয়।
                    </p>
                </div>
                <div className="flex items-center gap-2">
                    <div className="flex bg-gray-100 rounded-xl p-1 text-[11px] font-bold">
                        {[[1, 'আজ'], [7, '৭ দিন'], [30, '৩০ দিন']].map(([d, label]) => (
                            <button key={d} onClick={() => setDays(d as number)} className={`px-3 py-1.5 rounded-lg ${days === d ? 'bg-white shadow text-purple-700' : 'text-gray-500'}`}>{label}</button>
                        ))}
                    </div>
                    <button onClick={() => { loadSummary(); loadCalls(); }} className="p-2.5 rounded-xl border border-gray-200 bg-white text-gray-500 hover:text-purple-600" title="রিফ্রেশ"><RefreshCw size={16} /></button>
                </div>
            </div>

            {error && <div className="p-3 rounded-xl bg-rose-50 text-rose-700 text-xs">{error}</div>}

            {t && (
                <div className="grid grid-cols-2 md:grid-cols-5 gap-3">
                    {[
                        ['মোট AI কাজ', fmt(t.calls), `${fmt(t.ok)} সফল · ${fmt(t.failed)} ব্যর্থ`],
                        ['সফলতার হার', successPct === null ? '—' : `${successPct}%`, `${fmt(t.quota_errors)} বার কোটা শেষ`],
                        ['ইনপুট token', tokensShort(t.input_tokens), 'AI-কে পাঠানো'],
                        ['আউটপুট token', tokensShort(t.output_tokens), 'AI-এর উত্তর'],
                        ['আনুমানিক খরচ', money(t.est_cost), 'paid plan-এ হলে'],
                    ].map(([label, value, sub]) => (
                        <div key={label} className="p-4 rounded-2xl bg-white border border-gray-100 shadow-sm">
                            <div className="text-[11px] font-bold text-gray-500">{label}</div>
                            <div className="text-2xl font-black text-gray-900 mt-1">{value}</div>
                            <div className="text-[10px] text-gray-400 mt-0.5">{sub}</div>
                        </div>
                    ))}
                </div>
            )}

            {summary && summary.byDay.length > 1 && (
                <div className="p-4 rounded-2xl bg-white border border-gray-100">
                    <div className="text-xs font-bold text-gray-600 mb-3">দিনে কতগুলো AI কাজ (সবুজ সফল, লাল ব্যর্থ)</div>
                    <div className="flex items-end gap-1 h-28">
                        {summary.byDay.map((d) => (
                            <div key={d.day} className="flex-1 flex flex-col justify-end items-center min-w-[10px]" title={`${d.day}: ${d.calls} কাজ (${d.failed} ব্যর্থ), ${tokensShort(d.input_tokens + d.output_tokens)} token`}>
                                <div className="w-full bg-rose-400 rounded-t" style={{ height: `${(d.failed / maxDay) * 100}%` }} />
                                <div className="w-full bg-emerald-400" style={{ height: `${(d.ok / maxDay) * 100}%` }} />
                                <div className="text-[9px] text-gray-400 mt-1">{d.day.slice(5)}</div>
                            </div>
                        ))}
                    </div>
                </div>
            )}

            {summary && (
                <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                    <div className="p-4 rounded-2xl bg-white border border-gray-100 overflow-x-auto">
                        <div className="text-xs font-bold text-gray-600 mb-2">কোন কাজে কত</div>
                        <table className="w-full text-[11px]">
                            <thead><tr className="text-gray-400 text-left"><th className="py-1">কাজ</th><th className="text-right">বার</th><th className="text-right">ব্যর্থ</th><th className="text-right">ইনপুট</th><th className="text-right">আউটপুট</th><th className="text-right">গড় সময়</th><th className="text-right">খরচ</th></tr></thead>
                            <tbody>
                                {summary.byPurpose.map((r) => (
                                    <tr key={r.purpose} className="border-t border-gray-50 hover:bg-purple-50/40 cursor-pointer" onClick={() => setPurpose(purpose === r.purpose ? '' : r.purpose)}>
                                        <td className={`py-1.5 font-bold ${purpose === r.purpose ? 'text-purple-700' : 'text-gray-700'}`} title={r.purpose}>{taskName(r.purpose)}</td>
                                        <td className="text-right">{fmt(r.calls)}</td>
                                        <td className={`text-right ${r.failed ? 'text-rose-600 font-bold' : 'text-gray-400'}`}>{fmt(r.failed)}</td>
                                        <td className="text-right">{tokensShort(r.input_tokens)}</td>
                                        <td className="text-right">{tokensShort(r.output_tokens)}</td>
                                        <td className="text-right">{r.avg_latency_ms ? `${(r.avg_latency_ms / 1000).toFixed(1)}s` : '—'}</td>
                                        <td className="text-right">{money(r.est_cost)}</td>
                                    </tr>
                                ))}
                                {summary.byPurpose.length === 0 && <tr><td colSpan={7} className="py-3 text-center text-gray-400">এই সময়ে কোনো AI কাজ হয়নি</td></tr>}
                            </tbody>
                        </table>
                    </div>

                    <div className="p-4 rounded-2xl bg-white border border-gray-100 overflow-x-auto">
                        <div className="text-xs font-bold text-gray-600 mb-2">কোন key / model-এ কত</div>
                        <table className="w-full text-[11px]">
                            <thead><tr className="text-gray-400 text-left"><th className="py-1">key</th><th>model</th><th className="text-right">বার</th><th className="text-right">কোটা শেষ</th><th className="text-right">token</th><th className="text-right">শেষ ব্যবহার</th></tr></thead>
                            <tbody>
                                {summary.byKey.map((r) => (
                                    <tr key={`${r.key_label}|${r.model}`} className="border-t border-gray-50">
                                        <td className="py-1.5 font-bold text-gray-700">{r.key_label}</td>
                                        <td className="text-gray-500">{r.model}</td>
                                        <td className="text-right">{fmt(r.calls)}</td>
                                        <td className={`text-right ${r.quota_errors ? 'text-amber-600 font-bold' : 'text-gray-400'}`}>{fmt(r.quota_errors)}</td>
                                        <td className="text-right">{tokensShort(r.input_tokens + r.output_tokens)}</td>
                                        <td className="text-right text-gray-500">{r.last_at ? when(r.last_at) : '—'}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                        {summary.todayByModel.length > 0 && (
                            <div className="mt-3 pt-3 border-t border-gray-100">
                                <div className="text-[11px] font-bold text-gray-600 mb-1">আজ model অনুযায়ী (ফ্রি দৈনিক সীমার সাথে মিলিয়ে দেখুন, সীমা project ও model ধরে)</div>
                                <div className="flex flex-wrap gap-2">
                                    {summary.todayByModel.map((m) => (
                                        <span key={m.model} className="px-2 py-1 rounded-lg bg-gray-50 text-[11px]">
                                            <b>{m.model}</b>: {m.calls} বার{m.quota_errors ? ` · কোটা শেষ ${m.quota_errors}` : ''}
                                        </span>
                                    ))}
                                </div>
                            </div>
                        )}
                        {summary.errors.length > 0 && (
                            <div className="mt-3 flex flex-wrap gap-2 text-[11px]">
                                {summary.errors.map((e) => (
                                    <button key={e.error_kind} onClick={() => setStatus('error')} className="px-2 py-1 rounded-lg bg-rose-50 text-rose-700">
                                        {ERROR_LABEL[e.error_kind] || e.error_kind}: {e.count}
                                    </button>
                                ))}
                            </div>
                        )}
                    </div>
                </div>
            )}

            <div className="p-4 rounded-2xl bg-white border border-gray-100">
                <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
                    <div className="text-xs font-bold text-gray-600">সাম্প্রতিক AI কাজ ({fmt(total)})</div>
                    <div className="flex flex-wrap items-center gap-2 text-[11px]">
                        {keyFilter && (
                            <span className="flex items-center gap-1 px-2 py-1 rounded-lg bg-purple-50 text-purple-700">key: {keyFilter}
                                {onClearKey && <button onClick={onClearKey}><X size={12} /></button>}
                            </span>
                        )}
                        <select value={purpose} onChange={(e) => setPurpose(e.target.value)} className="rounded-lg border border-gray-200 px-2 py-1">
                            <option value="">সব কাজ</option>
                            {(summary ? summary.byPurpose : []).map((r) => <option key={r.purpose} value={r.purpose}>{taskName(r.purpose)}</option>)}
                        </select>
                        <select value={status} onChange={(e) => setStatus(e.target.value as '' | 'ok' | 'error')} className="rounded-lg border border-gray-200 px-2 py-1">
                            <option value="">সফল ও ব্যর্থ</option>
                            <option value="ok">শুধু সফল</option>
                            <option value="error">শুধু ব্যর্থ</option>
                        </select>
                    </div>
                </div>
                <div className="overflow-x-auto">
                    <table className="w-full text-[11px]">
                        <thead><tr className="text-gray-400 text-left"><th className="py-1">সময়</th><th>কাজ</th><th>key / model</th><th className="text-right">ইনপুট</th><th className="text-right">আউটপুট</th><th className="text-right">সময় লেগেছে</th><th>ফল</th></tr></thead>
                        <tbody>
                            {calls.map((c) => (
                                <React.Fragment key={c.id}>
                                    <tr className="border-t border-gray-50 hover:bg-gray-50 cursor-pointer" onClick={() => setOpen(open === c.id ? null : c.id)}>
                                        <td className="py-1.5 text-gray-500 whitespace-nowrap">{when(c.timestamp)}</td>
                                        <td className="font-bold text-gray-700">{taskName(c.purpose)}</td>
                                        <td className="text-gray-500">{c.key_label}<span className="text-gray-300"> · </span>{c.model}</td>
                                        <td className="text-right">{fmt(c.input_tokens)}</td>
                                        <td className="text-right">{fmt(c.output_tokens)}</td>
                                        <td className="text-right">{c.latency ? `${(c.latency / 1000).toFixed(1)}s` : '—'}</td>
                                        <td>{c.status === 'ok' ? <span className="text-emerald-600">✅</span> : <span className="text-rose-600 font-bold">❌ {ERROR_LABEL[c.error_kind || 'other'] || c.error_kind}</span>}</td>
                                    </tr>
                                    {open === c.id && (
                                        <tr className="bg-gray-50/60">
                                            <td colSpan={7} className="p-3 text-[11px] text-gray-600 space-y-1">
                                                {c.customer_number && c.customer_number !== 'SYSTEM' && <div><b>গ্রাহক:</b> {c.customer_number}</div>}
                                                {c.user_query && <div><b>অনুরোধ:</b> {c.user_query}</div>}
                                                {c.ai_response && <div><b>উত্তর:</b> {c.ai_response}</div>}
                                                {c.error_message && <div className="text-rose-600"><b>Error:</b> {c.error_message}</div>}
                                                <div><b>আনুমানিক খরচ:</b> {money(c.est_cost)}</div>
                                            </td>
                                        </tr>
                                    )}
                                </React.Fragment>
                            ))}
                            {!loading && calls.length === 0 && <tr><td colSpan={7} className="py-4 text-center text-gray-400">কিছু নেই</td></tr>}
                        </tbody>
                    </table>
                </div>
                {total > PAGE && (
                    <div className="flex justify-end items-center gap-2 mt-3 text-[11px]">
                        <button disabled={page === 0} onClick={() => setPage(page - 1)} className="px-3 py-1 rounded-lg border border-gray-200 disabled:opacity-40">আগের</button>
                        <span className="text-gray-500">{page + 1} / {Math.ceil(total / PAGE)}</span>
                        <button disabled={(page + 1) * PAGE >= total} onClick={() => setPage(page + 1)} className="px-3 py-1 rounded-lg border border-gray-200 disabled:opacity-40">পরের</button>
                    </div>
                )}
            </div>
        </div>
    );
};

export default AIUsagePanel;
