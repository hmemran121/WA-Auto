import React, { useEffect, useMemo, useState } from 'react';
import { X, Plus, Trash2, Loader2, Sparkles, Save } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';

/** Mirrors backend/core/repositories/segments.js (the server validates every condition). */
export type RuleField = 'tag' | 'stage' | 'city' | 'campaign' | 'order' | 'chat' | 'group' | 'created';
export interface RuleCondition { field: RuleField; op: string; value?: string | number; campaign_id?: number | ''; days?: number | '' }
export interface GroupRules { match: 'all' | 'any'; conditions: RuleCondition[] }

const FIELDS: Record<RuleField, { label: string; ops: { id: string; label: string; value?: 'text' | 'days' | 'count' | 'group' | 'stage' }[] }> = {
    tag: { label: 'Tag', ops: [{ id: 'has', label: 'has tag', value: 'text' }, { id: 'not_has', label: 'does not have tag', value: 'text' }] },
    stage: { label: 'Customer stage', ops: [{ id: 'is', label: 'is', value: 'stage' }, { id: 'is_not', label: 'is not', value: 'stage' }] },
    city: { label: 'City', ops: [{ id: 'is', label: 'is', value: 'text' }, { id: 'contains', label: 'contains', value: 'text' }] },
    campaign: {
        label: 'Campaign', ops: [
            { id: 'replied', label: 'replied to' }, { id: 'read_no_reply', label: 'saw but did not reply to' },
            { id: 'not_read', label: 'has not seen' }, { id: 'received', label: 'received' }, { id: 'opted_out', label: 'said STOP to' },
        ],
    },
    order: {
        label: 'Orders', ops: [
            { id: 'none', label: 'has never ordered' }, { id: 'within_days', label: 'ordered in the last … days', value: 'days' },
            { id: 'not_within_days', label: 'has not ordered in the last … days', value: 'days' }, { id: 'at_least', label: 'has at least … orders', value: 'count' },
        ],
    },
    chat: { label: 'Chat', ops: [{ id: 'wrote_within_days', label: 'wrote to us in the last … days', value: 'days' }, { id: 'silent_for_days', label: 'has not written for … days', value: 'days' }] },
    group: { label: 'Group', ops: [{ id: 'in', label: 'is in group', value: 'group' }, { id: 'not_in', label: 'is not in group', value: 'group' }] },
    created: { label: 'Added', ops: [{ id: 'within_days', label: 'added in the last … days', value: 'days' }] },
};
const STAGES = ['lead', 'prospect', 'opportunity', 'customer', 'vip'];

interface Props {
    group?: { id: string; name: string; rules?: GroupRules | null } | null;
    groups: { id: string; name: string; rules?: GroupRules | null }[];
    onClose: () => void;
    onSaved: () => void;
}

const fresh = (field: RuleField = 'tag'): RuleCondition => {
    const op = FIELDS[field].ops[0];
    return { field, op: op.id, value: op.value === 'days' ? 30 : op.value === 'count' ? 2 : '' };
};

/**
 * Contacts › rule-based ("dynamic") group: members are whoever matches the rules at the moment the group is used
 * (campaign, follow-up, contacts list), e.g. "saw the winter campaign, did not reply, never ordered".
 */
const RuleGroupBuilder: React.FC<Props> = ({ group, groups, onClose, onSaved }) => {
    const [name, setName] = useState(group?.name || '');
    const [rules, setRules] = useState<GroupRules>(group?.rules || { match: 'all', conditions: [fresh('campaign')] });
    const [campaigns, setCampaigns] = useState<{ id: number; name: string }[]>([]);
    const [preview, setPreview] = useState<{ count: number; sample: { name: string; number: string }[] } | null>(null);
    const [previewing, setPreviewing] = useState(false);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    useEffect(() => {
        apiFetch('/api/campaigns').then((r) => r.json()).then((d) => {
            if (d.success) setCampaigns((d.campaigns || []).filter((c: any) => !c.parent_campaign_id).slice(0, 200).map((c: any) => ({ id: c.id, name: c.name || `Campaign #${c.id}` })));
        }).catch(() => {});
    }, []);

    // Live count: wait until typing stops
    const key = JSON.stringify(rules);
    useEffect(() => {
        const t = setTimeout(async () => {
            setPreviewing(true);
            try {
                const res = await apiFetch('/api/groups/rules/preview', { method: 'POST', body: JSON.stringify({ rules }) });
                const data = await res.json();
                if (data.success) { setPreview({ count: data.count, sample: data.sample }); setError(null); }
                else { setPreview(null); setError(data.error || null); }
            } catch (e: any) { setError(e.message); }
            finally { setPreviewing(false); }
        }, 500);
        return () => clearTimeout(t);
    }, [key]); // eslint-disable-line react-hooks/exhaustive-deps

    const setCond = (i: number, patch: Partial<RuleCondition>) => setRules((r) => ({ ...r, conditions: r.conditions.map((c, j) => (j === i ? { ...c, ...patch } : c)) }));
    const otherGroups = useMemo(() => groups.filter((g) => g.id !== group?.id && !g.rules), [groups, group]);

    const save = async () => {
        setBusy(true); setError(null);
        try {
            const res = group
                ? await apiFetch(`/api/groups/${group.id}/rules`, { method: 'PUT', body: JSON.stringify({ rules }) })
                : await apiFetch('/api/groups/rule-based', { method: 'POST', body: JSON.stringify({ name: name.trim(), rules }) });
            const data = await res.json();
            if (data.success) { onSaved(); onClose(); }
            else setError(data.error || 'Could not save the group');
        } catch (e: any) { setError(e.message); }
        finally { setBusy(false); }
    };

    const input = 'px-2 py-1.5 rounded-lg border border-gray-200 text-sm bg-white';

    return (
        <div className="fixed inset-0 z-[300] flex items-center justify-center p-4" role="dialog" aria-modal="true" aria-label="Dynamic group">
            <div className="absolute inset-0 bg-black/40" onClick={onClose} />
            <div className="relative w-full max-w-3xl max-h-[90vh] overflow-y-auto bg-white rounded-3xl shadow-2xl p-6 space-y-5">
                <div className="flex items-start justify-between gap-4">
                    <div>
                        <h3 className="flex items-center gap-2 text-xl font-black text-gray-900"><Sparkles size={20} className="text-wa-teal" /> {group ? `Rules of “${group.name}”` : 'New dynamic group'}</h3>
                        <p className="text-xs text-gray-500 mt-1">Members are whoever matches the rules when the group is used, so it stays up to date by itself.</p>
                    </div>
                    <button onClick={onClose} aria-label="Close" className="p-2 rounded-lg text-gray-400 hover:bg-gray-100"><X size={18} /></button>
                </div>

                {!group && (
                    <label className="block space-y-1">
                        <span className="text-[11px] font-bold text-gray-600">Group name</span>
                        <input value={name} maxLength={150} onChange={(e) => setName(e.target.value)} placeholder="e.g. Saw the offer, no reply" className="w-full px-3 py-2 rounded-xl border border-gray-200 text-sm" />
                    </label>
                )}

                <div className="flex items-center gap-2 text-sm text-gray-700">
                    Contacts who match
                    <select value={rules.match} onChange={(e) => setRules({ ...rules, match: e.target.value as 'all' | 'any' })} aria-label="Match" className={input}>
                        <option value="all">all of these</option>
                        <option value="any">any of these</option>
                    </select>
                </div>

                <div className="space-y-2">
                    {rules.conditions.map((c, i) => {
                        const op = FIELDS[c.field].ops.find((o) => o.id === c.op) || FIELDS[c.field].ops[0];
                        return (
                            <div key={i} className="flex flex-wrap items-center gap-2 p-3 rounded-xl border border-gray-100 bg-gray-50/60">
                                <select value={c.field} aria-label={`Condition ${i + 1} field`} onChange={(e) => setRules((r) => ({ ...r, conditions: r.conditions.map((x, j) => (j === i ? fresh(e.target.value as RuleField) : x)) }))} className={input}>
                                    {(Object.keys(FIELDS) as RuleField[]).map((f) => <option key={f} value={f}>{FIELDS[f].label}</option>)}
                                </select>
                                <select value={c.op} aria-label={`Condition ${i + 1} operator`} onChange={(e) => {
                                    const o = FIELDS[c.field].ops.find((x) => x.id === e.target.value)!;
                                    setCond(i, { op: o.id, value: o.value === 'days' ? 30 : o.value === 'count' ? 2 : o.value ? c.value : undefined });
                                }} className={input}>
                                    {FIELDS[c.field].ops.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                                </select>

                                {op.value === 'text' && <input value={String(c.value ?? '')} onChange={(e) => setCond(i, { value: e.target.value })} aria-label="Value" placeholder={c.field === 'tag' ? 'e.g. interested' : 'e.g. Dhaka'} className={`${input} w-40`} />}
                                {(op.value === 'days' || op.value === 'count') && (
                                    <input type="number" min={1} value={Number(c.value) || 1} onChange={(e) => setCond(i, { value: Math.max(1, Number(e.target.value) || 1) })} aria-label={op.value === 'days' ? 'Days' : 'Orders'} className={`${input} w-20 tabular-nums`} />
                                )}
                                {op.value === 'stage' && (
                                    <select value={String(c.value ?? '')} onChange={(e) => setCond(i, { value: e.target.value })} aria-label="Stage" className={input}>
                                        <option value="">Choose…</option>
                                        {STAGES.map((s) => <option key={s} value={s}>{s}</option>)}
                                    </select>
                                )}
                                {op.value === 'group' && (
                                    <select value={String(c.value ?? '')} onChange={(e) => setCond(i, { value: Number(e.target.value) || '' })} aria-label="Group" className={input}>
                                        <option value="">Choose a group…</option>
                                        {otherGroups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                                    </select>
                                )}
                                {c.field === 'campaign' && (
                                    <>
                                        <select value={c.campaign_id ?? ''} onChange={(e) => setCond(i, { campaign_id: e.target.value ? Number(e.target.value) : '' })} aria-label="Which campaign" className={`${input} max-w-[16rem]`}>
                                            <option value="">any campaign</option>
                                            {campaigns.map((cp) => <option key={cp.id} value={cp.id}>{cp.name}</option>)}
                                        </select>
                                        <span className="text-xs text-gray-500">in the last</span>
                                        <input type="number" min={1} value={c.days ?? ''} placeholder="all" onChange={(e) => setCond(i, { days: e.target.value ? Math.max(1, Number(e.target.value)) : '' })} aria-label="Days" className={`${input} w-20 tabular-nums`} />
                                        <span className="text-xs text-gray-500">days</span>
                                    </>
                                )}
                                {rules.conditions.length > 1 && (
                                    <button onClick={() => setRules((r) => ({ ...r, conditions: r.conditions.filter((_, j) => j !== i) }))} aria-label={`Remove condition ${i + 1}`} className="ml-auto p-1.5 rounded-lg text-gray-400 hover:text-rose-600"><Trash2 size={14} /></button>
                                )}
                            </div>
                        );
                    })}
                    {rules.conditions.length < 20 && (
                        <button onClick={() => setRules((r) => ({ ...r, conditions: [...r.conditions, fresh('order')] }))} className="flex items-center gap-1 text-xs font-bold text-wa-teal"><Plus size={14} /> Add condition</button>
                    )}
                </div>

                <div className="rounded-2xl bg-wa-teal/5 border border-wa-teal/10 p-4 space-y-2" aria-live="polite">
                    <p className="text-sm text-gray-700">
                        {previewing ? <Loader2 size={14} className="inline animate-spin" /> : preview ? <><b className="text-xl tabular-nums text-wa-teal">{preview.count.toLocaleString()}</b> contacts match right now</> : 'Complete the conditions to see who matches.'}
                    </p>
                    {preview && preview.sample.length > 0 && (
                        <p className="text-xs text-gray-500">{preview.sample.map((s) => (s.name && s.name !== 'Unknown' ? s.name : `+${s.number}`)).join(', ')}{preview.count > preview.sample.length ? ' …' : ''}</p>
                    )}
                </div>

                {error && <p role="alert" className="text-sm text-rose-600">{error}</p>}
                <div className="flex justify-end gap-2">
                    <button onClick={onClose} className="px-4 py-2 rounded-xl border border-gray-200 text-xs font-bold text-gray-600">Cancel</button>
                    <button onClick={save} disabled={busy || (!group && !name.trim())} className="flex items-center gap-2 px-4 py-2 rounded-xl bg-wa-teal text-white text-xs font-bold disabled:opacity-50">
                        {busy ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} {group ? 'Save rules' : 'Create group'}
                    </button>
                </div>
            </div>
        </div>
    );
};

export default RuleGroupBuilder;
