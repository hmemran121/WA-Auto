import React, { useEffect, useState } from 'react';
import { ShieldCheck, Repeat, Search, Loader2, CalendarClock, AlertTriangle } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';

/** What one campaign may change from Settings › Campaign Rules (server keeps only `frequency` and `safety`). */
export interface CampaignPolicyOverride {
    frequency?: { enabled: boolean; rules?: { days: number; max: number }[] };
    safety?: { enabled: boolean };
}

interface Sequence { id: number; name: string; enabled: boolean; steps: any[] }
interface Estimate {
    total: number; invalid: number; duplicates: number; unique: number;
    blocklist: { opt_out: number; not_on_whatsapp: number; manual: number };
    rules: { frequency_cap: number; recent_order: number; active_chat: number };
    willSend: number;
    quota: { sentToday: number; limitToday: number | null; warmup: { day: number; limit: number } | null };
    days: number; perDay: number[]; sendingMinutes: number;
    frequencyRules: { days: number; max: number }[];
}

interface Props {
    target: { contactId?: string; groupId?: string };
    delayMin?: number;
    delayMax?: number;
    policy: CampaignPolicyOverride | null;
    onPolicyChange: (p: CampaignPolicyOverride | null) => void;
    followupSequenceId: number | null;
    onFollowupChange: (id: number | null) => void;
}

type FreqMode = 'default' | 'off' | 'custom';

const hours = (min: number) => (min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`);

/**
 * Campaign form › "Rules & audience": this campaign's own frequency cap / safety pause (or the Settings
 * defaults), an optional follow-up sequence, and a pre-launch check of who will actually get the message.
 */
const CampaignAudienceOptions: React.FC<Props> = ({ target, delayMin, delayMax, policy, onPolicyChange, followupSequenceId, onFollowupChange }) => {
    const [sequences, setSequences] = useState<Sequence[]>([]);
    const [estimate, setEstimate] = useState<Estimate | null>(null);
    const [checking, setChecking] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const freqMode: FreqMode = !policy?.frequency ? 'default' : policy.frequency.enabled === false ? 'off' : 'custom';
    const custom = policy?.frequency?.rules?.[0] || { days: 7, max: 1 };
    const safetyOff = policy?.safety?.enabled === false;

    useEffect(() => {
        apiFetch('/api/followup-sequences').then((r) => r.json()).then((d) => {
            if (d.success) setSequences(d.items || []);
        }).catch(() => { /* table not migrated yet / no permission: no follow-ups offered */ });
    }, []);

    // A different audience or rules makes an old estimate wrong
    const key = JSON.stringify([target, policy, delayMin, delayMax]);
    useEffect(() => { setEstimate(null); }, [key]);

    const update = (patch: Partial<CampaignPolicyOverride>, remove: (keyof CampaignPolicyOverride)[] = []) => {
        const next: CampaignPolicyOverride = { ...(policy || {}), ...patch };
        for (const k of remove) delete next[k];
        onPolicyChange(Object.keys(next).length ? next : null);
    };
    const setFreq = (mode: FreqMode, rule = custom) => {
        if (mode === 'default') update({}, ['frequency']);
        else if (mode === 'off') update({ frequency: { enabled: false } });
        else update({ frequency: { enabled: true, rules: [rule] } });
    };

    const check = async () => {
        if (!target.contactId && !target.groupId) { setError('Pick a contact or group first.'); return; }
        setChecking(true); setError(null);
        try {
            const res = await apiFetch('/api/campaigns/estimate', {
                method: 'POST',
                body: JSON.stringify({ ...target, policy, delayMin, delayMax }),
            });
            const data = await res.json();
            if (data.success) setEstimate(data);
            else setError(data.error || 'Could not check the audience');
        } catch (e: any) { setError(e.message); }
        finally { setChecking(false); }
    };

    const skipped = estimate ? [
        { label: 'Invalid numbers', n: estimate.invalid },
        { label: 'Duplicates', n: estimate.duplicates },
        { label: 'Said STOP', n: estimate.blocklist.opt_out },
        { label: 'Not on WhatsApp', n: estimate.blocklist.not_on_whatsapp },
        { label: 'Blocked by staff', n: estimate.blocklist.manual },
        { label: 'Got enough campaigns lately', n: estimate.rules.frequency_cap },
        { label: 'Ordered recently', n: estimate.rules.recent_order },
        { label: 'Chatting with us now', n: estimate.rules.active_chat },
    ].filter((x) => x.n > 0) : [];
    const enabledSeqs = sequences.filter((s) => s.enabled || s.id === followupSequenceId);

    return (
        <div className="space-y-4 rounded-3xl border border-emerald-100 bg-white p-5">
            <div className="flex items-center gap-2">
                <ShieldCheck size={16} className="text-emerald-600" />
                <p className="text-[10px] font-black text-gray-800 uppercase tracking-widest">Rules & audience</p>
            </div>

            {/* Frequency cap */}
            <div className="space-y-2">
                <p className="flex items-center gap-1.5 text-[11px] font-bold text-gray-600"><Repeat size={12} /> Don't message the same person too often</p>
                <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Frequency cap for this campaign">
                    {([['default', 'As in Settings'], ['off', 'Off for this campaign'], ['custom', 'Custom']] as [FreqMode, string][]).map(([m, label]) => (
                        <button key={m} type="button" role="radio" aria-checked={freqMode === m} onClick={() => setFreq(m)}
                            className={`px-3 py-1.5 rounded-full border text-xs font-bold ${freqMode === m ? 'border-emerald-500 bg-emerald-50 text-emerald-700' : 'border-gray-200 text-gray-600'}`}>
                            {label}
                        </button>
                    ))}
                </div>
                {freqMode === 'custom' && (
                    <div className="flex flex-wrap items-center gap-2 text-xs text-gray-600">
                        At most
                        <input type="number" min={1} max={100} value={custom.max} aria-label="Campaigns at most"
                            onChange={(e) => setFreq('custom', { ...custom, max: Math.max(1, Number(e.target.value) || 1) })}
                            className="w-14 px-2 py-1 rounded-lg border border-gray-200 tabular-nums" />
                        campaign(s) in
                        <input type="number" min={1} max={365} value={custom.days} aria-label="Days"
                            onChange={(e) => setFreq('custom', { ...custom, days: Math.max(1, Number(e.target.value) || 1) })}
                            className="w-14 px-2 py-1 rounded-lg border border-gray-200 tabular-nums" />
                        day(s)
                    </div>
                )}
                {freqMode === 'off' && <p className="text-[11px] text-amber-700">Everyone in the audience gets it, even if they got a campaign yesterday. Use for important notices only.</p>}
            </div>

            {/* Safety pause */}
            <label className="flex items-start gap-2 text-xs text-gray-700">
                <input type="checkbox" className="mt-0.5" checked={!safetyOff}
                    onChange={(e) => (e.target.checked ? update({}, ['safety']) : update({ safety: { enabled: false } }))} />
                <span>
                    <b>Safety pause</b> — pause if too many sends fail or people say STOP (thresholds in Settings › Campaign Rules)
                    {safetyOff && <span className="block text-amber-700">Off for this campaign: it keeps sending even if many messages fail.</span>}
                </span>
            </label>

            {/* Follow-up sequence */}
            <label className="block space-y-1">
                <span className="flex items-center gap-1.5 text-[11px] font-bold text-gray-600"><CalendarClock size={12} /> Follow-up after the campaign</span>
                <select value={followupSequenceId ?? ''} onChange={(e) => onFollowupChange(e.target.value ? Number(e.target.value) : null)}
                    className="w-full px-3 py-2 rounded-xl border border-gray-200 text-sm bg-white">
                    <option value="">No follow-up</option>
                    {enabledSeqs.map((s) => <option key={s.id} value={s.id}>{s.name} ({s.steps.length} step{s.steps.length === 1 ? '' : 's'}){s.enabled ? '' : ' — paused'}</option>)}
                </select>
                <span className="block text-[11px] text-gray-400">
                    {sequences.length === 0 ? 'Create follow-up sequences under “Follow-up sequences” on this page.' : 'Sent only to people who have not replied, ordered or said STOP.'}
                </span>
            </label>

            {/* Pre-launch check */}
            <div className="space-y-3">
                <button type="button" onClick={check} disabled={checking || (!target.contactId && !target.groupId)}
                    className="flex items-center gap-2 px-4 py-2 rounded-xl border border-emerald-200 text-emerald-700 text-xs font-bold hover:bg-emerald-50 disabled:opacity-50">
                    {checking ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />} Check audience before sending
                </button>
                {error && <p role="alert" className="text-xs text-rose-600">{error}</p>}
                {estimate && (
                    <div className="rounded-2xl bg-emerald-50/60 border border-emerald-100 p-4 space-y-3 text-sm" aria-live="polite">
                        <div className="flex flex-wrap items-baseline gap-x-4 gap-y-1">
                            <span><b className="text-2xl tabular-nums text-emerald-700">{estimate.willSend.toLocaleString()}</b> will get it</span>
                            <span className="text-gray-500">of {estimate.total.toLocaleString()} in the audience</span>
                        </div>
                        {skipped.length > 0 && (
                            <ul className="grid grid-cols-2 gap-x-4 gap-y-1 text-xs text-gray-600">
                                {skipped.map((x) => <li key={x.label} className="flex justify-between gap-2"><span>{x.label}</span><b className="tabular-nums">{x.n.toLocaleString()}</b></li>)}
                            </ul>
                        )}
                        {estimate.willSend > 0 && (
                            <div className="text-xs text-gray-600 space-y-1">
                                <p>
                                    Takes about <b>{estimate.days}</b> day{estimate.days === 1 ? '' : 's'} with the daily limit
                                    {estimate.quota.limitToday != null && <> ({estimate.quota.sentToday}/{estimate.quota.limitToday} used today{estimate.quota.warmup ? `, warm-up day ${estimate.quota.warmup.day}` : ''})</>}
                                    ; sending time about {hours(estimate.sendingMinutes)}.
                                </p>
                                {estimate.perDay.length > 1 && (
                                    <p className="tabular-nums text-gray-500">Per day: {estimate.perDay.map((n, i) => `D${i + 1} ${n}`).join(' · ')}{estimate.days > estimate.perDay.length ? ' …' : ''}</p>
                                )}
                            </div>
                        )}
                        {estimate.willSend === 0 && (
                            <p className="flex items-center gap-1.5 text-xs text-amber-700"><AlertTriangle size={12} /> Nobody would get this campaign with the current rules.</p>
                        )}
                    </div>
                )}
            </div>
        </div>
    );
};

export default CampaignAudienceOptions;
