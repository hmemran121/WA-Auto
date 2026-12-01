import React, { useCallback, useEffect, useState } from 'react';
import { Users, Radio, Megaphone, CircleDot, RefreshCw, Image as ImageIcon } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';
import { useAuth } from '../../context/AuthContext';

type GroupMode = 'off' | 'selected' | 'all';
interface Policy { groups: GroupMode; status: boolean; channels: boolean; broadcast: boolean }
interface Source {
    jid: string;
    chat_key: string;
    kind: 'group' | 'channel' | 'broadcast' | 'status';
    name: string | null;
    enabled: boolean;
    download_media: boolean;
    message_count: number;
}

const Toggle: React.FC<{ on: boolean; disabled?: boolean; onChange: (v: boolean) => void; label: string }> = ({ on, disabled, onChange, label }) => (
    <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-label={label}
        disabled={disabled}
        onClick={() => onChange(!on)}
        className={`relative w-11 h-6 rounded-full transition-colors shrink-0 ${on ? 'bg-wa-teal' : 'bg-gray-300'} ${disabled ? 'opacity-50 cursor-not-allowed' : ''}`}
    >
        <span className={`absolute top-0.5 left-0.5 w-5 h-5 bg-white rounded-full shadow transition-transform ${on ? 'translate-x-5' : ''}`} />
    </button>
);

/**
 * Settings > WhatsApp sources: which groups / status / channels / broadcast lists the app listens to.
 * Groups: off, only the ones switched on below, or all. New groups start switched OFF. The AI never
 * replies in groups; staff can reply in groups that are on. Media per group (default off).
 */
const WhatsAppSourcesSettings: React.FC = () => {
    const { can } = useAuth();
    const canManage = can('settings.manage');
    const [policy, setPolicy] = useState<Policy | null>(null);
    const [sources, setSources] = useState<Source[]>([]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);

    const load = useCallback(async () => {
        try {
            const res = await apiFetch('/api/wa-sources');
            const data = await res.json();
            if (data.success) { setPolicy(data.policy); setSources(data.sources); setError(null); }
            else setError(data.error || 'Could not load WhatsApp sources');
        } catch (e: any) { setError(e.message); }
    }, []);

    useEffect(() => { load(); }, [load]);

    const savePolicy = async (patch: Partial<Policy>) => {
        if (!canManage) return;
        setBusy(true);
        try {
            const res = await apiFetch('/api/wa-sources/policy', { method: 'PUT', body: JSON.stringify(patch) });
            const data = await res.json();
            if (data.success) setPolicy(data.policy); else setError(data.error);
        } finally { setBusy(false); }
    };

    const saveSource = async (jid: string, patch: { enabled?: boolean; download_media?: boolean }) => {
        if (!canManage) return;
        setSources((prev) => prev.map((s) => (s.jid === jid ? { ...s, ...patch } : s)));
        const res = await apiFetch(`/api/wa-sources/${encodeURIComponent(jid)}`, { method: 'PATCH', body: JSON.stringify(patch) });
        const data = await res.json();
        if (!data.success) { setError(data.error); load(); }
    };

    const refresh = async () => {
        setBusy(true);
        try {
            const res = await apiFetch('/api/wa-sources/refresh', { method: 'POST', body: JSON.stringify({}) });
            const data = await res.json();
            if (data.success) { setSources(data.sources); setError(null); } else setError(data.error);
        } finally { setBusy(false); }
    };

    if (!policy) {
        return <section className="bg-white rounded-3xl border border-gray-100 p-6 text-sm text-gray-500">{error || 'Loading WhatsApp sources…'}</section>;
    }

    const groups = sources.filter((s) => s.kind === 'group');
    const channels = sources.filter((s) => s.kind === 'channel');
    const modes: { id: GroupMode; label: string; hint: string }[] = [
        { id: 'off', label: 'Off', hint: 'Ignore every group' },
        { id: 'selected', label: 'Selected only', hint: 'Only groups switched on below' },
        { id: 'all', label: 'All groups', hint: 'Every group the number is in' },
    ];

    return (
        <section className="bg-white rounded-3xl border border-gray-100 shadow-sm p-6 space-y-6">
            <div className="flex items-start justify-between gap-4 flex-wrap">
                <div>
                    <h2 className="font-black text-gray-900 text-2xl uppercase tracking-tighter">WhatsApp Sources</h2>
                    <p className="text-sm text-gray-500 mt-1 max-w-2xl">
                        Which groups, status updates, channels and broadcast lists the inbox keeps. Direct customer chats are always on.
                        Groups are never saved as customers and the AI never replies in a group; staff can reply in groups that are on.
                    </p>
                </div>
                <button
                    onClick={refresh}
                    disabled={busy || !canManage}
                    className="flex items-center gap-2 px-4 py-2 rounded-xl bg-gray-900 text-white text-xs font-bold disabled:opacity-50"
                >
                    <RefreshCw size={14} className={busy ? 'animate-spin' : ''} /> Refresh from WhatsApp
                </button>
            </div>
            {error && <p className="text-sm text-rose-600">{error}</p>}
            {!canManage && <p className="text-xs text-gray-400">Only managers can change these settings.</p>}

            <div>
                <h3 className="flex items-center gap-2 font-bold text-gray-800 mb-3"><Users size={16} /> Groups</h3>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-2 mb-4">
                    {modes.map((m) => (
                        <button
                            key={m.id}
                            disabled={!canManage || busy}
                            onClick={() => savePolicy({ groups: m.id })}
                            className={`text-left p-3 rounded-2xl border transition-all ${policy.groups === m.id ? 'border-wa-teal bg-wa-teal/5' : 'border-gray-200 hover:border-gray-300'} disabled:cursor-not-allowed`}
                        >
                            <span className="block text-sm font-bold text-gray-800">{m.label}</span>
                            <span className="block text-[11px] text-gray-500">{m.hint}</span>
                        </button>
                    ))}
                </div>

                {policy.groups !== 'off' && (
                    <div className="divide-y divide-gray-100 border border-gray-100 rounded-2xl">
                        {groups.length === 0 && (
                            <p className="p-4 text-sm text-gray-500">No groups yet. Connect WhatsApp and press “Refresh from WhatsApp”.</p>
                        )}
                        {groups.map((g) => {
                            const listening = policy.groups === 'all' || g.enabled;
                            return (
                                <div key={g.jid} className="flex items-center gap-3 p-3 flex-wrap">
                                    <div className="flex-1 min-w-[12rem]">
                                        <p className="text-sm font-semibold text-gray-800">{g.name || g.chat_key}</p>
                                        <p className="text-[11px] text-gray-400">{g.message_count} saved message(s){policy.groups === 'all' ? ' · on (all groups mode)' : ''}</p>
                                    </div>
                                    {policy.groups === 'selected' && (
                                        <label className="flex items-center gap-2 text-xs text-gray-600">
                                            Listen <Toggle label={`Listen to ${g.name || g.chat_key}`} on={g.enabled} disabled={!canManage} onChange={(v) => saveSource(g.jid, { enabled: v })} />
                                        </label>
                                    )}
                                    <label className="flex items-center gap-2 text-xs text-gray-600">
                                        <ImageIcon size={14} /> Media
                                        <Toggle label={`Download media of ${g.name || g.chat_key}`} on={g.download_media} disabled={!canManage || !listening} onChange={(v) => saveSource(g.jid, { download_media: v })} />
                                    </label>
                                </div>
                            );
                        })}
                    </div>
                )}
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                {([
                    { key: 'status', label: 'Status updates', icon: <CircleDot size={16} />, hint: 'Customers’ status posts (text only)' },
                    { key: 'channels', label: `Channels${channels.length ? ` (${channels.length})` : ''}`, icon: <Radio size={16} />, hint: 'WhatsApp channels you follow' },
                    { key: 'broadcast', label: 'Broadcast lists', icon: <Megaphone size={16} />, hint: 'Messages sent to broadcast lists' },
                ] as const).map((item) => (
                    <div key={item.key} className="flex items-center justify-between gap-3 p-4 rounded-2xl border border-gray-100">
                        <div>
                            <p className="flex items-center gap-2 text-sm font-bold text-gray-800">{item.icon} {item.label}</p>
                            <p className="text-[11px] text-gray-500">{item.hint}</p>
                        </div>
                        <Toggle label={item.label} on={policy[item.key]} disabled={!canManage || busy} onChange={(v) => savePolicy({ [item.key]: v } as Partial<Policy>)} />
                    </div>
                ))}
            </div>
        </section>
    );
};

export default WhatsAppSourcesSettings;
