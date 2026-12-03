import React, { useState, useEffect, useCallback } from 'react';
import { Socket } from 'socket.io-client';
import { getSocket, closeSocket } from '../services/socket';
import { Contact, Group, MessageLog, ScheduledCampaign } from '../components/campaign/types';
import { apiFetch } from '../services/apiClient';
import { useAuth } from '../context/AuthContext';

export interface AppData {
    contacts: Contact[];
    setContacts: React.Dispatch<React.SetStateAction<Contact[]>>;
    groups: Group[];
    setGroups: React.Dispatch<React.SetStateAction<Group[]>>;
    messageLogs: MessageLog[];
    setMessageLogs: React.Dispatch<React.SetStateAction<MessageLog[]>>;
    scheduledCampaigns: ScheduledCampaign[];
    setScheduledCampaigns: React.Dispatch<React.SetStateAction<ScheduledCampaign[]>>;
    isConnected: boolean;
    setIsConnected: React.Dispatch<React.SetStateAction<boolean>>;
    socket: Socket | null;
    selectedChat: string | null;
    setSelectedChat: (chatId: string | null) => void;
    fetchScheduled: () => Promise<void>;
}

export const useAppData = () => {
    const [contacts, setContacts] = useState<Contact[]>([]);
    const [groups, setGroups] = useState<Group[]>([]);
    const [messageLogs, setMessageLogs] = useState<MessageLog[]>([]);
    const [scheduledCampaigns, setScheduledCampaigns] = useState<ScheduledCampaign[]>([]);
    const [isConnected, setIsConnected] = useState(false);
    const [socket, setSocket] = useState<Socket | null>(null);
    const [selectedChat, setSelectedChat] = useState<string | null>(null);
    // Only load what this role may read (avoids 403 noise for e.g. accountants)
    const { can } = useAuth();
    const canCampaigns = can('campaign.view');
    const canChat = can('chat.view');

    const fetchScheduled = useCallback(async () => {
        if (!canCampaigns) return;
        try {
            const res = await apiFetch('/api/campaigns/scheduled');
            const data = await res.json();
            if (data.success) setScheduledCampaigns(data.campaigns);
        } catch (err) {
            console.error('Failed to fetch scheduled campaigns:', err);
        }
    }, [canCampaigns]);

    useEffect(() => {
        const fetchLogs = async () => {
            if (!canChat) return;
            try {
                const response = await apiFetch('/api/messages');
                // 401/403 (e.g. a role without chat access) simply means: no logs to show
                if (!response.ok) return;
                const data = await response.json();
                if (!Array.isArray(data)) return;
                setMessageLogs(data.slice(0, 500).map((m: any) => ({
                    id: m.id.toString(),
                    whatsappId: m.whatsapp_id || m.whatsappId,
                    contactId: '0',
                    contactName: m.contactName || m.number,
                    phone: m.number,
                    content: m.text || m.content,
                    timestamp: m.timestamp,
                    status: m.status as any,
                    type: m.type as any,
                    ack: m.ack !== undefined ? m.ack : (m.status === 'read' ? 3 : (m.status === 'delivered' ? 2 : 1)),
                    mediaPath: m.media_path || m.mediaPath,
                    mediaType: m.media_type || m.mediaType,
                    reaction: m.reaction,
                    quotedMsg: m.quoted_msg_body || m.quotedMsg,
                    metadata: m.metadata,
                    chatKind: m.chat_kind,
                    senderName: m.sender_customer_name || m.sender_name || undefined,
                    senderNumber: m.sender_number || undefined,
                    sendError: m.sendError || undefined
                })));
            } catch (err) {
                console.error('Failed to fetch logs:', err);
            }
        };

        const fetchData = async () => {
            try {
                const [contactsRes, groupsRes] = await Promise.all([
                    apiFetch('/api/customers'),
                    apiFetch('/api/groups')
                ]);
                // A denied/failed request yields an empty list instead of crashing on .map()
                const contactsJson = contactsRes.ok ? await contactsRes.json() : [];
                const groupsJson = groupsRes.ok ? await groupsRes.json() : [];
                const contactsData = Array.isArray(contactsJson) ? contactsJson : [];
                const groupsData = Array.isArray(groupsJson) ? groupsJson : [];

                setContacts(contactsData.map((c: any) => ({
                    id: c.id.toString(),
                    name: c.name,
                    phone: c.number,
                    status: 'active',
                    groupNames: c.groupNames || [],
                    tags: (() => {
                        if (!c.tags) return [];
                        if (Array.isArray(c.tags)) return c.tags; // JSONB column: already an array on PostgreSQL
                        try { return JSON.parse(c.tags); }
                        catch { return typeof c.tags === 'string' ? c.tags.split(',').map((t: string) => t.trim()) : []; }
                    })(),
                    engagementScore: c.engagement_score || 0,
                    city: c.city,
                    companyName: c.company_name || c.companyName,
                    address: c.address,
                    email: c.email,
                    lastPurchase: c.last_purchase || c.lastPurchase
                })));
                setGroups(groupsData.map((g: any) => ({
                    id: g.id.toString(),
                    name: g.name,
                    description: g.description,
                    contactCount: g.contactCount || 0,
                    rules: g.rules || null
                })));
            } catch (err) {
                console.error('Failed to fetch contacts/groups:', err);
            }
        };

        fetchLogs();
        fetchData();
        fetchScheduled();

        const socketInstance = getSocket();
        setSocket(socketInstance);
        // Expose socket for components that need it globally (Legacy support)
        (window as any).socket = socketInstance;

        socketInstance.on('connect', () => {
            console.log('Connected to socket server');
            socketInstance.emit('get_status');
        });

        // Keep the "connected" flag honest: true only while WhatsApp is actually ready. Every
        // other state (a drop, an error, a re-link, a new link) must flip it back to false, or the
        // whole app keeps believing the bridge is live after WhatsApp has gone away.
        socketInstance.on('status_update', (status: any) => {
            if (status.state === 'ready' || status.state === 'authenticated') {
                setIsConnected(true);
            } else if (['qr', 'auth_failure', 'initial', 'error', 'disconnected', 'loading'].includes(status.state)) {
                setIsConnected(false);
            }
        });

        return () => {
            closeSocket();
        };
    }, [fetchScheduled]);

    return {
        contacts, setContacts,
        groups, setGroups,
        messageLogs, setMessageLogs,
        scheduledCampaigns, setScheduledCampaigns,
        fetchScheduled,
        isConnected, setIsConnected,
        socket,
        selectedChat, setSelectedChat
    };
};
