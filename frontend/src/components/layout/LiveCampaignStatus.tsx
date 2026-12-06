import React, { useEffect, useState } from 'react';
import { CalendarClock } from 'lucide-react';
import { useT } from '../../i18n';

export interface LiveRun {
  title: string;
  current: number;
  total: number;
  paused?: boolean;
}

export interface NextRun {
  name: string;
  at: string;
}

const NEXT_WINDOW_MS = 60 * 60 * 1000;

/** Progress ring + count for a running campaign (click opens the progress dialog). */
export const CampaignRing: React.FC<{ run: LiveRun; onOpen: () => void }> = ({ run, onOpen }) => {
  const { t } = useT();
  const pct = run.total > 0 ? Math.min(1, run.current / run.total) : 0;
  const vars = { title: run.title, current: run.current, total: run.total };
  const r = 9;
  const c = 2 * Math.PI * r;
  const color = run.paused ? 'text-amber-500' : 'text-wa-teal';
  return (
    <button
      onClick={onOpen}
      title={t('live.ringTitle', vars) + (run.paused ? t('live.ringPausedSuffix') : '')}
      aria-label={t('live.ringLabel', vars) + (run.paused ? t('live.ringPausedSuffix') : '')}
      className="flex items-center gap-2 h-9 pl-1.5 pr-2.5 rounded-full border border-line bg-surface-2 hover:border-wa-teal/40 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-wa-teal/50"
    >
      <svg width="24" height="24" viewBox="0 0 24 24" className={`-rotate-90 ${color}`} aria-hidden>
        <circle cx="12" cy="12" r={r} fill="none" stroke="currentColor" strokeOpacity="0.15" strokeWidth="3" />
        <circle
          cx="12" cy="12" r={r} fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"
          strokeDasharray={c} strokeDashoffset={c * (1 - pct)} style={{ transition: 'stroke-dashoffset 400ms ease' }}
        />
      </svg>
      <span className="text-[11px] font-black text-ink tabular-nums">
        {run.current}/{run.total}
      </span>
      <span className="hidden lg:inline max-w-[120px] truncate text-[11px] font-bold text-mut">{run.paused ? t('live.paused') : run.title}</span>
    </button>
  );
};

/** "Next campaign in 12 min" chip, shown only when one starts within the hour. Ticks every 15 s. */
export const NextCampaignChip: React.FC<{ next: NextRun | null; onOpen: () => void }> = ({ next, onOpen }) => {
  const { t, lang } = useT();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!next) return;
    const t = setInterval(() => setNow(Date.now()), 15000);
    return () => clearInterval(t);
  }, [next]);
  if (!next) return null;
  const ms = new Date(next.at).getTime() - now;
  if (!(ms > 0 && ms <= NEXT_WINDOW_MS)) return null;
  const min = Math.max(1, Math.round(ms / 60000));
  return (
    <button
      onClick={onOpen}
      title={t('live.nextTitle', { name: next.name, time: new Date(next.at).toLocaleTimeString(lang === 'bn' ? 'bn-BD' : [], { hour: '2-digit', minute: '2-digit' }) })}
      aria-label={t('live.nextLabel', { name: next.name, min })}
      className="hidden sm:flex items-center gap-1.5 h-9 px-3 rounded-full border border-indigo-500/25 bg-indigo-500/10 text-indigo-600 text-[11px] font-black hover:bg-indigo-500/15 transition-colors"
    >
      <CalendarClock size={14} />
      <span className="tabular-nums">{t('live.nextIn', { min })}</span>
      <span className="hidden xl:inline max-w-[110px] truncate font-bold">{next.name}</span>
    </button>
  );
};
