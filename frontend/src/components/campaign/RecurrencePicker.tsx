/**
 * Repeat a scheduled campaign: off / every N days / every N weeks on chosen weekdays / every N months, ending
 * never, after N times, or on a date. Each run is a campaign of its own with its own report; the next run is
 * created when one starts (backend: core/messaging/recurrence.js).
 */
import React from 'react';
import { Repeat } from 'lucide-react';
import type { RecurrenceRule } from './types';

const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const UNIT: Record<RecurrenceRule['freq'], string> = { daily: 'day', weekly: 'week', monthly: 'month' };

export const describeRule = (r: RecurrenceRule | null): string => {
    if (!r) return 'Does not repeat';
    let s = r.interval === 1 ? `Every ${UNIT[r.freq]}` : `Every ${r.interval} ${UNIT[r.freq]}s`;
    if (r.freq === 'weekly' && r.weekdays.length) s += ` on ${r.weekdays.map((d) => WEEKDAYS[d]).join(', ')}`;
    if (r.count) s += ` · ${r.count} times`;
    if (r.until) s += ` · until ${new Date(`${r.until}T00:00:00`).toLocaleDateString([], { dateStyle: 'medium' })}`;
    return s;
};

interface Props {
    value: RecurrenceRule | null;
    onChange: (r: RecurrenceRule | null) => void;
    /** The first run (to pick its weekday by default). */
    startAt?: string;
}

const RecurrencePicker: React.FC<Props> = ({ value, onChange, startAt }) => {
    const startDay = startAt && !Number.isNaN(Date.parse(startAt)) ? new Date(startAt).getDay() : new Date().getDay();
    const setFreq = (freq: RecurrenceRule['freq'] | 'off') => {
        if (freq === 'off') return onChange(null);
        onChange({ freq, interval: value?.interval || 1, weekdays: freq === 'weekly' ? (value?.weekdays?.length ? value.weekdays : [startDay]) : [], until: value?.until || null, count: value?.count ?? null });
    };
    const patch = (p: Partial<RecurrenceRule>) => value && onChange({ ...value, ...p });
    const end: 'never' | 'count' | 'until' = !value ? 'never' : value.count ? 'count' : value.until ? 'until' : 'never';
    const freqOptions: { id: RecurrenceRule['freq'] | 'off'; label: string }[] = [
        { id: 'off', label: 'Once' }, { id: 'daily', label: 'Daily' }, { id: 'weekly', label: 'Weekly' }, { id: 'monthly', label: 'Monthly' },
    ];

    return (
        <div className="rounded-2xl border border-gray-100 p-4 space-y-3">
            <div className="flex items-center gap-3">
                <div className="w-9 h-9 rounded-xl bg-violet-50 text-violet-600 flex items-center justify-center"><Repeat size={16} /></div>
                <div className="min-w-0">
                    <p className="text-sm font-bold text-gray-800">Repeat</p>
                    <p className="text-xs text-gray-500 truncate">{describeRule(value)}</p>
                </div>
            </div>

            <div className="flex p-1 rounded-2xl bg-gray-100/80" role="radiogroup" aria-label="Repeat">
                {freqOptions.map((o) => {
                    const on = (value?.freq || 'off') === o.id;
                    return (
                        <button key={o.id} type="button" role="radio" aria-checked={on} onClick={() => setFreq(o.id)}
                            className={`flex-1 py-2 rounded-xl text-xs font-bold transition-all ${on ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>
                            {o.label}
                        </button>
                    );
                })}
            </div>

            {value && (
                <div className="space-y-3">
                    <label className="flex items-center gap-2 text-sm text-gray-600">
                        Every
                        <input type="number" min={1} max={30} value={value.interval}
                            onChange={(e) => patch({ interval: Math.min(30, Math.max(1, Number(e.target.value) || 1)) })}
                            className="w-16 px-2 py-1.5 rounded-lg border border-gray-200 text-sm font-bold text-center tabular-nums" aria-label="Repeat interval" />
                        {UNIT[value.freq]}{value.interval === 1 ? '' : 's'}
                    </label>

                    {value.freq === 'weekly' && (
                        <div className="flex gap-1.5" role="group" aria-label="Weekdays">
                            {WEEKDAYS.map((d, i) => {
                                const on = value.weekdays.includes(i);
                                return (
                                    <button key={d} type="button" aria-pressed={on}
                                        onClick={() => {
                                            const next = on ? value.weekdays.filter((x) => x !== i) : [...value.weekdays, i].sort();
                                            patch({ weekdays: next.length ? next : [i] });
                                        }}
                                        className={`flex-1 py-2 rounded-lg text-[11px] font-black transition-colors ${on ? 'bg-violet-600 text-white' : 'bg-gray-100 text-gray-500 hover:bg-gray-200'}`}>
                                        {d.slice(0, 2)}
                                    </button>
                                );
                            })}
                        </div>
                    )}

                    <div className="flex flex-wrap items-center gap-2 text-sm text-gray-600">
                        <span>Ends</span>
                        <select value={end} aria-label="When the repeats end"
                            onChange={(e) => {
                                const v = e.target.value;
                                if (v === 'never') patch({ count: null, until: null });
                                if (v === 'count') patch({ count: 4, until: null });
                                if (v === 'until') {
                                    const d = new Date(); d.setMonth(d.getMonth() + 1);
                                    patch({ count: null, until: d.toISOString().slice(0, 10) });
                                }
                            }}
                            className="px-2 py-1.5 rounded-lg border border-gray-200 text-sm font-semibold bg-white">
                            <option value="never">never</option>
                            <option value="count">after a number of runs</option>
                            <option value="until">on a date</option>
                        </select>
                        {end === 'count' && (
                            <label className="flex items-center gap-1">
                                <input type="number" min={2} max={365} value={value.count || 2}
                                    onChange={(e) => patch({ count: Math.min(365, Math.max(2, Number(e.target.value) || 2)) })}
                                    className="w-16 px-2 py-1.5 rounded-lg border border-gray-200 text-sm font-bold text-center tabular-nums" aria-label="Number of runs" />
                                runs
                            </label>
                        )}
                        {end === 'until' && (
                            <input type="date" value={value.until || ''} min={new Date().toISOString().slice(0, 10)}
                                onChange={(e) => patch({ until: e.target.value || null })}
                                className="px-2 py-1.5 rounded-lg border border-gray-200 text-sm" aria-label="Last date" />
                        )}
                    </div>
                    <p className="text-[11px] text-gray-400">Each run is its own campaign with its own report. Stop the series any time from Scheduled.</p>
                </div>
            )}
        </div>
    );
};

export default RecurrencePicker;
