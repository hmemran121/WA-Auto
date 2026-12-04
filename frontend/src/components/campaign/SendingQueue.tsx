/**
 * Live sending queue: every active campaign and what it is doing right now — sending, waiting its turn,
 * outside sending hours (resumes at …), daily limit reached (continues tomorrow), paused, slowed down.
 * GET /api/campaign-queue + socket `campaign_queue_changed`. Also exports useSendingQueue for other views.
 */
import React, { useEffect, useState } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { Socket } from 'socket.io-client';
import { Radio, Hourglass, Moon, PauseCircle, Clock, Layers, Turtle } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';
import type { QueueFlow, QueueSnapshot } from './types';

export const useSendingQueue = (socket: Socket | null): QueueSnapshot => {
    const [snap, setSnap] = useState<QueueSnapshot>({ capacity: 1, flows: [] });
    useEffect(() => {
        let alive = true;
        const load = () => apiFetch('/api/campaign-queue').then((r) => r.json()).then((d) => { if (alive && d.success) setSnap({ capacity: d.capacity, flows: d.flows || [] }); }).catch(() => { });
        load();
        const onChange = (s: QueueSnapshot) => setSnap({ capacity: s.capacity, flows: s.flows || [] });
        socket?.on('campaign_queue_changed', onChange);
        socket?.on('connect', load);
        return () => { alive = false; socket?.off('campaign_queue_changed', onChange); socket?.off('connect', load); };
    }, [socket]);
    return snap;
};

const time = (ms: number | null) => (ms ? new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : '');

/** Badge text and look for one campaign's state. */
export const flowBadge = (f: QueueFlow): { text: string; tone: string; icon: React.ReactNode } => {
    switch (f.state) {
        case 'active': return { text: f.factor > 1 ? `Sending · slowed ×${f.factor}` : 'Sending', tone: f.factor > 1 ? 'bg-amber-50 text-amber-700 border-amber-200' : 'bg-emerald-50 text-emerald-700 border-emerald-200', icon: f.factor > 1 ? <Turtle size={12} /> : <Radio size={12} className="animate-pulse" /> };
        case 'queued': return { text: f.position ? `Waiting its turn · #${f.position}` : 'Waiting its turn', tone: 'bg-sky-50 text-sky-700 border-sky-200', icon: <Hourglass size={12} /> };
        case 'window_wait': return { text: f.resumeAt ? `Outside sending hours · resumes ${time(f.resumeAt)}` : 'Outside sending hours', tone: 'bg-indigo-50 text-indigo-700 border-indigo-200', icon: <Clock size={12} /> };
        case 'quota_wait': return { text: 'Daily limit reached · continues tomorrow', tone: 'bg-violet-50 text-violet-700 border-violet-200', icon: <Moon size={12} /> };
        case 'paused': return { text: 'Paused', tone: 'bg-gray-100 text-gray-600 border-gray-200', icon: <PauseCircle size={12} /> };
        default: return { text: 'Starting', tone: 'bg-gray-50 text-gray-500 border-gray-200', icon: <Radio size={12} /> };
    }
};

const SendingQueue: React.FC<{ socket: Socket | null; snapshot?: QueueSnapshot }> = ({ socket, snapshot }) => {
    const own = useSendingQueue(snapshot ? null : socket);
    const snap = snapshot || own;
    if (!snap.flows.length) return null;
    const waiting = snap.flows.filter((f) => f.state === 'queued').length;

    return (
        <section className="rounded-3xl bg-white border border-gray-100 shadow-sm p-5 space-y-3" aria-label="Sending queue">
            <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-3">
                    <div className="w-10 h-10 rounded-2xl bg-gray-900 text-white flex items-center justify-center"><Layers size={18} /></div>
                    <div>
                        <h3 className="font-black text-gray-900">Sending queue</h3>
                        <p className="text-xs text-gray-500">
                            {snap.capacity === 1 ? 'One campaign sends at a time' : `${snap.capacity} campaigns send at a time`}{waiting ? ` · ${waiting} waiting` : ''}. Change it in Settings › Campaign Rules.
                        </p>
                    </div>
                </div>
            </div>
            <ol className="space-y-2">
                <AnimatePresence initial={false}>
                    {snap.flows.map((f, i) => {
                        const b = flowBadge(f);
                        return (
                            <motion.li key={f.key} layout initial={{ opacity: 0, y: 6 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0 }}
                                className="flex items-center gap-3 rounded-2xl border border-gray-100 px-4 py-3">
                                <span className={`w-7 h-7 shrink-0 rounded-xl flex items-center justify-center text-xs font-black ${f.holding ? 'bg-wa-teal text-white' : 'bg-gray-100 text-gray-500'}`}>{i + 1}</span>
                                <div className="min-w-0 flex-1">
                                    <p className="text-sm font-bold text-gray-800 truncate">{f.name || (f.campaignId ? `Campaign #${f.campaignId}` : 'Campaign')}</p>
                                    <p className="text-[11px] text-gray-400">{f.engine === 'scheduled' ? 'Scheduled' : 'Sent now'} · since {time(f.since)}</p>
                                </div>
                                <span className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full border text-[11px] font-bold whitespace-nowrap ${b.tone}`}>{b.icon}{b.text}</span>
                            </motion.li>
                        );
                    })}
                </AnimatePresence>
            </ol>
        </section>
    );
};

export default SendingQueue;
