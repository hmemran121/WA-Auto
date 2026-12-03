import React, { useEffect, useState } from 'react';
import { FolderPlus, Loader2, CalendarClock, CheckCircle2, Banknote, Flame, Trophy } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';
import { useAuth } from '../../context/AuthContext';

interface Group { id: number; name: string; rules?: any }

/**
 * Report › "Save as group": puts everyone in the current report filter (e.g. "Seen, no reply") into a normal
 * group, new or existing, for a targeted next campaign. Rule-based groups are not offered (their members
 * come from their rules).
 */
export const SaveAsGroup: React.FC<{ campaignId: number | string; filter: string; filterLabel: string; count: number }> = ({ campaignId, filter, filterLabel, count }) => {
    const { can } = useAuth();
    const [open, setOpen] = useState(false);
    const [groups, setGroups] = useState<Group[]>([]);
    const [groupId, setGroupId] = useState<string>('new');
    const [name, setName] = useState('');
    const [busy, setBusy] = useState(false);
    const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);

    useEffect(() => {
        if (!open) return;
        apiFetch('/api/groups').then((r) => r.json()).then((d) => {
            const list: Group[] = Array.isArray(d) ? d : (d.groups || []);
            setGroups(list.filter((g) => !(g.rules && Array.isArray(g.rules.conditions))));
        }).catch(() => setGroups([]));
    }, [open]);
    useEffect(() => { setMsg(null); setName(''); }, [filter]);

    if (!can('contacts.edit') || count === 0) return null;

    const save = async () => {
        setBusy(true); setMsg(null);
        try {
            const body = groupId === 'new' ? { filter: filter || null, groupName: name.trim() } : { filter: filter || null, groupId: Number(groupId) };
            const res = await apiFetch(`/api/campaigns/${campaignId}/recipients/to-group`, { method: 'POST', body: JSON.stringify(body) });
            const data = await res.json();
            if (data.success) { setMsg({ ok: true, text: `${data.added.toLocaleString()} people added to the group.` }); setOpen(false); }
            else setMsg({ ok: false, text: data.error || 'Could not save the group' });
        } catch (e: any) { setMsg({ ok: false, text: e.message }); }
        finally { setBusy(false); }
    };

    return (
        <div className="flex flex-wrap items-center gap-2">
            {!open ? (
                <button onClick={() => setOpen(true)} className="flex items-center gap-1.5 px-3 py-1.5 rounded-full border border-indigo-200 bg-white text-indigo-700 text-xs font-bold hover:bg-indigo-50">
                    <FolderPlus size={14} /> Save “{filterLabel}” as a group
                </button>
            ) : (
                <div className="flex flex-wrap items-center gap-2 p-2 rounded-xl border border-indigo-100 bg-indigo-50/40">
                    <span className="text-xs text-gray-600">Put “{filterLabel}” ({count.toLocaleString()}) into</span>
                    <select value={groupId} onChange={(e) => setGroupId(e.target.value)} aria-label="Group" className="px-2 py-1.5 rounded-lg border border-gray-200 text-xs bg-white">
                        <option value="new">a new group…</option>
                        {groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                    </select>
                    {groupId === 'new' && (
                        <input value={name} onChange={(e) => setName(e.target.value)} maxLength={150} placeholder="Group name" aria-label="New group name"
                            className="px-2 py-1.5 rounded-lg border border-gray-200 text-xs w-48" />
                    )}
                    <button onClick={save} disabled={busy || (groupId === 'new' && !name.trim())}
                        className="flex items-center gap-1 px-3 py-1.5 rounded-lg bg-indigo-600 text-white text-xs font-bold disabled:opacity-50">
                        {busy && <Loader2 size={12} className="animate-spin" />} Save
                    </button>
                    <button onClick={() => setOpen(false)} className="px-2 py-1.5 text-xs text-gray-500">Cancel</button>
                </div>
            )}
            {msg && <span role="status" className={`flex items-center gap-1 text-xs ${msg.ok ? 'text-emerald-700' : 'text-rose-600'}`}>{msg.ok && <CheckCircle2 size={12} />}{msg.text}</span>}
        </div>
    );
};

interface Progress { step: number; stopped: string | null; n: number }
interface Run { id: number; name: string; status: string; followup_step: number; total_recipients: number; sent_count: number; fail_count: number; created_at: string }
const STOP_LABEL: Record<string, string> = { replied: 'replied', ordered: 'ordered', opted_out: 'said STOP', tag: 'got a stop tag' };

/** Report › follow-ups: how many people are at each step, why people left the sequence, and each follow-up run. */
export const FollowupProgress: React.FC<{ campaignId: number | string; refreshKey?: number }> = ({ campaignId, refreshKey }) => {
    const [progress, setProgress] = useState<Progress[]>([]);
    const [runs, setRuns] = useState<Run[]>([]);

    useEffect(() => {
        apiFetch(`/api/campaigns/${campaignId}/followups`).then((r) => r.json()).then((d) => {
            if (d.success) { setProgress(d.progress || []); setRuns(d.runs || []); }
        }).catch(() => { /* not migrated yet */ });
    }, [campaignId, refreshKey]);

    const anyFollowup = runs.length > 0 || progress.some((p) => p.step > 0 || p.stopped);
    if (!anyFollowup) return null;

    const atStep = new Map<number, number>();
    const stopped = new Map<string, number>();
    for (const p of progress) {
        if (p.stopped) stopped.set(p.stopped, (stopped.get(p.stopped) || 0) + p.n);
        else atStep.set(p.step, (atStep.get(p.step) || 0) + p.n);
    }

    return (
        <div className="bg-white rounded-xl border border-gray-100 p-4 space-y-3">
            <p className="flex items-center gap-2 text-sm font-black text-gray-800"><CalendarClock size={16} className="text-indigo-500" /> Follow-ups</p>
            <div className="flex flex-wrap gap-2 text-xs">
                {[...atStep.entries()].sort((a, b) => a[0] - b[0]).map(([step, n]) => (
                    <span key={step} className="px-2.5 py-1 rounded-full bg-indigo-50 text-indigo-700 font-semibold">
                        {step === 0 ? 'Waiting for follow-up 1' : `Got follow-up ${step}`}: <b className="tabular-nums">{n}</b>
                    </span>
                ))}
                {[...stopped.entries()].map(([why, n]) => (
                    <span key={why} className="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700 font-semibold">
                        Stopped, {STOP_LABEL[why] || why}: <b className="tabular-nums">{n}</b>
                    </span>
                ))}
            </div>
            {runs.length > 0 && (
                <ul className="text-xs text-gray-600 divide-y divide-gray-100">
                    {runs.map((r) => (
                        <li key={r.id} className="py-1.5 flex flex-wrap gap-x-3">
                            <span className="font-semibold text-gray-800">{r.name}</span>
                            <span className="capitalize">{r.status}</span>
                            <span className="tabular-nums">{r.sent_count}/{r.total_recipients} sent{r.fail_count ? `, ${r.fail_count} failed` : ''}</span>
                            <span className="ml-auto text-gray-400">#{r.id}</span>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
};

interface ABVariant { label: string; campaignId: number; name: string; sent: number; read: number; replied: number; total: number }
interface AB { abGroupId: string | null; winner: string | null; variants: ABVariant[] }

/** Report › A/B: the two (or more) variants side by side — sent / seen / replied, winner highlighted. */
export const ABCard: React.FC<{ campaignId: number | string; refreshKey?: number }> = ({ campaignId, refreshKey }) => {
    const [data, setData] = useState<AB | null>(null);

    useEffect(() => {
        apiFetch(`/api/campaigns/${campaignId}/ab`).then((r) => r.json()).then((d) => {
            if (d.success && d.variants?.length > 1) setData(d);
        }).catch(() => { /* not an A/B campaign */ });
    }, [campaignId, refreshKey]);

    if (!data || data.variants.length < 2) return null;

    const max = Math.max(...data.variants.map((v) => v.replied), 1);
    return (
        <div className="bg-white rounded-xl border border-violet-100 p-4 space-y-3">
            <div className="flex items-center justify-between">
                <p className="flex items-center gap-2 text-sm font-black text-gray-800"><Trophy size={16} className="text-violet-500" /> A / B split</p>
                {data.winner && <span className="px-2 py-0.5 rounded-full bg-violet-50 text-violet-700 text-[11px] font-black">Variant {data.winner} leads on replies</span>}
            </div>
            <div className={`grid gap-3 ${data.variants.length > 2 ? 'grid-cols-1 sm:grid-cols-3' : 'grid-cols-1 sm:grid-cols-2'}`}>
                {data.variants.map((v) => (
                    <div key={v.campaignId} className={`rounded-xl border p-3 space-y-2 ${v.label === data.winner ? 'border-violet-300 ring-2 ring-violet-100' : 'border-gray-100'}`}>
                        <div className="flex items-center justify-between">
                            <span className="text-sm font-black text-gray-800">{v.label}</span>
                            <span className="text-[10px] font-bold uppercase tracking-wider text-gray-400">#{v.campaignId}</span>
                        </div>
                        <div className="h-1.5 rounded-full bg-gray-100 overflow-hidden"><div className={`h-full ${v.label === data.winner ? 'bg-violet-500' : 'bg-gray-300'}`} style={{ width: `${Math.round((v.replied / max) * 100)}%` }} /></div>
                        <div className="flex flex-wrap gap-x-4 gap-y-1 text-[11px] text-gray-500 tabular-nums">
                            <span>{v.sent}/{v.total} sent</span>
                            <span>{v.read} seen</span>
                            <span className="font-bold text-gray-800">{v.replied} replied</span>
                        </div>
                    </div>
                ))}
            </div>
        </div>
    );
};

interface Revenue { revenueTotal: string; ordersCount: number; windowDays: number; byRecipient: { phone: string; name: string | null; ordersCount: number; amount: number; orderTotal: number }[] }

/** Report › revenue: orders that recipients placed in the days after the campaign, and who spent the most. */
export const RevenueCard: React.FC<{ campaignId: number | string; refreshKey?: number }> = ({ campaignId, refreshKey }) => {
    const [data, setData] = useState<Revenue | null>(null);

    useEffect(() => {
        apiFetch(`/api/campaigns/${campaignId}/revenue`).then((r) => r.json()).then((d) => {
            if (d.success) setData(d);
        }).catch(() => { /* revenue not computed yet */ });
    }, [campaignId, refreshKey]);

    if (!data || data.ordersCount === 0) return null;

    return (
        <div className="bg-white rounded-xl border border-emerald-100 p-4 space-y-3">
            <div className="flex items-center justify-between flex-wrap gap-2">
                <p className="flex items-center gap-2 text-sm font-black text-gray-800">
                    <Banknote size={16} className="text-emerald-600" /> Revenue from this campaign
                    <span className="font-medium text-gray-400 text-xs">(orders within {data.windowDays} days of the message)</span>
                </p>
                <div className="flex gap-4 text-xs">
                    <div><div className="text-lg font-black text-emerald-700 tabular-nums">৳{Number(data.revenueTotal).toLocaleString('en-US')}</div><div className="text-gray-400">amount paid</div></div>
                    <div><div className="text-lg font-black text-gray-800 tabular-nums">{data.ordersCount}</div><div className="text-gray-400">orders</div></div>
                </div>
            </div>
            {data.byRecipient.filter((r) => r.ordersCount > 0).length > 0 && (
                <ul className="text-xs text-gray-600 divide-y divide-gray-100 max-h-56 overflow-y-auto custom-scrollbar">
                    {data.byRecipient.filter((r) => r.ordersCount > 0).map((r) => (
                        <li key={r.phone} className="py-1.5 flex items-center gap-2">
                            <span className="font-semibold text-gray-800 flex-1">{r.name && r.name !== 'Unknown' ? r.name : `+${r.phone}`}</span>
                            <span className="tabular-nums">{r.ordersCount} order{r.ordersCount > 1 ? 's' : ''}</span>
                            <span className="tabular-nums font-bold text-emerald-700">৳{r.amount.toLocaleString('en-US')}</span>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
};

interface HotLead { phone: string; name: string | null; hot: string; engagement: number | null; orderAmount?: number }

/** Report › hot leads: the recipients most likely to buy — recent order, active reply, or engagement. */
export const HotLeadsCard: React.FC<{ campaignId: number | string; refreshKey?: number }> = ({ campaignId, refreshKey }) => {
    const [leads, setLeads] = useState<HotLead[] | null>(null);

    useEffect(() => {
        apiFetch(`/api/campaigns/${campaignId}/hot-leads`).then((r) => r.json()).then((d) => {
            if (d.success) setLeads(d.leads || []);
        }).catch(() => setLeads(null));
    }, [campaignId, refreshKey]);

    if (!leads || leads.length === 0) return null;

    return (
        <div className="bg-white rounded-xl border border-amber-100 p-4 space-y-3">
            <p className="flex items-center gap-2 text-sm font-black text-gray-800"><Flame size={16} className="text-amber-500" /> Hot leads <span className="font-medium text-gray-400 text-xs">· {leads.length} shown</span></p>
            <ul className="text-xs text-gray-600 divide-y divide-gray-100 max-h-72 overflow-y-auto custom-scrollbar">
                {leads.map((l, i) => (
                    <li key={l.phone} className="py-1.5 flex items-center gap-2">
                        {i === 0 && <Trophy size={13} className="text-amber-500" />}
                        <span className="font-semibold text-gray-800 flex-1">{l.name && l.name !== 'Unknown' ? l.name : `+${l.phone}`}</span>
                        <span className={`px-1.5 py-0.5 rounded font-bold ${l.hot === 'ordered' ? 'bg-emerald-50 text-emerald-700' : 'bg-teal-50 text-teal-700'}`}>
                            {l.hot === 'ordered' ? 'ordered' : l.hot === 'replied' ? 'replied' : 'engaged'}
                        </span>
                        {l.orderAmount ? <span className="tabular-nums text-emerald-700 font-bold">৳{Number(l.orderAmount).toLocaleString('en-US')}</span> : null}
                    </li>
                ))}
            </ul>
            <div className="border-t border-gray-100 pt-2">
                <SaveAsGroup campaignId={campaignId} filter="hot_leads" filterLabel="Hot leads" count={leads.length} />
            </div>
        </div>
    );
};
