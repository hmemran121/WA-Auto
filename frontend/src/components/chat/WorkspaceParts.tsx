import React, { useEffect, useRef, useState } from 'react';
import { UserCheck, AlarmClock, Sparkles, FileText, ShoppingCart, X, Loader2, StickyNote, Trash2, Mic, ChevronLeft, ChevronRight, Pencil, Plus } from 'lucide-react';
import { ChatView, describeRules } from './useChatViews';
import { ChatAgent, ChatNote, InboxFilter, chatAiCall } from './useChatWorkspace';
import { apiFetch } from '../../services/apiClient';

/* ─── Inbox filter chips ─────────────────────────────────────────────────────────────── */
const FILTERS: { id: InboxFilter; label: string }[] = [
    { id: 'all', label: 'সব' },
    { id: 'unread', label: 'Unread' },
    { id: 'mine', label: 'আমার' },
    { id: 'unassigned', label: 'কেউ নেয়নি' },
    { id: 'waiting', label: 'উত্তর বাকি' },
    { id: 'groups', label: 'গ্রুপ' },
    { id: 'snoozed', label: '⏰ পরে' },
];

/**
 * Horizontal chip row that works with a mouse too: the wheel scrolls sideways, the row can be
 * dragged, arrow buttons appear at an edge that has more chips, and the chosen chip stays in view.
 */
interface ChipProps {
    value: InboxFilter;
    onChange: (f: InboxFilter) => void;
    views?: ChatView[];
    hiddenBuiltins?: string[];
    onAdd?: () => void;
    onEdit?: (v: ChatView) => void;
}

export const InboxFilterChips: React.FC<ChipProps> = ({ value, onChange, views = [], hiddenBuiltins = [], onAdd, onEdit }) => {
    const rowRef = useRef<HTMLDivElement>(null);
    const [edges, setEdges] = useState({ left: false, right: false });
    const drag = useRef<{ x: number; left: number; moved: boolean; id: number } | null>(null);
    const suppressClick = useRef(false);

    const updateEdges = () => {
        const el = rowRef.current;
        if (!el) return;
        setEdges({ left: el.scrollLeft > 4, right: el.scrollLeft + el.clientWidth < el.scrollWidth - 4 });
    };

    useEffect(() => {
        const el = rowRef.current;
        if (!el) return;
        // vertical wheel -> sideways (needs a non-passive listener to stop the page from scrolling)
        const onWheel = (e: WheelEvent) => {
            if (el.scrollWidth <= el.clientWidth) return;
            const delta = Math.abs(e.deltaY) > Math.abs(e.deltaX) ? e.deltaY : e.deltaX;
            if (!delta) return;
            e.preventDefault();
            el.scrollLeft += delta;
        };
        el.addEventListener('wheel', onWheel, { passive: false });
        const ro = typeof ResizeObserver !== 'undefined' ? new ResizeObserver(updateEdges) : null;
        ro?.observe(el);
        updateEdges();
        return () => { el.removeEventListener('wheel', onWheel); ro?.disconnect(); };
    }, []);

    // keep the selected chip visible
    useEffect(() => {
        const el = rowRef.current;
        const chip = el?.querySelector<HTMLElement>(`[data-filter="${value}"]`);
        if (el && chip) {
            const left = chip.offsetLeft - 24;
            const right = chip.offsetLeft + chip.offsetWidth + 24 - el.clientWidth;
            if (el.scrollLeft > left) el.scrollLeft = left;
            else if (el.scrollLeft < right) el.scrollLeft = right;
        }
    }, [value, views.length]);

    // more chips (saved filters loaded) -> the arrows may be needed
    useEffect(() => { updateEdges(); }, [views.length, hiddenBuiltins.length]);

    const onPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
        if (e.pointerType !== 'mouse' || e.button !== 0 || !rowRef.current) return;
        drag.current = { x: e.clientX, left: rowRef.current.scrollLeft, moved: false, id: e.pointerId };
    };
    const onPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
        const d = drag.current;
        const el = rowRef.current;
        if (!d || !el) return;
        const dx = e.clientX - d.x;
        if (!d.moved && Math.abs(dx) > 5) {
            d.moved = true;
            el.classList.add('is-dragging');
            el.setPointerCapture(d.id);
        }
        if (d.moved) el.scrollLeft = d.left - dx;
    };
    const endDrag = () => {
        const d = drag.current;
        drag.current = null;
        rowRef.current?.classList.remove('is-dragging');
        if (d && d.moved) {
            suppressClick.current = true; // a drag is not a click on the chip under the mouse
            setTimeout(() => { suppressClick.current = false; }, 0);
        }
    };
    const nudge = (dir: -1 | 1) => { if (rowRef.current) rowRef.current.scrollLeft += dir * 140; };

    return (
        <div className="relative mb-2">
            <div
                ref={rowRef}
                onScroll={updateEdges}
                onPointerDown={onPointerDown}
                onPointerMove={onPointerMove}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                className="chip-scroller flex gap-1.5 overflow-x-auto pb-1.5 cursor-grab"
            >
                {FILTERS.filter(f => f.id === 'all' || !hiddenBuiltins.includes(f.id) || value === f.id).map(f => (
                    <button
                        key={f.id}
                        data-filter={f.id}
                        onClick={() => { if (!suppressClick.current) onChange(f.id); }}
                        className={`shrink-0 px-2.5 py-1 rounded-full text-[11px] font-bold transition-all select-none ${value === f.id ? 'bg-emerald-500 text-white shadow-sm' : 'bg-wa-card/60 text-gray-300 hover:text-white'}`}
                    >
                        {f.label}
                    </button>
                ))}
                {views.map(v => {
                    const id = `view:${v.id}` as InboxFilter;
                    const active = value === id;
                    return (
                        <span key={id} className="shrink-0 flex items-center">
                            <button
                                data-filter={id}
                                onClick={() => { if (!suppressClick.current) onChange(id); }}
                                onContextMenu={(e) => { e.preventDefault(); onEdit && onEdit(v); }}
                                title={`${describeRules(v.rules)}${v.shared ? ' · টিমের ফিল্টার' : ''} — ডান-ক্লিক করে এডিট`}
                                className={`px-2.5 py-1 rounded-full text-[11px] font-bold transition-all select-none ${active ? 'bg-emerald-500 text-white shadow-sm' : 'bg-wa-card/60 text-gray-300 hover:text-white'} ${v.shared ? 'ring-1 ring-sky-400/40' : ''}`}
                            >
                                {v.icon ? `${v.icon} ` : ''}{v.name}
                            </button>
                            {active && onEdit && (
                                <button onClick={() => onEdit(v)} title="ফিল্টার এডিট" className="ml-0.5 w-5 h-5 rounded-full bg-wa-card/80 text-gray-300 hover:text-white flex items-center justify-center">
                                    <Pencil size={10} />
                                </button>
                            )}
                        </span>
                    );
                })}
                {onAdd && (
                    <button
                        onClick={() => { if (!suppressClick.current) onAdd(); }}
                        className="shrink-0 px-2.5 py-1 rounded-full text-[11px] font-bold border border-dashed border-gray-500 text-gray-300 hover:text-white hover:border-emerald-400 flex items-center gap-1"
                        title="নতুন ফিল্টার বানান, বা বিল্ট-ইন ফিল্টার লুকান"
                    >
                        <Plus size={11} /> ফিল্টার
                    </button>
                )}
            </div>
            {edges.left && (
                <button
                    type="button"
                    onClick={() => nudge(-1)}
                    aria-label="আগের ফিল্টার"
                    className="absolute left-0 top-0 h-[26px] w-8 flex items-center justify-start pl-0.5 bg-gradient-to-r from-wa-sidebar via-wa-sidebar/80 to-transparent text-gray-300 hover:text-white"
                >
                    <ChevronLeft size={15} />
                </button>
            )}
            {edges.right && (
                <button
                    type="button"
                    onClick={() => nudge(1)}
                    aria-label="পরের ফিল্টার"
                    className="absolute right-0 top-0 h-[26px] w-8 flex items-center justify-end pr-0.5 bg-gradient-to-l from-wa-sidebar via-wa-sidebar/80 to-transparent text-gray-300 hover:text-white"
                >
                    <ChevronRight size={15} />
                </button>
            )}
        </div>
    );
};

/* ─── Message search results (sidebar) ───────────────────────────────────────────────── */
export const MessageSearchResults: React.FC<{ query: string; onOpen: (chatKey: string) => void }> = ({ query, onOpen }) => {
    const [results, setResults] = useState<any[]>([]);
    const [loading, setLoading] = useState(false);
    useEffect(() => {
        const q = query.trim();
        if (q.length < 2) { setResults([]); return; }
        let gone = false;
        setLoading(true);
        const t = setTimeout(() => {
            apiFetch(`/api/messages/search?q=${encodeURIComponent(q)}&limit=30`).then(r => r.json()).then(d => {
                if (!gone) setResults(d.success ? d.results : []);
            }).catch(() => { if (!gone) setResults([]); }).finally(() => { if (!gone) setLoading(false); });
        }, 350);
        return () => { gone = true; clearTimeout(t); };
    }, [query]);
    if (query.trim().length < 2) return null;
    const mark = (text: string) => {
        const q = query.trim();
        const i = text.toLowerCase().indexOf(q.toLowerCase());
        if (i === -1) return text.slice(0, 120);
        const start = Math.max(0, i - 40);
        return (
            <>
                {start > 0 ? '…' : ''}{text.slice(start, i)}
                <mark className="bg-amber-200 text-gray-900 rounded px-0.5">{text.slice(i, i + q.length)}</mark>
                {text.slice(i + q.length, i + q.length + 60)}
            </>
        );
    };
    return (
        <div className="mt-2">
            <div className="px-2 py-1 text-[10px] font-black uppercase tracking-widest text-gray-500 flex items-center gap-2">
                মেসেজে পাওয়া গেছে {loading && <Loader2 size={11} className="animate-spin" />}
            </div>
            {!loading && results.length === 0 && <div className="px-3 py-2 text-xs text-gray-400">কিছু পাওয়া যায়নি</div>}
            {results.map(r => (
                <button key={r.id} onClick={() => onOpen(r.number)} className="w-full text-left px-3 py-2 rounded-xl hover:bg-white/70 transition-all">
                    <div className="flex justify-between gap-2">
                        <span className="text-xs font-bold text-gray-800 truncate">{r.chat_name}</span>
                        <span className="text-[10px] text-gray-400 shrink-0">{r.timestamp ? new Date(r.timestamp).toLocaleDateString() : ''}</span>
                    </div>
                    <p className="text-[11px] text-gray-500 line-clamp-2">{r.type === 'sent' ? 'আপনি: ' : ''}{mark(String(r.text || ''))}</p>
                </button>
            ))}
        </div>
    );
};

/* ─── Chat workspace bar (under the chat header) ─────────────────────────────────────── */
const snoozeChoices = () => {
    const now = new Date();
    const at = (d: Date, h: number) => { const x = new Date(d); x.setHours(h, 0, 0, 0); return x; };
    const tomorrow = new Date(now); tomorrow.setDate(now.getDate() + 1);
    const nextWeek = new Date(now); nextWeek.setDate(now.getDate() + 7);
    return [
        { label: '১ ঘণ্টা পরে', at: new Date(now.getTime() + 3600e3) },
        { label: '৩ ঘণ্টা পরে', at: new Date(now.getTime() + 3 * 3600e3) },
        { label: 'আজ সন্ধ্যা ৬টা', at: at(now, 18) },
        { label: 'কাল সকাল ১০টা', at: at(tomorrow, 10) },
        { label: 'এক সপ্তাহ পরে', at: at(nextWeek, 10) },
    ].filter(c => c.at.getTime() > now.getTime() + 60e3);
};

interface BarProps {
    chatKey: string;
    isCustomerChat: boolean;
    assignedTo: string | null;
    assigneeName: string | null;
    snoozedUntil: string | null;
    agents: ChatAgent[];
    me: { id: string; name: string } | null;
    canAssignOthers: boolean;
    canCreateOrders: boolean;
    onAssign: (userId: string | null) => Promise<any>;
    onSnooze: (until: string | null, note?: string) => Promise<any>;
    notify: (type: 'success' | 'error', message: string) => void;
    /** changes when the summary of this chat was regenerated elsewhere (automation / another staff) */
    summaryStamp?: string | number;
}

interface SummaryInfo { summary: string | null; at: string | null; newMessages: number }
const fmtWhen = (at: string | null) => at ? new Date(at).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';

export const ChatWorkspaceBar: React.FC<BarProps> = ({
    chatKey, isCustomerChat, assignedTo, assigneeName, snoozedUntil, agents, me, canAssignOthers, canCreateOrders, onAssign, onSnooze, notify, summaryStamp,
}) => {
    const [menu, setMenu] = useState<'assign' | 'snooze' | 'summary' | null>(null);
    const [info, setInfo] = useState<SummaryInfo | null>(null);
    const [showSummary, setShowSummary] = useState(false);
    const [busy, setBusy] = useState<string | null>(null);
    const [custom, setCustom] = useState('');
    const [snoozeNote, setSnoozeNote] = useState('');
    const ref = useRef<HTMLDivElement>(null);

    const loadInfo = () => apiFetch(`/api/conversations/${encodeURIComponent(chatKey)}/ai/summary`)
        .then(r => r.json())
        .then(d => { if (d.success) setInfo({ summary: d.summary, at: d.at, newMessages: d.newMessages || 0 }); })
        .catch(() => {});

    // the saved summary is only fetched here, never shown or regenerated on its own
    useEffect(() => { setInfo(null); setShowSummary(false); setMenu(null); loadInfo(); }, [chatKey]); // eslint-disable-line react-hooks/exhaustive-deps
    useEffect(() => { if (summaryStamp) loadInfo(); }, [summaryStamp]); // eslint-disable-line react-hooks/exhaustive-deps

    const generate = (force: boolean) => run('summary', async () => {
        const d = await chatAiCall(`/api/conversations/${encodeURIComponent(chatKey)}/ai/summary`, { force });
        setInfo({ summary: d.summary, at: d.at, newMessages: 0 });
        setShowSummary(true);
        setMenu(null);
        if (d.cached) notify('success', 'নতুন কোনো মেসেজ নেই — আগের সারাংশই দেখানো হলো');
    });

    useEffect(() => {
        if (!menu) return;
        const close = (e: MouseEvent) => { if (ref.current && !ref.current.contains(e.target as Node)) setMenu(null); };
        document.addEventListener('mousedown', close);
        return () => document.removeEventListener('mousedown', close);
    }, [menu]);

    const run = async (key: string, fn: () => Promise<any>) => {
        setBusy(key);
        try { await fn(); } catch (e: any) { notify('error', e?.message || 'Failed'); } finally { setBusy(null); }
    };

    const mine = !!me && assignedTo === me.id;
    const snoozed = !!snoozedUntil && new Date(snoozedUntil).getTime() > Date.now();

    return (
        <div ref={ref} className="px-4 py-2 bg-white border-b border-gray-100 flex items-center gap-2 flex-wrap relative z-40">
            {/* Assignment */}
            <div className="relative">
                <button
                    onClick={() => setMenu(menu === 'assign' ? null : 'assign')}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold border transition-all ${assignedTo ? (mine ? 'bg-emerald-50 border-emerald-200 text-emerald-700' : 'bg-sky-50 border-sky-200 text-sky-700') : 'bg-gray-50 border-gray-200 text-gray-500 hover:bg-gray-100'}`}
                >
                    <UserCheck size={13} />
                    {assignedTo ? (mine ? 'আমার চ্যাট' : assigneeName || 'Assigned') : 'কেউ নেয়নি'}
                </button>
                {menu === 'assign' && (
                    <div className="absolute top-full left-0 mt-1 w-56 bg-white rounded-xl shadow-xl border border-gray-100 py-1 z-50">
                        {me && !mine && (!assignedTo || canAssignOthers) && (
                            <button onClick={() => run('assign', async () => { await onAssign(me.id); setMenu(null); })} className="w-full text-left px-3 py-2 text-xs font-bold text-emerald-700 hover:bg-emerald-50">✋ আমি নিলাম</button>
                        )}
                        {assignedTo && (mine || canAssignOthers) && (
                            <button onClick={() => run('assign', async () => { await onAssign(null); setMenu(null); })} className="w-full text-left px-3 py-2 text-xs font-bold text-gray-600 hover:bg-gray-50">ছেড়ে দিন (কেউ নেয়নি)</button>
                        )}
                        {canAssignOthers && (
                            <>
                                <div className="px-3 pt-2 pb-1 text-[10px] font-black uppercase tracking-widest text-gray-400">কাউকে দিন</div>
                                <div className="max-h-56 overflow-y-auto">
                                    {agents.filter(a => a.id !== assignedTo).map(a => (
                                        <button key={a.id} onClick={() => run('assign', async () => { await onAssign(a.id); setMenu(null); })} className="w-full text-left px-3 py-2 text-xs hover:bg-gray-50 flex justify-between">
                                            <span className="font-medium text-gray-800 truncate">{a.name}</span>
                                            <span className="text-[10px] text-gray-400">{a.role}</span>
                                        </button>
                                    ))}
                                </div>
                            </>
                        )}
                        {!canAssignOthers && assignedTo && !mine && (
                            <div className="px-3 py-2 text-[11px] text-gray-500">এই চ্যাট {assigneeName || 'অন্য কেউ'} দেখছেন। বদলাতে ম্যানেজারকে বলুন।</div>
                        )}
                    </div>
                )}
            </div>

            {/* Follow-up reminder */}
            <div className="relative">
                <button
                    onClick={() => setMenu(menu === 'snooze' ? null : 'snooze')}
                    className={`flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold border transition-all ${snoozed ? 'bg-amber-50 border-amber-200 text-amber-700' : 'bg-gray-50 border-gray-200 text-gray-500 hover:bg-gray-100'}`}
                    title="পরে মনে করিয়ে দিন"
                >
                    <AlarmClock size={13} />
                    {snoozed ? new Date(snoozedUntil as string).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : 'রিমাইন্ডার'}
                </button>
                {menu === 'snooze' && (
                    <div className="absolute top-full left-0 mt-1 w-64 bg-white rounded-xl shadow-xl border border-gray-100 p-2 z-50 space-y-1">
                        <input
                            value={snoozeNote}
                            onChange={e => setSnoozeNote(e.target.value)}
                            placeholder="কী মনে করাবে? (ঐচ্ছিক)"
                            maxLength={300}
                            className="w-full px-2 py-1.5 text-xs border border-gray-200 rounded-lg outline-none focus:ring-1 focus:ring-amber-400"
                        />
                        {snoozeChoices().map(c => (
                            <button key={c.label} onClick={() => run('snooze', async () => { await onSnooze(c.at.toISOString(), snoozeNote); setMenu(null); setSnoozeNote(''); notify('success', 'রিমাইন্ডার সেট হয়েছে; চ্যাটটা "⏰ পরে" তালিকায় গেছে'); })} className="w-full text-left px-2 py-1.5 text-xs rounded-lg hover:bg-amber-50">
                                {c.label}
                            </button>
                        ))}
                        <div className="flex gap-1 pt-1">
                            <input type="datetime-local" value={custom} onChange={e => setCustom(e.target.value)} className="flex-1 min-w-0 px-2 py-1 text-xs border border-gray-200 rounded-lg" />
                            <button
                                disabled={!custom}
                                onClick={() => run('snooze', async () => { await onSnooze(new Date(custom).toISOString(), snoozeNote); setMenu(null); setCustom(''); setSnoozeNote(''); notify('success', 'রিমাইন্ডার সেট হয়েছে'); })}
                                className="px-2 py-1 text-xs font-bold rounded-lg bg-amber-500 text-white disabled:opacity-50"
                            >
                                সেট
                            </button>
                        </div>
                        {snoozed && (
                            <button onClick={() => run('snooze', async () => { await onSnooze(null); setMenu(null); })} className="w-full text-left px-2 py-1.5 text-xs rounded-lg text-rose-600 hover:bg-rose-50">রিমাইন্ডার বাতিল</button>
                        )}
                    </div>
                )}
            </div>

            <div className="flex-1" />

            {/* AI: summary (view saved / update / regenerate) + order draft (on demand) */}
            <div className="relative">
                <button
                    onClick={() => { if (menu !== 'summary') loadInfo(); setMenu(menu === 'summary' ? null : 'summary'); }}
                    disabled={busy === 'summary'}
                    className="relative flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold bg-violet-50 text-violet-700 border border-violet-200 hover:bg-violet-100 disabled:opacity-60"
                    title={info?.summary ? `সংরক্ষিত সারাংশ আছে (${fmtWhen(info.at)})` : 'AI দিয়ে চ্যাটের সারাংশ'}
                >
                    {busy === 'summary' ? <Loader2 size={13} className="animate-spin" /> : <FileText size={13} />} সারাংশ
                    {info?.summary && (
                        <span className={`absolute -top-1 -right-1 w-2.5 h-2.5 rounded-full border-2 border-white ${info.newMessages > 0 ? 'bg-amber-400' : 'bg-violet-500'}`}></span>
                    )}
                </button>
                {menu === 'summary' && (
                    <div className="absolute top-full right-0 mt-1 w-72 bg-white rounded-xl shadow-xl border border-gray-100 p-1.5 z-50">
                        {info?.summary ? (
                            <>
                                <button
                                    onClick={() => { setShowSummary(true); setMenu(null); }}
                                    className="w-full text-left px-3 py-2 rounded-lg hover:bg-violet-50"
                                >
                                    <div className="text-xs font-bold text-gray-800">📄 আগের সারাংশ দেখুন</div>
                                    <div className="text-[10px] text-gray-500 mt-0.5">
                                        {fmtWhen(info.at)} · {info.newMessages > 0 ? `এরপর ${info.newMessages}টা নতুন মেসেজ এসেছে` : 'এরপর নতুন কোনো মেসেজ নেই'}
                                    </div>
                                </button>
                                {info.newMessages > 0 && (
                                    <button onClick={() => generate(false)} className="w-full text-left px-3 py-2 rounded-lg hover:bg-violet-50">
                                        <div className="text-xs font-bold text-violet-700">✨ নতুন মেসেজ যোগ করে আপডেট করুন</div>
                                        <div className="text-[10px] text-gray-500 mt-0.5">শুধু নতুন {info.newMessages}টা মেসেজ পড়ে আগের সারাংশ হালনাগাদ হবে</div>
                                    </button>
                                )}
                                <button onClick={() => generate(true)} className="w-full text-left px-3 py-2 rounded-lg hover:bg-gray-50">
                                    <div className="text-xs font-bold text-gray-700">🔄 পুরো চ্যাট থেকে নতুন করে তৈরি</div>
                                    <div className="text-[10px] text-gray-500 mt-0.5">আগের সারাংশ বাদ দিয়ে শেষ মেসেজগুলো থেকে আবার লিখবে</div>
                                </button>
                            </>
                        ) : (
                            <button onClick={() => generate(false)} className="w-full text-left px-3 py-2 rounded-lg hover:bg-violet-50">
                                <div className="text-xs font-bold text-violet-700">✨ সারাংশ তৈরি করুন</div>
                                <div className="text-[10px] text-gray-500 mt-0.5">এই চ্যাটের এখনো কোনো সারাংশ নেই। AI অটো-রিপ্লাই চালু থাকলে প্রতি ১০টা মেসেজ পরপর নিজেই তৈরি হয়।</div>
                            </button>
                        )}
                    </div>
                )}
            </div>
            {isCustomerChat && canCreateOrders && (
                <button
                    onClick={() => run('order', async () => {
                        const d = await chatAiCall(`/api/conversations/${encodeURIComponent(chatKey)}/ai/order-draft`);
                        notify('success', `${d.replayed ? 'আগের' : 'নতুন'} AI ড্রাফট অর্ডার #${d.order.id}${d.unmatched && d.unmatched.length ? ` — যাচাই দরকার: ${d.unmatched.join(', ')}` : ''}। অর্ডার পেজে কনফার্ম করুন।`);
                    })}
                    disabled={busy === 'order'}
                    className="flex items-center gap-1.5 px-3 py-1.5 rounded-full text-xs font-bold bg-emerald-50 text-emerald-700 border border-emerald-200 hover:bg-emerald-100 disabled:opacity-60"
                    title="চ্যাট থেকে অর্ডারের ড্রাফট (দাম ক্যাটালগ থেকে)"
                >
                    {busy === 'order' ? <Loader2 size={13} className="animate-spin" /> : <ShoppingCart size={13} />} অর্ডার ড্রাফট
                </button>
            )}

            {showSummary && info?.summary && (
                <div className="w-full mt-1 p-3 rounded-xl bg-violet-50/70 border border-violet-100 text-xs text-gray-700 whitespace-pre-line relative">
                    <button onClick={() => setShowSummary(false)} className="absolute top-2 right-2 text-gray-400 hover:text-gray-600"><X size={13} /></button>
                    <div className="text-[10px] font-black uppercase tracking-widest text-violet-500 mb-1">
                        AI সারাংশ · {fmtWhen(info.at)}
                    </div>
                    {info.summary}
                    {info.newMessages > 0 && (
                        <button onClick={() => generate(false)} disabled={busy === 'summary'} className="mt-2 block text-[11px] font-bold text-violet-700 hover:underline disabled:opacity-60">
                            এরপর {info.newMessages}টা নতুন মেসেজ — আপডেট করুন
                        </button>
                    )}
                </div>
            )}
        </div>
    );
};

/* ─── AI reply suggestions (above the composer) ──────────────────────────────────────── */
export const AiSuggestions: React.FC<{ chatKey: string; onPick: (text: string) => void; notify: (type: 'success' | 'error', m: string) => void }> = ({ chatKey, onPick, notify }) => {
    const [items, setItems] = useState<string[]>([]);
    const [loading, setLoading] = useState(false);
    useEffect(() => { setItems([]); }, [chatKey]);
    const load = async () => {
        setLoading(true);
        try {
            const d = await chatAiCall(`/api/conversations/${encodeURIComponent(chatKey)}/ai/suggest`);
            setItems(d.suggestions || []);
            if (!d.suggestions || d.suggestions.length === 0) notify('error', 'AI কোনো উত্তর দিতে পারেনি');
        } catch (e: any) { notify('error', e?.message || 'AI failed'); } finally { setLoading(false); }
    };
    return (
        <div className="mb-2 flex items-start gap-2 flex-wrap">
            <button
                onClick={load}
                disabled={loading}
                className="shrink-0 flex items-center gap-1.5 px-3 py-1.5 rounded-full text-[11px] font-bold bg-violet-600 text-white shadow-sm hover:bg-violet-700 disabled:opacity-60"
                title="AI দিয়ে উত্তরের পরামর্শ (দাম শুধু ক্যাটালগ থেকে)"
            >
                {loading ? <Loader2 size={12} className="animate-spin" /> : <Sparkles size={12} />} উত্তর সাজেস্ট
            </button>
            {items.map((s, i) => (
                <button
                    key={i}
                    onClick={() => { onPick(s); setItems([]); }}
                    className="max-w-full text-left px-3 py-1.5 rounded-2xl text-[12px] bg-white border border-violet-200 text-gray-700 hover:bg-violet-50 shadow-sm"
                    title="ক্লিক করলে লেখার ঘরে বসবে; পাঠানোর আগে দেখে নিন"
                >
                    {s}
                </button>
            ))}
            {items.length > 0 && (
                <button onClick={() => setItems([])} className="text-gray-400 hover:text-gray-600 self-center"><X size={14} /></button>
            )}
        </div>
    );
};

/* ─── Internal note bubble (in the timeline) ─────────────────────────────────────────── */
export const NoteBubble: React.FC<{ note: ChatNote; canDelete: boolean; onDelete: () => void }> = ({ note, canDelete, onDelete }) => (
    <div className="flex justify-center my-2">
        <div className="max-w-[80%] px-4 py-2.5 rounded-2xl bg-amber-50 border border-amber-200 shadow-sm text-sm text-amber-900 relative group">
            <div className="flex items-center gap-1.5 text-[10px] font-black uppercase tracking-widest text-amber-600 mb-1">
                <StickyNote size={11} /> ভেতরের নোট · {note.user_name || 'Staff'} · {new Date(note.created_at).toLocaleString([], { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}
            </div>
            <p className="whitespace-pre-wrap">{note.body}</p>
            {canDelete && (
                <button onClick={onDelete} className="absolute -top-2 -right-2 w-6 h-6 rounded-full bg-white border border-amber-200 text-amber-600 hidden group-hover:flex items-center justify-center" title="নোট মুছুন">
                    <Trash2 size={11} />
                </button>
            )}
        </div>
    </div>
);

/* ─── Voice note -> text ─────────────────────────────────────────────────────────────── */
export const VoiceTranscript: React.FC<{ messageId: string; initial?: string; live?: string; notify: (type: 'success' | 'error', m: string) => void }> = ({ messageId, initial, live, notify }) => {
    const [text, setText] = useState<string | undefined>(initial);
    const [loading, setLoading] = useState(false);
    useEffect(() => { if (live) setText(live); }, [live]);
    if (!/^\d+$/.test(messageId)) return null;
    if (text) {
        return <p className="mt-1 text-[12px] italic text-gray-600 bg-black/5 rounded-lg px-2 py-1">📝 {text}</p>;
    }
    return (
        <button
            onClick={async () => {
                setLoading(true);
                try { const d = await chatAiCall(`/api/messages/${messageId}/transcribe`); setText(d.transcript); } catch (e: any) { notify('error', e?.message || 'Failed'); } finally { setLoading(false); }
            }}
            disabled={loading}
            className="mt-1 flex items-center gap-1 text-[10px] font-bold text-violet-600 hover:text-violet-800 disabled:opacity-60"
        >
            {loading ? <Loader2 size={11} className="animate-spin" /> : <Mic size={11} />} লেখায় দেখুন
        </button>
    );
};
