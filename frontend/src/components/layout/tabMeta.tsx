import {
  LayoutDashboard, Store, Fish, PackageCheck, QrCode, Users, Send, FileText, History, MessageSquare, BarChart3,
  BrainCircuit, Zap, ShieldCheck, ShoppingCart, Truck, Wallet, Crown, Settings, type LucideIcon,
} from 'lucide-react';
import { AppTab } from '../../types';
import { TAB_TEXT } from '../../i18n/strings';

const ICONS: Record<AppTab, LucideIcon> = {
  [AppTab.DASHBOARD]: LayoutDashboard,
  [AppTab.PLUGINS]: Store,
  [AppTab.FISH_BUSINESS]: Fish,
  [AppTab.OMS]: PackageCheck,
  [AppTab.CONNECT]: QrCode,
  [AppTab.CONTACTS]: Users,
  [AppTab.CAMPAIGN]: Send,
  [AppTab.TEMPLATES]: FileText,
  [AppTab.HISTORY]: History,
  [AppTab.MESSAGES]: MessageSquare,
  [AppTab.ANALYTICS]: BarChart3,
  [AppTab.AIBRAIN]: BrainCircuit,
  [AppTab.INTELLIGENCE]: Zap,
  [AppTab.AI_FAILOVER]: ShieldCheck,
  [AppTab.PURCHASES]: ShoppingCart,
  [AppTab.SUPPLIERS]: Truck,
  [AppTab.FINANCE]: Wallet,
  [AppTab.SUPERADMIN]: Crown,
  [AppTab.SETTINGS]: Settings,
};

/**
 * Icon and English name / purpose of each page (same names as the sidebar). The text lives in
 * i18n/strings.ts (TAB_TEXT, English + Bangla); translated text comes from useT().tab(tab).
 */
export const TAB_META = Object.fromEntries(
  (Object.keys(ICONS) as AppTab[]).map((tab) => [tab, { icon: ICONS[tab], label: TAB_TEXT[tab].en[0], hint: TAB_TEXT[tab].en[1] }]),
) as Record<AppTab, { label: string; icon: LucideIcon; hint: string }>;
