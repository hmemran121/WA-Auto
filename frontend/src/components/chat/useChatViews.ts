import { useCallback, useEffect, useState } from 'react';
import { apiFetch } from '../../services/apiClient';

/** Saved inbox filters (personal + team) and the user's hidden built-in filters. */

export interface ViewRules {
    unread?: boolean;
    waiting?: boolean;
    handover?: boolean;
    aiPaused?: boolean;
    hasDue?: boolean;
    hasOpenOrder?: boolean;
    includeSnoozed?: boolean;
    assignee?: 'me' | 'none' | 'any' | string;
    kinds?: ('direct' | 'group')[];
    tagsAny?: string[];
    activeWithinDays?: number;
    silentForDays?: number;
}

export interface ChatView {
    id: number;
    name: string;
    icon: string | null;
    rules: ViewRules;
    shared: boolean;
    mine: boolean;
}

const call = async (url: string, method: string, body?: any) => {
    const res = await apiFetch(url, { method, body: body === undefined ? undefined : JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
};

export const useChatViews = (socket: any) => {
    const [views, setViews] = useState<ChatView[]>([]);
    const [hiddenBuiltins, setHiddenBuiltins] = useState<string[]>([]);
    const [available, setAvailable] = useState(true);

    const reload = useCallback(() => {
        apiFetch('/api/chat-views').then(async r => {
            const d = await r.json().catch(() => ({}));
            if (r.status === 503) { setAvailable(false); return; } // migration not run yet
            if (d.success) { setViews(d.views); setHiddenBuiltins(d.hiddenBuiltins || []); setAvailable(true); }
        }).catch(() => {});
    }, []);

    useEffect(() => { reload(); }, [reload]);
    useEffect(() => {
        if (!socket) return;
        socket.on('chat_views_changed', reload);
        return () => { socket.off('chat_views_changed', reload); };
    }, [socket, reload]);

    const save = useCallback(async (input: { id?: number; name: string; icon?: string | null; rules: ViewRules; shared?: boolean }) => {
        const d = input.id
            ? await call(`/api/chat-views/${input.id}`, 'PUT', { name: input.name, icon: input.icon, rules: input.rules })
            : await call('/api/chat-views', 'POST', { name: input.name, icon: input.icon, rules: input.rules, shared: !!input.shared });
        reload();
        return d.view as ChatView;
    }, [reload]);

    const remove = useCallback(async (id: number) => { await call(`/api/chat-views/${id}`, 'DELETE'); reload(); }, [reload]);

    const setHidden = useCallback(async (hidden: string[]) => {
        setHiddenBuiltins(hidden);
        try { await call('/api/chat-views-prefs', 'PUT', { hiddenBuiltins: hidden }); } catch { reload(); }
    }, [reload]);

    const preview = useCallback(async (rules: ViewRules) => (await call('/api/chat-views/preview', 'POST', { rules })).count as number, []);

    return { views, hiddenBuiltins, available, reload, save, remove, setHidden, preview };
};

/** Short Bangla description of a rule set (chip tooltip / builder summary). */
export const describeRules = (r: ViewRules, agentName?: (id: string) => string | undefined) => {
    const parts: string[] = [];
    if (r.unread) parts.push('Unread');
    if (r.waiting) parts.push('উত্তর বাকি');
    if (r.assignee === 'me') parts.push('আমার');
    else if (r.assignee === 'none') parts.push('কেউ নেয়নি');
    else if (r.assignee === 'any') parts.push('কারো কাছে আছে');
    else if (r.assignee) parts.push(`👤 ${agentName?.(r.assignee) || 'নির্দিষ্ট স্টাফ'}`);
    if (r.kinds?.length === 1) parts.push(r.kinds[0] === 'group' ? 'গ্রুপ' : 'কাস্টমার');
    if (r.tagsAny?.length) parts.push(r.tagsAny.join(' / '));
    if (r.hasDue) parts.push('বকেয়া আছে');
    if (r.hasOpenOrder) parts.push('খোলা অর্ডার');
    if (r.handover) parts.push('মানুষ চেয়েছে');
    if (r.aiPaused) parts.push('AI বন্ধ');
    if (r.activeWithinDays) parts.push(`${r.activeWithinDays} দিনের মধ্যে কথা`);
    if (r.silentForDays) parts.push(`${r.silentForDays}+ দিন চুপ`);
    if (r.includeSnoozed) parts.push('রিমাইন্ডারসহ');
    return parts.join(' · ');
};
