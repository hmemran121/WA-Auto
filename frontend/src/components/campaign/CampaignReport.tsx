import React, { useCallback, useEffect, useState } from 'react';
import { RefreshCw, MessageCircle, Download } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';
import { SaveAsGroup, FollowupProgress, RevenueCard, HotLeadsCard, ABCard } from './CampaignReportExtras';

interface Funnel {
    total: number;
    processed: number;
    sent: number;
    delivered: number;
    read: number;
    replied: number;
    failed: number;
    unconfirmed: number;
    skipped: number;
    opted_out: number;
}
interface Recipient {
    phone: string;
    name: string | null;
    status: 'skipped' | 'failed' | 'unconfirmed' | 'sent' | 'delivered' | 'read';
    skip_reason: string | null;
    error: string | null;
    sent_at: string | null;
    delivered_at: string | null;
    read_at: string | null;
    replied_at: string | null;
    first_reply: string | null;
    reply_count: number;
    opted_out_at: string | null;
    tags: string[] | null;
}
type Filter = '' | 'sent' | 'delivered' | 'read' | 'replied' | 'read_no_reply' | 'no_reply' | 'failed' | 'unconfirmed' | 'skipped' | 'opted_out';

const STATUS_STYLE: Record<Recipient['status'], string> = {
    read: 'bg-indigo-50 text-indigo-700 border-indigo-200',
    delivered: 'bg-emerald-50 text-emerald-700 border-emerald-200',
    sent: 'bg-gray-100 text-gray-700 border-gray-200',
    unconfirmed: 'bg-amber-50 text-amber-700 border-amber-200',
    failed: 'bg-rose-50 text-rose-700 border-rose-200',
    skipped: 'bg-gray-50 text-gray-500 border-gray-200',
};
const SKIP_LABEL: Record<string, string> = {
    opt_out: 'said STOP', not_on_whatsapp: 'not on WhatsApp', manual: 'blocklisted',
    frequency_cap: 'got enough campaigns lately', recent_order: 'ordered recently', active_chat: 'chatting with us',
};

const pct = (n: number, d: number) => (d > 0 ? `${Math.round((n / d) * 100)}%` : '–');
const when = (s: string | null) => {
    if (!s) return '';
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
};

/**
 * Campaign report (campaign_recipients): the funnel sent → delivered → read → replied, plus failed,
 * unconfirmed, skipped and opt-outs, and every recipient with times and their first reply.
 * Each funnel card is also a filter. Refreshes when a recipient replies.
 */
const CampaignReport: React.FC<{ campaignId: number | string; socket?: any }> = ({ campaignId, socket }) => {
    const [funnel, setFunnel] = useState<Funnel | null>(null);
    const [items, setItems] = useState<Recipient[]>([]);
    const [filter, setFilter] = useState<Filter>('');
    const [loading, setLoading] = useState(true);
    const [error, setError] = useState<string | null>(null);
    const [tick, setTick] = useState(0);

    const exportCsv = async () => {
        try {
            const qs = new URLSearchParams();
            if (filter) qs.set('filter', filter);
            const res = await apiFetch(`/api/campaigns/${campaignId}/recipients.csv?${qs.toString()}`);
            const blob = await res.blob();
            const url = URL.createObjectURL(blob);
            const a = document.createElement('a');
            a.href = url;
            a.download = `campaign-${campaignId}_recipients.csv`;
            a.click();
            URL.revokeObjectURL(url);
        } catch (e: any) {
            setError(e.message || 'Could not export the report');
        }
    };

    const load = useCallback(async () => {
        try {
            const qs = new URLSearchParams({ limit: '1000' });
            if (filter) qs.set('filter', filter);
            const res = await apiFetch(`/api/campaigns/${campaignId}/recipients?${qs.toString()}`);
            const data = await res.json();
            if (data.success) { setFunnel(data.funnel); setItems(data.items); setError(null); setTick((t) => t + 1); }
            else setError(data.error || 'Could not load the report');
        } catch (e: any) { setError(e.message); }
        finally { setLoading(false); }
    }, [campaignId, filter]);

    useEffect(() => { setLoading(true); load(); }, [load]);

    useEffect(() => {
        if (!socket) return;
        const onUpdate = (d: any) => { if (!d || String(d.campaignId) === String(campaignId)) load(); };
        socket.on('campaign_recipient_update', onUpdate);
        socket.on('process_end', onUpdate);
        return () => { socket.off('campaign_recipient_update', onUpdate); socket.off('process_end', onUpdate); };
    }, [socket, campaignId, load]);

    if (loading && !funnel) {
        return <div className="flex justify-center p-12"><RefreshCw className="animate-spin text-indigo-500" size={32} /></div>;
    }
    if (error && !funnel) return <p className="text-sm text-rose-600 p-4">{error}</p>;
    if (!funnel) return null;

    const cards: { id: Filter; label: string; value: number; hint: string; tone: string }[] = [
        { id: '', label: 'Recipients', value: funnel.total || funnel.processed, hint: `${funnel.processed} processed`, tone: 'text-gray-800' },
        { id: 'sent', label: 'Sent', value: funnel.sent, hint: pct(funnel.sent, funnel.processed), tone: 'text-gray-800' },
        { id: 'delivered', label: 'Delivered', value: funnel.delivered, hint: pct(funnel.delivered, funnel.sent), tone: 'text-emerald-700' },
        { id: 'read', label: 'Seen', value: funnel.read, hint: pct(funnel.read, funnel.delivered), tone: 'text-indigo-700' },
        { id: 'replied', label: 'Replied', value: funnel.replied, hint: pct(funnel.replied, funnel.sent), tone: 'text-teal-700' },
    ];
    const minor: { id: Filter; label: string; value: number }[] = [
        { id: 'read_no_reply', label: 'Seen, no reply', value: Math.max(0, funnel.read - funnel.replied) },
        { id: 'failed', label: 'Failed', value: funnel.failed },
        { id: 'unconfirmed', label: 'Unconfirmed', value: funnel.unconfirmed },
        { id: 'skipped', label: 'Skipped', value: funnel.skipped },
        { id: 'opted_out', label: 'Said STOP', value: funnel.opted_out },
    ];

    return (
        <div className="space-y-5">
            <div className="grid grid-cols-2 sm:grid-cols-5 gap-3">
                {cards.map((c) => (
                    <button
                        key={c.label}
                        onClick={() => setFilter(c.id)}
                        aria-pressed={filter === c.id}
                        className={`text-left bg-white p-4 rounded-xl border shadow-sm transition-colors ${filter === c.id ? 'border-indigo-400 ring-2 ring-indigo-100' : 'border-gray-100 hover:border-gray-300'}`}
                    >
                        <div className="text-xs font-medium text-gray-500">{c.label}</div>
                        <div className={`text-2xl font-black tabular-nums ${c.tone}`}>{c.value}</div>
                        <div className="text-[11px] text-gray-400 tabular-nums">{c.hint}</div>
                    </button>
                ))}
            </div>

            <div className="flex flex-wrap gap-2">
                {minor.map((m) => (
                    <button
                        key={m.id}
                        onClick={() => setFilter(filter === m.id ? '' : m.id)}
                        aria-pressed={filter === m.id}
                        className={`px-3 py-1.5 rounded-full border text-xs font-bold ${filter === m.id ? 'border-indigo-400 bg-indigo-50 text-indigo-700' : 'border-gray-200 bg-white text-gray-600 hover:border-gray-300'}`}
                    >
                        {m.label} <span className="ml-1 tabular-nums opacity-70">{m.value}</span>
                    </button>
                ))}
            </div>

            <SaveAsGroup
                campaignId={campaignId}
                filter={filter}
                filterLabel={[...cards, ...minor].find((c) => c.id === filter)?.label || 'Recipients'}
                count={([...cards, ...minor].find((c) => c.id === filter)?.value) ?? items.length}
            />

            <ABCard campaignId={campaignId} refreshKey={tick} />

            <FollowupProgress campaignId={campaignId} refreshKey={tick} />

            <HotLeadsCard campaignId={campaignId} refreshKey={tick} />
            <RevenueCard campaignId={campaignId} refreshKey={tick} />

            {funnel.processed === 0 ? (
                <p className="text-sm text-gray-500 bg-white rounded-xl border border-gray-100 p-4">
                    No per-number tracking for this campaign yet (campaigns sent before this report existed only show totals).
                </p>
            ) : (
                <>
                <div className="flex items-center justify-between gap-2">
                    <p className="text-sm font-black text-gray-800">Recipients <span className="font-medium text-gray-400 tabular-nums">· {items.length.toLocaleString()}</span></p>
                    <button onClick={exportCsv} className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-gray-200 bg-white text-gray-600 text-xs font-bold hover:border-indigo-300 hover:text-indigo-700">
                        <Download size={14} /> Export CSV
                    </button>
                </div>
                <div className="bg-white border border-gray-200 rounded-xl overflow-hidden shadow-sm max-h-[24rem] overflow-y-auto custom-scrollbar">
                    <table className="w-full text-left text-sm">
                        <thead className="bg-gray-50 sticky top-0 border-b text-xs text-gray-500">
                            <tr>
                                <th className="p-3">Contact</th>
                                <th className="p-3">Status</th>
                                <th className="p-3 hidden md:table-cell">Sent · Seen</th>
                                <th className="p-3">Reply</th>
                            </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100">
                            {items.length === 0 && (
                                <tr><td colSpan={4} className="p-4 text-gray-400">No one in this group.</td></tr>
                            )}
                            {items.map((r) => (
                                <tr key={r.phone} className="align-top">
                                    <td className="p-3">
                                        <div className="font-medium text-gray-800">{r.name && r.name !== 'Unknown' ? r.name : `+${r.phone}`}</div>
                                        {r.name && r.name !== 'Unknown' && <div className="text-[11px] text-gray-400 tabular-nums">+{r.phone}</div>}
                                        {Array.isArray(r.tags) && r.tags.length > 0 && (
                                            <div className="flex flex-wrap gap-1 mt-1">
                                                {r.tags.slice(-4).map((t) => <span key={t} className="px-1.5 py-0.5 rounded bg-gray-100 text-[10px] text-gray-600">{t}</span>)}
                                            </div>
                                        )}
                                    </td>
                                    <td className="p-3">
                                        <span className={`px-2 py-0.5 rounded border text-[11px] font-bold ${STATUS_STYLE[r.status]}`}>
                                            {r.status === 'read' ? 'seen' : r.status}
                                        </span>
                                        {r.status === 'skipped' && r.skip_reason && <div className="text-[11px] text-gray-400 mt-1">{SKIP_LABEL[r.skip_reason] || r.skip_reason}</div>}
                                        {(r.status === 'failed' || r.status === 'unconfirmed') && r.error && <div className="text-[11px] text-rose-500 mt-1 max-w-[14rem] truncate" title={r.error}>{r.error}</div>}
                                        {r.opted_out_at && <div className="text-[11px] text-rose-600 mt-1">said STOP</div>}
                                    </td>
                                    <td className="p-3 text-xs text-gray-500 hidden md:table-cell tabular-nums">
                                        <div>{when(r.sent_at)}</div>
                                        {r.read_at && <div className="text-indigo-600">seen {when(r.read_at)}</div>}
                                    </td>
                                    <td className="p-3 text-xs">
                                        {r.replied_at ? (
                                            <div>
                                                <div className="flex items-center gap-1 text-teal-700 font-semibold">
                                                    <MessageCircle size={12} /> {when(r.replied_at)}{r.reply_count > 1 ? ` · ${r.reply_count} msgs` : ''}
                                                </div>
                                                {r.first_reply && <div className="text-gray-600 mt-0.5 line-clamp-2 max-w-[18rem]">“{r.first_reply}”</div>}
                                            </div>
                                        ) : <span className="text-gray-300">—</span>}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
                </>
            )}
            {items.length >= 1000 && <p className="text-[11px] text-gray-400">Showing 1,000 recipients; use the filters to narrow down.</p>}
        </div>
    );
};

export default CampaignReport;
