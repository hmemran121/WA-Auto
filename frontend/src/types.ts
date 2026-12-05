export interface Group {
  id: string;
  name: string;
  description?: string;
  contactCount?: number;
  /** Rule-based (dynamic) group: members come from these rules (see RuleGroupBuilder). */
  rules?: any;
}

export interface Template {
  id: string;
  title: string;
  content: string;
  category: string;
  media_path?: string;
  media_type?: string;
  attachments?: { url: string; type: string; caption?: string; name?: string; phone?: string; lat?: string | number; lng?: string | number }[];
  is_pinned?: boolean;
  usage_count?: number;
  created_at?: string;
}


export interface Contact {
  id: string;
  name: string;
  phone: string;
  lastMessage?: string;
  status: 'active' | 'inactive';
  groupNames?: string;
  tags?: string[];
  engagementScore?: number;
  email?: string;
  address?: string;
  city?: string;
  companyName?: string;
  lastPurchase?: string;
  /** When the contact was first saved (ISO time, from customers.created_at). */
  createdAt?: string;
  /** CRM funnel stage (lead, prospect, customer, vip). */
  lifecycleStage?: string;
  lifetimeValue?: number;
  sentimentScore?: number;
  funnelNotes?: string;
  interest_score?: number;
  price_sensitivity_score?: number;
  loyalty_score?: number;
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

export enum AppTab {
  DASHBOARD = 'dashboard',
  CONNECT = 'connect',
  CONTACTS = 'contacts',
  CAMPAIGN = 'campaign',
  HISTORY = 'history',
  MESSAGES = 'messages',
  TEMPLATES = 'templates',
  ANALYTICS = 'analytics',
  SETTINGS = 'settings',
  AIBRAIN = 'aibrain',
  INTELLIGENCE = 'intelligence',
  AI_FAILOVER = 'ai-failover',
  OMS = 'oms',
  PURCHASES = 'purchases',
  SUPPLIERS = 'suppliers',
  FINANCE = 'finance',
  SUPERADMIN = 'superadmin',
  FISH_BUSINESS = 'fish_business',
  PLUGINS = 'plugins'
}

export interface AuthUser {
  id: string;
  name: string;
  email: string;
  phone?: string;
  role: 'superadmin' | 'manager' | 'operator' | 'accountant';
  tenantId?: string;
  businessName?: string;
  avatarUrl?: string;
  /** Capabilities granted by the backend (core/auth/permissions.js) */
  permissions?: string[];
}

export interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt?: string;
}


export interface AIConfig {
  tone: string;
  language: string;
  purpose: string;
}

export interface ConnectionConfig {
  bridgeUrl: string;
  apiKey: string;
  useExternalBridge: boolean;
}
