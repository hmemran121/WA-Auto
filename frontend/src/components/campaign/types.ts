
export interface Contact {
    id: string;
    name: string;
    phone: string;
    email?: string;
    address?: string;
    city?: string;
    companyName?: string;
    lastPurchase?: string;
    tags?: string[];
    engagementScore?: number;
}
export interface Group { id: number; name: string; }
export interface TemplateOption {
    id: number;
    title: string;
    content: string;
    created_at: string;
    category?: string;
    media_path?: string;
    media_type?: string;
    attachments?: { url: string; type?: string | null; name?: string | null }[];
}

export interface ScheduledCampaign {
    id: number;
    name: string;
    message: string;
    target_type: 'contact' | 'group';
    target_id: string; // Added target_id
    target_name: string | null;
    scheduled_at: string;
    status: 'pending' | 'running' | 'completed' | 'failed' | 'cancelled' | 'paused';
    total_recipients: number;
    sent_count: number;
    fail_count: number;
    template_id?: number;
    template_title?: string;
    created_at: string;
    is_adjusted?: number;
    original_scheduled_at?: string;
    /** Set while paused: a waiting campaign has status 'paused'; a running one keeps 'running' (F6). */
    paused_at?: string | null;
}

export type StatusFilter = 'not_read' | 'not_delivered' | 'not_replied' | 'all';

// Recipient from send-groups API
export interface SendGroupRecipient { number: string; name: string | null; whatsappId: string; }
export interface SendGroup { sendDate: string; recipients: SendGroupRecipient[]; }
export interface TemplateSendGroup { templateId: number; templateTitle: string; sendGroups: SendGroup[]; }

export interface DeleteCandidate {
    whatsapp_id: string;
    status: string;
    responded: number;
    number: string;
    message_preview: string;
    message_id: number;
    contact_name: string;
    template_title: string;
}

export interface MessageLog {
    id: string;
    whatsappId?: string;
    contactId: string;
    contactName: string;
    phone: string;
    content: string;
    timestamp: string;
    status: 'sent' | 'failed' | 'pending' | 'unconfirmed' | 'received' | 'delivered' | 'read' | 'played';
    type: 'sent' | 'received';
    ack?: number;
    mediaPath?: string;
    mediaType?: string;
    reaction?: string;
    quotedMsg?: string;
    templateId?: string | number;
    metadata?: string;
    /** 'direct' (customer chat) | 'group' | 'status' | 'channel' | 'broadcast' (WhatsApp sources) */
    chatKind?: string;
    /** Group chats: who wrote it (customer name when the number is a known customer) */
    senderName?: string;
    senderNumber?: string;
    /** Dashboard sends: id that ties the pending bubble to the hub's answers */
    correlationId?: string;
    /** Why a send failed (shown with the retry button) */
    sendError?: string;
}

/** Repeat rule of a recurring scheduled campaign (backend: core/messaging/recurrence.js). */
export interface RecurrenceRule {
    freq: 'daily' | 'weekly' | 'monthly';
    interval: number;
    weekdays: number[]; // weekly: 0 = Sunday … 6 = Saturday
    until: string | null; // YYYY-MM-DD
    count: number | null;
}

/** One active campaign in the sending queue (GET /api/campaign-queue, socket campaign_queue_changed). */
export interface QueueFlow {
    key: string;
    campaignId: number | null;
    name: string | null;
    engine: 'instant' | 'scheduled' | null;
    state: 'starting' | 'active' | 'queued' | 'window_wait' | 'quota_wait' | 'paused';
    since: number;
    resumeAt: number | null;
    factor: number;
    holding: boolean;
    position: number;
}
export interface QueueSnapshot { capacity: number; flows: QueueFlow[]; }
