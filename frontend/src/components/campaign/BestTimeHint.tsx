/**
 * When do people reply? The hours of the day whose campaign messages got the most replies (last 90 days),
 * from GET /api/campaigns/best-times. Clicking an hour sets the start to the next time that hour comes.
 */
import React, { useEffect, useState } from 'react';
import { Sparkles, Loader2 } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';

interface Hour { hour: number; sends: number; replies: number; replyRate: number; readRate: number; insideHours: boolean; lift?: number | null }
interface Data { timezoneOffset?: number; enough: boolean; sample: number; overallReplyRate: number; best: Hour[]; hours: Hour[] }

/** Hours come in the business clock (Settings › timezone offset, minutes); show them in the browser's clock. */
const label = (h: number, off = 0) => new Date(Date.UTC(2000, 0, 1, h) - off * 60000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const pct = (v: number) => `${Math.round(v * 1000) / 10}%`;

/**
 * Next date-time (browser-local "YYYY-MM-DDTHH:mm") when the business clock (UTC + offsetMinutes) shows this
 * hour, at least 10 minutes from now.
 */
export const nextAtHour = (hour: number, offsetMinutes = 0): string => {
    const biz = new Date(Date.now() + offsetMinutes * 60000);
    biz.setUTCHours(hour, 0, 0, 0);
    let at = biz.getTime() - offsetMinutes * 60000;
    if (at < Date.now() + 10 * 60000) at += 24 * 3600000;
    const d = new Date(at);
    const p = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
};

const BestTimeHint: React.FC<{ onPick?: (localDateTime: string) => void }> = ({ onPick }) => {
    const [data, setData] = useState<Data | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let alive = true;
        apiFetch('/api/campaigns/best-times').then((r) => r.json())
            .then((d) => { if (alive) { if (d.success) setData(d); else setFailed(true); } })
            .catch(() => alive && setFailed(true));
        return () => { alive = false; };
    }, []);

    if (failed) return null;
    if (!data) return <p className="flex items-center gap-2 text-xs text-gray-400"><Loader2 size={12} className="animate-spin" /> Looking at when people reply…</p>;
    if (!data.enough) {
        return <p className="flex items-center gap-2 text-xs text-gray-400"><Sparkles size={12} /> The best hours to send show up here after a few campaigns (needs about 30 messages with replies).</p>;
    }
    const off = data.timezoneOffset || 0;
    const max = Math.max(...data.hours.map((h) => h.replyRate), 0.0001);
    return (
        <div className="rounded-2xl bg-gradient-to-br from-violet-50 to-fuchsia-50/40 border border-violet-100 p-4 space-y-3">
            <div className="flex items-center justify-between gap-2">
                <p className="flex items-center gap-1.5 text-xs font-black text-violet-700"><Sparkles size={13} /> Best hours to send</p>
                <span className="text-[10px] text-violet-500/80">{data.sample.toLocaleString()} messages · avg {pct(data.overallReplyRate)} replied</span>
            </div>
            {/* reply rate by hour */}
            <div className="flex items-end gap-[3px] h-10" aria-hidden>
                {Array.from({ length: 24 }, (_, h) => {
                    const row = data.hours.find((x) => x.hour === h);
                    const best = data.best.some((b) => b.hour === h);
                    return <div key={h} title={row ? `${label(h, off)}: ${pct(row.replyRate)} replied (${row.sends})` : label(h, off)}
                        className={`flex-1 rounded-t ${best ? 'bg-violet-500' : row ? 'bg-violet-200' : 'bg-violet-100/50'}`}
                        style={{ height: `${row ? Math.max(8, (row.replyRate / max) * 100) : 6}%` }} />;
                })}
            </div>
            <div className="flex flex-wrap gap-2">
                {data.best.map((b) => (
                    <button key={b.hour} type="button" onClick={() => onPick?.(nextAtHour(b.hour, off))} disabled={!onPick}
                        className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-full bg-white border border-violet-200 text-xs font-bold text-violet-700 hover:border-violet-400 hover:shadow-sm disabled:cursor-default">
                        {label(b.hour, off)} <span className="font-semibold text-violet-500">{pct(b.replyRate)}{b.lift ? ` · ${b.lift.toFixed(1)}×` : ''}</span>
                        {!b.insideHours && <span className="text-[10px] text-amber-600">outside hours</span>}
                    </button>
                ))}
            </div>
            {onPick && <p className="text-[10px] text-violet-500/80">Click an hour to start the campaign then.</p>}
        </div>
    );
};

export default BestTimeHint;
