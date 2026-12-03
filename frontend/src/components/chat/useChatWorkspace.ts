import { useCallback, useEffect, useRef, useState } from 'react';
import { apiFetch } from '../../services/apiClient';

/** Team inbox state for the chat screen (message-section Phase 2). */

export interface ChatAgent { id: string; name: string; role: string }
export interface ChatNote { id: number; chat_key: string; user_id: string | null; user_name: string | null; body: string; created_at: string }
export interface ChatReminder { chat_key: string; name: string; note: string | null; user_id: string | null }
export type InboxFilter = 'all' | 'unread' | 'mine' | 'unassigned' | 'waiting' | 'groups' | 'snoozed' | `view:${number}`;

const TYPING_SHOW_MS = 6000;

interface Options {
    socket: any;
    selectedKey: string | null;
    /** patch one row of the inbox list (assignment / snooze changes from anyone) */
    patchConversation: (chatKey: string, patch: Record<string, any>) => void;
}

export const useChatWorkspace = ({ socket, selectedKey, patchConversation }: Options) => {
    const [agents, setAgents] = useState<ChatAgent[]>([]);
    const [notes, setNotes] = useState<ChatNote[]>([]);
    const [typing, setTyping] = useState<Record<string, { name: string; at: number }>>({});
    const [reminders, setReminders] = useState<ChatReminder[]>([]);
    const [snoozedKeys, setSnoozedKeys] = useState<Set<string>>(new Set());
    const [transcripts, setTranscripts] = useState<Record<string, string>>({});
    const [summaryStamps, setSummaryStamps] = useState<Record<string, number>>({});
    const selectedRef = useRef<string | null>(selectedKey);
    selectedRef.current = selectedKey;
    const patchRef = useRef(patchConversation);
    patchRef.current = patchConversation;

    // staff list (assignee picker) + chats that are snoozed right now (hidden from "all")
    useEffect(() => {
        apiFetch('/api/chat/agents').then(r => r.json()).then(d => { if (d.success) setAgents(d.agents); }).catch(() => {});
        apiFetch('/api/conversations?filter=snoozed&limit=100').then(r => r.json()).then(d => {
            if (d.success) setSnoozedKeys(new Set(d.conversations.map((c: any) => c.chat_key)));
        }).catch(() => {});
    }, []);

    // notes of the open chat
    useEffect(() => {
        setNotes([]);
        if (!selectedKey) return;
        let gone = false;
        apiFetch(`/api/conversations/${encodeURIComponent(selectedKey)}/notes`).then(r => r.json()).then(d => {
            if (!gone && d.success) setNotes(d.notes);
        }).catch(() => {});
        return () => { gone = true; };
    }, [selectedKey]);

    useEffect(() => {
        if (!socket) return;
        const onUpdated = (u: any) => {
            if (!u || !u.chat_key) return;
            const patch: Record<string, any> = {};
            if ('assigned_to' in u) { patch.assigned_to = u.assigned_to; patch.assignee_name = u.assignee_name; }
            if ('snoozed_until' in u) {
                patch.snoozed_until = u.snoozed_until; patch.snooze_note = u.snooze_note;
                setSnoozedKeys(prev => {
                    const next = new Set(prev);
                    if (u.snoozed_until && new Date(u.snoozed_until).getTime() > Date.now()) next.add(u.chat_key); else next.delete(u.chat_key);
                    return next;
                });
            }
            patchRef.current(u.chat_key, patch);
        };
        const onNote = (n: ChatNote) => {
            if (n && n.chat_key === selectedRef.current) setNotes(prev => prev.some(x => x.id === n.id) ? prev : [...prev, n]);
        };
        const onNoteDeleted = (d: { id: number }) => setNotes(prev => prev.filter(n => n.id !== d.id));
        const onTyping = (t: { chatKey: string; userId: string; name: string }) => {
            if (!t || !t.chatKey) return;
            setTyping(prev => ({ ...prev, [t.chatKey]: { name: t.name, at: Date.now() } }));
        };
        const onReminder = (r: ChatReminder) => { if (r && r.chat_key) setReminders(prev => [...prev.filter(x => x.chat_key !== r.chat_key), r]); };
        const onTranscribed = (t: { id: number; transcript: string }) => {
            if (t && t.id) setTranscripts(prev => ({ ...prev, [String(t.id)]: t.transcript }));
        };
        // A photo described for the AI auto-reply: same per-message map (a message is a photo or a voice note)
        const onImageDescribed = (d: { id: number; description: string }) => {
            if (d && d.id) setTranscripts(prev => ({ ...prev, [String(d.id)]: d.description }));
        };
        socket.on('message_image_described', onImageDescribed);
        socket.on('conversation_updated', onUpdated);
        socket.on('chat_note_added', onNote);
        socket.on('chat_note_deleted', onNoteDeleted);
        socket.on('agent_typing', onTyping);
        socket.on('chat_reminder_due', onReminder);
        socket.on('message_transcribed', onTranscribed);
        const onSummary = (d: { chat_key: string }) => { if (d && d.chat_key) setSummaryStamps(prev => ({ ...prev, [d.chat_key]: Date.now() })); };
        socket.on('conversation_summary_updated', onSummary);
        return () => {
            socket.off('conversation_updated', onUpdated);
            socket.off('chat_note_added', onNote);
            socket.off('chat_note_deleted', onNoteDeleted);
            socket.off('agent_typing', onTyping);
            socket.off('chat_reminder_due', onReminder);
            socket.off('message_transcribed', onTranscribed);
            socket.off('message_image_described', onImageDescribed);
            socket.off('conversation_summary_updated', onSummary);
        };
    }, [socket]);

    // typing indicators fade out
    useEffect(() => {
        const t = setInterval(() => {
            setTyping(prev => {
                const now = Date.now();
                const keys = Object.keys(prev).filter(k => now - prev[k].at < TYPING_SHOW_MS);
                if (keys.length === Object.keys(prev).length) return prev;
                const next: Record<string, { name: string; at: number }> = {};
                keys.forEach(k => { next[k] = prev[k]; });
                return next;
            });
        }, 1500);
        return () => clearInterval(t);
    }, []);

    // tell other staff we are typing (at most every 3 s)
    const lastTypingSent = useRef(0);
    const notifyTyping = useCallback(() => {
        if (!socket || !selectedRef.current) return;
        const now = Date.now();
        if (now - lastTypingSent.current < 3000) return;
        lastTypingSent.current = now;
        socket.emit('chat-typing', { chatKey: selectedRef.current });
    }, [socket]);

    const call = async (url: string, method: string, body?: any) => {
        const res = await apiFetch(url, { method, body: body === undefined ? undefined : JSON.stringify(body) });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data.success) throw new Error(data.error || `Request failed (${res.status})`);
        return data;
    };

    const assign = useCallback(async (chatKey: string, userId: string | null) => {
        const d = await call(`/api/conversations/${encodeURIComponent(chatKey)}/assign`, 'PUT', { userId });
        patchRef.current(chatKey, { assigned_to: d.assigned_to, assignee_name: d.assignee_name });
        return d;
    }, []);

    const snooze = useCallback(async (chatKey: string, until: string | null, note?: string) => {
        const d = await call(`/api/conversations/${encodeURIComponent(chatKey)}/snooze`, 'PUT', { until, note });
        patchRef.current(chatKey, { snoozed_until: d.snoozed_until, snooze_note: d.snooze_note });
        setSnoozedKeys(prev => {
            const next = new Set(prev);
            if (d.snoozed_until) next.add(chatKey); else next.delete(chatKey);
            return next;
        });
        return d;
    }, []);

    const addNote = useCallback(async (chatKey: string, body: string) => {
        const d = await call(`/api/conversations/${encodeURIComponent(chatKey)}/notes`, 'POST', { body });
        if (chatKey === selectedRef.current) setNotes(prev => prev.some(x => x.id === d.note.id) ? prev : [...prev, d.note]);
        return d.note as ChatNote;
    }, []);

    const deleteNote = useCallback(async (id: number) => {
        await call(`/api/chat-notes/${id}`, 'DELETE');
        setNotes(prev => prev.filter(n => n.id !== id));
    }, []);

    const dismissReminder = useCallback((chatKey: string) => setReminders(prev => prev.filter(r => r.chat_key !== chatKey)), []);

    return {
        agents, notes, typing, reminders, snoozedKeys, transcripts, setTranscripts, summaryStamps,
        notifyTyping, assign, snooze, addNote, deleteNote, dismissReminder,
    };
};

/** POST helper for the chat AI endpoints (Phase 3). */
export const chatAiCall = async (url: string, body: any = {}) => {
    const res = await apiFetch(url, { method: 'POST', body: JSON.stringify(body) });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data.success) throw new Error(data.error || `Request failed (${res.status})`);
    return data;
};
