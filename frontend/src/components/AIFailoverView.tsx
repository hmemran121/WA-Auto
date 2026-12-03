import React, { useState } from 'react';
import { ShieldCheck } from 'lucide-react';
import AIKeyPool from './ai/AIKeyPool';
import AIUsagePanel from './ai/AIUsagePanel';

/**
 * Owner's AI page: the key pool (keys from several providers, automatic rotation when a quota ends) and the
 * AI usage of the whole system (every call with its key, model, tokens and failures).
 */
export default function AIFailoverView() {
    const [keyFilter, setKeyFilter] = useState<string | null>(null);
    const [refreshSignal, setRefreshSignal] = useState(0);

    return (
        <div className="space-y-10 pb-20 p-6 overflow-y-auto custom-scrollbar h-full">
            <div className="space-y-1">
                <div className="flex items-center gap-3">
                    <div className="w-12 h-12 bg-gradient-to-br from-purple-600 to-indigo-600 rounded-2xl flex items-center justify-center shadow-xl shadow-purple-200">
                        <ShieldCheck className="text-white" size={26} />
                    </div>
                    <h1 className="text-3xl font-black text-gray-900 tracking-tight">AI Failover Center</h1>
                </div>
                <p className="text-[11px] font-black text-gray-400 uppercase tracking-[0.2em] pl-1">AI keys, automatic rotation and usage</p>
            </div>

            <AIKeyPool
                onViewLogs={(k) => {
                    setKeyFilter(k.name);
                    window.setTimeout(() => document.getElementById('ai-usage')?.scrollIntoView({ behavior: 'smooth' }), 50);
                }}
                onChanged={() => setRefreshSignal((n) => n + 1)}
            />

            <div id="ai-usage">
                <AIUsagePanel keyFilter={keyFilter} onClearKey={() => setKeyFilter(null)} refreshSignal={refreshSignal} />
            </div>
        </div>
    );
}
