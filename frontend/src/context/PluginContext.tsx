import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { apiFetch } from '../services/apiClient';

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

const PluginContext = createContext<PluginContextType | undefined>(undefined);

export const PluginProvider: React.FC<{ children: React.ReactNode }> = ({ children }) => {
  const [plugins, setPlugins] = useState<PluginMetadata[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);

  const refreshPlugins = useCallback(async () => {
    try {
      setIsLoading(true);
      setError(null);
      const res = await apiFetch('/api/v1/plugins');
      if (res && res.plugins) {
        setPlugins(res.plugins);
      }
    } catch (err: any) {
      console.warn('[PluginContext] Could not load plugins from server, using fallback:', err.message);
      setError(err.message);
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    refreshPlugins();
  }, [refreshPlugins]);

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

      if (!res.success) {
        throw new Error(res.error || 'Failed to toggle extension state');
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
