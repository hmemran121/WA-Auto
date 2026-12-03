import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Plus, RefreshCw, ArrowUp, ArrowDown, Trash2, Pencil, FlaskConical, Image as ImageIcon, RotateCcw, History, X, Star, ExternalLink } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';

/**
 * AI key pool (owner only). Keys from several providers; the hub uses one until its quota ends, rests it
 * until the quota returns and moves on to the next one, in a cycle (backend: core/ai/pool.js).
 */

type Capability = 'text' | 'image' | 'audio';

interface PoolKey {
    id: number;
    name: string;
    provider: string;
    model: string;
    base_url: string | null;
    capabilities: Capability[];
    priority: number;
    is_primary: number;
    status: string;
    state: 'ready' | 'resting' | 'disabled';
    resting_until: string | null;
    last_error: string | null;
    last_used_at: string | null;
    last_ok_at: string | null;
    usage_count: number;
    success_count: number;
    failure_count: number;
    api_key_masked: string;
}

interface Provider {
    id: string;
    label: string;
    kind: 'google' | 'openai';
    baseUrl: string | null;
    defaultModel: string;
    capabilities: Capability[];
    keyUrl: string | null;
}

interface EnvStatus { name: string; model: string; resting_until: string | null; last_error: string | null }

interface TestResult { ok: boolean; ms: number; reply?: string; error?: string; kind?: string; at: number; what: string }

interface FormState {
    id: number | null;
    provider: string;
    name: string;
    api_key: string;
    bulk_keys: string;
    model: string;
    base_url: string;
    capabilities: Capability[];
    is_primary: boolean;
}

const CAP_LABEL: Record<Capability, string> = { text: 'লেখা', image: 'ছবি', audio: 'অডিও' };

const emptyForm = (p?: Provider): FormState => ({
    id: null,
    provider: p ? p.id : 'google',
    name: '',
    api_key: '',
    bulk_keys: '',
    model: p ? p.defaultModel : '',
    base_url: p && p.baseUrl ? p.baseUrl : '',
    capabilities: p ? [...p.capabilities] : ['text'],
    is_primary: false,
});

/** Keys pasted one per line or separated by commas / semicolons / spaces; quotes removed, no repeats. */
const splitKeys = (text: string): string[] => [...new Set(
    text.split(/[\s,;]+/).map((k) => k.trim().replace(/^['"`]+|['"`]+$/g, '')).filter(Boolean),
)];

const untilText = (iso: string | null): string => {
    if (!iso) return '';
    const ms = new Date(iso).getTime() - Date.now();
    if (ms <= 0) return 'এখনই ফিরবে';
    const h = Math.floor(ms / 3600000);
    const m = Math.ceil((ms % 3600000) / 60000);
    const clock = new Date(iso).toLocaleTimeString('bn-BD', { hour: '2-digit', minute: '2-digit' });
    return `${h > 0 ? `${h} ঘণ্টা ` : ''}${m} মিনিট পর (${clock})`;
};

interface Props { onViewLogs?: (key: PoolKey) => void; onChanged?: () => void }

const AIKeyPool: React.FC<Props> = ({ onViewLogs, onChanged }) => {
    const [keys, setKeys] = useState<PoolKey[]>([]);
    const [providers, setProviders] = useState<Provider[]>([]);
    const [env, setEnv] = useState<EnvStatus | null>(null);
    const [mode, setMode] = useState<'failover' | 'round_robin'>('failover');
    const [form, setForm] = useState<FormState | null>(null);
    const [busy, setBusy] = useState<Record<string, boolean>>({});
    const [tests, setTests] = useState<Record<number, TestResult>>({});
    const [error, setError] = useState<string | null>(null);
    const [, setTick] = useState(0);

    const load = useCallback(async () => {
        try {
            const res = await apiFetch('/api/ai-brain/configs');
            const data = await res.json();
            if (!data.success) throw new Error(data.error || 'Could not load the keys');
            setKeys(data.configs || []);
            setEnv(data.env || null);
            setMode(data.rotation_mode === 'round_robin' ? 'round_robin' : 'failover');
            setError(null);
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        }
    }, []);

    useEffect(() => {
        load();
        apiFetch('/api/ai-brain/configs/providers').then((r) => r.json()).then((d) => { if (d.success) setProviders(d.providers || []); }).catch(() => {});
        const timer = window.setInterval(() => { setTick((t) => t + 1); }, 30000); // refresh the countdowns
        const poll = window.setInterval(load, 60000);
        return () => { window.clearInterval(timer); window.clearInterval(poll); };
    }, [load]);

    const providerOf = (id: string): Provider | undefined => providers.find((p) => p.id === id);
    const counts = useMemo(() => ({
        ready: keys.filter((k) => k.state === 'ready').length,
        resting: keys.filter((k) => k.state === 'resting').length,
        disabled: keys.filter((k) => k.state === 'disabled').length,
    }), [keys]);

    const call = async (tag: string, path: string, init?: RequestInit): Promise<any> => {
        setBusy((b) => ({ ...b, [tag]: true }));
        try {
            const res = await apiFetch(path, init);
            const data = await res.json();
            if (!data.success) throw new Error(data.error || 'Request failed');
            return data;
        } finally {
            setBusy((b) => ({ ...b, [tag]: false }));
        }
    };
    const json = (method: string, body: unknown): RequestInit => ({ method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

    const changed = async () => { await load(); if (onChanged) onChanged(); };

    const setRotation = async (next: 'failover' | 'round_robin') => {
        try { await call('mode', '/api/ai-brain/configs/rotation', json('PUT', { mode: next })); setMode(next); } catch (e) { setError(String(e)); }
    };

    const move = async (index: number, dir: -1 | 1) => {
        const order = [...keys];
        const j = index + dir;
        if (j < 0 || j >= order.length) return;
        [order[index], order[j]] = [order[j], order[index]];
        setKeys(order);
        try { await call('order', '/api/ai-brain/configs/reorder', json('PUT', { ids: order.map((k) => k.id) })); await changed(); } catch (e) { setError(String(e)); }
    };

    const test = async (key: PoolKey, what: 'text' | 'image') => {
        try {
            const data = await call(`test-${key.id}-${what}`, `/api/ai-brain/configs/${key.id}/test`, json('POST', { kind: what }));
            setTests((t) => ({ ...t, [key.id]: { ok: data.ok, ms: data.ms, reply: data.reply, error: data.error, kind: data.kind, at: Date.now(), what } }));
            await load();
        } catch (e) {
            setTests((t) => ({ ...t, [key.id]: { ok: false, ms: 0, error: String(e), at: Date.now(), what } }));
        }
    };

    const reset = async (key: PoolKey) => { try { await call(`reset-${key.id}`, `/api/ai-brain/configs/${key.id}/reset`, { method: 'POST' }); await changed(); } catch (e) { setError(String(e)); } };
    const makePrimary = async (key: PoolKey) => { try { await call(`primary-${key.id}`, `/api/ai-brain/configs/${key.id}`, json('PUT', { is_primary: true })); await changed(); } catch (e) { setError(String(e)); } };
    const remove = async (key: PoolKey) => {
        if (!window.confirm(`"${key.name}" key মুছে ফেলবেন?`)) return;
        try { await call(`delete-${key.id}`, `/api/ai-brain/configs/${key.id}`, { method: 'DELETE' }); await changed(); } catch (e) { setError(String(e)); }
    };

    const openAdd = () => setForm(emptyForm(providerOf('google') || providers[0]));
    const openEdit = (key: PoolKey) => setForm({
        id: key.id, provider: key.provider, name: key.name || '', api_key: '', bulk_keys: '', model: key.model || '',
        base_url: key.base_url || '', capabilities: key.capabilities && key.capabilities.length ? key.capabilities : ['text'], is_primary: !!key.is_primary,
    });
    const pickProvider = (id: string) => {
        const p = providerOf(id);
        if (!form || !p) return;
        setForm({ ...form, provider: id, model: p.defaultModel, base_url: p.baseUrl || '', capabilities: [...p.capabilities] });
    };
    const toggleCap = (c: Capability) => {
        if (!form) return;
        const has = form.capabilities.includes(c);
        const next = has ? form.capabilities.filter((x) => x !== c) : [...form.capabilities, c];
        setForm({ ...form, capabilities: next.length ? next : ['text'] });
    };

    const save = async () => {
        if (!form) return;
        const base = { provider: form.provider, model: form.model.trim(), base_url: form.base_url.trim() || null, capabilities: form.capabilities, is_primary: form.is_primary };
        try {
            if (form.id) {
                const newKey = splitKeys(form.api_key);
                if (newKey.length > 1) throw new Error('বদলানোর সময় একটাই key দিন। একাধিক key যোগ করতে "নতুন key" ব্যবহার করুন।');
                await call('save', `/api/ai-brain/configs/${form.id}`, json('PUT', { ...base, name: form.name.trim(), ...(newKey[0] ? { api_key: newKey[0] } : {}) }));
            } else {
                // Both boxes may hold several keys: one per line, or separated by commas / semicolons / spaces
                const list = splitKeys(`${form.api_key}\n${form.bulk_keys}`);
                if (!list.length) throw new Error('API key দিন');
                const failed: string[] = [];
                for (const [i, apiKey] of list.entries()) {
                    const name = form.name.trim() ? (list.length > 1 ? `${form.name.trim()} ${i + 1}` : form.name.trim()) : '';
                    try {
                        await call('save', '/api/ai-brain/configs', json('POST', { ...base, name, api_key: apiKey, is_primary: form.is_primary && i === 0 }));
                    } catch (e) {
                        failed.push(`${apiKey.slice(0, 4)}…${apiKey.slice(-4)}: ${e instanceof Error ? e.message : String(e)}`);
                    }
                }
                if (failed.length) {
                    await changed();
                    throw new Error(`${list.length - failed.length}টা key যোগ হয়েছে, ${failed.length}টা হয়নি — ${failed.join(' | ')}`);
                }
            }
            setForm(null);
            await changed();
        } catch (e) {
            setError(e instanceof Error ? e.message : String(e));
        }
    };

    const formProvider = form ? providerOf(form.provider) : undefined;

    return (
        <div className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                    <h2 className="text-xl font-black text-gray-900">AI Key Pool</h2>
                    <p className="text-xs text-gray-500 max-w-xl">
                        একটা key-এর কোটা শেষ হলে সেটা বিশ্রামে যায় আর পরের key কাজ নেয়; কোটা ফিরলে সে আবার চক্রে ফেরে।
                        যে key ছবি বা অডিও বোঝে না, সে শুধু লেখার কাজ পায়।
                    </p>
                </div>
                <div className="flex items-center gap-2">
                    <div className="flex bg-gray-100 rounded-xl p-1 text-[11px] font-bold">
                        <button disabled={busy.mode} onClick={() => setRotation('failover')} className={`px-3 py-1.5 rounded-lg ${mode === 'failover' ? 'bg-white shadow text-purple-700' : 'text-gray-500'}`} title="একটা key কোটা শেষ না হওয়া পর্যন্ত, তারপর পরেরটা">ক্রম অনুযায়ী</button>
                        <button disabled={busy.mode} onClick={() => setRotation('round_robin')} className={`px-3 py-1.5 rounded-lg ${mode === 'round_robin' ? 'bg-white shadow text-purple-700' : 'text-gray-500'}`} title="প্রতিবার সবচেয়ে কম ব্যবহৃত key">পালা করে</button>
                    </div>
                    <button onClick={load} className="p-2.5 rounded-xl border border-gray-200 bg-white text-gray-500 hover:text-purple-600" title="রিফ্রেশ"><RefreshCw size={16} /></button>
                    <button onClick={openAdd} className="flex items-center gap-1.5 bg-gray-900 text-white px-4 py-2.5 rounded-xl text-xs font-bold hover:bg-black"><Plus size={14} /> নতুন key</button>
                </div>
            </div>

            <div className="flex flex-wrap gap-2 text-[11px] font-bold">
                <span className="px-2.5 py-1 rounded-full bg-emerald-50 text-emerald-700">✅ চালু {counts.ready}</span>
                <span className="px-2.5 py-1 rounded-full bg-amber-50 text-amber-700">😴 বিশ্রামে {counts.resting}</span>
                <span className="px-2.5 py-1 rounded-full bg-rose-50 text-rose-700">⛔ বন্ধ {counts.disabled}</span>
                {env && (
                    <span className="px-2.5 py-1 rounded-full bg-gray-100 text-gray-600" title={env.last_error || ''}>
                        .env key (শেষ ভরসা): {env.resting_until ? `😴 ${untilText(env.resting_until)}` : 'প্রস্তুত'}
                    </span>
                )}
            </div>

            {error && (
                <div className="flex items-start justify-between gap-3 p-3 rounded-xl bg-rose-50 text-rose-700 text-xs">
                    <span>{error}</span>
                    <button onClick={() => setError(null)}><X size={14} /></button>
                </div>
            )}

            {keys.length === 0 ? (
                <div className="p-10 rounded-3xl border-2 border-dashed border-gray-200 text-center text-sm text-gray-500">
                    এখনো কোনো key যোগ হয়নি। এখন শুধু .env-এর Gemini key ব্যবহার হচ্ছে। "নতুন key" দিয়ে Gemini, Groq, GitHub Models ইত্যাদির key যোগ করুন।
                </div>
            ) : (
                <div className="space-y-3">
                    {keys.map((k, i) => {
                        const p = providerOf(k.provider);
                        const t = tests[k.id];
                        const stateBadge = k.state === 'ready'
                            ? <span className="px-2 py-0.5 rounded-full bg-emerald-50 text-emerald-700">✅ চালু</span>
                            : k.state === 'resting'
                                ? <span className="px-2 py-0.5 rounded-full bg-amber-50 text-amber-700">😴 বিশ্রামে · ফিরবে {untilText(k.resting_until)}</span>
                                : <span className="px-2 py-0.5 rounded-full bg-rose-50 text-rose-700">⛔ বন্ধ</span>;
                        return (
                            <div key={k.id} className="p-4 rounded-2xl border border-gray-100 bg-white shadow-sm">
                                <div className="flex flex-wrap items-start gap-3">
                                    <div className="flex flex-col items-center gap-1 text-gray-400">
                                        <button disabled={i === 0 || busy.order} onClick={() => move(i, -1)} className="disabled:opacity-30 hover:text-purple-600" title="উপরে"><ArrowUp size={14} /></button>
                                        <span className="text-[11px] font-black text-gray-500">#{i + 1}</span>
                                        <button disabled={i === keys.length - 1 || busy.order} onClick={() => move(i, 1)} className="disabled:opacity-30 hover:text-purple-600" title="নিচে"><ArrowDown size={14} /></button>
                                    </div>
                                    <div className="flex-1 min-w-[220px] space-y-1">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="font-black text-gray-900">{k.name}</span>
                                            {!!k.is_primary && <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-purple-50 text-purple-700">প্রথম পছন্দ</span>}
                                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-gray-100 text-gray-600">{p ? p.label : k.provider}</span>
                                            <span className="text-[11px] font-bold">{stateBadge}</span>
                                        </div>
                                        <div className="text-[11px] text-gray-500 flex flex-wrap gap-x-3 gap-y-0.5">
                                            <span>model: <b className="text-gray-700">{k.model}</b></span>
                                            <span>key: <code>{k.api_key_masked}</code></span>
                                            <span>পারে: {(k.capabilities || ['text']).map((c) => CAP_LABEL[c] || c).join(', ')}</span>
                                            <span>সফল {k.success_count ?? 0} · ব্যর্থ {k.failure_count ?? 0}</span>
                                        </div>
                                        {k.last_error && k.state !== 'ready' && (
                                            <p className="text-[11px] text-rose-600 line-clamp-2" title={k.last_error}>{k.last_error}</p>
                                        )}
                                        {t && (
                                            <p className={`text-[11px] ${t.ok ? 'text-emerald-700' : 'text-rose-600'}`}>
                                                {t.what === 'image' ? 'ছবি' : 'লেখা'} test: {t.ok ? `✅ ${t.ms} ms — "${t.reply}"` : `❌ ${t.kind ? `(${t.kind}) ` : ''}${t.error}`}
                                            </p>
                                        )}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-1.5">
                                        <button disabled={busy[`test-${k.id}-text`]} onClick={() => test(k, 'text')} className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-200 text-[11px] font-bold hover:bg-gray-50 disabled:opacity-50" title="একটা ছোট লেখা পাঠিয়ে দেখুন"><FlaskConical size={13} /> {busy[`test-${k.id}-text`] ? '…' : 'Test'}</button>
                                        {(k.capabilities || []).includes('image') && (
                                            <button disabled={busy[`test-${k.id}-image`]} onClick={() => test(k, 'image')} className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-gray-200 text-[11px] font-bold hover:bg-gray-50 disabled:opacity-50" title="একটা ছোট ছবি পাঠিয়ে দেখুন"><ImageIcon size={13} /> {busy[`test-${k.id}-image`] ? '…' : 'ছবি'}</button>
                                        )}
                                        {k.state !== 'ready' && (
                                            <button disabled={busy[`reset-${k.id}`]} onClick={() => reset(k)} className="flex items-center gap-1 px-2.5 py-1.5 rounded-lg border border-amber-200 text-amber-700 text-[11px] font-bold hover:bg-amber-50" title="বিশ্রাম/বন্ধ অবস্থা মুছে এখনই চালু"><RotateCcw size={13} /> চালু করুন</button>
                                        )}
                                        {!k.is_primary && <button onClick={() => makePrimary(k)} className="p-1.5 rounded-lg text-gray-400 hover:text-purple-600" title="প্রথম পছন্দ বানান"><Star size={15} /></button>}
                                        <button onClick={() => openEdit(k)} className="p-1.5 rounded-lg text-gray-400 hover:text-purple-600" title="বদলান"><Pencil size={15} /></button>
                                        {onViewLogs && <button onClick={() => onViewLogs(k)} className="p-1.5 rounded-lg text-gray-400 hover:text-purple-600" title="ব্যবহারের log"><History size={15} /></button>}
                                        <button onClick={() => remove(k)} className="p-1.5 rounded-lg text-gray-400 hover:text-rose-600" title="মুছুন"><Trash2 size={15} /></button>
                                    </div>
                                </div>
                            </div>
                        );
                    })}
                </div>
            )}

            {form && (
                <div className="fixed inset-0 z-[99999] flex items-center justify-center p-4 bg-gray-900/60">
                    <div className="bg-white w-full max-w-lg rounded-3xl shadow-2xl p-6 space-y-4 max-h-[90vh] overflow-y-auto">
                        <div className="flex items-center justify-between">
                            <h3 className="text-lg font-black text-gray-900">{form.id ? 'Key বদলান' : 'নতুন AI key'}</h3>
                            <button onClick={() => setForm(null)} className="text-gray-400 hover:text-gray-700"><X size={18} /></button>
                        </div>

                        <label className="block text-xs font-bold text-gray-600">Provider
                            <select value={form.provider} onChange={(e) => pickProvider(e.target.value)} className="mt-1 w-full rounded-xl border border-gray-200 p-2.5 text-sm">
                                {providers.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
                            </select>
                        </label>
                        {formProvider && formProvider.keyUrl && (
                            <a href={formProvider.keyUrl} target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 text-[11px] text-purple-700 hover:underline">
                                {formProvider.label}-এর ফ্রি key এখান থেকে নিন <ExternalLink size={11} />
                            </a>
                        )}

                        <label className="block text-xs font-bold text-gray-600">নাম (ঐচ্ছিক)
                            <input value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} placeholder="যেমন: Groq account 1" className="mt-1 w-full rounded-xl border border-gray-200 p-2.5 text-sm" />
                        </label>

                        <label className="block text-xs font-bold text-gray-600">API key
                            <input type="password" autoComplete="off" value={form.api_key} onChange={(e) => setForm({ ...form, api_key: e.target.value })} placeholder={form.id ? 'খালি রাখলে আগের key থাকবে' : 'key এখানে পেস্ট করুন'} className="mt-1 w-full rounded-xl border border-gray-200 p-2.5 text-sm font-mono" />
                        </label>

                        {!form.id && (
                            <label className="block text-xs font-bold text-gray-600">একসাথে অনেক key (ঐচ্ছিক: প্রতি লাইনে একটা, বা কমা দিয়ে আলাদা)
                                <textarea rows={3} value={form.bulk_keys} onChange={(e) => setForm({ ...form, bulk_keys: e.target.value })} placeholder="একই provider আর model-এর একাধিক key" className="mt-1 w-full rounded-xl border border-gray-200 p-2.5 text-xs font-mono" />
                            </label>
                        )}

                        <label className="block text-xs font-bold text-gray-600">Model
                            <input value={form.model} onChange={(e) => setForm({ ...form, model: e.target.value })} className="mt-1 w-full rounded-xl border border-gray-200 p-2.5 text-sm font-mono" />
                            <span className="block mt-1 font-normal text-[10px] text-gray-400">Groq-এ voice note-এর জন্য আলাদা key বানিয়ে model দিন whisper-large-v3 আর শুধু "অডিও" বাছুন।</span>
                        </label>

                        {formProvider && formProvider.kind === 'openai' && (
                            <label className="block text-xs font-bold text-gray-600">API address (base URL)
                                <input value={form.base_url} onChange={(e) => setForm({ ...form, base_url: e.target.value })} placeholder="https://.../v1" className="mt-1 w-full rounded-xl border border-gray-200 p-2.5 text-sm font-mono" />
                            </label>
                        )}

                        <div className="text-xs font-bold text-gray-600">এই key কী কী বোঝে
                            <div className="mt-1 flex gap-2">
                                {(['text', 'image', 'audio'] as Capability[]).map((c) => (
                                    <button key={c} type="button" onClick={() => toggleCap(c)} className={`px-3 py-1.5 rounded-lg border text-[11px] ${form.capabilities.includes(c) ? 'bg-purple-50 border-purple-300 text-purple-700' : 'border-gray-200 text-gray-500'}`}>{CAP_LABEL[c]}</button>
                                ))}
                            </div>
                        </div>

                        <label className="flex items-center gap-2 text-xs font-bold text-gray-600">
                            <input type="checkbox" checked={form.is_primary} onChange={(e) => setForm({ ...form, is_primary: e.target.checked })} /> প্রথম পছন্দ (সবার আগে চেষ্টা)
                        </label>

                        <div className="flex justify-end gap-2 pt-2">
                            <button onClick={() => setForm(null)} className="px-4 py-2 rounded-xl text-xs font-bold text-gray-500 hover:bg-gray-50">বাতিল</button>
                            <button disabled={busy.save} onClick={save} className="px-5 py-2 rounded-xl text-xs font-bold bg-gray-900 text-white hover:bg-black disabled:opacity-50">{busy.save ? 'সেভ হচ্ছে…' : 'সেভ করুন'}</button>
                        </div>
                    </div>
                </div>
            )}
        </div>
    );
};

export default AIKeyPool;
