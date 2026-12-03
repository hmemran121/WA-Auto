import React, { useEffect, useState } from 'react';
import { FolderPlus, Loader2, CalendarClock, CheckCircle2 } from 'lucide-react';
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
