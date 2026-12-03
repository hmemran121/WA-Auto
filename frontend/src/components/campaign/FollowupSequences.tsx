import React, { useCallback, useEffect, useState } from 'react';
import { CalendarClock, ChevronDown, Plus, Trash2, Pencil, Loader2, Paperclip, X, Save } from 'lucide-react';
import { apiFetch } from '../../services/apiClient';
import { useAuth } from '../../context/AuthContext';
import { useModal } from '../../services/useModal';

type Condition = 'no_reply' | 'read_no_reply' | 'not_read' | 'any';
interface Step { condition: Condition; wait_hours: number; message: string; template_id: number | null; attachments: { url: string; type?: string | null; name?: string | null }[] }
interface Sequence {
    id?: number; name: string; enabled: boolean; steps: Step[];
    stop_on: { reply: boolean; order: boolean; tags: string[] };
    campaign_count?: number;
}
interface Template { id: number; title: string }

const CONDITION_LABEL: Record<Condition, string> = {
    no_reply: 'Has not replied',
    read_no_reply: 'Saw it, has not replied',
    not_read: 'Has not seen it yet',
    any: 'Everyone still in the sequence',
};
const blankStep = (): Step => ({ condition: 'no_reply', wait_hours: 48, message: '', template_id: null, attachments: [] });
const blank = (): Sequence => ({ name: '', enabled: true, steps: [blankStep()], stop_on: { reply: true, order: true, tags: [] } });

const waitText = (h: number) => (h % 24 === 0 ? `${h / 24} day${h === 24 ? '' : 's'}` : `${h} hour${h === 1 ? '' : 's'}`);

/**
 * Campaign page › Follow-up sequences: messages sent automatically after a campaign, step by step, to the
 * people it reached, until they reply, order or say STOP. Pick a sequence on the campaign form.
 */
const FollowupSequences: React.FC<{ embedded?: boolean }> = ({ embedded = false }) => {
    const { can } = useAuth();
    const { confirm } = useModal();
    const canEdit = can('campaign.run');
    const [open, setOpen] = useState(embedded);
    const [items, setItems] = useState<Sequence[]>([]);
    const [templates, setTemplates] = useState<Template[]>([]);
    const [maxSteps, setMaxSteps] = useState(5);
    const [editing, setEditing] = useState<Sequence | null>(null);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [unavailable, setUnavailable] = useState(false);

    const load = useCallback(async () => {
        try {
            const res = await apiFetch('/api/followup-sequences');
            const data = await res.json();
            if (data.success) { setItems(data.items); setMaxSteps(data.maxSteps || 5); setUnavailable(false); }
            else setUnavailable(true);
        } catch { setUnavailable(true); }
    }, []);

    useEffect(() => { if (open) load(); }, [open, load]);
    useEffect(() => {
        if (!editing || templates.length) return;
        apiFetch('/api/templates').then((r) => r.json()).then((d) => setTemplates(Array.isArray(d) ? d : [])).catch(() => {});
    }, [editing, templates.length]);

    if (!can('campaign.view')) return null;

    const save = async () => {
        if (!editing) return;
        setBusy(true); setError(null);
        try {
            const url = editing.id ? `/api/followup-sequences/${editing.id}` : '/api/followup-sequences';
            const res = await apiFetch(url, { method: editing.id ? 'PUT' : 'POST', body: JSON.stringify(editing) });
            const data = await res.json();
            if (data.success) { setEditing(null); await load(); }
            else setError(data.error || 'Could not save');
        } catch (e: any) { setError(e.message); }
        finally { setBusy(false); }
    };

    const toggle = async (s: Sequence) => {
        await apiFetch(`/api/followup-sequences/${s.id}/enabled`, { method: 'PATCH', body: JSON.stringify({ enabled: !s.enabled }) }).catch(() => {});
        load();
    };

    const remove = async (s: Sequence) => {
        const ok = await confirm({
            title: 'Delete this follow-up sequence?',
            message: s.campaign_count ? `${s.campaign_count} campaign(s) use it; they stop sending follow-ups. Reports keep what was already sent.` : 'It is not used by any campaign.',
            confirmLabel: 'Delete', type: 'danger',
        });
        if (!ok) return;
        await apiFetch(`/api/followup-sequences/${s.id}`, { method: 'DELETE' }).catch(() => {});
        load();
    };

    const setStep = (i: number, patch: Partial<Step>) => setEditing((e) => (e ? { ...e, steps: e.steps.map((st, j) => (j === i ? { ...st, ...patch } : st)) } : e));

    const upload = async (i: number, file: File) => {
        const form = new FormData(); form.append('file', file);
        try {
            const res = await apiFetch('/api/upload', { method: 'POST', body: form });
            const data = await res.json();
            if (data.url) setEditing((e) => (e ? { ...e, steps: e.steps.map((st, j) => (j === i ? { ...st, attachments: [...st.attachments, { url: data.url, name: file.name, type: file.type }].slice(0, 5) } : st)) } : e));
            else setError(data.error || 'Upload failed');
        } catch (err: any) { setError(err.message); }
    };

    return (
        <section className="bg-white rounded-3xl border border-gray-100 shadow-sm">
            {!embedded && (
            <button onClick={() => setOpen((v) => !v)} aria-expanded={open} className="w-full flex items-center justify-between gap-4 p-6 text-left">
                <span className="flex items-center gap-3">
                    <span className="w-10 h-10 rounded-xl bg-indigo-50 text-indigo-600 flex items-center justify-center"><CalendarClock size={20} /></span>
                    <span>
                        <span className="block font-black text-gray-900 text-lg">Follow-up sequences</span>
                        <span className="block text-xs text-gray-500">Automatic reminders after a campaign — only to people who have not replied, ordered or said STOP.</span>
                    </span>
                </span>
                <ChevronDown size={20} className={`text-gray-400 transition-transform ${open ? 'rotate-180' : ''}`} />
            </button>
            )}

            {open && (
                <div className={`px-6 pb-6 space-y-4 ${embedded ? "pt-6" : ""}`}>
                    {unavailable && <p className="text-sm text-amber-700 bg-amber-50 border border-amber-100 rounded-xl p-3">Follow-ups are not available yet: the database update for this feature has not been applied.</p>}
                    {!unavailable && !editing && (
                        <>
                            {canEdit && (
                                <button onClick={() => { setEditing(blank()); setError(null); }} className="flex items-center gap-2 px-4 py-2 rounded-xl bg-gray-900 text-white text-xs font-bold">
                                    <Plus size={14} /> New sequence
                                </button>
                            )}
                            {items.length === 0 && <p className="text-sm text-gray-500">No sequences yet. Example: 2 days after the campaign, remind people who saw it but did not reply.</p>}
                            <div className="divide-y divide-gray-100 border border-gray-100 rounded-2xl">
                                {items.map((s) => (
                                    <div key={s.id} className="p-4 flex flex-wrap items-center gap-3">
                                        <div className="flex-1 min-w-[14rem]">
                                            <p className="font-bold text-gray-800">{s.name} {!s.enabled && <span className="ml-1 text-[11px] font-bold text-amber-600">paused</span>}</p>
                                            <p className="text-xs text-gray-500">
                                                {s.steps.map((st, i) => `${i + 1}. after ${waitText(st.wait_hours)} → ${CONDITION_LABEL[st.condition].toLowerCase()}`).join('  ·  ')}
                                            </p>
                                            <p className="text-[11px] text-gray-400">Used by {s.campaign_count || 0} campaign(s)</p>
                                        </div>
                                        {canEdit && (
                                            <div className="flex items-center gap-1">
                                                <button onClick={() => toggle(s)} className="px-3 py-1.5 rounded-lg border border-gray-200 text-xs font-bold text-gray-600 hover:bg-gray-50">{s.enabled ? 'Pause' : 'Resume'}</button>
                                                <button onClick={() => { setEditing(JSON.parse(JSON.stringify(s))); setError(null); }} aria-label={`Edit ${s.name}`} className="p-2 rounded-lg text-gray-400 hover:text-indigo-600 hover:bg-indigo-50"><Pencil size={15} /></button>
                                                <button onClick={() => remove(s)} aria-label={`Delete ${s.name}`} className="p-2 rounded-lg text-gray-400 hover:text-rose-600 hover:bg-rose-50"><Trash2 size={15} /></button>
                                            </div>
                                        )}
                                    </div>
                                ))}
                            </div>
                        </>
                    )}

                    {editing && (
                        <div className="space-y-4 rounded-2xl border border-indigo-100 p-5 bg-indigo-50/20">
                            <label className="block space-y-1">
                                <span className="text-[11px] font-bold text-gray-600">Sequence name</span>
                                <input value={editing.name} maxLength={150} onChange={(e) => setEditing({ ...editing, name: e.target.value })} placeholder="e.g. Offer reminder"
                                    className="w-full px-3 py-2 rounded-xl border border-gray-200 text-sm" />
                            </label>

                            {editing.steps.map((st, i) => (
                                <div key={i} className="rounded-xl border border-gray-200 bg-white p-4 space-y-3">
                                    <div className="flex items-center justify-between">
                                        <p className="text-sm font-black text-gray-800">Follow-up {i + 1}</p>
                                        {editing.steps.length > 1 && (
                                            <button onClick={() => setEditing({ ...editing, steps: editing.steps.filter((_, j) => j !== i) })} aria-label={`Remove follow-up ${i + 1}`} className="p-1.5 rounded-lg text-gray-400 hover:text-rose-600"><Trash2 size={14} /></button>
                                        )}
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2 text-sm text-gray-700">
                                        Send
                                        <input type="number" min={1} max={1440} value={st.wait_hours} aria-label="Wait hours"
                                            onChange={(e) => setStep(i, { wait_hours: Math.max(1, Number(e.target.value) || 1) })}
                                            className="w-20 px-2 py-1.5 rounded-lg border border-gray-200 tabular-nums" />
                                        hours ({waitText(st.wait_hours)}) after {i === 0 ? 'the campaign message' : `follow-up ${i}`}, to people who
                                        <select value={st.condition} onChange={(e) => setStep(i, { condition: e.target.value as Condition })} aria-label="Who gets it"
                                            className="px-2 py-1.5 rounded-lg border border-gray-200 text-sm bg-white">
                                            {(Object.keys(CONDITION_LABEL) as Condition[]).map((c) => <option key={c} value={c}>{CONDITION_LABEL[c].toLowerCase()}</option>)}
                                        </select>
                                    </div>
                                    <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                                        <label className="block space-y-1 md:col-span-2">
                                            <span className="text-[11px] font-bold text-gray-600">Message (use {'{{name}}'} and {'{a|b}'} like in templates)</span>
                                            <textarea value={st.message} maxLength={4000} rows={3} onChange={(e) => setStep(i, { message: e.target.value })}
                                                placeholder="e.g. {{name}}, the offer ends tomorrow. Reply YES to order."
                                                className="w-full px-3 py-2 rounded-xl border border-gray-200 text-sm" />
                                        </label>
                                        <label className="block space-y-1">
                                            <span className="text-[11px] font-bold text-gray-600">…or use a template</span>
                                            <select value={st.template_id ?? ''} onChange={(e) => setStep(i, { template_id: e.target.value ? Number(e.target.value) : null })}
                                                className="w-full px-2 py-2 rounded-xl border border-gray-200 text-sm bg-white">
                                                <option value="">No template</option>
                                                {templates.map((t) => <option key={t.id} value={t.id}>{t.title}</option>)}
                                            </select>
                                            <span className="block text-[11px] text-gray-400">The message above wins when both are set.</span>
                                        </label>
                                    </div>
                                    <div className="flex flex-wrap items-center gap-2">
                                        {st.attachments.map((a, k) => (
                                            <span key={k} className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full bg-gray-100 text-xs text-gray-700">
                                                <Paperclip size={11} /> {a.name || a.url.split('/').pop()}
                                                <button aria-label="Remove attachment" onClick={() => setStep(i, { attachments: st.attachments.filter((_, x) => x !== k) })} className="text-gray-400 hover:text-rose-600"><X size={11} /></button>
                                            </span>
                                        ))}
                                        {st.attachments.length < 5 && (
                                            <label className="inline-flex items-center gap-1 px-2 py-1 rounded-lg border border-dashed border-gray-300 text-xs text-gray-500 cursor-pointer hover:border-indigo-300">
                                                <Paperclip size={12} /> Add photo / video / file
                                                <input type="file" className="hidden" onChange={(e) => { const f = e.target.files?.[0]; if (f) upload(i, f); e.target.value = ''; }} />
                                            </label>
                                        )}
                                    </div>
                                </div>
                            ))}

                            {editing.steps.length < maxSteps && (
                                <button onClick={() => setEditing({ ...editing, steps: [...editing.steps, { ...blankStep(), wait_hours: 72 }] })} className="flex items-center gap-1 text-xs font-bold text-indigo-600">
                                    <Plus size={14} /> Add follow-up {editing.steps.length + 1}
                                </button>
                            )}

                            <fieldset className="space-y-2">
                                <legend className="text-[11px] font-bold text-gray-600">Stop the sequence for a person when they</legend>
                                <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={editing.stop_on.reply} onChange={(e) => setEditing({ ...editing, stop_on: { ...editing.stop_on, reply: e.target.checked } })} /> reply</label>
                                <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={editing.stop_on.order} onChange={(e) => setEditing({ ...editing, stop_on: { ...editing.stop_on, order: e.target.checked } })} /> place an order</label>
                                <label className="block text-sm space-y-1">
                                    <span>get one of these tags (comma separated)</span>
                                    <input value={editing.stop_on.tags.join(', ')} onChange={(e) => setEditing({ ...editing, stop_on: { ...editing.stop_on, tags: e.target.value.split(',').map((t) => t.trim()).filter(Boolean) } })}
                                        placeholder="e.g. not_interested, ordered" className="w-full px-3 py-2 rounded-xl border border-gray-200 text-sm" />
                                </label>
                                <p className="text-[11px] text-gray-400">People who say STOP always leave the sequence.</p>
                            </fieldset>

                            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={editing.enabled} onChange={(e) => setEditing({ ...editing, enabled: e.target.checked })} /> Active</label>

                            {error && <p role="alert" className="text-sm text-rose-600">{error}</p>}
                            <div className="flex gap-2">
                                <button onClick={save} disabled={busy} className="flex items-center gap-2 px-4 py-2 rounded-xl bg-indigo-600 text-white text-xs font-bold disabled:opacity-50">
                                    {busy ? <Loader2 size={14} className="animate-spin" /> : <Save size={14} />} Save sequence
                                </button>
                                <button onClick={() => setEditing(null)} className="px-4 py-2 rounded-xl border border-gray-200 text-xs font-bold text-gray-600">Cancel</button>
                            </div>
                        </div>
                    )}
                </div>
            )}
        </section>
    );
};

export default FollowupSequences;
