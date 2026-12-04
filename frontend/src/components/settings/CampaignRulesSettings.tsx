import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { ShieldCheck, Save, RotateCcw, Plus, Trash2, Loader2, History, Gauge, Repeat, Tags, Activity, Clock, Layers } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';
import { getSocket } from '../../services/socket';
import { useAuth } from '../../context/AuthContext';

/** Mirrors backend/core/messaging/campaign-policy.js (the server validates and clamps everything). */
export interface CampaignPolicy {
    tracking: { reply_window_days: number; not_on_whatsapp_recheck_days: number; max_tags_per_customer: number };
    tags: { hint_enabled: boolean; vocabulary: string[] };
    frequency: {
        enabled: boolean;
        rules: { days: number; max: number }[];
        skip_recent_order_days: number;
        skip_active_chat_hours: number;
        exempt_group_ids: number[];
        exempt_tags: string[];
    };
    warmup: { enabled: boolean; preset: 'slow' | 'medium' | 'fast' | 'custom'; start_limit: number; daily_increase: number; max_limit: number; started_on: string | null };
    safety: {
        enabled: boolean; check_every: number; min_sample: number;
        max_fail_rate: number; max_not_on_whatsapp_rate: number; max_opt_out_rate: number;
        action: 'pause' | 'pause_and_lower_limit'; lower_limit_percent: number;
    };
    followup: { check_interval_minutes: number };
    sending: { max_parallel: number; retry_failed: boolean; retry_after_minutes: number; adaptive_speed: boolean; recheck_rules_minutes: number };
}
type Presets = Record<'slow' | 'medium' | 'fast', { start_limit: number; daily_increase: number; max_limit: number }>;
interface HistoryRow { id: number; created_at: string; details: any; user_name: string | null; user_email: string | null }
interface Group { id: number; name: string }

const SECTION_LABEL: Record<string, string> = {
    tracking: 'Tracking', tags: 'AI tag words', frequency: 'Frequency cap', warmup: 'Warm-up', safety: 'Safety pause', followup: 'Follow-ups', sending: 'Sending',
};

const tagWord = (t: string) => t.trim().toLowerCase().replace(/[\s-]+/g, '_').replace(/[^\p{L}\p{M}\p{N}_]/gu, '').slice(0, 30);

// ── small form pieces ───────────────────────────────────────────────────────────────────────
const Num: React.FC<{ label: string; hint?: string; value: number; min: number; max: number; suffix?: string; disabled?: boolean; onChange: (n: number) => void }> = ({ label, hint, value, min, max, suffix, disabled, onChange }) => (
    <label className="block space-y-1">
        <span className="text-[11px] font-bold text-gray-600">{label}</span>
        <div className="flex items-center gap-2">
            <input
                type="number" min={min} max={max} value={Number.isFinite(value) ? value : ''} disabled={disabled}
                onChange={(e) => onChange(e.target.value === '' ? min : Number(e.target.value))}
                className="w-24 px-3 py-2 rounded-xl border border-gray-200 text-sm tabular-nums focus:outline-none focus:border-wa-teal disabled:bg-gray-50 disabled:text-gray-400"
            />
            {suffix && <span className="text-xs text-gray-500">{suffix}</span>}
        </div>
        {hint && <span className="block text-[11px] text-gray-400 leading-snug">{hint}</span>}
    </label>
);

const Toggle: React.FC<{ checked: boolean; onChange: (b: boolean) => void; label: string; disabled?: boolean }> = ({ checked, onChange, label, disabled }) => (
    <button
        type="button" role="switch" aria-checked={checked} aria-label={label} disabled={disabled}
        onClick={() => onChange(!checked)}
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors disabled:opacity-50 ${checked ? 'bg-wa-teal' : 'bg-gray-300'}`}
    >
        <span className={`inline-block h-5 w-5 rounded-full bg-white shadow transform transition-transform ${checked ? 'translate-x-5' : 'translate-x-0.5'}`} />
    </button>
);

const Card: React.FC<{ icon: React.ReactNode; title: string; desc: string; on?: boolean; onToggle?: (b: boolean) => void; disabled?: boolean; children: React.ReactNode }> = ({ icon, title, desc, on, onToggle, disabled, children }) => (
    <div className="rounded-2xl border border-gray-100 p-5 space-y-4">
        <div className="flex items-start justify-between gap-3">
            <div className="flex items-start gap-3">
                <div className="w-9 h-9 shrink-0 rounded-xl bg-wa-teal/10 text-wa-teal flex items-center justify-center">{icon}</div>
                <div>
                    <h3 className="font-black text-gray-900">{title}</h3>
                    <p className="text-xs text-gray-500 leading-relaxed max-w-xl">{desc}</p>
                </div>
            </div>
            {onToggle && <Toggle checked={!!on} onChange={onToggle} label={title} disabled={disabled} />}
        </div>
        <div className={onToggle && !on ? 'opacity-50 pointer-events-none' : ''}>{children}</div>
    </div>
);

const ChipInput: React.FC<{ values: string[]; onChange: (v: string[]) => void; placeholder: string; disabled?: boolean }> = ({ values, onChange, placeholder, disabled }) => {
    const [draft, setDraft] = useState('');
    const add = () => {
        const words = draft.split(',').map(tagWord).filter(Boolean);
        if (words.length) onChange([...new Set([...values, ...words])]);
        setDraft('');
    };
    return (
        <div className="flex flex-wrap items-center gap-2 p-2 rounded-xl border border-gray-200">
            {values.map((v) => (
                <span key={v} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-gray-100 text-xs font-semibold text-gray-700">
                    {v}
                    {!disabled && (
                        <button type="button" aria-label={`Remove ${v}`} onClick={() => onChange(values.filter((x) => x !== v))} className="text-gray-400 hover:text-rose-600">×</button>
                    )}
                </span>
            ))}
            {!disabled && (
                <input
                    value={draft} placeholder={placeholder}
                    onChange={(e) => setDraft(e.target.value)}
                    onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ',') { e.preventDefault(); add(); } }}
                    onBlur={add}
                    className="flex-1 min-w-[8rem] px-2 py-1 text-sm focus:outline-none"
                />
            )}
        </div>
    );
};

const fmt = (s: string) => {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-GB', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
};

/**
 * Settings › Campaign Rules: every campaign rule in one place (frequency cap, warm-up, safety pause, tracking,
 * AI tag words, follow-up timing). Nothing is fixed in code: the server keeps safe defaults only. Each save is
 * logged (who, when, what changed). A campaign can override the frequency cap and safety pause for itself.
 */
const CampaignRulesSettings: React.FC = () => {
    const { can } = useAuth();
    const canView = can('settings.view') || can('campaign.view');
    const canEdit = can('settings.manage');
    const [policy, setPolicy] = useState<CampaignPolicy | null>(null);
    const [saved, setSaved] = useState<CampaignPolicy | null>(null);
    const [defaults, setDefaults] = useState<CampaignPolicy | null>(null);
    const [presets, setPresets] = useState<Presets | null>(null);
    const [warmupToday, setWarmupToday] = useState<{ day: number; limit: number } | null>(null);
    const [quota, setQuota] = useState<{ sent?: number; limit?: number } | null>(null);
    const [history, setHistory] = useState<HistoryRow[]>([]);
    const [groups, setGroups] = useState<Group[]>([]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [notice, setNotice] = useState<string | null>(null);
    const [showHistory, setShowHistory] = useState(false);

    const load = useCallback(async () => {
        if (!canView) return;
        try {
            const res = await apiFetch('/api/campaign-policy');
            const data = await res.json();
            if (!data.success) { setError(data.error || 'Could not load the campaign rules'); return; }
            setPolicy(data.policy); setSaved(data.policy); setDefaults(data.defaults); setPresets(data.presets);
            setWarmupToday(data.warmupToday); setQuota(data.quota); setHistory(data.history || []); setError(null);
        } catch (e: any) { setError(e.message); }
    }, [canView]);

    useEffect(() => { load(); }, [load]);
    useEffect(() => {
        apiFetch('/api/groups').then((r) => r.json()).then((d) => {
            const list = Array.isArray(d) ? d : (d.groups || d.data || []);
            setGroups(list.map((g: any) => ({ id: Number(g.id), name: g.name })));
        }).catch(() => { /* no contacts.view: exempt groups show ids only */ });
    }, []);
    useEffect(() => {
        const socket = getSocket();
        const onChange = () => { if (!busy) load(); };
        socket.on('campaign_policy_changed', onChange);
        return () => { socket.off('campaign_policy_changed', onChange); };
    }, [load, busy]);

    const dirty = useMemo(() => JSON.stringify(policy) !== JSON.stringify(saved), [policy, saved]);

    const set = <K extends keyof CampaignPolicy>(section: K, patch: Partial<CampaignPolicy[K]>) => {
        setPolicy((p) => (p ? { ...p, [section]: { ...p[section], ...patch } } : p));
        setNotice(null);
    };

    const save = async () => {
        if (!policy || !canEdit) return;
        setBusy(true); setError(null);
        try {
            const res = await apiFetch('/api/campaign-policy', { method: 'PUT', body: JSON.stringify({ policy }) });
            const data = await res.json();
            if (!data.success) { setError(data.error || 'Could not save'); return; }
            setNotice('Saved. New sends use these rules right away.');
            await load();
        } catch (e: any) { setError(e.message); }
        finally { setBusy(false); }
    };

    if (!canView) return null;
    if (!policy || !defaults) {
        return (
            <section className="bg-white rounded-3xl border border-gray-100 shadow-sm p-6">
                <p className="text-sm text-gray-500">{error || 'Loading campaign rules…'}</p>
            </section>
        );
    }

    const ro = !canEdit;
    const f = policy.frequency; const w = policy.warmup; const s = policy.safety; const t = policy.tracking;
    const groupName = (id: number) => groups.find((g) => g.id === id)?.name || `Group #${id}`;
    const warmupPreview = Array.from({ length: 7 }, (_, i) => Math.min(w.max_limit, w.start_limit + i * w.daily_increase));

    return (
        <section className="bg-white rounded-3xl border border-gray-100 shadow-sm p-6 space-y-5">
            <div className="flex items-start justify-between gap-4 flex-wrap">
                <div>
                    <h2 className="flex items-center gap-2 font-black text-gray-900 text-2xl uppercase tracking-tighter">
                        <ShieldCheck size={22} className="text-wa-teal" /> Campaign Rules
                    </h2>
                    <p className="text-sm text-gray-500 mt-1 max-w-2xl">
                        These rules apply to every campaign and follow-up. One campaign can change the frequency cap and safety pause
                        for itself on the campaign form. “STOP” replies are always respected; no rule can turn that off.
                    </p>
                </div>
                <div className="flex gap-2">
                    <button onClick={() => setShowHistory((v) => !v)} className="flex items-center gap-2 px-4 py-2 rounded-xl border border-gray-200 text-gray-700 text-xs font-bold hover:bg-gray-50">
                        <History size={14} /> Change log
                    </button>
                    {canEdit && (
                        <>
                            <button
                                onClick={() => { setPolicy(saved); setNotice(null); }} disabled={!dirty || busy}
                                className="flex items-center gap-2 px-4 py-2 rounded-xl border border-gray-200 text-gray-700 text-xs font-bold hover:bg-gray-50 disabled:opacity-40"
                            >
                                <RotateCcw size={14} /> Undo changes
                            </button>
                            <button
                                onClick={save} disabled={!dirty || busy}
                                className="flex items-center gap-2 px-4 py-2 rounded-xl bg-wa-teal text-white text-xs font-bold hover:bg-wa-teal/90 disabled:opacity-40"
                            >
                                {busy ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save rules
                            </button>
                        </>
                    )}
                </div>
            </div>

            {ro && <p className="text-xs text-amber-700 bg-amber-50 border border-amber-100 rounded-xl px-3 py-2">You can view these rules. Changing them needs the “Manage settings” permission.</p>}
            {error && <p role="alert" className="text-sm text-rose-600">{error}</p>}
            {notice && <p role="status" className="text-sm text-emerald-700">{notice}</p>}

            {showHistory && (
                <div className="rounded-2xl border border-gray-100 divide-y divide-gray-100 max-h-72 overflow-y-auto">
                    {history.length === 0 && <p className="p-4 text-sm text-gray-500">No changes yet.</p>}
                    {history.map((h) => (
                        <div key={h.id} className="p-3 text-sm flex flex-wrap gap-x-3 gap-y-1">
                            <span className="font-semibold text-gray-800">{h.user_name || h.user_email || 'System'}</span>
                            <span className="text-gray-500">changed {(h.details?.changed || []).map((k: string) => SECTION_LABEL[k] || k).join(', ') || 'rules'}</span>
                            <span className="ml-auto text-xs text-gray-400">{fmt(h.created_at)}</span>
                        </div>
                    ))}
                </div>
            )}

            <div className="grid grid-cols-1 xl:grid-cols-2 gap-4">
                {/* Frequency cap */}
                <Card icon={<Repeat size={18} />} title="Don't message the same person too often"
                    desc="Before each send, people who already got enough campaigns lately are skipped (and shown as skipped in the report). Follow-ups count as part of their own campaign."
                    on={f.enabled} onToggle={(b) => set('frequency', { enabled: b })} disabled={ro}>
                    <div className="space-y-3">
                        {f.rules.map((r, i) => (
                            <div key={i} className="flex flex-wrap items-center gap-2 text-sm">
                                <span className="text-gray-600">At most</span>
                                <input type="number" min={1} max={100} value={r.max} disabled={ro} aria-label={`Rule ${i + 1}: campaigns`}
                                    onChange={(e) => set('frequency', { rules: f.rules.map((x, j) => (j === i ? { ...x, max: Number(e.target.value) || 1 } : x)) })}
                                    className="w-16 px-2 py-1.5 rounded-lg border border-gray-200 tabular-nums" />
                                <span className="text-gray-600">campaign(s) in</span>
                                <input type="number" min={1} max={365} value={r.days} disabled={ro} aria-label={`Rule ${i + 1}: days`}
                                    onChange={(e) => set('frequency', { rules: f.rules.map((x, j) => (j === i ? { ...x, days: Number(e.target.value) || 1 } : x)) })}
                                    className="w-16 px-2 py-1.5 rounded-lg border border-gray-200 tabular-nums" />
                                <span className="text-gray-600">day(s)</span>
                                {!ro && f.rules.length > 1 && (
                                    <button type="button" aria-label={`Remove rule ${i + 1}`} onClick={() => set('frequency', { rules: f.rules.filter((_, j) => j !== i) })}
                                        className="p-1.5 rounded-lg text-gray-400 hover:text-rose-600 hover:bg-rose-50"><Trash2 size={14} /></button>
                                )}
                            </div>
                        ))}
                        {!ro && f.rules.length < 5 && (
                            <button type="button" onClick={() => set('frequency', { rules: [...f.rules, { days: 30, max: 3 }] })}
                                className="flex items-center gap-1 text-xs font-bold text-wa-teal"><Plus size={14} /> Add another limit (e.g. 3 in 30 days)</button>
                        )}
                        <div className="grid grid-cols-2 gap-3">
                            <Num label="Skip people who ordered in the last" value={f.skip_recent_order_days} min={0} max={365} suffix="days (0 = off)" disabled={ro}
                                onChange={(n) => set('frequency', { skip_recent_order_days: n })} />
                            <Num label="Skip people chatting with us in the last" value={f.skip_active_chat_hours} min={0} max={720} suffix="hours (0 = off)" disabled={ro}
                                onChange={(n) => set('frequency', { skip_active_chat_hours: n })} />
                        </div>
                        <div className="space-y-1">
                            <span className="text-[11px] font-bold text-gray-600">Never limit these groups</span>
                            <div className="flex flex-wrap gap-2">
                                {f.exempt_group_ids.map((id) => (
                                    <span key={id} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-gray-100 text-xs font-semibold text-gray-700">
                                        {groupName(id)}
                                        {!ro && <button type="button" aria-label={`Remove ${groupName(id)}`} onClick={() => set('frequency', { exempt_group_ids: f.exempt_group_ids.filter((x) => x !== id) })} className="text-gray-400 hover:text-rose-600">×</button>}
                                    </span>
                                ))}
                                {!ro && groups.length > 0 && (
                                    <select value="" aria-label="Add an exempt group"
                                        onChange={(e) => { const id = Number(e.target.value); if (id) set('frequency', { exempt_group_ids: [...f.exempt_group_ids, id] }); }}
                                        className="px-2 py-1 rounded-lg border border-gray-200 text-xs">
                                        <option value="">+ Add group</option>
                                        {groups.filter((g) => !f.exempt_group_ids.includes(g.id)).map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
                                    </select>
                                )}
                            </div>
                        </div>
                        <div className="space-y-1">
                            <span className="text-[11px] font-bold text-gray-600">Never limit customers with these tags</span>
                            <ChipInput values={f.exempt_tags} onChange={(v) => set('frequency', { exempt_tags: v })} placeholder="e.g. vip, wholesale" disabled={ro} />
                        </div>
                    </div>
                </Card>

                {/* Warm-up */}
                <Card icon={<Gauge size={18} />} title="Warm-up (new or restricted number)"
                    desc="Starts with a small daily limit and raises it every day, so WhatsApp sees a natural pattern. The daily limit in Scheduler settings is still the ceiling."
                    on={w.enabled} onToggle={(b) => set('warmup', { enabled: b })} disabled={ro}>
                    <div className="space-y-3">
                        <div className="flex flex-wrap gap-2" role="radiogroup" aria-label="Warm-up speed">
                            {(['slow', 'medium', 'fast', 'custom'] as const).map((p) => (
                                <button key={p} type="button" role="radio" aria-checked={w.preset === p} disabled={ro}
                                    onClick={() => set('warmup', p === 'custom' ? { preset: p } : { preset: p, ...(presets ? presets[p] : {}) })}
                                    className={`px-3 py-1.5 rounded-full border text-xs font-bold capitalize ${w.preset === p ? 'border-wa-teal bg-wa-teal/10 text-wa-teal' : 'border-gray-200 text-gray-600'}`}>
                                    {p}
                                </button>
                            ))}
                        </div>
                        <div className="grid grid-cols-3 gap-3">
                            <Num label="Day 1 limit" value={w.start_limit} min={10} max={5000} disabled={ro || w.preset !== 'custom'} onChange={(n) => set('warmup', { start_limit: n })} />
                            <Num label="Add each day" value={w.daily_increase} min={0} max={2000} disabled={ro || w.preset !== 'custom'} onChange={(n) => set('warmup', { daily_increase: n })} />
                            <Num label="Stop growing at" value={w.max_limit} min={10} max={20000} disabled={ro || w.preset !== 'custom'} onChange={(n) => set('warmup', { max_limit: n })} />
                        </div>
                        <div className="flex flex-wrap items-end gap-1" aria-label="First 7 days">
                            {warmupPreview.map((n, i) => (
                                <div key={i} className="text-center">
                                    <div className="w-10 rounded-t bg-wa-teal/70" style={{ height: `${Math.max(6, (n / Math.max(...warmupPreview)) * 48)}px` }} />
                                    <div className="text-[10px] text-gray-500 tabular-nums">{n}</div>
                                    <div className="text-[9px] text-gray-400">D{i + 1}</div>
                                </div>
                            ))}
                        </div>
                        <p className="text-xs text-gray-600">
                            {saved?.warmup.enabled && warmupToday
                                ? <>Started {saved.warmup.started_on}. Today is day <b>{warmupToday.day}</b>: limit <b className="tabular-nums">{warmupToday.limit}</b>{quota && typeof quota.sent === 'number' ? <> · sent today <b className="tabular-nums">{quota.sent}</b></> : null}.</>
                                : 'Turning it on starts day 1 today. Turning it off and on again starts over.'}
                        </p>
                    </div>
                </Card>

                {/* Safety */}
                <Card icon={<Activity size={18} />} title="Safety pause"
                    desc="While a campaign sends, it is checked regularly. If too many messages fail, too many numbers are not on WhatsApp, or too many people say STOP, it pauses so you can look before WhatsApp restricts the number."
                    on={s.enabled} onToggle={(b) => set('safety', { enabled: b })} disabled={ro}>
                    <div className="space-y-3">
                        <div className="grid grid-cols-2 gap-3">
                            <Num label="Check every" value={s.check_every} min={1} max={500} suffix="sends" disabled={ro} onChange={(n) => set('safety', { check_every: n })} />
                            <Num label="Start checking after" value={s.min_sample} min={5} max={5000} suffix="sends" disabled={ro} onChange={(n) => set('safety', { min_sample: n })} />
                            <Num label="Failed more than" value={s.max_fail_rate} min={1} max={100} suffix="%" disabled={ro} onChange={(n) => set('safety', { max_fail_rate: n })} />
                            <Num label="Not on WhatsApp more than" value={s.max_not_on_whatsapp_rate} min={1} max={100} suffix="%" disabled={ro} onChange={(n) => set('safety', { max_not_on_whatsapp_rate: n })} />
                            <Num label="Said STOP more than" value={s.max_opt_out_rate} min={1} max={100} suffix="%" disabled={ro} onChange={(n) => set('safety', { max_opt_out_rate: n })} />
                        </div>
                        <fieldset className="space-y-2">
                            <legend className="text-[11px] font-bold text-gray-600">When it happens</legend>
                            <label className="flex items-center gap-2 text-sm">
                                <input type="radio" name="safety-action" checked={s.action === 'pause'} disabled={ro} onChange={() => set('safety', { action: 'pause' })} />
                                Pause the campaign (resume it yourself)
                            </label>
                            <label className="flex flex-wrap items-center gap-2 text-sm">
                                <input type="radio" name="safety-action" checked={s.action === 'pause_and_lower_limit'} disabled={ro} onChange={() => set('safety', { action: 'pause_and_lower_limit' })} />
                                Pause and lower the daily limit to
                                <input type="number" min={10} max={90} value={s.lower_limit_percent} disabled={ro || s.action !== 'pause_and_lower_limit'} aria-label="Lower the daily limit to percent"
                                    onChange={(e) => set('safety', { lower_limit_percent: Number(e.target.value) || 50 })}
                                    className="w-16 px-2 py-1 rounded-lg border border-gray-200 tabular-nums" />% of it
                            </label>
                        </fieldset>
                    </div>
                </Card>

                {/* Sending: queue, retry, adaptive speed, live rules */}
                <Card icon={<Layers size={18} />} title="Sending queue, retries & speed"
                    desc="How campaigns share the WhatsApp number while they send. Applies to every campaign: sent now, scheduled, repeating and follow-ups.">
                    <div className="space-y-4">
                        <div className="space-y-1.5">
                            <span className="text-[11px] font-bold text-gray-600">Campaigns sending at the same time</span>
                            <div className="flex p-1 rounded-xl bg-gray-100 w-fit" role="radiogroup" aria-label="Campaigns sending at the same time">
                                {[1, 2, 3].map((n) => (
                                    <button key={n} type="button" role="radio" aria-checked={policy.sending.max_parallel === n} disabled={ro}
                                        onClick={() => set('sending', { max_parallel: n })}
                                        className={`px-4 py-1.5 rounded-lg text-sm font-bold ${policy.sending.max_parallel === n ? 'bg-white shadow-sm text-gray-900' : 'text-gray-500'}`}>{n}</button>
                                ))}
                            </div>
                            <span className="block text-[11px] text-gray-400 leading-snug">
                                {policy.sending.max_parallel === 1 ? 'Recommended: the others wait their turn, so the number never sends faster than one campaign.' : 'Each extra campaign adds its own speed: the number sends faster. Use with care.'}
                            </span>
                        </div>
                        <div className="flex items-start justify-between gap-3">
                            <div>
                                <p className="text-sm font-bold text-gray-800">Retry failed sends</p>
                                <p className="text-[11px] text-gray-400">One more try after the main run, inside sending hours and the daily limit. Unconfirmed sends are never retried (they may have arrived).</p>
                            </div>
                            <Toggle checked={policy.sending.retry_failed} disabled={ro} label="Retry failed sends" onChange={(b) => set('sending', { retry_failed: b })} />
                        </div>
                        {policy.sending.retry_failed && (
                            <Num label="Wait before retrying" value={policy.sending.retry_after_minutes} min={1} max={240} suffix="minutes" disabled={ro} onChange={(n) => set('sending', { retry_after_minutes: n })} />
                        )}
                        <div className="flex items-start justify-between gap-3">
                            <div>
                                <p className="text-sm font-bold text-gray-800">Adaptive speed</p>
                                <p className="text-[11px] text-gray-400">Waits longer between messages when failures rise (up to ×3), and goes back to normal after clean sends.</p>
                            </div>
                            <Toggle checked={policy.sending.adaptive_speed} disabled={ro} label="Adaptive speed" onChange={(b) => set('sending', { adaptive_speed: b })} />
                        </div>
                        <Num label="Re-check the rules during a campaign every" value={policy.sending.recheck_rules_minutes} min={1} max={120} suffix="minutes"
                            hint="Someone who orders or starts chatting while a long campaign runs is left out from then on." disabled={ro} onChange={(n) => set('sending', { recheck_rules_minutes: n })} />
                    </div>
                </Card>

                {/* Tracking + follow-up timing */}
                <Card icon={<Clock size={18} />} title="Tracking & timing"
                    desc="How long a reply counts for a campaign, when numbers that are not on WhatsApp are tried again, and how often due follow-ups are looked for.">
                    <div className="grid grid-cols-2 gap-3">
                        <Num label="A reply counts for the campaign for" value={t.reply_window_days} min={1} max={60} suffix="days" disabled={ro} onChange={(n) => set('tracking', { reply_window_days: n })} />
                        <Num label="Try “not on WhatsApp” numbers again after" value={t.not_on_whatsapp_recheck_days} min={1} max={365} suffix="days" disabled={ro} onChange={(n) => set('tracking', { not_on_whatsapp_recheck_days: n })} />
                        <Num label="Tags kept per customer" value={t.max_tags_per_customer} min={5} max={100} hint="The oldest are dropped first." disabled={ro} onChange={(n) => set('tracking', { max_tags_per_customer: n })} />
                        <Num label="Look for due follow-ups every" value={policy.followup.check_interval_minutes} min={5} max={1440} suffix="minutes" disabled={ro} onChange={(n) => set('followup', { check_interval_minutes: n })} />
                    </div>
                </Card>

                {/* AI tag words */}
                <div className="xl:col-span-2">
                    <Card icon={<Tags size={18} />} title="Tag words the AI prefers"
                        desc="When the AI tags a customer from a reply, it prefers these words so reports and rule-based groups stay consistent. Your “AI Tagging Instructions” above still come first; these only fill in."
                        on={policy.tags.hint_enabled} onToggle={(b) => set('tags', { hint_enabled: b })} disabled={ro}>
                        <div className="space-y-2">
                            <ChipInput values={policy.tags.vocabulary} onChange={(v) => set('tags', { vocabulary: v })} placeholder="Add a tag word and press Enter" disabled={ro} />
                            {!ro && (
                                <button type="button" onClick={() => set('tags', { vocabulary: defaults.tags.vocabulary })} className="text-xs font-bold text-gray-500 hover:text-wa-teal">
                                    Reset to the default words
                                </button>
                            )}
                        </div>
                    </Card>
                </div>
            </div>
        </section>
    );
};

export default CampaignRulesSettings;
