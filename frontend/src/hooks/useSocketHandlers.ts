import React, { useEffect } from 'react';
import { Socket } from 'socket.io-client';
import { MessageLog, Contact, ScheduledCampaign } from '../components/campaign/types';
import { apiFetch } from '../services/apiClient';

interface SocketHandlersProps {
    socket: Socket | null;
    contacts: Contact[];
    setMessageLogs: React.Dispatch<React.SetStateAction<MessageLog[]>>;
    setContacts: React.Dispatch<React.SetStateAction<Contact[]>>;
    setScheduledCampaigns: React.Dispatch<React.SetStateAction<ScheduledCampaign[]>>;
    setProcessState: (updater: (prev: any) => any) => void;
    setIsConnected: (connected: boolean) => void;
    fetchScheduled: () => Promise<void>;
    onNewIncomingMessage?: (msg: { name: string; number: string; text: string }) => void;
}

export const useSocketHandlers = ({
    socket,
    contacts,
    setMessageLogs,
    setContacts,
    setScheduledCampaigns,
    setProcessState,
    setIsConnected,
    fetchScheduled,
    onNewIncomingMessage
}: SocketHandlersProps) => {
    useEffect(() => {
        if (socket) {
            // ... (message handlers)

            socket.on('scheduled_campaigns_changed', () => {
                fetchScheduled();
            });
            // Keep status update for progress tracking if needed, but remove old status only logic
            socket.on('scheduled_campaign_update', (data: { id: number; status: string; sent_count?: number; fail_count?: number }) => {
                setScheduledCampaigns(prev =>
                    prev.map(c =>
                        c.id === data.id
                            ? {
                                ...c,
                                status: data.status as ScheduledCampaign['status'],
                                sent_count: data.sent_count ?? c.sent_count,
                                fail_count: data.fail_count ?? c.fail_count
                            }
                            : c
                    )
                );
            });
            socket.on('message-sent', (data: any) => {
                setMessageLogs(prev => {
                    const wId = data.whatsappId || data.whatsapp_id;
                    const idStr = data.id ? data.id.toString() : null;
                    const phone = data.to;
                    const content = data.text;
                    const ts = new Date(data.timestamp || Date.now()).getTime();

                    // Our own pending bubble (same correlation id): replace it in place
                    const pendingIdx = data.correlationId
                        ? prev.findIndex(log => log.correlationId === data.correlationId && String(log.id).startsWith('tmp_'))
                        : -1;
                    if (pendingIdx !== -1) {
                        const alreadyThere = prev.some((log, i) => i !== pendingIdx && ((idStr && String(log.id) === idStr) || (wId && log.whatsappId === wId)));
                        if (alreadyThere) return prev.filter((_, i) => i !== pendingIdx);
                        const next = [...prev];
                        next[pendingIdx] = {
                            ...prev[pendingIdx],
                            id: idStr || prev[pendingIdx].id,
                            whatsappId: wId || prev[pendingIdx].whatsappId,
                            timestamp: data.timestamp || prev[pendingIdx].timestamp,
                            status: 'sent',
                            ack: Math.max(1, prev[pendingIdx].ack || 0),
                            sendError: undefined,
                            mediaPath: data.media_path || prev[pendingIdx].mediaPath,
                            mediaType: data.media_type || prev[pendingIdx].mediaType,
                        };
                        return next;
                    }

                    const isDuplicate = prev.some(log => {
                        if (idStr && log.id.toString() === idStr) return true;
                        if (wId && log.whatsappId && log.whatsappId === wId) return true;
                        if (log.phone === phone && log.content === content && Math.abs(new Date(log.timestamp).getTime() - ts) < 3000) return true;
                        return false;
                    });
                    if (isDuplicate) return prev;

                    const newLog: MessageLog = {
                        id: idStr || Date.now().toString(),
                        whatsappId: wId,
                        contactId: data.contactId || 'unknown',
                        contactName: data.contactName || data.to,
                        phone: data.to,
                        content: data.text,
                        timestamp: data.timestamp || new Date().toISOString(),
                        status: 'sent',
                        type: 'sent',
                        ack: 1,
                        mediaPath: data.media_path,
                        mediaType: data.media_type,
                        quotedMsg: data.quotedMsg,
                        metadata: data.metadata,
                        chatKind: data.chat_kind,
                        senderName: data.sender_customer_name || data.sender_name || undefined,
                        senderNumber: data.sender_number || undefined
                    };
                    return [newLog, ...prev];
                });
            });

            socket.on('message_reaction_update', (data: any) => {
                const wId = data.whatsappId || data.whatsapp_id;
                setMessageLogs(prev => prev.map(log =>
                    log.whatsappId === wId
                        ? { ...log, reaction: data.reaction }
                        : log
                ));
            });

            socket.on('message_status_update', (data: any) => {
                const wId = data.whatsappId || data.whatsapp_id;
                const tempWId = data.tempWhatsappId;
                const msgDbId = data.id ? String(data.id) : null;
                // stanza id of a full id "fromMe_remote_stanza[_participant]": matches only old rows
                // that were stored with the bare stanza id
                const stanza = wId ? (String(wId).match(/^(?:true|false)_[^_]+_([^_]+)/) || [])[1] : undefined;
                setMessageLogs(prev => prev.map(log => {
                    const matches =
                        (msgDbId && String(log.id) === msgDbId) ||
                        (tempWId && log.whatsappId === tempWId) ||
                        (wId && log.whatsappId === wId) ||
                        (stanza && log.whatsappId === stanza);
                    return matches
                        ? { ...log, whatsappId: wId || log.whatsappId, status: data.status, ack: data.ack }
                        : log;
                }));
            });

            socket.on('new_message', (data: any) => {
                setMessageLogs(prev => {
                    const wId = data.whatsappId || data.whatsapp_id;
                    const idStr = data.id ? data.id.toString() : null;
                    const phone = data.number;
                    const content = data.text;
                    const ts = new Date(data.timestamp || Date.now()).getTime();

                    const isDuplicate = prev.some(log => {
                        if (idStr && log.id.toString() === idStr) return true;
                        if (wId && log.whatsappId && log.whatsappId === wId) return true;
                        // only our own sends can arrive twice without an id (a customer may send "ok" twice)
                        if (data.type === 'sent' && log.type === 'sent' && log.phone === phone && log.content === content && Math.abs(new Date(log.timestamp).getTime() - ts) < 3000) return true;
                        return false;
                    });
                    if (isDuplicate) return prev;

                    const newLog: MessageLog = {
                        id: idStr || Date.now().toString(),
                        whatsappId: wId,
                        contactId: '0',
                        contactName: data.contactName || data.number,
                        phone: data.number,
                        content: data.text,
                        timestamp: data.timestamp || new Date().toISOString(),
                        status: data.status || (data.type === 'sent' ? 'sent' : 'received'),
                        type: data.type as any,
                        mediaPath: data.media_path,
                        mediaType: data.media_type,
                        quotedMsg: data.quotedMsg,
                        metadata: data.metadata,
                        chatKind: data.chat_kind,
                        senderName: data.sender_customer_name || data.sender_name || undefined,
                        senderNumber: data.sender_number || undefined
                    };
                    if (data.type !== 'sent' && onNewIncomingMessage) {
                        onNewIncomingMessage({
                            name: data.contactName || data.number,
                            number: data.number,
                            text: data.text || 'New message received'
                        });
                    }
                    return [newLog, ...prev];
                });
            });

            // A message's file arrived later (re-download): show the player instead of the placeholder
            socket.on('message_media_updated', (data: { id: number; whatsapp_id?: string; media_path: string; media_type?: string }) => {
                setMessageLogs(prev => prev.map(log =>
                    (String(log.id) === String(data.id) || (data.whatsapp_id && log.whatsappId === data.whatsapp_id))
                        ? { ...log, mediaPath: data.media_path, mediaType: data.media_type || log.mediaType }
                        : log
                ));
            });

            socket.on('message_deleted', (data: { id?: string | number | null, whatsappId?: string | null }) => {
                const delId = data && data.id !== null && data.id !== undefined ? String(data.id) : null;
                const delWid = data && data.whatsappId ? data.whatsappId : null;
                if (!delId && !delWid) return;
                setMessageLogs(prev => prev.filter(log =>
                    !((delId && String(log.id) === delId) || (delWid && log.whatsappId === delWid))
                ));
            });

            socket.on('messages_deleted', (data: { ids?: Array<string | number> }) => {
                const ids = new Set((data && Array.isArray(data.ids) ? data.ids : []).map(String));
                if (ids.size === 0) return;
                setMessageLogs(prev => prev.filter(log => !ids.has(String(log.id))));
            });

            // A send failed: the pending bubble turns ❌ (with the reason and a retry button)
            socket.on('message-error', (data: any) => {
                if (!data) return;
                setMessageLogs(prev => {
                    const idx = data.correlationId ? prev.findIndex(log => log.correlationId === data.correlationId) : -1;
                    if (idx !== -1) {
                        const next = [...prev];
                        next[idx] = { ...prev[idx], id: data.id ? String(data.id) : prev[idx].id, status: 'failed', ack: -1, sendError: data.error || 'Send failed' };
                        return next;
                    }
                    // someone else's failed send (stored by the hub): show it too
                    if (data.id && data.to && !prev.some(log => String(log.id) === String(data.id))) {
                        return [{
                            id: String(data.id), contactId: '0', contactName: data.to, phone: data.to, content: data.text || '',
                            timestamp: data.timestamp || new Date().toISOString(), status: 'failed', type: 'sent', ack: -1,
                            sendError: data.error || 'Send failed', correlationId: data.correlationId || undefined,
                        } as MessageLog, ...prev];
                    }
                    return prev;
                });
            });

            // WhatsApp did not confirm in time: never shown as sent
            socket.on('message_send_unconfirmed', (data: any) => {
                if (!data || !data.correlationId) return;
                setMessageLogs(prev => prev.map(log =>
                    log.correlationId === data.correlationId && log.status === 'pending'
                        ? { ...log, status: 'unconfirmed' }
                        : log
                ));
            });

            socket.on('history_loaded', (data: { chatId: string, rawChatId?: string, messages: any[] }) => {
                const cleanChatId = data.chatId?.replace(/\D/g, '') || data.chatId;
                setMessageLogs(prev => {
                    const newMessages = data.messages.map((m: any) => {
                        const mPhone = (m.phone || m.number || cleanChatId || '').replace(/\D/g, '');
                        return {
                            id: m.id?.toString() || Date.now().toString() + Math.random(),
                            whatsappId: m.whatsappId || m.whatsapp_id,
                            contactId: '0',
                            contactName: prev.find(p => p.phone?.replace(/\D/g, '') === cleanChatId)?.contactName || cleanChatId,
                            phone: mPhone || cleanChatId,
                            content: m.text || m.content,
                            timestamp: m.timestamp,
                            status: m.status || 'read',
                            ack: m.ack !== undefined ? m.ack : (m.status === 'read' ? 3 : (m.status === 'delivered' ? 2 : 1)),
                            type: m.type as any,
                            mediaPath: m.media_path || m.mediaPath,
                            mediaType: m.media_type || m.mediaType,
                            quotedMsg: m.quotedMsg || m.quoted_msg_body,
                            metadata: m.metadata,
                            chatKind: m.chat_kind,
                            senderName: m.sender_customer_name || m.sender_name || undefined,
                            senderNumber: m.sender_number || undefined,
                            sendError: m.sendError || undefined
                        };
                    });

                    // Update existing messages if status or ack improved
                    const updatedPrev = prev.map(p => {
                        const match = newMessages.find(nm => 
                            (nm.whatsappId && p.whatsappId && nm.whatsappId === p.whatsappId) ||
                            (nm.id && String(p.id) === String(nm.id))
                        );
                        if (match) {
                            return {
                                ...p,
                                status: match.status || p.status,
                                ack: match.ack !== undefined ? match.ack : p.ack
                            };
                        }
                        return p;
                    });

                    const filteredNew = newMessages.filter(nm => 
                        !updatedPrev.some(p => 
                            (nm.whatsappId && p.whatsappId && nm.whatsappId === p.whatsappId) ||
                            (nm.id && String(p.id) === String(nm.id)) ||
                            (p.phone?.replace(/\D/g, '') === nm.phone?.replace(/\D/g, '') && p.content === nm.content && Math.abs(new Date(p.timestamp).getTime() - new Date(nm.timestamp).getTime()) < 3000)
                        )
                    );

                    return [...updatedPrev, ...filteredNew].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
                });
            });

            socket.on('sync_status', (data: { type: string, success: boolean, count: number }) => {
                if (data.type === 'contacts' && data.success) {
                    apiFetch('/api/customers')
                        .then(res => res.json())
                        .then(contactsData => {
                            setContacts(contactsData.map((c: any) => ({
                                id: c.id.toString(),
                                name: c.name,
                                phone: c.number,
                                status: 'active',
                                groupNames: c.groupNames,
                                tags: c.tags ? JSON.parse(c.tags) : [],
                                engagementScore: c.engagement_score || 0
                            })));
                        });
                }
            });

            // ── Progress dialog (ProcessModal) ─────────────────────────────────────────────────────
            // Lists are capped so a 5,000-recipient campaign does not copy ever-growing arrays on each event.
            const MAX_LINES = 300;
            const clock = () => new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
            const lineId = (p: string) => `${p}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            const capped = <T,>(list: T[]) => (list.length > MAX_LINES ? list.slice(list.length - MAX_LINES) : list);
            /** True when an event belongs to the run the dialog shows (another job's events are ignored). */
            const isSameRun = (prev: any, data: any) => {
                if (!prev || !prev.isOpen) return false;
                if (data.id !== undefined && prev.id !== undefined) return String(data.id) === String(prev.id);
                if (data.campaignId !== undefined && prev.campaignId !== undefined) return String(data.campaignId) === String(prev.campaignId);
                return true;
            };

            socket.on('process_start', (data: any) => {
                setProcessState(() => ({
                    isOpen: true,
                    id: data.id,
                    campaignId: data.campaignId,
                    source: data.source,
                    title: data.title,
                    current: data.current || 0, // a resumed run starts where it stopped
                    total: data.total,
                    sentCount: 0,
                    failCount: 0,
                    recipientCount: 0,
                    messagePreview: data.messageText || data.text,
                    status: 'processing',
                    antiBan: data.antiBan,
                    statusDetail: data.statusDetail || 'active',
                    breakEndsAt: data.breakEndsAt,
                    resumeAt: data.resumeAt,
                    etaAt: data.etaAt || null,
                    speed: 1,
                    executionState: 'running',
                    logs: [{ id: lineId('init'), message: `Starting ${data.title}...`, type: 'info', timestamp: clock() }],
                    recipients: []
                }));
            });

            socket.on('process_update', (data: any) => {
                setProcessState((prev: any) => {
                    if (!isSameRun(prev, data)) return prev;
                    // a recipient was handled when the event names one
                    const handled = !!data.contactName;
                    return {
                        ...prev,
                        current: data.current !== undefined ? data.current : prev.current,
                        sentCount: handled && data.type === 'success' ? (prev.sentCount || 0) + 1 : (prev.sentCount || 0),
                        failCount: handled && data.type === 'error' ? (prev.failCount || 0) + 1 : (prev.failCount || 0),
                        recipientCount: handled ? (prev.recipientCount || 0) + 1 : (prev.recipientCount || 0),
                        antiBan: data.antiBan ? { ...(prev.antiBan || {}), ...data.antiBan } : prev.antiBan,
                        statusDetail: data.statusDetail || prev.statusDetail,
                        executionState: data.statusDetail === 'paused' ? 'paused'
                            : (data.statusDetail && prev.executionState === 'paused' && data.statusDetail !== 'paused') ? 'running' : prev.executionState,
                        breakEndsAt: data.breakEndsAt ?? prev.breakEndsAt,
                        resumeAt: data.resumeAt ?? prev.resumeAt,
                        etaAt: data.etaAt ?? prev.etaAt,
                        queuePosition: data.queuePosition ?? prev.queuePosition,
                        logs: data.message
                            ? capped([...prev.logs, { id: lineId('log'), message: data.message, type: data.type || 'info', timestamp: clock() }])
                            : prev.logs,
                        recipients: handled
                            ? capped([...(prev.recipients || []), { name: data.contactName, phone: data.phone || '', status: data.type || 'info', timestamp: new Date().toISOString() }])
                            : prev.recipients
                    };
                });
            });

            socket.on('process_end', (data: any) => {
                setProcessState((prev: any) => {
                    if (!isSameRun(prev, data)) return prev;
                    return {
                        ...prev,
                        status: data.status === 'completed' ? 'completed' : 'failed',
                        etaAt: null,
                        statusDetail: 'active',
                        sentCount: data.sent !== undefined ? data.sent : prev.sentCount,
                        failCount: data.failed !== undefined ? data.failed : prev.failCount,
                        logs: capped([...prev.logs, {
                            id: lineId('end'),
                            message: data.message || (data.status === 'completed' ? 'Process finished successfully!' : 'Process stopped.'),
                            type: data.status === 'completed' ? 'success' : 'error',
                            timestamp: clock()
                        }])
                    };
                });
            });

            socket.on('execution_state_changed', (data: { campaignId: string | number; state: 'paused' | 'running' | 'cancelled'; reason?: string }) => {
                setProcessState((prev: any) => {
                    if (!prev) return prev;
                    if (String(prev.campaignId) === String(data.campaignId) || String(prev.id) === String(data.campaignId)) {
                        // F7: a pause by the server carries its reason (e.g. WhatsApp not connected): show it and log it
                        const pauseReason = data.state === 'paused' ? (data.reason || null) : null;
                        const logs = pauseReason
                            ? [...(prev.logs || []), { id: lineId('pause'), message: `⏸ ${pauseReason}`, type: 'warning', timestamp: clock() }]
                            : prev.logs;
                        return { ...prev, logs, pauseReason, executionState: data.state, statusDetail: data.state === 'paused' ? 'paused' : (prev.statusDetail === 'paused' ? 'active' : prev.statusDetail) };
                    }
                    return prev;
                });
            });

            socket.on('execution_speed_changed', (data: { campaignId: string | number; speed: number }) => {
                setProcessState((prev: any) => (prev && String(prev.campaignId) === String(data.campaignId) ? { ...prev, speed: data.speed } : prev));
            });

            // After a reload: re-open the dialog for a job that is still running (campaigns too, not only scrapers).
            // The server sends a summary: id, type, current_index, total_count, status, title, message.
            socket.on('active_executions_sync', (data: any[]) => {
                const exe = (data || []).find((e) => e.status === 'running' || e.status === 'paused');
                if (!exe) return;
                const scheduled = exe.type === 'scheduled';
                setProcessState((prev: any) => {
                    if (prev && prev.isOpen && String(prev.id) === String(exe.id)) return prev;
                    return {
                        isOpen: true,
                        id: String(exe.id),
                        campaignId: scheduled ? Number(exe.id) : undefined,
                        source: scheduled ? 'scheduled_campaign' : exe.type,
                        title: exe.title ? (scheduled ? `📅 Scheduled: ${exe.title}` : exe.title) : 'Running job',
                        current: exe.current_index || 0,
                        total: exe.total_count || 0,
                        status: 'processing',
                        statusDetail: exe.status === 'paused' ? 'paused' : (exe.status_detail || 'active'),
                        executionState: exe.status === 'paused' ? 'paused' : 'running',
                        pauseReason: exe.status === 'paused' ? (exe.pause_reason || null) : null, // F7
                        messagePreview: exe.message || undefined,
                        sentCount: 0,
                        failCount: 0,
                        recipientCount: 0,
                        etaAt: null,
                        logs: [{ id: lineId('recovery'), message: `📡 Reconnected to a running job (${exe.current_index || 0}/${exe.total_count || 0}). Counts below start from now.`, type: 'info', timestamp: clock() }],
                        recipients: []
                    };
                });
            });

            socket.on('force_refresh_required', () => {
                window.location.reload();
            });

            return () => {
                socket.off('scheduled_campaigns_changed');
                socket.off('scheduled_campaign_update');
                socket.off('message-sent');
                socket.off('message_reaction_update');
                socket.off('message_status_update');
                socket.off('new_message');
                socket.off('message_media_updated');
                socket.off('message_deleted');
                socket.off('message-error');
                socket.off('messages_deleted');
                socket.off('message_send_unconfirmed');
                socket.off('history_loaded');
                socket.off('sync_status');
                socket.off('process_start');
                socket.off('process_update');
                socket.off('process_end');
                socket.off('execution_state_changed');
                socket.off('execution_speed_changed');
                socket.off('active_executions_sync');
            };
        }
    }, [socket, contacts, setMessageLogs, setContacts, setScheduledCampaigns, setProcessState, fetchScheduled]);
};
