import React, { useEffect, useMemo, useState } from 'react';
import { createPortal } from 'react-dom';
import { X, Loader2, Trash2, Users, Lock } from 'lucide-react';
import { ChatView, ViewRules, describeRules } from './useChatViews';
import { ChatAgent } from './useChatWorkspace';

const ICONS = ['⭐', '🔥', '💰', '📦', '🕒', '🙋', '🤖', '👥', '📌', '✅', '🐟', '💬'];
const BUILTIN_LABELS: Record<string, string> = {
    unread: 'Unread', mine: 'আমার', unassigned: 'কেউ নেয়নি', waiting: 'উত্তর বাকি', groups: 'গ্রুপ', snoozed: '⏰ পরে',
};
const FLAG_FIELDS: { key: keyof ViewRules; label: string }[] = [
    { key: 'unread', label: 'Unread' },
    { key: 'waiting', label: 'উত্তর বাকি (কাস্টমার শেষে লিখেছে)' },
    { key: 'hasDue', label: 'বকেয়া আছে' },
    { key: 'hasOpenOrder', label: 'খোলা অর্ডার আছে' },
    { key: 'handover', label: 'মানুষের সাথে কথা বলতে চেয়েছে' },
    { key: 'aiPaused', label: 'AI অটো-রিপ্লাই বন্ধ' },
    { key: 'includeSnoozed', label: 'রিমাইন্ডারে থাকা চ্যাটও দেখাও' },
];

interface Props {
    open: boolean;
    view: ChatView | null;          // null = new filter
    agents: ChatAgent[];
    tags: string[];
    canShare: boolean;              // managers create / edit team filters
    hiddenBuiltins: string[];
    onClose: () => void;
    onSave: (v: { id?: number; name: string; icon: string | null; rules: ViewRules; shared: boolean }) => Promise<any>;
    onDelete: (id: number) => Promise<any>;
    onHiddenChange: (hidden: string[]) => void;
    preview: (rules: ViewRules) => Promise<number>;
}

export const FilterBuilder: React.FC<Props> = ({ open, view, agents, tags, canShare, hiddenBuiltins, onClose, onSave, onDelete, onHiddenChange, preview }) => {
    const [name, setName] = useState('');
    const [icon, setIcon] = useState<string | null>('⭐');
    const [rules, setRules] = useState<ViewRules>({});
    const [shared, setShared] = useState(false);
    const [timeMode, setTimeMode] = useState<'none' | 'active' | 'silent'>('none');
    const [days, setDays] = useState(7);
    const [tagInput, setTagInput] = useState('');
    const [count, setCount] = useState<number | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const readOnly = !!view && view.shared && !canShare;

    useEffect(() => {
        if (!open) return;
        setError(null);
        setName(view?.name || '');
        setIcon(view ? view.icon : '⭐');
        const r = view?.rules || {};
        setRules({ ...r, activeWithinDays: undefined, silentForDays: undefined });
        setShared(view ? view.shared : false);
        if (r.activeWithinDays) { setTimeMode('active'); setDays(r.activeWithinDays); }
        else if (r.silentForDays) { setTimeMode('silent'); setDays(r.silentForDays); }
        else { setTimeMode('none'); setDays(7); }
    }, [open, view]);

    const finalRules = useMemo<ViewRules>(() => {
        const r: ViewRules = {};
        (Object.keys(rules) as (keyof ViewRules)[]).forEach(k => {
            const v = rules[k];
            if (v === undefined || v === false || (Array.isArray(v) && !v.length) || v === '') return;
            (r as any)[k] = v;
        });
        if (timeMode === 'active') r.activeWithinDays = days;
        if (timeMode === 'silent') r.silentForDays = days;
        return r;
    }, [rules, timeMode, days]);
    const empty = Object.keys(finalRules).filter(k => k !== 'includeSnoozed').length === 0;

    // live "how many chats match" while building
    useEffect(() => {
        if (!open || empty) { setCount(null); return; }
        let gone = false;
        const t = setTimeout(() => { preview(finalRules).then(n => { if (!gone) setCount(n); }).catch(() => { if (!gone) setCount(null); }); }, 350);
        return () => { gone = true; clearTimeout(t); };
    }, [open, finalRules, empty, preview]);

    if (!open) return null;

    const set = (k: keyof ViewRules, v: any) => setRules(prev => ({ ...prev, [k]: v }));
    const toggleTag = (t: string) => set('tagsAny', (rules.tagsAny || []).includes(t) ? (rules.tagsAny || []).filter(x => x !== t) : [...(rules.tagsAny || []), t].slice(0, 10));
    const allTags = [...new Set([...(tags || []), ...(rules.tagsAny || [])])];

    const submit = async () => {
        if (!name.trim()) { setError('ফিল্টারের একটা নাম দিন'); return; }
        if (empty) { setError('অন্তত একটা শর্ত বেছে নিন'); return; }
        setBusy(true); setError(null);
        try { await onSave({ id: view?.id, name: name.trim(), icon, rules: finalRules, shared }); onClose(); }
        catch (e: any) { setError(e?.message || 'সেভ হয়নি'); }
        finally { setBusy(false); }
    };

    return createPortal(
        <div className="fixed inset-0 z-[900] bg-black/50 backdrop-blur-sm flex items-end sm:items-center justify-center sm:p-4" onClick={onClose}>
            <div className="w-full sm:max-w-lg max-h-[92vh] overflow-y-auto bg-white rounded-t-3xl sm:rounded-3xl shadow-2xl" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true">
                <div className="sticky top-0 bg-white/95 backdrop-blur px-5 py-4 border-b border-gray-100 flex items-center justify-between z-10">
                    <div>
                        <h3 className="text-base font-black text-gray-900">{view ? 'ফিল্টার এডিট' : 'নতুন ফিল্টার'}</h3>
                        <p className="text-[11px] text-gray-500">সব শর্ত একসাথে মিলতে হবে</p>
                    </div>
                    <button onClick={onClose} className="w-9 h-9 rounded-full hover:bg-gray-100 flex items-center justify-center text-gray-500"><X size={18} /></button>
                </div>

                <div className="p-5 space-y-5">
                    {readOnly && <div className="text-xs p-3 rounded-xl bg-sky-50 text-sky-700">এটা টিমের ফিল্টার। বদলাতে ম্যানেজারকে বলুন।</div>}

                    <div className="flex gap-2">
                        <input value={name} onChange={e => setName(e.target.value)} maxLength={60} disabled={readOnly} placeholder="নাম, যেমন: VIP উত্তর বাকি"
                            className="flex-1 px-3 py-2.5 rounded-xl border border-gray-200 text-sm font-medium outline-none focus:ring-2 focus:ring-emerald-400" />
                    </div>
                    <div className="flex flex-wrap gap-1.5">
                        {ICONS.map(i => (
                            <button key={i} disabled={readOnly} onClick={() => setIcon(icon === i ? null : i)}
                                className={`w-9 h-9 rounded-xl text-lg flex items-center justify-center border transition-all ${icon === i ? 'border-emerald-400 bg-emerald-50 scale-105' : 'border-gray-100 hover:bg-gray-50'}`}>{i}</button>
                        ))}
                    </div>

                    <section>
                        <h4 className="text-[11px] font-black uppercase tracking-widest text-gray-400 mb-2">অবস্থা</h4>
                        <div className="flex flex-wrap gap-1.5">
                            {FLAG_FIELDS.map(f => (
                                <button key={f.key} disabled={readOnly} onClick={() => set(f.key, !rules[f.key])}
                                    className={`px-3 py-1.5 rounded-full text-xs font-bold border transition-all ${rules[f.key] ? 'bg-emerald-500 text-white border-emerald-500' : 'bg-white text-gray-600 border-gray-200 hover:border-emerald-300'}`}>{f.label}</button>
                            ))}
                        </div>
                    </section>

                    <section className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                        <label className="text-xs font-bold text-gray-600">দায়িত্ব
                            <select value={rules.assignee || ''} disabled={readOnly} onChange={e => set('assignee', e.target.value || undefined)}
                                className="mt-1 w-full px-3 py-2 rounded-xl border border-gray-200 text-sm font-medium bg-white">
                                <option value="">যেকোনো</option>
                                <option value="me">আমার</option>
                                <option value="none">কেউ নেয়নি</option>
                                <option value="any">কারো কাছে আছে</option>
                                {agents.map(a => <option key={a.id} value={a.id}>👤 {a.name}</option>)}
                            </select>
                        </label>
                        <label className="text-xs font-bold text-gray-600">ধরন
                            <select value={rules.kinds?.length === 1 ? rules.kinds[0] : ''} disabled={readOnly} onChange={e => set('kinds', e.target.value ? [e.target.value] : undefined)}
                                className="mt-1 w-full px-3 py-2 rounded-xl border border-gray-200 text-sm font-medium bg-white">
                                <option value="">সব</option>
                                <option value="direct">শুধু কাস্টমার</option>
                                <option value="group">শুধু গ্রুপ</option>
                            </select>
                        </label>
                    </section>

                    <section>
                        <h4 className="text-[11px] font-black uppercase tracking-widest text-gray-400 mb-2">কাস্টমার ট্যাগ (যেকোনো একটা)</h4>
                        <div className="flex flex-wrap gap-1.5">
                            {allTags.map(t => (
                                <button key={t} disabled={readOnly} onClick={() => toggleTag(t)}
                                    className={`px-2.5 py-1 rounded-full text-[11px] font-bold border ${(rules.tagsAny || []).includes(t) ? 'bg-indigo-500 text-white border-indigo-500' : 'bg-white text-gray-600 border-gray-200'}`}>{t}</button>
                            ))}
                            {!readOnly && (
                                <input value={tagInput} onChange={e => setTagInput(e.target.value)} placeholder="+ ট্যাগ"
                                    onKeyDown={e => { if (e.key === 'Enter' && tagInput.trim()) { e.preventDefault(); toggleTag(tagInput.trim()); setTagInput(''); } }}
                                    className="w-24 px-2.5 py-1 rounded-full text-[11px] border border-dashed border-gray-300 outline-none" />
                            )}
                        </div>
                    </section>

                    <section>
                        <h4 className="text-[11px] font-black uppercase tracking-widest text-gray-400 mb-2">সময়</h4>
                        <div className="flex flex-wrap items-center gap-2">
                            <select value={timeMode} disabled={readOnly} onChange={e => setTimeMode(e.target.value as any)} className="px-3 py-2 rounded-xl border border-gray-200 text-sm bg-white">
                                <option value="none">যেকোনো সময়</option>
                                <option value="active">শেষ কথা হয়েছে … দিনের মধ্যে</option>
                                <option value="silent">… দিন বা তার বেশি চুপ</option>
                            </select>
                            {timeMode !== 'none' && (
                                <input type="number" min={1} max={365} value={days} disabled={readOnly}
                                    onChange={e => setDays(Math.min(365, Math.max(1, parseInt(e.target.value, 10) || 1)))}
                                    className="w-20 px-3 py-2 rounded-xl border border-gray-200 text-sm" />
                            )}
                        </div>
                    </section>

                    {!view && canShare && (
                        <button onClick={() => setShared(s => !s)} className={`w-full flex items-center gap-3 p-3 rounded-2xl border text-left ${shared ? 'border-sky-300 bg-sky-50' : 'border-gray-200'}`}>
                            {shared ? <Users size={18} className="text-sky-600" /> : <Lock size={18} className="text-gray-400" />}
                            <div>
                                <div className="text-xs font-black text-gray-800">{shared ? 'পুরো টিমের জন্য' : 'শুধু আমার জন্য'}</div>
                                <div className="text-[11px] text-gray-500">{shared ? 'সব স্টাফ এই ফিল্টার দেখবে; শুধু ম্যানেজার বদলাতে পারবে' : 'ক্লিক করে টিমের সাথে শেয়ার করুন'}</div>
                            </div>
                        </button>
                    )}

                    <div className="p-3 rounded-2xl bg-gray-50 text-xs text-gray-600">
                        <div className="font-bold text-gray-800">{empty ? 'কোনো শর্ত বাছা হয়নি' : describeRules(finalRules, id => agents.find(a => a.id === id)?.name)}</div>
                        {!empty && <div className="mt-1">{count === null ? <Loader2 size={12} className="inline animate-spin" /> : `এখন ${count}টা চ্যাট মিলছে`}</div>}
                    </div>

                    {!view && (
                        <details className="rounded-2xl border border-gray-100 p-3">
                            <summary className="text-xs font-bold text-gray-600 cursor-pointer">বিল্ট-ইন ফিল্টার দেখান / লুকান</summary>
                            <div className="mt-2 flex flex-wrap gap-1.5">
                                {Object.keys(BUILTIN_LABELS).map(b => {
                                    const hidden = hiddenBuiltins.includes(b);
                                    return (
                                        <button key={b} onClick={() => onHiddenChange(hidden ? hiddenBuiltins.filter(x => x !== b) : [...hiddenBuiltins, b])}
                                            className={`px-2.5 py-1 rounded-full text-[11px] font-bold border ${hidden ? 'bg-white text-gray-400 border-gray-200 line-through' : 'bg-emerald-50 text-emerald-700 border-emerald-200'}`}>{BUILTIN_LABELS[b]}</button>
                                    );
                                })}
                            </div>
                        </details>
                    )}

                    {error && <div className="text-xs font-bold text-rose-600">{error}</div>}
                </div>

                <div className="sticky bottom-0 bg-white/95 backdrop-blur px-5 py-4 border-t border-gray-100 flex items-center gap-2">
                    {view && !readOnly && (
                        <button onClick={async () => { setBusy(true); try { await onDelete(view.id); onClose(); } catch (e: any) { setError(e?.message || 'মুছা যায়নি'); } finally { setBusy(false); } }}
                            className="px-3 py-2.5 rounded-xl text-rose-600 hover:bg-rose-50 text-xs font-bold flex items-center gap-1"><Trash2 size={14} /> মুছুন</button>
                    )}
                    <div className="flex-1" />
                    <button onClick={onClose} className="px-4 py-2.5 rounded-xl text-gray-600 hover:bg-gray-100 text-xs font-bold">বাতিল</button>
                    {!readOnly && (
                        <button onClick={submit} disabled={busy} className="px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-black disabled:opacity-60 flex items-center gap-1.5">
                            {busy && <Loader2 size={13} className="animate-spin" />} সেভ করুন
                        </button>
                    )}
                </div>
            </div>
        </div>,
        document.body
    );
};
