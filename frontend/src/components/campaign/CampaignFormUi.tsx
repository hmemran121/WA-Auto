/**
 * Shared building blocks of the campaign forms (template and AI-written). Kept at module level so inputs inside
 * them keep focus while typing (a component defined inside another one is re-created on every render).
 */
import React from 'react';
import { CheckCircle } from 'lucide-react';

export const StepCard: React.FC<{ n: number; title: string; desc: string; done?: boolean; children: React.ReactNode; right?: React.ReactNode }> = ({ n, title, desc, done, children, right }) => (
    <section className="bg-white rounded-3xl border border-gray-100 shadow-sm p-6 space-y-5">
        <div className="flex items-start justify-between gap-4">
            <div className="flex items-start gap-3">
                <span className={`w-8 h-8 shrink-0 rounded-xl flex items-center justify-center text-sm font-black transition-colors ${done ? 'bg-wa-teal text-white' : 'bg-gray-100 text-gray-500'}`}>
                    {done ? <CheckCircle size={16} /> : n}
                </span>
                <div>
                    <h3 className="font-black text-gray-900">{title}</h3>
                    <p className="text-xs text-gray-500">{desc}</p>
                </div>
            </div>
            {right}
        </div>
        {children}
    </section>
);

export const Seg: React.FC<{ options: { id: string; label: string; icon: React.ReactNode }[]; value: string; onChange: (v: any) => void; label: string }> = ({ options, value, onChange, label }) => (
    <div className="flex p-1 rounded-2xl bg-gray-100/80" role="radiogroup" aria-label={label}>
        {options.map((o) => (
            <button key={o.id} type="button" role="radio" aria-checked={value === o.id} onClick={() => onChange(o.id)}
                className={`flex-1 flex items-center justify-center gap-2 py-2.5 rounded-xl text-sm font-bold transition-all ${value === o.id ? 'bg-white text-gray-900 shadow-sm' : 'text-gray-500 hover:text-gray-700'}`}>
                {o.icon}{o.label}
            </button>
        ))}
    </div>
);

export const Switch: React.FC<{ on: boolean; onChange: () => void; label: string }> = ({ on, onChange, label }) => (
    <button type="button" role="switch" aria-checked={on} aria-label={label} onClick={onChange}
        className={`relative inline-flex h-6 w-11 shrink-0 items-center rounded-full transition-colors ${on ? 'bg-wa-teal' : 'bg-gray-300'}`}>
        <span className={`inline-block h-5 w-5 rounded-full bg-white shadow transform transition-transform ${on ? 'translate-x-5' : 'translate-x-0.5'}`} />
    </button>
);
