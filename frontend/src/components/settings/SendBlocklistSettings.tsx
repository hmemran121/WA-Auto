import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Ban, Search, Plus, Trash2, RefreshCw } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';
import { getSocket } from '../../services/socket';
import { useAuth } from '../../context/AuthContext';
import { useModal } from '../../services/useModal';

type Reason = 'opt_out' | 'not_on_whatsapp' | 'manual';
interface Item {
    phone: string;
    reason: Reason;
    note: string | null;
    name: string | null;
    created_at: string;
    updated_at: string;
}
type Counts = Record<Reason, number>;

const REASON: Record<Reason, { label: string; hint: string; badge: string }> = {
    opt_out: { label: 'Said STOP', hint: 'নিজে মেসেজ বন্ধ করতে বলেছেন', badge: 'bg-rose-50 text-rose-700 border-rose-200' },
    not_on_whatsapp: { label: 'Not on WhatsApp', hint: '৬০ দিন পর আবার যাচাই হবে', badge: 'bg-amber-50 text-amber-700 border-amber-200' },
    manual: { label: 'Added by staff', hint: 'হাতে যোগ করা', badge: 'bg-gray-100 text-gray-700 border-gray-200' },
};

const fmtDate = (s: string) => {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-GB', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
};

/**
 * Settings > Campaign blocklist: numbers every campaign skips. Customers who replied STOP, numbers WhatsApp
 * has no account for (re-checked after 60 days) and numbers staff added. Removing a number lets campaigns
 * reach it again. A customer who writes first is always answered; the list only stops campaigns.
 */
const SendBlocklistSettings: React.FC = () => {
    const { can } = useAuth();
    const { confirm } = useModal();
    const canView = can('campaign.view');
    const canManage = can('campaign.run');
    const [items, setItems] = useState<Item[]>([]);
    const [counts, setCounts] = useState<Counts>({ opt_out: 0, not_on_whatsapp: 0, manual: 0 });
    const [filter, setFilter] = useState<Reason | 'all'>('opt_out');
    const [search, setSearch] = useState('');
    const [newPhone, setNewPhone] = useState('');
    const [busy, setBusy] = useState(false);
    const [loaded, setLoaded] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async () => {
        if (!canView) return;
        try {
            const qs = filter === 'all' ? '' : `&reason=${filter}`;
            const res = await apiFetch(`/api/send-blocklist?limit=1000${qs}`);
            const data = await res.json();
            if (data.success) { setItems(data.items); setCounts(data.counts); setError(null); }
            else setError(data.error || 'Could not load the blocklist');
        } catch (e: any) { setError(e.message); }
        finally { setLoaded(true); }
    }, [canView, filter]);

    useEffect(() => { load(); }, [load]);

    // A customer replied STOP while the page is open
    useEffect(() => {
        const socket = getSocket();
        const onOptOut = () => { load(); };
        socket.on('contact_opted_out', onOptOut);
        return () => { socket.off('contact_opted_out', onOptOut); };
    }, [load]);

    const shown = useMemo(() => {
        const q = search.trim().toLowerCase();
        if (!q) return items;
        const digits = q.replace(/\D/g, '');
        return items.filter((i) => (digits && i.phone.includes(digits)) || (i.name || '').toLowerCase().includes(q));
    }, [items, search]);

    const add = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!canManage || !newPhone.trim()) return;
        setBusy(true);
        try {
            const res = await apiFetch('/api/send-blocklist', { method: 'POST', body: JSON.stringify({ phone: newPhone.trim() }) });
            const data = await res.json();
            if (data.success) { setNewPhone(''); setError(null); await load(); }
            else setError(data.error || 'Could not add the number');
        } catch (err: any) { setError(err.message); }
        finally { setBusy(false); }
    };

    const remove = async (item: Item) => {
        if (!canManage) return;
        const ok = await confirm({
            title: 'Remove from the blocklist?',
            message: item.reason === 'opt_out'
                ? `${item.name || item.phone} asked not to be messaged. Remove only if they said it by mistake: campaigns will reach this number again.`
                : `Campaigns will reach ${item.name || item.phone} again.`,
            confirmLabel: 'Remove',
            type: 'danger',
        });
        if (!ok) return;
        setBusy(true);
        try {
            const res = await apiFetch(`/api/send-blocklist/${encodeURIComponent(item.phone)}`, { method: 'DELETE' });
            const data = await res.json();
            if (!data.success) setError(data.error || 'Could not remove the number');
            await load();
        } catch (err: any) { setError(err.message); }
        finally { setBusy(false); }
    };

    if (!canView) return null;

    const total = counts.opt_out + counts.not_on_whatsapp + counts.manual;
    const tabs: { id: Reason | 'all'; label: string; n: number }[] = [
        { id: 'opt_out', label: REASON.opt_out.label, n: counts.opt_out },
        { id: 'not_on_whatsapp', label: REASON.not_on_whatsapp.label, n: counts.not_on_whatsapp },
        { id: 'manual', label: REASON.manual.label, n: counts.manual },
        { id: 'all', label: 'All', n: total },
    ];

    return (
        <section className="bg-white rounded-3xl border border-gray-100 shadow-sm p-6 space-y-5">
            <div className="flex items-start justify-between gap-4 flex-wrap">
                <div>
                    <h2 className="flex items-center gap-2 font-black text-gray-900 text-2xl uppercase tracking-tighter">
                        <Ban size={22} className="text-rose-500" /> Campaign Blocklist
                    </h2>
                    <p className="text-sm text-gray-500 mt-1 max-w-2xl">
                        Campaigns skip these numbers. Customers who reply “STOP” or “মেসেজ দিবেন না” are added automatically,
                        and so are numbers that are not on WhatsApp. A customer who writes to you first is still answered.
                    </p>
                </div>
                <button
                    onClick={load}
                    disabled={busy}
                    className="flex items-center gap-2 px-4 py-2 rounded-xl border border-gray-200 text-gray-700 text-xs font-bold hover:bg-gray-50 disabled:opacity-50"
                >
                    <RefreshCw size={14} /> Refresh
                </button>
            </div>

            <div className="flex flex-wrap gap-2" role="tablist" aria-label="Blocklist reason">
                {tabs.map((t) => (
                    <button
                        key={t.id}
                        role="tab"
                        aria-selected={filter === t.id}
                        onClick={() => setFilter(t.id)}
                        className={`px-3 py-1.5 rounded-full border text-xs font-bold transition-colors ${filter === t.id ? 'border-wa-teal bg-wa-teal/10 text-wa-teal' : 'border-gray-200 text-gray-600 hover:border-gray-300'}`}
                    >
                        {t.label} <span className="ml-1 tabular-nums opacity-70">{t.n}</span>
                    </button>
                ))}
            </div>

            <div className="flex flex-wrap gap-3">
                <label className="relative flex-1 min-w-[12rem]">
                    <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
                    <input
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder="Search number or name"
                        aria-label="Search number or name"
                        className="w-full pl-9 pr-3 py-2 rounded-xl border border-gray-200 text-sm focus:outline-none focus:border-wa-teal"
                    />
                </label>
                {canManage && (
                    <form onSubmit={add} className="flex gap-2">
                        <input
                            value={newPhone}
                            onChange={(e) => setNewPhone(e.target.value)}
                            placeholder="01XXXXXXXXX"
                            aria-label="Number to block"
                            inputMode="tel"
                            className="w-40 px-3 py-2 rounded-xl border border-gray-200 text-sm focus:outline-none focus:border-wa-teal"
                        />
                        <button
                            type="submit"
                            disabled={busy || !newPhone.trim()}
                            className="flex items-center gap-1.5 px-4 py-2 rounded-xl bg-gray-900 text-white text-xs font-bold disabled:opacity-50"
                        >
                            <Plus size={14} /> Block number
                        </button>
                    </form>
                )}
            </div>

            {error && <p className="text-sm text-rose-600">{error}</p>}

            <div className="border border-gray-100 rounded-2xl divide-y divide-gray-100 max-h-[28rem] overflow-y-auto">
                {!loaded && <p className="p-4 text-sm text-gray-500">Loading…</p>}
                {loaded && shown.length === 0 && (
                    <p className="p-4 text-sm text-gray-500">
                        {search ? 'No number matches the search.' : filter === 'opt_out' ? 'No one has asked to stop yet.' : 'No numbers here.'}
                    </p>
                )}
                {shown.map((item) => (
                    <div key={item.phone} className="flex items-center gap-3 p-3 flex-wrap">
                        <div className="flex-1 min-w-[12rem]">
                            <p className="text-sm font-semibold text-gray-800">
                                {item.name && item.name !== 'Unknown' ? item.name : <span className="tabular-nums">+{item.phone}</span>}
                                {item.name && item.name !== 'Unknown' && <span className="ml-2 text-xs font-normal text-gray-400 tabular-nums">+{item.phone}</span>}
                            </p>
                            <p className="text-[11px] text-gray-500 truncate">
                                {item.note ? `“${item.note}” · ` : ''}{fmtDate(item.updated_at)}
                            </p>
                        </div>
                        <span title={REASON[item.reason].hint} className={`px-2 py-0.5 rounded-full border text-[11px] font-bold ${REASON[item.reason].badge}`}>
                            {REASON[item.reason].label}
                        </span>
                        {canManage && (
                            <button
                                onClick={() => remove(item)}
                                disabled={busy}
                                aria-label={`Remove ${item.phone} from the blocklist`}
                                className="p-2 rounded-lg text-gray-400 hover:text-rose-600 hover:bg-rose-50 disabled:opacity-50"
                            >
                                <Trash2 size={16} />
                            </button>
                        )}
                    </div>
                ))}
            </div>
            {items.length >= 1000 && <p className="text-[11px] text-gray-400">Showing the newest 1,000 (search looks only within these).</p>}
        </section>
    );
};

export default SendBlocklistSettings;
