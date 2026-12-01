import { AppTab } from './types';

/**
 * Which sidebar sections a user may see (any one permission is enough). Mirrors the backend
 * route rules in backend/core/auth/route-permissions.js, which still enforce access: hiding a
 * section only keeps staff away from screens that would answer 403.
 *
 * Role summary (backend/core/auth/permissions.js):
 *   operator   -> Dashboard, Extensions, Fish Market, OMS, Contacts, Templates, History, Messages, Settings
 *   accountant -> Dashboard, Extensions, Fish Market, OMS, Contacts, Purchases, Suppliers, Finance
 */
export const TAB_PERMISSIONS: Record<AppTab, string[] | 'superadmin'> = {
    [AppTab.DASHBOARD]: ['dashboard.view'],
    [AppTab.PLUGINS]: ['plugins.view'],
    [AppTab.FISH_BUSINESS]: ['orders.create', 'ledger.view'],
    [AppTab.OMS]: ['orders.view'],
    [AppTab.CONNECT]: ['whatsapp.manage'],
    [AppTab.CONTACTS]: ['contacts.view'],
    [AppTab.CAMPAIGN]: ['campaign.view'],
    [AppTab.TEMPLATES]: ['templates.view'],
    [AppTab.HISTORY]: ['campaign.view', 'chat.view'],
    [AppTab.MESSAGES]: ['chat.view'],
    [AppTab.ANALYTICS]: ['campaign.view'],
    [AppTab.AIBRAIN]: ['ai.brain'],
    [AppTab.INTELLIGENCE]: ['ai.brain'],
    [AppTab.AI_FAILOVER]: ['ai.config'],
    [AppTab.PURCHASES]: ['purchases.manage'],
    [AppTab.SUPPLIERS]: ['suppliers.manage'],
    [AppTab.FINANCE]: ['finance.view'],
    [AppTab.SUPERADMIN]: 'superadmin',
    [AppTab.SETTINGS]: ['settings.view'],
};

export const canSeeTab = (tab: AppTab, can: (permission: string) => boolean, role?: string): boolean => {
    const rule = TAB_PERMISSIONS[tab];
    if (!rule) return false;
    if (rule === 'superadmin') return role === 'superadmin';
    return rule.some((p) => can(p));
};
