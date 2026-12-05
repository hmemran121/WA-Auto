import {
  LayoutDashboard, Store, Fish, PackageCheck, QrCode, Users, Send, FileText, History, MessageSquare, BarChart3,
  BrainCircuit, Zap, ShieldCheck, ShoppingCart, Truck, Wallet, Crown, Settings, type LucideIcon,
} from 'lucide-react';
import { AppTab } from '../../types';

/** Name, icon and one-line purpose of each page (top header title; same names as the sidebar). */
export const TAB_META: Record<AppTab, { label: string; icon: LucideIcon; hint: string }> = {
  [AppTab.DASHBOARD]: { label: 'Dashboard', icon: LayoutDashboard, hint: 'Today at a glance' },
  [AppTab.PLUGINS]: { label: 'Extensions & Store', icon: Store, hint: 'Add features to your workspace' },
  [AppTab.FISH_BUSINESS]: { label: 'Fish Market', icon: Fish, hint: 'Market prices and stock' },
  [AppTab.OMS]: { label: 'Orders', icon: PackageCheck, hint: 'Order management' },
  [AppTab.CONNECT]: { label: 'Connect', icon: QrCode, hint: 'WhatsApp link and health' },
  [AppTab.CONTACTS]: { label: 'Contacts', icon: Users, hint: 'People, groups and segments' },
  [AppTab.CAMPAIGN]: { label: 'Campaigns', icon: Send, hint: 'Bulk and scheduled sending' },
  [AppTab.TEMPLATES]: { label: 'Templates', icon: FileText, hint: 'Reusable messages' },
  [AppTab.HISTORY]: { label: 'History', icon: History, hint: 'Everything that was sent' },
  [AppTab.MESSAGES]: { label: 'Messages', icon: MessageSquare, hint: 'Live chats' },
  [AppTab.ANALYTICS]: { label: 'Analytics', icon: BarChart3, hint: 'Reach, replies and results' },
  [AppTab.AIBRAIN]: { label: 'AI Brain', icon: BrainCircuit, hint: 'Knowledge and AI replies' },
  [AppTab.INTELLIGENCE]: { label: 'Intelligence', icon: Zap, hint: 'Insights and signals' },
  [AppTab.AI_FAILOVER]: { label: 'AI Failover', icon: ShieldCheck, hint: 'AI providers and keys' },
  [AppTab.PURCHASES]: { label: 'Purchases', icon: ShoppingCart, hint: 'Procurement' },
  [AppTab.SUPPLIERS]: { label: 'Suppliers', icon: Truck, hint: 'Vendors and terms' },
  [AppTab.FINANCE]: { label: 'Finance', icon: Wallet, hint: 'Money in and out' },
  [AppTab.SUPERADMIN]: { label: 'Platform Admin', icon: Crown, hint: 'Tenants and platform' },
  [AppTab.SETTINGS]: { label: 'Settings', icon: Settings, hint: 'Workspace preferences' },
};
