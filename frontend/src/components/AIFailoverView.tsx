
import React, { useState, useEffect } from 'react';
import { Activity, X, ShieldCheck, History, Clock, Zap, Search } from 'lucide-react';
import { motion, AnimatePresence } from 'framer-motion';
import { apiFetch } from '../services/apiClient';
import AIKeyPool from './ai/AIKeyPool';

export default function AIFailoverView() {
    const [loading, setLoading] = useState(false);
    const [apiUsage, setApiUsage] = useState<any>({ stats: [], configStats: [] });
    
    // Logs States
    const [selectedConfigForLogs, setSelectedConfigForLogs] = useState<any>(null);
    const [configLogs, setConfigLogs] = useState<any[]>([]);
    const [logsPagination, setLogsPagination] = useState({ total: 0, page: 1, limit: 20 });
    const [isLogsLoading, setIsLogsLoading] = useState(false);

    useEffect(() => {
        fetchAIUsage();
    }, []);

    const fetchAIUsage = async () => {
        try {
            const res = await apiFetch('/api/ai-brain/usage-stats');
            const data = await res.json();
            if (data.success) setApiUsage({ stats: data.stats, configStats: data.configStats });
        } catch (e) { console.error(e); }
    };

    const fetchLogsForConfig = async (config: any, page = 1) => {
        setSelectedConfigForLogs(config);
        setIsLogsLoading(true);
        try {
            const offset = (page - 1) * logsPagination.limit;
            const res = await apiFetch(`/api/ai-brain/configs/${config.id}/logs?limit=${logsPagination.limit}&offset=${offset}`);
            const data = await res.json();
            if (data.success) {
                if (page === 1) setConfigLogs(data.logs);
                else setConfigLogs(prev => [...prev, ...data.logs]);
                setLogsPagination({ ...logsPagination, total: data.total, page });
            }
        } catch (e) { console.error(e); }
        setIsLogsLoading(false);
    };

    return (
        <div className="space-y-10 pb-20 p-6 overflow-y-auto custom-scrollbar h-full">
            {/* Professional Header */}
            <div className="flex justify-between items-center mb-8">
                <div className="space-y-1">
                    <div className="flex items-center gap-3">
                        <div className="w-12 h-12 bg-gradient-to-br from-purple-600 to-indigo-600 rounded-2xl flex items-center justify-center shadow-xl shadow-purple-200">
                            <ShieldCheck className="text-white" size={26} />
                        </div>
                        <h1 className="text-3xl font-black text-gray-900 tracking-tight">AI Failover Center</h1>
                    </div>
                    <p className="text-[11px] font-black text-gray-400 uppercase tracking-[0.2em] pl-1">Multi-API Rotation & Network Health Control</p>
                </div>

                <button
                    onClick={() => fetchAIUsage()}
                    className="p-3 bg-white border border-gray-100 rounded-2xl hover:bg-gray-50 transition-all text-gray-400 hover:text-purple-600 shadow-sm"
                    title="Refresh usage"
                >
                    <Activity size={20} />
                </button>
            </div>

            {/* Layout Grid */}
            <div className="grid grid-cols-1 lg:grid-cols-3 gap-8">
                <div className="lg:col-span-2 space-y-6">
                    
                    {/* AI key pool: add keys from several providers, automatic rotation when a quota ends */}
                    <AIKeyPool onViewLogs={(k) => fetchLogsForConfig(k)} onChanged={fetchAIUsage} />
                </div>

                {/* Right Rail: Usage Analytics */}
                <div className="bg-gray-50/80 rounded-[3rem] p-10 border border-gray-100 flex flex-col gap-10 h-fit sticky top-6">
                    <div className="flex items-center gap-3">
                        <Activity className="text-purple-600" size={20} />
                        <h4 className="text-sm font-black text-gray-900 uppercase tracking-widest">Network Health</h4>
                    </div>
                    
                    <UsageMetrics usage={apiUsage} />

                    <div className="pt-8 border-t border-gray-200">
                        <div className="flex justify-between items-center mb-4">
                            <span className="text-[10px] font-black text-gray-400 uppercase tracking-widest">Failover Logic</span>
                            <span className="bg-emerald-100 text-emerald-600 px-2 py-0.5 rounded-full text-[8px] font-black uppercase">Active</span>
                        </div>
                        <p className="text-[10px] text-gray-500 leading-relaxed font-medium">
                            System automatically shifts to the next available cluster if rate limits are reached. Token tracking is updated every search/interaction.
                        </p>
                    </div>
                </div>
            </div>

            {/* Logs Modal */}
            <AnimatePresence>
                {selectedConfigForLogs && (
                    <div className="fixed inset-0 z-[99999] flex items-center justify-center p-6 bg-gray-900/60 backdrop-blur-sm">
                        <motion.div initial={{ opacity: 0, x: 100 }} animate={{ opacity: 1, x: 0 }} exit={{ opacity: 0, x: 100 }} className="bg-white w-full max-w-4xl h-[80vh] rounded-[3rem] shadow-2xl flex flex-col overflow-hidden">
                            <div className="p-10 pb-6 border-b border-gray-100 flex justify-between items-center">
                                <div className="flex items-center gap-4">
                                    <div className="w-12 h-12 bg-purple-50 rounded-2xl flex items-center justify-center text-purple-600">
                                        <History size={24} />
                                    </div>
                                    <div>
                                        <h2 className="text-2xl font-black text-gray-900 tracking-tight">{selectedConfigForLogs.name} <span className="text-gray-400 font-medium ml-2 text-sm italic">Audit Logs</span></h2>
                                        <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest mt-0.5">Full Transaction History & Cost Breakdown</p>
                                    </div>
                                </div>
                                <button onClick={() => setSelectedConfigForLogs(null)} className="p-3 hover:bg-gray-50 rounded-2xl transition-all">
                                    <X size={24} className="text-gray-300" />
                                </button>
                            </div>

                            <div className="flex-1 overflow-y-auto p-10 custom-scrollbar space-y-6">
                                {configLogs.length > 0 ? (
                                    <div className="space-y-4">
                                        {configLogs.map((log, i) => (
                                            <div key={i} className="bg-gray-50 rounded-3xl p-6 border border-gray-100 hover:border-purple-200 transition-colors group">
                                                <div className="flex justify-between items-start mb-4">
                                                    <div className="flex items-center gap-3">
                                                        <div className="w-8 h-8 bg-white rounded-xl flex items-center justify-center text-purple-600 shadow-sm border border-purple-50">
                                                            <Clock size={16} />
                                                        </div>
                                                        <div className="text-[10px] font-black text-gray-400 uppercase tracking-widest">
                                                            {new Date(log.timestamp).toLocaleString()}
                                                        </div>
                                                    </div>
                                                    <div className="flex items-center gap-4">
                                                        <div className="text-right">
                                                            <p className="text-[8px] font-black text-gray-400 uppercase tracking-widest">Cost Burn</p>
                                                            <p className="text-xs font-black text-emerald-600">${log.cost?.toFixed(4)}</p>
                                                        </div>
                                                        <div className="px-3 py-1 bg-white rounded-full border border-gray-200 text-[8px] font-black text-gray-500 uppercase">
                                                            {log.latency}ms
                                                        </div>
                                                    </div>
                                                </div>
                                                
                                                <div className="grid grid-cols-1 md:grid-cols-2 gap-6 pt-4 border-t border-white/50">
                                                    <div className="space-y-2">
                                                        <p className="text-[8px] font-black text-gray-400 uppercase tracking-widest">Input Buffer</p>
                                                        <p className="text-[11px] text-gray-600 font-medium leading-relaxed bg-white/50 p-3 rounded-2xl border border-white/80 line-clamp-3 group-hover:line-clamp-none transition-all duration-500 italic">"{log.user_query}"</p>
                                                    </div>
                                                    <div className="space-y-2">
                                                        <p className="text-[8px] font-black text-gray-400 uppercase tracking-widest">AI Synthesis</p>
                                                        <p className="text-[11px] text-gray-600 font-medium leading-relaxed bg-white p-3 rounded-2xl border border-white line-clamp-3 group-hover:line-clamp-none transition-all duration-500">"{log.ai_response}"</p>
                                                    </div>
                                                </div>

                                                <div className="mt-4 flex items-center gap-4 text-[9px] font-black uppercase tracking-widest text-gray-400">
                                                    <div className="flex items-center gap-1.5"><Zap size={10} className="text-purple-400" /> {log.total_tokens} Total Tokens</div>
                                                    <div className="w-1 h-1 bg-gray-300 rounded-full" />
                                                    <div className="flex items-center gap-1.5"><Search size={10} className="text-blue-400" /> Purpose: {log.purpose || 'General'}</div>
                                                </div>
                                            </div>
                                        ))}
                                        {logsPagination.total > configLogs.length && (
                                            <button 
                                                onClick={() => fetchLogsForConfig(selectedConfigForLogs, logsPagination.page + 1)}
                                                disabled={isLogsLoading}
                                                className="w-full py-6 mt-6 bg-gray-50 rounded-[2rem] border-2 border-dashed border-gray-200 text-[10px] font-black text-gray-400 uppercase tracking-widest hover:border-purple-200 hover:text-purple-600 transition-all active:scale-95 flex items-center justify-center gap-3 disabled:opacity-50"
                                            >
                                                {isLogsLoading ? 'Synchronizing Cluster...' : 'Load Deep History'}
                                            </button>
                                        )}
                                    </div>
                                ) : (
                                    <div className="h-full flex flex-col items-center justify-center text-center opacity-40 py-20">
                                        <History size={64} className="text-gray-300 mb-6" />
                                        <h3 className="text-lg font-black text-gray-400 uppercase tracking-widest">No Interaction History</h3>
                                        <p className="text-sm font-medium text-gray-400 mt-2">Activate this cluster to begin logging intelligence transactions.</p>
                                    </div>
                                )}
                            </div>
                        </motion.div>
                    </div>
                )}
            </AnimatePresence>
        </div>
    );
}

function UsageMetrics({ usage }: { usage: any }) {
    const totalTokens = usage?.configStats?.reduce((acc: number, curr: any) => acc + (curr?.total_tokens || 0), 0) || 0;
    const totalCost = usage?.configStats?.reduce((acc: number, curr: any) => acc + (curr?.total_cost || 0), 0) || 0;

    return (
        <div className="space-y-8">
             <div className="space-y-4">
                <div className="flex justify-between items-end">
                    <span className="text-[10px] font-black text-gray-400 uppercase tracking-widest pl-1">Token Saturation</span>
                    <span className="text-xs font-black text-purple-600">{(totalTokens / 1000).toFixed(1)}k Hits</span>
                </div>
                <div className="h-4 bg-white rounded-full overflow-hidden border border-gray-100 p-1">
                    <motion.div 
                        initial={{ width: 0 }}
                        animate={{ width: `${Math.min(100, (totalTokens / 100000) * 100)}%` }}
                        className="h-full bg-gradient-to-r from-purple-500 to-indigo-600 rounded-full"
                    />
                </div>
            </div>

            <div className="grid grid-cols-2 gap-4">
                <div className="p-6 bg-white rounded-[2rem] border border-gray-100 shadow-sm">
                    <p className="text-[8px] font-black text-gray-400 uppercase tracking-widest mb-2">Total Weight</p>
                    <p className="text-xl font-black text-gray-900 tracking-tight">{(totalTokens / 1000).toFixed(1)}k<span className="text-[10px] ml-1 text-gray-400">tkns</span></p>
                </div>
                <div className="p-6 bg-emerald-50 rounded-[2rem] border border-emerald-100 shadow-sm">
                    <p className="text-[8px] font-black text-emerald-600/60 uppercase tracking-widest mb-2">Burn Rate</p>
                    <p className="text-xl font-black text-emerald-600 tracking-tight">${totalCost.toFixed(3)}</p>
                </div>
            </div>

            <div className="space-y-4 pt-4">
                <p className="text-[10px] font-black text-gray-400 uppercase tracking-widest pl-1">Gateway Distribution</p>
                <div className="space-y-3">
                    {usage?.configStats?.map((c: any, i: number) => (
                        <div key={i} className="flex items-center justify-between p-4 bg-white/50 rounded-2xl border border-gray-50 group hover:border-purple-100 transition-colors">
                            <div className="flex items-center gap-3">
                                <div className={`w-2 h-2 rounded-full ${c.status === 'active' ? 'bg-emerald-400' : 'bg-rose-400'}`} />
                                <span className="text-xs font-bold text-gray-700">{c.name}</span>
                            </div>
                            <span className="text-xs font-black text-gray-400">{(c.total_requests || 0)} calls</span>
                        </div>
                    ))}
                </div>
            </div>
        </div>
    );
}

