import React, { useState, useMemo } from 'react';
import { 
  Package, 
  Search, 
  Check, 
  Sparkles, 
  Fish, 
  Shirt, 
  Pill, 
  UtensilsCrossed, 
  Building2, 
  Boxes, 
  Layers, 
  CheckCircle2, 
  Clock, 
  ExternalLink, 
  SlidersHorizontal,
  ArrowRight,
  ShieldCheck,
  Zap,
  Store,
  RefreshCw
} from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { usePlugins, PluginMetadata } from '../context/PluginContext';
import { AppTab } from '../types';

interface PluginsMarketplaceViewProps {
  onNavigateTab?: (tab: AppTab) => void;
}

export const PluginsMarketplaceView: React.FC<PluginsMarketplaceViewProps> = ({ onNavigateTab }) => {
  const { plugins, isLoading, togglePlugin, refreshPlugins } = usePlugins();
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedCategory, setSelectedCategory] = useState<string>('all');
  const [statusFilter, setStatusFilter] = useState<'all' | 'active' | 'available' | 'coming_soon'>('all');
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [toastMessage, setToastMessage] = useState<string | null>(null);

  const showToast = (msg: string) => {
    setToastMessage(msg);
    setTimeout(() => setToastMessage(null), 3500);
  };

  // Helper to resolve icon component dynamically
  const renderPluginIcon = (iconName: string, className = "w-6 h-6") => {
    switch (iconName) {
      case 'Fish':
        return <Fish className={className} />;
      case 'Shirt':
        return <Shirt className={className} />;
      case 'Pill':
        return <Pill className={className} />;
      case 'UtensilsCrossed':
        return <UtensilsCrossed className={className} />;
      case 'Building2':
        return <Building2 className={className} />;
      default:
        return <Package className={className} />;
    }
  };

  // Distinct categories
  const categories = useMemo(() => {
    const set = new Set<string>();
    plugins.forEach(p => {
      if (p.category) set.add(p.category);
    });
    return ['all', ...Array.from(set)];
  }, [plugins]);

  // Filtered plugins
  const filteredPlugins = useMemo(() => {
    return plugins.filter(p => {
      // Search filter
      const matchesSearch = 
        searchQuery.trim() === '' ||
        p.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
        p.tagline.toLowerCase().includes(searchQuery.toLowerCase()) ||
        p.description.toLowerCase().includes(searchQuery.toLowerCase()) ||
        p.tags.some(t => t.toLowerCase().includes(searchQuery.toLowerCase()));

      // Category filter
      const matchesCategory = selectedCategory === 'all' || p.category === selectedCategory;

      // Status filter
      let matchesStatus = true;
      if (statusFilter === 'active') matchesStatus = p.isEnabled;
      else if (statusFilter === 'available') matchesStatus = p.status === 'available' && !p.isEnabled;
      else if (statusFilter === 'coming_soon') matchesStatus = p.status === 'coming_soon';

      return matchesSearch && matchesCategory && matchesStatus;
    });
  }, [plugins, searchQuery, selectedCategory, statusFilter]);

  const activeCount = plugins.filter(p => p.isEnabled).length;

  const handleToggle = async (plugin: PluginMetadata) => {
    if (plugin.status === 'coming_soon') {
      showToast(`'${plugin.name}' is currently in active development for the roadmap.`);
      return;
    }

    try {
      setTogglingId(plugin.id);
      const targetState = !plugin.isEnabled;
      const success = await togglePlugin(plugin.id, targetState);
      if (success) {
        showToast(targetState 
          ? `🎉 '${plugin.name}' is now active and added to your sidebar.` 
          : `'${plugin.name}' has been disabled and removed from your sidebar.`
        );
      }
    } finally {
      setTogglingId(null);
    }
  };

  const handleOpenModule = (plugin: PluginMetadata) => {
    if (plugin.id === 'fish-business' && onNavigateTab) {
      onNavigateTab(AppTab.FISH_BUSINESS);
    }
  };

  return (
    <div className="w-full min-h-full p-3 sm:p-5 md:p-6 space-y-6">
      {/* Toast Notification */}
      <AnimatePresence>
        {toastMessage && (
          <motion.div
            initial={{ opacity: 0, y: -20, scale: 0.95 }}
            animate={{ opacity: 1, y: 0, scale: 1 }}
            exit={{ opacity: 0, y: -20, scale: 0.95 }}
            className="fixed top-6 right-6 z-50 bg-slate-900 text-white px-5 py-3 rounded-2xl shadow-xl border border-slate-800 flex items-center gap-3 text-xs font-bold"
          >
            <Sparkles size={16} className="text-wa-teal" />
            <span>{toastMessage}</span>
          </motion.div>
        )}
      </AnimatePresence>

      {/* Header Banner */}
      <div className="bg-gradient-to-r from-emerald-900 via-teal-900 to-slate-900 rounded-3xl p-6 sm:p-8 text-white relative overflow-hidden shadow-xl border border-teal-800/40">
        <div className="absolute top-0 right-0 -mr-16 -mt-16 w-64 h-64 bg-teal-500/10 rounded-full blur-3xl pointer-events-none" />
        <div className="relative z-10 flex flex-col md:flex-row md:items-center justify-between gap-6">
          <div className="space-y-2 max-w-2xl">
            <div className="inline-flex items-center gap-2 px-3 py-1 rounded-full bg-teal-500/20 text-teal-300 text-[11px] font-black uppercase tracking-wider border border-teal-400/30">
              <Store size={14} />
              <span>Modular SaaS Extension Architecture</span>
            </div>
            <h1 className="text-2xl sm:text-3xl font-black tracking-tight text-white">
              Extensions & Industry Marketplace
            </h1>
            <p className="text-xs sm:text-sm text-teal-100/80 leading-relaxed font-medium">
              Transform your core WhatsApp messaging engine with specialized industry workflows. Turn vertical features ON or OFF dynamically to keep your business workspace clean, fast, and tailored to your market.
            </p>
          </div>

          {/* Quick Metrics */}
          <div className="flex items-center gap-3 self-start md:self-auto flex-wrap">
            <div className="bg-surface-2/10 backdrop-blur-md px-4 py-3 rounded-2xl border border-white/10 text-center min-w-[100px]">
              <p className="text-[10px] font-bold text-teal-200 uppercase tracking-widest">Active</p>
              <h3 className="text-xl sm:text-2xl font-black text-white mt-0.5">{activeCount}</h3>
            </div>
            <div className="bg-surface-2/10 backdrop-blur-md px-4 py-3 rounded-2xl border border-white/10 text-center min-w-[100px]">
              <p className="text-[10px] font-bold text-teal-200 uppercase tracking-widest">Available</p>
              <h3 className="text-xl sm:text-2xl font-black text-teal-300 mt-0.5">{plugins.length}</h3>
            </div>
            <button
              onClick={() => refreshPlugins()}
              className="p-3 bg-surface-2/10 hover:bg-surface-2/20 rounded-2xl border border-white/10 text-white transition-all cursor-pointer flex items-center justify-center"
              title="Refresh Catalog"
            >
              <RefreshCw size={18} className={isLoading ? "animate-spin text-teal-300" : ""} />
            </button>
          </div>
        </div>
      </div>

      {/* Filter & Search Toolbar */}
      <div className="bg-surface-2 p-3.5 sm:p-4 rounded-2xl border border-line shadow-sm flex flex-col md:flex-row gap-4 items-center justify-between">
        {/* Search */}
        <div className="relative w-full md:w-80">
          <Search className="absolute left-3.5 top-1/2 -translate-y-1/2 text-mut" size={16} />
          <input
            type="text"
            placeholder="Search extensions (e.g. Fish, Fashion, Pharma)..."
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            className="w-full pl-10 pr-4 py-2 bg-surface-3 border-none rounded-xl focus:ring-2 focus:ring-wa-teal/20 text-xs sm:text-sm outline-none font-medium"
          />
        </div>

        {/* Status Filter Tabs */}
        <div className="flex items-center gap-1.5 overflow-x-auto modern-scrollbar pb-1 w-full md:w-auto">
          {[
            { id: 'all', label: `All (${plugins.length})` },
            { id: 'active', label: `Active (${activeCount})` },
            { id: 'available', label: 'Available' },
            { id: 'coming_soon', label: 'Roadmap' }
          ].map(tab => (
            <button
              key={tab.id}
              onClick={() => setStatusFilter(tab.id as any)}
              className={`px-3.5 py-1.5 rounded-xl text-xs font-black uppercase tracking-wider transition-all whitespace-nowrap cursor-pointer ${
                statusFilter === tab.id
                  ? 'bg-slate-900 text-white shadow-xs'
                  : 'bg-surface-3/60 text-ink/80 hover:bg-surface-3/40'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Category Pills */}
      <div className="flex items-center gap-2 overflow-x-auto modern-scrollbar pb-1 text-xs">
        {categories.map(cat => (
          <button
            key={cat}
            onClick={() => setSelectedCategory(cat)}
            className={`px-4 py-1.5 rounded-xl font-bold transition-all whitespace-nowrap cursor-pointer ${
              selectedCategory === cat
                ? 'bg-wa-teal text-white shadow-sm shadow-wa-teal/20'
                : 'bg-surface-2 text-ink/80 hover:bg-surface-3/60 border border-line/80'
            }`}
          >
            {cat === 'all' ? 'All Industries' : cat}
          </button>
        ))}
      </div>

      {/* Plugins Grid */}
      {isLoading ? (
        <div className="bg-surface-2 rounded-3xl p-16 text-center border border-line shadow-sm space-y-3">
          <div className="w-10 h-10 border-4 border-wa-teal border-t-transparent rounded-full animate-spin mx-auto" />
          <p className="text-xs text-mut font-bold uppercase tracking-wider">Synchronizing Extension Marketplace...</p>
        </div>
      ) : filteredPlugins.length === 0 ? (
        <div className="bg-surface-2 rounded-3xl p-12 text-center border border-line shadow-sm space-y-3">
          <Package size={40} className="mx-auto text-mut/70" />
          <h4 className="text-base font-black text-ink">No Extensions Found</h4>
          <p className="text-xs text-mut">No plugins matched your current search and filter settings.</p>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-5">
          {filteredPlugins.map(plugin => {
            const isTogglingThis = togglingId === plugin.id;
            const isFish = plugin.id === 'fish-business';

            return (
              <motion.div
                key={plugin.id}
                layout
                initial={{ opacity: 0, scale: 0.98 }}
                animate={{ opacity: 1, scale: 1 }}
                className={`bg-surface-2 rounded-3xl border shadow-sm p-6 flex flex-col justify-between transition-all duration-300 hover:shadow-md ${
                  plugin.isEnabled 
                    ? 'border-wa-teal/60 ring-2 ring-wa-teal/10' 
                    : 'border-line/80 hover:border-line/70'
                }`}
              >
                {/* Card Header */}
                <div className="space-y-4">
                  <div className="flex items-start justify-between gap-3">
                    {/* Icon container */}
                    <div className={`w-14 h-14 rounded-2xl flex items-center justify-center border shadow-xs ${
                      isFish 
                        ? 'bg-emerald-500/10 text-emerald-600 border-emerald-100'
                        : plugin.id === 'apparel-matrix'
                        ? 'bg-indigo-500/10 text-indigo-600 border-indigo-100'
                        : plugin.id === 'pharmacy-care'
                        ? 'bg-cyan-500/10 text-cyan-600 border-cyan-100'
                        : plugin.id === 'kitchen-bot'
                        ? 'bg-amber-500/10 text-amber-600 border-amber-100'
                        : 'bg-rose-500/10 text-rose-600 border-rose-100'
                    }`}>
                      {renderPluginIcon(plugin.icon, "w-7 h-7")}
                    </div>

                    {/* Badges */}
                    <div className="flex items-center gap-1.5 flex-wrap justify-end">
                      <span className="px-2.5 py-0.5 rounded-lg text-[10px] font-black uppercase tracking-wider bg-surface-3/60 text-ink/80 border border-line">
                        v{plugin.version}
                      </span>
                      <span className={`px-2.5 py-0.5 rounded-lg text-[10px] font-black uppercase tracking-wider ${
                        plugin.badge === 'PRO' 
                          ? 'bg-emerald-500/10 text-emerald-700 border border-emerald-200'
                          : plugin.badge === 'ENTERPRISE'
                          ? 'bg-violet-500/10 text-purple-700 border border-purple-200'
                          : 'bg-amber-500/10 text-amber-700 border border-amber-200'
                      }`}>
                        {plugin.badge}
                      </span>
                    </div>
                  </div>

                  {/* Title & Tagline */}
                  <div>
                    <span className="text-[10px] font-black text-mut uppercase tracking-widest">{plugin.category}</span>
                    <h3 className="text-lg font-black text-ink mt-0.5">{plugin.name}</h3>
                    <p className="text-xs text-mut font-medium mt-1 line-clamp-2">{plugin.tagline}</p>
                  </div>

                  {/* Description */}
                  <p className="text-xs text-ink/80 leading-relaxed font-normal">
                    {plugin.description}
                  </p>

                  {/* Key Features Bullet List */}
                  <div className="space-y-1.5 pt-2 border-t border-line">
                    <p className="text-[10px] font-black uppercase tracking-wider text-mut">Key Capabilities</p>
                    {plugin.features.map((feat, i) => (
                      <div key={i} className="flex items-start gap-2 text-[11px] text-ink/90 font-medium">
                        <Check size={14} className="text-wa-teal shrink-0 mt-0.5" />
                        <span>{feat}</span>
                      </div>
                    ))}
                  </div>

                  {/* Tags */}
                  <div className="flex items-center gap-1.5 flex-wrap pt-2">
                    {plugin.tags.slice(0, 4).map((tag, i) => (
                      <span key={i} className="text-[10px] font-semibold bg-surface-3 text-ink/80 px-2.5 py-0.5 rounded-md border border-line">
                        #{tag}
                      </span>
                    ))}
                  </div>
                </div>

                {/* Card Footer */}
                <div className="pt-5 mt-5 border-t border-line flex items-center justify-between gap-3">
                  {/* Pricing / Plan Tier */}
                  <div>
                    <span className="text-[10px] font-bold text-mut block uppercase tracking-wider">Plan License</span>
                    <span className="text-xs font-black text-ink">{plugin.pricing.model}</span>
                  </div>

                  {/* Toggle or Coming Soon Action */}
                  {plugin.status === 'coming_soon' ? (
                    <button
                      type="button"
                      onClick={() => showToast(`'${plugin.name}' is on the Q2 Roadmap.`)}
                      className="px-3.5 py-2 rounded-xl bg-surface-3/60 text-mut text-xs font-black uppercase tracking-wider hover:bg-surface-3/40 transition-all cursor-pointer flex items-center gap-1.5"
                    >
                      <Clock size={14} />
                      Roadmap
                    </button>
                  ) : (
                    <div className="flex items-center gap-2.5">
                      {plugin.isEnabled && (
                        <button
                          type="button"
                          onClick={() => handleOpenModule(plugin)}
                          className="px-3 py-2 rounded-xl bg-emerald-500/10 text-wa-teal hover:bg-emerald-100 text-xs font-black uppercase tracking-wider transition-all cursor-pointer flex items-center gap-1.5 border border-emerald-100"
                        >
                          Open <ArrowRight size={14} />
                        </button>
                      )}

                      {/* iOS Style Pill Toggle Switch */}
                      <button
                        type="button"
                        onClick={() => handleToggle(plugin)}
                        disabled={isTogglingThis}
                        aria-label={`Toggle ${plugin.name}`}
                        className={`relative inline-flex h-7 w-13 shrink-0 cursor-pointer rounded-full border-2 border-transparent transition-colors duration-200 ease-in-out focus:outline-none ${
                          plugin.isEnabled ? 'bg-wa-teal' : 'bg-surface-3/30'
                        }`}
                      >
                        <span
                          className={`pointer-events-none inline-block h-6 w-6 transform rounded-full bg-surface-2 shadow-md ring-0 transition duration-200 ease-in-out ${
                            plugin.isEnabled ? 'translate-x-6' : 'translate-x-0'
                          }`}
                        />
                      </button>
                    </div>
                  )}
                </div>
              </motion.div>
            );
          })}
        </div>
      )}
    </div>
  );
};

export default PluginsMarketplaceView;

