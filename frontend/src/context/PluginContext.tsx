import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { apiFetch } from '../services/apiClient';
import { useAuth } from './AuthContext';

export interface PluginMetadata {
  id: string;
  name: string;
  tagline: string;
  description: string;
  category: string;
  icon: string;
  version: string;
  author: string;
  isCore: boolean;
  status: 'active' | 'available' | 'coming_soon';
  badge: 'PRO' | 'ENTERPRISE' | 'BETA';
  isEnabled: boolean;
  menuItem?: {
    id: string;
    path: string;
    label: string;
    icon: string;
    badge?: string;
  };
  tags: string[];
  features: string[];
  pricing: {
    tier: string;
    model: string;
  };
  activatedAt?: string;
}

interface PluginContextType {
  plugins: PluginMetadata[];
  activePlugins: PluginMetadata[];
  isLoading: boolean;
  error: string | null;
  refreshPlugins: () => Promise<void>;
  togglePlugin: (pluginId: string, isEnabled: boolean) => Promise<boolean>;
  isPluginActive: (pluginId: string) => boolean;
}

const INITIAL_PLUGINS_FALLBACK: PluginMetadata[] = [
  {
    id: 'fish-business',
    name: 'Fish Market Pro',
    tagline: 'Wholesale & Retail Fish Commerce, Cutting Loss Engine & Spintax Broadcaster',
    description: 'Complete vertical command center for wholesale and retail seafood merchants. Features dynamic live fish inventory, 5-tier dressing loss & cutting calculator (whole, gutted, steaks, fillet), WhatsApp daily rate broadcaster with Anti-Ban Spintax, and unified Customer Due Ledger.',
    category: 'Specialized Verticals',
    icon: 'Fish',
    version: '1.0.0',
    author: 'WA-Auto Enterprise',
    isCore: false,
    status: 'available',
    badge: 'PRO',
    isEnabled: true,
    menuItem: { id: 'fish-business', path: 'fish-market', label: 'Fish Market', icon: 'Fish', badge: 'OMS' },
    tags: ['Fish', 'Seafood', 'Cutting Loss', 'Spintax', 'Daily Rates', 'Due Ledger'],
    features: [
      'Live Dynamic Catalog with Whole / Cutting Stock sync',
      'Automated 0% - 35% Dressing Loss & Packaging Net Calculation',
      'WhatsApp Anti-ban Daily Rate Broadcast Template generator',
      'Customer Due Ledger with one-click payment recovery reminder'
    ],
    pricing: { tier: 'Pro', model: 'Included in Pro Plan' }
  },
  {
    id: 'apparel-matrix',
    name: 'Fashion & Apparel Matrix',
    tagline: 'Multi-Size Grids, Color Swatch Matrix & SKU Inventory Synchronizer',
    description: 'Engineered for fashion boutiques, footwear brands, and garment wholesalers. Dynamically handles multi-dimensional size/color grids, barcode SKU generation, seasonal catalog broadcasts, and WhatsApp order reservation.',
    category: 'Retail & Commerce',
    icon: 'Shirt',
    version: '0.9.0-beta',
    author: 'WA-Auto Enterprise',
    isCore: false,
    status: 'coming_soon',
    badge: 'BETA',
    isEnabled: false,
    menuItem: { id: 'apparel-matrix', path: 'apparel-matrix', label: 'Apparel Matrix', icon: 'Shirt', badge: 'GRID' },
    tags: ['Fashion', 'Clothing', 'Variants', 'Size Grid', 'Color Swatches', 'SKU'],
    features: [
      'Dynamic Size x Color Variant Matrix (S, M, L, XL / Colors)',
      'Low-stock alerts per SKU with WhatsApp merchant notifications',
      'Lookbook & seasonal collection automated photo carousel broadcaster'
    ],
    pricing: { tier: 'Enterprise', model: 'Add-on ($15/mo)' }
  },
  {
    id: 'pharmacy-care',
    name: 'PharmaCare & Batch Expiry',
    tagline: 'Medicine Expiry Tracker, Batch OMS & Automated Patient Refill Reminders',
    description: 'Comprehensive vertical solution for retail pharmacies, medicine distributors, and diagnostic clinics. Tracks batch numbers, shelf expiration countdowns, and triggers timely WhatsApp refill reminders for chronic patient prescriptions.',
    category: 'Healthcare & Pharmacy',
    icon: 'Pill',
    version: '0.8.5-beta',
    author: 'WA-Auto Enterprise',
    isCore: false,
    status: 'coming_soon',
    badge: 'ENTERPRISE',
    isEnabled: false,
    menuItem: { id: 'pharmacy-care', path: 'pharmacy-care', label: 'PharmaCare', icon: 'Pill', badge: 'RX' },
    tags: ['Healthcare', 'Pharmacy', 'Medicine', 'Batch Expiry', 'Prescription', 'Refills'],
    features: [
      'Batch-level inventory tracking with 30/60/90-day expiry radar',
      'Automated WhatsApp prescription refill ping based on dosage days',
      'Generic name substitute finder during customer chat'
    ],
    pricing: { tier: 'Enterprise', model: 'Add-on ($20/mo)' }
  },
  {
    id: 'kitchen-bot',
    name: 'Cloud Kitchen & Table Bot',
    tagline: 'QR Table Ordering, Live Food Prep Tracker & Kitchen Display Dispatch',
    description: 'Complete restaurant and cloud kitchen extension. Empowers dining establishments to accept WhatsApp table orders, broadcast daily lunch/dinner specials, update patrons on cooking status, and coordinate rider deliveries.',
    category: 'Food & Beverage',
    icon: 'UtensilsCrossed',
    version: '0.8.0-beta',
    author: 'WA-Auto Enterprise',
    isCore: false,
    status: 'coming_soon',
    badge: 'PRO',
    isEnabled: false,
    menuItem: { id: 'kitchen-bot', path: 'kitchen-bot', label: 'Cloud Kitchen', icon: 'UtensilsCrossed', badge: 'BOT' },
    tags: ['Restaurant', 'Food', 'QR Ordering', 'Kitchen Display', 'Delivery'],
    features: [
      'Interactive WhatsApp Menu card with instant add-to-cart',
      'Live kitchen order dispatch with preparation milestone alerts',
      'Automated customer feedback collection & loyalty point rewards'
    ],
    pricing: { tier: 'Pro', model: 'Included in Pro Plan' }
  },
  {
    id: 'realty-crm',
    name: 'Real Estate LeadFlow CRM',
    tagline: 'Property Catalog, WhatsApp Site Visit Booking & Drip Nurturing',
    description: 'Purpose-built for real estate brokers, developers, and asset managers. Broadcasts verified property listings, captures buyer budget criteria, schedules property viewings, and manages client follow-up sequences automatically.',
    category: 'Real Estate & Assets',
    icon: 'Building2',
    version: '0.7.5-beta',
    author: 'WA-Auto Enterprise',
    isCore: false,
    status: 'coming_soon',
    badge: 'ENTERPRISE',
    isEnabled: false,
    menuItem: { id: 'realty-crm', path: 'realty-crm', label: 'LeadFlow CRM', icon: 'Building2', badge: 'LEADS' },
    tags: ['Real Estate', 'Properties', 'Site Visits', 'Brochures', 'Leads'],
    features: [
      'Automated PDF brochure & virtual video tour delivery via WhatsApp',
      'Site visit calendar synchronization with automatic customer reminders',
      'Buyer lead scoring and automated pipeline progression'
    ],
    pricing: { tier: 'Enterprise', model: 'Add-on ($25/mo)' }
  }
];

const PluginContext = createContext<PluginContextType | undefined>(undefined);

export const PluginProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [plugins, setPlugins] = useState<PluginMetadata[]>(INITIAL_PLUGINS_FALLBACK);
  const [isLoading, setIsLoading] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);

  const refreshPlugins = useCallback(async () => {
    try {
      setError(null);
      const res = await apiFetch('/api/v1/plugins');
      const data = await res.json();
      if (data && Array.isArray(data.plugins) && data.plugins.length > 0) {
        setPlugins(data.plugins);
      }
    } catch (err: any) {
      console.warn('[PluginContext] Could not load plugins from server, using fallback:', err.message);
      setError(err.message);
    } finally {
      setIsLoading(false);
    }
  }, []);

  // Load (and reload) plugins for the signed-in user only: before login the API answers 401.
  const { user } = useAuth();
  const userId = user?.id;
  useEffect(() => {
    if (userId) refreshPlugins();
  }, [refreshPlugins, userId]);

  const activePlugins = plugins.filter(p => p.isEnabled);

  const isPluginActive = useCallback((pluginId: string) => {
    return plugins.some(p => p.id === pluginId && p.isEnabled);
  }, [plugins]);

  const togglePlugin = async (pluginId: string, isEnabled: boolean): Promise<boolean> => {
    // 1. Optimistic UI update
    setPlugins(prev => prev.map(p => {
      if (p.id === pluginId) {
        return { ...p, isEnabled };
      }
      return p;
    }));

    try {
      const res = await apiFetch(`/api/v1/plugins/${pluginId}/toggle`, {
        method: 'POST',
        body: JSON.stringify({ isEnabled })
      });
      const data = await res.json();

      if (!data || !data.success) {
        throw new Error((data && data.error) || 'Failed to toggle extension state');
      }

      // Re-sync to ensure exact server state
      await refreshPlugins();
      return true;
    } catch (err: any) {
      console.error('[PluginContext] Toggle failed, rolling back:', err);
      // Rollback on failure
      setPlugins(prev => prev.map(p => {
        if (p.id === pluginId) {
          return { ...p, isEnabled: !isEnabled };
        }
        return p;
      }));
      return false;
    }
  };

  return (
    <PluginContext.Provider
      value={{
        plugins,
        activePlugins,
        isLoading,
        error,
        refreshPlugins,
        togglePlugin,
        isPluginActive
      }}
    >
      {children}
    </PluginContext.Provider>
  );
};

export const usePlugins = (): PluginContextType => {
  const context = useContext(PluginContext);
  if (!context) {
    throw new Error('usePlugins must be used within a PluginProvider');
  }
  return context;
};
